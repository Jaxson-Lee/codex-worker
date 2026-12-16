import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export function assertValidJobId(id) {
  if (typeof id !== "string" || !/^[\w-][\w.-]*$/.test(id) ||
      (process.platform === "win32" && id.endsWith("."))) throw new Error("Invalid job ID");
  return id;
}

export function resolveSafeJobDir(root, id) {
  const dir = path.resolve(root, assertValidJobId(id));
  if (path.relative(root, dir) !== id || fs.lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink())
    throw new Error("Unsafe job directory");
  return dir;
}

export function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err.code === "EPERM"; }
}

const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function retryBusy(operation) {
  for (let i = 0; ; i++) {
    try { return operation(); }
    catch (err) {
      if (i === 4 || !["EPERM", "EBUSY", "EACCES"].includes(err.code)) throw err;
      pause(5 * 2 ** i);
    }
  }
}

export function writeJsonAtomic(file, data) {
  const tmp = path.join(path.dirname(file),
    "." + path.basename(file) + "." + process.pid + "." + randomUUID() + ".tmp");
  try {
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { flag: "wx", mode: 0o600 });
    retryBusy(() => fs.renameSync(tmp, file));
  } finally {
    if (fs.existsSync(tmp)) retryBusy(() => fs.unlinkSync(tmp));
  }
}

export function readJsonSafe(file, fallback = null) {
  try { return JSON.parse(retryBusy(() => fs.readFileSync(file, "utf8"))); }
  catch { return fallback; }
}

function control(name) {
  return {
    read: dir => readJsonSafe(path.join(dir, name)),
    write: (dir, value) => writeJsonAtomic(path.join(dir, name), value),
    remove: dir => retryBusy(() => fs.rmSync(path.join(dir, name), { force: true })),
  };
}

export const cancel = control("cancel.json");
export const TUI_TAKEOVER = "user_tui_takeover";

export function takeoverSuccessor(request, parentId) {
  if (request?.reason !== TUI_TAKEOVER || request.successor_job_id === parentId) return null;
  try { return assertValidJobId(request.successor_job_id); }
  catch { return null; } // A malformed link must not prevent stopping the job.
}
export const steer = control("steer.json");
export const steerAck = control("steer.ack.json");
export const queue = control("queue.json");

export function queuedItems(dir) {
  if (!fs.existsSync(path.join(dir, "queue.json"))) return [];
  const items = queue.read(dir)?.items;
  if (!Array.isArray(items)) throw new Error("Invalid queue.json");
  return items;
}

// Synchronous critical sections only. The owner filename lets contenders
// reclaim a crashed writer without unlinking a replacement owner's file.
const held = new Set();
export function withJobLock(dir, operation) {
  if (held.has(dir)) return operation();
  const lock = path.join(dir, ".control-lock");
  const owner = path.join(lock, String(process.pid));
  const deadline = Date.now() + 5000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      fs.writeFileSync(owner, "");
      break;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      if (Date.now() >= deadline) throw new Error("Job control lock timeout");
      try {
        const [pid] = fs.readdirSync(lock);
        if (pid && /^\d+$/.test(pid) && !isPidAlive(Number(pid))) {
          fs.unlinkSync(path.join(lock, pid));
          fs.rmdirSync(lock);
        } else if (!pid && Date.now() - fs.statSync(lock).mtimeMs > 2000) {
          fs.rmdirSync(lock);
        }
      } catch { /* Owner or another contender moved first. */ }
      pause(10);
    }
  }
  held.add(dir);
  try { return operation(); }
  finally {
    held.delete(dir);
    retryBusy(() => fs.unlinkSync(owner));
    retryBusy(() => fs.rmdirSync(lock));
  }
}
