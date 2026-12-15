import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync, execFile } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import extension from "../vscode-extension/extension.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const script = name => path.join(root, "server", name + ".mjs");
const disposable = () => ({ dispose() {} });

function mockHost(jobsDir, cwd) {
  const handlers = new Map(), panels = [], contexts = new Map();
  const status = { ...disposable(), show() {} };
  const host = { panels, status, contexts, handlers };
  const Uri = {
    file: fsPath => ({ fsPath, toString: () => fsPath }),
    joinPath: (base, ...parts) => Uri.file(path.join(base.fsPath, ...parts)),
    from: value => value,
  };
  const executeCommand = async (name, ...args) => {
    if (name === "setContext") return contexts.set(...args);
    if (name === "vscode.diff") { host.diff = args; return; }
    assert.ok(handlers.has(name), name);
    return handlers.get(name)(...args);
  };
  host.run = (name, ...args) => executeCommand("codexWorker." + name, ...args);
  host.vscode = {
    Uri, StatusBarAlignment: { Left: 1 }, TreeItemCollapsibleState: { Expanded: 2, Collapsed: 1 },
    TreeItem: class { constructor(label) { this.label = label; } },
    ThemeIcon: class {}, ThemeColor: class {}, MarkdownString: class { appendText() {} appendMarkdown() {} },
    EventEmitter: class { event = disposable; fire() {} dispose() {} },
    commands: { executeCommand, registerCommand(name, fn) {
      handlers.set(name, fn);
      return { dispose: () => handlers.delete(name) };
    } },
    workspace: {
      workspaceFolders: [{ uri: Uri.file(cwd) }],
      getConfiguration: () => ({ get: (key, fallback) => ({ jobsDir })[key] ?? fallback }),
      onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      registerTextDocumentContentProvider(scheme, provider) {
        assert.equal(scheme, "codex-worker-snapshot");
        host.provider = provider;
        return disposable();
      },
    },
    window: {
      createTreeView(id, options) {
        assert.equal(id, "codexWorker.jobsView");
        host.tree = options.treeDataProvider;
        return disposable();
      },
      createStatusBarItem: () => status,
      showInputBox: async () => "follow up",
      showInformationMessage() {}, showErrorMessage: message => assert.fail(message),
      createWebviewPanel() {
        const panel = {
          webview: {
            cspSource: "mock", asWebviewUri: uri => uri,
            onDidReceiveMessage(fn) { panel.receive = fn; return disposable(); },
            postMessage(message) { panel.state = message; return true; },
          },
          onDidDispose(fn) { panel.dispose = fn; },
          reveal() {},
        };
        panels.push(panel);
        return panel;
      },
    },
  };
  return host;
}

test("MCP → workbench → snapshot provider → worker-ctl resume → local wait", { timeout: 45000 }, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "worker integration-"));
  const jobs = path.join(temp, "jobs"), cwd = path.join(temp, "repo"), mock = path.join(temp, "mock.mjs");
  const previous = process.env.CODEX_BIN;
  t.after(() => {
    extension.deactivate();
    if (previous === undefined) delete process.env.CODEX_BIN;
    else process.env.CODEX_BIN = previous;
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 10 });
  });
  fs.mkdirSync(cwd);
  fs.mkdirSync(jobs);
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q");
  fs.writeFileSync(path.join(cwd, "edit.txt"), "before");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "-c", "commit.gpgsign=false", "commit", "-qm", "base");
  fs.writeFileSync(mock, `
import fs from "node:fs";
import assert from "node:assert/strict";
const args = process.argv.slice(2);
let prompt = "";
for await (const part of process.stdin) prompt += part;
const emit = event => console.log(JSON.stringify(event));
const item = (phase, data) => emit({ type: "item." + phase, item: data });
emit({type:"thread.started",thread_id:"session-demo"});
if (args.includes("resume")) {
  assert.ok(args.includes("session-demo"));
  assert.equal(prompt, "follow up");
} else {
  assert.equal(prompt, "edit file");
  for (const message of ["Reconnecting... 2/5","Falling back from WebSockets to HTTPS transport"])
    emit({type:"error", message});
  item("updated",{type:"todo_list",items:[{title:"edit",completed:true},{title:"review"}]});
  const cmd = {type:"command_execution",id:"cmd",command:"edit"};
  item("started",cmd);
  fs.writeFileSync("edit.txt","after");
  item("completed",{...cmd,exit_code:0,aggregated_output:"edited"});
  item("completed",{type:"file_change",changes:[{path:"edit.txt",kind:"update"}]});
}
const text = "# Finished";
item("completed",{type:"agent_message",text});
fs.writeFileSync(args[args.indexOf("-o")+1],text);
emit({type:"turn.completed"});
`);
  process.env.CODEX_BIN = mock;
  const server = spawn(process.execPath, [script("codex-mcp")], {
    cwd, env: { ...process.env, CODEX_WORKER_JOBS_DIR: jobs }, stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = createInterface({ input: server.stdout });
  let parent;
  try {
    const response = once(lines, "line", { signal: AbortSignal.timeout(12000) });
    server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call",
      params: { name: "codex_start", arguments: { cwd, prompt: "edit file", coordinator_id: "demo", coordinator_name: "Test" } } }) + "\n");
    const { result } = JSON.parse((await response)[0]);
    assert.ok(result && !result.isError, JSON.stringify(result));
    parent = JSON.parse(result.content[0].text);
    await wait(parent.job_id);
  } finally {
    lines.close();
    const closed = once(server, "close");
    server.stdin.end();
    await closed;
  }
  async function wait(id) {
    const { stdout } = await promisify(execFile)(process.execPath, [script("wait-job"), id,
      "--jobs-dir", jobs, "--timeout", "12", "--poll-ms", "100"], { timeout: 15000 });
    assert.equal(JSON.parse(stdout).jobs[0].status, "completed", stdout);
  }
  const host = mockHost(jobs, cwd);
  const { store, ready } = extension.activateWithVscode({ subscriptions: [], extensionPath: path.join(root, "vscode-extension") }, host.vscode);
  await ready;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "vscode-extension/package.json")));
  assert.deepEqual(new Set(manifest.contributes.commands.map(c => c.command)), new Set(host.handlers.keys()));
  assert.equal(host.contexts.get("codexWorker.hasVisibleJobs"), true);
  const [workspace] = host.tree.getChildren();
  const [session] = host.tree.getChildren(workspace);
  const [job] = host.tree.getChildren(session);
  assert.equal(job.meta.job_id, parent.job_id);
  const sections = await host.tree.getChildren(job);
  assert.deepEqual(sections.slice(0, 3).map(s => s.label.split(" ")[0]), ["Overview", "Activity", "Changes"]);
  assert.match(host.status.text, /1 done/);
  assert.equal(host.status.backgroundColor, undefined);
  await host.run("openDetails", job, "activity");
  await host.panels[0].receive({ type: "ready" });
  const { payload, tab } = host.panels[0].state;
  assert.equal(tab, "activity");
  for (const kind of ["NET_RETRY", "NET_FALLBACK", "FILE", "MESSAGE"]) assert.ok(payload.events.some(e => e.kind === kind), kind);
  const cmd = payload.events.find(e => e.kind === "CMD");
  assert.equal(cmd.start.kind, "CMD_START");
  assert.equal(cmd.done.kind, "CMD_DONE");
  assert.equal(cmd.exit_code, 0);
  assert.deepEqual([payload.plan.completed, payload.plan.total], [1, 2]);
  assert.match(payload.resultHtml, /<h1>Finished<\/h1>/);
  assert.equal(payload.changes.attribution, "snapshot");
  await host.run("openDiff", sections[2].children[0]);
  for (const [index, side] of ["before", "after"].entries()) {
    const uri = host.diff[index];
    assert.equal(uri.scheme, "codex-worker-snapshot");
    assert.ok(uri.path.includes("/" + side + "/"));
    assert.equal(await host.provider.provideTextDocumentContent(uri), side);
  }
  const child = await host.run("resumeJob", job);
  assert.equal(host.panels.length, 2);
  await wait(child.job_id);
  await host.run("refresh");
  await host.panels[1].receive({ type: "ready" });
  assert.equal(host.panels[1].state.payload.id, child.job_id);
  assert.equal(store.getJob(child.job_id).meta.parent_job_id, parent.job_id);
  assert.equal(store.getResumeChain(child.job_id).ancestors[0].meta.job_id, parent.job_id);
  assert.equal(store.getResumeChain(parent.job_id).children[0].meta.job_id, child.job_id);
  assert.match(host.status.text, /2 done/);
  extension.deactivate();
  assert.equal(host.handlers.size, 0);
});

test("entrypoint loads on-disk jobs, filters, streams logs and disposes resources", async t => {
  const jobs = fs.mkdtempSync(path.join(os.tmpdir(), "workbench-"));
  const host = mockHost(jobs, root);
  const channels = [], messages = [];
  host.vscode.window.showInformationMessage = message => messages.push(message);
  host.vscode.window.showQuickPick = async () => "failed";
  host.vscode.window.createOutputChannel = name => {
    const channel = { name, lines: [], show() {}, appendLine(line) { this.lines.push(line); },
      dispose() { this.closed = true; } };
    channels.push(channel);
    return channel;
  };
  const subscriptions = [];
  t.after(() => {
    for (const sub of subscriptions) sub.dispose();
    fs.rmSync(jobs, { recursive: true, force: true, maxRetries: 5 });
  });
  for (let i = 0; i < 9; i++) {
    const id = "job" + i, dir = path.join(jobs, id);
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({ job_id: id, cwd: root,
      started_at: new Date().toISOString(), status: "completed", parent_job_id: i ? "job0" : undefined }));
    fs.writeFileSync(path.join(dir, "timeline.jsonl"), JSON.stringify({ seq: 1, kind: "MESSAGE",
      ts: new Date().toISOString(), summary: "hello" }) + "\n");
  }
  const dir = path.join(jobs, "job0");
  fs.mkdirSync(path.join(dir, "snapshots"));
  for (const side of ["before", "after"]) fs.writeFileSync(path.join(dir, "snapshots", side), side);
  fs.writeFileSync(path.join(dir, "changes.json"), JSON.stringify({ attribution: "snapshot",
    files: [{ path: "edit.txt", before_snapshot: "snapshots/before", after_snapshot: "snapshots/after" }] }));
  const { store, ready } = extension.activateWithVscode({ subscriptions }, host.vscode);
  await ready;
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "vscode-extension/package.json")));
  assert.deepEqual(new Set(manifest.contributes.commands.map(c => c.command)), new Set(host.handlers.keys()));
  const job = store.getJob("job0");
  const [workspace] = host.tree.getChildren();
  const [session] = host.tree.getChildren(workspace);
  const item = host.tree.getChildren(session).find(node => node.meta.job_id === "job0");
  const sections = await host.tree.getChildren(item);
  await host.run("openDiff", sections[2].children[0]);
  assert.deepEqual(await Promise.all(host.diff.slice(0, 2).map(uri =>
    host.provider.provideTextDocumentContent(uri))), ["before", "after"]);
  await host.run("openDetails", job);
  await host.panels[0].receive({ type: "ready" });
  assert.equal(host.panels[0].state.payload.resumeChain.length, 9);
  await host.run("filterStatus");
  assert.equal(host.contexts.get("codexWorker.filteredEmpty"), true);
  await host.run("clearStatusFilter");
  assert.equal(host.contexts.get("codexWorker.hasVisibleJobs"), true);
  await host.run("openResult", job);
  await host.run("openStderr", job);
  assert.match(messages[0], /last-message.md/);
  assert.match(messages[1], /stderr.log/);
  await host.run("openLogs", job);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(host.panels[0].state.tab, "activity");
  for (let i = 0; i < 8; i++) await host.run("openOutputChannel", store.getJob("job" + i));
  await host.run("openOutputChannel", job);
  await host.run("openOutputChannel", store.getJob("job8"));
  assert.equal(channels[0].lines.length, 1);
  assert.match(channels[0].lines[0], /hello/);
  assert.equal(channels[1].closed, true);
  assert.equal(channels.filter(c => !c.closed).length, 8);
  extension.deactivate();
  assert.ok(channels.every(c => c.closed));
});
