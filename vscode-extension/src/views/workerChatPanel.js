"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const { escapeHtml } = require("./markdownSafe");

function buildChatHtml(webview, extensionUri, vscode = require("vscode")) {
  const nonce = crypto.randomBytes(16).toString("base64");
  const resource = name => escapeHtml(webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "media", "chat", name)).toString());
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${escapeHtml(webview.cspSource)}; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${resource("styles.css")}">
<title>Worker chat</title></head>
<body>
<header aria-label="Worker thread"></header>
<main><section id="stream">Loading conversation…</section></main>
<footer>
<button id="jump" hidden>↓ New activity</button>
<div id="composer">
<div id="tui-notice" class="tui-notice" role="status" hidden></div>
<div id="queue"></div>
<textarea rows="2" aria-label="Message worker" placeholder="Message worker…"></textarea>
<div id="controls" class="row"></div>
</div>
</footer>
<aside hidden aria-label="Thread details"></aside>
<script nonce="${nonce}" src="${resource("index.js")}"></script>
</body></html>`;
}

const validId = id => typeof id === "string" && /^[\w-][\w.-]*$/.test(id);
const idOf = job => job?.id ?? job?.meta?.job_id;

function jobPath(job, file) {
  if (typeof file !== "string" || !file.trim() || /[\x00-\x1f\x7f]/.test(file)) return;
  if (file.split(/[\\/]/).some(part => /^\.\.[. ]*$/.test(part))) return;
  if (path.isAbsolute(file)) {
    const root = job.meta.effective_cwd || job.meta.cwd;
    if (!root || !path.isAbsolute(root)) return;
    file = path.relative(root, file);
  }
  if (!file || /:|^[\\/]/.test(file) || file.split(/[\\/]/).includes("..")) return;
  return file;
}

function createWorkerChatManager({ vscode = require("vscode"), extensionUri, store,
  transcriptBuilder, diffService, controlClient, actions }) {
  const panels = new Map();
  let disposed = false;
  const report = error => vscode.window.showErrorMessage?.("Worker chat — " + error.message);

  function resolve(value) {
    const id = typeof value === "string" ? value : idOf(value);
    if (!validId(id)) return;
    const thread = store.getThreadByJobId?.(id) || store.getThreadByKey?.(id);
    if (thread) return thread;
    const job = store.getJob(id) || (typeof value === "object" && value);
    if (!job) return;
    return { threadKey: job.meta.session_id || job.meta.root_job_id || id,
      jobs: [job], rootJob: job, latestJob: job };
  }

  // A session ID can arrive after the first panel was opened.
  function owner(thread, id) {
    return panels.get(thread?.threadKey) || [...panels.values()].find(state =>
      state.ids.has(id) || thread?.jobs.some(job => state.ids.has(idOf(job))));
  }

  function bind(state, thread) {
    if (state.key !== thread.threadKey) {
      panels.delete(state.key);
      state.key = thread.threadKey;
      panels.set(state.key, state);
    }
    state.thread = thread;
    for (const job of thread.jobs) state.ids.add(idOf(job));
    state.latest = idOf(thread.latestJob);
    state.ids.add(state.latest);
  }

  const alive = state => !disposed && panels.get(state.key) === state;

  async function refresh(state) {
    clearTimeout(state.timer);
    if (!alive(state) || !state.ready) return;
    const version = ++state.version;
    const thread = resolve(state.latest) || state.thread;
    bind(state, thread);
    const payload = await transcriptBuilder.buildThreadPayload(thread, { store });
    if (!alive(state) || version !== state.version) return;
    state.payload = payload;
    state.panel.title = payload.title || state.key;
    const drawer = state.drawer;
    state.drawer = undefined;
    const sessions = Object.fromEntries(thread.jobs.map(job => [idOf(job), job.meta.session_id ?? null]));
    await state.panel.webview.postMessage({ type: "state", payload, drawer, sessions });
  }

  async function receive(state, msg) {
    if (!alive(state) || typeof msg?.type !== "string") return;
    const { type, itemId } = msg;
    if (type === "ready") {
      state.ready = true;
      return refresh(state);
    }
    if (!state.payload) return;
    if (type === "copyText") {
      if (typeof msg.text === "string") return actions.copyText(msg.text);
      return;
    }
    const thread = resolve(state.latest) || state.thread;
    const job = thread.latestJob;
    if (!validId(idOf(job))) return;
    switch (type) {
      case "openInTui": case "openLogs": case "openStderr": case "openRawEvents":
      case "openJobDir": case "openResultFile": case "openFile": case "openDiff": {
        const id = msg.jobId ?? idOf(job);
        if (!validId(id)) return;
        const target = thread.jobs.find(entry => idOf(entry) === id);
        if (!target) return;
        if (type !== "openDiff" && type !== "openFile") return actions[type](target);
        const file = jobPath(target, msg.path);
        if (!file) return;
        if (type === "openFile") return actions.openFile(target, file);
        if (msg.scope === "git") return diffService.openCurrentGitDiff(target, file);
        if (msg.scope === "snapshot") return diffService.openBestDiff(target, file, "snapshot");
        return;
      }
      case "stop": case "retry": case "steer": case "queue": case "resume":
      case "removeQueued": case "promoteQueuedToSteer": break;
      default: return;
    }

    if (state.busy || idOf(job) !== state.payload.latestJobId) return;
    if (job.meta.status === "running" && job.meta.phase === "tui_active" &&
        ["steer", "queue", "resume", "retry", "promoteQueuedToSteer"].includes(type)) return;
    const prompt = typeof msg.prompt === "string" && msg.prompt.trim();
    if (["steer", "queue", "resume"].includes(type) && !prompt) return;
    const item = validId(itemId) && state.payload.queuedItems?.find(entry => entry.id === itemId);
    if (["removeQueued", "promoteQueuedToSteer"].includes(type) && !item) return;

    state.busy = true;
    const post = data => alive(state) && state.panel.webview.postMessage(data);
    try {
      await post({ type: "busy", busy: true });
      if (!alive(state)) return;
      let reply;
      switch (type) {
        case "stop": reply = await controlClient.cancelJob(job); break;
        case "retry": reply = await controlClient.retryJob(job); break;
        case "resume": reply = await controlClient.resumeJob(job, prompt); break;
        case "queue": reply = await controlClient.queueJob(job, prompt); break;
        case "steer": reply = await controlClient.steerJob(job, prompt); break;
        case "removeQueued": case "promoteQueuedToSteer":
          reply = await controlClient.removeQueuedJob(job, itemId);
          if (type === "promoteQueuedToSteer" && reply?.ok && reply.removed !== false)
            reply = await controlClient.steerJob(job, item.prompt);
          break;
      }
      if (reply?.ok === false || reply?.removed === false)
        throw new Error(reply.error || "Worker action failed");
      if (reply?.ok && ["steer", "queue", "resume"].includes(type))
        await post({ type: "sent", prompt: msg.prompt });
      if (reply?.ok && validId(reply.job_id) && reply.job_id !== idOf(job)) {
        state.ids.add(reply.job_id);
        state.latest = reply.job_id;
        ++state.version;
      }
      await store.refresh?.(true);
      await refresh(state);
    } catch (error) {
      // Promotion can fail after removal. Reconcile the strip with the queue on disk.
      if (type === "promoteQueuedToSteer") notifyJobUpdated(idOf(job));
      throw error;
    } finally {
      state.busy = false;
      await post({ type: "busy", busy: false });
    }
  }

  function open(value, initialDrawer) {
    if (disposed) return;
    const thread = resolve(value);
    const id = typeof value === "string" ? value : idOf(value);
    const existing = owner(thread, id);
    const drawer = ["changes", "diagnostics"].includes(initialDrawer) ? initialDrawer : undefined;
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn);
      if (drawer) existing.drawer = drawer;
      if (thread && thread.jobs.some(job => idOf(job) === existing.latest)) bind(existing, thread);
      refresh(existing).catch(report);
      return existing.panel;
    }
    if (!thread) return;
    const panel = vscode.window.createWebviewPanel("codexWorker.chat",
      thread.latestJob.meta.label || thread.threadKey, vscode.ViewColumn?.Active,
      { enableScripts: true, localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media", "chat")] });
    const state = { panel, drawer, ids: new Set(), version: 0 };
    bind(state, thread);
    const listener = panel.webview.onDidReceiveMessage(msg => receive(state, msg).catch(report));
    panel.onDidDispose(() => {
      clearTimeout(state.timer);
      listener?.dispose();
      if (panels.get(state.key) === state) panels.delete(state.key);
    });
    panel.webview.html = buildChatHtml(panel.webview, extensionUri, vscode);
    return panel;
  }

  function notifyJobUpdated(id) {
    if (disposed || !validId(id)) return;
    const thread = resolve(id);
    const state = owner(thread, id);
    if (!state) return;
    if (thread?.jobs.some(job => idOf(job) === state.latest)) bind(state, thread);
    clearTimeout(state.timer);
    state.timer = setTimeout(() => refresh(state).catch(report), 150);
  }
  const subscription = store.onDidChange?.(() => {
    for (const state of [...panels.values()]) notifyJobUpdated(state.latest);
  });
  function dispose() {
    disposed = true;
    subscription?.dispose();
    for (const state of panels.values()) {
      clearTimeout(state.timer);
      state.panel.dispose();
    }
    panels.clear();
  }
  return { open, notifyJobUpdated, dispose };
}

module.exports = { buildChatHtml, jobPath, createWorkerChatManager };
