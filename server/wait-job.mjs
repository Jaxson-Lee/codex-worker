#!/usr/bin/env node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isTuiActive, isUserStop, MAX_CHAIN_HOPS, summarizeInterventions, validJobId } from "./thread-chain.mjs";

const options = {
  mode: "all", timeout: 1800, "poll-ms": 1000,
  "jobs-dir": process.env.CODEX_WORKER_JOBS_DIR || path.join(os.homedir(), ".gemini", "codex-worker-jobs"),
};
const ids = new Set();
let followChain = true;
function usage() {
  console.error("Usage: node wait-job.mjs <job_id...> [--mode all|any] [--timeout seconds] [--jobs-dir path] [--poll-ms ms] [--follow-chain|--no-follow-chain]");
  process.exit(2);
}
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const arg = args[i];
  if (arg === "--follow-chain" || arg === "--no-follow-chain") {
    followChain = arg === "--follow-chain";
  } else if (arg.startsWith("--")) {
    const key = arg.slice(2);
    if (!Object.hasOwn(options, key) || !args[++i]) usage();
    options[key] = args[i];
  } else if (validJobId(arg)) ids.add(arg);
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
const records = [...ids].map(id => ({ id, requested: id, visited: new Set([id]), history: [] }));
function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === "EPERM"; }
}

function watch(record, dir) {
  if (record.watcher) return;
  try {
    const watcher = fs.watch(dir, (_, name) => {
      if (!name || name === "meta.json") check();
    });
    record.watcher = watcher;
    watcher.on("error", () => {
      watcher.close();
      if (record.watcher === watcher) record.watcher = null;
    });
  } catch { /* Poll until the directory exists or watching becomes available. */ }
}

function read(record, now) {
  let m, chainError;
  while (true) {
    const dir = path.join(options["jobs-dir"], record.id);
    watch(record, dir);
    try {
      record.meta = JSON.parse(fs.readFileSync(path.join(dir, "meta.json"), "utf8"));
    } catch (err) {
      if (!record.meta && ["EACCES", "EPERM"].includes(err.code)) {
        console.error(`Cannot read job metadata in ${dir} (${err.code}). Check --jobs-dir and permissions.`);
        process.exit(3);
      }
      // Keep the last snapshot during file replacement.
    }
    m = { ...record.meta, job_id: record.id };
    const next = m.superseded_by_job_id;
    if (!followChain || !next || isUserStop(m)) break;
    if (!validJobId(next)) chainError = "Invalid successor job_id";
    else if (record.visited.has(next)) chainError = "Thread cycle detected";
    else if (record.history.length >= MAX_CHAIN_HOPS) chainError = "Thread hop limit exceeded";
    if (chainError) break;
    record.watcher?.close();
    record.history.push(m);
    record.visited.add(next);
    Object.assign(record, { id: next, watcher: null, meta: null, pid: null, deadSince: null });
  }
  const tui = isTuiActive(m);
  const pid = tui ? m.tui_pid || m.supervisor_pid : m.pid;
  const orphaned = tui ? !alive(pid) : m.status === "running" && (
    m.phase === "recovering"
      ? Boolean(m.supervisor_pid) && !alive(m.supervisor_pid)
      : !alive(m.pid) && (!m.supervisor_pid || !alive(m.supervisor_pid))
  );
  if (orphaned) {
    if (record.pid !== pid) record.deadSince = null;
    record.pid = pid;
    record.deadSince ??= now;
  } else record.deadSince = null;
  const orphan = record.deadSince != null && now - record.deadSince >= 5000;
  const interrupted = Boolean(orphan || chainError);
  const stopped = isUserStop(m);
  const status = stopped ? "cancelled" : interrupted ? "interrupted" : m.status ?? "unknown";
  const interventions = summarizeInterventions([...record.history, { ...m, status }]);
  const root = m.root_job_id || record.history[0]?.root_job_id;
  const end = Date.parse(m.finished_at) || now;
  const seconds = iso => Math.max(0, Math.floor((end - (Date.parse(iso) || start)) / 1000));
  return {
    requested_job_id: record.requested, root_job_id: validJobId(root) ? root : record.requested,
    job_id: record.id, label: m.label ?? null, status,
    phase: interrupted || stopped ? status : m.phase ?? m.status ?? null,
    health: interrupted ? "fatal" : m.health ?? null,
    user_intervened: interventions.length > 0, interventions, chain_length: record.visited.size,
    cancelled_by: m.cancelled_by ?? null, cancel_reason: m.cancel_reason ?? null,
    recommended_action: stopped ? "user_stopped_do_not_auto_restart" :
      status !== "completed" ? "inspect_logs" : interventions.length ? "read_latest_result" : "done",
    elapsed: seconds(m.started_at) + "s", idle_seconds: seconds(m.last_output_at || m.started_at),
    exit_code: m.exit_code ?? null, recovery_attempts: m.recovery?.attempts ?? 0,
    error: chainError ?? (orphan ? "Worker process disappeared" : m.error?.slice(0, 300) ?? null),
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
check(timeoutMs === 0);
