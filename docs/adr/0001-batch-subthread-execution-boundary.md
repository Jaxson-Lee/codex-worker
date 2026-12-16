# 0001: Batch Subthread Execution Model & Capability Boundary

`codex-worker` intentionally models each delegated task (`codex_start` / `codex_review`) as an isolated **batch subthread** backed by a dedicated `codex exec` session, while supporting short-lived **hot continuation** (`codex_resume` / VS Code `Steer` & `Queue`) strictly within the same task thread. We deliberately do **not** make cross-task, long-lived "persistent workspace teammates" the default orchestration model, because the primary workflow is spec-driven parallel module collaboration where clean context isolation, parallelism, and bounded token cost outweigh cross-task memory.

## Considered Options

### Option A: Batch Subthreads + In-Thread Hot Continuation (Chosen)
- **New task / parallel Mod / independent Code Review** → spawn a fresh isolated Codex session (`codex_start` / `codex_review`).
- **Same-task follow-up, test fixes, or live user steering (`Steer` / `Queue`)** → reuse the active thread's `session_id` (`codex_resume`) while the prompt cache is still warm, then close out the thread once the task finishes.
- **Why chosen**:
  - **Optimal Codex token economics**: In real multi-step runs (10–50 tool calls per task), a fresh session achieves **92%–97% prompt cache hit rates** within the task with minimal cold-start file reads, while avoiding cross-task context snowballing.
  - **Zero-token parent coordination**: Paired with `wait-job.mjs` (0 AGY tokens while waiting) and output truncation guardrails (`codex_result` / `codex_logs`), AGY coordinator overhead stays minimal without tracking stale teammate memory.
  - **Native parallelism & clean review perspective**: Parallel workers require distinct `session_id`s; independent code reviews stay free from author confirmation bias.

### Option B: Default Long-Lived Persistent Teammate per Workspace (Rejected)
- Inspired by Claude Code Agent Teams / AGY `/swarm`, keep a single named Codex session alive across unrelated tasks in the same workspace.
- **Why rejected as default**:
  - **Quadratic-like context snowball ($N \times C_{\text{old}}$)**: Every tool call inside a new task resends the entire accumulated history $C_{\text{old}}$. A 30-step new task on top of a `120k`-token history pays `3.6M` extra cached input tokens—and if the session hits Prompt Cache TTL expiry or triggers context compaction, cached prefixes invalidate into full-price uncached input.
  - **Context pollution & hallucination chains**: Prior debugging dead-ends and outdated assumptions bias later unrelated tasks, causing extra tool calls and hidden rework cost.
  - **No concurrency on one session**: A single `session_id` cannot execute parallel write tasks, conflicting with the primary parallel-Mod workflow.
  - *(Note: If a future workflow genuinely requires persistent named teammates, it should be introduced as an explicit opt-in layer rather than replacing the batch subthread default.)*

## Consequences & System Capability Boundaries

1. **Task granularity discipline**: Because each fresh session incurs a small cold-start read overhead (1–3s process spawn + initial file reads), `codex_start` should be reserved for multi-file implementation, debugging, refactoring, parallel modules, or deep reviews—while tiny single-file edits stay in the AGY coordinator.
2. **Filesystem concurrency boundary (isolated context ≠ isolated disk)**:
   - Parallel batch subthreads sharing the same `cwd` (`worktree: false`) must obey **strictly disjoint file ownership** and must not run concurrent Git write commands (`git add`/`commit`/`checkout`).
   - Whenever parallel tasks may touch overlapping files or need speculative changes, callers must enable **`worktree: true`** for directory-level isolation.
3. **Non-interactive execution & sandbox floor**:
   - `codex exec` runs non-interactively without per-command approval prompts; callers must enforce `-s read-only` (inspection/review) or `-s workspace-write` (coding) and never default to `danger-full-access`.
   - Human-in-the-loop safety is provided via VS Code real-time visibility plus `Stop` / `Steer` / `Queue` controls and AGY handover guards.
4. **Shared host trust boundary & local artifact hygiene**:
   - Subthreads inherit the local user's `~/.codex/config.toml` credentials and configured MCP servers (not container-isolated).
   - Transcripts, events, and task snapshots persist locally under `~/.gemini/codex-worker-jobs/` (and `~/.codex/sessions/`); sensitive workspace files printed by commands can appear in local logs, and finished job directories should be periodically pruned via `Clear Finished Jobs`.
