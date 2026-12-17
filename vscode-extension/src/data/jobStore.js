"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const { EventEmitter } = require("node:events");
const { createHash } = require("node:crypto");

function resolveJobsDir(dir) {
  dir ||= process.env.CODEX_WORKER_JOBS_DIR ||
    path.join(os.homedir(), ".gemini", "codex-worker-jobs");
  return path.resolve(dir.replace(/^~(?=[\\/]|$)/, () => os.homedir()));
}


function modColorIndex(mod) {
  const name = typeof mod === "string" ? mod.trim().toLowerCase() : "";
  if (!name) return null;
  const number = name.match(/\d+$/);
  if (number) return (Number(number[0].slice(-3)) + 7) % 8;
  const letter = name.match(/(?:^|[^a-z]|^mod)([a-z])$/);
  if (letter) return (letter[1].charCodeAt(0) - 97) % 8;
  return createHash("sha256").update(name).digest()[0] % 8;
}

function hierarchyFields(latest, root) {
  const clean = value => typeof value === "string" && value.trim().slice(0, 80);
  const field = key => clean(latest[key]) || clean(root[key]) || null;
  const mod = field("mod");
  const source = latest.hierarchy_source || root.hierarchy_source;
  return { hierarchySource: ["explicit", "inferred"].includes(source) ? source : null,
    taskName: field("task_name"), wave: field("wave"), mod, modColorIndex: modColorIndex(mod) };
}

function normalizedPath(cwd) {
  if (!cwd) return "";
  const full = path.resolve(cwd);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function isCurrentWorkspace(cwd, folders = require("vscode").workspace.workspaceFolders) {
  return !!cwd && !!folders?.some(({ uri }) => {
    const rel = path.relative(normalizedPath(uri.fsPath), normalizedPath(cwd));
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  });
}


function computeIdleSeconds(m, now = Date.now()) {
  const last = m.last_meaningful_event_at || m.last_output_at || m.last_event_at || m.started_at;
  return Math.max(0, Math.floor((now - Date.parse(last)) / 1000)) || 0;
}

const STATUS_META = {
  steering: ["sync~spin", "charts.blue", "Steering…"],
  user_stopped: ["circle-slash", "charts.yellow", "Stopped by you"],
  cancelling: ["loading~spin", "descriptionForeground", "Cancelling..."],
  recovering: ["sync~spin", "charts.orange", "Recovering"],
  stalled: ["warning", "charts.orange", "Stalled"],
  reconnecting: ["sync~spin", "charts.yellow", "Reconnecting"],
  degraded_https: ["sync~spin", "charts.blue", "Running (HTTPS)"],
  running: ["sync~spin", "charts.blue", "Running"],
  completed: ["pass-filled", "testing.iconPassed", "Completed"],
  failed: ["error", "testing.iconFailed", "Failed"],
  cancelled: ["circle-slash", "charts.yellow", "Cancelled"],
  interrupted: ["warning", "charts.orange", "Interrupted"],
};

function deriveDisplayState(m, isCancelling = false) {
  let state = m.status;
  if (m.cancelled_by === "user" && m.cancel_reason === "user_stop") state = "user_stopped";
  else if (state === "running") {
    if (isCancelling) state = "cancelling";
    else if (m.phase === "steering") state = "steering";
    else if (m.phase === "recovering" || m.health === "recovering") state = "recovering";
    else if (["stalled", "reconnecting", "degraded_https"].includes(m.health)) state = m.health;
  }
  const [icon, color, name] = STATUS_META[state] || ["question", "foreground", state];
  let label = name;
  if (state === "recovering") label += ` ${m.recovery?.attempts ?? 0}/${m.recovery?.max_attempts ?? "?"}`;
  if (state === "reconnecting") label += ` ${m.transport?.reconnect_attempt ?? 0}/${m.transport?.reconnect_max ?? "?"}`;
  if (state === "stalled") label += " · idle " + computeIdleSeconds(m) + "s";
  return { state, icon, color, label };
}

// A session can arrive after the first scan, or only on a descendant.
// Join both kinds of links before choosing the public key.
function indexThreads(jobs) {
  const links = new Map(), byKey = new Map(), byJob = new Map();
  function find(key) {
    let root = key;
    while (links.has(root)) root = links.get(root);
    if (key !== root) links.set(key, root);
    return root;
  }
  for (const { meta: m } of jobs.values()) {
    for (const link of [m.parent_job_id, m.root_job_id, m.session_id && "session:" + m.session_id]) {
      if (!link) continue;
      const a = find(m.job_id), b = find(link);
      if (a !== b) links.set(a, b);
    }
  }
  const groups = new Map();
  for (const job of jobs.values()) {
    const key = find(job.meta.job_id);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(job);
  }
  for (const group of groups.values()) {
    // Input is newest first. Visit parents before children even on timestamp ties.
    const ordered = [], seen = new Set();
    for (let job of group.reverse()) {
      const branch = [];
      while (job && !seen.has(job)) {
        seen.add(job);
        branch.push(job);
        job = jobs.get(job.meta.parent_job_id);
      }
      ordered.push(...branch.reverse());
    }
    const latestJob = ordered.at(-1), tail = latestJob.meta;
    const rootJobId = tail.root_job_id || ordered[0].meta.root_job_id ||
      ordered[0].meta.parent_job_id || ordered[0].meta.job_id;
    const rootJob = jobs.get(rootJobId) || ordered[0];
    const threadKey = tail.session_id || ordered.find(j => j.meta.session_id)?.meta.session_id || rootJobId;
    const thread = { threadKey, rootJobId, latestJobId: tail.job_id, jobs: ordered, rootJob, latestJob,
      ...hierarchyFields(tail, rootJob.meta), turnCount: ordered.length, queuedCount: tail.queued_count || 0,
      userIntervened: ordered.some(({ meta: m }) => m.actor === "user" || m.cancelled_by === "user" ||
        !!m.intervention_kind || m.queued_count > 0) };
    byKey.set(threadKey, thread);
    for (const job of ordered) byJob.set(job.meta.job_id, thread);
  }
  return { byKey, byJob };
}

function createJobStore({ vscode = require("vscode"), jobsDir, config, concurrency = 8 } = {}) {
  const get = (key, fallback) => (config || vscode.workspace.getConfiguration("codexWorker")).get(key, fallback);
  const events = new EventEmitter();
  const digests = new WeakMap();
  const getJobsDir = () => resolveJobsDir(typeof jobsDir === "function" ? jobsDir() : jobsDir || get("jobsDir"));
  const cancelling = new Set(), unseen = new Set(), knownIds = new Set();
  let root, seenInitialScan = false, disposed = false, fingerprint;
  let jobs = new Map(), cache = new Map(), unreadable = new Set();
  let threads;
  let scoped = [], visible = [], counts = {}, filter = "all";
  let diagnostics = { state: "ok", errorMessage: "", unreadableCount: 0, totalJobsCount: 0 };
  const subscribe = name => listener => {
    events.on(name, listener);
    return { dispose: () => events.off(name, listener) };
  };
  const attention = m => ["failed", "interrupted"].includes(m.status) ||
    ["recovering", "stalled"].includes(deriveDisplayState(m).state);

  function publish() {
    if (disposed) return;
    threads = undefined;
    const only = get("onlyCurrentWorkspace", false);
    const current = m => isCurrentWorkspace(m.original_cwd || m.cwd, vscode.workspace.workspaceFolders || []);
    scoped = [...jobs.values()].filter(({ meta }) => !only || current(meta));
    const running = [], history = [];
    counts = { running: 0, completed: 0, failed: 0, interrupted: 0, cancelled: 0, attention: 0, stalled: 0, recovering: 0 };
    for (const { meta: m } of scoped) {
      counts[m.status]++;
      if (attention(m)) counts.attention++;
      const state = deriveDisplayState(m).state;
      if (state === "stalled" || state === "recovering") counts[state]++;
      (m.status === "running" ? running : history).push(jobs.get(m.job_id));
    }
    counts.done = counts.completed;
    const limit = Math.max(0, get("maxJobs", 30));
    visible = (get("showAllRunningJobs", true) ? running.concat(history.slice(0, limit)) : scoped.slice(0, limit))
      .filter(({ meta }) => filter === "all" || (filter === "attention" ? attention(meta) : meta.status === filter));
    const hash = createHash("sha256");
    hash.update(JSON.stringify([counts, diagnostics, filter, only, get("groupBy"), [...cancelling], [...unseen],
      [...jobs.values()].map(({ meta: m }) => [m.job_id, m.status, m.phase, m.session_id, m.root_job_id,
        m.hierarchy_source, m.task_name, m.wave, m.mod, m.label, m.parent_job_id, m.queued_count, m.superseded_by_job_id,
        m.actor, m.intervention_kind, m.cancelled_by, m.cancel_reason]),
      running.map(({ meta }) => [meta.job_id, meta.current_activity, meta.health])]));
    for (const job of visible) {
      // Terminal job objects are reused until their stat signature changes.
      if (!digests.has(job)) digests.set(job, createHash("sha256").update(JSON.stringify(job)).digest());
      hash.update(digests.get(job)).update(current(job.meta) ? "1" : "0");
    }
    const next = hash.digest("hex");
    if (next !== fingerprint) {
      fingerprint = next;
      events.emit("change");
    }
  }

  async function read(dir, force) {
    try {
      const file = path.join(dir, "meta.json");
      const { mtimeMs, size } = await fs.stat(file);
      const previous = cache.get(dir);
      if (!force && previous?.mtimeMs === mtimeMs && previous.size === size) return previous.job;
      const meta = JSON.parse(await fs.readFile(file, "utf8"));
      if (!meta?.job_id || !["running", "completed", "failed", "cancelled", "interrupted"].includes(meta.status))
        throw new Error("Invalid job metadata");
      if (meta.queued_count == null) {
        try {
          const queue = JSON.parse(await fs.readFile(path.join(dir, "queue.json"), "utf8"));
          meta.queued_count = Array.isArray(queue?.items) ? queue.items.length : 0;
        } catch { meta.queued_count = 0; }
      }
      const exists = async name => fs.stat(path.join(dir, name)).then(s => s.isFile(), () => false);
      const [hasResult, hasStderr] = await Promise.all([exists("last-message.md"), exists("stderr.log")]);
      const job = { dir, meta, hasResult, hasStderr };
      if (meta.status !== "running") cache.set(dir, { job, mtimeMs, size });
      else cache.delete(dir);
      unreadable.delete(dir);
      return job;
    } catch {
      unreadable.add(dir);
      cache.delete(dir);
    }
  }

  async function scan(force, id) {
    if (disposed) return;
    const dir = getJobsDir();
    if (root !== dir) {
      root = dir;
      jobs.clear();
      cache.clear();
      knownIds.clear();
      cancelling.clear();
      unseen.clear();
      seenInitialScan = false;
    }
    const target = jobs.get(id);
    let next = new Map(jobs);
    if (target) {
      const job = await read(target.dir, true);
      if (job?.meta.job_id === id) next.set(id, job);
    } else {
      let dirs;
      try {
        dirs = (await fs.readdir(root, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => path.join(root, e.name));
      } catch (err) {
        const missing = err.code === "ENOENT";
        if (missing) {
          jobs.clear();
          cache.clear();
          cancelling.clear();
          unseen.clear();
          seenInitialScan = true;
        }
        diagnostics = { state: missing ? "missing_dir" : "read_error", errorMessage: err.message,
          unreadableCount: 0, totalJobsCount: jobs.size };
        return publish();
      }
      const previous = new Map([...jobs.values()].map(j => [j.dir, j]));
      unreadable = new Set();
      const present = new Set(dirs);
      for (const key of cache.keys()) if (!present.has(key)) cache.delete(key);
      next = new Map();
      let index = 0;
      async function worker() {
        while (!disposed && index < dirs.length) {
          const folder = dirs[index++];
          const job = await read(folder, force) || previous.get(folder);
          if (job) next.set(job.meta.job_id, job);
        }
      }
      await Promise.all(Array.from({ length: Math.min(dirs.length, Math.max(1, concurrency)) }, worker));
      diagnostics = { state: "ok", errorMessage: "", totalJobsCount: dirs.length };
    }
    if (disposed) return;
    diagnostics = { ...diagnostics, unreadableCount: unreadable.size };
    const transitions = [];
    for (const [key, job] of next) {
      const previous = jobs.get(key);
      const status = job.meta.status;
      if (status !== "running") cancelling.delete(key);
      if (seenInitialScan && (previous ? previous.meta.status !== status :
          !knownIds.has(key) && ["failed", "completed"].includes(status))) {
        transitions.push({ job, previous, from: previous?.meta.status, to: status });
        if (status === "failed") unseen.add(key);
      }
      knownIds.add(key);
    }
    for (const key of unseen) if (next.get(key)?.meta.status !== "failed") unseen.delete(key);
    for (const key of cancelling) if (!next.has(key)) cancelling.delete(key);
    seenInitialScan = true;
    jobs = new Map([...next].sort(([a, x], [b, y]) =>
      (Date.parse(y.meta.started_at) || 0) - (Date.parse(x.meta.started_at) || 0) || a.localeCompare(b)));
    publish();
    for (const event of transitions) events.emit("transition", event);
  }

  // Serialize targeted updates with full scans so stale reads cannot undo a transition.
  let pending = Promise.resolve();
  function enqueue(force, id) {
    const result = pending.then(() => scan(force, id));
    pending = result.catch(() => {});
    return result;
  }

  function getResumeChain(id) {
    const ancestors = [], children = [], seen = new Set([id]);
    let parent = jobs.get(jobs.get(id)?.meta.parent_job_id);
    while (parent && !seen.has(parent.meta.job_id)) {
      ancestors.unshift(parent);
      seen.add(parent.meta.job_id);
      parent = jobs.get(parent.meta.parent_job_id);
    }
    const queue = [id];
    for (const key of queue) {
      for (const [childId, job] of jobs) {
        if (job.meta.parent_job_id !== key || seen.has(childId)) continue;
        seen.add(childId);
        children.push(job);
        queue.push(childId);
      }
    }
    return { ancestors, children };
  }

  publish();
  const index = () => threads ||= indexThreads(jobs);
  return {
    getThreads: () => [...index().byKey.values()],
    getThreadByJobId: id => index().byJob.get(id),
    getThreadByKey: key => index().byKey.get(key),
    refresh: (force = false) => enqueue(force), refreshJob: id => enqueue(true, id),
    getAllJobs: () => [...jobs.values()], getScopedJobs: () => scoped, getVisibleJobs: () => visible,
    getJob: id => jobs.get(id), getCounts: () => counts, getDiagnostics: () => diagnostics,
    getStatusFilter: () => filter, getResumeChain, getJobsDir,
    setStatusFilter(value) {
      if (!["all", "running", "attention", "failed", "completed"].includes(value)) throw new Error("Invalid status filter");
      filter = value;
      publish();
    },
    markCancelling(id) { cancelling.add(id); publish(); },
    clearCancelling(id) { cancelling.delete(id); publish(); },
    isCancelling: id => cancelling.has(id),
    markFailuresSeen() { for (const j of scoped) unseen.delete(j.meta.job_id); publish(); },
    getUnseenFailedCount: () => scoped.filter(j => unseen.has(j.meta.job_id)).length,
    onDidChange: subscribe("change"), onJobTransition: subscribe("transition"),
    dispose() { disposed = true; events.removeAllListeners(); },
  };
}

module.exports = { createJobStore, resolveJobsDir, normalizedPath, isCurrentWorkspace, computeIdleSeconds,
  deriveDisplayState, STATUS_META, hierarchyFields, modColorIndex };
