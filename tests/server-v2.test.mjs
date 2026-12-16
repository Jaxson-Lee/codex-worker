import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "worker v2-"));
const ctl = fileURLToPath(new URL("../server/worker-ctl.mjs", import.meta.url));
const mock = path.join(root, "mock.mjs");
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
fs.writeFileSync(mock, `
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
const args = process.argv.slice(2);
const out = args[args.indexOf("-o") + 1];
let prompt = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) prompt += chunk;
const emit = event => console.log(JSON.stringify(event));
const item = (phase, data) => emit({type:"item."+phase, item:data});
fs.appendFileSync(out+".calls", JSON.stringify({args,prompt})+"\\n");
emit({type:"thread.started",thread_id:"session"});
if (prompt === "events") {
  for (const phase of ["started","completed"]) {
    item(phase, {type:"command_execution",id:"cmd",command:"echo ok",exit_code:0,aggregated_output:"ok"});
    item(phase, {type:"mcp_tool_call",id:"tool",server:"local",tool:"read"});
  }
  item("completed",{type:"file_change",changes:[{path:"edit.txt",kind:"update"}]});
  item("updated",{type:"todo_list",items:[{title:"one",completed:true},{step:"two"}]});
  for (const message of ["Reconnecting... 2/5","Falling back from WebSockets to HTTPS transport","stream disconnected"])
    emit({type:"error",message});
  process.exitCode = 1;
} else {
  if (prompt.startsWith("snapshot")) {
    fs.writeFileSync("dirty.txt","after");
    fs.writeFileSync("new space.txt","new");
    fs.writeFileSync("binary",Buffer.from([0,1]));
    fs.writeFileSync("large","a".repeat(262145));
    fs.unlinkSync("removed.txt");
    fs.writeFileSync("clean.txt","changed");
  }
  if (prompt === "pause") {
    for (let i=0; i<200 && !fs.existsSync(out+".go"); i++) await sleep(50);
  }
  console.error("mock stderr");
  fs.writeFileSync(out,prompt);
  emit({type:"turn.completed"});
}
`);

const read = (dir, name) => fs.readFileSync(path.join(dir, name), "utf8");
const json = (dir, name) => JSON.parse(read(dir, name));
const lines = (dir, name) => read(dir, name).trim().split(/\r?\n/).map(JSON.parse);
function fixture(overrides = {}) {
  const jobs = fs.mkdtempSync(path.join(root, "jobs-"));
  const cwd = fs.mkdtempSync(path.join(root, "cwd-"));
  const parent = path.join(jobs, "parent");
  fs.mkdirSync(parent);
  const meta = { job_id:"parent", status:"completed", session_id:"session", cwd,
    coordinator_id:"team", coordinator_name:"Demo", coordinator_started_at:"2025-01-01T00:00:00Z",
    model:"demo", reasoning_effort:"high", sandbox:"workspace-write", prompt_preview:"incomplete", ...overrides };
  fs.writeFileSync(path.join(parent, "meta.json"), JSON.stringify(meta));
  return { jobs, cwd, parent, meta };
}

async function launch(f, action, args = [], input = "", expected = 0) {
  const result = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [ctl, action, "--jobs-dir", f.jobs, "--job-id", "parent", ...args], {
      timeout: 6000, env: { ...process.env, CODEX_BIN: mock, CODEX_WORKER_MAX_AUTO_RETRIES:"1",
        CODEX_WORKER_RETRY_BASE_DELAY_MS:"100" },
    }, (err, stdout, stderr) => {
      if (err && err.code !== 1) return reject(err);
      resolve({ code: err?.code ?? 0, stdout, stderr });
    });
    child.stdin.end(input);
  });
  assert.equal(result.code, expected, result.stdout + result.stderr);
  assert.equal(result.stdout.trim().split("\n").length, 1);
  const response = JSON.parse(result.stdout);
  assert.equal(response.ok, expected === 0);
  return response;
}

async function finish({log_dir}) {
  for (let i = 0; i < 300; i++) {
    const meta = json(log_dir, "meta.json");
    if (meta.status !== "running") return meta;
    await sleep(50);
  }
  assert.fail("Timed out waiting for detached supervisor");
}

test("timeline retains legacy fields and adds structured events across recovery", async () => {
  const f = fixture();
  const job = await launch(f, "resume", ["--prompt", "events"]);
  const meta = await finish(job);
  assert.equal(meta.status, "completed", meta.error);
  const events = lines(job.log_dir, "timeline.jsonl");
  events.forEach((e,i) => {
    assert.equal(e.seq, i+1);
    assert.ok(Date.parse(e.ts) && e.summary);
  });
  const event = kind => events.find(e => e.kind === kind);
  assert.equal(event("CMD_START").data.item_id, "cmd");
  assert.ok(Date.parse(event("CMD_START").data.started_at));
  assert.equal(event("CMD_DONE").detail, "ok");
  const cmd = event("CMD_DONE").data;
  assert.ok(Number.isFinite(cmd.duration_ms) && cmd.duration_ms >= 0);
  assert.deepEqual(cmd, { item_id:"cmd", command:"echo ok", exit_code:0, status:"done", duration_ms:cmd.duration_ms });
  assert.equal(event("MCP_START").data.server, "local");
  assert.ok(Number.isFinite(event("MCP_DONE").data.duration_ms));
  assert.deepEqual(event("FILE").data, {path:"edit.txt", action:"update", effective_cwd:f.cwd});
  assert.deepEqual(event("PLAN").data, {completed:1,total:2,items:[{text:"one",completed:true},{text:"two",completed:false}]});
  assert.deepEqual(event("NET_RETRY").data, {attempt:2,max:5,message:"Reconnecting... 2/5"});
  assert.equal(event("NET_FALLBACK").data.mode, "https_fallback");
  assert.equal(event("ERROR").data.source, "event");
  const recovery = event("AUTO_RECOVER").data;
  assert.deepEqual(recovery, {attempt:1,max:1,reason:"network_error",mode:"resume",delay_ms:meta.recovery.history[0].delay_ms});
});

test("retry persists full prompt and snapshots only task changes including dirty baselines", async () => {
  const f = fixture();
  const git = (...args) => execFileSync("git", args, {cwd:f.cwd,encoding:"utf8"}).trim();
  git("init","-q");
  for (const name of ["dirty","clean","removed","unrelated"]) fs.writeFileSync(path.join(f.cwd,name+".txt"),name);
  git("add",".");
  git("-c","user.name=Test","-c","user.email=test@example.org","-c","commit.gpgsign=false","commit","-qm","base");
  for (const name of ["dirty","unrelated"]) fs.writeFileSync(path.join(f.cwd,name+".txt"),"pre-existing");
  const prompt = "snapshot\n" + "完整".repeat(300) + "\n";
  fs.writeFileSync(path.join(f.parent,"prompt.txt"),prompt);
  const job = await launch(f,"retry");
  const meta = await finish(job);
  assert.equal(meta.status,"completed",meta.error);
  assert.equal(read(job.log_dir,"prompt.txt"),prompt);
  assert.equal(read(job.log_dir,"last-message.md"),prompt);
  assert.equal(lines(job.log_dir,"last-message.md.calls")[0].args[1],"--json");
  assert.ok(meta.has_full_prompt && meta.has_task_snapshots);
  assert.equal(meta.change_attribution,"snapshot");
  assert.equal(meta.changes_count,6);
  assert.equal(meta.base_commit,git("rev-parse","HEAD"));
  assert.equal(path.resolve(meta.repository_root),path.resolve(git("rev-parse","--show-toplevel")));
  const changes = json(job.log_dir,"changes.json");
  assert.equal(changes.base_commit,meta.base_commit);
  assert.equal(changes.effective_cwd,f.cwd);
  const byName = Object.fromEntries(changes.files.map(file => [file.path,file]));
  assert.ok(!byName["unrelated.txt"]);
  for (const [name,action,before,after] of [
    ["dirty.txt","modified","pre-existing","after"], ["clean.txt","modified","clean","changed"],
    ["removed.txt","deleted","removed",null], ["new space.txt","added",null,"new"],
  ]) {
    const file = byName[name];
    assert.equal(file.action,action);
    assert.equal(file.truncated,false);
    assert.equal(file.before_snapshot && read(job.log_dir,file.before_snapshot),before);
    assert.equal(file.after_snapshot && read(job.log_dir,file.after_snapshot),after);
  }
  for (const key of ["large","binary"]) {
    assert.equal(byName[key].truncated,true);
    assert.equal(byName[key].after_snapshot,null);
  }
});

test("resume rejects active jobs and missing sessions, retry requires prompt.txt", async () => {
  for (const [f,action,pattern] of [
    [fixture({status:"running"}),"resume",/running/],
    [fixture({session_id:null}),"resume",/session_id/],
    [fixture(),"retry",/prompt\.txt/],
  ]) {
    assert.match((await launch(f,action,[],"",1)).error,pattern);
    assert.deepEqual(fs.readdirSync(f.jobs),["parent"]);
  }
});

test("resume returns before completion and preserves parent context", async () => {
  const f = fixture();
  const job = await launch(f,"resume",["--prompt-stdin"],"pause");
  assert.equal(job.status,"running");
  assert.equal(job.parent_job_id,"parent");
  assert.equal(job.log_dir,path.join(f.jobs,job.job_id));
  assert.equal(json(job.log_dir,"meta.json").status,"running");
  fs.writeFileSync(path.join(job.log_dir,"last-message.md.go"),"");
  const meta = await finish(job);
  assert.equal(meta.status,"completed",meta.error);
  for (const key of ["coordinator_id","coordinator_name","coordinator_started_at","session_id","model","reasoning_effort","sandbox","cwd"])
    assert.equal(meta[key],f.meta[key]);
  assert.equal(meta.parent_job_id,"parent");
  assert.equal(meta.root_job_id, "parent");
  assert.deepEqual(json(path.join(f.jobs, "parent"), "meta.json").continued_by_job_ids, [job.job_id]);
  assert.equal(read(job.log_dir,"last-message.md"),"pause");
  assert.equal(lines(job.log_dir,"last-message.md.calls")[0].args[1],"resume");
  assert.ok(lines(job.log_dir,"timeline.jsonl").some(e => e.kind === "TURN_DONE"));
  assert.match(read(job.log_dir,"stderr.log"),/mock stderr/);
});

test("detached supervisor handles cancellation marker", async () => {
  const job = await launch(fixture(),"resume",["--prompt","pause"]);
  fs.writeFileSync(path.join(job.log_dir,"cancel.requested"),"");
  assert.equal((await finish(job)).status,"cancelled");
});

test("unwrapWindowsCmdShim resolves npm/pnpm .cmd shims to underlying script or exe", async () => {
  const { unwrapWindowsCmdShim } = await import("../server/codex-mcp.mjs");
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "codex-shim-"));
  const target = path.join(base, "node_modules", "@openai", "codex", "bin", "codex.js");
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, "#!/usr/bin/env node\n");
  const npmCmd = path.join(base, "codex.cmd");
  fs.writeFileSync(npmCmd, '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  assert.equal(unwrapWindowsCmdShim(npmCmd), path.resolve(target));
  const pnpmCmd = path.join(base, "codex-pnpm.cmd");
  fs.writeFileSync(pnpmCmd, '@ECHO off\r\n"%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
  assert.equal(unwrapWindowsCmdShim(pnpmCmd), path.resolve(target));
  assert.equal(unwrapWindowsCmdShim(target), target);
  fs.rmSync(base, { recursive: true, force: true });
});
