import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { groupJobsIntoThreads, pruneOldThreads } from "../server/retention.mjs";

const script = name => fileURLToPath(new URL("../server/" + name + ".mjs", import.meta.url));
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "worker hierarchy "));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }));
  const jobs = path.join(cwd, "jobs");
  fs.mkdirSync(jobs);
  const file = (id, name = "meta.json") => path.join(jobs, id, name);
  const read = id => JSON.parse(fs.readFileSync(file(id), "utf8"));
  function add(id, day, extra = {}) {
    fs.mkdirSync(path.join(jobs, id));
    const meta = { job_id: id, cwd, started_at: new Date(Date.UTC(2025, 0, day)).toISOString(),
      status: "completed", ...extra };
    fs.writeFileSync(file(id), JSON.stringify(meta));
    return meta;
  }
  const mock = path.join(cwd, "mock.mjs");
  fs.writeFileSync(mock, `
    console.log(JSON.stringify({type:"thread.started",thread_id:"session"}));
    console.log(JSON.stringify({type:"turn.completed"}));
  `);
  const env = { ...process.env, CODEX_BIN: mock, CODEX_WORKER_JOBS_DIR: jobs };
  return { jobs, cwd, add, read, file, env };
}

test("retention uses creation time, root tie-break, original workspace and complete legacy chains", async t => {
  const { jobs, cwd, add } = fixture(t);
  const root = add("old", 1);
  const child = add("child", 9, { parent_job_id: "old" });
  const leaf = add("leaf", 10, { parent_job_id: "child" });
  assert.equal(groupJobsIntoThreads([leaf, child, root])[0].rootJobId, "old");
  const mixed = groupJobsIntoThreads([{ ...leaf, session_id: "captured" }, child, root]);
  assert.equal(mixed.length, 1);
  assert.equal(mixed[0].jobs.length, 3);
  add("a", 2, { session_id: "one" });
  add("late", 20, { session_id: "one" });
  add("b", 2, { cwd: path.join(cwd, "worktree"),
    original_cwd: process.platform === "win32" ? cwd.toUpperCase() : cwd + "/." });
  add("other", 1, { cwd: path.join(cwd, "other") });
  const expected = { prunedThreads: 2, prunedJobs: 5, keptThreads: 2, skippedRunningThreads: 0 };
  assert.deepEqual(await pruneOldThreads(jobs, { keepPerWorkspace: 1, dryRun: true }), expected);
  assert.equal(fs.readdirSync(jobs).length, 7);
  assert.deepEqual(await pruneOldThreads(jobs, { keepPerWorkspace: 1 }), expected);
  assert.deepEqual(fs.readdirSync(jobs).sort(), ["b", "other"]);
});

test("all protection signals shield siblings without consuming the finished quota", async t => {
  const { jobs, add, file, cwd } = fixture(t);
  for (const [id, extra] of Object.entries({ running: { status: "running" }, pid: { pid: process.pid },
    recovering: { status: "running", phase: "recovering", supervisor_pid: process.pid },
    excluded: {}, queued: {}, invalid: {} })) {
    add(id, 1);
    add(id + "-child", 2, { root_job_id: id, ...extra });
  }
  fs.writeFileSync(file("queued-child", "queue.json"), '{"items":[{}]}');
  fs.writeFileSync(file("invalid-child", "queue.json"), "bad");
  add("bad", 1, { job_id: "../outside" });
  const outside = path.join(cwd, "outside");
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, "meta.json"), JSON.stringify({ job_id: "link", cwd, started_at: "2020" }));
  let linked = false;
  try {
    fs.symlinkSync(outside, path.join(jobs, "link"), "junction");
    linked = true;
  } catch (err) {
    if (err.code !== "EPERM") throw err;
  }
  // Completed jobs from a still-running shared MCP server (live supervisor_pid) remain prunable.
  for (let i = 1; i <= 21; i++) add("finished" + i, i, { supervisor_pid: process.pid });
  assert.deepEqual(await pruneOldThreads(jobs, { excludeJobIds: ["excluded-child"] }),
    { prunedThreads: 1, prunedJobs: 1, keptThreads: 20, skippedRunningThreads: 6 });
  assert.ok(!fs.existsSync(file("finished1")));
  assert.ok(fs.existsSync(file("bad")) && (!linked || fs.existsSync(file("link"))));
});

test("migration previews all formats, propagates through parents and preserves explicit fields", t => {
  const { jobs, add, read, file } = fixture(t);
  const cases = [
    ["v1.6-mod-e-control-plane", "v1.6", "Wave 1", "Mod E", "Control Plane"],
    ["v1-6-mod-f-next", "v1.6", "Wave 2", "Mod F", "Next"],
    ["step12b-new-ui", "Step 12", null, "Step 12B", "New Ui"],
    ["step2-test", "Step 2", null, null, "Test"],
    ["v140-session-names-market", "v1.4.0", null, null, "Session Names Market"],
    ["demo-first", "Demo", null, null, "First"],
    ["mod-a2-first", null, null, "Mod A2", "First"],
  ];
  cases.forEach(([label], i) => add("root" + i, 1, { label }));
  add("child", 2, { parent_job_id: "root0", wave: "Custom" });
  add("a", 3, { parent_job_id: "child", label: "queue" });
  add("live", 1, { status: "running", label: "demo-live" });
  fs.mkdirSync(path.join(jobs, "broken"));
  fs.writeFileSync(file("broken"), "{");
  const run = (...args) => JSON.parse(execFileSync(process.execPath,
    [script("migrate-job-hierarchy"), "--jobs-dir", jobs, ...args], { encoding: "utf8" }));
  assert.equal(run().changed, 9);
  assert.equal(run("--dry-run").dryRun, true);
  assert.equal(read("root0").label, cases[0][0]);
  assert.equal(run("--apply").changed, 9);
  cases.forEach((expected, i) => {
    const m = read("root" + i);
    assert.deepEqual([m.original_label, m.task_name ?? null, m.wave ?? null, m.mod ?? null, m.label], expected);
    assert.equal(m.job_id, "root" + i);
  });
  const a = read("a");
  assert.deepEqual([a.task_name, a.wave, a.mod, a.label], ["v1.6", "Custom", "Mod E", "queue"]);
  assert.equal(read("live").label, "demo-live");
  assert.equal(run("--apply").changed, 0);
});

test("local continuations inherit hierarchy, allow field overrides and honor disabled retention", t => {
  const { env, add, file, read } = fixture(t);
  for (let i = 1; i <= 22; i++) add("old" + i, i);
  const actions = ["retry", "resume", "steer", "queue"];
  for (const action of actions) {
    add(action, 2, { session_id: "session", task_name: "Task", wave: "Wave 3", mod: "Mod A" });
    fs.writeFileSync(file(action, "prompt.txt"), "original");
  }
  execFileSync(process.execPath, ["--input-type=module", "-e", `
    import { launchLocalJob } from "${new URL("../server/codex-mcp.mjs", import.meta.url).href}";
    for (const action of ${JSON.stringify(actions)}) {
      const job = launchLocalJob(action, action, "continue", action === "retry" ? {mod:"Mod B"} : {});
      await job.donePromise;
    }
  `], { env: { ...env, CODEX_WORKER_KEEP_FINISHED_PER_WORKSPACE: "0" }, timeout: 15000 });
  for (const action of actions) {
    const m = read(read(action).continued_by_job_ids[0]);
    assert.equal(m.status, "completed");
    assert.deepEqual([m.task_name, m.wave, m.mod], ["Task", "Wave 3", action === "retry" ? "Mod B" : "Mod A"]);
  }
  assert.ok(fs.existsSync(file("old1")));
});

async function mcp(t, env, limit) {
  const child = spawn(process.execPath, [script("codex-mcp")], {
    env: { ...env, CODEX_WORKER_KEEP_FINISHED_PER_WORKSPACE: String(limit) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const closed = once(child, "close");
  t.after(async () => { child.stdin.end(); await closed; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return async (name, args = {}) => {
    const list = name === "tools/list";
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: list ? name : "tools/call",
      params: { name, arguments: args } }) + "\n");
    for (;;) {
      const msg = JSON.parse((await lines.next()).value);
      if (msg.id !== id) continue;
      assert.ok(!msg.error && !msg.result.isError, JSON.stringify(msg));
      return list ? msg.result.tools : JSON.parse(msg.result.content[0].text);
    }
  };
}

test("MCP schemas, start, review, resume overrides, status and result", { timeout: 20000 }, async t => {
  const { cwd, env, read, add, file } = fixture(t);
  add("old", 1);
  add("newer", 2);
  const call = await mcp(t, env, 1);
  const tools = await call("tools/list");
  for (const name of ["codex_start", "codex_review", "codex_resume"]) {
    const props = tools.find(tool => tool.name === name).inputSchema.properties;
    for (const key of ["task_name", "wave", "mod"]) assert.equal(props[key].maxLength, 80);
  }
  for (let i = 0; i < 100 && fs.existsSync(file("old")); i++) await sleep(20);
  assert.ok(!fs.existsSync(file("old")));
  add("extra", 3);
  const fields = { task_name: "  Feature ", wave: " Wave 1 ", mod: "M".repeat(90) };
  const finish = job_id => call("codex_result", { job_id, wait_seconds: 5, include_git: false });
  const start = await call("codex_start", { cwd, prompt: "go", ...fields });
  assert.equal((await finish(start.job_id)).status, "completed");
  assert.ok(!fs.existsSync(file("newer")));
  const { job_id } = await call("codex_resume", { job_id: start.job_id, prompt: "more", wave: " Wave 2 " });
  for (const m of [await finish(job_id), read(job_id), await call("codex_status", { job_id }),
    (await call("codex_status")).jobs.find(j => j.job_id === job_id)]) {
    assert.deepEqual([m.task_name, m.wave, m.mod], ["Feature", "Wave 2", "M".repeat(80)]);
  }
  for (const prompt of [undefined, "custom"]) {
    const review = await call("codex_review", { cwd, prompt, ...fields });
    assert.equal((await finish(review.job_id)).task_name, "Feature");
  }
});
