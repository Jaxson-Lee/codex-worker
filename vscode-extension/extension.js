"use strict";

const vscode = require("vscode");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { window, workspace, commands, TreeItem, ThemeIcon, ThemeColor, Uri } = vscode;
const icons = {
  running: ["▶ [RUN]", "sync~spin", "charts.blue"],
  completed: ["✓", "pass-filled", "testing.iconPassed"],
  failed: ["✗ [FAIL]", "error", "testing.iconFailed"],
  cancelled: ["⊘ [STOP]", "circle-slash", "charts.yellow"],
  interrupted: ["⚠ [INT]", "warning", "charts.orange"],
};
const config = () => workspace.getConfiguration("codexWorker");
function jobsDir() {
  const dir = config().get("jobsDir") || process.env.CODEX_WORKER_JOBS_DIR ||
    path.join(os.homedir(), ".gemini", "codex-worker-jobs");
  return path.resolve(dir.replace(/^~(?=[\\/]|$)/, () => os.homedir()));
}

async function readMeta(dir) {
  try {
    const m = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8"));
    if (m?.job_id && m.status) return m;
  } catch {} // Retry missing or incomplete metadata on the next poll.
}

function duration(m) {
  const end = m.finished_at ? Date.parse(m.finished_at) : Date.now();
  const seconds = Math.max(0, Math.floor((end - Date.parse(m.started_at)) / 1000)) || 0;
  return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s";
}

function tokens(m) {
  return m.usage ? `${m.usage.input_tokens || 0} in / ${m.usage.output_tokens || 0} out` : "";
}

function normalized(cwd) {
  if (!cwd) return "";
  const full = path.resolve(cwd);
  return process.platform === "win32" ? full.toLowerCase() : full;
}

function isCurrent(cwd) {
  return !!cwd && !!workspace.workspaceFolders?.some(({ uri }) => {
    const rel = path.relative(normalized(uri.fsPath), normalized(cwd));
    return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
  });
}

const workspaceName = m => m.workspace_name || path.basename(m.cwd || "") || m.cwd || "Unknown";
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
  const list = groups(jobs, m => normalized(m.cwd));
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

function compactLabel(value) {
  const chars = Array.from(value.replace(/\s+/g, " "));
  return chars.length > 24 ? chars.slice(0, 23).join("") + "…" : chars.join("");
}

function jobItem({ dir, meta: m }, flat = false) {
  const [prefix, icon, color] = icons[m.status] || ["?", "question"];
  const item = new TreeItem(prefix + " " + (m.label || m.job_id), vscode.TreeItemCollapsibleState.Collapsed);
  item.id = dir;
  item.dir = dir;
  item.meta = m;
  item.contextValue = m.status === "running" ? "codexJobRunning" : "codexJob";
  item.iconPath = new ThemeIcon(icon, color ? new ThemeColor(color) : undefined);
  const session = m.coordinator_name?.trim() || m.coordinator_id?.slice(0, 8) || "earlier";
  const origin = flat && `[${compactLabel(workspaceName(m))} · ${compactLabel(session)}]`;
  item.description = [origin, duration(m), (m.current_activity || m.status).slice(0, 65), tokens(m)]
    .filter(Boolean).join(" · ");
  const tooltip = new vscode.MarkdownString();
  for (const key of ["status", "job_id", "coordinator_id", "coordinator_name", "session_id", "cwd", "sandbox", "prompt_preview",
    "current_activity", "stats", "usage", "error", "warnings"]) {
    const value = m[key];
    if (value == null || (Array.isArray(value) && !value.length)) continue;
    tooltip.appendMarkdown(`**${key}**  \n`);
    tooltip.appendText(typeof value === "string" ? value : JSON.stringify(value));
    tooltip.appendMarkdown("\n\n");
  }
  item.tooltip = tooltip;
  return item;
}

function format(entry) {
  return `#${entry.seq} [${String(entry.ts).slice(11, 19)}] ${entry.kind}: ${entry.summary}`;
}

// Advance only through complete lines, including when a UTF-8 character spans two reads.
async function readTimeline(dir, offset, consume) {
  let file;
  try {
    file = await fs.open(path.join(dir, "timeline.jsonl"), "r");
    const { size } = await file.stat();
    let position = offset == null ? Math.max(0, size - 65536) : offset > size ? 0 : offset;
    let pending = Buffer.alloc(0);
    while (position < size) {
      const chunk = Buffer.alloc(Math.min(65536, size - position));
      const { bytesRead } = await file.read(chunk, 0, chunk.length, position);
      if (!bytesRead) break;
      position += bytesRead;
      const data = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let start = 0;
      for (let end; (end = data.indexOf(10, start)) >= 0; start = end + 1) {
        let entry;
        try { entry = JSON.parse(data.toString("utf8", start, end)); } catch { continue; }
        if (entry?.kind) consume(entry);
      }
      pending = data.subarray(start);
    }
    return position - pending.length;
  } catch {
    return offset;
  } finally {
    await file?.close().catch(() => {});
  }
}

async function children(job) {
  const m = job.meta;
  const items = [];
  for (const [name, value] of [
    ["Workspace", m.cwd || "Unknown"],
    ["Main Session", m.coordinator_name ? `${m.coordinator_name} (${m.coordinator_id})` :
      (m.coordinator_id || "Earlier (unlabeled)")],
    ["Status", m.status], ["Activity", m.current_activity || "—"],
    ["Codex Session", m.session_id || "—"], ["Tokens", tokens(m) || "—"],
  ]) {
    if (value) {
      const row = new TreeItem(name);
      row.description = value;
      items.push(row);
    }
  }
  const recent = [];
  await readTimeline(job.dir, null, entry => recent.push(entry));
  for (const entry of recent.slice(-8)) {
    const row = new TreeItem(format(entry));
    row.iconPath = new ThemeIcon("history");
    row.command = { command: "codexWorker.openLogs", title: "View Logs", arguments: [job] };
    items.push(row);
  }
  for (const name of m.files_touched || []) {
    const full = path.resolve(m.cwd || job.dir, name);
    const rel = m.cwd ? path.relative(m.cwd, full) : name;
    const display = rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : name;
    const row = new TreeItem(display);
    row.contextValue = "codexFile";
    row.resourceUri = Uri.file(full);
    row.iconPath = new ThemeIcon("file");
    row.command = { command: "codexWorker.openFile", title: "Open File", arguments: [row.resourceUri] };
    items.push(row);
  }
  return items;
}

let monitor;
async function activate(context) {
  const changed = new vscode.EventEmitter();
  const status = window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  status.command = "codexWorker.reveal";
  const channels = new Map();
  const timers = new Set();
  let jobs = new Map();
  let stopped = false;
  let interval;
  let polling;
  const provider = {
    onDidChangeTreeData: changed.event,
    getTreeItem: item => item,
    getChildren(item) {
      return item ? item.children || children(item) : roots;
    },
  };
  let roots = [];
  const treeView = window.createTreeView("codexWorker.jobsView", {
    treeDataProvider: provider, showCollapseAll: true,
  });

  function render() {
    if (stopped) return;
    const flat = config().get("groupBy") === "flat";
    const current = config().get("onlyCurrentWorkspace", false);
    const visible = [...jobs.values()].filter(j => !current || isCurrent(j.meta.cwd))
      .sort((a, b) => Number(active(b)) - Number(active(a)) || started(b) - started(a));
    const { running, done } = counts(visible);
    const shown = visible.slice(0, Math.max(1, config().get("maxJobs", 30)));
    roots = flat ? shown.map(job => jobItem(job, true)) : workspaces(shown);
    treeView.badge = running ? { value: running, tooltip: `${running} Codex worker(s) running` } : undefined;
    treeView.description = [`${running} running · ${done} done`, current && "Current WS", flat && "Flat"]
      .filter(Boolean).join(" · ");
    status.backgroundColor = running ? new ThemeColor("statusBarItem.warningBackground") : undefined;
    status.text = running ? `$(sync~spin) Codex: ${running} running${done ? ` · ${done} done` : ""}` :
      "$(hubot) Codex: " + (done ? done + " done" : "idle");
    status.tooltip = running ? visible.filter(active).map(({ meta: m }) =>
      `${m.label || m.job_id} [${workspaceName(m)}] · ${m.current_activity || m.status}`
    ).join("\n") : "Click to open Codex Workers";
    status.show();
    changed.fire(undefined);
  }

  async function tail(dir, stream) {
    if (stream.pending) return stream.pending;
    stream.pending = readTimeline(dir, stream.offset, entry => {
      if (stopped) return;
      stream.channel.appendLine(format(entry));
      if (entry.detail) {
        const detail = typeof entry.detail === "string" ? entry.detail : JSON.stringify(entry.detail);
        stream.channel.appendLine("  " + detail.slice(0, 500));
      }
    }).then(offset => { stream.offset = offset; }).finally(() => { stream.pending = null; });
    return stream.pending;
  }

  function openLogs(job) {
    if (!job?.dir) return;
    let stream = channels.get(job.dir);
    if (!stream) {
      const channel = window.createOutputChannel("Codex Worker: " + (job.meta.label || job.meta.job_id));
      stream = { channel, offset: 0 };
      channels.set(job.dir, stream);
    }
    stream.channel.show(true);
    return tail(job.dir, stream);
  }

  async function notify(job) {
    const failed = job.meta.status === "failed";
    const message = `Codex Worker: ${job.label} ${job.meta.status}`;
    const action = await (failed ? window.showErrorMessage : window.showInformationMessage)(
      message, "Open Result", "View Logs");
    if (!stopped && action) {
      await commands.executeCommand(action === "Open Result" ? "codexWorker.openResult" : "codexWorker.openLogs", job);
    }
  }

  async function poll() {
    const root = jobsDir();
    let entries;
    try { entries = await fs.readdir(root, { withFileTypes: true }); }
    catch (err) {
      if (err.code !== "ENOENT") return;
      entries = [];
    }
    const next = new Map();
    await Promise.all(entries.filter(e => e.isDirectory()).map(async e => {
      const dir = path.join(root, e.name);
      const meta = await readMeta(dir) || jobs.get(dir)?.meta;
      if (meta) next.set(dir, { dir, meta });
    }));
    if (stopped) return;
    const tails = [];
    for (const job of next.values()) {
      const state = job.meta.status;
      const wasRunning = jobs.get(job.dir)?.meta.status === "running";
      if (wasRunning && ["completed", "failed"].includes(state) && config().get("notifyOnComplete", true)) {
        void notify(jobItem(job));
      }
      const stream = channels.get(job.dir);
      if (stream && (wasRunning || state === "running")) tails.push(tail(job.dir, stream));
    }
    jobs = next;
    render();
    await Promise.all(tails);
  }

  function refresh() {
    if (!polling) polling = poll().finally(() => { polling = null; });
    return polling;
  }

  async function cancelJob(job) {
    if (!job?.dir || !job.meta) return;
    const { dir, meta: { pid } } = job;
    const current = await readMeta(dir);
    if (current?.status !== "running" || current.pid !== pid || stopped) return;
    try { await fs.writeFile(path.join(dir, "cancel.requested"), "", { flag: "wx" }); }
    catch (err) { if (err.code !== "EEXIST") throw err; }
    if (stopped || !Number.isSafeInteger(pid) || pid <= 1) return;
    const timer = setTimeout(async () => {
      timers.delete(timer);
      const latest = await readMeta(dir);
      if (stopped || latest?.status !== "running" || latest.pid !== pid ||
          latest.job_id !== current.job_id || latest.started_at !== current.started_at) return;
      try {
        process.kill(pid, 0);
        if (process.platform === "win32") {
          execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, err => {
            if (err && !stopped) window.showErrorMessage(err.message);
          });
        } else process.kill(-pid, "SIGTERM");
      } catch (err) {
        if (err.code !== "ESRCH") window.showErrorMessage(err.message);
      }
    }, 3000);
    timers.add(timer);
  }

  function schedule() {
    clearInterval(interval);
    const ms = Math.min(10000, Math.max(500, config().get("pollIntervalMs", 1500)));
    interval = setInterval(refresh, ms);
    return refresh();
  }

  const openFile = item => commands.executeCommand("vscode.open", item.resourceUri || item);
  async function updateView(key, value) {
    await config().update(key, value, vscode.ConfigurationTarget.Global);
    render();
  }

  const actions = {
    toggleGroupBy: () => updateView("groupBy", config().get("groupBy") === "flat" ? "workspace-session" : "flat"),
    toggleWorkspaceFilter: () => updateView("onlyCurrentWorkspace", !config().get("onlyCurrentWorkspace")),
    refresh, openLogs, cancelJob, openFile,
    reveal: () => commands.executeCommand("codexWorker.jobsView.focus"),
    openJobsDir: () => commands.executeCommand("revealFileInOS", Uri.file(jobsDir())),
    copyJobId: job => vscode.env.clipboard.writeText(job.meta.job_id),
    copySessionId: job => job.meta.session_id ? vscode.env.clipboard.writeText(job.meta.session_id) :
      window.showInformationMessage("No session ID available yet."),
    async openResult(job) {
      const result = path.join(job.dir, "last-message.md");
      try { await fs.access(result); }
      catch { return openLogs(job); }
      return openFile(Uri.file(result));
    },
    async openDiff(item) {
      try { await commands.executeCommand("git.openChange", item.resourceUri); }
      catch { return openFile(item); }
    },
  };
  const resources = [
    changed, status, treeView, workspace.onDidChangeWorkspaceFolders(render),
    workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration("codexWorker")) schedule(); }),
    ...Object.entries(actions).map(([key, fn]) => commands.registerCommand("codexWorker." + key, fn)),
  ];
  monitor = {
    dispose() {
      if (stopped) return;
      stopped = true;
      clearInterval(interval);
      for (const timer of timers) clearTimeout(timer);
      for (const { channel } of channels.values()) channel.dispose();
      for (const resource of resources) resource.dispose();
    },
  };
  context.subscriptions.push(monitor);
  await schedule();
}

function deactivate() {
  monitor?.dispose();
  monitor = undefined;
}

module.exports = { activate, deactivate };
