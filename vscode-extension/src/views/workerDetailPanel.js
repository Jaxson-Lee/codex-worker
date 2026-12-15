"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { escapeHtml, renderSafeMarkdown } = require("./markdownSafe");

function buildWebviewHtml(webview, extensionUri, vscode = require("vscode")) {
  const nonce = crypto.randomBytes(16).toString("base64");
  const resource = name => escapeHtml(webview.asWebviewUri(
    vscode.Uri.joinPath(extensionUri, "media", "detail", name)).toString());
  const source = escapeHtml(webview.cspSource);
  return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${source}; script-src 'nonce-${nonce}'; img-src ${source} data:;">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${resource("styles.css")}">
<title>Worker detail</title></head>
<body><header></header><nav aria-label="Worker views"></nav><main>Loading worker details…</main>
<script nonce="${nonce}" src="${resource("index.js")}"></script></body></html>`;
}

function pairTimelineEvents(entries) {
  const result = [], pending = new Map();
  for (const event of entries) {
    const match = /^(CMD|MCP)_(START|DONE)$/.exec(event.kind);
    if (!match) { result.push(event); continue; }
    const id = event.data?.item_id;
    const name = event.data?.command || event.summary?.replace(/ -> [^\n]*$/, "");
    const key = JSON.stringify([match[1], id == null ? ["name", name] : ["id", id]]);
    const queue = pending.get(key) || [];
    if (match[2] === "START") {
      queue.push(result.length);
      pending.set(key, queue);
      result.push(event);
    } else if (queue.length && (id != null || (name && queue.length === 1))) {
      const index = queue.shift(), start = result[index];
      const elapsed = Date.parse(event.ts) - Date.parse(start.ts);
      const data = { ...start.data, ...event.data };
      const exit = / -> exit (-?\d+)$/.exec(event.summary);
      result[index] = {
        ...start, kind: match[1], data, start, done: event,
        duration_ms: data.duration_ms ?? (elapsed >= 0 ? elapsed : null),
        exit_code: data.exit_code ?? (exit ? Number(exit[1]) : null),
        detail: event.detail ?? data.output ?? data.aggregated_output ?? start.detail
      };
    } else result.push(event);
  }
  return result;
}

async function readText(job, name) {
  if (!job.dir) return null;
  try { return await fs.promises.readFile(path.join(job.dir, name), "utf8"); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
}

async function timeline(job) {
  const tail = [];
  let total = 0, plan = null;
  if (job.dir) {
    const stream = fs.createReadStream(path.join(job.dir, "timeline.jsonl"));
    try {
      for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (typeof event?.kind !== "string" || typeof event.summary !== "string") continue;
        tail[total++ % 400] = event;
        if (event.kind === "PLAN") {
          const counts = /(\d+)\/(\d+)/.exec(event.summary);
          const { completed, total: size, items } = event.data || {};
          plan = { completed: completed ?? Number(counts?.[1]), total: size ?? Number(counts?.[2]),
            items: Array.isArray(items) ? items : [] };
        }
      }
    } catch (error) { if (error.code !== "ENOENT") throw error; }
    finally { stream.destroy(); }
  }
  const offset = total % 400;
  const entries = tail.slice(offset).concat(tail.slice(0, offset));
  return { events: pairTimelineEvents(entries), totalEvents: total, plan };
}

async function buildJobPayload(job, { store, diffService }) {
  const id = job.id ?? job.meta.job_id;
  const [prompt, activity, result, stderr, changes, chain] = await Promise.all([
    readText(job, "prompt.txt"), timeline(job), readText(job, "last-message.md"),
    readText(job, "stderr.log"), diffService.getJobChanges(job), store.getResumeChain(id)
  ]);
  return {
    id, meta: job.meta, cancelling: !!store.isCancelling(id), ...activity,
    prompt: prompt ?? job.meta.prompt_preview ?? "", changes,
    resultRaw: result ?? "", resultHtml: renderSafeMarkdown(result), hasResult: result !== null,
    stderr: (stderr || "").replace(/\r?\n$/, "").split(/\r?\n/).slice(-120).join("\n"),
    resumeChain: (Array.isArray(chain) ? chain : [...chain.ancestors, job, ...chain.children]).map(item => typeof item === "string" ? { id: item } :
      { id: item.id ?? item.job_id ?? item.meta?.job_id, label: item.meta?.label ?? item.label })
  };
}

const tabs = new Set(["overview", "activity", "changes", "result", "diagnostics"]);
const validId = id => typeof id === "string" && /^[\w.-]+$/.test(id) && !/^\.{1,2}$/.test(id);
function jobPath(job, file) {
  if (typeof file !== "string" || !file.trim() || /[\x00-\x1f]/.test(file)) return;
  const root = job.meta.effective_cwd || job.meta.cwd;
  if (path.isAbsolute(file)) {
    if (!root || !path.isAbsolute(root)) return;
    file = path.relative(root, file);
  }
  if (!file || /:|^[\\/]/.test(file) || file.split(/[\\/]/).includes("..")) return;
  return file;
}

function createWorkerDetailManager(deps) {
  const { vscode = require("vscode"), extensionUri, store, diffService, controlClient, actions } = deps;
  const panels = new Map();
  let disposed = false;
  const report = error => vscode.window.showErrorMessage?.("Worker detail — " + error.message);

  function open(jobOrId, initialTab) {
    const supplied = typeof jobOrId === "object" ? jobOrId : null;
    const id = supplied ? supplied.id ?? supplied.meta?.job_id : jobOrId;
    if (disposed || !validId(id)) return;
    const existing = panels.get(id);
    if (existing) {
      existing.panel.reveal(existing.panel.viewColumn);
      if (supplied) existing.job = supplied;
      if (tabs.has(initialTab)) existing.tab = initialTab;
      notifyJobUpdated(id);
      return existing.panel;
    }
    const job = store.getJob(id) || supplied;
    const panel = vscode.window.createWebviewPanel("codexWorker.detail", job?.meta?.label || id,
      vscode.ViewColumn?.Active, { enableScripts: true,
        localResourceRoots: [vscode.Uri.joinPath(extensionUri, "media", "detail")] });
    const state = { panel, job, tab: tabs.has(initialTab) ? initialTab : undefined, version: 0 };
    panels.set(id, state);
    const alive = () => panels.get(id) === state;
    state.refresh = async () => {
      const version = ++state.version;
      state.job = store.getJob(id) || state.job;
      if (!state.job || !state.ready) return;
      const payload = await buildJobPayload(state.job, deps);
      if (!alive() || state.version !== version) return;
      state.chain = payload.resumeChain;
      panel.title = payload.meta.label || id;
      const tab = state.tab;
      state.tab = undefined;
      await panel.webview.postMessage({ type: "state", payload, tab });
    };

    async function receive(msg) {
      if (!alive() || !msg || typeof msg.type !== "string") return;
      if (msg.type === "ready") { state.ready = true; return state.refresh(); }
      const current = store.getJob(id) || state.job;
      if (!current) return;
      switch (msg.type) {
        case "cancel": return controlClient.cancelJob(current);
        case "resume":
        case "retry": {
          if (msg.type === "resume" && (typeof msg.prompt !== "string" || !msg.prompt.trim())) return;
          if (state.busy) return;
          state.busy = true;
          try {
            const reply = msg.type === "retry" ? await controlClient.retryJob(current)
              : await controlClient.resumeJob(current, msg.prompt.trim());
            if (reply?.ok && validId(reply.job_id)) {
              await store.refresh?.(true);
              open(reply.job_id);
            }
            else if (reply?.error) throw new Error(String(reply.error));
          } finally { state.busy = false; }
          return;
        }
        case "openDiff":
        case "openFile": {
          const file = jobPath(current, msg.path);
          if (!file) return;
          if (msg.type === "openFile") return actions.openFile(current, file);
          if (msg.scope === "git") return diffService.openCurrentGitDiff(current, file);
          if (msg.scope === "snapshot") return diffService.openBestDiff(current, file, msg.scope);
          return;
        }
        case "copyText": if (typeof msg.text === "string") return actions.copyText(msg.text); return;
        case "switchJob":
          if (validId(msg.jobId) && state.chain?.some(item => item.id === msg.jobId)) open(msg.jobId);
          return;
        case "openLogs": case "openStderr": case "openRawEvents":
        case "openJobDir": case "openResultFile": return actions[msg.type](current);
      }
    }
    const listener = panel.webview.onDidReceiveMessage(msg => receive(msg).catch(report));
    panel.onDidDispose(() => {
      clearTimeout(state.timer);
      listener?.dispose();
      panels.delete(id);
    });
    panel.webview.html = buildWebviewHtml(panel.webview, extensionUri, vscode);
    return panel;
  }

  function notifyJobUpdated(id) {
    const state = panels.get(id);
    if (!state) return;
    clearTimeout(state.timer);
    state.timer = setTimeout(() => state.refresh().catch(report), 150);
  }
  const subscription = store.onDidChange(() => {
    for (const id of panels.keys()) notifyJobUpdated(id);
  });
  function dispose() {
    disposed = true;
    subscription?.dispose();
    for (const { panel, timer } of panels.values()) {
      clearTimeout(timer);
      panel.dispose();
    }
    panels.clear();
  }
  return { open, notifyJobUpdated, dispose };
}

module.exports = { createWorkerDetailManager, buildWebviewHtml, buildJobPayload, pairTimelineEvents };
