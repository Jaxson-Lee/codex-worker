import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import sidebar from "../vscode-extension/src/views/workersSidebarView.js";
import jobStore from "../vscode-extension/src/data/jobStore.js";

const { buildSidebarHtml, buildSidebarPayload, createWorkersSidebarViewProvider } = sidebar;
const vscode = {
  Uri: { joinPath: (...parts) => parts.join("/") },
  workspace: { workspaceFolders: [{ uri: { fsPath: "/here" } }], getConfiguration: () => ({ get() {} }) },
};
const webview = { cspSource: "vscode-resource:", asWebviewUri: uri => uri };
const job = (job_id, cwd, extra = {}) => ({ meta: { job_id, cwd, status: "completed",
  started_at: "2026-01-01T00:00:00Z", finished_at: "2026-01-01T00:01:00Z", ...extra } });
const first = job("first", "/other", { session_id: "session" });
const latest = job("latest", "/other", { parent_job_id: "first", status: "running",
  started_at: "2026-01-02", finished_at: null, current_activity: "<script>alert()</script>",
  queued_count: 2, actor: "user", changes_count: 3 });
const thread = { threadKey: "session", rootJob: first, latestJob: latest, jobs: [first, latest] };
const state = (store, options = {}) => buildSidebarPayload({ vscode, store, config: { get: key => options[key] } });
const cards = payload => payload.workspaces.flatMap(w => w.sessions.flatMap(s => s.threads));

test("optional levels, rollups and expansion follow workspace activity", () => {
  const jobs = [job("a", "/here", { task_name: "Old", wave: "W", mod: "Mod B" }),
    job("b", "/here", { task_name: "Old" }), job("c", "/here", { wave: "W", status: "failed" }),
    job("d", "/here"), job("e", "/here", { coordinator_id: "new", started_at: "2026-05-01" })];
  const [recent, older] = state({ getVisibleJobs: () => jobs }).workspaces[0].sessions;
  assert.ok(recent.defaultExpanded && older.defaultExpanded);
  assert.deepEqual(older.nodes.map(n => n.kind), ["task", "wave", "thread"]);
  const [task, wave] = older.nodes;
  assert.equal(task.defaultExpanded, false);
  assert.equal(task.doneCount, 2);
  assert.equal(task.children[0].children[0].thread.modColorIndex, 1);
  assert.equal(task.children[1].kind, "thread");
  assert.ok(wave.defaultExpanded && wave.failedCount === 1);
  assert.equal(older.threads.length, 4);
});

test("running TUI takes precedence over stale health and ends with the job", () => {
  const meta = { status: "running", phase: "tui_active", health: "stalled" };
  const display = jobStore.deriveDisplayState(meta);
  assert.equal(display.state, "tui_active");
  assert.equal(display.label, "In TUI");
  assert.equal(jobStore.deriveDisplayState({ ...meta, status: "completed" }).state, "completed");
});

test("fresh 16-byte nonce, local assets and restrictive CSP", () => {
  const seen = new Set();
  for (let i = 0; i < 8; i++) {
    const html = buildSidebarHtml(webview, "/ext", vscode);
    const nonce = html.match(/<script nonce="([^"]+)"/)[1];
    assert.equal(Buffer.from(nonce, "base64").length, 16);
    assert.ok(!seen.has(nonce));
    seen.add(nonce);
    assert.ok(html.includes("script-src 'nonce-" + nonce + "'"));
    assert.match(html, /default-src 'none'; style-src vscode-resource:/);
    assert.doesNotMatch(html, /unsafe-|https?:/);
    for (const asset of ["styles.css", "index.js"]) assert.ok(html.includes("/ext/media/sidebar/" + asset));
  }
});

test("legacy chains deduplicate and workspaces sort by running, current, recent activity", () => {
  const jobs = [job("old", "/old"), first, job("current", "/here"), latest,
    job("new", "/new", { last_event_at: "2026-01-03" })];
  const payload = state({ getVisibleJobs: () => jobs, getResumeChain: id => ({
    ancestors: id === "latest" ? [first] : [], children: id === "first" ? [latest] : [],
  }) });
  assert.deepEqual(payload.workspaces.map(w => w.cwd), ["/other", "/here", "/new", "/old"]);
  assert.equal(cards(payload).length, 4);
  const [card] = cards(payload);
  assert.deepEqual([card.threadKey, card.rootJobId, card.latestJobId, card.turnCount], ["session", "first", "latest", 2]);
  assert.deepEqual([card.queuedCount, card.changesCount, card.userIntervened], [2, 3, true]);
  assert.equal(card.activityOrPreview, latest.meta.current_activity);
  assert.equal(cards(payload)[1].elapsedMs, 60000);
});

test("store threads take precedence, latest status filters, flat and scoped grouping", () => {
  const done = job("done", "/other", { coordinator_id: "team", last_message_preview: "Finished" });
  const store = { getThreads: () => [{ latestJob: done, rootJob: done }, thread],
    getVisibleJobs: () => assert.fail(), getCounts: () => ({ running: 1, completed: 2, stalled: 0 }) };
  assert.equal(state(store).workspaces[0].sessions.length, 2);
  const flat = state(store, { groupBy: "flat" });
  assert.equal(flat.workspaces[0].sessions.length, 1);
  assert.equal(cards(flat)[1].activityOrPreview, "Finished");
  assert.deepEqual(flat.counts, { running: 1, completed: 2, failed: 0, attention: 0 });
  assert.equal(state(store, { onlyCurrentWorkspace: true }).workspaces.length, 0);
  store.getStatusFilter = () => "completed";
  assert.deepEqual(cards(state(store)).map(c => c.latestJobId), ["done"]);
});

test("legacy session and root links merge without a chain API", () => {
  const a = job("a", "/here");
  const b = job("b", "/here", { root_job_id: "a", session_id: "s", started_at: "2026-02-01" });
  const c = job("c", "/here", { session_id: "s", started_at: "2026-03-01" });
  const result = cards(state({ getVisibleJobs: () => [c, b, a] }));
  assert.equal(result.length, 1);
  assert.equal(result[0].turnCount, 3);
  assert.equal(result[0].rootJobId, "a");
  assert.equal(result[0].latestJobId, "c");
});

test("expanded workspaces share height, collapsed headers release space, bodies scroll independently", () => {
  const css = readFileSync(new URL("../vscode-extension/media/sidebar/styles.css", import.meta.url), "utf8");
  assert.match(css, /\.ws-container\s*\{[^}]*flex-direction: column;[^}]*height: 100vh;[^}]*overflow-y: auto;/);
  assert.match(css, /\.ws-pane\s*\{[^}]*flex: 1 1 0;[^}]*min-height: 160px;/);
  assert.match(css, /\.ws-pane\.collapsed\s*\{[^}]*flex: 0 0 auto;[^}]*min-height: 0;/);
  assert.match(css, /\.ws-body\s*\{[^}]*overflow-y: auto;/);
  assert.match(css, /prefers-reduced-motion/);
});

test("provider lifecycle, badge, allowlist, stale and malformed input, error handling", async () => {
  let receive, change, close, disposed = 0, running = 1, filter = "all";
  const calls = [], messages = [];
  const sub = { dispose() { disposed++; } };
  const view = { webview: { ...webview, onDidReceiveMessage(fn) { receive = fn; return sub; },
    postMessage(msg) { messages.push(msg); } }, onDidDispose(fn) { close = fn; return sub; } };
  const store = { getThreads: () => [thread], getJob: id => [first, latest].find(j => j.meta.job_id === id),
    getCounts: () => ({ running, completed: 3 }), getStatusFilter: () => filter,
    onDidChange(fn) { change = fn; return sub; }, setStatusFilter(value) { filter = value; },
    refresh(force) { calls.push(force); } };
  const provider = createWorkersSidebarViewProvider({ vscode: { ...vscode, window: { showErrorMessage: m => calls.push(m) } },
    extensionUri: "/ext", store, actions: {
      openThread: (j, key) => calls.push([j, key]), openThreadDiff: j => calls.push(j),
      openInTui: j => calls.push(["tui", j]),
      copyText: text => calls.push(text), openSettings: () => calls.push("settings"),
      showAllWorkspaces: () => calls.push("all"), openJobsDir() { throw Error("missing"); },
    }, controlClient: { cancelJob: j => calls.push(["stop", j]) } });
  await provider.resolveWebviewView(view);
  assert.deepEqual(view.webview.options, { enableScripts: true, localResourceRoots: ["/ext/media/sidebar"] });
  assert.equal(view.badge.value, 1);
  assert.match(view.description, /1 running.*3 done/);
  await receive({ type: "ready" });
  assert.equal(messages.length, 2);
  for (const msg of [null, {}, { type: "openFile" }, { type: "constructor" }, { type: "stopThread", jobId: ".." },
    { type: "openThread", jobId: "latest", threadKey: "other" }, { type: "openThreadDiff", jobId: "first" },
    { type: "openInTui", jobId: "first" }, { type: "openInTui", jobId: "foreign" },
    { type: "stopThread", jobId: "unknown" }, { type: "copyText", text: ["bad"] },
    { type: "copyText", text: "a".repeat(256) }, { type: "setStatusFilter", filter: "bad" }]) await receive(msg);
  assert.deepEqual(calls, []);
  assert.equal(filter, "all");
  await receive({ type: "openInTui", jobId: "latest" });
  assert.deepEqual(calls.pop(), ["tui", latest]);
  for (const type of ["openThread", "stopThread", "openThreadDiff", "copyText", "openSettings", "showAllWorkspaces", "refresh", "openJobsDir"]) {
    await receive({ type, jobId: "latest", threadKey: "session", text: "latest" });
  }
  assert.deepEqual(calls, [[latest, "session"], ["stop", latest], latest, "latest", "settings", "all", true, "Codex Workers: missing"]);
  running = 0;
  await receive({ type: "setStatusFilter", filter: "failed" });
  await change();
  assert.equal(view.badge, undefined);
  assert.match(view.description, /Filter failed/);
  close();
  provider.dispose();
  assert.equal(disposed, 3);
});

test("client renders literal text, persists collapse, ticks locally and routes distinct actions", () => {
  class Element {
    children = [];
    dataset = {};
    classList = { toggle: (_, value) => { this.collapsed = value; } };
    append(child) { this.children.push(child); }
    replaceChildren() { this.children = []; }
    setAttribute() {}
    addEventListener(type, fn) { this[type] = () => fn({ stopPropagation() {} }); }
    querySelectorAll(selector) {
      return this.children.flatMap(c => [c, ...c.querySelectorAll("*")])
        .filter(c => selector === "*" || c.className.split(" ").includes(selector.slice(1)));
    }
    querySelector(s) { return this.querySelectorAll(s)[0]; }
    find(text) { return this.querySelectorAll("*").find(c => c.textContent === text); }
  }
  const main = new Element(), sent = [];
  let render, tick, saved, now = 0;
  const source = readFileSync(new URL("../vscode-extension/media/sidebar/index.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerHTML/);
  vm.runInNewContext(source, {
    acquireVsCodeApi: () => ({ getState: () => saved, setState: s => { saved = s; }, postMessage: m => sent.push(m.type) }),
    document: { createElement: () => new Element(), querySelector: () => main },
    window: { addEventListener: (_, fn) => { render = payload => fn({ data: { type: "state", payload } }); } },
    Date: { now: () => now }, setInterval(fn, ms) { assert.equal(ms, 1000); tick = fn; },
  });
  const payload = state({ getThreads: () => [thread] });
  cards(payload)[0].displayState = jobStore.deriveDisplayState({ ...latest.meta, phase: "tui_active" });
  render(payload);
  assert.equal(main.find("In TUI").dataset.state, "tui_active");
  main.find("TUI").click();
  assert.equal(sent.pop(), "openInTui");
  assert.ok(main.find(latest.meta.current_activity));
  assert.ok(main.find("1 running · 0/1 done"));
  main.querySelector(".branch-header").click();
  render(payload);
  assert.equal(main.querySelector(".branch-children").hidden, true);
  main.querySelector(".branch-header").click();
  const timer = main.querySelector(".timer"), before = timer.textContent;
  now += 1000;
  tick();
  assert.notEqual(timer.textContent, before);
  main.querySelector(".open").click();
  main.find("■ Stop").click();
  main.find("± Diff").click();
  main.find("Copy session").click();
  main.querySelector(".ws-header").click();
  render(payload);
  assert.equal(main.querySelector(".ws-pane").collapsed, true);
  assert.equal(saved.collapsed[0], payload.workspaces[0].key);
  render(state({ getThreads: () => [], getStatusFilter: () => "failed" }));
  main.find("Reset filter").click();
  render(state({ getThreads: () => [], getDiagnostics: () => ({ state: "missing_dir" }) }));
  assert.ok(main.find("Jobs directory not found"));
  main.find("Open settings").click();
  assert.deepEqual(sent, ["ready", "openThread", "stopThread", "openThreadDiff", "copyText", "setStatusFilter", "openSettings"]);
});
