"use strict";

function createStatusBarController({ vscode = require("vscode"), store }) {
  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  item.command = "codexWorker.reveal";
  function refresh() {
    const { running, failed, interrupted, completed, stalled, recovering } = store.getCounts();
    const background = store.getUnseenFailedCount() ? "errorBackground" :
      stalled || recovering ? "warningBackground" : null;
    item.backgroundColor = background ? new vscode.ThemeColor("statusBarItem." + background) : undefined;
    const icon = running ? "sync~spin" : failed ? "error" : interrupted ? "warning" : completed ? "check" : "terminal";
    const parts = [running && String(running), failed && failed + " failed", interrupted && interrupted + " interrupted"];
    if (!running && !failed && !interrupted && completed) parts.push(completed + " done");
    item.text = ("$(" + icon + ") Codex " + parts.filter(Boolean).join(" · ")).trim();
    item.tooltip = store.getScopedJobs().filter(j => j.meta.status === "running").map(({ meta }) =>
      [meta.label || meta.job_id, meta.workspace_name, meta.health, meta.current_activity].filter(Boolean).join(" · ")
    ).join("\n") || "Click to open Codex Workers";
    item.show();
  }
  const subscription = store.onDidChange(refresh);
  refresh();
  return { item, refresh, dispose() { subscription.dispose(); item.dispose(); } };
}

module.exports = { createStatusBarController };
