#!/usr/bin/env node
import { fork, execFileSync, spawn } from "node:child_process";
import { walkThreadChain } from "./thread-chain.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { text } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  resolveSafeJobDir, readJsonSafe, writeJsonAtomic, withJobLock, isPidAlive,
  cancel, steer, steerAck, queue, queuedItems, TUI_TAKEOVER, takeoverSuccessor,
} from "./control-protocol.mjs";

const failure = err => ({ ok: false, error: err.message });
const now = () => new Date().toISOString();

async function runJob({ action, jobId, prompt, actor }) {
  try {
    const { launchLocalJob } = await import("./codex-mcp.mjs");
    const job = launchLocalJob(action, jobId, prompt, { actor });
    const { job_id, parent_job_id, root_job_id, session_id, status, cwd, log_dir } = job.meta;
    process.send({ ok: true, job_id, parent_job_id, root_job_id, session_id, status, cwd, log_dir });
    await job.donePromise;
  } catch (err) {
    if (process.connected) process.send(failure(err));
    process.exitCode = 1;
  }
}

async function detach(root, request) {
  const child = fork(fileURLToPath(import.meta.url), ["--run-job"], {
    detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"],
    env: { ...process.env, CODEX_WORKER_JOBS_DIR: root },
  });
  try {
    return await new Promise((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", code => reject(new Error("Runner exited before startup (" + code + ")")));
      child.send(request);
    });
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

function stopOrphan(pid) {
  if (!isPidAlive(pid)) return;
  if (pid === process.pid || pid === process.ppid || pid === 1) throw new Error("Invalid child PID");
  try {
    if (process.platform === "win32") {
      try {
        execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 4000 });
      } catch {
        if (isPidAlive(pid)) process.kill(pid, "SIGKILL");
      }
    } else {
      try { process.kill(-pid, "SIGKILL"); }
      catch { process.kill(pid, "SIGKILL"); }
    }
  } catch (err) {
    if (isPidAlive(pid)) throw err;
  }
}

function record(dir, meta, kind, summary) {
  meta.stats ??= {};
  meta.stats.events = (meta.stats.events || 0) + 1;
  fs.appendFileSync(path.join(dir, "timeline.jsonl"),
    JSON.stringify({ seq: meta.stats.events, ts: now(), kind, summary }) + "\n");
}

async function sessionTail(root, id) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const { latestMeta: parent, chainError } = walkThreadChain(root, id);
    if (chainError) throw new Error(chainError);
    if (typeof parent.session_id === "string" && parent.session_id.trim()) {
      if (!/^[\w][\w.-]*$/.test(parent.session_id)) throw new Error("Invalid session_id");
      return parent;
    }
    if (parent.status !== "running" || Date.now() >= deadline)
      throw new Error("No session_id available for job " + parent.job_id);
    await sleep(50);
  }
}

async function linkParent(root, meta) {
  const dir = resolveSafeJobDir(root, meta.parent_job_id);
  const file = path.join(dir, "meta.json");
  const deadline = Date.now() + 5000;
  let requested = false;
  let orphanStopped = false;
  for (;;) {
    const linked = withJobLock(dir, () => {
      const parent = readJsonSafe(file);
      if (parent?.job_id !== meta.parent_job_id || parent.session_id !== meta.session_id)
        throw new Error("Parent session changed");
      if (parent.status !== "running" && parent.superseded_by_job_id === meta.job_id) {
        if (!isPidAlive(parent.pid)) return true;
        if (Date.now() >= deadline) throw new Error("Parent process still holds the Codex session");
        return false;
      }
      if (parent.superseded_by_job_id || parent.continued_by_job_ids?.length)
        throw new Error("Parent already has a successor");
      if (parent.status !== "running") {
        (parent.continued_by_job_ids ??= []).push(meta.job_id);
        writeJsonAtomic(file, parent);
        return true;
      }
      const pending = cancel.read(dir);
      if (!requested) {
        if (pending || steer.read(dir)) throw new Error("Parent control request already pending");
        cancel.write(dir, { actor: "user", reason: TUI_TAKEOVER,
          successor_job_id: meta.job_id, requested_at: now() });
        requested = true;
      } else if (pending?.successor_job_id !== meta.job_id) {
        throw new Error("Takeover request replaced");
      }
      if (!isPidAlive(parent.supervisor_pid)) {
        if (!orphanStopped) {
          try { stopOrphan(parent.pid); }
          catch (err) { cancel.remove(dir); throw err; }
        }
        orphanStopped = true;
        if (!isPidAlive(parent.pid)) {
          Object.assign(parent, { status: "cancelled", phase: "cancelled", health: "healthy",
            cancelled_by: "user", cancel_reason: TUI_TAKEOVER, finished_at: now(),
            superseded_by_job_id: meta.job_id, current_activity: "User took over in Codex TUI" });
          record(dir, parent, "USER_TUI_TAKEOVER", parent.current_activity);
          writeJsonAtomic(file, parent);
          cancel.remove(dir);
          return true;
        }
      }
      if (Date.now() >= deadline) {
        if (cancel.read(dir)?.successor_job_id === meta.job_id) cancel.remove(dir);
        throw new Error("Timed out waiting for parent to release the Codex session");
      }
      return false;
    });
    if (linked) return;
    await sleep(50);
  }
}

// Search recent date directories first. Never follow links or load an entire long session.
function rolloutTail(session) {
  const home = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const dirs = [path.join(home, "sessions")];
  let remaining = 20000;
  while (dirs.length && remaining > 0) {
    const dir = dirs.pop();
    const subdirs = [];
    try {
      if (!fs.lstatSync(dir).isDirectory()) continue;
      const stream = fs.opendirSync(dir);
      try {
        for (let entry; remaining-- > 0 && (entry = stream.readSync());) {
          const file = path.join(dir, entry.name);
          if (entry.isDirectory()) subdirs.push(file);
          if (!entry.isFile() || !(entry.name === session + ".jsonl" ||
              entry.name.endsWith("-" + session + ".jsonl"))) continue;
          const fd = fs.openSync(file, "r");
          try {
            const size = fs.fstatSync(fd).size;
            const bytes = Buffer.alloc(Math.min(size, 8 * 1024 * 1024));
            const n = fs.readSync(fd, bytes, 0, bytes.length, size - bytes.length);
            return bytes.toString("utf8", 0, n);
          } finally { fs.closeSync(fd); }
        }
      } finally { stream.closeSync(); }
    } catch { /* Missing or inaccessible rollout. */ }
    dirs.push(...subdirs.sort());
  }
  return "";
}

function readMessages(session, started) {
  const prompts = [];
  let reply = "";
  let previous;
  for (const line of rolloutTail(session).split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!(Date.parse(event?.timestamp) >= started)) continue;
    const p = event.payload;
    let role, message;
    if (event.type === "response_item" && p?.type === "message") {
      role = p.role;
      message = Array.isArray(p.content) ? p.content.map(part => part?.text).join("\n") : p.content;
    } else if (event.type === "event_msg" && ["agent_message", "user_message"].includes(p?.type)) {
      role = p.type === "user_message" ? "user" : "assistant";
      message = p.message;
    }
    if (typeof message !== "string" || !message.trim()) continue;
    // Codex can emit both event_msg and response_item for the same turn.
    if (role === "user" && !(previous === "user" && prompts.at(-1) === message)) prompts.push(message);
    if (role === "assistant") reply = message;
    previous = role;
  }
  return { prompt: prompts.join("\n\n"), reply };
}

async function attachTui(root, id, bin) {
  const parent = await sessionTail(root, id);
  process.env.CODEX_WORKER_JOBS_DIR = root;
  const { CODEX_BIN, unwrapWindowsCmdShim, boundedCapture, captureBaseline, captureChanges } =
    await import("./codex-mcp.mjs");
  const command = unwrapWindowsCmdShim(bin || CODEX_BIN);
  const jobId = "tui-" + randomUUID();
  const dir = resolveSafeJobDir(root, jobId);
  const file = path.join(dir, "meta.json");
  const meta = {
    job_id: jobId, parent_job_id: parent.job_id, root_job_id: parent.root_job_id || parent.job_id,
    session_id: parent.session_id, actor: "user", intervention_kind: TUI_TAKEOVER, mode: "tui",
    status: "running", phase: "tui_active", health: "healthy", started_at: now(),
    supervisor_pid: process.pid, tui_pid: process.pid, pid: null, log_dir: dir,
    cwd: parent.cwd, original_cwd: parent.original_cwd || parent.cwd,
    effective_cwd: parent.effective_cwd || parent.cwd, continued_by_job_ids: [],
    current_activity: "Interactive Codex session", stats: { events: 0 }, files_touched: [], changes_count: 0,
  };
  for (const key of ["workspace_name", "coordinator_id", "coordinator_name", "label", "sandbox", "model", "reasoning_effort"])
    meta[key] = parent[key] ?? null;
  const job = { meta, paths: { dir }, fileActions: new Map() };
  fs.mkdirSync(dir);
  writeJsonAtomic(file, meta);
  let child, started, exitCode = null, signal, timer;
  const forward = sig => {
    signal = sig;
    if (child?.pid && child.exitCode === null && child.signalCode === null) child.kill(sig);
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  try {
    record(dir, meta, "USER_TUI_START", meta.current_activity);
    await linkParent(root, meta);
    await boundedCapture(job, captureBaseline, 4000);
    if (signal) throw new Error("Interrupted before TUI launch");
    const args = ["resume", meta.session_id, "-C", meta.effective_cwd];
    if (meta.model) args.push("-m", meta.model);
    if (meta.sandbox) args.push("-s", meta.sandbox);
    const shim = /\.[cm]?js$/i.test(command);
    if (shim) args.unshift(path.resolve(command));
    started = Date.now();
    child = spawn(shim ? process.execPath : command, args, { cwd: meta.effective_cwd, stdio: "inherit" });
    const closed = new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, sig) => { signal ||= sig; resolve(code); });
    });
    if (child.pid) {
      meta.pid = child.pid;
      try { writeJsonAtomic(file, meta); }
      catch (err) { forward("SIGTERM"); await closed; throw err; }
      timer = setInterval(() => { if (cancel.read(dir) && !signal) forward("SIGTERM"); }, 100);
    }
    exitCode = await closed;
  } catch (err) {
    meta.error = err.message;
    throw err;
  } finally {
    clearInterval(timer);
    try {
      const { prompt = "", reply = "" } = child?.pid ? readMessages(meta.session_id, started) : {};
      const status = exitCode === 0 || prompt || reply ? "completed" : "cancelled";
      Object.assign(meta, { status, phase: status, exit_code: exitCode, signal: signal || null,
        last_message_preview: reply.slice(0, 300), prompt_preview: prompt.slice(0, 300),
        current_activity: meta.error || (status === "completed" ? "TUI completed" : "TUI cancelled") });
      if (child?.pid) await boundedCapture(job, captureChanges, 8000);
      withJobLock(dir, () => {
        try {
          fs.writeFileSync(path.join(dir, "prompt.txt"), prompt, { mode: 0o600 });
          fs.writeFileSync(path.join(dir, "last-message.md"), reply, { mode: 0o600 });
          if (prompt || reply) record(dir, meta, "MESSAGE", meta.last_message_preview || meta.prompt_preview);
          if (meta.changes_count) record(dir, meta, "FILE", meta.files_touched.join(", ").slice(0, 500));
          record(dir, meta, "USER_TUI_EXIT", meta.current_activity);
          const request = cancel.read(dir);
          if (request) {
            meta.cancelled_by = request.actor;
            meta.cancel_reason = request.reason;
            if (request.reason === TUI_TAKEOVER) {
              meta.superseded_by_job_id = takeoverSuccessor(request, jobId);
              record(dir, meta, "USER_TUI_TAKEOVER", "User took over in Codex TUI");
            }
            cancel.remove(dir);
          }
        } finally {
          meta.finished_at = now();
          writeJsonAtomic(file, meta);
        }
      });
    } finally {
      process.off("SIGINT", forward);
      process.off("SIGTERM", forward);
    }
  }
  return { ok: meta.status === "completed", job_id: jobId, status: meta.status, exit_code: exitCode };
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "codex-bin": { type: "string" },
      "job-id": { type: "string" }, "jobs-dir": { type: "string" },
      prompt: { type: "string" }, "prompt-stdin": { type: "boolean" },
      actor: { type: "string" }, reason: { type: "string" }, "item-id": { type: "string" },
    },
  });
  const [action] = positionals;
  const jobId = values["job-id"];
  if (positionals.length !== 1 || !["attach-tui", "resume", "retry", "queue", "queue-remove", "steer", "cancel"].includes(action))
    throw new Error("Expected attach-tui, cancel, steer, queue, queue-remove, resume or retry");
  const root = path.resolve(values["jobs-dir"] || process.env.CODEX_WORKER_JOBS_DIR ||
    path.join(os.homedir(), ".gemini", "codex-worker-jobs"));
  const dir = resolveSafeJobDir(root, jobId);
  const file = path.join(dir, "meta.json");
  function load() {
    const meta = readJsonSafe(file);
    if (meta?.job_id !== jobId) throw new Error("Job not found: " + jobId);
    return meta;
  }
  load();
  if (action === "attach-tui") return attachTui(root, jobId, values["codex-bin"]);
  const intervention = action === "steer" || action === "queue";
  const takeover = values.reason === TUI_TAKEOVER;
  const actor = values.actor ?? (intervention || takeover || values.reason === "user_stop" ? "user" : "coordinator");
  if (!["user", "coordinator"].includes(actor) || (intervention && actor !== "user"))
    throw new Error("Invalid actor");
  const reason = actor === "user" ? (takeover ? TUI_TAKEOVER : "user_stop") : "coordinator_cancel";
  if (values.reason !== undefined && (action !== "cancel" || values.reason !== reason))
    throw new Error("Invalid cancel reason");
  if (values["prompt-stdin"] && values.prompt !== undefined) throw new Error("Choose --prompt or --prompt-stdin");
  if (!intervention && action !== "resume" && (values["prompt-stdin"] || values.prompt !== undefined))
    throw new Error("Unexpected prompt");
  const prompt = values["prompt-stdin"] ? await text(process.stdin) : values.prompt;
  if (intervention && !prompt?.trim()) throw new Error("Empty prompt");
  const request = { action, jobId, prompt, actor };
  if (action === "resume" || action === "retry") return detach(root, request);

  const request_id = randomUUID();
  function submit() {
    const meta = load();
    const running = meta.status === "running";
    const live = running && isPidAlive(meta.supervisor_pid);
    const result = { ok: true, job_id: jobId };
    if (action === "cancel") {
      if (!running) throw new Error("Job is not running");
      cancel.write(dir, { actor, reason, requested_at: now() });
      if (!live) {
        stopOrphan(meta.pid);
        Object.assign(meta, { cancelled_by: actor, cancel_reason: reason, status: "cancelled",
          phase: "cancelled", health: "healthy", finished_at: now(), superseded_by_job_id: null });
        if (actor === "user") {
          if (takeover) record(dir, meta, "USER_TUI_TAKEOVER", "User took over in Codex TUI");
          else record(dir, meta, "USER_STOP", "Stopped by user");
        }
        writeJsonAtomic(file, meta);
        cancel.remove(dir);
      }
      return { ...result, status: meta.status, cancel_reason: reason };
    }
    if (intervention && !live) {
      if (running) stopOrphan(meta.pid);
      return { fallback: true, orphan: running };
    }
    if (action === "steer") {
      if (steer.read(dir)) throw new Error("Steer already pending");
      steer.write(dir, { request_id, actor, prompt, requested_at: now() });
      return null;
    }
    const items = queuedItems(dir);
    if (action === "queue-remove") {
      const index = items.findIndex(item => item.id === values["item-id"]);
      if (!values["item-id"] || index < 0) throw new Error("Queued item not found");
      items.splice(index, 1);
      result.removed = true;
    } else {
      result.queued_item = { id: request_id, created_at: now() };
      items.push({ ...result.queued_item, actor, prompt });
    }
    queue.write(dir, { items });
    meta.queued_count = items.length;
    writeJsonAtomic(file, meta);
    return { ...result, queued_count: items.length };
  }

  let result = withJobLock(dir, submit);
  if (!result) {
    const deadline = Date.now() + 12000;
    while (true) {
      const ack = steerAck.read(dir);
      if (ack?.request_id === request_id) {
        if (!ack.ok) throw new Error(ack.error);
        const child = readJsonSafe(path.join(resolveSafeJobDir(root, ack.job_id), "meta.json"));
        if (!child) throw new Error("Missing successor metadata");
        return { ok: true, job_id: ack.job_id, parent_job_id: jobId, root_job_id: child.root_job_id,
          session_id: child.session_id, mode: "steer" };
      }
      const meta = load();
      if (!isPidAlive(meta.supervisor_pid) || (meta.status !== "running" && !meta.superseded_by_job_id)) {
        result = withJobLock(dir, () => {
          if (steerAck.read(dir)?.request_id === request_id) return null;
          if (steer.read(dir)?.request_id === request_id) steer.remove(dir);
          return submit();
        });
        if (result) break;
      }
      if (Date.now() >= deadline) throw new Error("Timed out waiting for steer acknowledgement");
      await sleep(50);
    }
  }
  if (!result.fallback) return result;
  const child = await detach(root, request);
  if (!child.ok) return child;
  return action === "queue" ? { ...child, dispatched_immediately: true } :
    { ...child, mode: result.orphan ? "steer" : "resume_fallback" };
}

if (process.argv[2] === "--run-job" && process.send) {
  process.once("message", runJob);
} else {
  const result = await main().catch(failure);
  if (process.argv[2] === "attach-tui" && result.error) console.error(result.error);
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
