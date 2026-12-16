# Worker Hierarchy Tree, Colored Mod Badges & Per-Workspace Retention Spec

- **Target Repository**: `codex-worker`
- **Target Version**: `v1.6.1` (additive on top of `v1.6.0`)
- **Constraints**: Zero external npm dependencies (Node.js >= 20 ESM backend + CommonJS VS Code extension + vanilla Webview JS/CSS + `node:test`).

---

## 1. Frozen Metadata Contract (`meta.json` additive fields)

All three grouping fields are optional strings (trimmed, max 80 chars, `null` when absent). Existing jobs remain 100% backward-compatible.

```jsonc
{
  "task_name": "Desktop Chat UX", // Optional feature/spec task group under an AGY session
  "wave": "Wave 1",               // Optional wave/stage group under a task (or session)
  "mod": "Mod A",                 // Optional module badge displayed on the card & chat header
  "label": "Control Plane"        // Short crisp title (no longer needs task/wave/mod prefixes)
}
```

### Inheritance Rules
- `codex_start`, `codex_review`, and `codex_resume` accept optional `task_name`, `wave`, `mod`.
- On `codex_resume`, `worker-ctl.mjs` (`resume`/`retry`/`steer`/`queue`), and auto-recovery, if `task_name`/`wave`/`mod` are omitted, they inherit automatically from the parent job's `meta.json`.
- `codex_status` (single + list) and `codex_result` expose `task_name`, `wave`, `mod` when present.

---

## 2. Per-Workspace Thread Retention Policy (`server/retention.mjs`)

- **Scope**: Only manages `JOBS_ROOT` (`~/.gemini/codex-worker-jobs/`). Never touches `~/.codex/sessions/`.
- **Default limit**: Keep the **20 newest finished threads per normalized workspace** (`CODEX_WORKER_KEEP_FINISHED_PER_WORKSPACE`, default `20`, range `1–500`; `0` disables auto-pruning).
- **Atomic Thread Grouping**:
  - Group jobs into threads by `session_id || root_job_id || root ancestor job_id` (matching `jobStore.js` grouping).
  - A thread is **protected (never deleted)** if ANY job in the thread has `status === "running"`, has a live `supervisor_pid`/`pid`, or has non-empty `queue.json`, or belongs to the caller's `excludeJobIds`.
  - Finished threads within each normalized workspace (`normalizedPath(original_cwd || cwd)`) are sorted by **thread creation time descending** (earliest `started_at` in the thread, tie-breaking by `rootJobId` descending).
  - Finished threads beyond the top `keepPerWorkspace` are deleted atomically (all member job directories in that thread are removed together via `fs.rm(..., { recursive: true, force: true })` after validating each path stays strictly inside `JOBS_ROOT`).
- **Triggers**:
  1. **Automatic**: Invoked asynchronously (non-blocking, best-effort, guarded by an in-process single-flight flag) when `spawnCodexJob()` launches a new job and on MCP server startup reconciliation.
  2. **Manual (VS Code)**: Command `codexWorker.pruneOldJobs` (toolbar button + command palette) uses setting `codexWorker.keepFinishedPerWorkspace` (default `20`), asks modal confirmation showing how many finished threads/directories will be pruned, then deletes only those excess finished thread directories.

---

## 3. Sidebar Multi-Level Collapsible Tree & Colored Mod Badges

Inside each evenly distributed **Workspace Split Pane** (`flex: 1 1 0; min-height: 160px`), render a collapsible multi-level tree whose leaves are the dynamic Worker Cards:

```text
Workspace Split Pane (even flex height, collapsible)
  └─ Session Node (AGY main conversation, collapsible)
       ├─ [Optional] Task Node (only if task_name is non-empty, collapsible)
       │    ├─ [Optional] Wave Node (only if wave is non-empty, collapsible)
       │    │    └─ Dynamic Worker Card (with colored [Mod] pill + crisp title)
       │    └─ Direct Worker Card (when task_name exists but wave is empty)
       └─ Direct Worker Card (when both task_name and wave are empty)
```

### Rules
1. **Zero empty wrapper layers**: Never render "Uncategorized Task" or "No Wave" dummy nodes; ungrouped threads render directly under their Session (or under Workspace in `flat` mode).
2. **Rollup progress badges**: Session, Task, and Wave tree headers display compact rollup counts (`2 running · 3/5 done`, or `1 failed`) so progress is clear even when collapsed.
3. **Smart default collapse** (overridden by user clicks persisted in `vscode.setState()`):
   - Any branch containing a `running`, `failed`, `interrupted`, `stalled`, or `recovering` thread defaults to **expanded**.
   - Within a workspace, the most recently active Session/Task/Wave defaults to **expanded**; older all-completed Sessions/Tasks/Waves default to **collapsed**.
4. **Deterministic Color-Coded Mod Badges**:
   - Assign each `mod` label a deterministic palette slot `mod-color-0` .. `mod-color-7` (8 distinct high-contrast hues: cyan, emerald, amber, violet, rose, teal, indigo, orange — tuned for both dark and light VS Code themes).
   - Special-case single-letter / numbered suffixes (`Mod A` -> 0, `Mod B` -> 1, `Mod C` -> 2, `Mod D` -> 3, `Mod E` -> 4, `Mod F` -> 5, `Mod G` -> 6, `Mod H` -> 7) so sequential Mods in a Wave ALWAYS get distinct, predictable colors without hash collisions!
   - Render the same colored `Mod` pill badge and `Task / Wave` breadcrumb in the **Chat Panel header** as well.

### Extended `SidebarStatePayload` (Contract 6B extension)
Each `session` object now exposes both `threads` (backward-compatible flat list of all threads in that session) AND `nodes` (structured tree children):
```js
// node.kind === "task" | "wave" | "thread"
{
  kind: "task", // or "wave"
  id: string,   // stable collapse key
  name: string,
  runningCount: number,
  doneCount: number,
  failedCount: number,
  totalCount: number,
  hasAttention: boolean,
  newestAt: number,
  children: [ /* wave nodes or thread nodes */ ]
}
```
And each `thread` card item adds:
```js
{
  taskName: string | null,
  wave: string | null,
  mod: string | null,
  modColorIndex: number | null // 0..7
}
```

---

## 4. One-Time Historical Job Migration Script (`server/migrate-job-hierarchy.mjs`)

- **CLI**: `node server/migrate-job-hierarchy.mjs [--dry-run | --apply] [--jobs-dir <path>]` (defaults to `--dry-run` for safety!).
- **Safety**:
  - Skips any running job or unreadable directory.
  - Preserves original `label` in `original_label` if shortened, never renames directories or alters `job_id`.
  - Uses `writeJsonAtomic()` from `server/control-protocol.mjs`.
  - Idempotent: re-running `--apply` produces 0 further changes.
- **Parsing Rules (for jobs missing `task_name`/`wave`/`mod`)**:
  1. `v1.6-mod-([a-z0-9]+)-(.+)` (or `v1-6-mod-([a-z0-9]+)-(.+)`) → `task_name: "v1.6"`, `mod: "Mod " + UPPER($1)`, `wave`: `"Wave 1"` for A–E / `"Wave 2"` for F+, shortened `label`: cleaned human title from `$2`.
  2. `step(\d+)([a-z]?)-(.+)` → `task_name: "Step " + $1`, `mod`: `$2 ? "Step " + $1 + UPPER($2) : null`, shortened `label`: cleaned `$3`.
  3. `v(\d+)(\d)(\d)-(.+)` (e.g. `v140-session-names-market`) → `task_name: "v$1.$2.$3"`, shortened `label`: cleaned `$4`.
  4. `demo-(.+)` → `task_name: "Demo"`, shortened `label`: cleaned `$1`.
  5. Generic `mod-([a-z0-9]+)-(.+)` → `mod: "Mod " + UPPER($1)`, shortened `label`: cleaned `$2`.
  6. Propagates inferred `{ task_name, wave, mod }` from root/parent to child jobs in the same resume chain if the child lacks them.
