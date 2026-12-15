#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const options = {
  mode: "all", timeout: 1800, "poll-ms": 1000,
  "jobs-dir": process.env.CODEX_WORKER_JOBS_DIR || path.join(os.homedir(), ".gemini", "codex-worker-jobs"),
};
const ids = new Set();
function usage() {
  console.error("Usage: node wait-job.mjs <job_id...> [--mode all|any] [--timeout seconds] [--jobs-dir path] [--poll-ms ms]");
  process.exit(2);
}
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg.startsWith("--")) {
    const key = arg.slice(2);
    if (!Object.hasOwn(options, key) || !args[++i]) usage();
    options[key] = args[i];
  } else if (/^[\w-]+$/.test(arg)) ids.add(arg);
  else usage();
}
const { mode } = options;
const pollMs = Number(options["poll-ms"]);
const timeoutMs = Number(options.timeout) * 1000;
if (!ids.size || !["any", "all"].includes(mode) ||
    !Number.isFinite(timeoutMs) || timeoutMs < 0 || timeoutMs > 2147483647 ||
    !Number.isInteger(pollMs) || pollMs < 1 || pollMs > 2147483647) usage();

const start = Date.now();
const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
const records = [...ids].map(id => ({ id, dir: path.join(options["jobs-dir"], id) }));
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === "EPERM"; }
}

function read(record, now) {
  try {
    record.meta = JSON.parse(fs.readFileSync(path.join(record.dir, "meta.json"), "utf8"));
  } catch { /* Keep the last snapshot during file replacement. */ }
  const m = record.meta || {};
  const orphaned = m.status === "running" && (
    m.phase === "recovering"
      ? Boolean(m.supervisor_pid) && !alive(m.supervisor_pid)
      : !alive(m.pid) && (!m.supervisor_pid || !alive(m.supervisor_pid))
  );
  if (orphaned) {
    if (record.pid !== m.pid) record.deadSince = null;
    record.pid = m.pid;
    record.deadSince ??= now;
  } else record.deadSince = null;
  const orphan = record.deadSince != null && now - record.deadSince >= 5000;
  const end = Date.parse(m.finished_at) || now;
  const seconds = iso => Math.max(0, Math.floor((end - (Date.parse(iso) || start)) / 1000));
  return {
    job_id: record.id, label: m.label ?? null, status: orphan ? "interrupted" : m.status ?? "unknown",
    phase: orphan ? "interrupted" : m.phase ?? m.status ?? null,
    health: orphan ? "fatal" : m.health ?? null,
    elapsed: seconds(m.started_at) + "s", idle_seconds: seconds(m.last_output_at || m.started_at),
    exit_code: m.exit_code ?? null, recovery_attempts: m.recovery?.attempts ?? 0,
    error: orphan ? "Worker process disappeared" : m.error?.slice(0, 300) ?? null,
    last_message_preview: m.last_message_preview?.slice(0, 300) ?? null,
  };
}

let finished = false;
function check(expired = false) {
  if (finished) return;
  const now = Date.now();
  const jobs = records.map(record => read(record, now));
  const done = jobs[mode === "all" ? "every" : "some"](job => terminal.has(job.status));
  if (!done && !expired) return;
  finished = true;
  clearInterval(poll);
  clearTimeout(deadline);
  for (const record of records) record.watcher?.close();
  console.log(JSON.stringify({ mode, timed_out: !done, elapsed_seconds: (now - start) / 1000, jobs }));
}

const poll = setInterval(check, pollMs);
const deadline = setTimeout(() => check(true), timeoutMs);
for (const record of records) {
  try {
    record.watcher = fs.watch(record.dir, (_, name) => {
      if (!name || name === "meta.json") check();
    });
    record.watcher.on("error", () => record.watcher.close());
  } catch { /* Directory missing or watch unsupported. Polling remains active. */ }
}
check(timeoutMs === 0);
