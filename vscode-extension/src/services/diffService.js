"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const SNAPSHOT_SCHEME = "codex-worker-snapshot";

function relativeSnapshot(value) {
  const parts = value.replaceAll("\\", "/").split("/");
  if (parts.some(p => !p || p === "." || p === ".." || /[:\0]/.test(p)))
    throw new Error("Unsafe snapshot path");
  return parts.join("/");
}

function inside(root, file) {
  const rel = path.relative(root, file);
  if (!rel || rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel))
    throw new Error("Snapshot outside job directory");
}

function createDiffService({ vscode = require("vscode"), store } = {}) {
  const { Uri, commands, window } = vscode;
  const known = new Map();
  async function resolveSnapshot(uri) {
    const [, id, side, ...parts] = uri.path.split("/");
    if (uri.scheme !== SNAPSHOT_SCHEME || uri.authority || !["before", "after"].includes(side))
      throw new Error("Invalid snapshot URI");
    const job = store?.getJob(id) || known.get(id);
    if (!job || job.meta.job_id !== id) throw new Error("Unknown snapshot job");
    const rel = relativeSnapshot(parts.join("/"));
    const dir = await fs.realpath(job.dir);
    const base = path.join(dir, "snapshots");
    const target = await fs.realpath(path.join(base, rel));
    inside(base, target);
    if (!(await fs.stat(target)).isFile()) throw new Error("Invalid snapshot file");
    return target;
  }

  const provider = {
    async provideTextDocumentContent(uri) {
      return fs.readFile(await resolveSnapshot(uri), "utf8");
    },
  };
  const registration = vscode.workspace.registerTextDocumentContentProvider(SNAPSHOT_SCHEME, provider);

  async function getJobChanges(job) {
    try {
      const data = JSON.parse(await fs.readFile(path.join(job.dir, "changes.json"), "utf8"));
      if (Array.isArray(data.files) && ["snapshot", "worktree"].includes(data.attribution)) return data;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    return { attribution: "git", files: (job.meta.files_touched || []).map(file =>
      typeof file === "string" ? { path: file, action: "modified" } : file) };
  }

  async function openTaskDiff(job, filePath) {
    const changes = await getJobChanges(job);
    const file = changes.files.find(f => f.path === filePath);
    if (!file?.before_snapshot || !file.after_snapshot) return false;
    const id = job.meta.job_id;
    known.set(id, job);
    function uri(side, value) {
      const rel = relativeSnapshot(value).replace(/^snapshots\//, "");
      return Uri.from({ scheme: SNAPSHOT_SCHEME, path: "/" + id + "/" + side + "/" + rel });
    }
    const before = uri("before", file.before_snapshot), after = uri("after", file.after_snapshot);
    try { await Promise.all([resolveSnapshot(before), resolveSnapshot(after)]); }
    catch (err) {
      if (err.code === "ENOENT") return false;
      throw err;
    }
    await commands.executeCommand("vscode.diff", before, after, filePath + " (Task snapshots)");
    return true;
  }

  async function openCurrentGitDiff({ meta }, filePath) {
    const file = Uri.file(path.resolve(meta.effective_cwd || meta.cwd, filePath));
    try { await commands.executeCommand("git.openChange", file); }
    catch (err) {
      const choice = await window.showWarningMessage("Cannot open current Git diff for " + filePath +
        ". " + err.message, "Open File");
      if (choice === "Open File") await commands.executeCommand("vscode.open", file);
    }
  }

  async function openBestDiff(job, filePath, preferredScope) {
    if (preferredScope !== "git" && await openTaskDiff(job, filePath)) return;
    return openCurrentGitDiff(job, filePath);
  }

  return { provider, getJobChanges, openTaskDiff, openCurrentGitDiff, openBestDiff,
    dispose() { registration.dispose(); known.clear(); } };
}

module.exports = { SNAPSHOT_SCHEME, createDiffService };
