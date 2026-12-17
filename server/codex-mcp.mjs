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
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";
import {
  resolveSafeJobDir, isPidAlive, readJsonSafe, writeJsonAtomic, withJobLock,
  cancel, steer, steerAck, queue, queuedItems,
} from "./control-protocol.mjs";
import { pruneOldThreads } from "./retention.mjs";

import { walkThreadChain, summarizeInterventions, checkResumeGuard, isUserStop } from "./thread-chain.mjs";

const execFileAsync = promisify(execFile);

const SERVER_NAME = "codex-worker";
const SERVER_VERSION = "1.6.0";
const COORDINATOR_STARTED_AT = nowIso();
const COORDINATOR_PID = process.ppid || process.pid;
const COORDINATOR_ID = (
  process.env.ANTIGRAVITY_CONVERSATION_ID?.trim() ||
  process.env.AGY_CONVERSATION_ID?.trim() ||
  process.env.CODEX_COORDINATOR_ID?.trim()
)?.slice(0, 64) || `agy-${new Date(COORDINATOR_STARTED_AT).toTimeString().slice(0, 5).replace(":", "")}-${crypto.randomBytes(2).toString("hex")}`;

const PLUGIN_ROOT = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const hierarchyKeys = ["task_name", "wave", "mod"];
const dispatchGuide = " Always pass task_name (2-5 words for the user request, reused across follow-up batches), wave (Wave 1, Wave 2, ... per parallel or sequential batch), mod (Mod A, Mod B, ... in launch order within each wave), and a crisp short label without prefixes, even when unnamed by the user. Use codex_classify to regroup existing jobs.";

const coordinatorProperties = {
  task_name: { type: "string", maxLength: 80, description: "Feature or task group." },
  wave: { type: "string", maxLength: 80, description: "Plan stage, e.g. Wave 1." },
  mod: { type: "string", maxLength: 80, description: "Module badge, e.g. Mod A." },
  coordinator_id: { type: "string", description: "Current Antigravity Conversation ID." },
  coordinator_name: { type: "string", description: "Short title of the current Antigravity conversation." },
};

function hierarchy(args, previous) {
  return Object.fromEntries(hierarchyKeys.map(key => {
    const value = args[key] ?? previous?.[key];
    return [key, typeof value === "string" ? value.trim().slice(0, 80).trimEnd() || null : null];
  }));
}

function coordinator(args, previous) {
  return {
    ...hierarchy(args, previous),
    hierarchy_source: hierarchyKeys.some(k => args[k] != null) ? "explicit" : previous?.hierarchy_source ?? null,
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
    ...hierarchy(meta),
    hierarchy_source: meta.hierarchy_source ?? null,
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
export function unwrapWindowsCmdShim(cmdPath) {
  if (!/\.(cmd|bat)$/i.test(cmdPath)) return cmdPath;
  const dir = path.dirname(cmdPath);
  const tryFile = (p) => {
    try {
      const resolved = path.resolve(p);
      return fs.existsSync(resolved) && fs.statSync(resolved).isFile() ? resolved : null;
    } catch {
      return null;
    }
  };
  try {
    const content = fs.readFileSync(cmdPath, "utf8");
    const match = content.match(/"%(?:~?dp0)%?[\\/]+([^"\r\n]+\.(?:[cm]?js|exe))"/i);
    if (match) {
      const target = tryFile(path.join(dir, match[1]));
      if (target) return target;
    }
  } catch {
    // ignore unreadable shim
  }
  return tryFile(path.join(dir, "node_modules", "@openai", "codex", "bin", "codex.js")) || cmdPath;
}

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
        return process.platform === "win32" ? unwrapWindowsCmdShim(candidate) : candidate;
      }
    } catch {
      // ignore inaccessible paths
    }
  }
  return process.platform === "win32" ? "codex.exe" : "codex";
}

const CODEX_BIN = resolveCodexBinary();
// Run Node CLI shims directly, without a shell wrapper or an extra process.
const nodeShim = /\.[cm]?js$/i.test(CODEX_BIN);
const executable = nodeShim ? process.execPath : CODEX_BIN;
const binaryArgs = args => nodeShim ? [CODEX_BIN, ...args] : args;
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

async function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === "win32") {
    try {
      await execFileAsync("taskkill", ["/PID", String(pid), "/T", "/F"], {
        windowsHide: true,
        timeout: 3000,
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
      try { process.kill(-pid, "SIGKILL"); } catch { /* Group exited. */ }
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
function setting(name, fallback, min, max) {
  const raw = process.env["CODEX_WORKER_" + name]?.trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
}

const maxAutoRetries = setting("MAX_AUTO_RETRIES", 2, 0, 5);
const baseDelay = setting("RETRY_BASE_DELAY_MS", 5000, 100, 60000);
const stallMs = setting("STALL_TIMEOUT_SEC", 480, 1, 3600) * 1000;
const reconnectMs = setting("RECONNECT_STALL_SEC", 90, 1, 600) * 1000;
const watchdogMs = setting("WATCHDOG_INTERVAL_MS", 5000, 100, 30000);
const reconnect = /^Reconnecting\.\.\.\s*(\d+)\s*\/\s*(\d+)/i;
const fallback = /Falling back from WebSockets to HTTPS transport/i;

function classifyFailure({ meta, exitCode, signal, recentStderr }) {
  const message = [meta.error, recentStderr, signal].join("\n");
  if (/\b(?:401|403|auth|unauthorized|forbidden)\b|authentication|authorization|invalid[ _-]?api[ _-]?key|insufficient[ _]quota|billing|context[ _]length.*exceed|exceeds?.*context[ _]length|invalid[ _-](?:model|argument|flag)|model.*(?:does not exist|not found)|unexpected argument|unknown (?:option|flag)|user cancel(?:l)?ed|cancel(?:l)?ed by user/i.test(message))
    return "fatal";
  if (/tls handshake eof|stream disconnected|reconnecting\.\.\.|failed to connect to responses websocket|request timed out|etimedout|econnreset|econnrefused|enetunreach|ehostunreach|socket hang up|broken pipe|unexpected eof|\b(?:429|502|503|504)\b|rate[ _]limit|connection (?:reset|closed)|network error/i.test(message)
      || (exitCode !== 0 && meta.health === "reconnecting"))
    return "network_error";
  return null;
}

function telemetry(meta) {
  const end = meta.finished_at ? Date.parse(meta.finished_at) : Date.now();
  return {
    phase: meta.phase ?? (meta.status === "running" ? "executing" : meta.status),
    health: meta.health ?? (["failed", "interrupted"].includes(meta.status) ? "fatal" : "healthy"),
    idle_seconds: Math.max(0, Math.floor((end - Date.parse(meta.last_output_at || meta.started_at)) / 1000)),
    last_event_at: meta.last_event_at ?? null,
    last_output_at: meta.last_output_at ?? null,
    last_meaningful_event_at: meta.last_meaningful_event_at ?? null,
    transport: meta.transport ?? null,
    recovery: meta.recovery ?? null,
  };
}

function buildWaitCommand(jobId) {
  const script = fileURLToPath(new URL("./wait-job.mjs", import.meta.url));
  return 'node "' + script + '" ' + jobId;
}

const waitHint = "Launch wait_command with background run_command (WaitMsBeforeAsync: 500), then end your turn and wait for wakeup. Do not poll codex_result.";

const activeJobs = new Map();

function jobDirOf(jobId) {
  return resolveSafeJobDir(JOBS_ROOT, jobId);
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

function scanJobs(root) {
  const jobs = new Map();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    try {
      const dir = resolveSafeJobDir(root, entry.name);
      const meta = readJsonSafe(path.join(dir, "meta.json"));
      if (meta?.job_id === entry.name) jobs.set(entry.name, meta);
    } catch { /* Skip unsafe or inaccessible entries. */ }
  }
  if (path.resolve(root) === path.resolve(JOBS_ROOT)) {
    for (const [id, { meta }] of activeJobs) {
      syncClassification(meta, jobs.get(id));
      jobs.set(id, meta);
    }
  }
  return jobs;
}

function windowMs(key, fallback) {
  const seconds = Number(process.env[key]?.trim() || fallback);
  return 1000 * (Number.isFinite(seconds) && seconds >= 0 ? seconds : fallback);
}

function normalizeWorkspace(dir) {
  const absolute = path.resolve(dir);
  return process.platform === "win32" ? absolute.toLowerCase() : absolute;
}

function inferHierarchy(origin, cwd, label) {
  if (hierarchyKeys.every(k => origin[k])) return;
  origin.hierarchy_source = "inferred";
  const reuse = windowMs("CODEX_WORKER_TASK_REUSE_WINDOW_SEC", 7200);
  const batch = windowMs("CODEX_WORKER_WAVE_BATCH_WINDOW_SEC", 120);
  const now = Date.now();
  const workspace = normalizeWorkspace(cwd);
  const recent = reuse ? [...scanJobs(JOBS_ROOT).values()].filter(m => {
    const dir = m.original_cwd || m.cwd;
    return m.coordinator_id === origin.coordinator_id && typeof dir === "string" && dir &&
      normalizeWorkspace(dir) === workspace && Date.parse(m.started_at) >= now - reuse;
  }).sort((a, b) => Date.parse(b.started_at) - Date.parse(a.started_at)) : [];
  const title = String(label || "").trim().replace(/^(?:(?:wave[ _-]*\d+|mod[ _-]*(?:[a-z]|\d+))[\s:_-]+)+/i, "")
    .replace(/[-_\s]+/g, " ").trim();
  origin.task_name ||= hierarchy(recent[0] || {}).task_name ||
    (title || origin.coordinator_name || "Untitled Task").slice(0, 80).trimEnd();
  const task = recent.filter(m => m.task_name === origin.task_name);
  if (!origin.wave) {
    const join = task.find(m => m.status === "running" || (batch && Date.parse(m.started_at) >= now - batch));
    const highest = task.reduce((n, m) => Math.max(n, Number(/^Wave (\d+)$/i.exec(m.wave)?.[1] || 0)), 0);
    origin.wave = join ? join.wave || "Wave 1" : "Wave " + (highest + 1);
  }
  if (!origin.mod) {
    const used = new Set(task.filter(m => (m.wave || "Wave 1") === origin.wave).map(m => m.mod));
    for (let i = 1; ; i++) {
      const mod = "Mod " + (i <= 26 ? String.fromCharCode(64 + i) : i);
      if (!used.has(mod)) { origin.mod = mod; break; }
    }
  }
}

// A separate worker-ctl process can classify a job between supervisor writes.
function syncClassification(meta, disk) {
  if (disk?.hierarchy_source === "explicit") {
    Object.assign(meta, hierarchy(disk), { label: disk.label, hierarchy_source: "explicit" });
  }
}

export function classifyJobs(jobsRoot, targetIds, patch) {
  if (!Array.isArray(targetIds) || !targetIds.length) throw new Error("Missing job_id or job_ids");
  const changes = { hierarchy_source: "explicit" };
  for (const key of [...hierarchyKeys, "label"]) {
    const value = patch[key];
    if (value === undefined) continue;
    if (typeof value !== "string" && !(key !== "label" && value === null))
      throw new Error("Invalid " + key);
    changes[key] = key === "label" ? value.trim() : hierarchy(patch)[key];
  }
  const jobs = scanJobs(jobsRoot);
  const selected = new Set(targetIds);
  for (const id of selected) {
    resolveSafeJobDir(jobsRoot, id);
    if (!jobs.has(id)) throw new Error("Job not found: " + id);
  }
  // Connect siblings even when their common parent has been pruned.
  const groups = new Map();
  function links(m) {
    return [m.job_id, m.parent_job_id, m.root_job_id, m.session_id && "session:" + m.session_id].filter(Boolean);
  }
  for (const m of jobs.values()) {
    for (const key of links(m)) {
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(m.job_id);
    }
  }
  for (const id of selected) {
    for (const key of links(jobs.get(id))) {
      for (const member of groups.get(key) || []) selected.add(member);
      groups.delete(key);
    }
  }
  for (const id of selected) {
    const dir = resolveSafeJobDir(jobsRoot, id);
    withJobLock(dir, () => {
      const file = path.join(dir, "meta.json");
      const meta = readJsonSafe(file);
      if (meta?.job_id !== id) throw new Error("Job not found: " + id);
      writeJsonAtomic(file, { ...meta, ...changes });
      Object.assign(jobs.get(id), changes);
    });
  }
  return { ok: true, updated_jobs: [...selected], updated_count: selected.size };
}

function writeMeta(meta) {
  const dir = jobDirOf(meta.job_id);
  withJobLock(dir, () => {
    const disk = readJsonSafe(path.join(dir, "meta.json"));
    syncClassification(meta, disk);
    // Late coordinator lookups must not undo a detached continuation.
    if (disk && disk.status !== "running") {
      if (meta.coordinator_name && !disk.coordinator_name)
        writeJsonAtomic(path.join(dir, "meta.json"), { ...disk, coordinator_name: meta.coordinator_name });
      return;
    }
    meta.queued_count = queue.read(dir)?.items?.length ?? 0;
    if (meta.status === "cancelled" && !meta.cancelled_by) {
      meta.cancelled_by = "coordinator";
      meta.cancel_reason = "coordinator_cancel";
    }
    writeJsonAtomic(path.join(dir, "meta.json"), meta);
  });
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
    if (meta.status === "running" && !isPidAlive(meta.pid) && !isPidAlive(meta.supervisor_pid)) {
      meta.status = meta.phase = "interrupted";
      meta.health = "fatal";
      if (meta.recovery) meta.recovery.next_retry_at = null;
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

const isServer = process.argv[1] && path.relative(process.argv[1], fileURLToPath(import.meta.url)) === "";
const configuredKeep = Number(process.env.CODEX_WORKER_KEEP_FINISHED_PER_WORKSPACE?.trim() || 20);
const keepPerWorkspace = Number.isInteger(configuredKeep) && configuredKeep >= 0
  ? Math.min(configuredKeep, 500) : 20;
let pruning = false;
let pruneRequested = false;
const pruneExclusions = new Set();
function schedulePrune(meta) {
  if (!keepPerWorkspace) return;
  for (const id of [meta?.job_id, meta?.parent_job_id, meta?.root_job_id])
    if (id) pruneExclusions.add(id);
  pruneRequested = true;
  if (pruning) return;
  pruning = true;
  setImmediate(async () => {
    try {
      while (pruneRequested) {
        pruneRequested = false;
        await pruneOldThreads(JOBS_ROOT, { keepPerWorkspace, excludeJobIds: pruneExclusions });
      }
    } catch (err) {
      console.error("Worker retention failed:", err.message);
    } finally {
      pruneExclusions.clear();
      pruning = false;
    }
  });
}
if (isServer) {
  reconcilePersistedJobsOnStartup();
  schedulePrune();
}

function appendTimeline(job, kind, summary, detail, data) {
  const entry = {
    seq: ++job.meta.stats.events,
    ts: nowIso(),
    kind,
    summary,
    ...(detail ? { detail } : {}),
    ...(data ? { data } : {}),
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
  const type = String(event?.type || "unknown");
  const pushTimeline = appendTimeline.bind(null, job);

  const now = meta.last_event_at = nowIso();
  const worktree = event?.worktree_path || event?.worktree?.path ||
    (typeof event?.worktree === "string" && event.worktree) ||
    (meta.change_attribution === "worktree" && (event?.effective_cwd || event?.cwd));
  if (typeof worktree === "string" && path.isAbsolute(worktree) && fs.existsSync(worktree)) {
    meta.effective_cwd = path.resolve(worktree);
    meta.change_attribution = "worktree";
  }
  const error = event?.item?.type === "error" ? event.item : type === "error" ? event : null;
  if (error) {
    const msg = String(error.message || error.error?.message || JSON.stringify(error));
    const retry = reconnect.exec(msg);
    const net = meta.transport;
    if (retry || fallback.test(msg)) {
      net.last_network_event = msg;
      net.last_network_event_at = now;
      if (retry) {
        net.reconnect_attempt = Number(retry[1]);
        net.reconnect_max = Number(retry[2]);
        net.reconnect_count++;
        meta.health = "reconnecting";
        meta.current_activity = "Network reconnecting (" + retry[1] + "/" + retry[2] + ")...";
        pushTimeline("NET_RETRY", msg, undefined, { attempt: Number(retry[1]), max: Number(retry[2]), message: msg });
      } else {
        if (meta.error && (reconnect.test(meta.error) || fallback.test(meta.error))) meta.error = null;
        if (!meta.warnings.includes(msg)) meta.warnings.push(msg);
        net.mode = "https_fallback";
        net.fallback_at = now;
        net.reconnect_attempt = 0;
        meta.health = "degraded_https";
        meta.current_activity = "Switched to HTTPS transport; continuing...";
        pushTimeline("NET_FALLBACK", msg, undefined, { mode: "https_fallback", message: msg });
      }
      try { writeMeta(meta); } catch { job.metaDirty = true; }
    } else if (msg.startsWith("Codex is ignoring ") || /deprecated setting/i.test(msg)) {
      if (!meta.warnings.includes(msg)) {
        meta.warnings.push(msg);
        pushTimeline("WARN", truncate(msg, 240));
      }
    } else {
      meta.error = msg;
      meta.current_activity = "Error: " + truncate(msg, 120);
      pushTimeline("ERROR", truncate(msg, 240), undefined, { message: msg, source: type === "turn.failed" ? "turn" : "event" });
    }
    return;
  }
  if (type === "thread.started" || type.startsWith("item.") ||
      (type.startsWith("turn.") && type !== "turn.failed")) {
    if (type === "turn.completed") job.turnFailed = false;
    meta.last_meaningful_event_at = now;
    meta.phase = "executing";
    meta.health = "healthy";
  }

  // Session / Thread ID discovery
  if (type === "thread.started" && event.thread_id) {
    meta.session_id = event.thread_id;
    meta.current_activity = "Session started";
    pushTimeline("SESSION", `Started session ${event.thread_id}`);
    return;
  }
  if (!meta.session_id && (event?.thread_id || event?.session_id)) {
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
    job.turnFailed = true;
    const msg = event.error?.message || JSON.stringify(event.error || event);
    meta.error = msg;
    meta.current_activity = `Turn failed: ${truncate(msg, 120)}`;
    pushTimeline("ERROR", `Turn failed: ${truncate(msg, 240)}`, undefined, { message: msg, source: type === "turn.failed" ? "turn" : "event" });
    return;
  }

  // Item lifecycle events (item.started / item.updated / item.completed)
  if (type.startsWith("item.") && event.item) {
    const item = event.item;
    const itemType = item.type || "item";
    const phase = type.slice(5); // started | updated | completed

    let duration_ms = null;
    if (item.id && (itemType === "command_execution" || itemType === "mcp_tool_call")) {
      if (phase === "started") job.itemStartedAt.set(item.id, Date.parse(now));
      if (phase === "completed" && job.itemStartedAt.has(item.id)) {
        duration_ms = Math.max(0, Date.parse(now) - job.itemStartedAt.get(item.id));
        job.itemStartedAt.delete(item.id);
      }
    }

    if (itemType === "command_execution") {
      const cmd = truncate(item.command || "", 160);
      if (phase === "started") {
        meta.stats.commands += 1;
        meta.current_activity = `Running command: ${cmd}`;
        pushTimeline("CMD_START", cmd, undefined, { item_id: item.id || null, command: item.command || "", started_at: now });
      } else if (phase === "completed") {
        const exitCode =
          item.exit_code !== undefined ? `exit ${item.exit_code}` : item.status || "done";
        meta.current_activity = `Finished command (${exitCode}): ${truncate(cmd, 80)}`;
        const outPreview = item.aggregated_output
          ? truncate(item.aggregated_output, 240)
          : undefined;
        pushTimeline("CMD_DONE", `${cmd} -> ${exitCode}`, outPreview, { item_id: item.id || null, command: item.command || "", exit_code: item.exit_code ?? null, status: item.status || "done", duration_ms });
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
          job.fileActions.set(p, k);
          meta.stats.file_changes += 1;
          pushTimeline("FILE", `[${k}] ${p}`, undefined, { path: p, action: k, effective_cwd: meta.effective_cwd || meta.cwd });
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
      const toolData = { item_id: item.id || null, server: item.server || "mcp", tool: item.tool || "tool", status: item.status || null, duration_ms };
      const target = `${item.server || "mcp"}.${item.tool || "tool"}`;
      if (phase === "started") {
        meta.current_activity = `Calling MCP ${target}`;
        pushTimeline("MCP_START", target, undefined, toolData);
      } else if (phase === "completed") {
        pushTimeline("MCP_DONE", `${target} -> ${item.status || "done"}`, undefined, toolData);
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
      pushTimeline("PLAN", `Todo list updated (${done}/${total} done)`, undefined, { completed: done, total,
        items: item.items.slice(0, 50).map(t => ({
          text: String(t.text || t.title || t.step || ""), completed: Boolean(t.completed),
        })),
      });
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

const snapshotLimit = 256 * 1024;
const fileLimit = 50;
const missing = { exists: false };
const skipped = { exists: true, truncated: true };

async function boundedCapture(job, capture, ms) {
  const controller = job.activeCaptureController = new AbortController();
  let timer;
  try {
    await Promise.race([
      capture(job, controller.signal),
      new Promise(resolve => controller.signal.addEventListener("abort", resolve, { once: true })),
      new Promise(resolve => { timer = setTimeout(resolve, ms); }),
    ]);
  } catch { /* Git and snapshots are optional. */ }
  finally {
    clearTimeout(timer);
    job.activeCaptureController = null;
    controller.abort();
  }
}

async function gitOutput(cwd, signal, ...args) {
  try {
    const { stdout } = await execFileAsync("git", ["--no-optional-locks", ...args], {
      cwd, signal, windowsHide: true, encoding: "buffer", maxBuffer: 1024 * 1024,
    });
    return stdout.toString("utf8");
  } catch { return null; }
}

function relativeFile(cwd, file) {
  const rel = path.relative(cwd, file);
  if (!rel || path.isAbsolute(rel) || rel === ".." || rel.startsWith(".." + path.sep)) return null;
  return rel.split(path.sep).join("/");
}

function isJobArtifact(job, cwd, name) {
  const jobs = path.resolve(JOBS_ROOT);
  // The jobs directory can itself be an ancestor of an isolated checkout.
  const logs = relativeFile(cwd, jobs) ? jobs : job.paths.dir;
  return Boolean(relativeFile(logs, path.resolve(cwd, name)));
}

function textSnapshot(bytes) {
  if (bytes.length > snapshotLimit || bytes.includes(0)) return skipped;
  try {
    return { exists: true, text: new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch { return skipped; }
}

async function diskSnapshot(cwd, name) {
  const file = path.resolve(cwd, name);
  let handle;
  try {
    const stat = await fs.promises.lstat(file);
    // Never follow a reported file through a link outside the workspace.
    if (!stat.isFile() || stat.size > snapshotLimit ||
        !relativeFile(await fs.promises.realpath(cwd), await fs.promises.realpath(file))) return skipped;
    handle = await fs.promises.open(file, "r");
    const buffer = Buffer.alloc(snapshotLimit + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size);
      if (!bytesRead) break;
      size += bytesRead;
    }
    return textSnapshot(buffer.subarray(0, size));
  } catch (err) { return err.code === "ENOENT" ? missing : skipped; }
  finally { await handle?.close(); }
}

async function dirtyFiles(cwd, root, signal) {
  if (!root) return [];
  const status = await gitOutput(cwd, signal, "status", "--porcelain=v1", "-z", "--no-renames", "-uall", "--", ".");
  return (status || "").split("\0").filter(Boolean)
    .map(line => relativeFile(cwd, path.resolve(root, line.slice(3)))).filter(Boolean);
}

async function captureBaseline(job, signal) {
  const { meta } = job;
  const cwd = meta.effective_cwd;
  job.baselineCwd = cwd;
  const [root, commit] = await Promise.all(["--show-toplevel", "HEAD"].map(
    arg => gitOutput(cwd, signal, "rev-parse", arg)));
  signal.throwIfAborted();
  meta.repository_root = root?.trim() || null;
  meta.base_commit = commit?.trim() || null;
  const names = (await dirtyFiles(cwd, meta.repository_root, signal))
    .filter(name => !isJobArtifact(job, cwd, name));
  signal.throwIfAborted();
  job.dirty = new Set(names);
  job.baseline = new Map();
  await Promise.all(names.slice(0, fileLimit).map(async name => {
    const value = await diskSnapshot(cwd, name);
    if (!signal.aborted) job.baseline.set(name, value);
  }));
}

async function committedFile(meta, name, signal) {
  if (!meta.base_commit || !meta.repository_root) return missing;
  const rel = relativeFile(meta.repository_root, path.resolve(meta.effective_cwd, name));
  if (!rel) return missing;
  try {
    const { stdout } = await execFileAsync("git", ["show", meta.base_commit + ":" + rel], {
      cwd: meta.repository_root, signal, windowsHide: true, encoding: "buffer", maxBuffer: snapshotLimit,
    });
    return textSnapshot(stdout);
  } catch (err) { return err.code === 128 ? missing : skipped; }
}

async function captureChanges(job, signal) {
  const { meta, paths } = job;
  const cwd = meta.effective_cwd;
  const moved = cwd !== job.baselineCwd;
  if (moved) {
    const root = await gitOutput(cwd, signal, "rev-parse", "--show-toplevel");
    signal.throwIfAborted();
    meta.repository_root = root?.trim() || null;
  }
  const [dirty, committed] = await Promise.all([
    dirtyFiles(cwd, meta.repository_root, signal),
    meta.base_commit && gitOutput(cwd, signal, "diff", "--relative", "--name-only", "--no-renames", "-z", meta.base_commit, "HEAD", "--", "."),
  ]);
  signal.throwIfAborted();
  const touched = new Map();
  for (const file of meta.files_touched) {
    if (typeof file !== "string") continue;
    const name = relativeFile(cwd, path.resolve(cwd, file));
    if (name) touched.set(name, job.fileActions.get(file));
  }
  const baseline = moved ? new Map() : job.baseline || new Map();
  const names = new Set([...touched.keys(), ...dirty, ...(committed || "").split("\0"), ...baseline.keys()]);
  const files = [];
  const candidates = [...names].filter(name => name && !name.split("/").includes(".git") &&
    !isJobArtifact(job, cwd, name) &&
    (moved || !job.dirty?.has(name) || baseline.has(name) || touched.has(name)));
  // Compare pre-existing edits before applying the output cap. Limit concurrent Git processes.
  for (let i = 0; i < candidates.length && files.length < fileLimit; i += 6) {
    signal.throwIfAborted();
    const batch = await Promise.all(candidates.slice(i, i + 6).map(async name => {
      const [before, after] = await Promise.all([
        baseline.get(name) || committedFile(meta, name, signal), diskSnapshot(cwd, name),
      ]);
      return { name, before, after };
    }));
    for (const { name, before, after } of batch) {
      signal.throwIfAborted();
      if (files.length >= fileLimit) break;
      if (!touched.has(name) && before.exists === after.exists && before.text === after.text &&
          (baseline.has(name) || !before.truncated && !after.truncated)) continue;
      const reportedEdit = !meta.base_commit && /^(edit|update|modify|modified)$/.test(touched.get(name));
      const action = !after.exists ? "deleted" : (before.exists || reportedEdit) ? "modified" : "added";
      const save = (side, value) => {
        if (value.text === undefined) return null;
        const rel = "snapshots/" + side + "/" + files.length + ".txt";
        fs.mkdirSync(path.join(paths.dir, "snapshots", side), { recursive: true });
        fs.writeFileSync(path.join(paths.dir, rel), value.text, { mode: 0o600 });
        return rel;
      };
      files.push({ path: name, action, before_snapshot: save("before", before),
        after_snapshot: save("after", after), truncated: Boolean(before.truncated || after.truncated) });
    }
  }
  signal.throwIfAborted();
  fs.writeFileSync(path.join(paths.dir, "changes.json"), JSON.stringify({
    attribution: "snapshot", base_commit: meta.base_commit, effective_cwd: cwd, generated_at: nowIso(), files,
  }, null, 2));
  meta.changes_count = files.length;
  meta.has_task_snapshots = files.length > 0;
  for (const f of files) {
    if (f.path && !meta.files_touched.includes(f.path)) {
      meta.files_touched.push(f.path);
    }
  }
  if (meta.change_attribution !== "worktree") meta.change_attribution = files.length ? "snapshot" : "git";
}

/**
 * Spawn a Codex CLI subprocess and attach streaming collectors.
 */
const meaningfulMs = setting("MEANINGFUL_STALL_SEC", 900, 60, 7200) * 1000;

function spawnCodexJob({
  actor = "coordinator", intervention_kind = null, root_job_id, pending = [],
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
  worktreePath,
}) {
  if (!cwd || !fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }

  if (!parent_job_id && mode !== "resume") inferHierarchy(origin, cwd, label);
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
  const effectiveCwd = path.resolve(cwd, worktreePath || ".");
  if (worktreePath && finalArgs.includes("-C")) finalArgs[finalArgs.indexOf("-C") + 1] = effectiveCwd;

  const meta = {
    job_id: jobId,
    ...origin,
    plugin_root: PLUGIN_ROOT,
    root_job_id: root_job_id || (parent_job_id && (readMeta(parent_job_id)?.root_job_id || parent_job_id)) || jobId,
    actor, intervention_kind, cancelled_by: null, cancel_reason: null,
    superseded_by_job_id: null, continued_by_job_ids: [], queued_count: pending.length,
    coordinator_pid: COORDINATOR_PID,
    coordinator_started_at: origin.coordinator_started_at || COORDINATOR_STARTED_AT,
    workspace_name: path.basename(path.resolve(cwd)) || path.resolve(cwd),
    mode,
    label: label || null,
    status: "running",
    supervisor_pid: process.pid,
    phase: "starting",
    health: "healthy",
    last_event_at: null,
    last_output_at: null,
    last_meaningful_event_at: null,
    transport: {
      mode: "websocket", reconnect_attempt: 0, reconnect_max: 0, reconnect_count: 0,
      fallback_at: null, last_network_event: null, last_network_event_at: null,
    },
    recovery: {
      attempts: 0, max_attempts: maxAutoRetries, last_reason: null,
      next_retry_at: null, history: [],
    },
    pid: null,
    cwd: path.resolve(cwd),
    sandbox: sandbox || null,
    model: model || null,
    reasoning_effort: reasoning_effort || null,
    parent_job_id: parent_job_id || null,
    session_id: initial_session_id || null,
    original_cwd: path.resolve(cwd),
    effective_cwd: effectiveCwd,
    repository_root: null,
    base_commit: null,
    change_attribution: worktreePath || finalArgs.includes("--worktree") ? "worktree" : "git",
    has_task_snapshots: false,
    changes_count: 0,
    has_full_prompt: Boolean(prompt),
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
    command: [executable, ...binaryArgs(finalArgs)],
    log_dir: dir,
  };

  if (prompt) fs.writeFileSync(path.join(dir, "prompt.txt"), String(prompt), { mode: 0o600 });
  if (pending.length) queue.write(dir, { items: pending });
  writeMeta(meta);
  let resolveStarted;
  const startedPromise = new Promise(resolve => { resolveStarted = resolve; });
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
    itemStartedAt: new Map(),
    fileActions: new Map(),
    startedPromise,
    donePromise,
    resolveDone,
    cancelRequested: false,
    metaDirty: false,
  };

  activeJobs.set(jobId, job);
  if (!meta.coordinator_name) setImmediate(() => lookupCoordinatorName(meta));

  const marker = path.join(dir, "cancel.requested");
  const controller = new AbortController();
  // cleanupOnExit also calls abortBackoff while snapshots may still be running.
  job.abortBackoff = () => {
    job.activeCaptureController?.abort();
    controller.abort();
    clearTimeout(job.steerTimer);
  };
  job.cancel = (actor = "coordinator", reason = "coordinator_cancel") => {
    if (meta.finished_at) return;
    if (job.cancelRequested && meta.cancel_reason !== "user_steer") return;
    meta.cancelled_by = actor;
    meta.cancel_reason = reason;
    job.cancelRequested = true;
    job.abortBackoff();
    if (job.child && !job.killing) job.killing = killProcessTree(job.child.pid);
  };

  function checkCancel() {
    if (meta.finished_at) return true;
    const stop = fs.existsSync(path.join(dir, "cancel.json")) && cancel.read(dir);
    if (stop || fs.existsSync(marker)) {
      if (stop?.actor === "user") job.cancel("user", "user_stop");
      else job.cancel();
    } else if (!job.cancelRequested) {
      if (!job.steering && fs.existsSync(path.join(dir, "steer.json"))) {
        const request = steer.read(dir);
        if (request?.request_id && typeof request.prompt === "string" && request.prompt.trim()) {
          job.steering = request;
          meta.phase = "steering";
          job.metaDirty = true;
          job.activeCaptureController?.abort();
          if (!meta.session_id && job.child)
            job.steerTimer = setTimeout(() => job.cancel("user", "user_steer"), 2500);
        }
      }
      if (job.steering && (meta.session_id || !job.child)) job.cancel("user", "user_steer");
    }
    return job.cancelRequested;
  }

  const cancelTimer = setInterval(checkCancel, 100);
  cancelTimer.unref();
  const flushTimer = setInterval(() => {
    if (job.metaDirty) {
      try {
        writeMeta(meta);
        job.metaDirty = false;
      } catch { /* Retry next tick. */ }
    }
  }, 500);
  flushTimer.unref();

  function launchAttempt() {
    const resume = meta.recovery.attempts > 0 && meta.session_id;
    const cliArgs = resume ? [
      "exec", "resume", "--json", "-o", paths.lastMessage,
      ...buildCommonOptions({
        model, reasoning_effort,
        skip_git_repo_check: finalArgs.includes("--skip-git-repo-check"),
      }), String(meta.session_id), "-",
    ] : finalArgs;
    const input = resume
      ? "Continue the interrupted task from the current state. Do not redo finished work. Complete remaining work and verification, then report the result."
      : prompt;
    job.itemStartedAt.clear();
    job.turnFailed = false;
    const started = Date.now();
    const child = spawn(executable, binaryArgs(cliArgs), {
      cwd: meta.effective_cwd || meta.cwd,
      windowsHide: true,
      detached: process.platform !== "win32",
      shell: NEEDS_WINDOWS_SHELL,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    });
    job.child = child;
    meta.pid = child.pid || null;
    meta.recovery.next_retry_at = null;
    meta.phase = "starting";
    meta.health = "healthy";
    meta.transport.mode = "websocket";
    meta.transport.reconnect_attempt = 0;
    meta.current_activity = resume ? "Resuming Codex..." : "Starting Codex...";
    let reconnectSince = null;
    let recentStderr = "";
    let supersededByWatchdog = false;
    let stallReason = null;
    let spawnError, transientError;
    child.stdin.on("error", err => appendLine(paths.stderr, "[stdin] " + err.message));
    child.stdin.end(String(input ?? ""));

    function collect(stream, handleLine) {
      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      lines.on("line", line => {
        meta.last_output_at = nowIso();
        job.metaDirty = true;
        handleLine(line);
      });
    }
    collect(child.stdout, line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      appendLine(paths.events, trimmed);
      let event;
      try { event = JSON.parse(trimmed); }
      catch { return appendTimeline(job, "STDOUT", truncate(trimmed, 240)); }
      processCodexEvent(job, event);
      // Keep recoverable errors private until the attempt's exit is classified.
      if (meta.error && classifyFailure({ meta, exitCode: 1, recentStderr }) === "network_error") {
        transientError = meta.error;
        meta.error = null;
      }
      if (meta.health === "reconnecting" && meta.transport.reconnect_attempt >= meta.transport.reconnect_max)
        reconnectSince ??= Date.now();
      else if (meta.health === "healthy") reconnectSince = null;
      if (job.steering && meta.session_id) checkCancel();
    });
    collect(child.stderr, line => {
      meta.stats.stderr_lines++;
      recentStderr = (recentStderr + "\n" + line).slice(-8192);
      appendLine(paths.stderr, "[" + nowIso() + "] " + line);
    });

    const watchdog = setInterval(() => {
      if (supersededByWatchdog || job.cancelRequested || !child.pid) return;
      // A fresh attempt gets a full idle window even after a long backoff.
      const idle = Date.now() - Math.max(started, Date.parse(meta.last_output_at || meta.started_at));
      const net = meta.transport;
      if (meta.health === "reconnecting" && net.reconnect_max > 0 &&
          net.reconnect_attempt >= net.reconnect_max && reconnectSince !== null && Date.now() - reconnectSince >= reconnectMs) {
        stallReason = "reconnect_stall";
      } else if (Date.now() - Math.max(started, Date.parse(meta.last_meaningful_event_at || meta.started_at)) >= meaningfulMs) {
        stallReason = "meaningful_stall";
      } else if (idle >= stallMs) {
        stallReason = "idle_stall";
      } else return;
      supersededByWatchdog = true;
      meta.health = "stalled";
      appendTimeline(job, "STALL", stallReason, undefined, { reason: stallReason });
      void killProcessTree(child.pid);
    }, watchdogMs);
    watchdog.unref();

    const closed = new Promise(resolve => {
      let settled = false;
      const done = (exitCode, signal) => {
        if (settled) return;
        settled = true;
        clearInterval(watchdog);
        job.child = null;
        if (exitCode !== 0 || job.turnFailed) meta.error ||= transientError || null;
        resolve({ exitCode, signal, recentStderr, stallReason, spawnError });
      };
      child.once("error", err => {
        spawnError = err;
        done(-1, null);
      });
      child.once("close", (exitCode, signal) => done(exitCode, signal));
    });
    writeMeta(meta);
    resolveStarted();
    return closed;
  }

  async function finish(status, outcome = {}) {
    if (meta.finished_at) return;
    resolveStarted();
    if (!checkCancel()) await boundedCapture(job, captureChanges, 8000);
    if (job.killing) await job.killing;
    job.baseline = job.dirty = null;
    if (meta.finished_at) return;
    clearInterval(cancelTimer);
    clearInterval(flushTimer);
    try {
      withJobLock(dir, () => commitFinish(status, outcome));
    } catch (err) {
      // Never repeat dispatch if an artifact write failed after child creation.
      meta.warnings.push(err.message);
      if (!meta.finished_at) {
        meta.finished_at = nowIso();
        meta.status = meta.phase = meta.superseded_by_job_id
          ? (job.cancelRequested ? "cancelled" : "completed") : "failed";
        meta.error = err.message;
        meta.health = "fatal";
      }
      try { writeMeta(meta); } catch (writeError) { meta.warnings.push(writeError.message); }
    } finally {
      job.resolveDone(meta);
      job.assistantMessages.length = job.recentTimeline.length = 0;
      job.fileActions.clear();
      job.itemStartedAt.clear();
      activeJobs.delete(jobId);
    }
  }

  function commitFinish(status, outcome) {
    syncClassification(meta, readMeta(meta.job_id));
    // Serialize the last control read with CLI submissions and terminal publication.
    if (checkCancel()) status = "cancelled";
    const request = job.steering || steer.read(dir);
    const steering = meta.cancel_reason === "user_steer";
    const items = queuedItems(dir);
    let successor;
    let dispatchError;
    if (steering || (status === "completed" && items.length)) {
      try {
        const submission = steering ? request : items[0];
        successor = spawnContinuation(meta, steering ? "steer" : "queue",
          submission.prompt, {
            ...hierarchy(submission),
            actor: "user", intervention_kind: steering ? "user_steer" : "user_queue",
            pending: steering ? items : items.slice(1),
          });
      } catch (err) {
        dispatchError = err.message;
        meta.error = dispatchError;
        status = "failed";
      }
      if (successor) {
        meta.superseded_by_job_id = successor.meta.job_id;
        if (items.length) queue.write(dir, { items: [] });
        appendTimeline(job, steering ? "USER_STEER" : "USER_QUEUE_DISPATCH",
          steering ? "User steered task" : "Dispatched queued message", undefined,
          { job_id: successor.meta.job_id });
      }
    } else if (meta.cancel_reason === "user_stop") {
      appendTimeline(job, "USER_STOP", "Stopped by user");
    } else if (status === "failed" && outcome.stallReason) {
      meta.cancelled_by = "watchdog";
      meta.cancel_reason = "stall";
    }
    meta.finished_at = nowIso();
    meta.exit_code = outcome.exitCode ?? null;
    meta.signal = outcome.signal ?? null;
    meta.status = meta.phase = status;
    meta.recovery.next_retry_at = null;
    meta.health = status === "failed" ? "fatal" : "healthy";
    if (status === "failed") {
      meta.error ||= outcome.stallReason || outcome.recentStderr?.trim().slice(-500) ||
        "Codex exited with code " + meta.exit_code + (meta.signal ? " (" + meta.signal + ")" : "");
      meta.current_activity = meta.error;
    } else {
      if (status === "completed" && meta.error && !meta.warnings.includes(meta.error))
        meta.warnings.push(meta.error);
      meta.error = null;
      meta.current_activity = status === "completed" ? "Completed" : "Cancelled by " + meta.cancelled_by;
    }
    try {
      if (!fs.existsSync(paths.lastMessage) && job.assistantMessages.length)
        fs.writeFileSync(paths.lastMessage, job.assistantMessages.join("\n\n"), { mode: 0o600 });
      const text = fs.readFileSync(paths.lastMessage, "utf8").trim();
      if (text) meta.last_message_preview = truncate(text, 300);
    } catch { /* No final message. */ }
    writeMeta(meta);
    if (request) {
      steerAck.write(dir, {
        request_id: request.request_id, at: nowIso(), ok: Boolean(successor),
        ...(successor ? { job_id: successor.meta.job_id } : { error: dispatchError || "Cancelled" }),
      });
      steer.remove(dir);
    }
    if (fs.existsSync(marker)) fs.rmSync(marker, { force: true });
    cancel.remove(dir);
  }

  async function supervise() {
    await boundedCapture(job, captureBaseline, 4000);
    const recovery = meta.recovery;
    while (!checkCancel()) {
      const outcome = await launchAttempt();
      if (checkCancel()) return finish("cancelled", outcome);
      if (outcome.spawnError) {
        meta.error = "Failed to spawn codex: " + outcome.spawnError.message;
        return finish("failed", outcome);
      }
      if (!outcome.stallReason && !job.turnFailed && outcome.exitCode === 0) return finish("completed", outcome);
      const failure = classifyFailure({ meta, ...outcome });
      const reason = outcome.stallReason || failure;
      if (!reason || failure === "fatal" || recovery.attempts >= maxAutoRetries)
        return finish("failed", outcome);

      const attempt = ++recovery.attempts;
      const delay = Math.round(baseDelay * 2 ** (attempt - 1) * (0.9 + Math.random() * 0.2));
      meta.pid = null;
      meta.phase = meta.health = "recovering";
      meta.error = null;
      meta.current_activity = "Waiting for automatic recovery " + attempt + "/" + maxAutoRetries;
      recovery.last_reason = reason;
      recovery.next_retry_at = new Date(Date.now() + delay).toISOString();
      recovery.history.push({ attempt, reason, at: nowIso(), delay_ms: delay, exit_code: outcome.exitCode });
      appendTimeline(job, "AUTO_RECOVER", meta.current_activity, reason, { attempt, max: maxAutoRetries, reason, delay_ms: delay, mode: meta.session_id ? "resume" : "restart" });
      writeMeta(meta);
      try {
        await sleep(delay, undefined, { signal: controller.signal });
      } catch (err) {
        if (!job.cancelRequested) throw err;
      }
    }
    return finish("cancelled");
  }

  supervise().catch(err => {
    if (job.child) void killProcessTree(job.child.pid);
    if (meta.finished_at) return;
    meta.error = err.message;
    finish("failed");
  });
  schedulePrune(meta);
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

function spawnContinuation(parent, action, input, options) {
  const { job_id: parentId, model, reasoning_effort, session_id, coordinator_started_at } = parent;
  const cwd = parent.effective_cwd || parent.cwd;
  const resume = action !== "retry" && Boolean(session_id);
  const original = path.join(jobDirOf(parentId), "prompt.txt");
  let prompt = action === "retry" ? fs.readFileSync(original, "utf8") : input ?? "Continue the previous task.";
  if (!prompt.trim()) throw new Error("Empty prompt");
  if (!resume && action !== "retry") {
    const prior = fs.existsSync(original) ? fs.readFileSync(original, "utf8") : parent.prompt_preview || "";
    prompt = prior + "\n\n[User Steering Instruction]:\n" + prompt;
  }
  const sandbox = parent.sandbox || "workspace-write";
  const common = buildCommonOptions({ model, reasoning_effort,
    skip_git_repo_check: parent.command?.includes("--skip-git-repo-check") });
  const args = resume
    ? ["exec", "resume", "--json", "-o", "__LAST_MESSAGE_PATH__", ...common, String(session_id), "-"]
    : ["exec", "--json", "--color", "never", "-C", path.resolve(cwd), "-s", sandbox,
       "-o", "__LAST_MESSAGE_PATH__", ...common, "-"];
  return spawnCodexJob({
    origin: { ...coordinator(options, parent), coordinator_started_at },
    mode: resume ? "resume" : "exec", label: action, args, cwd, prompt, sandbox, model,
    worktreePath: parent.change_attribution === "worktree" ? cwd : undefined,
    reasoning_effort, parent_job_id: parentId, initial_session_id: resume ? session_id : null,
    root_job_id: parent.root_job_id || parent.parent_job_id || parentId,
    actor: options.actor, intervention_kind: options.intervention_kind, pending: options.pending,
  });
}

export function launchLocalJob(action, parentId, input, options = {}) {
  const dir = jobDirOf(parentId);
  if (!fs.existsSync(dir)) throw new Error("Job not found: " + parentId);
  return withJobLock(dir, () => {
    const parent = readMeta(parentId);
    if (parent?.job_id !== parentId) throw new Error("Job not found: " + parentId);
    if (!["resume", "retry", "steer", "queue"].includes(action)) throw new Error("Invalid local action");
    const fallback = action === "steer" || action === "queue";
    const orphan = parent.status === "running";
    if (orphan && (!fallback || isPidAlive(parent.supervisor_pid) || isPidAlive(parent.pid)))
      throw new Error("Parent job is still running");
    if (action === "resume" && !parent.session_id) throw new Error("Missing session_id");
    if (fallback && parent.superseded_by_job_id) throw new Error("Job already superseded by " + parent.superseded_by_job_id);
    const actor = options.actor || (fallback ? "user" : "coordinator");
    const pending = orphan ? queuedItems(dir) : [];
    if (orphan && action === "queue" && pending.length) {
      pending.push({ id: crypto.randomUUID(), actor, prompt: input, created_at: nowIso() });
      input = pending.shift().prompt;
    }
    const child = spawnContinuation(parent, action, input, {
      ...options,
      actor, pending, intervention_kind: options.intervention_kind ??
        (orphan ? "user_" + action : actor === "user" ? "user_followup" : null),
    });
    parent.root_job_id = child.meta.root_job_id;
    if (orphan) {
      parent.status = parent.phase = action === "steer" ? "cancelled" : "interrupted";
      parent.finished_at = nowIso();
      parent.cancelled_by = action === "steer" ? "user" : null;
      parent.cancel_reason = action === "steer" ? "user_steer" : null;
      parent.superseded_by_job_id = child.meta.job_id;
      if (pending.length) queue.write(dir, { items: [] });
      parent.queued_count = 0;
      parent.stats ??= { events: 0 };
      appendTimeline({ meta: parent, paths: { timeline: path.join(dir, "timeline.jsonl") },
        recentTimeline: [], listeners: [] }, action === "steer" ? "USER_STEER" : "USER_QUEUE_DISPATCH",
        "Continued orphaned job", undefined, { job_id: child.meta.job_id });
    } else {
      (parent.continued_by_job_ids ??= []).push(child.meta.job_id);
    }
    if (orphan) writeMeta(parent);
    else writeJsonAtomic(path.join(dir, "meta.json"), parent);
    return child;
  });
}

async function getCodexVersion() {
  try {
    const { stdout } = await execFileAsync(executable, binaryArgs(["--version"]), {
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

  const origin = coordinator(args);
  const similar = [...activeJobs.values()].map(j => j.meta)
    .filter(m => m.status === "running" && m.coordinator_id === origin.coordinator_id &&
      normalizeWorkspace(m.cwd) === normalizeWorkspace(cwd))
    .map(({ job_id, label, phase, health, started_at, current_activity }) => ({
      job_id, label, phase, health, elapsed: formatDurationMs(Date.now() - Date.parse(started_at)), current_activity,
    }));
  const job = spawnCodexJob({
    origin,
    mode: "exec",
    args: cliArgs,
    worktreePath: args.worktree_path || (typeof args.worktree === "string" ? args.worktree : null),
    cwd,
    prompt,
    label: args.label,
    sandbox,
    model: args.model,
    reasoning_effort: args.reasoning_effort,
  });
  await job.startedPromise;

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
    wait_command: buildWaitCommand(job.meta.job_id),
    hint: waitHint,
    ...(similar.length ? { active_similar_jobs: similar } : {}),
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
        worktree: args.worktree, worktree_path: args.worktree_path,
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
    worktreePath: args.worktree_path || (typeof args.worktree === "string" ? args.worktree : null),
    cwd,
    prompt: stdinPrompt,
    label: args.label || `review-${scope}`,
    sandbox: "read-only",
    model: args.model,
    reasoning_effort: args.reasoning_effort,
  });
  await job.startedPromise;

  return {
    job_id: job.meta.job_id,
    status: job.meta.status,
    pid: job.meta.pid,
    cwd: job.meta.cwd,
    ...jobOrigin(job.meta),
    scope,
    started_at: job.meta.started_at,
    log_dir: job.meta.log_dir,
    wait_command: buildWaitCommand(job.meta.job_id),
    hint: waitHint,
  };
}

function launchResume(args) {
  const prompt = args?.prompt;
  if (!prompt || !String(prompt).trim()) {
    throw new Error("`prompt` is required to resume a session.");
  }

  let sessionId = args.session_id || null;
  let cwd = args.cwd || null;
  const parentJobId = args.job_id || null;
  let prevMeta = null;

  if (parentJobId) {
    const active = activeJobs.get(parentJobId);
    prevMeta = active ? active.meta : readMeta(parentJobId);
    if (active) syncClassification(prevMeta, readMeta(parentJobId));
    if (!prevMeta) {
      throw new Error(`Job not found: ${parentJobId}`);
    }
    const guard = checkResumeGuard(JOBS_ROOT, parentJobId, {
      acknowledgeUserInterventions: args.acknowledge_user_interventions,
    });
    if (!guard.allowed) throw Object.assign(new Error(guard.error), { guard });
    sessionId = sessionId || prevMeta.session_id;
    cwd = cwd || prevMeta.effective_cwd || prevMeta.cwd;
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
    worktreePath: args.worktree_path || (typeof args.worktree === "string" ? args.worktree : null),
    cwd,
    prompt,
    label: args.label || (prevMeta?.label ? `${prevMeta.label}-cont` : "resume"),
    sandbox: prevMeta?.sandbox || null,
    model: args.model || prevMeta?.model || null,
    reasoning_effort: args.reasoning_effort || prevMeta?.reasoning_effort || null,
    parent_job_id: parentJobId,
    initial_session_id: sessionId,
  });
  if (parentJobId) {
    (prevMeta.continued_by_job_ids ??= []).push(job.meta.job_id);
    writeJsonAtomic(path.join(jobDirOf(parentJobId), "meta.json"), prevMeta);
  }
  return job;
}

async function handleCodexResume(args) {
  // Check and publish under the same lock used by worker-ctl continuations.
  const job = args?.job_id
    ? withJobLock(jobDirOf(args.job_id), () => launchResume(args))
    : launchResume(args);
  const { parent_job_id: parentJobId, session_id: sessionId } = job.meta;
  await job.startedPromise;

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
    wait_command: buildWaitCommand(job.meta.job_id),
    hint: waitHint,
  };
}

function queuedCount(meta) {
  // worker-ctl can edit the queue between supervisor updates.
  return meta.status === "running"
    ? queue.read(jobDirOf(meta.job_id))?.items?.length ?? meta.queued_count ?? 0
    : meta.queued_count ?? 0;
}

function threadStatus(meta, thread) {
  return {
    root_job_id: meta.root_job_id || meta.parent_job_id || meta.job_id,
    actor: meta.actor || "coordinator",
    intervention_kind: meta.intervention_kind ?? null,
    superseded_by_job_id: meta.superseded_by_job_id ?? null,
    latest_job_id: thread.latestJobId,
    queued_count: queuedCount(meta),
    user_intervened: thread.userIntervened,
    cancelled_by: meta.cancelled_by ?? null,
    cancel_reason: meta.cancel_reason ?? null,
  };
}

async function handleCodexStatus(args) {
  const jobId = args?.job_id;

  // Single job detailed status
  if (jobId) {
    const active = activeJobs.get(jobId);
    const meta = active ? active.meta : readMeta(jobId);
    if (active) syncClassification(meta, readMeta(jobId));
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
      ...threadStatus(meta, walkThreadChain(JOBS_ROOT, jobId)),
      label: meta.label,
      mode: meta.mode,
      status: meta.status,
      pid: meta.pid,
      ...telemetry(meta),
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
    syncClassification(j.meta, seen.get(id));
    seen.set(id, j.meta);
  }

  // Reuse the dashboard snapshot rather than rescanning legacy jobs per row.
  const intervened = new Set();
  for (const meta of seen.values()) {
    if (!summarizeInterventions([meta]).length) continue;
    let id = meta.job_id;
    while (id && !intervened.has(id)) {
      intervened.add(id);
      id = seen.get(id)?.parent_job_id;
    }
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
      const { phase, health, idle_seconds } = telemetry(m);
      return {
        job_id: m.job_id,
        ...jobOrigin(m),
        root_job_id: m.root_job_id || m.parent_job_id || m.job_id,
        actor: m.actor || "coordinator",
        user_intervened: intervened.has(m.job_id),
        superseded_by_job_id: m.superseded_by_job_id ?? null,
        queued_count: queuedCount(m),
        label: m.label,
        mode: m.mode,
        status: m.status,
        phase, health, idle_seconds,
        recovery_attempts: m.recovery?.attempts ?? 0,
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
  const requested = args?.job_id;
  if (!requested) throw new Error("`job_id` is required.");

  const waitSeconds = Math.max(0, Math.min(Number(args.wait_seconds || 0), 120));
  const deadline = Date.now() + waitSeconds * 1000;
  let thread, jobId, active;
  while (true) {
    thread = walkThreadChain(JOBS_ROOT, requested);
    jobId = args.follow_chain === false ? requested : thread.latestJobId;
    active = activeJobs.get(jobId);
    if (!active || active.meta.status !== "running" || !(Date.now() < deadline)) break;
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
        new Promise((resolve) => { timer = setTimeout(resolve, deadline - Date.now()); }),
      ]);
    } finally {
      clearTimeout(timer);
      active.listeners.delete(notify);
    }
  }

  const meta = active ? active.meta : readMeta(jobId);
  if (active) syncClassification(meta, readMeta(jobId));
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
  const includeGit = meta.status !== "running" && args.include_git_diff_stat !== false;
  const git = includeGit ? await getGitSummary(meta.cwd) : null;
  const touched = Array.isArray(meta.files_touched) ? meta.files_touched : [];

  return {
    job_id: meta.job_id,
    requested_job_id: requested,
    ...hierarchy(meta),
    hierarchy_source: meta.hierarchy_source ?? null,
    ...threadStatus(meta, thread),
    thread_interventions: thread.interventions,
    user_interventions: thread.interventions,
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
    ...telemetry(meta),
    current_activity: meta.current_activity,
    ...(isUserStop(meta) ? {
      recommended_action: "user_stopped_do_not_auto_restart",
    } : thread.chainError ? {
      chain_error: thread.chainError, recommended_action: "inspect_logs",
    } : meta.status === "running" ? {
      wait_command: buildWaitCommand(meta.job_id),
      recommended_action: "wait_via_background_watcher",
      next_poll_after_seconds: 60,
    } : ["failed", "interrupted"].includes(meta.status) ? {
      recoverable_with_resume: Boolean(meta.session_id),
      recommended_action: meta.session_id ? "codex_resume" : "inspect_logs",
    } : { recommended_action: "done" }),
  };
}

async function handleCodexCancel(args) {
  const jobId = args?.job_id;
  if (!jobId) throw new Error("`job_id` is required.");

  const active = activeJobs.get(jobId);
  const meta = active ? active.meta : readMeta(jobId);
  if (active) syncClassification(meta, readMeta(jobId));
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
    active.cancel();
    await active.donePromise;
  } else {
    fs.writeFileSync(path.join(jobDirOf(jobId), "cancel.requested"), "");
    // Let the owning supervisor serialize cancellation with a possible relaunch.
    if (isPidAlive(meta.supervisor_pid)) {
      for (let i = 0; i < 30; i++) {
        await sleep(100);
        const latest = readMeta(jobId);
        if (latest && latest.status !== "running") {
          return { job_id: jobId, status: latest.status, cancelled: latest.status === "cancelled", pid: latest.pid };
        }
      }
    }
    await killProcessTree(meta.pid);
    meta.status = meta.phase = "cancelled";
    meta.health = "healthy";
    if (meta.recovery) meta.recovery.next_retry_at = null;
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
    name: "codex_classify",
    description: "Regroup entire job threads. Omitted fields stay unchanged. Null or empty hierarchy values clear them.",
    inputSchema: {
      type: "object",
      anyOf: [{ required: ["job_id"] }, { required: ["job_ids"] }],
      properties: {
        job_id: { type: "string" },
        job_ids: { type: "array", minItems: 1, items: { type: "string" } },
        ...Object.fromEntries(hierarchyKeys.map(k => [k, { ...coordinatorProperties[k], type: ["string", "null"] }])),
        label: { type: "string" },
      },
    },
  },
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
      "Start an asynchronous local OpenAI Codex CLI task (`codex exec --json`). Returns immediately with a `job_id` so the coordinator can continue working and check progress via `codex_status` / `codex_logs` / `codex_result`." + dispatchGuide,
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
      "Start an asynchronous local Codex code review (`codex exec review`) against uncommitted changes, a base branch, a specific commit, or custom instructions." + dispatchGuide,
    inputSchema: {
      type: "object",
      properties: {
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
      "Continue a finished Codex job/session (`codex exec resume`) with follow-up instructions (e.g. fix review comments, add tests, iterate)." + dispatchGuide,
    inputSchema: {
      type: "object",
      properties: {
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
        acknowledge_user_interventions: { type: "boolean", default: false },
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
        follow_chain: { type: "boolean", default: true },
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
  codex_classify({ job_id, job_ids = [], ...patch }) {
    if (!Array.isArray(job_ids)) throw new Error("Invalid job_ids");
    return classifyJobs(JOBS_ROOT, job_id === undefined ? job_ids : [job_id, ...job_ids], patch);
  },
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
                ...toolErr?.guard,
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

if (isServer) startServer();

function startServer() {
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
    if (pendingRequests) cleanupOnExit();
    maybeExitAfterStdinClose();
  });

  // Clean up active child processes on exit
  function cleanupOnExit() {
    for (const job of activeJobs.values()) {
      if (job.meta.status === "running") {
        job.cancelRequested = true;
        job.abortBackoff();
        job.meta.status = job.meta.phase = "interrupted";
        job.meta.health = "fatal";
        job.meta.finished_at = nowIso();
        job.meta.recovery.next_retry_at = null;
        job.meta.current_activity = "Supervisor stopped";
        try { writeMeta(job.meta); } catch {}
        job.resolveDone(job.meta);
        if (!job.meta.pid) continue;
        try {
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
}
