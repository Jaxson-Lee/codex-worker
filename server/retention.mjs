import fs from "node:fs";
import path from "node:path";
import { setImmediate } from "node:timers/promises";
import { resolveSafeJobDir, readJsonSafe, queuedItems, isPidAlive } from "./control-protocol.mjs";

export async function readJobs(root) {
  const jobs = [];
  const entries = await fs.promises.readdir(root, { withFileTypes: true });
  for (const [i, entry] of entries.entries()) {
    if (i % 32 === 0) await setImmediate();
    if (!entry.isDirectory()) continue;
    try {
      const dir = resolveSafeJobDir(root, entry.name);
      const meta = readJsonSafe(path.join(dir, "meta.json"));
      if (meta?.job_id === entry.name) jobs.push(meta);
    } catch { /* Ignore inaccessible or unsafe directories. */ }
  }
  return jobs;
}

function workspace(job) {
  const cwd = job.original_cwd || job.cwd;
  if (!cwd || typeof cwd !== "string") return null;
  const normalized = path.resolve(cwd);
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export function groupJobsIntoThreads(jobs) {
  const byId = new Map(jobs.map(job => [job.job_id, job]));
  const roots = new Map();
  function rootOf(job) {
    const seen = new Set();
    while (!job.root_job_id && job.parent_job_id && !roots.has(job.job_id)) {
      if (seen.has(job.job_id)) break;
      seen.add(job.job_id);
      job = byId.get(job.parent_job_id) || { job_id: job.parent_job_id };
    }
    const id = String(job.root_job_id || roots.get(job.job_id) || job.job_id);
    for (const member of seen) roots.set(member, id);
    return id;
  }
  // A legacy root may predate session capture. Attach sessionless members
  // when the chain identifies one session, without merging distinct retries.
  const sessions = new Map();
  for (const job of jobs) {
    if (!job.session_id) continue;
    const id = rootOf(job);
    if (!sessions.has(id)) sessions.set(id, job.session_id);
    else if (sessions.get(id) !== job.session_id) sessions.set(id, null);
  }
  const threads = new Map();
  for (const job of jobs) {
    const rootJobId = rootOf(job);
    const root = byId.get(rootJobId);
    const key = job.session_id || root?.session_id || sessions.get(rootJobId) || rootJobId;
    const time = Date.parse(job.started_at);
    const started = Number.isFinite(time) ? time : Infinity;
    let thread = threads.get(key);
    if (!thread) {
      thread = { rootJobId, workspace: null, createdAt: Infinity, jobs: [] };
      threads.set(key, thread);
    }
    if (!thread.jobs.length || started < thread.createdAt ||
        (started === thread.createdAt && rootJobId < thread.rootJobId)) {
      thread.createdAt = started;
      thread.rootJobId = rootJobId;
      thread.workspace = workspace(root || job) || workspace(job);
    }
    thread.jobs.push(job);
  }
  return [...threads.values()];
}

export async function pruneOldThreads(jobsRoot, {
  keepPerWorkspace = 20, excludeJobIds = [], dryRun = false,
} = {}) {
  if (!Number.isSafeInteger(keepPerWorkspace) || keepPerWorkspace < 0)
    throw new RangeError("Invalid thread limit");
  const result = { prunedThreads: 0, prunedJobs: 0, keptThreads: 0, skippedRunningThreads: 0 };
  const excluded = excludeJobIds instanceof Set ? excludeJobIds : new Set(excludeJobIds);
  const workspaces = new Map();
  const threads = groupJobsIntoThreads(await readJobs(jobsRoot));

  const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);

  function eligibleDirs(thread) {
    const dirs = [];
    for (const job of thread.jobs) {
      try {
        const dir = resolveSafeJobDir(jobsRoot, job.job_id);
        const current = readJsonSafe(path.join(dir, "meta.json"));
        if (excluded.has(job.job_id) || !current || current.job_id !== job.job_id ||
            !terminal.has(current.status) || !Number.isFinite(Date.parse(current.started_at)) ||
            isPidAlive(current.pid) || queuedItems(dir).length ||
            fs.existsSync(path.join(dir, ".control-lock")) ||
            current.session_id !== job.session_id || current.started_at !== job.started_at ||
            current.root_job_id !== job.root_job_id || current.parent_job_id !== job.parent_job_id ||
            workspace(current) !== workspace(job)) return null;
        dirs.push(dir);
      } catch { return null; }
    }
    return dirs;
  }

  for (const [i, thread] of threads.entries()) {
    if (i % 32 === 0) await setImmediate();
    if (!thread.workspace || !Number.isFinite(thread.createdAt) || !eligibleDirs(thread)) {
      result.skippedRunningThreads++;
      continue;
    }
    if (!workspaces.has(thread.workspace)) workspaces.set(thread.workspace, []);
    workspaces.get(thread.workspace).push(thread);
  }
  for (const finished of workspaces.values()) {
    finished.sort((a, b) => b.createdAt - a.createdAt || b.rootJobId.localeCompare(a.rootJobId));
    result.keptThreads += Math.min(finished.length, keepPerWorkspace);
    for (const thread of finished.slice(keepPerWorkspace)) {
      // Revalidate every member immediately before scheduling any removal.
      const dirs = eligibleDirs(thread);
      if (!dirs) {
        result.skippedRunningThreads++;
        continue;
      }
      if (!dryRun) await Promise.all(dirs.map(dir =>
        fs.promises.rm(dir, { recursive: true, force: true })));
      result.prunedThreads++;
      result.prunedJobs += dirs.length;
    }
  }
  return result;
}
