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

### 2. Report Progress Without Spamming
- After `codex_start` or `codex_review`:
  - For quick tasks (< 30-60s), you may call `codex_result(job_id, wait_seconds=30)` once or twice.
  - For longer tasks, report the `job_id` and label to the user, or continue your own parallel work. Do **not** tight-loop poll `codex_status`.
- Whenever the user asks *"how is Codex doing?"* or *"show Codex logs"*:
  - Call `codex_status(job_id)` (or `codex_status()` if they didn't specify a job) and optionally `codex_logs(job_id, mode="timeline", tail=30)`.
  - Summarize in plain language: **status, elapsed time, current activity, recent key commands/file edits, and git diff summary**.
  - If a job fails or appears stuck, inspect `codex_logs(job_id, mode="stderr", tail=40)` before reporting the root cause.

### 3. Verify and Iterate After Completion
Never blindly trust worker edits:
1. Call `codex_result(job_id)` to read Codex's final report and `git_summary`.
2. Inspect key diffs yourself (`git diff`) and run relevant build/test commands if Codex couldn't run them.
3. If fixes or follow-up changes are needed, call `codex_resume(job_id=..., prompt="...")` so Codex retains its full session context instead of starting from scratch.
