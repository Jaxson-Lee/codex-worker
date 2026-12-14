# Codex Worker Monitor

Track local OpenAI Codex CLI jobs launched by the [codex-worker Antigravity plugin](https://github.com/Jaxson-Lee/codex-worker). Install the plugin and start a job, then open **Codex Workers** in the Activity Bar.

- Browse jobs by workspace and Antigravity conversation title, or switch to a flat list.
- Check running counts in the status bar and follow live logs from the sidebar.
- Inspect changed files and Git diffs, open results, or request cancellation from the job menu.

## Settings

| Setting | Default | Purpose |
| --- | --- | --- |
| `codexWorker.jobsDir` | Empty | Uses `CODEX_WORKER_JOBS_DIR` or `~/.gemini/codex-worker-jobs`. Set this to the plugin's job directory if no jobs appear. |
| `codexWorker.pollIntervalMs` | 1500 | Refresh interval in milliseconds (500–10000). |
| `codexWorker.maxJobs` | 30 | Maximum jobs displayed. |
| `codexWorker.notifyOnComplete` | true | Notify on completion or failure. |
| `codexWorker.groupBy` | workspace-session | Choose `workspace-session` or `flat`. |
| `codexWorker.onlyCurrentWorkspace` | false | Limit jobs to open workspace folders. |
