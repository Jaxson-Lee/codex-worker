import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_CHAIN_HOPS = 20;
export function validJobId(id) {
  return typeof id === "string" && /^[\w-][\w.-]*$/.test(id) && !id.startsWith("--");
}

export function isTuiActive(meta) {
  return meta?.status === "running" && meta?.phase === "tui_active";
}

export function isUserStop(meta) {
  return meta.cancelled_by === "user" && meta.cancel_reason === "user_stop";
}

export function summarizeInterventions(chain, { maxItems = 10, maxPreviewChars = 200 } = {}) {
  const items = [];
  for (const m of chain) {
    const status = m.status ?? "unknown";
    if (m.actor === "user") {
      const preview = typeof m.prompt_preview === "string" ? m.prompt_preview : "";
      items.push({ job_id: m.job_id, kind: m.intervention_kind || "user_followup",
        prompt_preview: preview.slice(0, Math.max(0, maxPreviewChars)), status });
    }
    if (isUserStop(m)) {
      items.push({ job_id: m.job_id, kind: "user_stop", prompt_preview: "", status });
    }
  }
  return items.slice(Math.max(0, items.length - Math.max(0, maxItems)));
}

function readMeta(root, id) {
  if (!validJobId(id)) throw new Error("Invalid job_id");
  const meta = JSON.parse(fs.readFileSync(path.join(root, id, "meta.json"), "utf8"));
  return { actor: "coordinator", ...meta, job_id: id };
}

// Legacy parents lack forward links. Build the reverse index at most once per walk.
function legacyChildren(root) {
  const children = new Map();
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !validJobId(entry.name)) continue;
    let child;
    try { child = readMeta(root, entry.name); } catch { continue; }
    const parent = child.parent_job_id;
    if (!validJobId(parent)) continue;
    const previous = children.get(parent);
    if (!previous || (Date.parse(child.started_at) || 0) > (Date.parse(previous.started_at) || 0) ||
        ((Date.parse(child.started_at) || 0) === (Date.parse(previous.started_at) || 0) &&
          child.job_id > previous.job_id)) children.set(parent, child);
  }
  return children;
}

export function walkThreadChain(jobsRoot, startJobId, { maxHops = MAX_CHAIN_HOPS } = {}) {
  if (!Number.isSafeInteger(maxHops) || maxHops < 0) throw new Error("Invalid maxHops");
  const chain = [];
  const seen = new Set();
  let id = startJobId, index, chainError = null;
  while (true) {
    const meta = readMeta(jobsRoot, id);
    chain.push(meta);
    seen.add(id);
    let next = meta.superseded_by_job_id || meta.continued_by_job_ids?.at(-1);
    if (!next && meta.continued_by_job_ids == null && meta.status !== "running") {
      index ??= legacyChildren(jobsRoot);
      next = index.get(id)?.job_id;
    }
    if (!next) break;
    if (!validJobId(next)) throw new Error("Invalid successor job_id");
    if (seen.has(next) || chain.length > maxHops) {
      chainError = seen.has(next) ? "Thread cycle detected" : "Thread hop limit exceeded";
      break;
    }
    id = next;
  }
  const interventions = summarizeInterventions(chain);
  const root = chain[0].root_job_id;
  return { rootJobId: validJobId(root) ? root : startJobId, requestedJobId: startJobId,
    latestJobId: id, latestMeta: chain.at(-1), chain, userIntervened: interventions.length > 0,
    interventions, chainError };
}

export function checkResumeGuard(jobsRoot, targetJobId, { acknowledgeUserInterventions = false } = {}) {
  const { latestJobId, latestMeta, chain, chainError } = walkThreadChain(jobsRoot, targetJobId);
  const updates = chain.slice(1);
  const result = { latest_job_id: latestJobId, thread_interventions: summarizeInterventions(updates) };
  let error = chainError;
  if (!error && latestMeta.status === "running") {
    if (isTuiActive(latestMeta)) {
      result.tui_active = true;
      error = `User is actively interacting in Codex TUI (job ${latestJobId}). Wait for the TUI session to exit before resuming.`;
    } else {
      error = "Wait for running job " + latestJobId + " before resuming";
    }
    const script = fileURLToPath(new URL("./wait-job.mjs", import.meta.url));
    result.wait_command = 'node "' + script + '" ' + latestJobId + ' --jobs-dir "' + path.resolve(jobsRoot) + '"';
  } else if (!error && acknowledgeUserInterventions !== true && updates.some(m => m.actor === "user")) {
    error = "Read user interventions and resume " + latestJobId + " or set acknowledge_user_interventions: true";
  }
  return { ...result, ok: !error, allowed: !error, error };
}
