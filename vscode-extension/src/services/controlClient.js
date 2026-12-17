"use strict";

const fs = require("node:fs/promises");
const { existsSync, realpathSync, statSync } = require("node:fs");
const { execFile } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { randomUUID } = require("node:crypto");
const { normalizedPath, resolveJobsDir } = require("../data/jobStore");

const validId = id => typeof id === "string" && /^[\w-][\w.-]*$/.test(id);

async function writeStop(dir, ctl) {
  const file = path.join(dir, "cancel.json");
  const data = { actor: "user", reason: "user_stop", requested_at: new Date().toISOString() };
  const protocol = path.join(path.dirname(ctl), "control-protocol.mjs");
  if (existsSync(protocol)) {
    const { writeJsonAtomic } = await import(pathToFileURL(protocol).href);
    return writeJsonAtomic(file, data);
  }
  // Standalone extension or older installation without the server helper.
  const tmp = path.join(dir, ".cancel.json." + process.pid + "." + randomUUID() + ".tmp");
  try {
    await fs.writeFile(tmp, JSON.stringify(data), { flag: "wx" });
    for (let attempt = 0; ; attempt++) {
      try { return await fs.rename(tmp, file); }
      catch (err) {
        if (attempt >= 4 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
        await delay(10 * 2 ** attempt);
      }
    }
  } finally { await fs.rm(tmp, { force: true }); }
}

function createControlClient({ vscode = require("vscode"), store, extensionPath = path.resolve(__dirname, "../.."),
  jobsDir = store?.getJobsDir, timeoutMs = 5000, execute = execFile } = {}) {
  const config = () => vscode.workspace.getConfiguration("codexWorker");
  const root = () => resolveJobsDir(typeof jobsDir === "function" ? jobsDir() : jobsDir || config().get("jobsDir"));
  const { window, commands } = vscode;
  let disposed = false;

  function* candidates(base, job) {
    yield config().get("pluginPath");
    yield process.env.CODEX_WORKER_CTL_PATH;
    yield process.env.CODEX_WORKER_PLUGIN_DIR;
    yield path.resolve(base, "../server/worker-ctl.mjs");
    try { yield path.resolve(realpathSync(base), "../server/worker-ctl.mjs"); } catch {}
    yield job?.meta?.plugin_root;
    for (const known of store?.getAllJobs?.() || []) yield known.meta?.plugin_root;
    for (const folder of vscode.workspace.workspaceFolders || []) {
      if (!folder.uri?.fsPath) continue;
      for (const dir of [".agents", ".agent", "_agents", "_agent"])
        yield path.join(folder.uri.fsPath, dir, "plugins/codex-worker");
    }
    for (const dir of [".gemini/config", ".gemini/antigravity", ".gemini/antigravity-cli", ".antigravity"])
      yield path.join(os.homedir(), dir, "plugins/codex-worker");
    if (process.env.XDG_CONFIG_HOME)
      for (const dir of ["gemini", "antigravity"])
        yield path.join(process.env.XDG_CONFIG_HOME, dir, "plugins/codex-worker");
  }

  function resolveWorkerCtlPath(base = extensionPath, job) {
    const seen = new Set();
    for (const hint of candidates(base, job)) {
      if (typeof hint !== "string" || !hint.trim()) continue;
      const dir = path.resolve(hint.trim().replace(/^~(?=[\\/]|$)/, () => os.homedir()));
      const file = path.basename(dir) === "worker-ctl.mjs" ? dir : path.join(dir, "server/worker-ctl.mjs");
      if (seen.has(file)) continue;
      seen.add(file);
      try { if (statSync(file).isFile()) return file; } catch {}
    }
    return null;
  }

  function requireWorkerCtlPath(job) {
    const file = resolveWorkerCtlPath(extensionPath, job);
    if (file) return file;
    const message = "Cannot find worker-ctl.mjs. Set codexWorker.pluginPath to the plugin directory.";
    const option = "Configure Plugin Path";
    Promise.resolve(window.showErrorMessage?.(message, option)).then(choice => {
      if (choice === option) return commands.executeCommand("workbench.action.openSettings", "codexWorker.pluginPath");
    });
    throw Object.assign(new Error(message), { code: "NO_WORKER_CTL" });
  }

  async function verify(job) {
    const dir = path.resolve(job.dir);
    if (!validId(job.meta.job_id) || path.basename(dir) !== job.meta.job_id ||
        normalizedPath(path.dirname(dir)) !== normalizedPath(root()) ||
        !(await fs.lstat(dir)).isDirectory()) throw new Error("Invalid job directory");
    const current = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8"));
    if (!current.job_id || current.job_id !== job.meta.job_id || current.started_at !== job.meta.started_at)
      throw new Error("Job identity changed");
    return current;
  }

  function invoke(action, job, prompt, itemId, fields) {
    const args = [requireWorkerCtlPath(job), action, "--job-id", job.meta.job_id];
    if (["resume", "steer", "queue"].includes(action)) {
      if (typeof prompt !== "string" || !prompt.trim()) throw new Error("Missing prompt");
      args.push("--prompt-stdin");
    }
    for (const [key, value] of Object.entries(fields || {}))
      args.push("--" + key.replace("_", "-") + "=" + value);
    if (action === "queue-remove") args.push("--item-id", itemId);
    else args.push("--actor", "user");
    if (action === "cancel") args.push("--reason", "user_stop");
    args.push("--jobs-dir", root());
    return new Promise((resolve, reject) => {
      const child = execute("node", args, { windowsHide: true }, (err, stdout) => {
        try {
          if (err && !stdout) throw err;
          const result = JSON.parse(stdout);
          if (!result.ok || err) throw new Error(result.error || err?.message || "Worker command failed");
          resolve(result);
        } catch (error) { reject(error); }
      });
      child.stdin.on("error", reject);
      child.stdin.end(prompt);
    });
  }

  async function classifyJob(job, { task_name, wave, mod, label }) {
    await verify(job);
    const fields = Object.fromEntries(Object.entries({ task_name, wave, mod, label })
      .filter(([, value]) => typeof value === "string"));
    try {
      return await invoke("classify", job, undefined, undefined, fields);
    } catch (err) {
      if (!["NO_WORKER_CTL", "ENOENT"].includes(err.code) &&
          !/unknown (option|command|action)|unsupported (action|command|classify)|cannot find module .*worker-ctl\.mjs/i.test(err.message)) throw err;
      const jobs = store.getThreadByJobId(job.meta.job_id)?.jobs || [job];
      const base = await fs.realpath(root());
      async function checked(member) {
        const file = path.join(member.dir, "meta.json");
        if (!(await fs.lstat(file)).isFile() ||
            normalizedPath(await fs.realpath(file)) !== normalizedPath(path.join(base, member.meta.job_id, "meta.json")))
          throw new Error("Invalid job metadata path");
        return verify(member);
      }
      for (const member of jobs) await checked(member);
      for (const member of jobs) {
        const meta = await checked(member);
        for (const [key, value] of Object.entries(fields)) {
          if (value) meta[key] = value;
          else delete meta[key];
        }
        meta.hierarchy_source = "explicit";
        const tmp = path.join(member.dir, ".meta." + randomUUID() + ".tmp");
        try {
          await fs.writeFile(tmp, JSON.stringify(meta, null, 2) + "\n", { flag: "wx", mode: 0o600 });
          await fs.rename(tmp, path.join(member.dir, "meta.json"));
        } finally { await fs.rm(tmp, { force: true }); }
      }
      return { ok: true };
    } finally { await store.refresh(true); }
  }

  async function intervene(action, job, prompt, itemId) {
    if (disposed || job.meta.status !== "running") throw new Error("Job is not running");
    if (action === "queue-remove" && !validId(itemId)) throw new Error("Invalid queue item id");
    // The CLI handles a natural completion racing with steer/queue.
    await verify(job);
    return invoke(action, job, prompt, itemId);
  }

  async function resumeJob(job, prompt) {
    if (job.meta.status === "running" || !job.meta.session_id) throw new Error("Job cannot be resumed");
    const current = await verify(job);
    if (current.status === "running" || !current.session_id) throw new Error("Job cannot be resumed");
    return invoke("resume", job, prompt);
  }

  async function retryJob(job) {
    await verify(job);
    if (!(await fs.stat(path.join(job.dir, "prompt.txt")).catch(() => null))?.isFile())
      throw new Error("Missing prompt.txt");
    return invoke("retry", job);
  }

  async function cancelJob(job, { confirm = config().get("confirmCancellation", true) } = {}) {
    const { job_id: id, pid, supervisor_pid } = job.meta;
    if (confirm && await window.showWarningMessage("Cancel " + (job.meta.label || id) + "?",
      { modal: true }, "Cancel Job") !== "Cancel Job") return false;
    const current = await verify(job);
    if (disposed || current.status !== "running" || current.pid !== pid ||
        current.supervisor_pid !== supervisor_pid) return false;
    store.markCancelling(id);
    try {
      await invoke("cancel", job);
    } catch (error) {
      if (error.code === "NO_WORKER_CTL") {
        store.clearCancelling(id);
        throw error;
      }
      try {
        const latest = await verify(job);
        if (disposed || latest.status !== "running" || latest.pid !== pid || latest.supervisor_pid !== supervisor_pid) {
          store.clearCancelling(id);
          return latest.status === "cancelled";
        }
        await writeStop(job.dir, requireWorkerCtlPath(job));
      } catch (err) {
        store.clearCancelling(id);
        throw err;
      }
    }
    const deadline = Date.now() + timeoutMs;
    while (!disposed) {
      await store.refreshJob(id);
      const latest = store.getJob(id)?.meta;
      if (!latest || latest.started_at !== current.started_at) return false;
      if (latest.status !== "running") return latest.status === "cancelled";
      if (Date.now() >= deadline) break;
      await delay(200);
    }
    if (disposed) return false;
    // A v1.5 supervisor only observes the legacy marker.
    if (!current.root_job_id && !current.actor && (await verify(job)).status === "running")
      await fs.writeFile(path.join(job.dir, "cancel.requested"), "", { flag: "a" });
    const action = await window.showWarningMessage("Cancellation requested; still waiting for worker exit",
      "Recheck", "View Logs");
    if (action === "Recheck") await store.refreshJob(id);
    if (action === "View Logs") await commands.executeCommand("codexWorker.openLogs", job);
    return store.getJob(id)?.meta.status === "cancelled";
  }

  const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);

  function live(pid) {
    if (!Number.isSafeInteger(Number(pid)) || Number(pid) <= 0) return false;
    try { process.kill(Number(pid), 0); return true; }
    catch (err) { return err.code !== "ESRCH"; }
  }

  async function finished(jobs) {
    if (!jobs.length || jobs.some(j => !terminal.has(j.meta.status))) return false;
    for (const job of jobs) {
      const m = await verify(job);
      if (!terminal.has(m.status) || live(m.pid) || m.queued_count > 0) return false;
      try {
        const queue = JSON.parse(await fs.readFile(path.join(job.dir, "queue.json"), "utf8"));
        const items = Array.isArray(queue) ? queue : queue?.items;
        if (!Array.isArray(items) || items.length) return false;
      } catch (err) {
        if (err.code !== "ENOENT") return false;
      }
    }
    return true;
  }

  async function pruneTargets(threads, keep) {
    const groups = new Map();
    for (const thread of threads) {
      const { jobs } = thread;
      if (!await finished(jobs)) continue;
      const rootMeta = (thread.rootJob || jobs[0]).meta;
      const workspace = normalizedPath(rootMeta.original_cwd || rootMeta.cwd);
      const created = Math.min(...jobs.map(j => Date.parse(j.meta.started_at)));
      if (!workspace || !Number.isFinite(created)) continue;
      if (!groups.has(workspace)) groups.set(workspace, []);
      const id = thread.rootJobId || rootMeta.job_id;
      const key = JSON.stringify([workspace, id, jobs.map(j => [j.meta.job_id, j.meta.started_at])]);
      groups.get(workspace).push({ jobs, created, id, key });
    }
    return [...groups.values()].flatMap(group => group.sort((a, b) =>
      b.created - a.created || b.id.localeCompare(a.id)).slice(keep));
  }

  async function pruneOldJobs(threads, keepPerWorkspace = 20) {
    const keep = Number.isFinite(keepPerWorkspace) ? Math.max(1, Math.min(500, Math.floor(keepPerWorkspace))) : 20;
    const base = root();
    const targets = await pruneTargets(threads, keep);
    if (!targets.length) {
      await window.showInformationMessage?.("No finished threads exceed the per-workspace limit.");
      return 0;
    }
    const realBase = await fs.realpath(base);
    const folders = targets.reduce((sum, target) => sum + target.jobs.length, 0);
    const message = "Delete " + targets.length + " finished threads (" + folders +
      " job folders) beyond the newest " + keep + " per workspace?";
    if (await window.showWarningMessage(message, { modal: true }, "Delete") !== "Delete") return 0;
    const confirmed = new Set(targets.map(target => target.key));
    let removed = 0;
    try {
      // A resume or queue update may have arrived while the dialog was open.
      await store.refresh(true);
      const current = await pruneTargets(store.getThreads?.() ?? threads, keep);
      for (const { jobs, key } of current) {
        if (!confirmed.has(key) || !await finished(jobs) || disposed || root() !== base) continue;
        if (await fs.realpath(base) !== realBase) throw new Error("Jobs directory changed");
        for (const job of jobs) {
          await fs.rm(path.join(base, job.meta.job_id), { recursive: true, force: true });
          removed++;
        }
      }
    } finally { await store.refresh(true); }
    return removed;
  }

  async function clearCompletedJobs(jobs) {
    const targets = jobs.filter(j => terminal.has(j.meta.status));
    if (!targets.length || await window.showWarningMessage("Delete " + targets.length + " finished job directories?",
      { modal: true }, "Delete") !== "Delete") return 0;
    let removed = 0;
    try {
      for (const job of targets) {
        if (!disposed && terminal.has((await verify(job)).status)) {
          await fs.rm(path.resolve(job.dir), { recursive: true });
          removed++;
        }
      }
    } finally { await store.refresh(true); }
    return removed;
  }

  return { resolveWorkerCtlPath, requireWorkerCtlPath, classifyJob, resumeJob, retryJob, cancelJob, clearCompletedJobs, pruneOldJobs,
    steerJob: (job, prompt) => intervene("steer", job, prompt),
    queueJob: (job, prompt) => intervene("queue", job, prompt),
    removeQueuedJob: (job, itemId) => intervene("queue-remove", job, undefined, itemId),
    dispose() { disposed = true; } };
}

module.exports = { createControlClient };
