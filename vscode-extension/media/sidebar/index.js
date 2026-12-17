"use strict";

(() => {
  const api = acquireVsCodeApi();
  const main = document.querySelector(".ws-container");
  const saved = api.getState() || {};
  const collapsed = new Set(saved.collapsed || []);
  const overrides = new Map(saved.branches || []);
  const clocks = new Map();
  const send = (type, args) => api.postMessage({ type, ...args });
  const save = () => api.setState({ ...saved, collapsed: [...collapsed], branches: [...overrides] });

  function add(parent, tag, cls, text) {
    const node = document.createElement(tag);
    node.className = cls;
    if (text != null) node.textContent = text;
    parent.append(node);
    return node;
  }

  function button(parent, label, action, cls = "") {
    const node = add(parent, "button", cls, label);
    node.addEventListener("click", event => {
      event.stopPropagation();
      action();
    });
    return node;
  }

  function duration(seconds) {
    const s = Math.floor(seconds);
    return (s >= 3600 ? Math.floor(s / 3600) + "h " : "") +
      (s >= 60 ? Math.floor(s / 60) % 60 + "m " : "") + s % 60 + "s";
  }

  function tick() {
    const now = Date.now();
    for (const [node, { card, start }] of clocks) {
      const delta = Math.max(0, now - start) / 1000;
      node.textContent = duration(card.elapsedMs / 1000 + delta) + " · idle " + duration(card.idleSeconds + delta);
    }
  }

  function markInferred(element) {
    element.className += " is-inferred";
    element.title = "Auto-classified — click Edit Classification to adjust";
  }

  function renderCard(body, card) {
    const { latestJobId: jobId, threadKey, displayState } = card;
    const row = add(body, "article", "worker-card" + (card.active ? " active" : ""));
    const open = button(row, null, () => send("openThread", { threadKey, jobId }), "open");
    open.dataset.focus = "open:" + jobId;
    const heading = add(open, "span", "heading");
    if (card.mod) {
      const badge = add(heading, "span", "mod-badge mod-c-" + card.modColorIndex, card.mod);
      badge.title = card.mod;
      if (card.hierarchySource === "inferred") markInferred(badge);
    }
    add(heading, "strong", "title", card.title).title = card.title;
    const status = add(heading, "span", "pill status", displayState.label);
    status.dataset.state = displayState.state;
    add(open, "span", "preview", card.activityOrPreview);
    const meta = add(open, "span", "meta");
    add(meta, "span", "pill", card.turnCount + (card.turnCount === 1 ? " turn" : " turns"));
    const timer = add(meta, "span", "timer", duration(card.elapsedMs / 1000));
    if (card.active) clocks.set(timer, { card, start: Date.now() });
    if (card.changesCount) add(meta, "span", "pill", "±" + card.changesCount + (card.changesCount === 1 ? " file" : " files"));
    if (card.userIntervened) add(meta, "span", "pill accent", "User intervened");
    if (card.queuedCount) add(meta, "span", "pill accent", card.queuedCount + " queued");
    const tools = add(row, "div", "tools");
    if (card.active) button(tools, "■ Stop", () => send("stopThread", { jobId }), "stop");
    if (card.changesCount) button(tools, "± Diff", () => send("openThreadDiff", { jobId }));
    button(tools, "✎", () => send("editClassification", { jobId })).title = "Edit Classification";
    button(tools, "Copy ID", () => send("copyText", { text: jobId }));
    if (threadKey !== card.rootJobId) button(tools, "Copy session", () => send("copyText", { text: threadKey }));
    for (const tool of tools.children) tool.dataset.focus = tool.textContent + ":" + jobId;
  }

  function renderNode(parent, node) {
    if (node.kind === "thread") return renderCard(parent, node.thread);
    const group = add(parent, "div", "branch " + node.kind);
    let expanded = overrides.get(node.id) ?? node.defaultExpanded ?? true;
    const header = button(group, null, () => {
      expanded = !expanded;
      overrides.set(node.id, expanded);
      update();
      save();
    }, "branch-header");
    header.dataset.focus = "branch:" + node.id;
    header.title = [node.name, node.shortId].filter(Boolean).join(" · ");
    const arrow = add(header, "span", "arrow");
    const label = add(header, "span", "title", node.name);
    if (node.inferred) markInferred(label);
    const progress = [node.runningCount && node.runningCount + " running",
      node.failedCount && node.failedCount + " failed",
      node.interruptedCount && node.interruptedCount + " interrupted",
      (node.doneCount || !(node.failedCount || node.interruptedCount)) && node.doneCount + "/" + node.totalCount + " done"];
    add(header, "span", "pill rollup", progress.filter(Boolean).join(" · "));
    const children = add(group, "div", "branch-children");
    function update() {
      children.hidden = !expanded;
      header.setAttribute("aria-expanded", String(expanded));
      arrow.textContent = expanded ? "▾" : "▸";
    }
    update();
    for (const child of node.nodes || node.children) renderNode(children, child);
  }

  function renderWorkspace(ws, flat) {
    const pane = add(main, "section", "ws-pane");
    pane.dataset.key = ws.key;
    const header = button(pane, null, () => {
      if (collapsed.has(ws.key)) collapsed.delete(ws.key);
      else collapsed.add(ws.key);
      update();
      save();
    }, "ws-header");
    header.title = ws.cwd;
    header.dataset.focus = "workspace:" + ws.key;
    const arrow = add(header, "span", "arrow");
    add(header, "strong", "title", (ws.isCurrent ? "★ " : "") + ws.name);
    add(header, "span", "pill", ws.runningCount + " running · " + ws.doneCount + " done");
    const body = add(pane, "div", "ws-body");
    function update() {
      const closed = collapsed.has(ws.key);
      pane.classList.toggle("collapsed", closed);
      header.setAttribute("aria-expanded", String(!closed));
      arrow.textContent = closed ? "▸" : "▾";
    }
    update();
    for (const session of ws.sessions) {
      if (!flat && session.nodes) renderNode(body, session);
      else for (const card of session.threads) renderCard(body, card);
    }
  }

  function renderFilters(filters) {
    if (!filters || (filters.statusFilter === "all" && !filters.onlyCurrentWorkspace)) return;
    const bar = add(main, "div", "filters");
    if (filters.statusFilter !== "all") {
      button(bar, filters.statusFilter + " ×", () => send("setStatusFilter", { filter: "all" })).title = "Reset filter";
    }
    if (filters.onlyCurrentWorkspace) {
      button(bar, "Current workspace ×", () => send("showAllWorkspaces")).title = "Show all workspaces";
    }
  }

  function render({ workspaces, diagnostics, filters }) {
    const focused = document.activeElement?.dataset.focus;
    const offsets = new Map();
    for (const pane of main.querySelectorAll(".ws-pane")) {
      offsets.set(pane.dataset.key, pane.querySelector(".ws-body").scrollTop);
    }
    const top = main.scrollTop;
    main.replaceChildren();
    clocks.clear();
    saved.filters = filters;
    save();
    if (!workspaces.length) {
      const empty = add(main, "section", "empty");
      const error = diagnostics.state === "missing_dir" || diagnostics.state === "read_error" || diagnostics.unreadableCount;
      const filtered = filters.statusFilter !== "all" || filters.onlyCurrentWorkspace;
      add(empty, "strong", "", diagnostics.state === "missing_dir" ? "Jobs directory not found" :
        error ? "Unable to read jobs" : filtered ? "No matching workers" : "No workers yet");
      add(empty, "span", "preview", error ? diagnostics.errorMessage || "Some jobs could not be read." :
        filtered ? "Try a wider filter." : "Workers will appear here when a task starts.");
      if (filters.statusFilter !== "all") button(empty, "Reset filter", () => send("setStatusFilter", { filter: "all" }));
      if (filters.onlyCurrentWorkspace) button(empty, "Show all workspaces", () => send("showAllWorkspaces"));
      button(empty, "Refresh", () => send("refresh"));
      button(empty, "Open jobs directory", () => send("openJobsDir"));
      button(empty, "Open settings", () => send("openSettings"));
      return;
    }
    renderFilters(filters);
    if (diagnostics.unreadableCount) button(main, diagnostics.unreadableCount + " unreadable · Retry", () => send("refresh"));
    for (const ws of workspaces) renderWorkspace(ws, filters.groupBy === "flat");
    for (const pane of main.querySelectorAll(".ws-pane")) {
      pane.querySelector(".ws-body").scrollTop = offsets.get(pane.dataset.key) || 0;
    }
    main.scrollTop = top;
    if (focused) {
      const target = [...main.querySelectorAll("[data-focus]")].find(el => el.dataset.focus === focused);
      target?.focus({ preventScroll: true });
    }
    tick();
  }

  window.addEventListener("message", ({ data }) => {
    if (data?.type === "state") render(data.payload);
  });
  setInterval(tick, 1000);
  renderFilters(saved.filters);
  send("ready");
})();
