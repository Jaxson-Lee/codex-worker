import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import {
  assertValidJobId, resolveSafeJobDir, writeJsonAtomic, readJsonSafe,
  isPidAlive, queue, steerAck, steer, cancel,
} from "../server/control-protocol.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "control-"));
const tree = path.join(root, "tree");
fs.mkdirSync(tree);
const mock = path.join(root, "mock.mjs");
const cli = fileURLToPath(new URL("../server/worker-ctl.mjs", import.meta.url));
const dir = id => resolveSafeJobDir(root, id);
const file = (id, name = "meta.json") => path.join(dir(id), name);
const meta = id => readJsonSafe(file(id));
const read = (id, name) => fs.readFileSync(file(id, name), "utf8");
const timeline = id => read(id, "timeline.jsonl").trim().split("\n").map(JSON.parse).map(e => e.kind);
fs.writeFileSync(mock, `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { text } from "node:stream/consumers";
const prompt = await text(process.stdin);
const dir = path.dirname(process.argv[process.argv.indexOf("-o")+1]);
const emit = e => console.log(JSON.stringify(e));
fs.appendFileSync(path.join(dir,"calls"), JSON.stringify({cwd:process.cwd(),prompt,args:process.argv.slice(2)})+"\\n");
if (prompt === "late") await sleep(1000);
if (prompt !== "early") emit({type:"thread.started",thread_id:"session",
  worktree_path:prompt === "recover" ? path.join(process.env.CODEX_WORKER_JOBS_DIR,"tree") : undefined});
if (prompt === "recover") {
  console.error("ECONNRESET");
  process.exitCode=1;
} else {
  if (prompt === "reconnect") emit({type:"error",message:"Reconnecting... 5/5"});
  if (["noise","reconnect"].includes(prompt)) {
    for (let i=0;i<160;i++) { console.error("noise"); await sleep(30); }
  }
  if (["hold","early","late","first"].includes(prompt)) {
    for (let i=0;i<500 && !fs.existsSync(path.join(dir,"release"));i++) await sleep(25);
  }
  emit({type:"item.completed",item:{type:"agent_message",text:"answer "+prompt}});
}
`, { mode: 0o755 });
Object.assign(process.env, {
  CODEX_BIN: mock, CODEX_WORKER_JOBS_DIR: root, CODEX_WORKER_MAX_AUTO_RETRIES: "1",
  CODEX_WORKER_RETRY_BASE_DELAY_MS: "100", CODEX_WORKER_MEANINGFUL_STALL_SEC: "60",
  CODEX_WORKER_RECONNECT_STALL_SEC: "1", CODEX_WORKER_WATCHDOG_INTERVAL_MS: "100",
});
const { launchLocalJob } = await import("../server/codex-mcp.mjs");
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));

let seq = 0;
function seed(prompt, extra = {}) {
  const id = "parent-" + ++seq;
  fs.mkdirSync(dir(id));
  fs.writeFileSync(file(id, "prompt.txt"), prompt);
  writeJsonAtomic(file(id), { job_id: id, status: "completed", cwd: root,
    effective_cwd: tree, session_id: "session", model: "model", reasoning_effort: "high", ...extra });
  return id;
}
function start(prompt, extra) {
  return launchLocalJob("retry", seed(prompt, extra));
}
function ctl(action, id, input, ...flags) {
  return new Promise((resolve, reject) => {
    const args = [cli, action, "--jobs-dir", root, "--job-id", id, ...flags];
    if (input !== undefined) args.push("--prompt-stdin");
    const child = execFile(process.execPath, args, { timeout: 12000 }, (err, stdout, stderr) => {
      try {
        assert.equal(stderr, "");
        assert.equal(stdout.trim().split("\n").length, 1);
        const result = JSON.parse(stdout);
        assert.equal(err?.code ?? 0, result.ok ? 0 : 1);
        if (!result.ok) throw new Error(result.error);
        resolve(result);
      } catch (error) { reject(error); }
    });
    child.stdin.end(input);
  });
}
async function until(check) {
  for (let i = 0; i < 400; i++) {
    const value = check();
    if (value) return value;
    await sleep(25);
  }
  assert.fail("Timeout: " + check);
}
const done = id => until(() => meta(id)?.finished_at && meta(id));
const calls = id => read(id, "calls").trim().split("\n").map(JSON.parse);

test("strict paths, safe reads and EPERM liveness", async t => {
  for (const id of [null, "", ".", "..", "../x", "a/b", "a\\b", ".hidden", "C:x"]) {
    assert.throws(() => assertValidJobId(id));
    assert.throws(() => resolveSafeJobDir(root, id));
  }
  assert.equal(dir("a-b_0.1"), path.join(root, "a-b_0.1"));
  await assert.rejects(ctl("queue", "..", "unsafe"), /Invalid job/);
  assert.equal(meta("unknown"), null);
  t.mock.method(process, "kill", () => { throw Object.assign(new Error(), { code: "EPERM" }); });
  assert.equal(isPidAlive(1), true);
  assert.equal(isPidAlive(-1), false);
});

test("atomic replacement retries four times and cleans unique temporary files", t => {
  const rename = fs.renameSync;
  const temps = new Set();
  let n = 0;
  t.mock.method(fs, "renameSync", (a,b) => {
    temps.add(a);
    if (++n !== 5) throw Object.assign(new Error("busy"), { code: ["EPERM","EBUSY","EACCES"][n%3] });
    rename(a,b);
  });
  const target = path.join(root,"atomic.json");
  writeJsonAtomic(target, { value: 1 });
  assert.equal(n,5);
  assert.throws(() => writeJsonAtomic(target, {}), /busy/);
  assert.equal(n,10);
  assert.equal(temps.size,2);
  for (const tmp of temps) assert.equal(fs.existsSync(tmp),false);
  assert.deepEqual(readJsonSafe(target), { value: 1 });
});

test("cancel aborts capture synchronously and releases finished state", async t => {
  const job = start("hold");
  const remove = Map.prototype.delete;
  let released = false;
  t.mock.method(Map.prototype, "delete", function (key) {
    const active = key === job.meta.job_id && this.get(key) === job;
    const deleted = remove.call(this, key);
    if (active) released = deleted;
    return deleted;
  });
  const signal = job.activeCaptureController.signal;
  job.cancel();
  assert.ok(signal.aborted);
  const m = await job.donePromise;
  assert.equal(m.cancel_reason, "coordinator_cancel");
  assert.equal(m.cancelled_by, "coordinator");
  assert.equal(job.activeCaptureController, null);
  assert.equal(job.recentTimeline.length, 0);
  assert.equal(job.fileActions.size, 0);
  assert.ok(released);
});

test("user stop has no successor", async () => {
  const job = start("hold");
  await job.startedPromise;
  const id = job.meta.job_id;
  await ctl("cancel", id, undefined, "--actor","user","--reason","user_stop");
  await job.donePromise;
  const m = meta(id);
  assert.equal(m.status,"cancelled");
  assert.equal(m.cancelled_by,"user");
  assert.equal(m.cancel_reason,"user_stop");
  assert.equal(m.superseded_by_job_id,null);
  assert.ok(timeline(id).includes("USER_STOP"));
  assert.equal(cancel.read(dir(id)),null);
});

for (const prompt of ["hold","early","late"]) {
  test("steer publishes child before terminal parent and ack: " + prompt, async t => {
    const job = start(prompt);
    const id = job.meta.job_id;
    await until(() => fs.existsSync(file(id,"calls")));
    const rename = fs.renameSync;
    const writes = [];
    t.mock.method(fs, "renameSync", (a,b) => {
      rename(a,b);
      if (b === file(id) && meta(id).status !== "running")
        writes.push(meta(id).superseded_by_job_id && meta(meta(id).superseded_by_job_id)?.job_id);
      if (b === file(id,"steer.ack.json")) writes.push("ack");
    });
    const result = await ctl("steer",id,"next");
    const child = result.job_id;
    assert.deepEqual(writes,[child,"ack"]);
    assert.equal(result.mode,"steer");
    assert.equal(meta(id).status,"cancelled");
    assert.equal(meta(id).cancel_reason,"user_steer");
    assert.equal(steerAck.read(dir(id)).job_id,child);
    assert.equal(steer.read(dir(id)),null);
    assert.ok(timeline(id).includes("USER_STEER"));
    const m = await done(child);
    assert.equal(m.intervention_kind,"user_steer");
    assert.equal(m.root_job_id,job.meta.root_job_id);
    assert.equal(m.actor,"user");
    assert.equal(calls(child)[0].cwd,tree);
    assert.equal(calls(child)[0].args[1] === "resume",prompt !== "early");
    assert.equal(read(child,"prompt.txt"),prompt === "early" ? "early\n\n[User Steering Instruction]:\nnext" : "next");
  });
}

test("concurrent enqueue, removal, FIFO transfer and fallback last message", async () => {
  const job = start("hold");
  const id = job.meta.job_id;
  await ctl("queue",id,"first");
  const [remove] = await Promise.all([ctl("queue",id,"delete"),ctl("queue",id,"second")]);
  assert.equal(meta(id).queued_count,3);
  const result = await ctl("queue-remove",id,undefined,"--item-id",remove.queued_item.id);
  assert.equal(result.queued_count,2);
  assert.equal(meta(id).queued_count,2);
  fs.writeFileSync(file(id,"release"),"");
  const parent = await job.donePromise;
  assert.equal(parent.status,"completed");
  assert.deepEqual(queue.read(dir(id)).items,[]);
  const b = parent.superseded_by_job_id;
  assert.equal(read(b,"prompt.txt"),"first");
  assert.equal(meta(b).queued_count,1);
  assert.equal(queue.read(dir(b)).items[0].prompt,"second");
  fs.writeFileSync(file(b,"release"),"");
  const c = (await done(b)).superseded_by_job_id;
  assert.equal((await done(c)).intervention_kind,"user_queue");
  assert.equal(read(c,"last-message.md"),"answer second");
  assert.equal(calls(c)[0].cwd,tree);
  assert.equal(job.assistantMessages.length,0);
  assert.ok(timeline(id).includes("USER_QUEUE_DISPATCH"));
});

test("local followups and finished-job fallbacks link the parent", async () => {
  const parent = seed("original");
  for (const action of ["resume","retry","steer","queue"]) {
    const result = await ctl(action,parent,action === "retry" ? undefined : "next","--actor","user");
    if (action === "queue") assert.equal(result.dispatched_immediately,true);
    if (action === "steer") assert.equal(result.mode,"resume_fallback");
    const m = await done(result.job_id);
    assert.equal(m.actor,"user");
    assert.equal(m.intervention_kind,"user_followup");
    assert.equal(m.root_job_id,parent);
    assert.equal(calls(m.job_id)[0].cwd,tree);
    assert.equal(meta(parent).continued_by_job_ids.at(-1),m.job_id);
  }
});

test("dead supervisor uses detached successor", async () => {
  const parent = seed("original",{ status:"running",supervisor_pid:2147483647 });
  const result = await ctl("steer",parent,"next");
  assert.equal(meta(parent).superseded_by_job_id,result.job_id);
  assert.equal(meta(parent).status,"cancelled");
  assert.equal((await done(result.job_id)).intervention_kind,"user_steer");
});

test("orphan queue honors already accepted items and preserves the new prompt", async () => {
  const parent = seed("original",{ status:"running",supervisor_pid:2147483647 });
  queue.write(dir(parent), { items: [{ id:"old", actor:"user", prompt:"older", created_at:new Date().toISOString() }] });
  const result = await ctl("queue",parent,"newer");
  assert.ok(result.dispatched_immediately);
  const first = await done(result.job_id);
  assert.equal(first.intervention_kind,"user_queue");
  assert.equal(read(first.job_id,"prompt.txt"),"older");
  const last = await done(first.superseded_by_job_id);
  assert.equal(read(last.job_id,"prompt.txt"),"newer");
  assert.equal(meta(parent).queued_count,0);
});

test("coordinator cancel and orphan user stop retain distinct provenance", async () => {
  const job = start("hold");
  await ctl("cancel",job.meta.job_id,undefined,"--actor","coordinator");
  assert.equal((await job.donePromise).cancel_reason,"coordinator_cancel");
  const parent = seed("original",{ status:"running",supervisor_pid:2147483647 });
  const result = await ctl("cancel",parent,undefined,"--actor","user");
  assert.equal(result.status,"cancelled");
  assert.equal(meta(parent).cancel_reason,"user_stop");
  assert.ok(timeline(parent).includes("USER_STOP"));
});

test("recovery honors discovered worktree", async () => {
  const job = start("recover",{effective_cwd:root,change_attribution:"worktree"});
  const m = await job.donePromise;
  assert.equal(m.status,"completed");
  assert.deepEqual(calls(m.job_id).map(c => c.cwd),[root,tree]);
});

for (const prompt of ["noise","reconnect"]) {
  test("stderr cannot mask " + prompt + " stall", {timeout:8000}, async t => {
    const job = start(prompt);
    await until(() => job.meta.stats.stderr_lines >= 3);
    if (prompt === "noise") {
      const now = Date.now;
      t.mock.method(Date, "now", () => now() + 61000);
    }
    const m = await job.donePromise;
    assert.equal(m.recovery.last_reason,prompt === "noise" ? "meaningful_stall" : "reconnect_stall");
    assert.equal(m.status,"completed");
  });
}
