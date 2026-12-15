import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFile } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-"));
const mock = path.join(dir, "mock.mjs");
const run = promisify(execFile);
const pending = new Map();
let server, seq = 0;

before(() => {
  fs.writeFileSync(mock, `#!/usr/bin/env node
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
const args = process.argv.slice(2);
const out = args[args.indexOf("-o")+1];
let prompt = "";
for await (const chunk of process.stdin) prompt += chunk;
const emit = obj => console.log(JSON.stringify(obj));
const error = message => emit({type:"error", message});
const item = message => emit({type:"item.completed",item:{type:"error", message}});
fs.appendFileSync(out+".calls", JSON.stringify({args,prompt})+"\\n");
if (args[1] === "resume" && fs.existsSync(out+".exhaust")) {
  emit({type:"turn.failed",error:{message:"network error"}});
  process.exitCode = 1;
} else if (args[1] !== "resume") {
  if (prompt === "early" && !fs.existsSync(out+".retry")) {
    fs.writeFileSync(out+".retry", "");
    console.error("ECONNRESET");
    process.exitCode = 1;
  } else {
    emit({type:"thread.started",thread_id:"session-demo"});
    if (prompt === "transport") {
      error("Codex is ignoring test");
      item("deprecated setting");
      for (let i=2;i<=5;i++) (i%2 ? item : error)("Reconnecting... "+i+"/5");
      await sleep(450);
      item("Falling back from WebSockets to HTTPS transport");
      error("Falling back from WebSockets to HTTPS transport");
      await sleep(450);
    }
    if (prompt === "slow") await sleep(700);
    if (prompt === "stall") error("Reconnecting... 5/5");
    if (["stall","idle"].includes(prompt)) setInterval(()=>{},10000);
    if (prompt === "exhaust") fs.writeFileSync(out+".exhaust", "");
    if (["retry","fatal","exhaust"].includes(prompt)) {
      error("stream disconnected");
      if (prompt === "fatal") console.error("401 unauthorized");
      process.exitCode = 1;
    }
  }
}
if (!process.exitCode && !["stall","idle"].includes(prompt)) {
  emit({type:"turn.completed"});
  fs.writeFileSync(out,"done");
}
`, { mode: 0o755 });
  server = spawn(process.execPath, ["server/codex-mcp.mjs"], {
    cwd: root, stdio: ["pipe", "pipe", "inherit"],
    env: { ...process.env, CODEX_BIN: mock, CODEX_WORKER_JOBS_DIR: dir,
      CODEX_WORKER_MAX_AUTO_RETRIES: "1", CODEX_WORKER_RETRY_BASE_DELAY_MS: "600",
      CODEX_WORKER_STALL_TIMEOUT_SEC: "2", CODEX_WORKER_RECONNECT_STALL_SEC: "1",
      CODEX_WORKER_WATCHDOG_INTERVAL_MS: "100" },
  });
  createInterface({ input: server.stdout }).on("line", line => {
    const { id, result, error } = JSON.parse(line);
    pending.get(id)?.(result, error);
    pending.delete(id);
  });
});

after(async () => {
  if (server && server.exitCode === null && !server.signalCode) {
    const closed = once(server, "close");
    server.stdin.end();
    await closed;
  }
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function call(name, args) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(Error(name + " timeout")), 15000);
    pending.set(id, (result, error) => {
      clearTimeout(timeout);
      if (error || result.isError) reject(Error(JSON.stringify(error || result)));
      else resolve(JSON.parse(result.content[0].text));
    });
    server.stdin.write(JSON.stringify({ jsonrpc:"2.0", id, method:"tools/call",
      params:{ name, arguments:args } }) + "\n");
  });
}
const start = (prompt, extra = {}) => call("codex_start", { prompt, cwd: root,
  coordinator_id:"demo", coordinator_name:"Tests", ...extra });
const status = ({job_id}) => call("codex_status", {job_id});
const done = ({job_id}) => call("codex_result", {job_id, wait_seconds:10});
const lines = (job, file) => fs.readFileSync(path.join(job.log_dir, file),"utf8").trim().split(/\r?\n/).map(JSON.parse);
const disk = job => JSON.parse(fs.readFileSync(path.join(job.log_dir,"meta.json"),"utf8"));
async function health(job, expected) {
  for (let i=0; i<160; i++) {
    const m = await status(job);
    assert.equal(m.error, null);
    if (m.health === expected) return m;
    await sleep(25);
  }
  assert.fail("Missing state " + expected);
}
async function watch(...args) {
  const { stdout } = await run(process.execPath, ["server/wait-job.mjs", "--jobs-dir", dir,
    "--poll-ms", "50", ...args], { cwd: root, timeout: 9000 });
  assert.equal(stdout.trim().split("\n").length, 1);
  return JSON.parse(stdout);
}

test("network events and config warnings stay nonfatal", async () => {
  const j = await start("transport");
  await health(j, "reconnecting");
  const m = await health(j, "degraded_https");
  assert.equal(m.transport.mode, "https_fallback");
  assert.equal(m.transport.reconnect_count, 4);
  assert.equal(m.transport.reconnect_attempt, 0);
  assert.equal(m.warnings.length, 3);
  const result = await done(j);
  assert.equal(result.health, "healthy");
  assert.equal(result.status, "completed");
  assert.equal(disk(j).error, null);
  assert.ok(result.last_meaningful_event_at);
  const kinds = lines(j,"timeline.jsonl").map(e=>e.kind);
  for (const kind of ["NET_RETRY","NET_FALLBACK","WARN"]) assert.ok(kinds.includes(kind));
  assert.ok(!kinds.includes("ERROR"));
});

for (const [prompt, reason] of [["retry","network_error"],["stall","reconnect_stall"],["idle","idle_stall"],["early","network_error"]]) {
  test("in-place recovery " + prompt, async () => {
    const j = await start(prompt, { worktree:true, model:"mock", reasoning_effort:"high", skip_git_repo_check:true });
    const waiting = done(j);
    await health(j,"recovering");
    const m = disk(j);
    assert.equal(m.status,"running");
    assert.equal(m.phase,"recovering");
    assert.ok(m.recovery.next_retry_at);
    const result = await waiting;
    assert.equal(result.job_id, j.job_id);
    assert.equal(result.status,"completed");
    assert.equal(result.recovery.attempts,1);
    assert.equal(result.recovery.last_reason,reason);
    const calls = lines(j,"last-message.md.calls");
    assert.equal(calls.length,2);
    if (prompt === "early") assert.deepEqual(calls[1],calls[0]);
    else {
      const args = calls[1].args;
      assert.deepEqual(args.slice(0,3),["exec","resume","--json"]);
      assert.deepEqual(args.slice(-2),["session-demo","-"]);
      assert.ok(!args.includes("--worktree"));
      assert.ok(args.includes("--skip-git-repo-check") && args.includes("mock"));
      assert.match(args.join(" "),/model_reasoning_effort=.*high/);
      assert.match(calls[1].prompt,/Do not redo/);
    }
    const timeline = lines(j,"timeline.jsonl");
    assert.ok(timeline.some(e=>e.kind==="AUTO_RECOVER"));
    if (reason.endsWith("stall")) assert.ok(timeline.some(e=>e.kind==="STALL"));
  });
}

test("401 overrides network errors", async () => {
  const m = await done(await start("fatal"));
  assert.equal(m.status,"failed");
  assert.equal(m.health,"fatal");
  assert.equal(m.recovery.attempts,0);
  assert.equal(m.recommended_action,"codex_resume");
  assert.equal(m.recoverable_with_resume,true);
});

for (const source of ["tool","marker"]) {
  test("cancel backoff via " + source, async () => {
    const j = await start("retry");
    await health(j,"recovering");
    if (source === "tool") await call("codex_cancel",{job_id:j.job_id});
    else fs.writeFileSync(path.join(j.log_dir,"cancel.requested"),"");
    const m = await done(j);
    assert.equal(m.status,"cancelled");
    assert.equal(m.recovery.next_retry_at,null);
    assert.equal(lines(j,"last-message.md.calls").length,1);
  });
}

test("running result skips git and suggests watcher, duplicate warning is advisory", async () => {
  const j = await start("slow");
  const m = await call("codex_result",{job_id:j.job_id,include_git_diff_stat:true});
  assert.ok(!("git_summary" in m) && !("note" in m));
  assert.equal(m.wait_command,j.wait_command);
  assert.match(m.wait_command,/wait-job\.mjs"/);
  assert.equal(m.recommended_action,"wait_via_background_watcher");
  assert.ok(m.health && Number.isFinite(m.idle_seconds));
  const second = await start("slow",{cwd:path.join(root,".")});
  assert.equal(second.active_similar_jobs[0].job_id,j.job_id);
  assert.ok((await done(j)).git_summary);
  assert.equal((await done(second)).status,"completed");
});

test("watcher any, timeout and all across backoff", async () => {
  const first = await start("fast");
  await done(first);
  const j = await start("retry");
  await health(j,"recovering");
  const ids = [first.job_id,j.job_id];
  const [any, timeout, all] = await Promise.all([
    watch(...ids,"--mode","any"), watch(...ids,"--timeout","0.05"),
    watch(...ids,"--mode","all","--poll-ms","5000"),
  ]);
  assert.equal(any.jobs[1].status,"running");
  assert.equal(any.timed_out,false);
  assert.equal(timeout.timed_out,true);
  assert.equal(all.timed_out,false);
  assert.ok(all.jobs.every(m=>m.status==="completed"));
  assert.equal(all.jobs[1].recovery_attempts,1);
  assert.ok(all.elapsed_seconds < 4);
});

test("orphan guard reports interruption without modifying metadata", async () => {
  const id = "orphan";
  fs.mkdirSync(path.join(dir,id));
  const file = path.join(dir,id,"meta.json");
  const meta = { status:"running", phase:"executing", pid:null, started_at:new Date().toISOString() };
  fs.writeFileSync(file, JSON.stringify(meta));
  const result = await watch(id,"--timeout","7");
  assert.equal(result.timed_out,false);
  assert.ok(result.elapsed_seconds >= 5);
  assert.equal(result.jobs[0].status,"interrupted");
  assert.deepEqual(JSON.parse(fs.readFileSync(file,"utf8")),meta);
});

test("retry budget stops a repeated network failure", async () => {
  const j = await start("exhaust");
  const m = await done(j);
  assert.equal(m.phase,"failed");
  assert.equal(m.health,"fatal");
  assert.equal(m.recovery.attempts,1);
  assert.equal(m.recovery.next_retry_at,null);
  assert.equal(lines(j,"last-message.md.calls").length,2);
});

test("review and manual resume return wait commands", async () => {
  const opts = {cwd:root, coordinator_name:"Tests", coordinator_id:"demo"};
  const review = await call("codex_review",opts);
  assert.ok(review.wait_command.endsWith(review.job_id));
  assert.equal((await done(review)).status,"completed");
  const resume = await call("codex_resume",{...opts,job_id:review.job_id,prompt:"finish"});
  assert.ok(resume.wait_command.endsWith(resume.job_id));
  assert.equal((await done(resume)).status,"completed");
});
