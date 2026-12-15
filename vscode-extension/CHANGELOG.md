# Changelog

## 1.5.0

- Add a reusable, side-by-side **Worker Detail Webview** with Overview, structured Activity cards, Changes scope switcher, Markdown Result + Follow-up/Resume/Retry controls, and Diagnostics (`stderr` / raw events).
- Add event-driven `fs.watch` hybrid refresh, terminal job metadata caching, content-fingerprint deduplication, workspace-scoped batched notifications, QuickPick task switcher, status filter, and `viewsWelcome` empty/error states.
- Display resilience telemetry in the sidebar and details: `reconnecting`, `degraded_https`, `recovering (X/Y)`, `stalled`, `cancelling`, and idle durations; fix status bar warning/error semantics.
- Support Task Snapshot Diff (`codex-worker-snapshot:`) alongside honest Current Git Diff, plus direct Resume/Retry via `server/worker-ctl.mjs`.

## 1.4.0

- Show Antigravity conversation titles and short IDs in the sidebar, with full IDs in details.
- Label older jobs without session IDs as “Earlier Jobs (Unlabeled)”.
- Add Marketplace metadata, icon and packaging files.

## 1.3.0

- Group jobs by workspace and main session. Add flat mode and a current-workspace filter.
- Highlight running jobs and use a stable extension installation link.

## 1.2.0

- Introduce the sidebar, status bar, live logs, results, Git diffs and cancellation requests.
