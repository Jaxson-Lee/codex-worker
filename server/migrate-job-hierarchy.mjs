import os from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { readJobs } from "./retention.mjs";
import { readJsonSafe, resolveSafeJobDir, writeJsonAtomic, withJobLock, isPidAlive } from "./control-protocol.mjs";

const { values } = parseArgs({ options: {
  "dry-run": { type: "boolean" }, apply: { type: "boolean" }, "jobs-dir": { type: "string" },
} });
if (values.apply && values["dry-run"]) throw new Error("Choose --apply or --dry-run");
const root = path.resolve(values["jobs-dir"] || process.env.CODEX_WORKER_JOBS_DIR ||
  path.join(os.homedir(), ".gemini", "codex-worker-jobs"));

function title(slug) {
  return slug.replace(/[-_\s]+/g, " ").trim().replace(/(^| )\p{L}/gu, s => s.toUpperCase());
}

function parseLabel(label) {
  if (typeof label !== "string") return {};
  let m = /^v1[.-]6-mod-([a-z0-9]+)-(.+)$/i.exec(label);
  if (m) return { task_name: "v1.6", mod: "Mod " + m[1].toUpperCase(),
    wave: /^[a-e]/i.test(m[1]) ? "Wave 1" : "Wave 2", label: title(m[2]) };
  m = /^step(\d+)([a-z]?)-(.+)$/i.exec(label);
  if (m) return { task_name: "Step " + m[1], mod: m[2] ? "Step " + m[1] + m[2].toUpperCase() : null,
    label: title(m[3]) };
  m = /^v(\d+)(\d)(\d)-(.+)$/i.exec(label);
  if (m) return { task_name: `v${m[1]}.${m[2]}.${m[3]}`, label: title(m[4]) };
  m = /^demo-(.+)$/i.exec(label);
  if (m) return { task_name: "Demo", label: title(m[1]) };
  m = /^mod-([a-z0-9]+)-(.+)$/i.exec(label);
  return m ? { mod: "Mod " + m[1].toUpperCase(), label: title(m[2]) } : {};
}

const jobs = await readJobs(root);
const byId = new Map(jobs.map(job => [job.job_id, job]));
const terminal = new Set(["completed", "failed", "cancelled", "interrupted"]);
const summary = { dryRun: !values.apply, scanned: jobs.length, changed: 0, skipped: 0, errors: 0, changes: [] };
const fields = ["task_name", "wave", "mod"];
const done = new Set();

function migrate(job) {
  if (!terminal.has(job.status) || isPidAlive(job.pid)) {
    summary.skipped++;
    return;
  }
  const parent = byId.get(job.parent_job_id);
  const ancestor = byId.get(job.root_job_id);
  const inferred = parseLabel(job.original_label ?? job.label);
  const next = { ...job };
  for (const key of fields) {
    if (job[key]?.trim()) continue;
    const value = inferred[key] || parent?.[key]?.trim() || ancestor?.[key]?.trim();
    if (value) next[key] = value.slice(0, 80).trimEnd();
  }
  if (!job.original_label && inferred.label && fields.some(key => !job[key]?.trim())) {
    next.original_label = job.label;
    next.label = inferred.label;
  }
  if (JSON.stringify(job) === JSON.stringify(next)) return;
  if (values.apply) {
    const dir = resolveSafeJobDir(root, job.job_id);
    withJobLock(dir, () => {
      const file = path.join(dir, "meta.json");
      if (JSON.stringify(readJsonSafe(file)) !== JSON.stringify(job))
        throw new Error("Metadata changed during migration");
      writeJsonAtomic(file, next);
    });
  }
  summary.changes.push({
    job_id: job.job_id,
    from: job.label ?? null,
    label: next.label ?? null,
    task_name: next.task_name ?? null,
    wave: next.wave ?? null,
    mod: next.mod ?? null,
  });
  Object.assign(job, next);
  summary.changed++;
}

// Process parents before descendants regardless of directory enumeration order.
for (const job of jobs) {
  const chain = [];
  const seen = new Set();
  let current = job;
  while (current && !done.has(current) && !seen.has(current)) {
    seen.add(current);
    chain.push(current);
    current = byId.get(current.parent_job_id) || byId.get(current.root_job_id);
  }
  for (const member of chain.reverse()) {
    done.add(member);
    try { migrate(member); }
    catch (err) {
      console.error(member.job_id, err.message);
      summary.errors++;
    }
  }
}
console.log(JSON.stringify(summary));
if (summary.errors) process.exitCode = 1;
