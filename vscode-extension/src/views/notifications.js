"use strict";

const path = require("node:path");

function duration(m) {
  const end = m.finished_at ? Date.parse(m.finished_at) : Date.now();
  const seconds = Math.max(0, Math.floor((end - Date.parse(m.started_at)) / 1000)) || 0;
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
}


function createNotificationService({ vscode = require("vscode"), store, config, debounceMs = 400 }) {
  const { window, commands } = vscode;
  const batch = new Map();
  let timer, disposed = false;
  const get = (key, fallback) => (config || vscode.workspace.getConfiguration("codexWorker")).get(key, fallback);

  function eligible(job) {
    const mode = get("notificationMode", "all");
    if (!get("notifyOnComplete", true) || mode === "off") return false;
    if (job.meta.status !== "failed" && (job.meta.status !== "completed" || mode === "failures")) return false;
    return get("notificationScope", "visible") === "all" ||
      store.getScopedJobs().some(j => j.meta.job_id === job.meta.job_id);
  }

  async function flush() {
    clearTimeout(timer);
    const jobs = [...batch.values()].filter(eligible);
    batch.clear();
    if (!jobs.length || disposed) return;
    const failures = jobs.filter(j => j.meta.status === "failed");
    const job = failures[0] || jobs[0], m = job.meta;
    const workspace = m.workspace_name || path.basename(m.original_cwd || m.cwd || "") || "Unknown";
    const count = m.changes_count ?? m.files_touched?.length ?? 0;
    const details = [m.label || m.job_id, workspace, duration(m), count + (count === 1 ? " file" : " files"),
      failures.length && String(m.error || "Failed").replace(/\s+/g, " ").slice(0, 150)].filter(Boolean).join(" · ");
    const multiple = jobs.length > 1;
    const message = multiple ? `Codex Workers: ${jobs.length - failures.length} completed · ${failures.length} failed` :
      "Codex Worker " + m.status + ": " + details;
    const actions = multiple ? ["Open Details"] : failures.length ?
      ["Open Details", "View Logs", ...(job.hasStderr ? ["View stderr"] : [])] : ["Open Details", "Open Result"];
    const choice = await (failures.length ? window.showErrorMessage(message, ...actions) :
      window.showInformationMessage(message, ...actions));
    if (!choice || disposed) return;
    if (multiple) return commands.executeCommand("codexWorker.reveal");
    if (choice === "View stderr") return commands.executeCommand("vscode.open", vscode.Uri.file(path.join(job.dir, "stderr.log")));
    const action = { "Open Details": "openDetails", "Open Result": "openResult", "View Logs": "openLogs" }[choice];
    if (action) await commands.executeCommand("codexWorker." + action, job);
  }

  const subscription = store.onJobTransition(({ job }) => {
    if (!eligible(job)) return;
    batch.set(job.meta.job_id, job);
    clearTimeout(timer);
    timer = setTimeout(() => flush().catch(console.error), debounceMs);
  });
  return { flush, dispose() { disposed = true; clearTimeout(timer); batch.clear(); subscription.dispose(); } };
}

module.exports = { createNotificationService };
