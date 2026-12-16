(() => {
  "use strict";
  const vscode = acquireVsCodeApi();
  const $ = selector => document.querySelector(selector);
  const main = $("main"), stream = $("#stream"), input = $("textarea");
  const jump = $("#jump"), aside = $("aside"), controls = $("#controls");
  const expanded = new Map();
  let data, sessions, drawer, scope, busy = false, mode = "steer", sendButton, statusVisible = false;
  const statusBox = add(main, "section", null, "local-status");
  statusBox.id = "local-status";
  statusBox.hidden = true;
  const post = (type, fields) => vscode.postMessage({ type, ...fields });
  const duration = ms => Math.round((ms || 0) / 1000) + "s";
  const join = parts => parts.filter(Boolean).join(" · ");
  const pinned = () => main.scrollHeight - main.scrollTop - main.clientHeight < 64;
  function bottom() {
    main.scrollTop = main.scrollHeight;
    jump.hidden = true;
  }
  jump.onclick = bottom;
  main.onscroll = () => { if (pinned()) jump.hidden = true; };

  function add(parent, tag, text, cls) {
    const element = document.createElement(tag);
    if (text != null) element.textContent = text;
    if (cls) element.className = cls;
    parent.append(element);
    return element;
  }
  function button(parent, label, click, cls) {
    const el = add(parent, "button", label, cls);
    el.onclick = click;
    return el;
  }
  function copy(parent, value) {
    button(parent, "Copy", () => post("copyText", { text: value }), "quiet");
  }
  function fold(parent, key, title, cls, initial = false) {
    const el = add(parent, "details", null, cls);
    el.open = expanded.get(key) ?? initial;
    const summary = add(el, "summary", title);
    // Remember only manual changes, never the default open state of a running turn.
    summary.onclick = () => expanded.set(key, !el.open);
    return el;
  }

  function work(parent, turn) {
    const items = turn.workItems || [];
    if (!items.length) return;
    const stats = turn.workSummary || {};
    const running = turn.status === "running";
    const plans = items.filter(item => item.kind === "PLAN").length;
    const title = join([(running ? "Working · " : "Worked for ") + duration(stats.durationMs ?? turn.durationMs),
      stats.commands && stats.commands + " commands", stats.files && stats.files + " files edited",
      plans && plans + " plan updates", stats.errors && stats.errors + " errors"]);
    const group = fold(parent, turn.jobId, title, "work-group", running);
    items.forEach((item, index) => {
      const row = add(group, "div", null, "step");
      const label = join([item.kind === "THINK" ? "Thinking" : item.kind, item.summary,
        item.durationMs != null && duration(item.durationMs)]);
      if (item.detail) {
        const detail = fold(row, turn.jobId + ":" + (item.id ?? index), label, "output",
          running && index === items.length - 1);
        add(detail, "pre", item.detail);
      } else add(row, "span", label);
      if (item.exitCode != null) add(row, "small", "exit " + item.exitCode, item.exitCode ? "error" : "pill");
      if (item.filePath) button(row, "[" + (item.fileAction || "M") + "] " + item.filePath,
        () => post("openDiff", { jobId: turn.jobId, path: item.filePath, scope: "snapshot" }));
      const plan = item.plan?.items ?? item.plan;
      if (Array.isArray(plan)) for (const task of plan)
        add(row, "div", (task.completed || task.status === "completed" ? "✓ " : "○ ") + (task.text ?? task.step ?? task));
    });
  }

  function renderTurn(turn) {
    const article = document.createElement("article");
    const takeover = turn.actor === "user_tui_takeover" || turn.interventionKind === "user_tui_takeover";
    const user = takeover || turn.actor === "user";
    const bubble = add(article, "div", null, user ? "bubble user" : "bubble coordinator");
    const labels = { user_steer: "You · Steered", user_queue: "You · Queued", user_followup: "You · Follow-up" };
    add(bubble, "strong", takeover ? "You · TUI" : user ? labels[turn.interventionKind] || "You" :
      turn.actor === "auto_recovery" ? "Auto-Recovery" : "Antigravity", "pill");
    const prompt = turn.prompt || "";
    const lines = prompt.split("\n");
    if (lines.length > 12 || prompt.length > 960) {
      const detail = fold(bubble, turn.jobId + ":prompt", "Full prompt", "brief");
      add(detail, "div", prompt, "text");
      add(bubble, "div", lines.slice(0, 12).join("\n").slice(0, 960) + "…", "preview text");
    } else add(bubble, "div", prompt, "text");
    work(article, turn);
    for (const message of turn.assistantMessages || []) {
      const answer = add(article, "div", null, "assistant");
      answer.innerHTML = message.html;
      answer.onclick = event => {
        const href = event.target.closest("a")?.getAttribute("href");
        if (!href || /^https?:\/\//i.test(href)) return;
        event.preventDefault();
        let path;
        try { path = decodeURIComponent(href.split(/[?#]/)[0]); } catch { return; }
        if (path && !/^[\/]|[:\\\x00-\x1f\x7f]|(?:^|\/)\.\.(?:\/|$)/.test(path))
          post("openFile", { jobId: turn.jobId, path });
      };
      copy(article, message.raw);
    }
    if (takeover) add(article, "div", "Session handed over to Codex TUI.", "banner");
    if (turn.systemBanner) add(article, "div", turn.systemBanner.text, "banner");
    return article;
  }

  // Keep unchanged historical turns mounted, including selections and code scroll positions.
  function transcript(turns) {
    if (!data) stream.replaceChildren();
    turns.forEach((turn, index) => {
      const previous = stream.children[index];
      if (!previous) stream.append(renderTurn(turn));
      else if (JSON.stringify(data.turns[index]) !== JSON.stringify(turn))
        previous.replaceWith(renderTurn(turn));
    });
    while (stream.children.length > turns.length) stream.lastElementChild.remove();
  }

  function showDrawer(name) {
    drawer = name;
    aside.hidden = !drawer;
    const offset = aside.scrollTop;
    aside.replaceChildren();
    if (!drawer) return;
    const top = add(aside, "div", null, "row");
    add(top, "h2", drawer === "changes" ? "Changes" : "Diagnostics", "grow");
    button(top, "Close", () => showDrawer());
    if (drawer === "changes") {
      const changes = data.changes || {};
      const tabs = add(aside, "div", null, "row");
      for (const [key, label] of [["snapshot", "Task Snapshot"], ["git", "Current Git"]]) {
        const tab = button(tabs, label, () => { scope = key; showDrawer(drawer); }, scope === key ? "primary" : "");
        tab.disabled = key === "snapshot" && !changes.hasTaskSnapshots;
      }
      if (!changes.files?.length) add(aside, "p", "No changes recorded.");
      for (const file of changes.files || []) {
        const row = add(aside, "div", null, "entry row");
        const target = { jobId: file.jobId || data.latestJobId, path: file.path };
        add(row, "small", file.action || "M", "pill");
        add(row, "span", file.path, "grow");
        button(row, "Open Diff", () => post("openDiff", { ...target, scope }));
        button(row, "Open File", () => post("openFile", target));
      }
    } else {
      for (const job of data.diagnostics?.jobs || []) {
        const box = add(aside, "div", null, "entry");
        const session = job.sessionId || job.session_id || sessions?.[job.jobId] ||
          (job.jobId === data.latestJobId && data.meta.session_id);
        for (const id of [job.jobId, session].filter(Boolean)) {
          const row = add(box, "div", null, "row");
          add(row, "code", id);
          copy(row, id);
        }
        add(box, "p", join([job.status, job.actor, job.exitCode != null && "exit " + job.exitCode, job.error]));
        for (const value of [job.warnings, job.recovery].filter(Boolean))
          add(box, "pre", JSON.stringify(value, null, 2));
        const row = add(box, "div", null, "row");
        for (const [type, title] of Object.entries({ openLogs: "Logs", openStderr: "Stderr",
          openRawEvents: "Open Raw Events", openJobDir: "Open Folder", openResultFile: "Result" }))
          button(row, title, () => post(type, { jobId: job.jobId }));
      }
      add(aside, "h3", "stderr.log");
      add(aside, "pre", data.diagnostics?.stderrTail || "No output");
    }
    aside.scrollTop = offset;
  }
  function renderLocalStatus() {
    statusBox.hidden = !statusVisible || !data;
    statusBox.replaceChildren();
    if (statusBox.hidden) return;
    const head = add(statusBox, "div", null, "row");
    add(head, "strong", "Session Status (/status)", "grow");
    if (data.meta.session_id) button(head, "Copy codex resume",
      () => post("copyText", { text: "codex resume " + data.meta.session_id }));
    button(head, "Dismiss", () => { statusVisible = false; renderLocalStatus(); }, "quiet");
    const u = data.totalUsage;
    const tokenText = u
      ? `${(u.input_tokens || 0).toLocaleString()} in · ${(u.cached_input_tokens || 0).toLocaleString()} cached · ${(u.output_tokens || 0).toLocaleString()} out`
      : "—";
    const rows = [
      ["Status", data.displayState?.label || data.meta.status],
      ["Session ID", data.meta.session_id || "—"],
      ["Latest Job", data.latestJobId],
      ["Root Job", data.rootJobId],
      ["Turns", String(data.turns?.length || 0)],
      ["Model", join([data.meta.model || "default", data.meta.reasoning_effort])],
      ["Sandbox", data.meta.sandbox || "—"],
      ["Workspace", data.meta.effective_cwd || data.cwd || data.workspaceName || "—"],
      ["Elapsed", duration(data.totalElapsedMs)],
      ["Tokens", tokenText],
      ["Queued", String(data.queuedItems?.length || 0)],
    ];
    const grid = add(statusBox, "div", null, "status-grid");
    for (const [label, value] of rows) {
      add(grid, "span", label, "muted");
      add(grid, "code", value);
    }
  }
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      showDrawer();
      if (statusVisible) { statusVisible = false; renderLocalStatus(); }
    }
  });

  function stop(parent) {
    if (data.active) button(parent, data.cancelling ? "Stopping…" : "Stop",
      () => post("stop"), "stop").disabled = busy || data.cancelling;
  }
  const tuiActive = () => data.active && data.meta.phase === "tui_active";
  const openInTui = () => post("openInTui");
  function header() {
    const head = $("header");
    head.replaceChildren();
    const info = add(head, "div", null, "grow");
    add(info, "strong", data.title);
    if (data.mod) add(info, "span", data.mod, "mod-badge mod-c-" + data.modColorIndex);
    add(info, "span", data.displayState?.label || data.meta.status, "pill");
    const usage = data.totalUsage;
    add(info, "div", join([[data.workspaceName, data.coordinatorName || data.coordinatorId,
      data.taskName, data.wave].filter(Boolean).join(" / "),
      duration(data.totalElapsedMs), data.meta.model, data.meta.sandbox,
      usage && ((usage.input_tokens || 0) + (usage.output_tokens || 0)).toLocaleString() + " tokens"]), "muted");
    button(head, data.meta.phase === "tui_active" ? "Focus TUI" : "Open in TUI", openInTui);
    button(head, "Changes (" + (data.changes?.files?.length || 0) + ")",
      () => showDrawer(drawer === "changes" ? null : "changes"));
    button(head, "Diagnostics", () => showDrawer(drawer === "diagnostics" ? null : "diagnostics"));
    stop(head);
  }

  function save() {
    vscode.setState({ ...vscode.getState(), [data.threadKey]: { draft: input.value, mode } });
  }
  function resize() {
    input.style.height = "auto";
    input.style.height = input.scrollHeight + "px";
  }
  const isLocalStatus = () => /^\/status$/i.test(input.value.trim());
  function validate() {
    sendButton.disabled = !data || !input.value.trim() ||
      (!isLocalStatus() && (tuiActive() || busy || data.cancelling || (!data.active && !data.meta.session_id)));
  }
  function submit() {
    if (!data || sendButton.disabled) return;
    if (isLocalStatus()) {
      statusVisible = true;
      renderLocalStatus();
      input.value = "";
      input.oninput();
      bottom();
      return;
    }
    post(data.active ? mode : "resume", { prompt: input.value });
  }
  input.oninput = () => {
    const follow = pinned();
    resize();
    if (data) { save(); validate(); }
    if (follow) bottom();
  };
  input.onkeydown = e => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && !e.isComposing) {
      e.preventDefault();
      submit();
    }
  };
  function composer() {
    const notice = $("#tui-notice");
    notice.replaceChildren();
    notice.hidden = !tuiActive();
    if (tuiActive()) {
      add(notice, "span", "Session is currently open in Codex TUI — continue in the terminal tab or close TUI to resume web chat.");
      button(notice, "Focus TUI", openInTui);
    }
    const queue = $("#queue");
    queue.replaceChildren();
    for (const item of data.queuedItems || []) {
      const row = add(queue, "div", null, "row");
      add(row, "span", "Queued · " + item.prompt, "grow");
      button(row, "Cancel queued", () => post("removeQueued", { itemId: item.id })).disabled = busy;
      button(row, "Steer now", () => post("promoteQueuedToSteer", { itemId: item.id })).disabled = busy || !data.active || tuiActive();
    }
    controls.replaceChildren();
    if (data.active) {
      const segment = add(controls, "div", null, "segment");
      for (const key of ["steer", "queue"]) {
        const option = button(segment, key === "steer" ? "Steer" : "Queue",
          () => { mode = key; save(); composer(); input.focus(); });
        option.setAttribute("aria-pressed", String(mode === key));
        option.disabled = tuiActive();
      }
    } else if (["failed", "cancelled"].includes(data.meta.status))
      button(controls, "Retry", () => post("retry")).disabled = busy;
    add(controls, "small", !data.active && !data.meta.session_id ? "Session unavailable" : "Ctrl / ⌘ + Enter", "grow muted");
    stop(controls);
    sendButton = button(controls, data.active ? (mode === "queue" ? "Queue" : "Steer") : "Send", submit, "primary");
    validate();
  }

  window.addEventListener("message", ({ data: msg }) => {
    if (msg.type === "state") {
      const follow = !data || pinned(), offset = main.scrollTop;
      const next = msg.payload;
      if (data?.threadKey !== next.threadKey) {
        const saved = vscode.getState()?.[next.threadKey];
        if (!data || saved) {
          input.value = saved?.draft ?? input.value;
          mode = saved?.mode === "queue" ? "queue" : "steer";
          resize();
        }
      }
      transcript(next.turns);
      data = next;
      sessions = msg.sessions;
      save();
      if (!scope || !data.changes?.hasTaskSnapshots) scope = data.changes?.hasTaskSnapshots ? "snapshot" : "git";
      header();
      composer();
      renderLocalStatus();
      showDrawer(msg.drawer || drawer);
      if (follow) bottom();
      else { main.scrollTop = offset; jump.hidden = false; }
    } else if (msg.type === "busy" && data) {
      busy = msg.busy;
      header();
      composer();
    } else if (msg.type === "sent" && data && input.value === msg.prompt) {
      input.value = "";
      input.oninput();
    }
  });
  post("ready");
})();
