import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const script = name => fileURLToPath(new URL("../server/" + name + ".mjs", import.meta.url));
function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "worker hierarchy "));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10 }));
  const jobs = path.join(cwd, "jobs");
  fs.mkdirSync(jobs);
  const file = (id, name = "meta.json") => path.join(jobs, id, name);
  const read = id => JSON.parse(fs.readFileSync(file(id), "utf8"));
  function add(id, age, extra = {}) {
    fs.mkdirSync(path.join(jobs, id));
    const meta = { job_id: id, cwd, started_at: new Date(Date.now() - age * 1000).toISOString(),
      coordinator_id: "test", status: "completed", ...extra };
    fs.writeFileSync(file(id), JSON.stringify(meta));
    return meta;
  }
  const mock = path.join(cwd, "mock.mjs");
  fs.writeFileSync(mock, `
    console.log(JSON.stringify({type:"thread.started",thread_id:String(process.pid)}));
    console.log(JSON.stringify({type:"turn.completed"}));
  `);
  const env = { ...process.env, CODEX_COORDINATOR_ID: "test", AGY_CONVERSATION_ID: "", ANTIGRAVITY_CONVERSATION_ID: "", CODEX_BIN: mock, CODEX_WORKER_JOBS_DIR: jobs };
  return { jobs, cwd, add, read, file, env };
}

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

const finish = (call, job_id) => call("codex_result", { job_id, wait_seconds: 5, include_git: false });
const fields = m => [m.task_name, m.wave, m.mod, m.hierarchy_source];

test("root dispatch, review and resume persist plugin and hierarchy", async t => {
  const { cwd, env, read } = fixture(t);
  const call = await mcp(t, env, 0);
  assert.ok((await call("tools/list")).some(x => x.name === "codex_classify"));
  let id;
  for (const mod of ["Mod A", "Mod B", "Mod C"]) {
    const job = await call(mod === "Mod B" ? "codex_review" : "codex_start",
      { cwd, prompt: "go", label: mod === "Mod A" ? "Wave 1 - Mod A - Control_Plane" : "Else" });
    id = job.job_id;
    const expected = ["Control Plane", "Wave 1", mod, "inferred"];
    assert.deepEqual(fields(await finish(call, id)), expected);
    assert.deepEqual(fields(await call("codex_status", { job_id: id })), expected);
    assert.equal(read(id).plugin_root, path.dirname(path.dirname(script("codex-mcp"))));
  }
  const child = await call("codex_resume", { job_id: id, prompt: "more" });
  assert.deepEqual(fields(await finish(call, child.job_id)), fields(read(id)));
  const leaf = await call("codex_resume", { job_id: child.job_id, prompt: "more", mod: "Custom" });
  assert.equal((await finish(call, leaf.job_id)).hierarchy_source, "explicit");
  const explicit = await call("codex_start", { cwd, prompt: "go", task_name: "Manual", wave: "W", mod: "M" });
  assert.deepEqual(fields(await finish(call, explicit.job_id)), ["Manual", "W", "M", "explicit"]);
});

for (const [name, age, status, options, expected] of [
  ["within two hours", 7100, "completed", {}, ["Earlier", "Wave 8", "Mod A"]],
  ["expired", 7300, "completed", {}, ["Fresh", "Wave 1", "Mod A"]],
  ["recent", 100, "completed", {}, ["Earlier", "Wave 7", "Mod B"]],
  ["running", 500, "running", {}, ["Earlier", "Wave 7", "Mod B"]],
  ["disabled", 10, "completed", { CODEX_WORKER_TASK_REUSE_WINDOW_SEC: "0" }, ["Fresh", "Wave 1", "Mod A"]],
  ["short batch", 20, "completed", { CODEX_WORKER_WAVE_BATCH_WINDOW_SEC: "5" }, ["Earlier", "Wave 8", "Mod A"]],
]) test(name, async t => {
  const { cwd, env, add } = fixture(t);
  const call = await mcp(t, { ...env, ...options }, 0);
  await call("tools/list");
  add("other", 1, { coordinator_id: "another", task_name: "Other" });
  add("elsewhere", 1, { cwd: path.dirname(cwd), task_name: "Elsewhere" });
  add("prior", age, { status, original_cwd: cwd + "/.", cwd: path.dirname(cwd),
    task_name: "Earlier", wave: "Wave 7", mod: "Mod A" });
  const job = await call("codex_start", { cwd, prompt: "go", label: "Fresh" });
  assert.deepEqual(fields(await finish(call, job.job_id)), [...expected, "inferred"]);
});

test("MCP and CLI traverse parent, root and session links in both directions", async t => {
  const { cwd, env, jobs, add, read } = fixture(t);
  const call = await mcp(t, env, 0);
  await call("tools/list");
  add("root", 50, { task_name: "Old" });
  add("middle", 40, { parent_job_id: "root", session_id: "first" });
  add("leaf", 30, { parent_job_id: "middle", session_id: "second" });
  add("branch", 20, { root_job_id: "root" });
  add("session", 10, { session_id: "second" });
  add("unrelated", 5);
  const ids = ["branch", "leaf", "middle", "root", "session"];
  const result = await call("codex_classify", { job_ids: ["middle", "leaf"], task_name: "New",
    wave: null, mod: "Mod B", label: "Fixed" });
  assert.equal(result.ok, true);
  assert.equal(result.updated_count, ids.length);
  assert.deepEqual(result.updated_jobs.sort(), ids);
  for (const id of ids) assert.deepEqual(fields(read(id)), ["New", null, "Mod B", "explicit"]);
  const cli = JSON.parse(execFileSync(process.execPath, [script("worker-ctl"), "classify", "--job-id",
    "session", "--jobs-dir", jobs, "--wave", "Wave 4", "--mod", ""], { cwd, encoding: "utf8" }));
  assert.deepEqual({ ...cli, updated_jobs: cli.updated_jobs.sort() },
    { ok: true, job_id: "session", updated_jobs: ids, updated_count: ids.length });
  for (const id of ids) {
    assert.deepEqual(fields(read(id)), ["New", "Wave 4", null, "explicit"]);
    assert.equal(read(id).label, "Fixed");
  }
  assert.equal(read("unrelated").hierarchy_source, undefined);
  assert.equal(read("leaf").parent_job_id, "middle");
});

test("live reclassification survives supervisor writes and completion", async t => {
  const { cwd, env, jobs, read } = fixture(t);
  fs.appendFileSync(env.CODEX_BIN, "await new Promise(resolve => setTimeout(resolve, 1200));");
  const call = await mcp(t, env, 0);
  const { job_id } = await call("codex_start", { cwd, prompt: "go" });
  const result = await call("codex_classify", { job_id, task_name: "Live Task" });
  assert.deepEqual(result.updated_jobs, [job_id]);
  const live = await call("codex_status", { job_id });
  assert.equal(live.status, "running");
  assert.equal(live.task_name, "Live Task");
  execFileSync(process.execPath, [script("worker-ctl"), "classify", "--job-id", job_id,
    "--jobs-dir", jobs, "--mod", "Mod Q", "--label", "Live"]);
  assert.equal((await call("codex_status", { job_id })).mod, "Mod Q");
  const final = await finish(call, job_id);
  assert.equal(final.status, "completed");
  assert.deepEqual(fields(final), ["Live Task", "Wave 1", "Mod Q", "explicit"]);
  assert.equal(read(job_id).label, "Live");
});

test("modules continue numerically after Z", async t => {
  const { cwd, env, add } = fixture(t);
  for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    add(letter, 10, { task_name: "Large Task", wave: "Wave 1", mod: "Mod " + letter });
  }
  const call = await mcp(t, env, 0);
  const job = await call("codex_start", { cwd, prompt: "go", task_name: "Large Task" });
  assert.deepEqual(fields(await finish(call, job.job_id)), ["Large Task", "Wave 1", "Mod 27", "inferred"]);
});
