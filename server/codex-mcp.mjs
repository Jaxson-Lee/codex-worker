#!/usr/bin/env node
/**
 * codex-worker MCP Server (Zero-dependency Node.js ESM)
 *
 * Exposes asynchronous job orchestration for local OpenAI Codex CLI (`codex exec`)
 * over stdio JSON-RPC 2.0 (Model Context Protocol).
 *
 * Tools:
 *   - codex_models  : Discover live Codex CLI version, default model/effort, and available models
 *   - codex_start   : Launch async `codex exec --json` job
 *   - codex_review  : Launch async `codex exec review --json` job
 *   - codex_resume  : Resume a previous job/session via `codex exec resume --json`
 *   - codex_status  : Inspect one job's live status or list recent jobs
 *   - codex_logs    : View human-readable timeline, raw JSONL, or stderr logs
 *   - codex_result  : Fetch final output (with optional wait_seconds)
 *   - codex_cancel  : Terminate a running job and its full Windows process tree
 */

import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const SERVER_NAME = "codex-worker";
const SERVER_VERSION = "1.4.0";
const COORDINATOR_STARTED_AT = nowIso();
const COORDINATOR_PID = process.ppid || process.pid;
const COORDINATOR_ID = (
  process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
  process.env.AGY_CONVERSATION_ID?.trim() ||
  process.env.CODEX_COORDINATOR_ID?.trim()
)?.slice(0, 64) || `agy-${new Date(COORDINATOR_STARTED_AT).toTimeString().slice(0, 5).replace(":", "")}-${crypto.randomBytes(2).toString("hex")}`;

const coordinatorProperties = {
  coordinator_id: { type: "string", description: "Current Antigravity Conversation ID." },
  coordinator_name: { type: "string", description: "Short title of the current Antigravity conversation." },
};

function coordinator(args, previous) {
  return {
    coordinator_id: String(args.coordinator_id ?? previous?.coordinator_id ?? "").trim().slice(0, 64) || COORDINATOR_ID,
    coordinator_name: String(args.coordinator_name ?? previous?.coordinator_name ?? "").trim().slice(0, 80) || null,
  };
}

async function lookupCoordinatorName(meta) {
  const { ANTIGRAVITY_LS_ADDRESS: address, ANTIGRAVITY_CSRF_TOKEN: token } = process.env;
  const conversationId = meta.coordinator_id;
  if (meta.coordinator_name || !address || !token ||
      !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(conversationId)) return;
  try {
    const response = await fetch(`http://${address}/product.v1.ConversationService/GetConversation`, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(1200),
      headers: {
        "Content-Type": "application/json",
        "Connect-Protocol-Version": "1",
        "x-antigravity-csrf-token": token,
      },
      body: JSON.stringify({ conversationId }),
    });
    if (!response.ok) return;
    const { conversation } = await response.json();
    const title = conversation?.annotations?.title || conversation?.state?.summary;
    if (typeof title === "string" && title.trim()) {
      meta.coordinator_name = title.trim().slice(0, 80);
      writeMeta(meta);
    }
  } catch {
    // Title enrichment is optional, even when the language server is offline.
  }
}

function jobOrigin(meta) {
  return {
    coordinator_id: meta.coordinator_id || null,
    coordinator_name: meta.coordinator_name || null,
    workspace_name: meta.workspace_name || path.basename(meta.cwd || "") || meta.cwd || null,
  };
}
const DEFAULT_MAX_LOG_CHARS = 6000;
const MAX_LOG_CHARS_LIMIT = 20000;
const DEFAULT_MAX_RESULT_CHARS = 6000;
const MAX_RESULT_CHARS_LIMIT = 30000;
const DEFAULT_MAX_DIFF_STAT_CHARS = 2000;
const DEFAULT_MAX_STDERR_CHARS = 1500;
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
]);

const JOBS_ROOT =
  process.env.CODEX_WORKER_JOBS_DIR ||
  path.join(os.homedir(), ".gemini", "codex-worker-jobs");

fs.mkdirSync(JOBS_ROOT, { recursive: true });

// ---------------------------------------------------------------------------
// Resolve codex executable (cross-platform: Windows, macOS, Linux)
// ---------------------------------------------------------------------------
function resolveCodexBinary() {
  const home = os.homedir();
  const candidates = [process.env.CODEX_BIN];

  if (process.platform === "win32") {
    if (process.env.LOCALAPPDATA) {
      candidates.push(
        path.join(
          process.env.LOCALAPPDATA,
          "Programs",
          "OpenAI",
          "Codex",
          "bin",
          "codex.exe"
        )
      );
    }
    candidates.push(
      path.join(
        home,
        "AppData",
        "Local",
        "Programs",
        "OpenAI",
        "Codex",
        "bin",
        "codex.exe"
      ),
      path.join(home, ".codex", "cli", "bin", "codex.exe")
    );
    // Scan PATH for codex.exe first, then codex.cmd
    const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    for (const dir of pathDirs) {
      candidates.push(path.join(dir, "codex.exe"));
    }
    for (const dir of pathDirs) {
      candidates.push(path.join(dir, "codex.cmd"));
    }
  } else {
    candidates.push(
      path.join(home, ".codex", "cli", "bin", "codex"),
      path.join(home, ".local", "bin", "codex"),
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
      "/usr/bin/codex"
    );
    if (process.platform === "darwin") {
      candidates.push("/Applications/Codex.app/Contents/Resources/codex");
    }
  }

  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch {
      // ignore inaccessible paths
    }
  }
  return process.platform === "win32" ? "codex.exe" : "codex";
}

const CODEX_BIN = resolveCodexBinary();
const NEEDS_WINDOWS_SHELL =
  process.platform === "win32" && /\.(cmd|bat)$/i.test(CODEX_BIN);

// ---------------------------------------------------------------------------
// Utility helpers
// ---------------------------------------------------------------------------
function nowIso() {
  return new Date().toISOString();
}

function shortTime(isoStr) {
  try {
    const d = new Date(isoStr);
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  } catch {
    return "00:00:00";
  }
}

function truncate(str, maxLen = 200) {
  if (str == null) return "";
  const s = String(str).replace(/\r?\n/g, " ").trim();
  if (s.length <= maxLen) return s;
  return `${s.slice(0, maxLen - 3)}...`;
}

function truncateBlock(str, maxChars) {
  if (str == null) return { text: "", truncated: false, total_chars: 0 };
  const s = String(str);
  if (s.length <= maxChars) {
    return { text: s, truncated: false, total_chars: s.length };
  }
  const omitted = s.length - maxChars;
  return {
    text: `${s.slice(0, maxChars)}\n...[truncated ${omitted} chars]`,
    truncated: true,
    total_chars: s.length,
  };
}

function capLinesByBudget(lines, perLineMax, totalMaxChars) {
  let truncated = false;
  const trimmed = lines.map((line) => {
    const s = String(line);
    if (s.length > perLineMax) {
      truncated = true;
      return `${s.slice(0, perLineMax - 3)}...`;
    }
    return s;
  });

  // Keep the most recent lines that fit within totalMaxChars
  const kept = [];
  let used = 0;
  for (let i = trimmed.length - 1; i >= 0; i -= 1) {
    const line = trimmed[i];
    const cost = line.length + 1;
    if (kept.length > 0 && used + cost > totalMaxChars) {
      truncated = true;
      break;
    }
    if (kept.length === 0 && cost > totalMaxChars) {
      kept.push(`${line.slice(0, Math.max(20, totalMaxChars - 3))}...`);
      truncated = true;
      break;
    }
    kept.push(line);
    used += cost;
  }
  kept.reverse();
  return { lines: kept, truncated };
}

function generateJobId(label) {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(
    now.getDate()
  )}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const rand = crypto.randomBytes(3).toString("hex");
  const slug = label
    ? String(label)
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 24)
    : "";
  return slug ? `${stamp}-${slug}-${rand}` : `${stamp}-${rand}`;
}

function isPidAlive(pid) {
  if (!pid || typeof pid !== "number") return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 10000,
      });
      return;
    } catch {
      // Fallback below
    }
  } else {
    // On macOS/Linux, child was spawned detached as its own process group leader
    try {
      process.kill(-pid, "SIGTERM");
      await new Promise((r) => setTimeout(r, 300));
      if (isPidAlive(pid)) {
        process.kill(-pid, "SIGKILL");
      }
      return;
    } catch {
      // Fallback below
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // Already exited
  }
}

async function getGitSummary(cwd) {
  if (!cwd || !fs.existsSync(cwd)) return null;
  try {
    const [{ stdout: statusOut }, { stdout: diffStatOut }] = await Promise.all([
      execFileAsync("git", ["status", "-s"], {
        cwd,
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      }),
      execFileAsync("git", ["diff", "--stat"], {
        cwd,
        windowsHide: true,
        timeout: 5000,
        maxBuffer: 1024 * 1024,
      }),
    ]);
    const allStatusLines = statusOut
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter(Boolean);
    const maxStatusLines = 30;
    const diffTrimmed = diffStatOut.trim();
    const diffCapped = truncateBlock(diffTrimmed, DEFAULT_MAX_DIFF_STAT_CHARS);
    return {
      status_lines: allStatusLines.slice(0, maxStatusLines),
      ...(allStatusLines.length > maxStatusLines
        ? {
            status_total_lines: allStatusLines.length,
            status_truncated: true,
          }
        : {}),
      diff_stat: diffCapped.text,
      ...(diffCapped.truncated ? { diff_stat_truncated: true } : {}),
    };
  } catch {
    return null;
  }
}

function formatDurationMs(ms) {
  if (ms == null || ms < 0) return "0s";
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return `${mins}m${rem}s`;
}

// ---------------------------------------------------------------------------
// Job Manager (in-memory active jobs + disk-persisted metadata & logs)
// ---------------------------------------------------------------------------
/** @type {Map<string, any>} */
const activeJobs = new Map();

function jobDirOf(jobId) {
  // Prevent path traversal
  const safeId = path.basename(String(jobId));
  return path.join(JOBS_ROOT, safeId);
}

function readMeta(jobId) {
  const metaPath = path.join(jobDirOf(jobId), "meta.json");
  if (!fs.existsSync(metaPath)) return null;
  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch {
    return null;
  }
}

function writeMeta(meta) {
  const dir = jobDirOf(meta.job_id);
  fs.mkdirSync(dir, { recursive: true });
  const metaPath = path.join(dir, "meta.json");
  const tmpPath = `${metaPath}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(meta, null, 2), "utf8");
  fs.renameSync(tmpPath, metaPath);
}

function appendLine(filePath, text) {
  fs.appendFileSync(filePath, `${text}\n`, "utf8");
}

function readTimeline(jobId) {
  const p = path.join(jobDirOf(jobId), "timeline.jsonl");
  if (!fs.existsSync(p)) return [];
  const raw = fs.readFileSync(p, "utf8");
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // ignore malformed line
    }
  }
  return out;
}

function reconcilePersistedJobsOnStartup() {
  let entries;
  try {
    entries = fs.readdirSync(JOBS_ROOT, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const meta = readMeta(entry.name);
    if (!meta) continue;
    if (meta.status === "running" && !isPidAlive(meta.pid)) {
      meta.status = "interrupted";
      meta.finished_at = meta.finished_at || nowIso();
      meta.current_activity = "Previous server session ended before job finished";
      try {
        writeMeta(meta);
      } catch {
        // ignore
      }
    }
  }
}

reconcilePersistedJobsOnStartup();

function appendTimeline(job, kind, summary, detail) {
  const entry = {
    seq: ++job.meta.stats.events,
    ts: nowIso(),
    kind,
    summary,
    ...(detail ? { detail } : {}),
  };
  appendLine(job.paths.timeline, JSON.stringify(entry));
  job.recentTimeline.push(entry);
  if (job.recentTimeline.length > 15) job.recentTimeline.shift();
  for (const listener of job.listeners) listener(entry);
}

/**
 * Parse a Codex `--json` event into zero or more human-readable timeline entries
 * and update job metadata in place.
 */
function processCodexEvent(job, event) {
  const meta = job.meta;
  const type = event?.type || "unknown";
  const pushTimeline = appendTimeline.bind(null, job);

  // Session / Thread ID discovery
  if (type === "thread.started" && event.thread_id) {
    meta.session_id = event.thread_id;
    meta.current_activity = "Session started";
    pushTimeline("SESSION", `Started session ${event.thread_id}`);
    return;
  }
  if (!meta.session_id && (event.thread_id || event.session_id)) {
    meta.session_id = event.thread_id || event.session_id;
  }

  if (type === "turn.started") {
    meta.stats.turns += 1;
    meta.current_activity = `Turn #${meta.stats.turns} running`;
    pushTimeline("TURN", `Turn #${meta.stats.turns} started`);
    return;
  }

  if (type === "turn.completed") {
    if (event.usage) {
      meta.usage = {
        input_tokens:
          (meta.usage?.input_tokens || 0) + (event.usage.input_tokens || 0),
        cached_input_tokens:
          (meta.usage?.cached_input_tokens || 0) +
          (event.usage.cached_input_tokens || 0),
        output_tokens:
          (meta.usage?.output_tokens || 0) + (event.usage.output_tokens || 0),
      };
    }
    meta.current_activity = `Turn #${meta.stats.turns} completed`;
    const u = event.usage
      ? ` (in=${event.usage.input_tokens || 0}, cached=${
          event.usage.cached_input_tokens || 0
        }, out=${event.usage.output_tokens || 0})`
      : "";
    pushTimeline("TURN_DONE", `Turn #${meta.stats.turns} completed${u}`);
    return;
  }

  if (type === "turn.failed") {
    const msg = event.error?.message || JSON.stringify(event.error || event);
    meta.error = msg;
    meta.current_activity = `Turn failed: ${truncate(msg, 120)}`;
    pushTimeline("ERROR", `Turn failed: ${truncate(msg, 240)}`);
    return;
  }

  if (type === "error") {
    const msg = event.message || event.error?.message || JSON.stringify(event);
    const isConfigWarning =
      typeof msg === "string" &&
      (msg.startsWith("Codex is ignoring ") || /deprecated setting/i.test(msg));
    if (isConfigWarning) {
      if (!meta.warnings.includes(msg)) {
        meta.warnings.push(msg);
        pushTimeline("WARN", truncate(msg, 240));
      }
    } else {
      meta.error = msg;
      meta.current_activity = `Error: ${truncate(msg, 120)}`;
      pushTimeline("ERROR", truncate(msg, 240));
    }
    return;
  }

  // Item lifecycle events (item.started / item.updated / item.completed)
  if (type.startsWith("item.") && event.item) {
    const item = event.item;
    const itemType = item.type || "item";
    const phase = type.slice(5); // started | updated | completed

    if (itemType === "command_execution") {
      const cmd = truncate(item.command || "", 160);
      if (phase === "started") {
        meta.stats.commands += 1;
        meta.current_activity = `Running command: ${cmd}`;
        pushTimeline("CMD_START", cmd);
      } else if (phase === "completed") {
        const exitCode =
          item.exit_code !== undefined ? `exit ${item.exit_code}` : item.status || "done";
        meta.current_activity = `Finished command (${exitCode}): ${truncate(cmd, 80)}`;
        const outPreview = item.aggregated_output
          ? truncate(item.aggregated_output, 240)
          : undefined;
        pushTimeline("CMD_DONE", `${cmd} -> ${exitCode}`, outPreview);
      }
      return;
    }

    if (itemType === "file_change") {
      const changes = Array.isArray(item.changes) ? item.changes : [];
      if (phase === "completed" || changes.length > 0) {
        for (const ch of changes) {
          const p = ch.path || ch.file || String(ch);
          const k = ch.kind || ch.action || "edit";
          if (!meta.files_touched.includes(p)) {
            meta.files_touched.push(p);
          }
          meta.stats.file_changes += 1;
          pushTimeline("FILE", `[${k}] ${p}`);
        }
        if (changes.length > 0) {
          meta.current_activity = `Modified ${changes.length} file(s): ${changes
            .map((c) => path.basename(c.path || String(c)))
            .slice(0, 4)
            .join(", ")}`;
        }
      }
      return;
    }

    if (itemType === "agent_message") {
      if (phase === "completed" && item.text) {
        meta.stats.messages += 1;
        meta.last_message_preview = truncate(item.text, 300);
        job.assistantMessages.push(item.text);
        meta.current_activity = `Message: ${truncate(item.text, 100)}`;
        pushTimeline("MESSAGE", truncate(item.text, 240));
      }
      return;
    }

    if (itemType === "reasoning") {
      if (phase === "completed" && item.text) {
        meta.current_activity = `Thinking: ${truncate(item.text, 100)}`;
        pushTimeline("THINK", truncate(item.text, 200));
      }
      return;
    }

    if (itemType === "mcp_tool_call") {
      const target = `${item.server || "mcp"}.${item.tool || "tool"}`;
      if (phase === "started") {
        meta.current_activity = `Calling MCP ${target}`;
        pushTimeline("MCP_START", target);
      } else if (phase === "completed") {
        pushTimeline("MCP_DONE", `${target} -> ${item.status || "done"}`);
      }
      return;
    }

    if (itemType === "web_search") {
      if (phase === "started" || phase === "completed") {
        const q = truncate(item.query || "", 120);
        meta.current_activity = `Web search: ${q}`;
        pushTimeline("SEARCH", q);
      }
      return;
    }

    if (itemType === "todo_list" && Array.isArray(item.items)) {
      const done = item.items.filter((t) => t.completed).length;
      const total = item.items.length;
      meta.current_activity = `Plan progress: ${done}/${total}`;
      pushTimeline("PLAN", `Todo list updated (${done}/${total} done)`);
      return;
    }

    if (itemType === "error") {
      const msg = item.message || JSON.stringify(item);
      const isConfigWarning =
        typeof msg === "string" &&
        (msg.startsWith("Codex is ignoring ") || /deprecated setting/i.test(msg));
      if (isConfigWarning) {
        if (!meta.warnings.includes(msg)) {
          meta.warnings.push(msg);
          pushTimeline("WARN", truncate(msg, 240));
        }
      } else {
        meta.error = msg;
        pushTimeline("ERROR", truncate(msg, 240));
      }
      return;
    }

    if (phase === "completed") {
      pushTimeline("ITEM", `${itemType} completed`);
    }
    return;
  }

  // Fallback for any other future event types
  pushTimeline("EVENT", `${type}`);
}

/**
 * Spawn a Codex CLI subprocess and attach streaming collectors.
 */
function spawnCodexJob({
  origin,
  mode,
  args,
  cwd,
  prompt,
  label,
  sandbox,
  model,
  reasoning_effort,
  parent_job_id,
  initial_session_id,
}) {
  if (!cwd || !fs.existsSync(cwd)) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }

  const jobId = generateJobId(label || mode);
  const dir = jobDirOf(jobId);
  fs.mkdirSync(dir, { recursive: true });

  const paths = {
    dir,
    meta: path.join(dir, "meta.json"),
    events: path.join(dir, "events.jsonl"),
    timeline: path.join(dir, "timeline.jsonl"),
    stderr: path.join(dir, "stderr.log"),
    lastMessage: path.join(dir, "last-message.md"),
  };

  // Inject -o <lastMessage> before any positional args if caller used placeholder
  const finalArgs = args.map((a) =>
    a === "__LAST_MESSAGE_PATH__" ? paths.lastMessage : a
  );

  const meta = {
    job_id: jobId,
    ...origin,
    coordinator_pid: COORDINATOR_PID,
    coordinator_started_at: COORDINATOR_STARTED_AT,
    workspace_name: path.basename(path.resolve(cwd)) || path.resolve(cwd),
    mode,
    label: label || null,
    status: "running",
    pid: null,
    cwd: path.resolve(cwd),
    sandbox: sandbox || null,
    model: model || null,
    reasoning_effort: reasoning_effort || null,
    parent_job_id: parent_job_id || null,
    session_id: initial_session_id || null,
    prompt_preview: prompt ? truncate(prompt, 240) : null,
    started_at: nowIso(),
    finished_at: null,
    exit_code: null,
    signal: null,
    error: null,
    warnings: [],
    current_activity: "Starting Codex...",
    last_message_preview: null,
    files_touched: [],
    usage: null,
    stats: {
      events: 0,
      turns: 0,
      commands: 0,
      file_changes: 0,
      messages: 0,
      stderr_lines: 0,
    },
    command: [CODEX_BIN, ...finalArgs],
    log_dir: dir,
  };

  let resolveDone;
  const donePromise = new Promise((r) => {
    resolveDone = r;
  });

  const job = {
    meta,
    paths,
    child: null,
    recentTimeline: [],
    listeners: new Set(),
    assistantMessages: [],
    donePromise,
    resolveDone,
    cancelRequested: false,
    metaDirty: false,
  };

  const child = spawn(CODEX_BIN, finalArgs, {
    cwd: meta.cwd,
    windowsHide: true,
    detached: process.platform !== "win32",
    shell: NEEDS_WINDOWS_SHELL,
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
    },
  });

  job.child = child;
  meta.pid = child.pid || null;
  writeMeta(meta);
  activeJobs.set(jobId, job);
  if (!meta.coordinator_name) setImmediate(() => lookupCoordinatorName(meta));

  // Write prompt to stdin if supplied, then close stdin so Codex begins
  try {
    if (prompt !== undefined && prompt !== null && prompt !== "") {
      child.stdin.write(String(prompt), "utf8");
    }
    child.stdin.end();
  } catch (err) {
    appendLine(paths.stderr, `[stdin write error] ${err.message}`);
  }

  // Periodic metadata flush while running (avoids excessive disk writes)
  const flushTimer = setInterval(() => {
    if (job.metaDirty) {
      job.metaDirty = false;
      try {
        writeMeta(meta);
      } catch {
        // ignore
      }
    }
  }, 1000);
  flushTimer.unref();

  const marker = path.join(dir, "cancel.requested");
  const cancelTimer = setInterval(() => {
    if (job.cancelRequested || !fs.existsSync(marker)) return;
    job.cancelRequested = true;
    try { fs.unlinkSync(marker); } catch {}
    try {
      appendTimeline(job, "CANCEL", "Cancellation requested externally");
    } catch (err) {
      meta.warnings.push(`Cannot log cancellation: ${err.message}`);
    }
    void killProcessTree(meta.pid);
  }, 500);
  cancelTimer.unref();

  // Stream stdout (JSONL events)
  const rlOut = readline.createInterface({
    input: child.stdout,
    crlfDelay: Infinity,
  });
  rlOut.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    appendLine(paths.events, trimmed);
    try {
      const event = JSON.parse(trimmed);
      processCodexEvent(job, event);
    } catch {
      // Non-JSON line on stdout; still record in timeline
      appendTimeline(job, "STDOUT", truncate(trimmed, 240));
    }
    job.metaDirty = true;
  });

  // Stream stderr
  const rlErr = readline.createInterface({
    input: child.stderr,
    crlfDelay: Infinity,
  });
  rlErr.on("line", (line) => {
    meta.stats.stderr_lines += 1;
    appendLine(paths.stderr, `[${nowIso()}] ${line}`);
    job.metaDirty = true;
  });

  const finalize = (exitCode, signal, spawnErr) => {
    clearInterval(flushTimer);
    clearInterval(cancelTimer);
    if (meta.finished_at) return; // already finalized

    if (!job.cancelRequested && fs.existsSync(marker)) {
      job.cancelRequested = true;
      try { fs.unlinkSync(marker); } catch {}
    }

    meta.finished_at = nowIso();
    meta.exit_code = exitCode;
    meta.signal = signal || null;

    if (spawnErr) {
      meta.status = "failed";
      meta.error = `Failed to spawn codex: ${spawnErr.message}`;
      meta.current_activity = meta.error;
    } else if (job.cancelRequested) {
      meta.status = "cancelled";
      meta.current_activity = "Cancelled by user";
    } else if (exitCode === 0) {
      meta.status = "completed";
      if (meta.error) {
        if (!meta.warnings.includes(meta.error)) {
          meta.warnings.push(meta.error);
        }
        meta.error = null;
      }
      meta.current_activity = "Completed";
    } else {
      meta.status = "failed";
      if (!meta.error) {
        meta.error = `Codex exited with code ${exitCode}${
          signal ? ` (signal ${signal})` : ""
        }`;
      }
      meta.current_activity = meta.error;
    }

    // Grab final message preview from -o file if available
    if (fs.existsSync(paths.lastMessage)) {
      try {
        const text = fs.readFileSync(paths.lastMessage, "utf8").trim();
        if (text) {
          meta.last_message_preview = truncate(text, 300);
        }
      } catch {
        // ignore
      }
    }

    try {
      writeMeta(meta);
    } catch {
      // ignore
    }
    job.resolveDone(meta);
  };

  child.on("error", (err) => finalize(-1, null, err));
  child.on("close", (code, signal) => finalize(code, signal, null));

  return job;
}

// ---------------------------------------------------------------------------
// Tool Implementations
// ---------------------------------------------------------------------------
function buildCommonOptions({ model, reasoning_effort, worktree, skip_git_repo_check, add_dirs }) {
  const opts = [];
  if (model) {
    opts.push("-m", String(model));
  }
  if (reasoning_effort) {
    opts.push("-c", `model_reasoning_effort="${String(reasoning_effort)}"`);
  }
  if (worktree) {
    opts.push("--worktree");
  }
  if (skip_git_repo_check) {
    opts.push("--skip-git-repo-check");
  }
  if (Array.isArray(add_dirs)) {
    for (const d of add_dirs) {
      if (d) opts.push("--add-dir", String(d));
    }
  }
  return opts;
}

async function getCodexVersion() {
  try {
    const { stdout } = await execFileAsync(CODEX_BIN, ["--version"], {
      windowsHide: true,
      shell: NEEDS_WINDOWS_SHELL,
      timeout: 5000,
    });
    return stdout.trim();
  } catch {
    return null;
  }
}

function parseCodexConfigSummary(configPath) {
  const result = {
    path: configPath,
    exists: false,
    default_model: null,
    default_reasoning_effort: null,
    profiles: [],
  };
  if (!fs.existsSync(configPath)) return result;
  result.exists = true;
  try {
    const raw = fs.readFileSync(configPath, "utf8");
    let currentSection = "";
    for (const line of raw.split(/\r?\n/)) {
      const stripped = line.replace(/#.*$/, "").trim();
      if (!stripped) continue;
      const secMatch = stripped.match(/^\[([^\]]+)\]$/);
      if (secMatch) {
        currentSection = secMatch[1].trim();
        const profMatch = currentSection.match(/^profiles\.(.+)$/);
        if (profMatch) {
          result.profiles.push(profMatch[1].replace(/^["']|["']$/g, ""));
        }
        continue;
      }
      if (currentSection === "") {
        const mModel = stripped.match(/^model\s*=\s*["']([^"']+)["']/);
        if (mModel) result.default_model = mModel[1];
        const mEffort = stripped.match(
          /^model_reasoning_effort\s*=\s*["']([^"']+)["']/
        );
        if (mEffort) result.default_reasoning_effort = mEffort[1];
      }
    }
  } catch {
    // ignore parse errors
  }
  return result;
}

async function handleCodexModels(args) {
  const codexHome =
    process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const configPath = path.join(codexHome, "config.toml");
  const cachePath = path.join(codexHome, "models_cache.json");
  const includeHidden = Boolean(args?.include_hidden);

  const [cliVersion, config] = await Promise.all([
    getCodexVersion(),
    Promise.resolve(parseCodexConfigSummary(configPath)),
  ]);

  let cacheInfo = {
    path: cachePath,
    exists: false,
    fetched_at: null,
    client_version: null,
  };
  let models = [];

  if (fs.existsSync(cachePath)) {
    cacheInfo.exists = true;
    try {
      const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
      cacheInfo.fetched_at = parsed.fetched_at || null;
      cacheInfo.client_version = parsed.client_version || null;
      const rawModels = Array.isArray(parsed.models)
        ? parsed.models
        : Array.isArray(parsed)
        ? parsed
        : [];
      models = rawModels
        .filter((m) => includeHidden || m.visibility !== "hide")
        .sort((a, b) => (a.priority ?? 999) - (b.priority ?? 999))
        .map((m) => ({
          slug: m.slug || m.id || m.model,
          display_name: m.display_name || m.slug,
          description: m.description || null,
          visibility: m.visibility || "list",
          priority: m.priority ?? null,
          default_reasoning_level: m.default_reasoning_level || null,
          supported_reasoning_levels: Array.isArray(m.supported_reasoning_levels)
            ? m.supported_reasoning_levels.map((r) =>
                typeof r === "string" ? r : r.effort
              )
            : [],
          context_window: m.context_window || m.max_context_window || null,
        }));
    } catch (err) {
      cacheInfo.error = err.message;
    }
  }

  return {
    codex_bin: CODEX_BIN,
    cli_version: cliVersion,
    config,
    models_cache: cacheInfo,
    models_count: models.length,
    models,
    guidance:
      "Omit `model` and `reasoning_effort` in codex_start/codex_review/codex_resume to automatically inherit the user's Codex default config. Pass a `slug` from `models` only when explicitly overriding.",
  };
}

async function handleCodexStart(args) {
  const prompt = args?.prompt;
  const cwd = args?.cwd;
  if (!prompt || !String(prompt).trim()) {
    throw new Error("`prompt` is required.");
  }
  if (!cwd) {
    throw new Error("`cwd` (absolute workspace path) is required.");
  }

  const sandbox = args.sandbox || "workspace-write";
  const allowedSandboxes = new Set([
    "read-only",
    "workspace-write",
    "danger-full-access",
  ]);
  if (!allowedSandboxes.has(sandbox)) {
    throw new Error(
      `Invalid sandbox "${sandbox}". Must be one of: read-only, workspace-write, danger-full-access.`
    );
  }

  const cliArgs = [
    "exec",
    "--json",
    "--color",
    "never",
    "-C",
    path.resolve(cwd),
    "-s",
    sandbox,
    "-o",
    "__LAST_MESSAGE_PATH__",
    ...buildCommonOptions(args),
    "-",
  ];

  const job = spawnCodexJob({
    origin: coordinator(args),
    mode: "exec",
    args: cliArgs,
    cwd,
    prompt,
    label: args.label,
    sandbox,
    model: args.model,
    reasoning_effort: args.reasoning_effort,
  });

  return {
    job_id: job.meta.job_id,
    status: job.meta.status,
    pid: job.meta.pid,
    cwd: job.meta.cwd,
    ...jobOrigin(job.meta),
    sandbox: job.meta.sandbox,
    label: job.meta.label,
    started_at: job.meta.started_at,
    log_dir: job.meta.log_dir,
    hint: "Use codex_status or codex_logs to check live progress, codex_result to retrieve final output, or codex_cancel to stop.",
  };
}

async function handleCodexReview(args) {
  const cwd = args?.cwd;
  if (!cwd) {
    throw new Error("`cwd` (absolute workspace path) is required.");
  }

  const scope = args.scope || "uncommitted";
  const cliArgs = [
    "exec",
    "review",
    "--json",
    "-o",
    "__LAST_MESSAGE_PATH__",
    ...buildCommonOptions({
      model: args.model,
      reasoning_effort: args.reasoning_effort,
      worktree: args.worktree,
      skip_git_repo_check: args.skip_git_repo_check,
    }),
  ];

  const hasCustomPrompt = Boolean(args.prompt && String(args.prompt).trim());

  if (scope === "uncommitted") {
    cliArgs.push("--uncommitted");
  } else if (scope === "base") {
    if (!args.base) throw new Error("`base` branch is required when scope='base'.");
    cliArgs.push("--base", String(args.base));
  } else if (scope === "commit") {
    if (!args.commit) throw new Error("`commit` SHA is required when scope='commit'.");
    cliArgs.push("--commit", String(args.commit));
  } else if (scope !== "custom") {
    throw new Error(
      `Invalid scope "${scope}". Must be one of: uncommitted, base, commit, custom.`
    );
  }

  // Note: Codex review does not allow combining --uncommitted/--base/--commit with a prompt
  // in some CLI versions; only pass `-` when scope === "custom" (or prompt provided without scope flag).
  let stdinPrompt = null;
  if (hasCustomPrompt) {
    if (scope === "custom") {
      cliArgs.push("-");
      stdinPrompt = args.prompt;
    } else {
      // Fallback: run read-only exec with review instructions if user supplied custom focus + scope
      const scopedHint =
        scope === "uncommitted"
          ? "Review uncommitted git changes (staged, unstaged, untracked)."
          : scope === "base"
          ? `Review git diff against base branch '${args.base}'.`
          : `Review git commit '${args.commit}'.`;
      const combinedPrompt = `${scopedHint}\n\nAdditional review instructions:\n${args.prompt}`;
      return handleCodexStart({
        ...coordinator(args),
        prompt: combinedPrompt,
        cwd,
        sandbox: "read-only",
        model: args.model,
        reasoning_effort: args.reasoning_effort,
        skip_git_repo_check: args.skip_git_repo_check,
        label: args.label || `review-${scope}`,
      });
    }
  }

  const job = spawnCodexJob({
    origin: coordinator(args),
    mode: "review",
    args: cliArgs,
    cwd,
    prompt: stdinPrompt,
    label: args.label || `review-${scope}`,
    sandbox: "read-only",
    model: args.model,
    reasoning_effort: args.reasoning_effort,
  });

  return {
    job_id: job.meta.job_id,
    status: job.meta.status,
    pid: job.meta.pid,
    cwd: job.meta.cwd,
    ...jobOrigin(job.meta),
    scope,
    started_at: job.meta.started_at,
    log_dir: job.meta.log_dir,
  };
}

async function handleCodexResume(args) {
  const prompt = args?.prompt;
  if (!prompt || !String(prompt).trim()) {
    throw new Error("`prompt` is required to resume a session.");
  }

  let sessionId = args.session_id || null;
  let cwd = args.cwd || null;
  let parentJobId = args.job_id || null;
  let prevMeta = null;

  if (parentJobId) {
    const active = activeJobs.get(parentJobId);
    prevMeta = active ? active.meta : readMeta(parentJobId);
    if (!prevMeta) {
      throw new Error(`Job not found: ${parentJobId}`);
    }
    if (prevMeta.status === "running") {
      throw new Error(
        `Job ${parentJobId} is still running. Wait for it to finish or cancel it before resuming.`
      );
    }
    sessionId = sessionId || prevMeta.session_id;
    cwd = cwd || prevMeta.cwd;
  }

  if (!sessionId) {
    throw new Error(
      "Could not determine Codex `session_id` (neither passed explicitly nor captured from parent job)."
    );
  }
  if (!cwd) {
    throw new Error("`cwd` is required when resuming by raw `session_id`.");
  }

  const cliArgs = [
    "exec",
    "resume",
    "--json",
    "-o",
    "__LAST_MESSAGE_PATH__",
    ...buildCommonOptions({
      model: args.model,
      reasoning_effort: args.reasoning_effort,
      worktree: args.worktree,
      skip_git_repo_check: args.skip_git_repo_check,
    }),
    String(sessionId),
    "-",
  ];

  const job = spawnCodexJob({
    origin: coordinator(args, prevMeta),
    mode: "resume",
    args: cliArgs,
    cwd,
    prompt,
    label: args.label || (prevMeta?.label ? `${prevMeta.label}-cont` : "resume"),
    sandbox: prevMeta?.sandbox || null,
    model: args.model || prevMeta?.model || null,
    reasoning_effort: args.reasoning_effort || prevMeta?.reasoning_effort || null,
    parent_job_id: parentJobId,
    initial_session_id: sessionId,
  });

  return {
    job_id: job.meta.job_id,
    parent_job_id: parentJobId,
    session_id: sessionId,
    status: job.meta.status,
    pid: job.meta.pid,
    cwd: job.meta.cwd,
    ...jobOrigin(job.meta),
    started_at: job.meta.started_at,
    log_dir: job.meta.log_dir,
  };
}

async function handleCodexStatus(args) {
  const jobId = args?.job_id;

  // Single job detailed status
  if (jobId) {
    const active = activeJobs.get(jobId);
    const meta = active ? active.meta : readMeta(jobId);
    if (!meta) {
      throw new Error(`Job not found: ${jobId}`);
    }

    const startMs = Date.parse(meta.started_at);
    const endMs = meta.finished_at ? Date.parse(meta.finished_at) : Date.now();
    const recent = active
      ? active.recentTimeline.slice(-6)
      : readTimeline(jobId).slice(-6);

    // Default false to keep status checks lean and prevent repeated diff bloat in context
    const includeGit = args.include_git_diff_stat === true;
    const git = includeGit ? await getGitSummary(meta.cwd) : null;
    const touched = Array.isArray(meta.files_touched) ? meta.files_touched : [];

    return {
      job_id: meta.job_id,
      ...jobOrigin(meta),
      label: meta.label,
      mode: meta.mode,
      status: meta.status,
      pid: meta.pid,
      pid_alive: meta.status === "running" ? isPidAlive(meta.pid) : false,
      session_id: meta.session_id,
      cwd: meta.cwd,
      sandbox: meta.sandbox,
      started_at: meta.started_at,
      finished_at: meta.finished_at,
      elapsed: formatDurationMs(endMs - startMs),
      exit_code: meta.exit_code,
      current_activity: meta.current_activity,
      error: meta.error,
      warnings: meta.warnings || [],
      stats: meta.stats,
      usage: meta.usage,
      files_touched: touched.slice(0, 30),
      ...(touched.length > 30 ? { files_touched_total: touched.length } : {}),
      recent_steps: recent.map(
        (e) => `[${shortTime(e.ts)}] ${e.kind}: ${e.summary}`
      ),
      last_message_preview: meta.last_message_preview,
      ...(git ? { git_summary: git } : {}),
    };
  }

  // Dashboard list of recent jobs
  const limit = Math.max(1, Math.min(Number(args?.limit || 10), 50));
  const seen = new Map();

  // Read persisted jobs
  try {
    for (const entry of fs.readdirSync(JOBS_ROOT, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const m = readMeta(entry.name);
      if (m) seen.set(m.job_id, m);
    }
  } catch {
    // ignore
  }

  // Overlay live in-memory jobs
  for (const [id, j] of activeJobs.entries()) {
    seen.set(id, j.meta);
  }

  const sorted = [...seen.values()]
    .sort((a, b) => Date.parse(b.started_at || 0) - Date.parse(a.started_at || 0))
    .slice(0, limit);

  return {
    codex_bin: CODEX_BIN,
    jobs_dir: JOBS_ROOT,
    total_shown: sorted.length,
    running_count: sorted.filter((j) => j.status === "running").length,
    jobs: sorted.map((m) => {
      const startMs = Date.parse(m.started_at);
      const endMs = m.finished_at ? Date.parse(m.finished_at) : Date.now();
      return {
        job_id: m.job_id,
        ...jobOrigin(m),
        label: m.label,
        mode: m.mode,
        status: m.status,
        elapsed: formatDurationMs(endMs - startMs),
        session_id: m.session_id,
        cwd: m.cwd,
        current_activity: m.current_activity,
        commands: m.stats?.commands || 0,
        files_touched_count: m.files_touched?.length || 0,
      };
    }),
  };
}

async function handleCodexLogs(args) {
  const jobId = args?.job_id;
  if (!jobId) throw new Error("`job_id` is required.");

  const dir = jobDirOf(jobId);
  const meta = activeJobs.get(jobId)?.meta || readMeta(jobId);
  if (!meta) throw new Error(`Job not found: ${jobId}`);

  const mode = args.mode || "timeline";
  const tail = Math.max(1, Math.min(Number(args.tail || 30), 200));
  const offset = args.offset != null ? Math.max(0, Number(args.offset)) : null;
  const maxChars = Math.max(
    500,
    Math.min(Number(args.max_chars || DEFAULT_MAX_LOG_CHARS), MAX_LOG_CHARS_LIMIT)
  );

  if (mode === "timeline") {
    const entries = readTimeline(jobId);
    const slice =
      offset != null
        ? entries.slice(offset, offset + tail)
        : entries.slice(-tail);
    const formatted = slice.map((e) => {
      const base = `#${e.seq} [${shortTime(e.ts)}] ${e.kind}: ${e.summary}`;
      return e.detail ? `${base}\n    > ${e.detail}` : base;
    });
    const capped = capLinesByBudget(formatted, 600, maxChars);
    return {
      job_id: jobId,
      status: meta.status,
      mode: "timeline",
      total_entries: entries.length,
      returned: capped.lines.length,
      ...(capped.truncated
        ? { truncated: true, log_file: path.join(dir, "timeline.jsonl") }
        : {}),
      lines: capped.lines,
    };
  }

  const targetFile =
    mode === "raw"
      ? path.join(dir, "events.jsonl")
      : mode === "stderr"
      ? path.join(dir, "stderr.log")
      : null;

  if (!targetFile) {
    throw new Error(`Invalid mode "${mode}". Must be: timeline, raw, stderr.`);
  }

  if (!fs.existsSync(targetFile)) {
    return {
      job_id: jobId,
      status: meta.status,
      mode,
      total_lines: 0,
      returned: 0,
      lines: [],
    };
  }

  const allLines = fs
    .readFileSync(targetFile, "utf8")
    .split(/\r?\n/)
    .filter((l) => l.length > 0);
  const slice =
    offset != null
      ? allLines.slice(offset, offset + tail)
      : allLines.slice(-tail);
  const perLineMax = mode === "raw" ? 600 : 500;
  const capped = capLinesByBudget(slice, perLineMax, maxChars);

  return {
    job_id: jobId,
    status: meta.status,
    mode,
    total_lines: allLines.length,
    returned: capped.lines.length,
    ...(capped.truncated ? { truncated: true, log_file: targetFile } : {}),
    lines: capped.lines,
  };
}

async function handleCodexResult(args, progressToken) {
  const jobId = args?.job_id;
  if (!jobId) throw new Error("`job_id` is required.");

  const waitSeconds = Math.max(0, Math.min(Number(args.wait_seconds || 0), 120));
  const active = activeJobs.get(jobId);

  if (active && active.meta.status === "running" && waitSeconds > 0) {
    const notify = (entry) => sendJson({
      jsonrpc: "2.0",
      method: "notifications/progress",
      params: {
        progressToken,
        progress: entry.seq,
        message: `[${entry.kind}] ${entry.summary}`,
      },
    });
    let timer;
    if (progressToken != null) active.listeners.add(notify);
    try {
      await Promise.race([
        active.donePromise,
        new Promise((resolve) => { timer = setTimeout(resolve, waitSeconds * 1000); }),
      ]);
    } finally {
      clearTimeout(timer);
      active.listeners.delete(notify);
    }
  }

  const meta = active ? active.meta : readMeta(jobId);
  if (!meta) throw new Error(`Job not found: ${jobId}`);

  const maxMessageChars = Math.max(
    500,
    Math.min(
      Number(args.max_message_chars || DEFAULT_MAX_RESULT_CHARS),
      MAX_RESULT_CHARS_LIMIT
    )
  );
  const dir = jobDirOf(jobId);
  const lastMsgPath = path.join(dir, "last-message.md");
  let finalMessageRaw = "";
  if (fs.existsSync(lastMsgPath)) {
    finalMessageRaw = fs.readFileSync(lastMsgPath, "utf8").trim();
  }
  if (!finalMessageRaw && active?.assistantMessages?.length) {
    finalMessageRaw = active.assistantMessages.join("\n\n").trim();
  }
  const msgCapped = truncateBlock(finalMessageRaw, maxMessageChars);

  let stderrCapped = null;
  const stderrPath = path.join(dir, "stderr.log");
  if (meta.status === "failed" && fs.existsSync(stderrPath)) {
    const lines = fs
      .readFileSync(stderrPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean);
    stderrCapped = truncateBlock(
      lines.slice(-20).join("\n"),
      DEFAULT_MAX_STDERR_CHARS
    );
  }

  const startMs = Date.parse(meta.started_at);
  const endMs = meta.finished_at ? Date.parse(meta.finished_at) : Date.now();
  const includeGit = args.include_git_diff_stat !== false;
  const git = includeGit ? await getGitSummary(meta.cwd) : null;
  const touched = Array.isArray(meta.files_touched) ? meta.files_touched : [];

  return {
    job_id: meta.job_id,
    label: meta.label,
    status: meta.status,
    session_id: meta.session_id,
    cwd: meta.cwd,
    elapsed: formatDurationMs(endMs - startMs),
    exit_code: meta.exit_code,
    error: meta.error,
    warnings: meta.warnings || [],
    usage: meta.usage,
    stats: meta.stats,
    files_touched: touched.slice(0, 40),
    ...(touched.length > 40 ? { files_touched_total: touched.length } : {}),
    final_message: msgCapped.text || null,
    ...(msgCapped.truncated
      ? {
          final_message_truncated: true,
          final_message_total_chars: msgCapped.total_chars,
          final_message_file: fs.existsSync(lastMsgPath) ? lastMsgPath : null,
        }
      : {}),
    ...(stderrCapped && stderrCapped.text
      ? {
          stderr_tail: stderrCapped.text,
          ...(stderrCapped.truncated ? { stderr_file: stderrPath } : {}),
        }
      : {}),
    ...(git ? { git_summary: git } : {}),
    ...(meta.status === "running"
      ? {
          note: "Job is still running. Call codex_status / codex_logs, or codex_result again with wait_seconds.",
        }
      : {}),
  };
}

async function handleCodexCancel(args) {
  const jobId = args?.job_id;
  if (!jobId) throw new Error("`job_id` is required.");

  const active = activeJobs.get(jobId);
  const meta = active ? active.meta : readMeta(jobId);
  if (!meta) throw new Error(`Job not found: ${jobId}`);

  if (meta.status !== "running") {
    return {
      job_id: jobId,
      status: meta.status,
      cancelled: false,
      message: `Job is not running (current status: ${meta.status}).`,
    };
  }

  if (active) {
    active.cancelRequested = true;
  }
  await killProcessTree(meta.pid);

  if (active) {
    await Promise.race([
      active.donePromise,
      new Promise((r) => setTimeout(r, 3000)),
    ]);
  } else {
    meta.status = "cancelled";
    meta.finished_at = nowIso();
    meta.current_activity = "Cancelled by user";
    writeMeta(meta);
  }

  return {
    job_id: jobId,
    status: meta.status,
    cancelled: true,
    pid: meta.pid,
  };
}

// ---------------------------------------------------------------------------
// Tool Definitions (MCP tools/list schema)
// ---------------------------------------------------------------------------
const TOOLS = [
  {
    name: "codex_models",
    description:
      "Dynamically inspect the local Codex CLI version, the user's default model/reasoning effort in `~/.codex/config.toml`, and the live list of available models + supported reasoning efforts from `~/.codex/models_cache.json`. Always call this before overriding `model` or `reasoning_effort` instead of guessing model names.",
    inputSchema: {
      type: "object",
      properties: {
        include_hidden: {
          type: "boolean",
          default: false,
          description: "Include models marked visibility='hide' in the cache.",
        },
      },
    },
  },
  {
    name: "codex_start",
    description:
      "Start an asynchronous local OpenAI Codex CLI task (`codex exec --json`). Returns immediately with a `job_id` so the coordinator can continue working and check progress via `codex_status` / `codex_logs` / `codex_result`.",
    inputSchema: {
      type: "object",
      properties: {
        ...coordinatorProperties,
        prompt: {
          type: "string",
          description:
            "Detailed instructions for Codex (passed safely via stdin; supports multi-line and UTF-8).",
        },
        cwd: {
          type: "string",
          description: "Absolute path to the target project/workspace directory.",
        },
        sandbox: {
          type: "string",
          enum: ["read-only", "workspace-write", "danger-full-access"],
          default: "workspace-write",
          description:
            "Codex sandbox mode. Use 'read-only' for analysis/review and 'workspace-write' for coding tasks.",
        },
        model: {
          type: "string",
          description: "Optional model override (omit to use Codex default config).",
        },
        reasoning_effort: {
          type: "string",
          description:
            "Optional model reasoning effort override (e.g. low, medium, high, xhigh, max, ultra; check `codex_models` for what each model supports). Omit to inherit Codex default.",
        },
        worktree: {
          type: "boolean",
          default: false,
          description: "If true, isolate Codex changes in a managed Git worktree.",
        },
        skip_git_repo_check: {
          type: "boolean",
          default: false,
          description: "Allow running Codex outside a Git repository.",
        },
        add_dirs: {
          type: "array",
          items: { type: "string" },
          description: "Additional writable directories alongside cwd.",
        },
        label: {
          type: "string",
          description: "Short human-friendly task label (e.g. 'fix-auth-bug').",
        },
      },
      required: ["prompt", "cwd"],
    },
  },
  {
    name: "codex_review",
    description:
      "Start an asynchronous local Codex code review (`codex exec review`) against uncommitted changes, a base branch, a specific commit, or custom instructions.",
    inputSchema: {
      type: "object",
      properties: {
        ...coordinatorProperties,
        cwd: {
          type: "string",
          description: "Absolute path to the Git repository.",
        },
        scope: {
          type: "string",
          enum: ["uncommitted", "base", "commit", "custom"],
          default: "uncommitted",
          description: "What to review.",
        },
        base: {
          type: "string",
          description: "Base branch name (required when scope='base').",
        },
        commit: {
          type: "string",
          description: "Commit SHA (required when scope='commit').",
        },
        prompt: {
          type: "string",
          description: "Optional custom review focus or checklist.",
        },
        model: { type: "string" },
        reasoning_effort: {
          type: "string",
          description:
            "Optional reasoning effort override (call `codex_models` to see supported levels).",
        },
        label: { type: "string" },
      },
      required: ["cwd"],
    },
  },
  {
    name: "codex_resume",
    description:
      "Continue a finished Codex job/session (`codex exec resume`) with follow-up instructions (e.g. fix review comments, add tests, iterate).",
    inputSchema: {
      type: "object",
      properties: {
        ...coordinatorProperties,
        job_id: {
          type: "string",
          description:
            "Previous `job_id` from codex_start/codex_review/codex_resume (automatically resolves session_id and cwd).",
        },
        session_id: {
          type: "string",
          description: "Explicit Codex session UUID (optional if job_id is given).",
        },
        prompt: {
          type: "string",
          description: "Follow-up instructions for Codex.",
        },
        cwd: {
          type: "string",
          description: "Workspace directory (defaults to previous job's cwd).",
        },
        model: { type: "string" },
        reasoning_effort: {
          type: "string",
          description:
            "Optional reasoning effort override (call `codex_models` to see supported levels).",
        },
        label: { type: "string" },
      },
      required: ["prompt"],
    },
  },
  {
    name: "codex_status",
    description:
      "Check live working status of a specific Codex job (current activity, recent steps, files touched, git diff summary, token usage) or list recent jobs if `job_id` is omitted.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Job ID to inspect. Omit to list recent jobs.",
        },
        limit: {
          type: "number",
          default: 10,
          description: "Max jobs to list when job_id is omitted (1-50).",
        },
        include_git_diff_stat: {
          type: "boolean",
          default: false,
          description:
            "Include capped `git status -s` and `git diff --stat` when inspecting a single job (default false to keep status responses lightweight).",
        },
      },
    },
  },
  {
    name: "codex_logs",
    description:
      "Read human-readable execution timeline, raw Codex JSONL events, or stderr logs for a Codex job.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Target job ID.",
        },
        mode: {
          type: "string",
          enum: ["timeline", "raw", "stderr"],
          default: "timeline",
          description: "'timeline' for concise human-readable steps, 'raw' for JSONL, 'stderr' for diagnostics.",
        },
        tail: {
          type: "number",
          default: 30,
          description: "Number of recent lines/events to return (1-200).",
        },
        offset: {
          type: "number",
          description: "Optional 0-based start index instead of tailing from the end.",
        },
        max_chars: {
          type: "number",
          default: 6000,
          description:
            "Hard character budget for returned log output (500-20000). Truncated responses include `log_file` for selective disk reading.",
        },
      },
      required: ["job_id"],
    },
  },
  {
    name: "codex_result",
    description:
      "Retrieve the full final message, exit code, token usage, and git diff summary of a Codex job. Optionally waits up to `wait_seconds` (max 120) if the job is still running.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Target job ID.",
        },
        wait_seconds: {
          type: "number",
          default: 0,
          description: "Seconds to wait for job completion before returning (0-120).",
        },
        include_git_diff_stat: {
          type: "boolean",
          default: true,
          description: "Include capped `git status -s` and `git diff --stat` in the response.",
        },
        max_message_chars: {
          type: "number",
          default: 6000,
          description:
            "Hard character budget for `final_message` (500-30000). When exceeded, `final_message_file` points to the complete output on disk.",
        },
      },
      required: ["job_id"],
    },
  },
  {
    name: "codex_cancel",
    description:
      "Cancel a running Codex job and terminate its entire process tree cleanly.",
    inputSchema: {
      type: "object",
      properties: {
        job_id: {
          type: "string",
          description: "Running job ID to terminate.",
        },
      },
      required: ["job_id"],
    },
  },
];

const TOOL_HANDLERS = {
  codex_models: handleCodexModels,
  codex_start: handleCodexStart,
  codex_review: handleCodexReview,
  codex_resume: handleCodexResume,
  codex_status: handleCodexStatus,
  codex_logs: handleCodexLogs,
  codex_result: handleCodexResult,
  codex_cancel: handleCodexCancel,
};

// ---------------------------------------------------------------------------
// JSON-RPC 2.0 over stdio (newline-delimited JSON)
// ---------------------------------------------------------------------------
function sendJson(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function sendResult(id, result) {
  sendJson({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  sendJson({
    jsonrpc: "2.0",
    id,
    error: {
      code,
      message,
      ...(data !== undefined ? { data } : {}),
    },
  });
}

async function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    if (method === "initialize") {
      const requestedVersion = params?.protocolVersion;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : "2025-03-26";
      sendResult(id, {
        protocolVersion,
        capabilities: {
          tools: {},
        },
        serverInfo: {
          name: SERVER_NAME,
          version: SERVER_VERSION,
        },
      });
      return;
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return;
    }

    if (method === "ping") {
      if (!isNotification) sendResult(id, {});
      return;
    }

    if (method === "tools/list") {
      sendResult(id, { tools: TOOLS });
      return;
    }

    if (method === "resources/list") {
      sendResult(id, { resources: [] });
      return;
    }

    if (method === "prompts/list") {
      sendResult(id, { prompts: [] });
      return;
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const handler = TOOL_HANDLERS[toolName];
      if (!handler) {
        sendError(id, -32602, `Unknown tool: ${toolName}`);
        return;
      }
      try {
        const result = await handler(toolArgs, params?._meta?.progressToken);
        sendResult(id, {
          content: [
            {
              type: "text",
              text: JSON.stringify(result),
            },
          ],
        });
      } catch (toolErr) {
        sendResult(id, {
          isError: true,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                error: toolErr?.message || String(toolErr),
              }),
            },
          ],
        });
      }
      return;
    }

    if (!isNotification) {
      sendError(id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    if (!isNotification) {
      sendError(id, -32603, err?.message || "Internal error");
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

let pendingRequests = 0;
let stdinClosed = false;

function maybeExitAfterStdinClose() {
  if (stdinClosed && pendingRequests === 0) {
    cleanupOnExit();
    process.exit(0);
  }
}

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const msg = JSON.parse(trimmed);
    pendingRequests += 1;
    Promise.resolve(handleMessage(msg)).finally(() => {
      pendingRequests -= 1;
      maybeExitAfterStdinClose();
    });
  } catch (err) {
    sendError(null, -32700, `Parse error: ${err.message}`);
  }
});

rl.on("close", () => {
  stdinClosed = true;
  maybeExitAfterStdinClose();
});

// Clean up active child processes on exit
function cleanupOnExit() {
  for (const job of activeJobs.values()) {
    if (job.meta.status === "running" && job.meta.pid) {
      try {
        job.cancelRequested = true;
        if (process.platform === "win32") {
          spawn("taskkill", ["/PID", String(job.meta.pid), "/T", "/F"], {
            windowsHide: true,
            detached: true,
            stdio: "ignore",
          }).unref();
        } else {
          try {
            process.kill(-job.meta.pid, "SIGTERM");
          } catch {
            process.kill(job.meta.pid, "SIGTERM");
          }
        }
      } catch {
        // ignore
      }
    }
  }
}

process.on("SIGINT", () => {
  cleanupOnExit();
  process.exit(0);
});
process.on("SIGTERM", () => {
  cleanupOnExit();
  process.exit(0);
});
