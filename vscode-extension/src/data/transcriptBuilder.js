"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { deriveDisplayState, hierarchyFields } = require("./jobStore");

const text = file => fs.promises.readFile(file, "utf8").catch(() => "");
const kinds = new Set(["THINK", "CMD", "MCP", "FILE", "SEARCH", "PLAN", "NET", "WARN", "ERROR"]);
const banners = {
  user_stop: "Stopped by you",
  user_steer: "Steered by you",
  queue_dispatch: "Queued message dispatched",
};

async function lines(file, visit) {
  const input = fs.createReadStream(file, { encoding: "utf8" });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) visit(line);
  } catch (err) {
    if (!["ENOENT", "EACCES", "EPERM"].includes(err.code)) throw err;
  } finally { input.destroy(); }
}

function output(value) {
  if (value == null) return undefined;
  const raw = typeof value === "string" ? value : JSON.stringify(value);
  if (Buffer.byteLength(raw) <= 16384) return raw;
  return Buffer.from(raw.slice(0, 16384)).toString("utf8", 0, 16381).replace(/\uFFFD$/, "") + "…";
}

function elapsed(start, end) {
  return Math.max(0, Date.parse(end) - Date.parse(start)) || 0;
}

async function parseLog(job, legacy) {
  const messages = [], work = [], pending = new Map(), seenWarnings = new Set();
  let banner, seq = 0;
  const counts = { commands: 0, files: 0, thoughts: 0, errors: 0 };
  function add(entry) {
    const key = { CMD: "commands", FILE: "files", THINK: "thoughts", ERROR: "errors" }[entry.kind];
    if (key) counts[key]++;
    work.push(entry);
    if (work.length > 400) work.shift();
    return entry;
  }

  await lines(path.join(job.dir, legacy ? "timeline.jsonl" : "events.jsonl"), line => {
    let e;
    try { e = JSON.parse(line); } catch { return; } // Partial writes and non-JSON stdout.
    if (!e || typeof e !== "object") return;
    const i = legacy ? e.data || {} : e.item || e;
    const ts = e.ts || e.timestamp || i.ts || i.timestamp || i.started_at || job.meta.started_at;
    const id = job.meta.job_id + ":" + ++seq;
    const type = legacy ? e.kind : i.type;
    const summary = e.summary || i.text || "";
    const start = e.type === "item.started" || type === "CMD_START" || type === "MCP_START";
    if (type === "agent_message" || type === "MESSAGE") {
      const raw = legacy ? i.text || e.detail || summary : i.text;
      if (!start && typeof raw === "string" && raw.trim()) messages.push({ id, ts, raw });
    } else if (["command_execution", "mcp_tool_call", "CMD_START", "CMD_DONE", "MCP_START", "MCP_DONE"].includes(type)) {
      const kind = type === "command_execution" || type.startsWith("CMD") ? "CMD" : "MCP";
      const key = kind + ":" + (i.item_id ?? i.id ?? "");
      const target = kind === "CMD" ? i.command : i.tool && (i.server || "mcp") + "." + i.tool;
      const entry = (!start && pending.get(key)) || add({ id, kind, ts, summary: target || summary || kind });
      if (start) pending.set(key, entry);
      else {
        pending.delete(key);
        entry.durationMs = i.duration_ms ?? e.duration_ms ?? elapsed(entry.ts, i.finished_at || ts);
        entry.exitCode = i.exit_code ?? e.exit_code ?? null;
        entry.detail = output(i.aggregated_output ?? i.result ?? i.error ?? e.detail);
        if (entry.exitCode || i.status === "failed" || i.error) counts.errors++;
      }
    } else if (type === "file_change" || type === "FILE") {
      for (const file of legacy ? [i] : Array.isArray(i.changes) ? i.changes : []) {
        if (!file) continue;
        const filePath = typeof file === "string" ? file : file.path || file.file;
        const fileAction = file.kind || file.action || "edit";
        add({ id: id + ":" + counts.files, ts, kind: "FILE", filePath, fileAction,
          summary: summary || "[" + fileAction + "] " + filePath });
      }
    } else if (type === "todo_list" || type === "PLAN") {
      add({ id, ts, kind: "PLAN", summary: summary || "Plan updated", plan: i.items || [] });
    } else if (type === "web_search") {
      const key = "SEARCH:" + (i.id ?? i.query);
      const search = pending.get(key);
      if (!start && search) {
        search.summary = i.query || search.summary;
        pending.delete(key);
      } else if (i.query) {
        const entry = add({ id, ts, kind: "SEARCH", summary: i.query });
        if (start) pending.set(key, entry);
      }
    } else if (type === "reasoning") {
      if (i.text && !start) add({ id, ts, kind: "THINK", summary: i.text, detail: i.text });
    } else if (type === "error" || type === "turn.failed" || type === "warning") {
      const message = i.message || e.error?.message || e.message || summary;
      const isConfigWarn = type === "warning" || /^Codex is ignoring /i.test(message) || /deprecated setting/i.test(message);
      const kind = /reconnect|falling back to https/i.test(message) ? "NET" : isConfigWarn ? "WARN" : "ERROR";
      if (kind === "WARN") {
        if (seenWarnings.has(message)) return;
        seenWarnings.add(message);
      }
      add({ id, ts, kind, summary: message });
    } else if (legacy && typeof type === "string") {
      const kind = type.startsWith("NET_") ? "NET" : type;
      if (kinds.has(kind)) add({ id, ts, kind, summary, detail: output(e.detail) });
      if (["USER_STOP", "USER_STEER", "USER_QUEUE_DISPATCH"].includes(type))
        banner = type === "USER_QUEUE_DISPATCH" ? "queue_dispatch" : type.toLowerCase();
    }
  });
  return { work, messages, counts, banner };
}

async function readTranscript(job, render) {
  let log = await parseLog(job, false);
  if (!log.messages.length) {
    const fallback = await parseLog(job, true);
    if (!log.work.length) log = fallback;
    else {
      log.messages = fallback.messages;
      log.banner = fallback.banner;
    }
    const raw = await text(path.join(job.dir, "last-message.md"));
    if (raw.trim()) {
      // The last timeline MESSAGE is typically a truncated preview of this file.
      const last = log.messages.at(-1);
      if (last) last.raw = raw;
      else log.messages.push({ id: job.meta.job_id + ":last", ts: job.meta.finished_at || job.meta.started_at, raw });
    }
  }
  const prompt = await text(path.join(job.dir, "prompt.txt"));
  return { ...log, prompt, messages: log.messages.map(m => ({ ...m, html: render(m.raw) })) };
}

async function readQueue(dir) {
  try {
    const data = JSON.parse(await text(path.join(dir, "queue.json")));
    return Array.isArray(data?.items) ? data.items.filter(item => typeof item?.prompt === "string") : [];
  } catch { return []; }
}

async function stderrTail(dir) {
  const handle = await fs.promises.open(path.join(dir, "stderr.log"), "r").catch(() => null);
  if (!handle) return "";
  try {
    // Read backwards so a long-running job doesn't rescan its entire stderr on every update.
    let { size } = await handle.stat();
    let breaks = 0;
    const chunks = [];
    while (size && breaks <= 120) {
      const chunk = Buffer.alloc(Math.min(size, 16384));
      size -= chunk.length;
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, size);
      const data = chunk.subarray(0, bytesRead);
      chunks.push(data);
      for (const byte of data) if (byte === 10) breaks++;
    }
    return Buffer.concat(chunks.reverse()).toString("utf8").replace(/\r?\n$/, "")
      .split(/\r?\n/).slice(-120).join("\n");
  } finally { await handle.close(); }
}

function createTranscriptBuilder({ diffService, renderSafeMarkdown = require("../views/markdownSafe").renderSafeMarkdown } = {}) {
  const cache = new Map();
  async function transcript(job) {
    if (job.meta.status === "running") {
      cache.delete(job.dir);
      return readTranscript(job, renderSafeMarkdown);
    }
    const stats = await Promise.all(["events.jsonl", "timeline.jsonl", "prompt.txt", "last-message.md"].map(async file => {
      const stat = await fs.promises.stat(path.join(job.dir, file)).catch(() => null);
      return stat && [stat.mtimeMs, stat.size];
    }));
    const signature = JSON.stringify([job.meta.job_id, job.meta.started_at, job.meta.finished_at, stats]);
    const hit = cache.get(job.dir);
    if (hit?.signature === signature) return hit.log;
    const log = await readTranscript(job, renderSafeMarkdown);
    if (cache.size >= 128) cache.delete(cache.keys().next().value);
    cache.set(job.dir, { signature, log });
    return log;
  }

  async function buildThreadPayload(thread, { store } = {}) {
    const root = (thread.rootJob || thread.jobs[0]).meta;
    const tail = thread.latestJob || thread.jobs.at(-1);
    const meta = tail.meta, latestJobId = meta.job_id;
    const rootJobId = thread.rootJobId || meta.root_job_id || root.job_id;
    const cwd = meta.original_cwd || meta.cwd || root.cwd || "";
    const cancelling = !!store?.isCancelling?.(latestJobId);
    const totalUsage = { input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 };
    const turns = [], jobs = [], files = new Map();
    let totalElapsedMs = 0, attribution = "git";
    for (const job of thread.jobs) {
      const m = job.meta, jobId = m.job_id, actor = m.actor || "coordinator";
      const log = await transcript(job);
      const durationMs = m.duration_ms ?? m.elapsed_ms ?? elapsed(m.started_at,
        m.finished_at || (m.status === "running" ? new Date().toISOString() : m.started_at));
      totalElapsedMs += durationMs;
      for (const key of Object.keys(totalUsage)) totalUsage[key] += Number(m.usage?.[key]) || 0;
      const kind = m.cancel_reason === "user_stop" ? "user_stop" :
        m.intervention_kind === "user_queue" ? "queue_dispatch" :
        m.intervention_kind === "user_steer" || m.cancel_reason === "user_steer" ? "user_steer" : log.banner;
      turns.push({ jobId, actor, interventionKind: m.intervention_kind || null, status: m.status,
        cancelledBy: m.cancelled_by || null, cancelReason: m.cancel_reason || null,
        startedAt: m.started_at, finishedAt: m.finished_at || null, durationMs,
        prompt: log.prompt || m.prompt_preview || "", workItems: log.work, workSummary: { ...log.counts, durationMs },
        assistantMessages: log.messages, systemBanner: kind ? { kind, text: banners[kind] } : null,
        hasStderr: !!job.hasStderr });
      jobs.push({ jobId, status: m.status, actor, exitCode: m.exit_code ?? null, error: m.error || null,
        warnings: m.warnings || [], recovery: m.recovery || null });
      let changes;
      try { changes = await diffService?.getJobChanges(job); }
      catch { /* A snapshot manifest can still be in progress. */ }
      if (changes?.attribution && changes.attribution !== "git") attribution = changes.attribution;
      for (const file of changes?.files || m.files_touched || []) {
        const name = typeof file === "string" ? file : file?.path;
        if (name) files.set(name, { path: name, action: file.action || "modified", jobId,
          snapshot: !!(file.before_snapshot && file.after_snapshot) });
      }
    }
    const [queuedItems, stderr] = await Promise.all([readQueue(tail.dir), stderrTail(tail.dir)]);
    const entries = [...files.values()];
    return {
      threadKey: thread.threadKey || meta.session_id || rootJobId, rootJobId, latestJobId,
      ...hierarchyFields(meta, root),
      title: root.label || meta.label || latestJobId, workspaceName: path.basename(cwd), cwd,
      coordinatorId: meta.coordinator_id || root.coordinator_id || null,
      coordinatorName: meta.coordinator_name || root.coordinator_name || null,
      active: meta.status === "running", cancelling, displayState: deriveDisplayState(meta, cancelling),
      meta, totalElapsedMs, totalUsage, queuedItems, turns,
      changes: { attribution, hasTaskSnapshots: entries.some(f => f.snapshot),
        files: entries.map(({ path, action, jobId }) => ({ path, action, jobId })) },
      diagnostics: { stderrTail: stderr, jobs },
    };
  }

  return { buildThreadPayload, clearCache: () => cache.clear() };
}

module.exports = { createTranscriptBuilder };
