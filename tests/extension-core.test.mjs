import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createJobStore } from "../vscode-extension/src/data/jobStore.js";
import { createJobWatcher } from "../vscode-extension/src/data/jobWatcher.js";
import { readTimelineAll, readTimelineIncremental, formatTimelineLine } from "../vscode-extension/src/data/timelineReader.js";
import { createWorkersTreeProvider, deriveDisplayState } from "../vscode-extension/src/views/workersTree.js";
import { createStatusBarController } from "../vscode-extension/src/views/statusBar.js";
import { createNotificationService } from "../vscode-extension/src/views/notifications.js";
import { createDiffService, SNAPSHOT_SCHEME } from "../vscode-extension/src/services/diffService.js";
import { createControlClient } from "../vscode-extension/src/services/controlClient.js";

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "mod-b-"));
  const jobsDir = path.join(root, "jobs"), cwd = path.join(root, "project");
  await fs.mkdir(jobsDir);
  const settings = { onlyCurrentWorkspace: true, maxJobs: 1, groupBy: "flat" };
  const messages = [], calls = [], resources = [];
  const record = (...args) => { messages.push(args); };
  const vscode = {
    workspace: {
      workspaceFolders: ["other", "project"].map(name => ({ uri: { fsPath: path.join(root, name) } })),
      getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }),
      registerTextDocumentContentProvider: () => ({ dispose() {} }),
    },
    window: { createStatusBarItem: () => ({ show() {}, dispose() {} }),
      showInformationMessage: record, showErrorMessage: record, showWarningMessage: record },
    commands: { executeCommand: (...args) => { calls.push(args); } },
    StatusBarAlignment: { Left: 1 },
    EventEmitter: class { fire() {} dispose() {} },
    TreeItem: class { constructor(label) { this.label = label; } },
    TreeItemCollapsibleState: { Expanded: 2, Collapsed: 1 },
    ThemeColor: class { constructor(id) { this.id = id; } },
    ThemeIcon: class { constructor(id, color) { Object.assign(this, { id, color }); } },
    MarkdownString: class {
      value = "";
      appendText(s) { this.value += s; }
      appendMarkdown(s) { this.value += s; }
    },
    Uri: { from: value => value, file: fsPath => ({ fsPath }) },
  };
  function keep(resource) { resources.push(resource); return resource; }
  const store = keep(createJobStore({ vscode, jobsDir }));
  t.after(async () => {
    for (const resource of resources.reverse()) resource.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  async function put(id, status = "running", extra = {}) {
    const dir = path.join(jobsDir, id);
    await fs.mkdir(dir, { recursive: true });
    const meta = { job_id: id, label: "Task " + id, status, cwd, started_at: "2026-01-01T00:00:00Z", ...extra };
    await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(meta));
    return { dir, meta };
  }
  return { root, jobsDir, cwd, vscode, store, put, settings, messages, calls, keep };
}

test("scope, history cap, cache, fingerprints, fast transitions and resume chains", async t => {
  const { put, store, cwd } = await fixture(t);
  await put("a", "completed");
  await put("b", "completed", { parent_job_id: "a" });
  await put("c", "running", { parent_job_id: "b", cwd: path.join(cwd, "sub") });
  await put("d");
  await put("outside", "running", { cwd: cwd + "-other" });
  let changes = 0;
  const transitions = [];
  store.onDidChange(() => changes++);
  store.onJobTransition(e => transitions.push(e));
  await store.refresh();
  const cached = store.getJob("a");
  await store.refresh();
  assert.equal(changes, 1);
  assert.equal(store.getJob("a"), cached);
  await store.refresh(true);
  assert.notEqual(store.getJob("a"), cached);
  assert.equal(changes, 1);
  assert.equal(store.getScopedJobs().length, 4);
  assert.equal(store.getVisibleJobs().length, 3);
  assert.equal(store.getCounts().running, 2);
  assert.deepEqual(store.getResumeChain("c").ancestors.map(j => j.meta.job_id), ["a", "b"]);
  assert.equal(store.getResumeChain("a").children.length, 2);
  await put("fast", "failed");
  await store.refresh();
  await store.refresh();
  assert.deepEqual(transitions.map(e => e.to), ["failed"]);
  store.setStatusFilter("running");
  assert.equal(store.getVisibleJobs().length, 2);
  store.markCancelling("d");
  await put("d", "cancelled");
  await store.refreshJob("d");
  assert.equal(store.isCancelling("d"), false);
});

test("missing directory, partial metadata and restoration", async t => {
  const { jobsDir, store, put } = await fixture(t);
  await fs.rmdir(jobsDir);
  await store.refresh();
  assert.equal(store.getDiagnostics().state, "missing_dir");
  const { dir } = await put("a");
  await store.refresh();
  await fs.writeFile(path.join(dir, "meta.json"), "{");
  await store.refresh();
  assert.equal(store.getDiagnostics().unreadableCount, 1);
  assert.equal(store.getJob("a").meta.status, "running");
  await put("a", "completed");
  await store.refreshJob("a");
  assert.equal(store.getDiagnostics().unreadableCount, 0);
});

test("resilience states, clean tree, sections, icons and stable grouped IDs", async t => {
  const f = await fixture(t);
  const { dir, meta } = await f.put("a", "running", { warnings: ["warning"], files_touched: ["a.txt"],
    stats: { commands: 12, turns: 2 }, recovery: { attempts: 1, max_attempts: 2 } });
  for (const health of ["recovering", "stalled", "reconnecting", "degraded_https"])
    assert.equal(deriveDisplayState({ ...meta, health }).state, health);
  assert.equal(deriveDisplayState({ ...meta, phase: "recovering" }).label, "Recovering 1/2");
  assert.equal(deriveDisplayState(meta, true).icon, "loading~spin");
  await fs.writeFile(path.join(dir, "timeline.jsonl"), ["CMD_START", "FILE", "MCP_DONE", "WARN"].map(kind =>
    JSON.stringify({ kind, ts: meta.started_at, summary: kind }) + "\n").join(""));
  await f.store.refresh();
  const tree = f.keep(createWorkersTreeProvider(f));
  const [job] = tree.getChildren();
  assert.equal(job.label, "Task a");
  assert.equal(job.command.command, "codexWorker.openDetails");
  assert.match(job.tooltip.value, /12 commands · 1 file · 2 turns/);
  assert.doesNotMatch(job.tooltip.value, /[{}]/);
  const sections = await tree.getChildren(job);
  assert.deepEqual(sections.map(s => s.label.split(" ")[0]), ["Overview", "Activity", "Changes", "Diagnostics"]);
  assert.deepEqual(sections[1].children.map(s => s.iconPath.id), ["terminal", "diff-modified", "tools", "warning"]);
  assert.equal(sections[2].children[0].contextValue, "codexFile");
  f.settings.groupBy = "workspace-session";
  assert.equal(tree.getChildren()[0].children[0].children[0].id, job.id);
});

test("status bar highlights only attention and unseen failures", async t => {
  const f = await fixture(t);
  const { item } = f.keep(createStatusBarController(f));
  await f.put("a");
  await f.store.refresh();
  assert.equal(item.backgroundColor, undefined);
  await f.put("a", "running", { health: "stalled" });
  await f.store.refresh();
  assert.equal(item.backgroundColor.id, "statusBarItem.warningBackground");
  await f.put("a", "failed");
  await f.store.refresh();
  assert.equal(item.backgroundColor.id, "statusBarItem.errorBackground");
  f.store.markFailuresSeen();
  assert.equal(item.backgroundColor, undefined);
  assert.match(item.text, /1 failed/);
  assert.doesNotMatch(item.text, /idle/);
});

test("notifications batch fast completions in scope and honor legacy opt-out", async t => {
  const f = await fixture(t);
  const notify = f.keep(createNotificationService({ ...f, debounceMs: 10 }));
  await f.store.refresh();
  for (const id of ["a", "b", "c"]) await f.put(id, "completed");
  await f.put("outside", "failed", { cwd: f.root });
  await f.store.refresh();
  await delay(35);
  assert.equal(f.messages.length, 1);
  assert.match(f.messages[0][0], /3 completed · 0 failed/);
  f.settings.notificationScope = "all";
  f.settings.notificationMode = "failures";
  await f.put("other", "failed", { cwd: f.root, error: "broken" });
  await f.put("ignored", "completed");
  await f.store.refresh();
  await notify.flush();
  assert.match(f.messages[1][0], /broken/);
  f.settings.notifyOnComplete = false;
  await f.put("silent", "failed");
  await f.store.refresh();
  await notify.flush();
  assert.equal(f.messages.length, 2);
});

test("snapshot virtual documents, attribution, traversal and explicit Git fallback", async t => {
  const f = await fixture(t);
  const job = await f.put("x", "completed", { files_touched: ["a.txt"] });
  await f.store.refresh();
  const diff = f.keep(createDiffService(f));
  assert.equal((await diff.getJobChanges(job)).attribution, "git");
  const snapshots = path.join(job.dir, "snapshots");
  await fs.mkdir(snapshots);
  for (const name of ["old", "new"]) await fs.writeFile(path.join(snapshots, name), name);
  await fs.writeFile(path.join(job.dir, "changes.json"), JSON.stringify({ attribution: "snapshot",
    files: [{ path: "a.txt", before_snapshot: "snapshots/old", after_snapshot: "new" }] }));
  assert.equal((await diff.getJobChanges(job)).attribution, "snapshot");
  await diff.openBestDiff(job, "a.txt");
  const [cmd, before, after] = f.calls[0];
  assert.equal(cmd, "vscode.diff");
  assert.equal(before.scheme, SNAPSHOT_SCHEME);
  assert.equal(await diff.provider.provideTextDocumentContent(before), "old");
  assert.equal(await diff.provider.provideTextDocumentContent(after), "new");
  for (const value of ["../meta.json", "..\\meta.json", "C:/outside", "/outside"])
    await assert.rejects(diff.provider.provideTextDocumentContent({ ...before, path: "/x/before/" + value }));
  await diff.openBestDiff(job, "a.txt", "git");
  assert.equal(f.calls[1][0], "git.openChange");
  f.vscode.commands.executeCommand = () => { throw Error("No repository"); };
  await diff.openCurrentGitDiff(job, "a.txt");
  assert.match(f.messages[0][0], /No repository/);
  assert.equal(f.messages[0][1], "Open File");
});

test("timeline preserves split UTF-8, incomplete lines, v2 data and truncation", async t => {
  const { root } = await fixture(t);
  const file = path.join(root, "timeline.jsonl");
  const entry = { kind: "FILE", seq: 1, ts: "2026-01-01T12:00:00Z", data: { path: "中文" } };
  const line = JSON.stringify(entry);
  const bytes = Buffer.from(" ".repeat(65535 - line.indexOf("中")) + line + "\n");
  await fs.writeFile(file, bytes.subarray(0, 65536));
  const entries = [];
  assert.equal(await readTimelineIncremental(root, 0, e => entries.push(e)), 0);
  await fs.appendFile(file, bytes.subarray(65536));
  const offset = await readTimelineIncremental(root, 0, e => entries.push(e));
  assert.deepEqual(entries, [entry]);
  assert.equal(offset, bytes.length);
  assert.ok(formatTimelineLine(entry).includes(new Date(entry.ts).toTimeString().slice(0, 8)));
  await fs.writeFile(file, line + "\n");
  await readTimelineIncremental(root, offset, e => entries.push(e));
  assert.equal(entries.length, 2);
  assert.deepEqual(await readTimelineAll(root), [entry]);
});

test("watcher debounces timeline events and releases finished jobs", async t => {
  const f = await fixture(t);
  const job = await f.put("a");
  const handles = new Map(), tails = [];
  function watch(dir, callback) {
    const handle = Object.assign(new EventEmitter(), { callback, close: () => handles.delete(dir) });
    handles.set(dir, handle);
    return handle;
  }
  const watcher = f.keep(createJobWatcher({ ...f, watch, debounceMs: 5, onJobArtifactChange(id, file) {
    if (file === "timeline.jsonl") tails.push(id);
  } }));
  await watcher.ready;
  assert.equal(handles.size, 2);
  await f.put("a", "completed");
  for (let i = 0; i < 3; i++) handles.get(job.dir).callback("change", "timeline.jsonl");
  await delay(30);
  await f.store.refresh();
  assert.deepEqual(tails, ["a"]);
  assert.equal(handles.size, 1);
  watcher.dispose();
  assert.equal(handles.size, 0);
});

test("failed watches fall back to polling and retry registration", async t => {
  const f = await fixture(t);
  let attempts = 0;
  const watcher = f.keep(createJobWatcher({ store: f.store, pollIntervalMs: 15,
    watch() { attempts++; throw Error("Unavailable"); } }));
  await watcher.ready;
  const initial = attempts;
  await f.put("short", "completed");
  for (let i = 0; i < 100 && !f.store.getJob("short"); i++) await delay(10);
  assert.equal(f.store.getJob("short")?.meta.status, "completed");
  assert.ok(attempts > initial);
});

test("control validates metadata, pipes stdin, and reports cancellation timeout", async t => {
  const f = await fixture(t);
  const job = await f.put("a", "running", { pid: 123 });
  await f.store.refresh();
  let input, args;
  function execute(_node, argv, _options, done) {
    args = argv;
    const stdin = new EventEmitter();
    stdin.end = value => { input = value; done(null, '{"ok":true,"job_id":"new"}'); };
    return { stdin };
  }
  const ctl = f.keep(createControlClient({ ...f, timeoutMs: 0, execute }));
  await assert.rejects(ctl.resumeJob(job, "secret"));
  await assert.rejects(ctl.retryJob(job), /prompt.txt/);
  assert.equal(await ctl.cancelJob(job, { confirm: false }), false);
  assert.match(f.messages[0][0], /still waiting/);
  assert.equal(f.store.isCancelling("a"), true);
  await fs.access(path.join(job.dir, "cancel.requested"));
  const done = await f.put("a", "completed", { session_id: "session" });
  assert.equal((await ctl.resumeJob(done, "secret")).job_id, "new");
  assert.equal(input, "secret");
  assert.ok(args.includes("--prompt-stdin") && !args.includes("secret"));
  f.vscode.window.showWarningMessage = () => "Delete";
  await assert.rejects(ctl.clearCompletedJobs([{ ...done, dir: f.root }]), /Invalid job directory/);
  assert.equal(await ctl.clearCompletedJobs([done]), 1);
});

test("worker control discovery priority and missing script settings action", async t => {
  const f = await fixture(t);
  const { root, vscode, settings } = f;
  t.mock.method(os, "homedir", () => root);
  for (const key of ["CODEX_WORKER_CTL_PATH", "CODEX_WORKER_PLUGIN_DIR", "XDG_CONFIG_HOME"]) {
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    delete process.env[key];
  }
  const install = async dir => {
    const file = path.join(root, dir, "server/worker-ctl.mjs");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, "");
    return file;
  };
  const base = path.join(root, "linked/ext");
  const target = path.join(root, "real/ext");
  let extBase = target;
  await fs.mkdir(target, { recursive: true });
  await fs.mkdir(path.dirname(base));
  try {
    await fs.symlink(target, base, "junction");
    extBase = base;
  } catch (err) {
    if (err.code !== "EPERM") throw err;
  }
  const ctl = createControlClient({ ...f, extensionPath: extBase });
  const job = await f.put("running");
  vscode.window.showErrorMessage = (_, option) => {
    assert.equal(option, "Configure Plugin Path");
    return option;
  };
  await assert.rejects(ctl.queueJob(job, "test"), /worker-ctl/);
  assert.deepEqual(f.calls.pop(), ["workbench.action.openSettings", "codexWorker.pluginPath"]);
  const resolve = () => ctl.resolveWorkerCtlPath(extBase, job);
  const check = async dir => {
    const file = await install(dir);
    assert.equal(resolve(), file);
  };
  process.env.XDG_CONFIG_HOME = path.join(root, "xdg");
  await check("xdg/gemini/plugins/codex-worker");
  await check(".gemini/config/plugins/codex-worker");
  await check("project/.agents/plugins/codex-worker");
  await f.put("known", "completed", { plugin_root: path.join(root, "known") });
  await f.store.refresh();
  await check("known");
  job.meta.plugin_root = path.join(root, "hint");
  await check("hint");
  await check("real");
  if (extBase === base) await check("linked");
  process.env.CODEX_WORKER_PLUGIN_DIR = path.join(root, "env");
  await check("env");
  process.env.CODEX_WORKER_CTL_PATH = await install("direct");
  assert.equal(resolve(), process.env.CODEX_WORKER_CTL_PATH);
  settings.pluginPath = "~/configured";
  await check("configured");
  settings.pluginPath = await install("script");
  assert.equal(resolve(), settings.pluginPath);
});
