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
      getConfiguration: () => ({ get: (key, fallback) => ({ jobsDir, ...host.settings })[key] ?? fallback }),
      onDidChangeConfiguration: disposable, onDidChangeWorkspaceFolders: disposable,
      registerTextDocumentContentProvider(scheme, provider) {
        assert.equal(scheme, "codex-worker-snapshot");
        host.provider = provider;
        return disposable();
      },
    },
    window: {
      showWarningMessage: async () => "Cancel Job",
      registerWebviewViewProvider(id, provider, options) {
        assert.equal(id, "codexWorker.workersView");
        assert.equal(options.webviewOptions.retainContextWhenHidden, true);
        host.sidebar = this.createWebviewPanel();
        panels.pop();
        provider.resolveWebviewView(host.sidebar);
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
  assert.equal(manifest.contributes.views.codexWorker[0].type, "webview");
  const job = store.getJob(parent.job_id);
  await host.sidebar.receive({ type: "ready" });
  const card = host.sidebar.state.payload.workspaces[0].sessions[0].threads[0];
  assert.equal(card.latestJobId, parent.job_id);
  assert.match(host.status.text, /1 done/);
  assert.equal(host.status.backgroundColor, undefined);
  await host.sidebar.receive({ type: "openThread", jobId: parent.job_id, threadKey: card.threadKey });
  await host.panels[0].receive({ type: "ready" });
  const { payload } = host.panels[0].state;
  const [turn] = payload.turns;
  assert.equal(turn.workSummary.commands, 1);
  assert.equal(turn.workItems.find(e => e.kind === "CMD").exitCode, 0);
  assert.equal(turn.workItems.find(e => e.kind === "PLAN").plan.length, 2);
  assert.equal(turn.workSummary.files, 1);
  assert.match(turn.assistantMessages[0].html, /<h1>Finished<\/h1>/);
  assert.equal(payload.changes.attribution, "snapshot");
  await host.run("openDiff", { job, filePath: payload.changes.files[0].path });
  for (const [index, side] of ["before", "after"].entries()) {
    const uri = host.diff[index];
    assert.equal(uri.scheme, "codex-worker-snapshot");
    assert.ok(uri.path.includes("/" + side + "/"));
    assert.equal(await host.provider.provideTextDocumentContent(uri), side);
  }
  const child = await host.run("resumeJob", job);
  assert.equal(host.panels.length, 1);
  await wait(child.job_id);
  await host.run("refresh");
  await host.panels[0].receive({ type: "ready" });
  assert.equal(host.panels[0].state.payload.latestJobId, child.job_id);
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
  await host.run("openDiff", { job, filePath: "edit.txt" });
  assert.deepEqual(await Promise.all(host.diff.slice(0, 2).map(uri =>
    host.provider.provideTextDocumentContent(uri))), ["before", "after"]);
  await host.run("openDetails", job);
  await host.panels[0].receive({ type: "ready" });
  assert.equal(host.panels[0].state.payload.turns.length, 9);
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
  assert.equal(host.panels[0].state.drawer, "diagnostics");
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

test("toolbar prune uses configured retention and respects cancellation", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-prune-"));
  t.after(() => { extension.deactivate(); fs.rmSync(dir, { recursive: true, force: true }); });
  for (const id of ["a", "b"]) {
    fs.mkdirSync(path.join(dir, id));
    fs.writeFileSync(path.join(dir, id, "meta.json"), JSON.stringify({
      job_id: id, cwd: dir, status: "completed", started_at: "2026-01-01" }));
  }
  const host = mockHost(dir, dir);
  host.settings = { keepFinishedPerWorkspace: 1 };
  const { store, ready } = extension.activateWithVscode({ subscriptions: [] }, host.vscode);
  await ready;
  await host.run("pruneOldJobs");
  assert.equal(store.getThreads().length, 2);
  host.vscode.window.showWarningMessage = async (_, options, action) => options.modal && action;
  await host.run("pruneOldJobs");
  assert.deepEqual(store.getThreads().map(t => t.rootJobId), ["b"]);
});

for (const action of ["stop", "steer", "queue"]) {
  test("MCP start → wait → VS Code user_" + action + " → coordinator", { timeout: 40000 }, async t => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "worker intervention "));
    const jobs = path.join(cwd, "jobs"), mock = path.join(cwd, "mock.mjs");
    fs.mkdirSync(jobs);
    fs.writeFileSync(mock, `
      import fs from "node:fs";
      let prompt = "";
      for await (const part of process.stdin) prompt += part;
      console.log(JSON.stringify({ type: "thread.started", thread_id: "session-demo" }));
      if (prompt === "first" || prompt === "next") {
        while (!fs.existsSync(prompt)) await new Promise(resolve => setTimeout(resolve, 50));
      }
      fs.writeFileSync(process.argv[process.argv.indexOf("-o")+1], "answer " + prompt);
      console.log(JSON.stringify({ type: "turn.completed" }));
    `);
    const server = spawn(process.execPath, [script("codex-mcp")], {
      cwd, env: { ...process.env, CODEX_BIN: mock, CODEX_WORKER_JOBS_DIR: jobs },
    });
    const lines = createInterface({ input: server.stdout });
    t.after(async () => {
      extension.deactivate();
      fs.writeFileSync(path.join(cwd, "first"), "");
      fs.writeFileSync(path.join(cwd, "next"), "");
      lines.close();
      const closed = once(server, "close");
      server.stdin.end();
      await closed;
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10 });
    });
    let id = 0;
    async function call(name, args, error = false) {
      const response = once(lines, "line", { signal: AbortSignal.timeout(10000) });
      server.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call",
        params: { name, arguments: args } }) + "\n");
      const { result } = JSON.parse((await response)[0]);
      assert.equal(!!result.isError, error, JSON.stringify(result));
      return JSON.parse(result.content[0].text);
    }
    const { job_id, log_dir } = await call("codex_start", { cwd, prompt: "first", skip_git_repo_check: true });
    const waiting = promisify(execFile)(process.execPath, [script("wait-job"), job_id,
      "--jobs-dir", jobs, "--timeout", "25", "--poll-ms", "30000"]);
    const meta = () => JSON.parse(fs.readFileSync(path.join(log_dir, "meta.json")));
    for (let n = 0; n < 100 && !meta().session_id; n++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(meta().session_id, "session-demo");
    const host = mockHost(jobs, cwd);
    const { store, ready } = extension.activateWithVscode({
      subscriptions: [], extensionPath: path.join(root, "vscode-extension"),
    }, host.vscode);
    await ready;
    await host.run("openDetails", store.getJob(job_id));
    await host.panels[0].receive({ type: "ready" });
    await host.panels[0].receive({ type: action, prompt: "next" });
    if (action === "queue") {
      assert.equal((await call("codex_status", { job_id })).queued_count, 1);
      assert.equal((await call("codex_status", {})).jobs[0].queued_count, 1);
      fs.writeFileSync(path.join(cwd, "first"), "");
    }
    if (action !== "stop") {
      for (let n = 0; n < 150 && !meta().superseded_by_job_id; n++)
        await new Promise(resolve => setTimeout(resolve, 50));
      const running = await call("codex_result", { job_id });
      assert.equal(running.status, "running");
      assert.equal(running.job_id, meta().superseded_by_job_id);
      assert.ok(running.wait_command.includes(running.job_id));
      const busy = await call("codex_resume", { job_id, prompt: "busy", acknowledge_user_interventions: true }, true);
      assert.ok(busy.wait_command.includes(running.job_id));
      fs.writeFileSync(path.join(cwd, "next"), "");
    }
    const wake = JSON.parse((await waiting).stdout);
    assert.equal(wake.timed_out, false);
    const [tail] = wake.jobs;
    const result = await call("codex_result", { job_id });
    assert.equal(result.requested_job_id, job_id);
    assert.equal(result.latest_job_id, tail.job_id);
    assert.equal(result.user_intervened, true);
    assert.equal(result.thread_interventions.at(-1).kind, "user_" + action);
    if (action === "stop") {
      assert.equal(tail.recommended_action, "user_stopped_do_not_auto_restart");
      assert.equal(result.recommended_action, tail.recommended_action);
      return;
    }
    assert.notEqual(tail.job_id, job_id);
    assert.equal(tail.status, "completed");
    assert.equal(result.final_message, "answer next");
    assert.equal(result.user_interventions[0].prompt_preview, "next");
    assert.equal((await call("codex_result", { job_id, follow_chain: false })).job_id, job_id);
    assert.equal((await call("codex_status", { job_id })).latest_job_id, tail.job_id);
    const guard = await call("codex_resume", { job_id, prompt: "stale" }, true);
    assert.equal(guard.latest_job_id, tail.job_id);
    assert.match(guard.error, /acknowledge_user_interventions/);
    const child = await call("codex_resume", { job_id: tail.job_id, prompt: "again", skip_git_repo_check: true });
    assert.equal(child.parent_job_id, tail.job_id);
    const resumed = await call("codex_result", { job_id, wait_seconds: 5 });
    assert.equal(resumed.latest_job_id, child.job_id);
    assert.equal(resumed.final_message, "answer again");
  });
}
