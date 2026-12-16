"use strict";

const fs = require("node:fs");
const { resolveJobsDir } = require("./jobStore");

function createJobWatcher({ store, jobsDir = store.getJobsDir, pollIntervalMs = 1500, debounceMs = 150,
  onTimelineChange, onJobArtifactChange, watch = fs.watch, onError = console.error }) {
  const artifacts = ["meta.json", "timeline.jsonl", "events.jsonl", "queue.json"];
  const handles = new Map(), timers = new Map();
  const changes = new Map();
  let reconcile, interval, stopped = false, root;

  function debounce(key, run) {
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(() => {
      timers.delete(key);
      if (!stopped) Promise.resolve().then(run).catch(onError);
    }, debounceMs));
  }

  function schedule(healthy) {
    const ms = healthy ? Math.max(pollIntervalMs, 5000) : pollIntervalMs;
    if (reconcile && interval === ms) return;
    interval = ms;
    clearTimeout(reconcile);
    reconcile = setTimeout(async () => {
      reconcile = undefined;
      const active = store.getAllJobs().filter(j => j.meta.status === "running");
      try {
        await store.refresh();
        if (!stopped) {
          for (const job of active) {
            await onTimelineChange?.(job.meta.job_id);
            await onJobArtifactChange?.(job.meta.job_id, "meta.json");
          }
        }
      } catch (error) { onError(error); }
      finally { sync(); }
    }, ms);
  }

  function remove(id) {
    handles.get(id)?.close();
    handles.delete(id);
  }

  function sync() {
    if (stopped) return;
    const dir = resolveJobsDir(typeof jobsDir === "function" ? jobsDir() : jobsDir);
    if (root !== dir || store.getDiagnostics().state === "missing_dir") {
      for (const key of handles.keys()) remove(key);
      changes.clear();
      root = dir;
    }
    const desired = new Map([[null, root]]);
    for (const job of store.getAllJobs()) {
      if (job.meta.status === "running") desired.set(job.meta.job_id, job.dir);
    }
    for (const key of handles.keys()) if (!desired.has(key)) remove(key);
    for (const [id, folder] of desired) {
      if (handles.has(id)) continue;
      try {
        const handle = watch(folder, (_event, filename) => {
          if (stopped) return;
          if (!id) return debounce(null, () => store.refresh());
          const name = filename?.toString();
          if (name && !artifacts.includes(name)) return;
          if (!changes.has(id)) changes.set(id, new Set());
          for (const file of name ? [name] : artifacts) changes.get(id).add(file);
          debounce(id, async () => {
            const files = changes.get(id);
            if (!files) return;
            changes.delete(id);
            await store.refreshJob(id);
            if (!stopped && onJobArtifactChange && dir === root)
              await Promise.all([...files].map(file => onJobArtifactChange(id, file)));
          });
          if ((!name || name === "timeline.jsonl") && onTimelineChange)
            debounce("timeline:" + id, () => onTimelineChange(id));
        });
        handles.set(id, handle);
        handle.on("error", () => {
          if (handles.get(id) !== handle || stopped) return;
          remove(id);
          schedule(false);
        });
      } catch { /* Retry unavailable directories during reconciliation. */ }
    }
    schedule(handles.size === desired.size);
  }

  const subscription = store.onDidChange(sync);
  sync();
  const ready = store.refresh().then(sync);
  return {
    ready,
    dispose() {
      stopped = true;
      subscription.dispose();
      changes.clear();
      clearTimeout(reconcile);
      for (const timer of timers.values()) clearTimeout(timer);
      for (const id of handles.keys()) remove(id);
    },
  };
}

module.exports = { createJobWatcher };
