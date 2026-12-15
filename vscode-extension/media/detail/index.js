(() => {
  "use strict";
  const api = acquireVsCodeApi();
  const header = document.querySelector("header"), nav = document.querySelector("nav");
  const main = document.querySelector("main");
  const saved = api.getState() || {};
  let tab = saved.tab || "overview", draft = saved.draft || "", filter = "All", search = "";
  let payload, m, files, active, snapshots, scope, paused = false, unseen = 0, clock;
  const expanded = new Set();
  const send = (type, fields) => api.postMessage({ type, ...fields });
  const save = () => api.setState({ tab, draft });
  const format = value => typeof value === "object" ? JSON.stringify(value, null, 2) : String(value ?? "");
  function el(tag, text, cls) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = format(text);
    return node;
  }
  function group(cls, ...children) {
    const node = el("div", null, cls);
    node.append(...children.filter(Boolean));
    return node;
  }
  const row = (...children) => group("row", ...children);
  const card = (title, ...children) => group("card", el("h2", title), ...children);
  function button(label, action, fields, cls) {
    const node = el("button", label, cls);
    node.onclick = typeof action === "function" ? action : () => send(action, fields);
    return node;
  }
  function choice(label, selected, fn) {
    const b = button(label, fn);
    b.setAttribute("aria-pressed", String(selected));
    return b;
  }
  function disclosure(key, summary, ...body) {
    const node = el("details"), title = el("summary");
    title.append(summary);
    node.append(title, ...body);
    node.open = expanded.has(key);
    node.ontoggle = () => {
      if (node.isConnected) node.open ? expanded.add(key) : expanded.delete(key);
    };
    return node;
  }
  function duration(ms) {
    if (!Number.isFinite(ms)) return "—";
    const s = Math.max(0, Math.floor(ms / 1000));
    return s < 60 ? s + "s" : s < 3600 ? Math.floor(s / 60) + "m " + s % 60 + "s"
      : Math.floor(s / 3600) + "h " + Math.floor(s / 60) % 60 + "m";
  }
  function status(idle) {
    const t = m.transport || {}, r = m.recovery || {};
    if (!active) return ({
      completed: ["✓ Completed", "pass"], failed: ["× Failed", "fail"],
      cancelled: ["⊘ Cancelled", "muted"], interrupted: ["! Interrupted", "warn"]
    })[m.status] || ["● " + m.status, "muted"];
    if (payload.cancelling || m.status === "cancelling") return ["◷ Cancelling…", "warn"];
    if (m.health === "recovering" || m.phase === "recovering")
      return ["↻ Auto-Recovering " + r.attempts + "/" + r.max_attempts, "warn"];
    if (m.health === "reconnecting")
      return ["↻ Reconnecting " + t.reconnect_attempt + "/" + t.reconnect_max, "warn"];
    if (m.health === "stalled") return ["! Stalled · idle " + idle, "fail"];
    if (m.health === "degraded_https" || ["https", "https_fallback"].includes(t.mode)) return ["↪ Running (HTTPS Fallback)", "warn"];
    return ["▶ Running", "info"];
  }
  function renderHeader() {
    const badge = el("span"), strip = el("div", "", "muted");
    const actions = row(button("Raw Output", "openLogs"), button("Open Folder", "openJobDir"));
    if (active && !payload.cancelling) actions.prepend(button("Cancel", "cancel"));
    if (payload.hasResult) actions.append(button("Open Result MD", "openResultFile"));
    header.replaceChildren(el("div", [m.workspace_name || m.cwd, m.coordinator_name || m.coordinator_id]
      .filter(Boolean).join(" / "), "muted"), row(el("h1", m.label || payload.id), badge), strip, actions);
    clock = () => {
      const idle = duration(Date.now() - Date.parse(m.last_output_at || m.last_event_at || m.started_at));
      const [label, cls] = status(idle);
      badge.textContent = label;
      badge.className = "badge " + cls;
      const end = m.finished_at ? Date.parse(m.finished_at) : active ? Date.now() : NaN;
      strip.textContent = ["Elapsed " + duration(end - Date.parse(m.started_at)), active && "Idle " + idle,
        m.sandbox, m.model, m.reasoning_effort].filter(Boolean).join("  ·  ");
    };
    clock();
  }
  setInterval(() => { if (active) clock(); }, 1000);

  function overview() {
    const plan = payload.plan, stats = m.stats || {}, usage = m.usage;
    if (m.current_activity) main.append(group("banner", el("strong", m.current_activity)));
    main.append(card("Task prompt", el("pre", payload.prompt || "Prompt unavailable")));
    if (plan) {
      const section = card("Plan progress");
      if (Number.isFinite(plan.completed) && plan.total > 0) {
        const bar = el("progress");
        bar.max = plan.total;
        bar.value = plan.completed;
        bar.setAttribute("aria-label", "Steps completed");
        section.append(el("span", plan.completed + " / " + plan.total), bar);
      }
      for (const item of plan.items) {
        const done = item?.completed || item?.status === "completed";
        section.append(el("div", (done ? "✓ " : "○ ") + (item?.text || item?.step || format(item)), done ? "pass" : ""));
      }
      main.append(section);
    }
    const tokens = usage?.total_tokens ?? (usage ? (usage.input_tokens || 0) + (usage.output_tokens || 0) : null);
    main.append(group("stats", ...[["Commands", stats.commands], ["Files", Math.max(files.length, m.changes_count || 0, m.files_touched?.length || 0)],
      ["Turns", stats.turns], ["Tokens", tokens]].map(([name, value]) =>
      group("card", el("span", name, "muted"), el("strong", value?.toLocaleString() ?? "—")))));
    const t = m.transport || {}, r = m.recovery || {};
    if (t.fallback_at || t.reconnect_count || t.reconnect_attempt || r.attempts || ["https", "https_fallback"].includes(t.mode)) {
      main.append(card("Transport & Auto-Recovery",
        el("div", [t.mode, (t.reconnect_count || 0) + " reconnects", (r.attempts || 0) + " recoveries"].filter(Boolean).join(" · ")),
        el("div", r.last_reason || t.last_network_event || t.fallback_at)));
    }
    if (payload.resumeChain.length) {
      const chain = row();
      for (const item of payload.resumeChain) {
        if (chain.childElementCount) chain.append(el("span", "→"));
        const b = button(item.label || item.id, "switchJob", { jobId: item.id });
        b.disabled = item.id === payload.id;
        chain.append(b);
      }
      main.append(card("Resume chain", chain));
    }
  }

  const network = /^(NET_|AUTO_RECOVER|STALL)/;
  const diff = path => button("Open Diff", "openDiff", { path, scope });
  function activity() {
    const list = el("div", null, "events"), chips = row(), input = el("input");
    input.type = "search";
    input.placeholder = "Search activity";
    input.setAttribute("aria-label", input.placeholder);
    input.value = search;
    const filters = {
      All: () => true, Commands: e => /^(CMD|MCP)/.test(e.kind), Files: e => /^FILE/.test(e.kind),
      Thinking: e => /^(THINK|PLAN)/.test(e.kind), Network: e => network.test(e.kind),
      Errors: e => /ERR|FAIL|STALL/.test(e.kind) || !!(e.exit_code ?? e.data?.exit_code)
    };
    function populate() {
      list.replaceChildren();
      for (const e of payload.events) {
        if (!filters[filter](e) || (search && !JSON.stringify(e).toLowerCase().includes(search.toLowerCase()))) continue;
        const error = filters.Errors(e);
        const title = row(el("span", e.kind, "badge " + (error ? "fail" : network.test(e.kind) ? "warn" : "info")),
          el("strong", e.summary), el("small", e.ts && new Date(e.ts).toLocaleTimeString(), "muted"));
        const exit = e.exit_code ?? e.data?.exit_code;
        if (exit != null) title.append(el("span", "Exit " + exit, "badge " + (exit ? "fail" : "pass")));
        else if (e.done) title.append(el("span", e.data?.status || e.done.summary.split(" -> ").pop(), "badge"));
        if (e.duration_ms != null) title.append(el("small", e.duration_ms + " ms"));
        const detail = e.detail ?? e.data;
        const body = detail != null ? disclosure(e.seq ?? e.ts + e.summary, title, el("pre", detail)) : title;
        const event = group("card", body);
        if (filters.Files(e)) {
          const file = e.data?.path || e.data?.file || /^\[.+?\]\s+(.+)$/.exec(e.summary)?.[1];
          if (file) event.append(diff(file));
        }
        list.append(event);
      }
      if (!list.childElementCount) list.append(el("p", "No matching events", "muted"));
    }
    input.oninput = () => { search = input.value; populate(); };
    for (const name of Object.keys(filters)) chips.append(choice(name, filter === name, () => {
      filter = name;
      renderBody();
    }));
    const count = payload.totalEvents;
    const pill = button(unseen + " new events ↓", () => {
      paused = false; unseen = 0; pill.hidden = true; main.scrollTop = main.scrollHeight;
    }, null, "primary jump");
    pill.hidden = !unseen;
    main.append(group("toolbar", chips, row(input, el("small",
      count > 400 ? "Latest 400 of " + count : count + " events", "muted"))), list, pill);
    populate();
    main.onscroll = () => {
      paused = main.scrollHeight - main.scrollTop - main.clientHeight > 12;
      if (!paused) { unseen = 0; pill.hidden = true; }
    };
  }

  function changes() {
    const task = choice("Task Snapshot", scope === "snapshot", () => { scope = "snapshot"; renderBody(); });
    task.disabled = !snapshots;
    const git = choice("Current Git", scope === "git", () => { scope = "git"; renderBody(); });
    const worktree = /worktree/i.test(m.change_attribution || payload.changes?.attribution);
    main.append(row(task, git), el("div", scope === "snapshot" ? "Task Snapshot Diff" :
      worktree && !snapshots ? "Worktree Diff · may include external edits" :
        "Current Git Diff — may include external edits", "banner"));
    if (!snapshots) main.append(el("p", "Task Snapshot unavailable because no task snapshots were recorded.", "muted"));
    if (!files.length) main.append(el("p", "No changed files recorded.", "muted"));
    for (const file of files) {
      const path = typeof file === "string" ? file : file.path || file.file;
      const kind = file.status || file.kind || file.action || "";
      const code = /^(a|add|added|create|created|\?\?)$/i.test(kind) ? "A" : /^(d|delete|deleted|remove)$/i.test(kind) ? "D" : "M";
      main.append(group("card row", el("span", code, "badge " + ({ A: "pass", D: "fail", M: "warn" })[code]),
        el("code", path, "grow"), diff(path), button("Open File", "openFile", { path })));
    }
  }

  function result() {
    if (payload.hasResult) {
      const article = el("article");
      // Only the extension's escaped Markdown renderer supplies this HTML.
      article.innerHTML = payload.resultHtml;
      article.onclick = event => {
        const link = event.target.closest("a");
        if (!link) return;
        const path = link.getAttribute("href");
        if (!/^https?:\/\//i.test(path)) {
          event.preventDefault();
          send("openFile", { path });
        }
      };
      main.append(row(button("Copy", "copyText", { text: payload.resultRaw })), article);
    } else main.append(el("p", "No final message yet.", "muted"));
    const input = el("textarea");
    input.placeholder = "Continue this session…";
    input.setAttribute("aria-label", "Follow-up prompt");
    input.rows = 4;
    input.value = draft;
    input.disabled = active || !m.session_id;
    const submit = button("Send Follow-up", () => send("resume", { prompt: draft }), null, "primary");
    submit.disabled = input.disabled || !draft.trim();
    input.oninput = () => { draft = input.value; save(); submit.disabled = !draft.trim(); };
    input.onkeydown = e => {
      if (e.ctrlKey && e.key === "Enter") { e.preventDefault(); submit.click(); }
    };
    const actions = row(submit, el("small", "Ctrl+Enter", "muted"));
    if (!active && m.has_full_prompt) actions.append(button("Retry Task", "retry"));
    main.append(card("Follow-up / Resume", input.disabled && el("div",
      active ? "Wait for completion or cancel first" : "No session ID available for follow-up.", "muted"), input, actions));
  }

  function diagnostics() {
    const controls = row(button("Open stderr.log", "openStderr"), button("Open raw events.jsonl", "openRawEvents"),
      button("Copy Job ID", "copyText", { text: payload.id }));
    if (m.session_id) controls.append(button("Copy Session ID", "copyText", { text: m.session_id }));
    main.append(controls, el("div", "Exit code " + (m.exit_code ?? "—") + " · Signal " + (m.signal ?? "—")));
    if (m.error) main.append(el("pre", m.error, "banner fail"));
    if (m.warnings?.length) {
      const warnings = el("ul");
      for (const warning of [m.warnings].flat()) warnings.append(el("li", warning));
      main.append(card("Warnings", warnings));
    }
    main.append(card("stderr.log · last 120 lines", el("pre", payload.stderr || "No stderr output")),
      disclosure("metadata", el("strong", "Raw metadata"), el("pre", m)));
  }

  const views = { overview, activity, changes, result, diagnostics };
  function renderBody(refresh = false) {
    const scroll = refresh ? main.scrollTop : 0;
    const focused = main.contains(document.activeElement) ? document.activeElement : null;
    main.onscroll = null;
    main.replaceChildren();
    nav.replaceChildren();
    for (const name of Object.keys(views)) {
      const label = name === "changes" ? "Changes (" + files.length + ")" : name[0].toUpperCase() + name.slice(1);
      nav.append(choice(label, name === tab, () => {
        tab = name; paused = false; unseen = 0; save(); renderBody();
      }));
    }
    views[tab]();
    const field = main.querySelector("input, textarea");
    if (field && focused?.tagName === field.tagName) {
      field.focus({ preventScroll: true });
      field.setSelectionRange(focused.selectionStart, focused.selectionEnd);
    }
    main.scrollTop = tab === "activity" && !paused ? main.scrollHeight : scroll;
  }
  window.addEventListener("message", ({ data }) => {
    if (data?.type !== "state") return;
    const next = data.payload;
    if (paused && tab === "activity") unseen += Math.max(0, next.totalEvents - payload.totalEvents);
    const refresh = !!payload && (!data.tab || data.tab === tab);
    payload = next;
    m = payload.meta;
    active = !m.finished_at && !["completed", "failed", "cancelled", "interrupted"].includes(m.status);
    const changes = payload.changes;
    files = Array.isArray(changes) ? changes : changes?.files ?? changes?.changes ?? m.files_touched ?? [];
    const available = !!(m.has_task_snapshots ?? changes?.hasTaskSnapshots);
    const gainedSnapshots = available && !snapshots;
    snapshots = available;
    if (!scope || !snapshots || gainedSnapshots) scope = snapshots ? "snapshot" : "git";
    if (Object.hasOwn(views, data.tab)) tab = data.tab;
    save();
    renderHeader();
    renderBody(refresh);
  });
  send("ready");
})();
