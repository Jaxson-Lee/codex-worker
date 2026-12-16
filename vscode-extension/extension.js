"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { createJobStore, deriveDisplayState } = require("./src/data/jobStore");
const { createJobWatcher } = require("./src/data/jobWatcher");
const { readTimelineIncremental, formatTimelineLine } = require("./src/data/timelineReader");
const { createDiffService } = require("./src/services/diffService");
const { createControlClient } = require("./src/services/controlClient");
const { createWorkersSidebarViewProvider } = require("./src/views/workersSidebarView");
const { createStatusBarController } = require("./src/views/statusBar");
const { createNotificationService } = require("./src/views/notifications");
const { createWorkerChatManager } = require("./src/views/workerChatPanel");
const { createTranscriptBuilder } = require("./src/data/transcriptBuilder");
const { renderSafeMarkdown } = require("./src/views/markdownSafe");

function createLogs(window) {
  const channels = new Map();
  function update(id) {
    const entry = channels.get(id);
    if (!entry) return;
    // Serialize overlapping watcher events so each complete line appears once.
    entry.pending = entry.pending.then(async () => {
      if (channels.get(id) !== entry) return;
      entry.offset = await readTimelineIncremental(entry.dir, entry.offset, event => {
        if (channels.get(id) === entry) entry.channel.appendLine(formatTimelineLine(event));
      });
    }).catch(console.error);
    return entry.pending;
  }
  function remove(id) {
    channels.get(id).channel.dispose();
    channels.delete(id);
  }
  return {
    open(job) {
      const id = job.meta.job_id;
      let entry = channels.get(id);
      if (entry && entry.dir !== job.dir) { remove(id); entry = undefined; }
      channels.delete(id);
      if (channels.size >= 8) remove(channels.keys().next().value);
      entry ??= { dir: job.dir, pending: Promise.resolve(), channel: window.createOutputChannel("Codex " + id) };
      channels.set(id, entry);
      entry.channel.show(true);
      return update(id);
    },
    update,
    dispose() { for (const id of channels.keys()) remove(id); },
  };
}

let active;
function deactivate() { active?.dispose(); }
function activate(context) { return activateWithVscode(context, require("vscode")); }

function activateWithVscode(context, vscode) {
  deactivate();
  const resources = [];
  const own = resource => { resources.push(resource); return resource; };
  const lifecycle = active = {
    dispose() {
      if (active === lifecycle) active = undefined;
      while (resources.length) resources.pop().dispose();
    },
  };
  context.subscriptions.push(lifecycle);
  const { workspace, window, commands, Uri } = vscode;
  const config = () => workspace.getConfiguration("codexWorker");
  const execute = (name, ...args) => commands.executeCommand(name, ...args);
  const store = own(createJobStore({ vscode }));
  const deps = { vscode, store };
  const diffService = own(createDiffService(deps));
  const controlClient = own(createControlClient({ ...deps, extensionPath: context.extensionPath }));
  const extensionUri = context.extensionUri || Uri.file(context.extensionPath || __dirname);
  const transcriptBuilder = createTranscriptBuilder({ diffService, renderSafeMarkdown });
  own(createStatusBarController(deps));
  own(createNotificationService(deps));
  const logs = own(createLogs(window));
  own(store.onJobTransition(({ job }) => logs.update(job.meta.job_id)));

  function syncContext() {
    const { state } = store.getDiagnostics();
    const hasJobs = store.getAllJobs().length > 0;
    const hasVisibleJobs = store.getVisibleJobs().length > 0;
    const values = {
      hasJobs, hasVisibleJobs, filteredEmpty: state === "ok" && hasJobs && !hasVisibleJobs,
      dirMissing: state === "missing_dir", dirError: state === "read_error",
      onlyCurrentWorkspace: config().get("onlyCurrentWorkspace", false),
      groupByFlat: config().get("groupBy") === "flat", statusFilterActive: store.getStatusFilter() !== "all",
    };
    for (const [key, value] of Object.entries(values)) execute("setContext", "codexWorker." + key, value);
  }
  own(store.onDidChange(syncContext));
  syncContext();

  const revealDir = dir => execute("revealFileInOS", Uri.file(dir));
  const openFile = item => execute("vscode.open", item.resourceUri || item);
  async function openArtifact(job, name, preview = false) {
    const file = Uri.file(path.join(job.dir, name));
    try { await fs.access(file.fsPath); }
    catch (error) {
      if (error.code !== "ENOENT") throw error;
      return window.showInformationMessage("No " + name + " exists for this job.");
    }
    if (!preview) return openFile(file);
    try { return await execute("markdown.showPreview", file); }
    catch { return window.showTextDocument(await workspace.openTextDocument(file)); }
  }
  const tuiTerminals = new Map();
  if (window.onDidCloseTerminal) own(window.onDidCloseTerminal(closed => {
    for (const [key, terminal] of tuiTerminals) {
      if (terminal === closed) tuiTerminals.delete(key);
    }
  }));
  function openInTui(jobOrItem) {
    if (!jobOrItem) return switchTask(openInTui);
    const job = jobOf(jobOrItem);
    const thread = store.getThreadByJobId(job.meta.job_id);
    const { meta } = thread?.latestJob || job;
    const threadKey = thread?.threadKey || meta.session_id || meta.job_id;
    const existing = tuiTerminals.get(threadKey);
    if (existing) return existing.show(false);
    if (!meta.session_id) {
      return window.showWarningMessage("The Codex session is still starting. Try again shortly.");
    }
    const terminal = window.createTerminal({
      name: "Codex TUI · " + (meta.label || meta.job_id),
      cwd: meta.effective_cwd || meta.cwd,
      shellPath: process.execPath,
      shellArgs: [controlClient.resolveWorkerCtlPath(), "attach-tui", "--job-id", meta.job_id,
        "--jobs-dir", store.getJobsDir()],
      location: config().get("tuiLocation", "editor") === "panel"
        ? vscode.TerminalLocation?.Panel : vscode.TerminalLocation?.Editor,
    });
    tuiTerminals.set(threadKey, terminal);
    terminal.show(false);
  }
  const actions = {
    openInTui,
    openLogs: job => logs.open(job),
    openStderr: job => openArtifact(job, "stderr.log"),
    openRawEvents: job => openArtifact(job, "events.jsonl"),
    openJobDir: job => revealDir(job.dir),
    openResultFile: job => openArtifact(job, "last-message.md", true),
    openFile: (job, file) => openFile(Uri.file(path.resolve(job.meta.effective_cwd || job.meta.cwd, file))),
    copyText: text => vscode.env.clipboard.writeText(text),
  };
  const chatManager = own(createWorkerChatManager({ ...deps, actions, controlClient, diffService,
    extensionUri, transcriptBuilder }));
  const sidebarProvider = own(createWorkersSidebarViewProvider({
    ...deps, extensionUri, controlClient, actions: {
      ...actions, openThread: job => openDetails(job),
      openThreadDiff: job => openDetails(job, "changes"),
    },
  }));
  own(window.registerWebviewViewProvider("codexWorker.workersView", sidebarProvider, {
    webviewOptions: { retainContextWhenHidden: true },
  }));
  const jobOf = item => item.job || item;
  function openDetails(item, tab) {
    const job = jobOf(item);
    if (job.meta.status === "failed") store.markFailuresSeen();
    return chatManager.open(job, tab);
  }
  async function launch(request) {
    const reply = await request;
    await store.refresh(true);
    chatManager.open(store.getJob(reply.job_id) || reply.job_id);
    return reply;
  }
  async function switchTask(open = openDetails) {
    const choices = store.getScopedJobs().map(job => {
      const m = job.meta;
      const elapsed = Math.max(0, Math.floor(((Date.parse(m.finished_at) || Date.now()) - Date.parse(m.started_at)) / 1000));
      return { job, label: m.label || m.job_id, detail: m.current_activity,
        description: [deriveDisplayState(m, store.isCancelling(m.job_id)).label,
          m.workspace_name || m.original_cwd || m.cwd, (elapsed || 0) + "s"].join(" · ") };
    });
    const pick = await window.showQuickPick(choices, { matchOnDescription: true, matchOnDetail: true });
    if (pick) return open(pick.job);
  }
  function update(key, value) {
    const settings = config();
    const target = settings.inspect(key)?.workspaceValue !== undefined
      ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    return settings.update(key, value, target);
  }
  const handlers = {
    refresh: () => store.refresh(true),
    reveal() { store.markFailuresSeen(); return execute("codexWorker.workersView.focus"); },
    openDetails, switchTask: () => switchTask(),
    async filterStatus() {
      const pick = await window.showQuickPick(["all", "running", "attention", "failed", "completed"]);
      if (pick) store.setStatusFilter(pick);
    },
    clearStatusFilter: () => store.setStatusFilter("all"),
    showAllWorkspaces: () => update("onlyCurrentWorkspace", false),
    toggleWorkspaceFilter: () => update("onlyCurrentWorkspace", !config().get("onlyCurrentWorkspace")),
    toggleGroupBy: () => update("groupBy", config().get("groupBy") === "flat" ? "workspace-session" : "flat"),
    openJobsDir: () => revealDir(store.getJobsDir()),
    openSettings: () => execute("workbench.action.openSettings", "codexWorker"),
    openJobDirectory: actions.openJobDir,
    openInTui,
    openLogs: item => openDetails(item, "diagnostics"),
    openOutputChannel: item => actions.openLogs(jobOf(item)),
    openStderr: actions.openStderr,
    openRawEvents: actions.openRawEvents, openResult: actions.openResultFile, openFile,
    openDiff: item => diffService.openBestDiff(item.job, item.filePath),
    openCurrentGitDiff: item => diffService.openCurrentGitDiff(item.job, item.filePath),
    cancelJob: item => controlClient.cancelJob(jobOf(item)),
    async resumeJob(item) {
      const prompt = await window.showInputBox({ prompt: "Follow-up instructions for Codex" });
      if (prompt?.trim()) return launch(controlClient.resumeJob(jobOf(item), prompt.trim()));
    },
    retryJob: item => launch(controlClient.retryJob(jobOf(item))),
    pruneOldJobs: async () => {
      await store.refresh(true);
      return controlClient.pruneOldJobs(store.getThreads(), config().get("keepFinishedPerWorkspace", 20));
    },
    clearCompleted: () => controlClient.clearCompletedJobs(store.getScopedJobs()),
  };
  for (const [name, key] of Object.entries({ copyJobId: "job_id", copySessionId: "session_id", copyCoordinatorId: "coordinator_id" })) {
    handlers[name] = item => item.meta[key] ? actions.copyText(item.meta[key]) :
      window.showInformationMessage("This job has no " + key + ".");
  }
  for (const [name, handler] of Object.entries(handlers))
    own(commands.registerCommand("codexWorker." + name, handler));

  const watch = () => createJobWatcher({ store, pollIntervalMs: config().get("pollIntervalMs", 1500),
    onJobArtifactChange(id, file) {
      chatManager.notifyJobUpdated(id);
      if (file === "timeline.jsonl") return logs.update(id);
    } });
  let watcher = watch();
  own({ dispose: () => watcher.dispose() });
  own(workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration("codexWorker")) return;
    if (event.affectsConfiguration("codexWorker.pollIntervalMs")) {
      watcher.dispose();
      watcher = watch();
    }
    return store.refresh(true);
  }));
  own(workspace.onDidChangeWorkspaceFolders(() => store.refresh(true)));
  return { store, ready: watcher.ready };
}

module.exports = { activate, deactivate, activateWithVscode };
