---
name: codex-worker
description: >-
  Orchestrate the local OpenAI Codex CLI asynchronously via the codex-worker
  MCP server. Use when the user asks to delegate coding, debugging, refactoring,
  or independent code review to Codex, or wants to check Codex job status,
  readable timeline logs, final results, resume a session, or cancel a job.
---

# Codex Worker Orchestration Guide

Use the `codex-worker` MCP tools to treat local Codex as an asynchronous specialist worker while you remain the coordinator responsible for planning, task framing, progress reporting, and final verification.

## Available MCP Tools

On every `codex_start`, `codex_review`, and `codex_resume`, AGY must supply all four fields even when the user names no waves or modules. Choose a 2-5 word `task_name` for the current user request and reuse it across follow-up batches. Number each parallel or sequential dispatch batch `Wave 1`, `Wave 2`, ... in `wave`. Assign `mod` in launch order, starting with `Mod A`, `Mod B`, ... in each wave. Give each job a crisp short `label` without grouping prefixes. Resumes inherit omitted hierarchy fields.

Use `codex_classify` with `job_id` or `job_ids` to correct or regroup entire existing threads. Supply only fields to change. Use null or an empty string to clear `task_name`, `wave`, or `mod`. For example, `node server/worker-ctl.mjs classify --job-id ID --wave "Wave 2"` moves the thread to Wave 2.

Automatic retention keeps the 20 newest finished worker threads per workspace by default. Running and queued threads are protected. Set `CODEX_WORKER_KEEP_FINISHED_PER_WORKSPACE` to 1–500 to change the limit or 0 to disable pruning. Codex session files are unaffected.

Always pass both fields to `codex_start`, `codex_review` and `codex_resume`. Set `coordinator_id` to the current Antigravity Conversation ID from system context and `coordinator_name` to a short, human-readable conversation title such as "Auth Refactor".

| Tool | Purpose |
| :--- | :--- |
| `codex_models` | Dynamically inspect local Codex CLI version, default `model`/`reasoning_effort`, and live available models from `~/.codex/models_cache.json`. |
| `codex_start` | Start an async `codex exec --json` coding or analysis job; returns `job_id` immediately. |
| `codex_review` | Start an async `codex exec review` job (`uncommitted`, `base`, `commit`, or `custom`). |
| `codex_resume` | Send follow-up instructions to a finished job/session (`codex exec resume`). |
| `codex_status` | Get live status, current activity, recent steps, and `git diff --stat` for one `job_id`, or list all recent jobs when `job_id` is omitted. |
| `codex_logs` | Read human-readable `timeline` steps, `raw` JSONL events, or `stderr` diagnostics. |
| `codex_result` | Fetch full final output, `session_id`, token usage, and git summary. Supports `wait_seconds` (0-120) for short tasks. |
| `codex_cancel` | Cleanly terminate a running job and its full process tree. |

## Token & Quota Conservation Discipline

Follow these rules so delegating to Codex genuinely saves the main agent's context and quota rather than increasing round-trip cost:

- **Delegate heavy work, do tiny edits yourself**: Use Codex for multi-file implementation, refactoring, iterative build/test debugging, and deep code reviews. Handle small 1-file / few-line edits directly.
- **Do not double-read the codebase**: Give Codex the goal, entry file paths, constraints, and verification commands. Do **not** read large source files into your own context just to paste them into `codex_start` — let Codex read them in its own isolated context.
- **Request concise final summaries**: Ask Codex in the prompt to end with a brief structured summary (modified files, verification results, remaining risks) instead of dumping full file contents.
- **Prefer `timeline` logs**: Only call `codex_logs(mode="stderr")` or `mode="raw"` when debugging failures. If `codex_result` or `codex_logs` reports `truncated: true`, inspect the returned `final_message_file` / `log_file` selectively rather than requesting huge outputs repeatedly.

## Recommended Workflow

### 1. Choose Model Dynamically (Never Guess Model Names)
- **Default**: Omit `model` and `reasoning_effort` so Codex automatically uses whatever latest default the user configured in `~/.codex/config.toml`.
- **When overriding** (user asks for a faster/stronger/specific model, or asks what models Codex has): Call `codex_models` first to read the live `slug`, `description`, `priority`, and `supported_reasoning_levels` directly from Codex's own cache — never hardcode or guess model slugs from memory.

### 2. Prepare a Crisp Task Brief Before Calling `codex_start`
Always give Codex enough concrete context so it executes cleanly on the first try:
- **Exact `cwd`**: Always pass the absolute workspace path.
- **Right `sandbox` level**:
  - `read-only` for investigation, architecture critique, or code review.
  - `workspace-write` (default) for implementation, refactoring, and writing tests.
  - Only use `danger-full-access` if the user explicitly requests it.
- **Use `worktree: true`** when running multiple Codex jobs in parallel on the same repository or trying speculative refactors.
- **Prompt structure**: State the goal, target files/modules, constraints, and verification commands Codex should run before finishing.

### 3. Report Progress Without Spamming
- After `codex_start`, `codex_review` or `codex_resume`, launch the returned `wait_command` with AGY background `run_command` (`WaitMsBeforeAsync: 500`). End your turn and wait for wakeup. On timeout, rearm the watcher for unfinished jobs.
- Never tight-loop poll `codex_result` or `codex_status`. During `reconnecting`, `degraded_https` or `recovering`, keep waiting and never start a duplicate blank worker.
- On `user_stopped_do_not_auto_restart`, never retry, resume or restart automatically. Report that the user stopped the job and ask what to do next.
- On `user_intervened: true`, read `codex_result(latest_job_id)` (use the waiter's tail `job_id`). Treat user instructions in `interventions` and `thread_interventions` as authoritative overrides of the original brief.
- If `codex_resume` blocks a running turn, use its `wait_command` and let the user finish. For a stale job, review the latest result and resume `latest_job_id`. Only set `acknowledge_user_interventions: true` after incorporating the updates.
- For manual recovery of a coordinator job with a `session_id`, check for user intervention first. If still active and under coordinator control, use `codex_cancel(job_id)`, then `codex_resume(job_id=..., prompt="Continue unfinished work")` after termination.
- Whenever the user asks *"how is Codex doing?"* or *"show Codex logs"*:
  - Call `codex_status(job_id)` (or `codex_status()` if they didn't specify a job) and optionally `codex_logs(job_id, mode="timeline", tail=20)`.
  - Summarize in plain language: **status, elapsed time, current activity, and recent key commands/file edits** (only pass `include_git_diff_stat: true` when the user specifically wants live diff stats before completion).
  - If a job fails or appears stuck, inspect `codex_logs(job_id, mode="stderr", tail=30)` before reporting the root cause.

### 4. Verify and Iterate After Completion
Never blindly trust worker edits:
1. Call `codex_result(job_id)` to read Codex's final report and `git_summary`.
2. Inspect key diffs yourself (`git diff`) and run relevant build/test commands if Codex couldn't run them.
3. If fixes or follow-up changes are needed, call `codex_resume(job_id=..., prompt="...")` so Codex retains its full session context instead of starting from scratch.
