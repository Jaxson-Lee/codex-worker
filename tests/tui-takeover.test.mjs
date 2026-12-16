import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { isPidAlive, readJsonSafe, writeJsonAtomic } from "../server/control-protocol.mjs";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "tui-"));
const jobs = path.join(root, "jobs");
const cwd = path.join(root, "repo");
const sessions = path.join(root, "sessions", "2026", "01", "02");
for (const dir of [jobs, cwd, sessions]) fs.mkdirSync(dir, { recursive: true });
after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 }));
const cli = fileURLToPath(new URL("../server/worker-ctl.mjs", import.meta.url));
const mock = path.join(root, "codex mock.mjs");
const file = (id, name = "meta.json") => path.join(jobs, id, name);
const meta = id => readJsonSafe(file(id));
const read = (id, name) => fs.readFileSync(file(id, name), "utf8");
const events = id => read(id, "timeline.jsonl").trim().split("\n").map(line => JSON.parse(line).kind);
fs.writeFileSync(mock, `import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
const args = process.argv.slice(2);
const root = process.env.CODEX_HOME;
if (args[0] === "exec") {
  console.log(JSON.stringify({ type: "thread.started", thread_id: "live" }));
  await sleep(15000);
} else if (args[1] === "interrupt") {
  await sleep(10000);
} else if (args[1] === "live") {
  fs.writeFileSync(path.join(root, "args"), JSON.stringify(args));
  for (let i=0; i<400 && !fs.existsSync(path.join(root, "release")); i++) await sleep(25);
  fs.writeFileSync("tracked", "edited");
  const timestamp = new Date().toISOString();
  const msg = (role, text) => ({ timestamp, type: "response_item",
    payload: { type: "message", role, content: [{ text }] } });
  const rows = [{ ...msg("user", "old"), timestamp: "2000-01-01T00:00:00Z" },
    msg("user", "new prompt"), msg("assistant", "early"),
    { timestamp, type: "event_msg", payload: { type: "agent_message", message: "latest" } }];
  fs.writeFileSync(path.join(root,"sessions","2026","01","02","rollout-live.jsonl"),
    rows.map(row => JSON.stringify(row)).join("\\n") + "\\n{");
  process.exitCode = 1;
}
`);
Object.assign(process.env, { CODEX_BIN: mock, CODEX_HOME: root, CODEX_WORKER_JOBS_DIR: jobs });
const { launchLocalJob } = await import("../server/codex-mcp.mjs");

function seed(id, extra = {}) {
  fs.mkdirSync(path.join(jobs, id));
  fs.writeFileSync(file(id, "prompt.txt"), "hold");
  writeJsonAtomic(file(id), { job_id: id, cwd, effective_cwd: cwd, session_id: id,
    status: "completed", model: "mock", sandbox: "workspace-write", continued_by_job_ids: [], ...extra });
}

function attach(id, bin = mock) {
  const child = spawn(process.execPath, [cli, "attach-tui", "--jobs-dir", jobs, "--job-id", id,
    "--codex-bin", bin], { timeout: 15000, env: { ...process.env, CODEX_BIN: "" } });
  let stderr = "", stdout = "";
  child.stderr.on("data", data => stderr += data);
  child.stdout.on("data", data => stdout += data);
  const done = new Promise(resolve => child.on("close", code => resolve({ code, stderr, stdout })));
  return { child, done };
}

async function until(check) {
  for (let i = 0; i < 400; i++) {
    const result = check();
    if (result) return result;
    await sleep(25);
  }
  assert.fail("Timeout: " + check);
}

test("live exec publishes successor with cancellation before interactive resume", async t => {
  const git = (...args) => execFileSync("git", args, { cwd });
  git("init", "-q");
  fs.writeFileSync(path.join(cwd, "tracked"), "original");
  git("add", "tracked");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "init");
  fs.writeFileSync(path.join(cwd, "tracked"), "preexisting");
  seed("origin");
  const job = launchLocalJob("retry", "origin");
  const id = job.meta.job_id;
  await until(() => meta(id)?.session_id === "live");
  const pid = meta(id).pid;
  const published = [];
  const rename = fs.renameSync;
  t.mock.method(fs, "renameSync", (src, dst) => {
    if (dst === file(id)) published.push(readJsonSafe(src));
    return rename(src, dst);
  });
  const { child, done } = attach("origin");
  const parent = await job.donePromise;
  assert.equal(parent.status, "cancelled");
  assert.equal(parent.cancelled_by, "user");
  assert.equal(parent.cancel_reason, "user_tui_takeover");
  assert.equal(parent.session_id, "live");
  const next = parent.superseded_by_job_id;
  assert.ok(next);
  assert.equal(published.find(m => m.status !== "running").superseded_by_job_id, next);
  assert.ok(events(id).includes("USER_TUI_TAKEOVER"));
  assert.equal(isPidAlive(pid), false);
  const args = await until(() => readJsonSafe(path.join(root, "args")));
  assert.deepEqual(args, ["resume", "live", "-C", cwd, "-m", "mock", "-s", "workspace-write"]);
  const active = meta(next);
  assert.equal(active.parent_job_id, id);
  assert.equal(active.root_job_id, "origin");
  assert.equal(active.phase, "tui_active");
  assert.equal(active.status, "running");
  assert.equal(active.actor, "user");
  assert.equal(active.mode, "tui");
  assert.equal(active.tui_pid, child.pid);
  assert.ok(isPidAlive(active.pid));
  fs.writeFileSync(path.join(root, "release"), "");
  const result = await done;
  assert.equal(result.code, 0, result.stderr);
  const final = meta(next);
  assert.equal(final.status, "completed");
  assert.equal(final.exit_code, 1);
  assert.equal(final.prompt_preview, "new prompt");
  assert.equal(read(next, "prompt.txt"), "new prompt");
  assert.equal(read(next, "last-message.md"), "latest");
  assert.deepEqual(events(next), ["USER_TUI_START", "MESSAGE", "FILE", "USER_TUI_EXIT"]);
  assert.deepEqual(final.files_touched, ["tracked"]);
  assert.equal(final.changes_count, 1);
  const [change] = readJsonSafe(file(next, "changes.json")).files;
  assert.equal(change.action, "modified");
  assert.equal(read(next, change.before_snapshot), "preexisting");
  assert.equal(read(next, change.after_snapshot), "edited");
});

test("completed tail continues without a rollout", async () => {
  seed("old", { superseded_by_job_id: "tail" });
  seed("tail", { root_job_id: "old" });
  const result = await attach("old").done;
  assert.equal(result.code, 0, result.stderr);
  const [id] = meta("tail").continued_by_job_ids;
  assert.equal(meta(id).parent_job_id, "tail");
  assert.equal(meta(id).status, "completed");
  assert.equal(meta(id).exit_code, 0);
  assert.ok(meta(id).finished_at);
  assert.equal(read(id, "prompt.txt"), "");
});

test("orphaned exec is stopped after delayed session publication", async t => {
  const orphan = spawn(process.execPath, ["-e", "setTimeout(()=>{},15000)"]);
  t.after(() => orphan.kill());
  seed("orphan", { status: "running", pid: orphan.pid, supervisor_pid: null, session_id: null });
  const { done } = attach("orphan");
  await sleep(350);
  writeJsonAtomic(file("orphan"), { ...meta("orphan"), session_id: "ready" });
  const result = await done;
  assert.equal(result.code, 0, result.stderr);
  assert.equal(isPidAlive(orphan.pid), false);
  assert.equal(meta("orphan").status, "cancelled");
  assert.equal(meta(meta("orphan").superseded_by_job_id).session_id, "ready");
});

test("missing session and cyclic chains fail before creating a job", async () => {
  seed("missing", { session_id: null });
  seed("cycle", { continued_by_job_ids: ["cycle"] });
  const before = fs.readdirSync(jobs);
  for (const [id, pattern] of [["missing", /session_id/], ["cycle", /cycle/i]]) {
    const result = await attach(id).done;
    assert.equal(result.code, 1);
    assert.match(result.stderr, pattern);
  }
  assert.deepEqual(fs.readdirSync(jobs), before);
});

test("spawn error leaves a finalized child", async () => {
  seed("failed");
  const result = await attach("failed", path.join(root, "absent")).done;
  assert.equal(result.code, 1);
  const [id] = meta("failed").continued_by_job_ids;
  assert.equal(meta(id).status, "cancelled");
  assert.ok(meta(id).finished_at);
});

test("an unresponsive supervisor cannot share a live session with the TUI", async () => {
  seed("blocked", { status: "running", supervisor_pid: process.pid });
  const { done } = attach("blocked");
  const request = await until(() => readJsonSafe(file("blocked", "cancel.json")));
  assert.equal(request.reason, "user_tui_takeover");
  assert.equal(meta(request.successor_job_id).pid, null);
  const result = await done;
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Timed out/);
  assert.equal(meta("blocked").status, "running");
  assert.equal(fs.existsSync(file("blocked", "cancel.json")), false);
  assert.equal(meta(request.successor_job_id).status, "cancelled");
  assert.equal(meta(request.successor_job_id).pid, null);
});

test("interactive cancellation waits for child close and writes exit timeline", async () => {
  seed("interrupt");
  const { child, done } = attach("interrupt");
  const id = await until(() => meta("interrupt").continued_by_job_ids[0]);
  const pid = await until(() => meta(id)?.pid);
  // Windows terminates the target directly for process.kill, bypassing JS signal handlers.
  if (process.platform === "win32")
    writeJsonAtomic(file(id, "cancel.json"), { actor: "user", reason: "user_stop" });
  else child.kill("SIGTERM");
  const result = await done;
  assert.equal(result.code, 1);
  assert.equal(isPidAlive(pid), false);
  assert.equal(meta(id).status, "cancelled");
  assert.equal(meta(id).signal, "SIGTERM");
  assert.equal(events(id).at(-1), "USER_TUI_EXIT");
});
