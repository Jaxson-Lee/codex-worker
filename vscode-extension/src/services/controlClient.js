"use strict";

const fs = require("node:fs/promises");
const { existsSync } = require("node:fs");
const { execFile } = require("node:child_process");
const { setTimeout: delay } = require("node:timers/promises");
const os = require("node:os");
const path = require("node:path");
const { normalizedPath, resolveJobsDir } = require("../data/jobStore");

function createControlClient({ vscode = require("vscode"), store, extensionPath = path.resolve(__dirname, "../.."),
  jobsDir = store?.getJobsDir, timeoutMs = 5000, execute = execFile } = {}) {
  const config = () => vscode.workspace.getConfiguration("codexWorker");
  const root = () => resolveJobsDir(typeof jobsDir === "function" ? jobsDir() : jobsDir || config().get("jobsDir"));
  const { window, commands } = vscode;
  let disposed = false;

  function resolveWorkerCtlPath(base = extensionPath) {
    const local = path.resolve(base, "../server/worker-ctl.mjs");
    return existsSync(local) ? local : path.join(os.homedir(), ".gemini/config/plugins/codex-worker/server/worker-ctl.mjs");
  }

  async function verify(job) {
    const dir = path.resolve(job.dir);
    if (normalizedPath(path.dirname(dir)) !== normalizedPath(root()) ||
        !(await fs.lstat(dir)).isDirectory()) throw new Error("Invalid job directory");
    const current = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8"));
    if (!current.job_id || current.job_id !== job.meta.job_id || current.started_at !== job.meta.started_at)
      throw new Error("Job identity changed");
    return current;
  }

  function invoke(action, job, prompt) {
    const args = [resolveWorkerCtlPath(), action, "--job-id", job.meta.job_id];
    if (action === "resume") args.push("--prompt-stdin");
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
      // The supervisor owns the child process and handles cancellation during recovery too.
      await fs.writeFile(path.join(job.dir, "cancel.requested"), "", { flag: "wx" });
    } catch (err) {
      if (err.code !== "EEXIST") {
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
    const action = await window.showWarningMessage("Cancellation requested; still waiting for worker exit",
      "Recheck", "View Logs");
    if (action === "Recheck") await store.refreshJob(id);
    if (action === "View Logs") await commands.executeCommand("codexWorker.openLogs", job);
    return store.getJob(id)?.meta.status === "cancelled";
  }

  async function clearCompletedJobs(jobs) {
    const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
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

  return { resolveWorkerCtlPath, resumeJob, retryJob, cancelJob, clearCompletedJobs,
    dispose() { disposed = true; } };
}

module.exports = { createControlClient };
