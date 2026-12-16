import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { renderSafeMarkdown, escapeHtml } from "../vscode-extension/src/views/markdownSafe.js";
import { buildChatHtml } from "../vscode-extension/src/views/workerChatPanel.js";
import { buildSidebarHtml } from "../vscode-extension/src/views/workersSidebarView.js";
import { buildWebviewHtml, buildJobPayload, pairTimelineEvents, createWorkerDetailManager }
  from "../vscode-extension/src/views/workerDetailPanel.js";

test("Markdown escapes markup and rejects executable or ambiguous URLs", () => {
  assert.equal(escapeHtml(`<&>"'`), "&lt;&amp;&gt;&quot;&#39;");
  const html = renderSafeMarkdown([
    "<script>alert(1)</script>", "<img onerror=alert(1)>", "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:bad)", "[x](data:text/html,bad)", "[x](//example.com)",
    "[x](javascript&colon;bad)", "[x](%6aavascript%3abad)", "[x](../secret)",
    "```<img onerror=x>", "<script>", "```"
  ].join("\n"));
  assert.doesNotMatch(html, /<(script|img)\b|href="(?:javascript:|data:|\/\/|\.\.)/i);
  assert.match(html, /&lt;script&gt;/);
  assert.match(html, /&lt;img onerror/);
  assert.doesNotMatch(html, /href="[^"]/);
});

test("Markdown supports block and inline formatting", () => {
  const html = renderSafeMarkdown([
    "# Title", "#### Small", "**bold** *italic* `**code**`", "1. First", "- Next", "> quote", "---",
    "| Key | Value |", "| :--- | ---: |", "| a | b |", "```js", "x < y", "```",
    "[docs](https://example.com) [file](src/file.js)"
  ].join("\n"));
  for (const part of ["<h1>Title</h1>", "<h4>Small</h4>", "<strong>bold", "<em>italic",
    "<code>**code**</code>", "<ol><li>First", "<ul><li>Next", "<blockquote>quote", "<hr>",
    "<table>", "<th>Key", "<td>b", 'class="language">js', "<pre><code>x &lt; y",
    'href="https://example.com"', 'href="src/file.js"']) assert.ok(html.replace(/>\s+</g, "><").includes(part), part);
});

const Uri = { joinPath: path.posix.join };
const webview = { cspSource: "vscode-webview://local", asWebviewUri: s => "local:" + s };
for (const [view, render] of [["chat", buildChatHtml], ["sidebar", buildSidebarHtml]]) {
  test(view + " limits scripts to a fresh nonce and packaged resources", () => {
    const build = () => render(webview, "/ext", { Uri });
    const html = build();
    const nonce = /script-src 'nonce-([^']+)'/.exec(html)[1];
    assert.equal(Buffer.from(nonce, "base64").length, 16);
    assert.ok(!build().includes(nonce));
    assert.match(html, /default-src 'none'.*base-uri 'none'; form-action 'none'/);
    assert.deepEqual(html.match(/<script[^>]*>/g),
      [`<script nonce="${nonce}" src="local:/ext/media/${view}/index.js">`]);
  });
}

test("CSP binds a fresh nonce to the only external script", () => {
  const build = () => buildWebviewHtml(webview, "/ext", { Uri });
  const html = build();
  const nonce = /script-src 'nonce-([^']+)'/.exec(html)[1];
  assert.equal(Buffer.from(nonce, "base64").length, 16);
  assert.ok(!build().includes(nonce));
  assert.ok(html.includes(`default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;`));
  assert.deepEqual(html.match(/<script[^>]*>/g), [`<script nonce="${nonce}" src="local:/ext/media/detail/index.js">`]);
});

test("parallel commands and MCP calls pair by type and ID, preserving resilience and plan", () => {
  const event = (kind, item_id, detail) => ({ kind, summary: "same", detail, data: { item_id } });
  const others = ["NET_RETRY", "NET_FALLBACK", "AUTO_RECOVER", "STALL", "PLAN"]
    .map(kind => ({ kind, summary: kind, data: { completed: 1, total: 2, items: [] } }));
  const events = pairTimelineEvents([event("CMD_START", 1), event("CMD_START", 2), event("MCP_START", 1),
    ...others, event("CMD_DONE", 2, "second"), event("MCP_DONE", 1, "tool"), event("CMD_DONE", 1, "first")]);
  assert.deepEqual(events.slice(0, 3).map(e => e.detail), ["first", "second", "tool"]);
  assert.deepEqual(events.slice(3), others);
  const [legacy] = pairTimelineEvents([
    { kind: "CMD_START", summary: "test", ts: "2026-01-01T00:00:00Z" },
    { kind: "CMD_DONE", summary: "test -> exit 1", ts: "2026-01-01T00:00:02Z" }
  ]);
  assert.equal(legacy.duration_ms, 2000);
  assert.equal(legacy.exit_code, 1);
});

const services = {
  store: { getResumeChain: () => ["a", "b"], isCancelling: () => false },
  diffService: { getJobChanges: () => [{ path: "a.txt", status: "A" }] }
};
test("payload retains latest plan beyond the tail and tolerates missing or partial files", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "worker-detail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const job = { id: "a", dir, meta: { prompt_preview: "preview" } };
  const empty = await buildJobPayload(job, services);
  assert.equal(empty.prompt, "preview");
  assert.equal(empty.plan, null);
  assert.equal(empty.hasResult, false);
  const plan = { completed: 1, total: 2, items: [{ text: "one", completed: true }] };
  const events = Array.from({ length: 403 }, (_, seq) => ({ seq, kind: "MESSAGE", summary: String(seq) }));
  events[1] = { kind: "PLAN", summary: "plan", data: plan };
  await Promise.all(Object.entries({
    "prompt.txt": "full", "last-message.md": "# Result",
    "timeline.jsonl": events.map(e => JSON.stringify(e)).join("\n") + "\n{",
    "stderr.log": events.map(e => e.summary).join("\n") + "\n"
  }).map(([name, text]) => writeFile(path.join(dir, name), text)));
  const p = await buildJobPayload(job, services);
  assert.equal(p.prompt, "full");
  assert.equal(p.resultRaw, "# Result");
  assert.equal(p.resultHtml, "<h1>Result</h1>");
  assert.equal(p.stderr.split("\n").length, 120);
  assert.equal(p.totalEvents, 403);
  assert.equal(p.events.length, 400);
  assert.equal(p.events[0].seq, 3);
  assert.deepEqual(p.plan, plan);
  assert.equal(p.changes[0].path, "a.txt");
  assert.equal(p.resumeChain[1].id, "b");
});

test("manager reuses panels, validates messages, debounces changes and opens children", async t => {
  const panels = [], calls = [];
  let change, unsubscribed = false;
  const vscode = { Uri, ViewColumn: { Active: 1 }, window: {
    createWebviewPanel(type, title, column, options) {
      assert.deepEqual(options.localResourceRoots, ["/ext/media/detail"]);
      const panel = {
        title, messages: [], reveals: 0, reveal() { this.reveals++; },
        onDidDispose(fn) { this.dispose = fn; },
        webview: { ...webview, onDidReceiveMessage(fn) { panel.receive = fn; },
          postMessage(msg) { panel.messages.push(msg); } }
      };
      panels.push(panel);
      return panel;
    },
    showErrorMessage(message) { assert.fail(message); }
  } };
  const manager = createWorkerDetailManager({
    vscode, extensionUri: "/ext",
    store: { ...services.store, getJob: id => ({ id, meta: { job_id: id, label: id } }),
      onDidChange(fn) { change = fn; return { dispose() { unsubscribed = true; } }; } },
    diffService: { ...services.diffService, openBestDiff: (...args) => calls.push(args) },
    controlClient: {
      resumeJob(job, prompt) { calls.push([job.id, prompt]); return { ok: true, job_id: "child" }; },
      retryJob() { return { ok: true, job_id: "retry" }; }
    },
    actions: { openFile: () => calls.push("file") }
  });
  t.after(() => manager.dispose());
  const a = manager.open("a", "activity");
  assert.equal(manager.open("a"), a);
  assert.equal(a.reveals, 1);
  manager.open("b");
  assert.equal(panels.length, 2);
  await a.receive({ type: "ready" });
  assert.equal(a.messages[0].tab, "activity");
  for (const msg of [null, { type: "constructor" }, { type: "resume", prompt: " " },
    { type: "resume", prompt: 1 }, { type: "openFile", path: "../x" },
    { type: "openDiff", path: "x", scope: "other" }, { type: "switchJob", jobId: "outside" }])
    await a.receive(msg);
  assert.deepEqual(calls, []);
  assert.equal(panels.length, 2);
  await a.receive({ type: "resume", prompt: " continue " });
  assert.deepEqual(calls, [["a", "continue"]]);
  assert.equal(panels[2].title, "child");
  await a.receive({ type: "retry" });
  assert.equal(panels[3].title, "retry");
  change(); change(); manager.notifyJobUpdated("a");
  await delay(220);
  assert.equal(a.messages.length, 2);
  a.dispose();
  assert.notEqual(manager.open("a"), a);
  manager.dispose();
  assert.ok(unsubscribed);
});
