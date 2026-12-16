# Codex Worker Monitor · v1.6.0

Track local OpenAI Codex CLI jobs launched by the [codex-worker Antigravity plugin](https://github.com/Jaxson-Lee/codex-worker). Install the plugin and start a job, then open **Codex Workers** in the Activity Bar.

- Browse jobs by workspace and Antigravity conversation title, or switch to a flat list.
- Check running counts in the status bar and follow live logs from the sidebar.
- Inspect changed files and Git diffs, open results, or request cancellation from the chat panel.

## Worker Workbench in 1.6.0

Open a thread card in a workspace pane to see the full Markdown conversation, collapsible steps, Changes and Diagnostics. **Steer** interrupts the current turn and sends new instructions immediately. **Queue** waits for the turn to finish. **Stop** tells the coordinator to leave the job stopped.

Use **Switch Task** to search the current workspace scope, or **Filter by Status** to filter the cards. Completion notifications are batched by scope.

**Open Diff** uses Task Diff Snapshots when both versions are available and falls back to the current Git diff. **Open Current Git Diff** always shows live workspace changes, which may include unrelated edits.

**Resume** sends a follow-up to the same Codex session. **Retry** uses the saved prompt. Both open a linked job through the plugin's `server/worker-ctl.mjs`. For a standalone VSIX, install the plugin under `~/.gemini/config/plugins/codex-worker` and allow the editor to find Node on PATH. For zero-token waiting, run `node server/wait-job.mjs <job_id> --timeout 600` from the plugin root.

The Resilient Job Supervisor identifies reconnects and HTTPS fallback. Its Stall Watchdog flags stalled workers and tracks in-place auto-resume separately from manual follow-ups. Configure the supervisor with the `CODEX_WORKER_` prefix and `MAX_AUTO_RETRIES`, `RETRY_BASE_DELAY_MS`, `STALL_TIMEOUT_SEC`, `RECONNECT_STALL_SEC` or `WATCHDOG_INTERVAL_MS`.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `codexWorker.jobsDir` | Empty | Uses `CODEX_WORKER_JOBS_DIR` or `~/.gemini/codex-worker-jobs`. Set this to the plugin's job directory if no jobs appear. |
| `codexWorker.pollIntervalMs` | 1500 | Fallback polling interval in milliseconds (500–10000). |
| `codexWorker.maxJobs` | 30 | History limit when all running jobs are shown, otherwise the total limit. |
| `codexWorker.notifyOnComplete` | true | Notify on completion or failure. |
| `codexWorker.groupBy` | workspace-session | Choose `workspace-session` or `flat`. |
| `codexWorker.onlyCurrentWorkspace` | false | Limit jobs to open workspace folders. |
| `codexWorker.notificationScope` | visible | Follow workspace scope or include `all` jobs. |
| `codexWorker.notificationMode` | all | Choose `all`, `failures` or `off`. |
| `codexWorker.showAllRunningJobs` | true | Keep running jobs outside the history limit. |
| `codexWorker.confirmCancellation` | true | Ask before requesting cancellation. |
