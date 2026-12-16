import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import { walkThreadChain, summarizeInterventions, checkResumeGuard } from "../server/thread-chain.mjs";

const script = fileURLToPath(new URL("../server/wait-job.mjs", import.meta.url));
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker sync "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  function put(id, fields = {}) {
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, "pending");
    fs.writeFileSync(tmp, JSON.stringify({ job_id: id, status: "completed", ...fields }));
    fs.renameSync(tmp, path.join(dir, "meta.json"));
  }
  async function wait(...args) {
    const { stdout } = await promisify(execFile)(process.execPath,
      [script, "--jobs-dir", root, "--timeout", "8", "--poll-ms", "15000", ...args],
      { timeout: 12000 });
    return JSON.parse(stdout);
  }
  return { root, put, wait };
}
const running = { status: "running", pid: process.pid };
test("Stop wakes before polling or deadline, even during cancellation", async t => {
  const { put, wait } = fixture(t);
  put("A", running);
  const pending = wait("A");
  await delay(400);
  put("A", { ...running, cancelled_by: "user", cancel_reason: "user_stop" });
  const result = await pending;
  assert.ok(result.elapsed_seconds < 5);
  assert.equal(result.timed_out, false);
  const [job] = result.jobs;
  assert.equal(job.recommended_action, "user_stopped_do_not_auto_restart");
  assert.equal(job.interventions[0].kind, "user_stop");
  assert.equal(job.status, "cancelled");
});

for (const kind of ["user_steer", "user_queue"]) {
  test(kind + " waits for the new directory watcher", async t => {
    const { put, wait } = fixture(t);
    const child = { actor: "user", intervention_kind: kind, prompt_preview: "use LRU" };
    put("A", running);
    put("B", { ...child, ...running });
    const pending = wait("A", ...(kind === "user_queue" ? ["--follow-chain"] : []));
    await delay(350);
    put("A", { status: kind === "user_queue" ? "completed" : "cancelled", superseded_by_job_id: "B" });
    await delay(400);
    put("B", child);
    const result = await pending;
    assert.ok(result.elapsed_seconds < 5);
    const [job] = result.jobs;
    assert.equal(job.requested_job_id, "A");
    assert.equal(job.root_job_id, "A");
    assert.equal(job.job_id, "B");
    assert.equal(job.chain_length, 2);
    assert.equal(job.user_intervened, true);
    assert.equal(job.recommended_action, "read_latest_result");
    assert.deepEqual(job.interventions, [{ job_id: "B", kind, prompt_preview: "use LRU", status: "completed" }]);
    assert.equal((await wait("A", "--no-follow-chain")).jobs[0].job_id, "A");
  });
}

const takeover = { status: "cancelled", cancelled_by: "user", cancel_reason: "user_tui_takeover",
  superseded_by_job_id: "B" };
const tuiTurn = { actor: "user", intervention_kind: "user_tui_takeover" };
const activeTui = { ...tuiTurn, status: "running", phase: "tui_active", pid: null, tui_pid: process.pid };

test("TUI takeover waits past orphan grace and returns the completed user turn", async t => {
  const { put, wait } = fixture(t);
  put("B", activeTui);
  put("A", takeover);
  const pending = wait("A", "--poll-ms", "100");
  await delay(6000);
  put("B", tuiTurn);
  const { jobs: [job], timed_out } = await pending;
  assert.equal(timed_out, false);
  assert.equal(job.requested_job_id, "A");
  assert.equal(job.job_id, "B");
  assert.equal(job.status, "completed");
  assert.equal(job.user_intervened, true);
  assert.deepEqual(job.interventions, [
    { job_id: "B", kind: "user_tui_takeover", prompt_preview: "", status: "completed" }
  ]);
  assert.equal(job.recommended_action, "read_latest_result");
});

test("resume guard directs even acknowledged resumes to wait for the active TUI", t => {
  const { root, put } = fixture(t);
  put("A", takeover);
  put("B", activeTui);
  const guard = checkResumeGuard(root, "A", { acknowledgeUserInterventions: true });
  assert.equal(guard.ok, false);
  assert.equal(guard.allowed, false);
  assert.equal(guard.tui_active, true);
  assert.equal(guard.latest_job_id, "B");
  assert.equal(guard.error, "User is actively interacting in Codex TUI (job B). Wait for the TUI session to exit before resuming.");
  assert.match(guard.wait_command, /wait-job\.mjs.* B /);
  put("B", tuiTurn);
  assert.equal(checkResumeGuard(root, "A").allowed, false);
  assert.equal(checkResumeGuard(root, "B").allowed, true);
});

test("cycle and hop limits interrupt waits and prevent unsafe resume", async t => {
  const { root, put, wait } = fixture(t);
  for (let i = 0; i < 22; i++) put(String(i), { superseded_by_job_id: String(i + 1) });
  put("A", { superseded_by_job_id: "B" });
  put("B", { superseded_by_job_id: "A" });
  const result = await wait("A", "0", "--timeout", "0");
  assert.equal(result.timed_out, false);
  for (const [job, length] of [[result.jobs[0], 2], [result.jobs[1], 21]]) {
    assert.equal(job.chain_length, length);
    assert.equal(job.status, "interrupted");
    assert.equal(job.recommended_action, "inspect_logs");
    assert.equal(walkThreadChain(root, job.requested_job_id).chain.length, length);
    assert.equal(checkResumeGuard(root, job.requested_job_id).allowed, false);
  }
  assert.equal(walkThreadChain(root, "0", { maxHops: 1 }).latestJobId, "1");
});

test("resume guard checks newer user turns even with acknowledgement while running", t => {
  const { root, put } = fixture(t);
  put("A", { continued_by_job_ids: ["old", "B"] });
  put("B", { actor: "user", intervention_kind: "user_followup", superseded_by_job_id: "C" });
  put("C", running);
  const ack = { acknowledgeUserInterventions: true };
  const blocked = checkResumeGuard(root, "A", ack);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.latest_job_id, "C");
  assert.match(blocked.wait_command, /wait-job\.mjs.* C /);
  put("C");
  const stale = checkResumeGuard(root, "A");
  assert.equal(stale.allowed, false);
  assert.equal(stale.thread_interventions[0].job_id, "B");
  assert.equal(checkResumeGuard(root, "A", ack).allowed, true);
  assert.equal(checkResumeGuard(root, "C").allowed, true);
  assert.equal(checkResumeGuard(root, "B").allowed, true);
});

test("legacy parents, any/all, timeout and bounded summaries", async t => {
  const { root, put, wait } = fixture(t);
  put("A");
  put("B", { parent_job_id: "A", ...running });
  assert.equal(walkThreadChain(root, "A").latestJobId, "B");
  const any = await wait("A", "B", "--mode", "any");
  assert.equal(any.timed_out, false);
  assert.equal(any.jobs[0].recommended_action, "done");
  assert.equal((await wait("A", "B", "--timeout", "0")).timed_out, true);
  const chain = Array.from({ length: 14 }, (_, i) => ({
    job_id: String(i), actor: "user", prompt_preview: "x".repeat(300)
  }));
  const items = summarizeInterventions(chain);
  assert.equal(items.length, 10);
  assert.equal(items[0].job_id, "4");
  assert.equal(items[0].prompt_preview.length, 200);
  assert.deepEqual(summarizeInterventions(chain, { maxItems: 0 }), []);
});

test("reject unsafe ids at entry and in pointers", async t => {
  const { root, put, wait } = fixture(t);
  for (const id of [".", "..", "../x", "a\\b", "C:x", "", null]) {
    assert.throws(() => walkThreadChain(root, id), /Invalid/);
  }
  put("A", { superseded_by_job_id: ".." });
  assert.throws(() => walkThreadChain(root, "A"), /Invalid/);
  assert.equal((await wait("A")).jobs[0].status, "interrupted");
  await assert.rejects(wait(".."), { code: 2 });
});

test("orphan grace applies on the active tail", async t => {
  const { put, wait } = fixture(t);
  put("A", { superseded_by_job_id: "B" });
  put("B", { status: "running" });
  put("T", { ...activeTui, pid: process.pid, tui_pid: null });
  const result = await wait("A", "T", "--poll-ms", "100");
  assert.equal(result.jobs[1].status, "interrupted");
  assert.ok(result.elapsed_seconds >= 5 && result.elapsed_seconds < 8);
  assert.equal(result.jobs[0].job_id, "B");
  assert.equal(result.jobs[0].status, "interrupted");
});
test("initial metadata permission errors fail immediately for dotted IDs", async t => {
  const { root } = fixture(t);
  const preload = path.join(root, "deny.cjs");
  fs.writeFileSync(preload, `
    const fs = require("node:fs"), read = fs.readFileSync;
    fs.readFileSync = function (file, ...args) {
      if (String(file).endsWith("meta.json"))
        throw Object.assign(new Error("denied"), { code: process.env.DENY });
      return read.call(this, file, ...args);
    };`);
  for (const code of ["EACCES", "EPERM"]) {
    await assert.rejects(promisify(execFile)(process.execPath,
      ["--require", preload, script, "job.1", "--jobs-dir", root],
      { timeout: 5000, env: { ...process.env, DENY: code } }),
    err => err.code === 3 && err.stderr.includes(code) && err.stderr.includes("--jobs-dir"));
  }
});

