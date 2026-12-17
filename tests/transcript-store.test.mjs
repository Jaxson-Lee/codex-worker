import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { createJobStore, deriveDisplayState, modColorIndex } from "../vscode-extension/src/data/jobStore.js";
import { createJobWatcher } from "../vscode-extension/src/data/jobWatcher.js";
import { createTranscriptBuilder } from "../vscode-extension/src/data/transcriptBuilder.js";
import { createDiffService } from "../vscode-extension/src/services/diffService.js";
import { renderSafeMarkdown } from "../vscode-extension/src/views/markdownSafe.js";
import { createControlClient } from "../vscode-extension/src/services/controlClient.js";

const stamp = seconds => new Date(1700000000000 + seconds * 1000).toISOString();
const jsonl = entries => entries.map(e => JSON.stringify(e)).join("\n");
const event = (type, item, seconds = 0) => ({ type: "item." + type, item, ts: stamp(seconds) });

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "cw-transcript-"));
  const vscode = {
    workspace: { workspaceFolders: [], getConfiguration: () => ({ get: (_, def) => def }),
      registerTextDocumentContentProvider: () => ({ dispose() {} }) },
    window: { showWarningMessage: async () => undefined },
  };
  const store = createJobStore({ vscode, jobsDir: root });
  const diffService = createDiffService({ vscode, store });
  t.after(async () => {
    store.dispose();
    diffService.dispose();
    await fs.rm(root, { recursive: true, force: true });
  });
  async function write(id, file, data) {
    await fs.writeFile(path.join(root, id, file), typeof data === "string" ? data : JSON.stringify(data));
  }
  async function put(job_id, extra = {}) {
    await fs.mkdir(path.join(root, job_id), { recursive: true });
    await write(job_id, "meta.json", { job_id, status: "completed", cwd: path.join(root, "project"),
      started_at: stamp(0), finished_at: stamp(2), ...extra });
  }
  return { root, store, vscode, diffService, put, write };
}

test("hierarchy inherits per field and palette slots agree with chat", async t => {
  for (let i = 0; i < 8; i++) {
    assert.equal(modColorIndex("Mod " + "ABCDEFGH"[i]), i);
    assert.equal(modColorIndex(String(i + 1)), i);
  }
  assert.equal(modColorIndex("General"), modColorIndex(" General "));
  const { store, put, diffService } = await fixture(t);
  await put("root", { hierarchy_source: "inferred", task_name: " Task ", wave: "W1", mod: "Mod G" });
  await put("child", { parent_job_id: "root", wave: "W2", started_at: stamp(4) });
  await store.refresh();
  const thread = store.getThreadByJobId("child");
  const payload = await createTranscriptBuilder({ diffService }).buildThreadPayload(thread, { store });
  assert.equal(thread.hierarchySource, "inferred");
  assert.equal(payload.hierarchySource, "inferred");
  for (const item of [thread, payload])
    assert.deepEqual([item.taskName, item.wave, item.mod, item.modColorIndex], ["Task", "W2", "Mod G", 6]);
});

test("prune rejects an out-of-root member before deleting any part of its thread", async t => {
  const { store, put, vscode, root } = await fixture(t);
  await put("first");
  await put("child", { parent_job_id: "first", started_at: stamp(1) });
  await put("recent", { started_at: stamp(3) });
  await store.refresh();
  const threads = store.getThreads();
  const chain = threads.find(thread => thread.rootJobId === "first");
  chain.jobs = chain.jobs.map(job => job.meta.job_id === "child"
    ? { ...job, dir: path.resolve(root, "..", "child") } : job);
  vscode.window.showWarningMessage = async () => "Delete";
  const client = createControlClient({ store, vscode });
  await assert.rejects(client.pruneOldJobs(threads, 1), /Invalid job directory/);
  await fs.access(path.join(root, "first", "meta.json"));
  await fs.access(path.join(root, "child", "meta.json"));
});

test("prune protects live, running and queued jobs and rechecks resumes after confirmation", async t => {
  const { store, put, write, vscode } = await fixture(t);
  await put("a");
  await put("b", { parent_job_id: "a", started_at: stamp(10) });
  await put("new", { started_at: stamp(5) });
  await put("live", { pid: process.pid });
  await put("q");
  await write("q", "queue.json", { items: [{}] });
  await put("race");
  await put("other", { cwd: "/elsewhere" });
  await store.refresh();
  const client = createControlClient({ store, vscode });
  vscode.window.showWarningMessage = async (msg, options, action) => {
    assert.equal(options.modal, true);
    assert.match(msg, /2 finished threads \(3 job folders\)/);
    await put("resume", { status: "running", parent_job_id: "race" });
    return action;
  };
  assert.equal(await client.pruneOldJobs(store.getThreads(), 1), 2);
  assert.deepEqual(store.getAllJobs().map(j => j.meta.job_id).sort(), ["live", "new", "other", "q", "race", "resume"]);
});

test("display states distinguish user stop, steering and ordinary cancellation", () => {
  const steering = deriveDisplayState({ status: "running", phase: "steering", health: "stalled" });
  assert.equal(steering.state, "steering");
  assert.equal(steering.label, "Steering…");
  const stopped = deriveDisplayState({ status: "cancelled", cancelled_by: "user", cancel_reason: "user_stop" });
  assert.equal(stopped.state, "user_stopped");
  assert.equal(stopped.label, "Stopped by you");
  assert.equal(deriveDisplayState({ status: "cancelled", cancelled_by: "user" }).state, "cancelled");
});

test("legacy ancestry, late session, root links, separate sessions and cycles", async t => {
  const { store, put } = await fixture(t);
  await put("a");
  await put("b", { parent_job_id: "a" });
  await put("c", { parent_job_id: "b" });
  await store.refresh();
  assert.deepEqual(store.getThreadByKey("a").jobs.map(j => j.meta.job_id), ["a", "b", "c"]);
  await put("d", { root_job_id: "a", session_id: "s", started_at: stamp(3), actor: "user" });
  await put("e", { session_id: "s", started_at: stamp(4), queued_count: 2 });
  await put("x", { parent_job_id: "y" });
  await put("y", { parent_job_id: "x" });
  await store.refresh();
  assert.equal(store.getThreads().length, 2);
  const thread = store.getThreadByKey("s");
  assert.equal(store.getThreadByJobId("a"), thread);
  assert.equal(thread.rootJob.meta.job_id, "a");
  assert.equal(thread.latestJob.meta.job_id, "e");
  assert.equal(thread.userIntervened, true);
  assert.equal(thread.queuedCount, 2);
  assert.equal(thread.turnCount, 5);
  assert.equal(store.getThreadByJobId("x").turnCount, 2);
});

test("queue fallback and hidden job metadata trigger changes without duplicate notifications", async t => {
  const { store, put, write } = await fixture(t);
  const m = { status: "running" };
  await put("q", m);
  await write("q", "queue.json", { items: [{ id: "i", prompt: "later" }] });
  await store.refresh();
  assert.equal(store.getThreads()[0].queuedCount, 1);
  store.setStatusFilter("completed");
  let count = 0;
  store.onDidChange(() => count++);
  for (const [key, value] of Object.entries({ queued_count: 0, actor: "user",
    intervention_kind: "user_queue", superseded_by_job_id: "z", hierarchy_source: "explicit", task_name: "T", wave: "W", mod: "M" })) {
    m[key] = value;
    await put("q", m);
    await store.refreshJob("q");
    await store.refresh();
  }
  assert.equal(count, 8);
});

test("full events, safe HTML, paired tools, bounded UTF-8 output and chain totals", async t => {
  const f = await fixture(t);
  const { store, write, put } = f;
  await put("a", { label: "Root", coordinator_id: "coord", usage: { input_tokens: 7, output_tokens: 2 } });
  await put("b", { parent_job_id: "a", actor: "user", intervention_kind: "user_queue",
    started_at: stamp(5), finished_at: stamp(8), usage: { input_tokens: 2, cached_input_tokens: 1 } });
  await write("a", "queue.json", { items: [{ prompt: "stale" }] });
  const queued = [{ id: "q", actor: "user", prompt: "next", created_at: stamp(6) }];
  await write("b", "queue.json", { items: queued });
  await write("a", "changes.json", { attribution: "snapshot", files: [
    { path: "same", action: "added" }, { path: "other", action: "edit", before_snapshot: "x", after_snapshot: "y" }] });
  await write("b", "changes.json", { attribution: "snapshot", files: [{ path: "same", action: "deleted" }] });
  await write("b", "stderr.log", Array.from({ length: 130 }, (_, i) => i).join("\n") + "\n");
  const raw = "**full** <script>" + "文".repeat(80000);
  const cmd = { type: "command_execution", id: "cmd", command: "node --test" };
  const mcp = { type: "mcp_tool_call", id: "tool", server: "local", tool: "fetch" };
  await write("a", "prompt.txt", "the full prompt");
  await write("a", "last-message.md", "wrong");
  await write("a", "events.jsonl", "not json\n" + jsonl([
    event("completed", { type: "reasoning", text: raw }),
    event("started", cmd), event("started", mcp),
    event("completed", { ...mcp, result: { content: "ok" } }, 1),
    event("completed", { ...cmd, exit_code: 1, aggregated_output: "文".repeat(9000) }, 2),
    event("completed", { type: "web_search", query: "query" }),
    event("completed", { type: "file_change", changes: [{ path: "same", kind: "add" }] }),
    event("updated", { type: "todo_list", items: [{ text: "done", completed: true }] }),
    event("completed", { type: "agent_message", text: raw }),
    event("completed", { type: "agent_message", text: "end" }),
  ]) + "\n{");
  await store.refresh();
  const payload = await createTranscriptBuilder(f).buildThreadPayload(store.getThreadByJobId("b"), { store });
  assert.equal(payload.title, "Root");
  assert.equal(payload.workspaceName, "project");
  assert.equal(payload.coordinatorId, "coord");
  assert.deepEqual(payload.totalUsage, { input_tokens: 9, cached_input_tokens: 1, output_tokens: 2 });
  assert.equal(payload.totalElapsedMs, 5000);
  assert.deepEqual(payload.queuedItems, queued);
  assert.equal(payload.changes.hasTaskSnapshots, true);
  assert.deepEqual(payload.changes.files, [{ path: "same", action: "deleted", jobId: "b" },
    { path: "other", action: "edit", jobId: "a" }]);
  assert.equal(payload.diagnostics.stderrTail.split("\n").length, 120);
  assert.ok(payload.diagnostics.stderrTail.startsWith("10\n"));
  assert.equal(payload.turns[1].systemBanner.kind, "queue_dispatch");
  const turn = payload.turns[0];
  assert.equal(turn.prompt, "the full prompt");
  assert.equal(turn.actor, "coordinator");
  assert.deepEqual(turn.assistantMessages.map(m => m.raw), [raw, "end"]);
  assert.match(turn.assistantMessages[0].html, /<strong>full<\/strong> &lt;script&gt;/);
  assert.deepEqual(turn.workItems.map(w => w.kind), ["THINK", "CMD", "MCP", "SEARCH", "FILE", "PLAN"]);
  const [thought, command, tool] = turn.workItems;
  assert.equal(thought.summary, raw);
  assert.equal(command.exitCode, 1);
  assert.equal(command.durationMs, 2000);
  assert.ok(Buffer.byteLength(command.detail) <= 16384);
  assert.equal(tool.durationMs, 1000);
  assert.match(tool.detail, /ok/);
  assert.equal(turn.workItems.at(-1).plan[0].completed, true);
});

test("legacy timeline and final message fallback, terminal cache invalidation and live bypass", async t => {
  const { store, put, write } = await fixture(t);
  await put("old");
  await write("old", "timeline.jsonl", jsonl([
    { kind: "CMD_START", data: { item_id: "1", command: "echo" } },
    { kind: "CMD_DONE", data: { item_id: "1", exit_code: 0, duration_ms: 54 }, detail: "output" },
    { kind: "MESSAGE", summary: "preview" },
  ]));
  await store.refresh();
  let calls = 0;
  const builder = createTranscriptBuilder({ renderSafeMarkdown(raw) { calls++; return renderSafeMarkdown(raw); } });
  const build = async () => (await builder.buildThreadPayload(store.getThreads()[0], { store })).turns[0];
  const first = await build();
  assert.equal(first.workItems.length, 1);
  assert.equal(first.workItems[0].durationMs, 54);
  assert.equal(first.assistantMessages[0].raw, "preview");
  await build();
  assert.equal(calls, 1);
  await write("old", "last-message.md", "full answer");
  assert.equal((await build()).assistantMessages[0].raw, "full answer");
  assert.equal(calls, 2);
  builder.clearCache();
  await build();
  assert.equal(calls, 3);
  await write("old", "events.jsonl", jsonl(Array.from({ length: 405 }, (_, n) =>
    event("completed", { type: "reasoning", text: String(n) }))));
  const updated = await build();
  assert.equal(updated.workItems.length, 400);
  assert.equal(updated.workSummary.thoughts, 405);
  assert.equal(updated.assistantMessages[0].raw, "full answer");
  await put("old", { status: "running", finished_at: null });
  await store.refresh(true);
  await build();
  await build();
  assert.equal(calls, 6);
});

test("watcher debounces each artifact independently and preserves timeline callbacks", async t => {
  const { store, put } = await fixture(t);
  await put("a", { status: "running" });
  const callbacks = new Map(), changes = [], timeline = [], queued = [];
  const watcher = createJobWatcher({ store, debounceMs: 5,
    watch(dir, callback) {
      callbacks.set(dir, callback);
      return Object.assign(new EventEmitter(), { close: () => callbacks.delete(dir) });
    },
    onTimelineChange: id => timeline.push(id),
    onJobArtifactChange(id, name) {
      changes.push([id, name]);
      queued.push(store.getThreadByJobId(id).queuedCount);
    } });
  t.after(() => watcher.dispose());
  await watcher.ready;
  const notify = callbacks.get(store.getJob("a").dir);
  await put("a", { status: "running", queued_count: 3 });
  const files = ["meta.json", "events.jsonl", "timeline.jsonl", "queue.json"];
  for (const name of [...files, ...files, "ignored.tmp"]) notify("change", Buffer.from(name));
  await delay(50);
  assert.deepEqual(changes.sort(), files.map(name => ["a", name]).sort());
  assert.deepEqual(queued, [3, 3, 3, 3]);
  assert.deepEqual(timeline, ["a"]);
});

test("CLI prompts use stdin, queue removal validates IDs, resume and stop identify the user", async t => {
  const f = await fixture(t);
  const { store, put } = f;
  await put("a", { status: "running", actor: "coordinator" });
  await put("b", { session_id: "sid" });
  await store.refresh();
  const calls = [];
  const ctl = createControlClient({ ...f, timeoutMs: 0, execute(node, args, opts, done) {
    const stdin = new EventEmitter();
    stdin.end = input => { calls.push({ args: args.slice(1), input }); done(null, '{"ok":true}'); };
    return { stdin };
  } });
  const job = store.getJob("a");
  await assert.rejects(ctl.queueJob(job, "  "), /prompt/);
  await assert.rejects(ctl.steerJob(job, 42), /prompt/);
  await assert.rejects(ctl.removeQueuedJob(job, "../bad"), /item id/);
  await assert.rejects(ctl.queueJob({ ...job, meta: { ...job.meta, job_id: ".." } }, "x"), /directory/);
  await assert.rejects(ctl.steerJob(store.getJob("b"), "x"), /running/);
  await ctl.cancelJob(job);
  assert.equal(calls.length, 0);
  await ctl.steerJob(job, "secret");
  await ctl.queueJob(job, "secret");
  await ctl.resumeJob(store.getJob("b"), "secret");
  await ctl.removeQueuedJob(job, "q-1");
  await ctl.cancelJob(job, { confirm: false });
  assert.deepEqual(calls.map(c => c.args[0]), ["steer", "queue", "resume", "queue-remove", "cancel"]);
  for (const { args, input } of calls.slice(0, 3)) {
    assert.equal(input, "secret");
    assert.equal(args.includes("secret"), false);
    assert.deepEqual(args.slice(3), ["--prompt-stdin", "--actor", "user", "--jobs-dir", f.root]);
  }
  assert.deepEqual(calls[3].args.slice(3, 5), ["--item-id", "q-1"]);
  assert.deepEqual(calls[4].args.slice(3, 7), ["--actor", "user", "--reason", "user_stop"]);
});

test("worker-ctl queue and queue-remove round trip through a temporary jobs directory", async t => {
  const f = await fixture(t);
  await f.put("live", { status: "running", supervisor_pid: process.pid, finished_at: null });
  await f.store.refresh();
  const ctl = createControlClient(f);
  const job = f.store.getJob("live");
  const builder = createTranscriptBuilder(f);
  const result = await ctl.queueJob(job, "line one\nline two");
  assert.equal(result.queued_count, 1);
  await f.store.refreshJob("live");
  const thread = f.store.getThreadByJobId("live");
  assert.equal(thread.queuedCount, 1);
  const { queuedItems } = await builder.buildThreadPayload(thread, f);
  assert.deepEqual(queuedItems, [{ ...result.queued_item, actor: "user", prompt: "line one\nline two" }]);
  const removed = await ctl.removeQueuedJob(job, result.queued_item.id);
  assert.equal(removed.removed, true);
  assert.deepEqual((await builder.buildThreadPayload(thread, f)).queuedItems, []);
});

test("failed CLI cancellation writes atomic cancel.json without temporary residue", async t => {
  const f = await fixture(t);
  await f.put("a", { status: "running", root_job_id: "a" });
  await f.store.refresh();
  const ctl = createControlClient({ ...f, timeoutMs: 0, execute() { throw new Error("offline"); } });
  const job = f.store.getJob("a");
  await ctl.cancelJob(job, { confirm: false });
  const data = JSON.parse(await fs.readFile(path.join(job.dir, "cancel.json"), "utf8"));
  assert.equal(data.actor, "user");
  assert.equal(data.reason, "user_stop");
  assert.ok(Date.parse(data.requested_at));
  assert.deepEqual((await fs.readdir(job.dir)).sort(), ["cancel.json", "meta.json"]);
});

test("Codex config deprecation errors downgrade to deduplicated WARN without incrementing error count", async t => {
  const f = await fixture(t);
  await f.put("w", { session_id: "sid-w" });
  const msg = "Codex is ignoring 1 unrecognized configuration setting.\n  user: `base_url` is ignored.";
  await f.write("w", "events.jsonl", jsonl([
    event("completed", { id: "item_0", type: "error", message: msg }),
    event("completed", { id: "item_1", type: "error", message: msg }),
    event("completed", { id: "item_2", type: "agent_message", text: "All good" }),
  ]));
  await f.store.refresh();
  const builder = createTranscriptBuilder(f);
  const payload = await builder.buildThreadPayload(f.store.getThreadByJobId("w"), f);
  const turn = payload.turns[0];
  assert.equal(turn.workItems.length, 1);
  assert.equal(turn.workItems[0].kind, "WARN");
  assert.equal(turn.workItems[0].summary, msg);
  assert.equal(turn.workSummary.errors, 0);
  assert.equal(turn.assistantMessages[0].raw, "All good");
});

test("unsupported classify updates all turns and clears optional fields", async t => {
  const f = await fixture(t);
  await f.put("a", { wave: "old" });
  await f.put("b", { parent_job_id: "a", started_at: stamp(3) });
  await f.store.refresh();
  const client = createControlClient({ ...f, execute(_, args) {
    assert.equal(args[1], "classify");
    throw Error("Unknown option '--task-name'");
  } });
  await client.classifyJob(f.store.getJob("b"), { task_name: "New", wave: "", mod: "M", label: "Edited" });
  for (const id of ["a", "b"]) {
    const m = f.store.getJob(id).meta;
    assert.deepEqual([m.hierarchy_source, m.task_name, m.wave, m.mod, m.label],
      ["explicit", "New", undefined, "M", "Edited"]);
    assert.deepEqual(await fs.readdir(path.join(f.root, id)), ["meta.json"]);
  }
});

test("classify CLI accepts spaces and empty optional values", async t => {
  const f = await fixture(t);
  await f.put("root", { mod: "old" });
  await f.store.refresh();
  const ctl = createControlClient(f);
  const result = await ctl.classifyJob(f.store.getJob("root"), {
    task_name: "New task", wave: "", mod: "", label: "New label"
  });
  assert.equal(result.ok, true);
  const thread = f.store.getThreadByJobId("root");
  assert.deepEqual([thread.taskName, thread.mod, thread.hierarchySource], ["New task", null, "explicit"]);
});
