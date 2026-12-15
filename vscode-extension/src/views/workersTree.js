"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { deriveDisplayState, STATUS_META, normalizedPath, isCurrentWorkspace } = require("../data/jobStore");
const { readTimelineIncremental, formatTimelineLine } = require("../data/timelineReader");

const EVENT_ICONS = {
  CMD_START: "terminal", CMD_DONE: "check", FILE: "diff-modified", THINK: "lightbulb",
  PLAN: "tasklist", SEARCH: "search", NET_RETRY: "sync", NET_FALLBACK: "sync",
  AUTO_RECOVER: "sync", STALL: "warning", WARN: "warning", ERROR: "error", MESSAGE: "comment",
};

function duration(m) {
  const end = m.finished_at ? Date.parse(m.finished_at) : Date.now();
  const seconds = Math.max(0, Math.floor((end - Date.parse(m.started_at)) / 1000)) || 0;
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
}

function tokens(m) {
  return m.usage ? `${m.usage.input_tokens || 0} in / ${m.usage.output_tokens || 0} out` : "";
}


const workspaceName = m => m.workspace_name || path.basename(m.original_cwd || m.cwd || "") || m.cwd || "Unknown";
const started = job => Date.parse(job.meta.started_at) || 0;
const active = job => job.meta.status === "running";

function counts(jobs) {
  const running = jobs.filter(active).length;
  const done = jobs.filter(j => j.meta.status === "completed").length;
  const summary = [`${running} running`, `${done} done`];
  for (const state of ["failed", "cancelled", "interrupted"]) {
    const n = jobs.filter(j => j.meta.status === state).length;
    if (n) summary.push(`${n} ${state}`);
  }
  return { running, done, summary: summary.join(" · ") };
}

function groups(jobs, keyOf) {
  const byKey = new Map();
  for (const job of jobs) {
    const key = keyOf(job.meta);
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(job);
  }
  return Array.from(byKey, ([key, members]) => ({
    key, members, ...counts(members),
    newest: Math.max(...members.map(started)),
  }));
}

function groupOrder(a, b) {
  return Number(!!b.running) - Number(!!a.running) ||
    Number(!!b.current) - Number(!!a.current) || b.newest - a.newest;
}


const compact = value => String(value || "").replace(/\s+/g, " ").trim();
const quantity = (n, unit) => n + " " + unit + (n === 1 ? "" : "s");
const command = (name, arg) => ({ command: "codexWorker." + name, title: name, arguments: [arg] });

function createWorkersTreeProvider({ vscode = require("vscode"), store, diffService, treeView, config }) {
  const { TreeItem, ThemeIcon, ThemeColor, TreeItemCollapsibleState: State } = vscode;
  const changed = new vscode.EventEmitter();
  const settings = () => config || vscode.workspace.getConfiguration("codexWorker");
  const isCurrent = cwd => isCurrentWorkspace(cwd, vscode.workspace.workspaceFolders || []);

  function groupItem(type, id, label, expanded, icon, color) {
    const state = vscode.TreeItemCollapsibleState;
    const item = new TreeItem(label, expanded ? state.Expanded : state.Collapsed);
    item.id = JSON.stringify([type, ...id]);
    item.contextValue = type;
    item.iconPath = new ThemeIcon(icon, color ? new ThemeColor(color) : undefined);
    return item;
  }

  function sessions(cwd, jobs) {
    const list = groups(jobs, m => m.coordinator_id || "legacy");
    const newestTime = Math.max(...list.map(g => g.newest));
    return list.sort(groupOrder).map(({ key, members, running, newest, summary }) => {
      const name = members.slice().sort((a, b) => started(b) - started(a))
        .find(j => j.meta.coordinator_name?.trim())?.meta.coordinator_name.trim();
      const item = groupItem("codexSession", [cwd, key],
        name || (key === "legacy" ? "Earlier Jobs (Unlabeled)" : "Session " + key.slice(0, 16)),
        running || newest === newestTime, "comment-discussion", running && "charts.blue");
      const times = members.map(j => Date.parse(j.meta.coordinator_started_at)).filter(Number.isFinite);
      const start = Math.min(...(times.length ? times : members.map(started)));
      item.description = [name && key !== "legacy" && key.slice(0, 8),
        new Date(start).toTimeString().slice(0, 5), summary].filter(Boolean).join(" · ");
      item.tooltip = [name, key !== "legacy" && key, summary].filter(Boolean).join("\n");
      item.children = members.map(job => jobItem(job));
      return item;
    });
  }

  function workspaces(jobs) {
    const list = groups(jobs, m => normalizedPath(m.original_cwd || m.cwd));
    for (const group of list) group.current = isCurrent(group.key);
    return list.sort(groupOrder).map(({ key, members, running, current, summary }) => {
      const m = members[0].meta;
      const item = groupItem("codexWorkspace", [key], (current ? "★ " : "") + workspaceName(m),
        current || running || list.length === 1, running || current ? "folder-active" : "folder",
        running ? "charts.blue" : current ? "charts.green" : undefined);
      item.description = (current ? "current · " : "") + summary;
      item.tooltip = (m.cwd || "Unknown") + "\n" + summary;
      item.children = sessions(key, members);
      return item;
    });
  }


  function jobItem(job) {
    const m = job.meta;
    const display = deriveDisplayState(m, store.isCancelling(m.job_id));
    const item = new TreeItem(compact(m.label || m.job_id), State.Collapsed);
    Object.assign(item, job, { job, id: job.dir });
    item.iconPath = new ThemeIcon(display.icon, new ThemeColor(display.color));
    item.accessibilityInformation = { label: item.label + ", " + display.label };
    const kind = active(job) ? "Running" : m.status === "failed" ? "Failed" : "Done";
    item.contextValue = "codexJob" + kind + (m.session_id ? "Resumable" : "") +
      (job.hasResult ? "Result" : "") + (job.hasStderr ? "Stderr" : "");
    item.command = command("openDetails", job);
    const activity = display.state === "running" ? compact(m.current_activity).slice(0, 65) : "";
    item.description = duration(m) + " · " + (activity || display.label);
    const tooltip = new vscode.MarkdownString();
    for (const [key, value] of [
      ["Status", display.label], ["Health", m.health], ["Transport", m.transport?.mode],
      ["Goal", m.prompt_preview], ["Current Activity", m.current_activity],
      ["Stats", [quantity(m.stats?.commands || 0, "command"),
        quantity(m.changes_count ?? m.files_touched?.length ?? m.stats?.file_changes ?? 0, "file"),
        quantity(m.stats?.turns || 0, "turn")].join(" · ")],
      ["Recovery", m.recovery?.attempts && quantity(m.recovery.attempts, "attempt")],
      ["Workspace", workspaceName(m)], ["Main Session", m.coordinator_name || m.coordinator_id || "Earlier (unlabeled)"],
      ["Error", m.error],
    ]) {
      if (!value) continue;
      tooltip.appendMarkdown("**" + key + "**  \n");
      tooltip.appendText(String(value));
      tooltip.appendMarkdown("\n\n");
    }
    item.tooltip = tooltip;
    return item;
  }

  function row(label, value, icon) {
    const item = new TreeItem(compact(label));
    if (value != null) item.description = compact(value);
    if (icon) item.iconPath = new ThemeIcon(icon);
    return item;
  }

  async function sections(job) {
    const m = job.meta, recent = [];
    const [, changes] = await Promise.all([
      readTimelineIncremental(job.dir, null, e => recent.push(e)),
      diffService ? diffService.getJobChanges(job) : {
        attribution: m.change_attribution || "git",
        files: (m.files_touched || []).map(name => ({ path: name, action: "modified" })),
      },
    ]);
    const plan = m.plan_progress || recent.findLast(e => e.kind === "PLAN")?.summary;
    const overview = [
      ["Activity", m.current_activity || m.status], ["Health / Transport", [m.health, m.transport?.mode].filter(Boolean).join(" · ") || "—"],
      ["Plan", typeof plan === "object" ? plan.completed + "/" + plan.total : plan],
      ["Model / Sandbox", [m.model, m.sandbox].filter(Boolean).join(" · ") || "—"],
      ["Tokens", tokens(m) || "—"], ["Workspace", m.original_cwd || m.cwd], ["Codex Session", m.session_id],
    ].filter(([, value]) => value).map(([key, value]) => row(key, value));
    const { children } = store.getResumeChain(m.job_id);
    const link = (label, id) => {
      const related = store.getJob(id);
      const item = row(label, related?.meta.label || id, "link");
      if (related) item.command = command("openDetails", related);
      overview.push(item);
    };
    if (m.parent_job_id) link("Resumed from", m.parent_job_id);
    for (const child of children) if (child.meta.parent_job_id === m.job_id) link("Continued in", child.meta.job_id);

    const activity = recent.slice(-8).map(e => {
      const failed = e.kind === "CMD_DONE" && (e.data?.exit_code > 0 || e.data?.success === false ||
        /failed|exit[ =:]+[1-9]/i.test(e.summary));
      const icon = failed ? "error" : e.kind.startsWith("MCP_") ? "tools" : EVENT_ICONS[e.kind] || "history";
      const item = row(formatTimelineLine(e), null, icon);
      item.command = command("openDetails", job, "activity");
      return item;
    });
    const files = changes.files.map(file => {
      const cwd = m.effective_cwd || m.cwd || job.dir;
      const full = path.resolve(cwd, file.path);
      const rel = path.relative(cwd, full);
      const item = row(rel.startsWith("..") || path.isAbsolute(rel) ? file.path : rel, file.action, "file");
      item.contextValue = "codexFile";
      item.resourceUri = vscode.Uri.file(full);
      item.job = job;
      item.filePath = file.path;
      item.command = command("openFile", item.resourceUri);
      return item;
    });
    const diagnostics = [];
    if (m.error) diagnostics.push(row(m.error, null, "error"));
    for (const warning of m.warnings || []) diagnostics.push(row(warning, null, "warning"));
    for (const entry of m.recovery?.history || [])
      diagnostics.push(row("Recovery", entry.reason || entry.summary || entry.ts || entry, "sync"));
    if (m.recovery?.attempts && !m.recovery.history?.length)
      diagnostics.push(row("Recovery", m.recovery.last_reason || m.recovery.attempts, "sync"));
    const stderr = await fs.stat(path.join(job.dir, "stderr.log")).catch(() => null);
    function log(name) {
      const item = row(name, null, "output");
      item.command = command("openFile", vscode.Uri.file(path.join(job.dir, name)));
      diagnostics.push(item);
    }
    if (stderr?.size || m.stats?.stderr_lines) log("stderr.log");
    if (diagnostics.length) log("events.jsonl");

    return [["Overview", overview, "info"], ["Activity", activity, "history"],
      ["Changes", files, "diff"], ["Diagnostics", diagnostics, "warning"]]
      .filter(([name, rows]) => name !== "Diagnostics" || rows.length)
      .map(([name, rows, icon]) => {
        const label = name === "Overview" ? name : name + " (" + rows.length + ")";
        const item = groupItem("codexSection", [job.dir, name], label, false, icon);
        item.children = rows;
        if (name === "Changes") item.description = changes.attribution;
        return item;
      });
  }

  function refresh() {
    if (treeView) {
      const { running, completed } = store.getCounts();
      const filter = store.getStatusFilter();
      treeView.badge = running ? { value: running, tooltip: running + " running" } : undefined;
      treeView.description = [running + " running · " + completed + " done",
        settings().get("onlyCurrentWorkspace") && "Current WS", settings().get("groupBy") === "flat" && "Flat",
        filter !== "all" && "Filter " + filter].filter(Boolean).join(" · ");
    }
    changed.fire(undefined);
  }
  const subscription = store.onDidChange(refresh);
  refresh();
  return {
    onDidChangeTreeData: changed.event, getTreeItem: item => item, refresh,
    setTreeView(view) { treeView = view; refresh(); },
    getChildren(item) {
      if (item) return item.children || (item.meta ? sections(store.getJob(item.meta.job_id) || item) : []);
      const jobs = store.getVisibleJobs();
      return settings().get("groupBy") === "flat" ? jobs.map(jobItem) : workspaces(jobs);
    },
    dispose() { subscription.dispose(); changed.dispose(); },
  };
}

module.exports = { createWorkersTreeProvider, STATUS_META, EVENT_ICONS, deriveDisplayState };
