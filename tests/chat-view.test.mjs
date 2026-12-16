import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { buildChatHtml, createWorkerChatManager, jobPath } from "../vscode-extension/src/views/workerChatPanel.js";

const Uri = { joinPath: (...parts) => parts.join("/") };
const webview = { cspSource: "vscode-resource:", asWebviewUri: value => value };
const job = id => ({ id, meta: { job_id: id, cwd: process.cwd(), status: "running", session_id: "session" } });
const queuedItems = [{ id: "q-1", prompt: "original instruction" }];

test("CSP binds only the local script to a fresh 16-byte nonce and escapes URIs", () => {
  const render = () => buildChatHtml(webview, 'ext"<', { Uri });
  const html = render();
  const nonce = html.match(/nonce="([^"]+)"/)[1];
  assert.equal(Buffer.from(nonce, "base64").length, 16);
  assert.ok(html.includes("default-src 'none'"));
  assert.ok(html.includes("script-src 'nonce-" + nonce + "'"));
  assert.ok(!render().includes(nonce));
  assert.match(html, /ext&quot;&lt;\/media\/chat\/index.js/);
  assert.doesNotMatch(html, /unsafe-inline|unsafe-eval/);
});

test("jobPath checks both separator styles and effective worktree boundaries", () => {
  const target = job("A");
  const root = target.meta.effective_cwd = path.resolve("tree");
  for (const value of [null, {}, "", "..", "../x", "dir\\..\\secret", "C:foo", "//remote/x",
    "a\0b", "file:stream", path.resolve("tree2", "secret"), "x/.. /secret"])
    assert.equal(jobPath(target, value), undefined);
  assert.equal(jobPath(target, path.join(root, "a.js")), "a.js");
  assert.equal(jobPath(target, "src/a b.js"), "src/a b.js");
});

function fixture(t) {
  const jobs = [job("A"), job("B")], calls = [], messages = [], errors = [], panels = [];
  const thread = () => ({ threadKey: jobs.at(-1).meta.session_id || "A",
    jobs: jobs.slice(), latestJob: jobs.at(-1), rootJob: jobs[0] });
  const store = {
    getThreadByJobId: id => jobs.some(j => j.id === id) && thread(),
    getThreadByKey: key => key === thread().threadKey && thread(),
    getJob: id => jobs.find(j => j.id === id)
  };
  const vscode = { Uri, window: {
    showErrorMessage: error => errors.push(error),
    createWebviewPanel(type, title, column, options) {
      assert.deepEqual(options.localResourceRoots, ["ext/media/chat"]);
      const panel = {
        reveals: 0, reveal() { this.reveals++; },
        webview: { ...webview, postMessage: msg => messages.push(msg),
          onDidReceiveMessage(fn) { panel.send = fn; } },
        onDidDispose(fn) { this.dispose = fn; }
      };
      panels.push(panel);
      return panel;
    }
  } };
  const client = {};
  for (const name of ["cancelJob", "steerJob", "queueJob", "retryJob", "resumeJob", "removeQueuedJob",
    "openBestDiff", "openCurrentGitDiff", "openFile", "openLogs", "openStderr", "openRawEvents",
    "openJobDir", "openResultFile", "openInTui", "copyText"]) {
    client[name] = async (target, ...args) => {
      calls.push([name, target.id ?? target, ...args]);
      return { ok: true };
    };
  }
  const transcriptBuilder = { buildThreadPayload: thread => ({
    threadKey: thread.threadKey, latestJobId: thread.latestJob.id, queuedItems
  }) };
  const manager = createWorkerChatManager({ vscode, extensionUri: "ext", store, transcriptBuilder,
    controlClient: client, actions: client, diffService: client });
  t.after(manager.dispose);
  return { manager, client, jobs, messages, panels, calls, errors, transcriptBuilder };
}

test("ancestor, child, job object and late session key reuse one panel until disposal", async t => {
  const { manager, jobs, messages } = fixture(t);
  jobs[1].meta.session_id = null;
  const panel = manager.open("A", "changes");
  await panel.send({ type: "ready" });
  assert.equal(messages[0].drawer, "changes");
  jobs[1].meta.session_id = "session";
  for (const ref of ["B", jobs[0], "session", "A"]) assert.equal(manager.open(ref), panel);
  assert.equal(panel.reveals, 4);
  panel.dispose();
  assert.notEqual(manager.open("B"), panel);
});

test("a slower old refresh cannot overwrite newer state or per-turn session IDs", async t => {
  const { manager, jobs, messages, transcriptBuilder } = fixture(t);
  jobs[0].meta.session_id = "previous";
  const panel = manager.open("A");
  const pending = Promise.withResolvers();
  const build = transcriptBuilder.buildThreadPayload;
  transcriptBuilder.buildThreadPayload = () => pending.promise;
  const first = panel.send({ type: "ready" });
  transcriptBuilder.buildThreadPayload = build;
  await panel.send({ type: "ready" });
  pending.resolve({ latestJobId: "A" });
  await first;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].payload.latestJobId, "B");
  assert.deepEqual(messages[0].sessions, { A: "previous", B: "session" });
});

test("watcher resolves new child, debounces bursts and stops after disposal", async t => {
  const { manager, jobs, messages } = fixture(t);
  const panel = manager.open("A");
  await panel.send({ type: "ready" });
  jobs.push(job("C"));
  for (const id of ["C", "A", "C"]) manager.notifyJobUpdated(id);
  assert.equal(messages.length, 1);
  await delay(210);
  assert.equal(messages.length, 2);
  assert.equal(messages.at(-1).payload.latestJobId, "C");
  manager.notifyJobUpdated("B");
  panel.dispose();
  await delay(180);
  assert.equal(messages.length, 2);
});

for (const type of ["steer", "queue", "resume", "retry"]) {
  test(type + " follows new job in place", async t => {
    const { manager, client, jobs, messages, panels } = fixture(t);
    const panel = manager.open("A");
    await panel.send({ type: "ready" });
    client[type + "Job"] = async (target, prompt) => {
      assert.equal(target.id, "B");
      if (type !== "retry") assert.equal(prompt, "hello");
      jobs.push(job("C"));
      return { ok: true, job_id: "C" };
    };
    await panel.send({ type, prompt: " hello " });
    assert.equal(messages.filter(m => m.type === "state").at(-1).payload.latestJobId, "C");
    assert.equal(manager.open("C"), panel);
    assert.equal(panels.length, 1);
  });
}

test("controls lock across awaits and promote only after removing the known item", async t => {
  const { manager, calls, client, errors } = fixture(t);
  const panel = manager.open("A");
  await panel.send({ type: "ready" });
  await Promise.all([panel.send({ type: "stop" }), panel.send({ type: "queue", prompt: "duplicate" })]);
  await panel.send({ type: "removeQueued", itemId: "q-1" });
  await panel.send({ type: "promoteQueuedToSteer", itemId: "q-1", prompt: "forged" });
  assert.deepEqual(calls, [["cancelJob", "B"], ["removeQueuedJob", "B", "q-1"],
    ["removeQueuedJob", "B", "q-1"], ["steerJob", "B", queuedItems[0].prompt]]);
  client.removeQueuedJob = async () => ({ ok: false, error: "gone" });
  await panel.send({ type: "promoteQueuedToSteer", itemId: "q-1" });
  assert.match(errors[0], /gone/);
  await panel.send({ type: "queue", prompt: "next" });
  assert.deepEqual(calls.slice(4), [["queueJob", "B", "next"]]);
});

test("TUI focus targets the latest job and blocks competing host submissions", async t => {
  const { manager, jobs, calls } = fixture(t);
  Object.assign(jobs.at(-1).meta, { status: "running", phase: "tui_active" });
  const { send } = manager.open("A");
  await send({ type: "ready" });
  await send({ type: "openInTui", jobId: "foreign" });
  await send({ type: "openInTui" });
  for (const type of ["steer", "queue", "promoteQueuedToSteer"])
    await send({ type, prompt: "draft", itemId: "q-1" });
  assert.deepEqual(calls, [["openInTui", "B"]]);
});

test("strict allowlist, thread membership and file scopes", async t => {
  const { manager, calls } = fixture(t);
  const { send } = manager.open("A");
  await send({ type: "ready" });
  for (const msg of [null, { type: "constructor" }, { type: "cancelJob" }, { type: "steer", prompt: " " },
    { type: "openLogs", jobId: "foreign" }, { type: "removeQueued", itemId: "unknown" },
    { type: "openFile", path: "../bad" }, { type: "openDiff", path: "a", scope: "other" },
    { type: "copyText", text: {} }]) await send(msg);
  assert.deepEqual(calls, []);
  for (const type of ["openLogs", "openStderr", "openRawEvents", "openJobDir", "openResultFile"]) {
    await send({ type, jobId: "A" });
    assert.deepEqual(calls.pop(), [type, "A"]);
  }
  await send({ type: "openFile", jobId: "B", path: "b" });
  for (const scope of ["snapshot", "git"]) await send({ type: "openDiff", jobId: "A", path: "a", scope });
  await send({ type: "copyText", text: "plain" });
  assert.deepEqual(calls, [["openFile", "B", "b"], ["openBestDiff", "A", "a", "snapshot"],
    ["openCurrentGitDiff", "A", "a"], ["copyText", "plain"]]);
});

test("live DOM keeps drafts, selection, manual folds and scroll, intercepts relative links", () => {
  class Element {
    children = [];
    style = {};
    value = "";
    scrollHeight = 900;
    clientHeight = 200;
    scrollTop = 0;
    append(child) { child.parent = this; this.children.push(child); }
    replaceChildren() { this.children = []; }
    replaceWith(child) {
      child.parent = this.parent;
      this.parent.children[this.parent.children.indexOf(this)] = child;
    }
    setAttribute() {}
    focus() { this.focused = true; }
  }
  const nodes = {}, posted = [];
  let receive, saved;
  const querySelector = key => nodes[key] ??= new Element();
  const source = readFileSync(new URL("../vscode-extension/media/chat/index.js", import.meta.url), "utf8");
  assert.equal(source.match(/\.innerHTML\s*=/g).length, 1);
  vm.runInNewContext(source, {
    window: { addEventListener: (_, fn) => { receive = data => fn({ data }); } },
    document: { querySelector, createElement: () => new Element(), addEventListener() {} },
    acquireVsCodeApi: () => ({ postMessage: msg => posted.push(msg), getState: () => saved,
      setState: state => { saved = state; } })
  });
  assert.equal(posted[0].type, "ready");
  const update = status => receive({ type: "state", payload: { threadKey: "S", meta: job("A").meta,
    taskName: "<Task>", wave: "W", mod: "Mod C", modColorIndex: 2,
    active: status === "running", turns: [{ jobId: "A", status, prompt: "<script>",
      workItems: [{ kind: "CMD" }], assistantMessages: [{ raw: "hi", html: "<p>hi</p>" }] }] } });
  update("running");
  const input = nodes.textarea, article = () => nodes["#stream"].children[0];
  const info = nodes.header.children[0];
  assert.equal(info.children[1].className, "mod-badge mod-c-2");
  assert.equal(info.children[1].textContent, "Mod C");
  assert.match(info.children.at(-1).textContent, /<Task> \/ W/);
  const group = article().children[1];
  assert.equal(group.open, true);
  group.children[0].onclick();
  nodes["#controls"].children[0].children[1].onclick();
  input.value = "draft";
  input.selectionStart = 3;
  input.oninput();
  input.onkeydown({ key: "Enter", metaKey: true, preventDefault() {} });
  assert.equal(posted.at(-1).type, "queue");
  assert.equal(saved.S.mode, "queue");
  nodes.main.scrollTop = 40;
  update("completed");
  assert.equal(nodes.main.scrollTop, 40);
  assert.equal(nodes["#jump"].hidden, false);
  update("running");
  assert.equal(article().children[1].open, false);
  assert.equal(input.selectionStart, 3);
  assert.equal(input.focused, true);
  receive({ type: "sent", prompt: "old" });
  assert.equal(input.value, "draft");
  const click = href => article().children[2].onclick({ preventDefault() {},
    target: { closest: () => ({ getAttribute: () => href }) } });
  click("dir/a%20b.js#L3");
  click("%2e%2e/bad");
  assert.equal(posted.at(-1).path, "dir/a b.js");
  receive({ type: "sent", prompt: "draft" });
  assert.equal(saved.S.draft, "");
  const beforeStatusPosts = posted.length;
  input.value = "/status";
  input.oninput();
  input.onkeydown({ key: "Enter", ctrlKey: true, preventDefault() {} });
  assert.equal(posted.length, beforeStatusPosts);
  assert.equal(input.value, "");
  const statusBox = nodes.main.children.find(node => node.id === "local-status");
  assert.ok(statusBox && statusBox.hidden === false);
  nodes.header.children.find(el => el.textContent === "Open in TUI").onclick();
  assert.equal(posted.at(-1).type, "openInTui");
  input.value = "pending draft";
  input.oninput();
  receive({ type: "state", payload: { threadKey: "S", active: true, meta: { phase: "tui_active" },
    turns: [{ jobId: "A", actor: "user_tui_takeover" }], queuedItems } });
  assert.equal(article().children[0].children[0].textContent, "You · TUI");
  assert.match(article().children.at(-1).textContent, /handed over/);
  assert.ok(nodes.header.children.some(el => el.textContent === "Focus TUI"));
  const notice = nodes["#tui-notice"];
  assert.equal(notice.hidden, false);
  assert.match(notice.children[0].textContent, /close TUI to resume web chat/);
  notice.children[1].onclick();
  assert.equal(posted.at(-1).type, "openInTui");
  assert.ok(nodes["#controls"].children[0].children.every(el => el.disabled));
  assert.equal(nodes["#controls"].children.at(-1).disabled, true);
  assert.equal(nodes["#queue"].children[0].children.at(-1).disabled, true);
  const count = posted.length;
  input.onkeydown({ key: "Enter", ctrlKey: true, preventDefault() {} });
  assert.equal(posted.length, count);
  update("running");
  assert.equal(notice.hidden, true);
  assert.equal(nodes["#controls"].children.at(-1).disabled, false);
  assert.equal(input.value, "pending draft");
});
