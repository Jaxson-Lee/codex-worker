#!/usr/bin/env node
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { text } from "node:stream/consumers";
import path from "node:path";

const failure = err => ({ ok: false, error: err.message });

async function runJob({ action, jobId, prompt }) {
  try {
    const { launchLocalJob } = await import("./codex-mcp.mjs");
    const job = launchLocalJob(action, jobId, prompt);
    const { job_id, parent_job_id, session_id, status, cwd, log_dir } = job.meta;
    process.send({ ok: true, job_id, parent_job_id, session_id, status, cwd, log_dir });
    await job.donePromise;
  } catch (err) {
    if (process.connected) process.send(failure(err));
    process.exitCode = 1;
  }
}

async function main() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      "job-id": { type: "string" }, "jobs-dir": { type: "string" },
      prompt: { type: "string" }, "prompt-stdin": { type: "boolean" },
    },
  });
  const [action] = positionals;
  if (positionals.length !== 1 || !["resume", "retry"].includes(action) || !values["job-id"])
    throw new Error("Expected resume or retry --job-id <id>");
  if (values["prompt-stdin"] && values.prompt !== undefined)
    throw new Error("Choose --prompt or --prompt-stdin");
  if (action === "retry" && (values["prompt-stdin"] || values.prompt !== undefined))
    throw new Error("Retry uses the original prompt.txt");
  const prompt = values["prompt-stdin"] ? await text(process.stdin) : values.prompt;
  const env = { ...process.env };
  if (values["jobs-dir"]) env.CODEX_WORKER_JOBS_DIR = path.resolve(values["jobs-dir"]);
  // IPC carries the prompt privately and acknowledges persisted metadata before detaching.
  const child = fork(fileURLToPath(import.meta.url), ["--run-job"], {
    detached: true, windowsHide: true, stdio: ["ignore", "ignore", "ignore", "ipc"], env,
  });
  try {
    return await new Promise((resolve, reject) => {
      child.once("message", resolve);
      child.once("error", reject);
      child.once("exit", code => reject(new Error("Runner exited before startup (" + code + ")")));
      child.send({ action, jobId: values["job-id"], prompt });
    });
  } finally {
    if (child.connected) child.disconnect();
    child.unref();
  }
}

if (process.argv[2] === "--run-job" && process.send) {
  process.once("message", runJob);
} else {
  const result = await main().catch(failure);
  console.log(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 1;
}
