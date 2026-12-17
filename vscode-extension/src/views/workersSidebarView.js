"use strict";

const path = require("node:path");
const { randomBytes } = require("node:crypto");
const { escapeHtml } = require("./markdownSafe");
const { normalizedPath, isCurrentWorkspace, deriveDisplayState, computeIdleSeconds, hierarchyFields } = require("../data/jobStore");

function buildSidebarHtml(webview, extensionUri, vscode) {
  const nonce = randomBytes(16).toString("base64");
  const asset = name => escapeHtml(webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, "media", "sidebar", name)));
  return `<!doctype html><html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${escapeHtml(webview.cspSource)}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${asset("styles.css")}">
<title>Codex Workers</title></head><body>
<main class="ws-container">Loading workers…</main>
<script nonce="${nonce}" src="${asset("index.js")}"></script></body></html>`;
}

const time = value => Date.parse(value) || 0;
const compact = value => String(value || "").replace(/\s+/g, " ").trim().slice(0, 240);
const validId = id => typeof id === "string" && /^[\w.-]{1,255}$/.test(id) && !/^\.{1,2}$/.test(id);

function legacyThreads(store) {
  const groups = new Map(), sessions = new Map();
  const rows = store.getVisibleJobs().map(job => {
    const m = job.meta;
    const { ancestors = [], children = [] } = store.getResumeChain?.(m.job_id) || {};
    const chain = [...ancestors, job, ...children];
    const root = m.root_job_id || ancestors[0]?.meta.job_id || m.parent_job_id || m.job_id;
    const session = chain.find(j => j.meta.session_id)?.meta.session_id;
    if (session && !sessions.has(root)) sessions.set(root, session);
    return { root, chain };
  });
  for (const { root, chain } of rows) {
    const key = sessions.get(root) || root;
    if (!groups.has(key)) groups.set(key, new Map());
    for (const job of chain) groups.get(key).set(job.meta.job_id, job);
  }
  return Array.from(groups, ([threadKey, group]) => {
    const jobs = [...group.values()].sort((a, b) => time(a.meta.started_at) - time(b.meta.started_at));
    return { threadKey, jobs, rootJob: jobs[0], latestJob: jobs.at(-1) };
  });
}

function buildTree(ws, session, flat) {
  const branches = new Map();
  function branch(kind, path, name, children) {
    return { kind, id: JSON.stringify(path), name, children, runningCount: 0, doneCount: 0,
      failedCount: 0, interruptedCount: 0, totalCount: 0, hasAttention: false, newestAt: 0 };
  }
  function count(node, card) {
    node.totalCount++;
    if (card.active) node.runningCount++;
    if (card.displayState.state === "completed") node.doneCount++;
    if (card.displayState.state === "failed") node.failedCount++;
    if (card.displayState.state === "interrupted") node.interruptedCount++;
    node.hasAttention ||= card.hasAttention;
    node.newestAt = Math.max(node.newestAt, card.newest);
  }
  const base = [ws.key, session.key];
  const root = branch("session", base, session.name, []);
  for (const card of session.threads) {
    let parent = root;
    const path = [...base];
    count(root, card);
    if (!flat) {
      for (const [kind, name] of [["task", card.taskName], ["wave", card.wave]]) {
        if (!name) continue;
        path.push(kind, name);
        const id = JSON.stringify(path);
        if (!branches.has(id)) {
          const child = branch(kind, path, name, []);
          branches.set(id, child);
          parent.children.push(child);
        }
        parent = branches.get(id);
        parent.inferred = parent.inferred !== false && card.hierarchySource === "inferred";
        count(parent, card);
      }
    }
    parent.children.push({ kind: "thread", thread: card });
    delete card.newest;
  }
  for (const node of [root, ...branches.values()]) {
    node.defaultExpanded = !!node.runningCount || node.hasAttention || node.newestAt === ws.newest;
  }
  const { children, ...summary } = root;
  Object.assign(session, summary, { nodes: children });
}

function buildSidebarPayload({ store, vscode, config }) {
  config ||= vscode.workspace.getConfiguration("codexWorker");
  const filters = { statusFilter: store.getStatusFilter?.() || "all",
    onlyCurrentWorkspace: !!config.get("onlyCurrentWorkspace"), groupBy: config.get("groupBy") || "workspace-session" };
  const flat = filters.groupBy === "flat";
  const threads = store.getThreads?.() ?? legacyThreads(store);
  const now = Date.now(), groups = new Map();
  const counts = { running: 0, completed: 0, failed: 0, attention: 0 };
  let totalJobsCount = 0;
  for (const thread of threads) {
    const { latestJob, rootJob, jobs = [latestJob] } = thread;
    const m = latestJob.meta, root = rootJob?.meta || jobs[0].meta;
    const cwd = m.original_cwd || m.cwd || "";
    const key = normalizedPath(cwd);
    const isCurrent = isCurrentWorkspace(cwd, vscode.workspace.workspaceFolders || []);
    totalJobsCount += jobs.length;
    if (filters.onlyCurrentWorkspace && !isCurrent) continue;
    const active = m.status === "running";
    const attention = ["failed", "interrupted"].includes(m.status) || ["stalled", "recovering"].includes(deriveDisplayState(m).state);
    if (attention) counts.attention++;
    if (["running", "completed", "failed"].includes(m.status)) counts[m.status]++;
    if (filters.statusFilter !== "all" && !(filters.statusFilter === "attention" ? attention : filters.statusFilter === m.status)) continue;
    if (!groups.has(key)) groups.set(key, { key, cwd, isCurrent,
      name: m.workspace_name || path.basename(cwd) || cwd || "Unknown",
      runningCount: 0, doneCount: 0, failedCount: 0, newest: 0, sessions: new Map() });
    const ws = groups.get(key);
    if (active) ws.runningCount++;
    if (m.status === "completed") ws.doneCount++;
    if (m.status === "failed") ws.failedCount++;
    const newest = Math.max(...[m.started_at, m.finished_at, m.last_output_at, m.last_event_at, m.last_meaningful_event_at].map(time));
    ws.newest = Math.max(ws.newest, newest);
    const id = flat ? "flat" : m.coordinator_id || m.coordinator_name || "legacy";
    if (!ws.sessions.has(id)) ws.sessions.set(id, { key: id,
      name: flat ? "" : m.coordinator_name || (m.coordinator_id ? "Session " + id.slice(0, 8) : "Earlier jobs"),
      shortId: flat ? null : m.coordinator_id?.slice(0, 8) || null, threads: [] });
    const displayState = deriveDisplayState(m, store.isCancelling?.(m.job_id));
    const end = active ? now : time(m.finished_at);
    ws.sessions.get(id).threads.push({
      ...hierarchyFields(m, root), hasAttention: attention,
      newest, threadKey: thread.threadKey || m.session_id || m.root_job_id || root.job_id,
      rootJobId: thread.rootJobId || m.root_job_id || root.job_id, latestJobId: m.job_id,
      title: compact(m.label || root.label || m.job_id), displayState, active,
      activityOrPreview: compact((active ? m.current_activity : latestJob.resultPreview || m.last_message_preview ||
        m.result_preview || m.error || m.current_activity) || m.prompt_preview || displayState.label),
      turnCount: thread.turnCount ?? jobs.length,
      changesCount: m.changes_count ?? m.files_touched?.length ?? m.stats?.file_changes ?? 0,
      elapsedMs: Math.max(0, end - (time(m.started_at) || end)),
      idleSeconds: active ? computeIdleSeconds(m, now) : 0,
      userIntervened: thread.userIntervened ?? jobs.some(j => j.meta.actor === "user" || j.meta.intervention_kind || j.meta.cancelled_by === "user" || j.meta.queued_count > 0),
      queuedCount: thread.queuedCount ?? m.queued_count ?? 0, hasResult: !!latestJob.hasResult,
    });
  }
  const order = (a, b) => Number(b.active) - Number(a.active) || b.newest - a.newest;
  const workspaces = [...groups.values()].sort((a, b) => Number(!!b.runningCount) - Number(!!a.runningCount) ||
    Number(b.isCurrent) - Number(a.isCurrent) || b.newest - a.newest);
  for (const ws of workspaces) {
    ws.sessions = [...ws.sessions.values()];
    for (const session of ws.sessions) session.threads.sort(order);
    ws.sessions.sort((a, b) => order(a.threads[0], b.threads[0]));
    for (const session of ws.sessions) buildTree(ws, session, flat);
    delete ws.newest;
  }
  const totals = store.getCounts?.();
  for (const key of Object.keys(counts)) counts[key] = totals?.[key] ?? counts[key];
  return { diagnostics: { state: "ok", errorMessage: "", unreadableCount: 0, totalJobsCount, ...store.getDiagnostics?.() },
    counts, filters, workspaces };
}

function createWorkersSidebarViewProvider({ vscode, extensionUri, store, actions = {}, controlClient }) {
  let view, subscriptions = [];
  const report = err => vscode.window.showErrorMessage("Codex Workers: " + err.message);
  const command = (name, ...args) => vscode.commands.executeCommand("codexWorker." + name, ...args);
  const payload = () => buildSidebarPayload({ store, vscode });
  async function refresh() {
    if (!view) return;
    try {
      const state = payload();
      const { running, completed } = state.counts;
      const { statusFilter, onlyCurrentWorkspace, groupBy } = state.filters;
      view.badge = running ? { value: running, tooltip: running + " running" } : undefined;
      view.description = [running + " running · " + completed + " done", onlyCurrentWorkspace && "Current WS",
        groupBy === "flat" && "Flat", statusFilter !== "all" && "Filter " + statusFilter].filter(Boolean).join(" · ");
      await view.webview.postMessage({ type: "state", payload: state });
    } catch (err) { report(err); }
  }

  async function dispatch(msg) {
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) return;
    switch (msg.type) {
      case "ready": return refresh();
      case "refresh": await store.refresh(true); return refresh();
      case "setStatusFilter":
        if (["all", "running", "attention", "failed", "completed"].includes(msg.filter)) return store.setStatusFilter(msg.filter);
        return;
      case "showAllWorkspaces":
        if (actions.showAllWorkspaces) return actions.showAllWorkspaces();
        return vscode.workspace.getConfiguration("codexWorker").update("onlyCurrentWorkspace", false);
      case "openSettings": case "openJobsDir":
        return actions[msg.type] ? actions[msg.type]() : command(msg.type);
      case "copyText":
        if (!validId(msg.text)) return;
        return actions.copyText ? actions.copyText(msg.text) : vscode.env.clipboard.writeText(msg.text);
      case "editClassification": case "stopThread": case "openThread": case "openThreadDiff": {
        if (!validId(msg.jobId)) return;
        const job = store.getJob(msg.jobId);
        if (job?.meta.job_id !== msg.jobId) return;
        const card = payload().workspaces.flatMap(w => w.sessions).flatMap(s => s.threads)
          .find(t => t.latestJobId === msg.jobId);
        if (!card) return;
        if (msg.type === "editClassification") return actions.editClassification(job);
        if (msg.type === "openThread") {
          if (!validId(msg.threadKey) || msg.threadKey !== card.threadKey) return;
          return actions.openThread ? actions.openThread(job, card.threadKey) : command("openDetails", job);
        }
        if (msg.type === "stopThread") {
          if (card.active && !store.isCancelling?.(msg.jobId)) return controlClient.cancelJob(job);
          return;
        }
        return actions.openThreadDiff ? actions.openThreadDiff(job) : command("openDiff", { job });
      }
    }
  }
  function dispose() {
    view = undefined;
    for (const sub of subscriptions.splice(0)) sub?.dispose();
  }
  return {
    resolveWebviewView(next) {
      dispose();
      view = next;
      const { webview } = next;
      webview.options = { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media", "sidebar")] };
      subscriptions.push(webview.onDidReceiveMessage(msg => dispatch(msg).catch(report)),
        store.onDidChange(refresh), next.onDidDispose(dispose),
        vscode.workspace.onDidChangeConfiguration?.(e => { if (e.affectsConfiguration("codexWorker")) refresh(); }));
      webview.html = buildSidebarHtml(webview, extensionUri, vscode);
      return refresh();
    },
    refresh, dispose,
  };
}

module.exports = { buildSidebarHtml, buildSidebarPayload, createWorkersSidebarViewProvider };
