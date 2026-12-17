# Codex Worker Integration

On every `codex_start`, `codex_review`, and `codex_resume`, AGY must supply all four fields even when the user names no waves or modules. Choose a 2-5 word `task_name` for the current user request and reuse it across follow-up batches. Number each parallel or sequential dispatch batch `Wave 1`, `Wave 2`, ... in `wave`. Assign `mod` in launch order, starting with `Mod A`, `Mod B`, ... in each wave. Give each job a crisp short `label` without grouping prefixes. Resumes inherit omitted hierarchy fields.

Use `codex_classify` with `job_id` or `job_ids` to correct or regroup entire existing threads. Supply only fields to change. Use null or an empty string to clear `task_name`, `wave`, or `mod`. For example, `node server/worker-ctl.mjs classify --job-id ID --wave "Wave 2"` moves the thread to Wave 2.

Automatic retention keeps the 20 newest finished worker threads per workspace by default. Running and queued threads are protected. Set `CODEX_WORKER_KEEP_FINISHED_PER_WORKSPACE` to 1–500 to change the limit or 0 to disable pruning. Codex session files are unaffected.

On every `codex_start`, `codex_review` and `codex_resume`, pass `coordinator_id` (current Antigravity Conversation ID from system context) and `coordinator_name` (short topic title, e.g. "Auth Refactor").

When the user asks to delegate coding, analysis, or code review to the local OpenAI Codex CLI — or asks about Codex's available models, status, logs, results, follow-up edits, or cancellation — use the `codex-worker` MCP tools (`codex_models`, `codex_start`, `codex_review`, `codex_resume`, `codex_status`, `codex_logs`, `codex_result`, `codex_cancel`) and activate the `codex-worker` skill.

Never guess Codex model names from memory: omit `model`/`reasoning_effort` to inherit Codex's own default config, or call `codex_models` first to inspect the live model catalog.

Do not ask the user to manually run terminal commands to inspect `~/.codex/sessions` logs when `codex_status` and `codex_logs` are available.

- After `codex_start`, `codex_review` or `codex_resume`, launch the returned `wait_command` with AGY background `run_command` (`WaitMsBeforeAsync: 500`). End your turn and wait for wakeup. On timeout, rearm the watcher for unfinished jobs.
- Never tight-loop poll `codex_result` or `codex_status`. During `reconnecting`, `degraded_https` or `recovering`, keep waiting and never start a duplicate blank worker.
- On `user_stopped_do_not_auto_restart`, never retry, resume or restart automatically. Report that the user stopped the job and ask what to do next.
- On `user_intervened: true`, read `codex_result(latest_job_id)` (use the waiter's tail `job_id`). Treat user instructions in `interventions` and `thread_interventions` as authoritative overrides of the original brief.
- If `codex_resume` blocks a running turn, use its `wait_command` and let the user finish. For a stale job, review the latest result and resume `latest_job_id`. Only set `acknowledge_user_interventions: true` after incorporating the updates.
- For manual recovery of a coordinator job with a `session_id`, check for user intervention first. If still active and under coordinator control, use `codex_cancel(job_id)`, then `codex_resume(job_id=..., prompt="Continue unfinished work")` after termination.
