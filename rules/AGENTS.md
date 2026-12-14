# Codex Worker Integration

On every `codex_start`, `codex_review` and `codex_resume`, pass `coordinator_id` (current Antigravity Conversation ID from system context) and `coordinator_name` (short topic title, e.g. "Auth Refactor").

When the user asks to delegate coding, analysis, or code review to the local OpenAI Codex CLI — or asks about Codex's available models, status, logs, results, follow-up edits, or cancellation — use the `codex-worker` MCP tools (`codex_models`, `codex_start`, `codex_review`, `codex_resume`, `codex_status`, `codex_logs`, `codex_result`, `codex_cancel`) and activate the `codex-worker` skill.

Never guess Codex model names from memory: omit `model`/`reasoning_effort` to inherit Codex's own default config, or call `codex_models` first to inspect the live model catalog.

Do not ask the user to manually run terminal commands to inspect `~/.codex/sessions` logs when `codex_status` and `codex_logs` are available.
