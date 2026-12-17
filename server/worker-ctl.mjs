#!/usr/bin/env node
import { fork, execFileSync } from "node:child_process";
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
  cancel, steer, steerAck, queue, queuedItems,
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

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "task-name": { type: "string" }, wave: { type: "string" }, mod: { type: "string" }, label: { type: "string" },
      "job-id": { type: "string" }, "jobs-dir": { type: "string" },
      prompt: { type: "string" }, "prompt-stdin": { type: "boolean" },
      actor: { type: "string" }, reason: { type: "string" }, "item-id": { type: "string" },
    },
  });
  const [action] = positionals;
  const jobId = values["job-id"];
  if (positionals.length !== 1 || !["classify", "resume", "retry", "queue", "queue-remove", "steer", "cancel"].includes(action))
    throw new Error("Expected classify, cancel, steer, queue, queue-remove, resume or retry");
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
  if (action === "classify") {
    process.env.CODEX_WORKER_JOBS_DIR = root;
    const { classifyJobs } = await import("./codex-mcp.mjs");
    return { job_id: jobId, ...classifyJobs(root, [jobId], {
      task_name: values["task-name"], wave: values.wave, mod: values.mod, label: values.label,
    }) };
  }
  const intervention = action === "steer" || action === "queue";
  const actor = values.actor ?? (intervention || values.reason === "user_stop" ? "user" : "coordinator");
  if (!["user", "coordinator"].includes(actor) || (intervention && actor !== "user"))
    throw new Error("Invalid actor");
  const reason = actor === "user" ? "user_stop" : "coordinator_cancel";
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
        if (actor === "user") record(dir, meta, "USER_STOP", "Stopped by user");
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
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
