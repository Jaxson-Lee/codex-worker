# Codex Worker v1.6 分模块（Mod A–F）并行协作任务书

- **对应设计规范**：[desktop-chat-ux-and-steering-spec.md](./desktop-chat-ux-and-steering-spec.md)
- **编排策略**：Wave 1 五个模块（`Mod A`–`Mod E`）**文件所有权 100% 互斥**，可同时派发给 5 个 Agent / Codex Worker（或使用 `worktree: true`）并行实现并独立通过单测；Wave 2 由 `Mod F` 完成总装接线与全量 E2E 验证。

---

## 1. 文件所有权互斥矩阵（Conflict-Free Ownership）

> 各 Agent **严禁修改不属于本 Mod 的文件**。如需调整跨模块字段，请先上报协调者更新 Spec 契约。

| Wave | Mod | 独占新建 / 修改文件 | 禁止触碰 | 独立验收命令 |
| :--- | :--- | :--- | :--- | :--- |
| **Wave 1** | **Mod A**<br/>后端控制平面与 Supervisor | `server/control-protocol.mjs` (NEW)<br/>`server/worker-ctl.mjs`<br/>`server/codex-mcp.mjs`（仅 supervisor / `spawnCodexJob` / `launchLocalJob`）<br/>`tests/control-plane.test.mjs` (NEW) | `server/wait-job.mjs`<br/>`server/thread-chain.mjs`<br/>`vscode-extension/**` | `node --test tests/control-plane.test.mjs tests/resilience.test.mjs` |
| **Wave 1** | **Mod B**<br/>AGY 同步与链式等待 | `server/thread-chain.mjs` (NEW)<br/>`server/wait-job.mjs`<br/>`rules/AGENTS.md`<br/>`skills/codex-worker/SKILL.md`<br/>`tests/coordinator-sync.test.mjs` (NEW) | `server/codex-mcp.mjs`<br/>`server/worker-ctl.mjs`<br/>`vscode-extension/**` | `node --test tests/coordinator-sync.test.mjs` |
| **Wave 1** | **Mod C**<br/>扩展数据层、对话构建与控制客户端 | `vscode-extension/src/data/jobStore.js`<br/>`vscode-extension/src/data/jobWatcher.js`<br/>`vscode-extension/src/data/transcriptBuilder.js` (NEW)<br/>`vscode-extension/src/services/controlClient.js`<br/>`tests/transcript-store.test.mjs` (NEW) | `server/**`<br/>`vscode-extension/src/views/**`<br/>`vscode-extension/extension.js`<br/>`vscode-extension/package.json` | `node --test tests/transcript-store.test.mjs` |
| **Wave 1** | **Mod D**<br/>侧边栏 WebviewView（均分工作区 + 动态卡片） | `vscode-extension/src/views/workersSidebarView.js` (NEW)<br/>`vscode-extension/media/sidebar/index.js` (NEW)<br/>`vscode-extension/media/sidebar/styles.css` (NEW)<br/>`tests/sidebar-view.test.mjs` (NEW) | `server/**`<br/>`vscode-extension/src/data/**`<br/>`vscode-extension/extension.js`<br/>`vscode-extension/package.json` | `node --test tests/sidebar-view.test.mjs` |
| **Wave 1** | **Mod E**<br/>桌面端聊天面板与 Composer | `vscode-extension/src/views/workerChatPanel.js` (NEW)<br/>`vscode-extension/media/chat/index.js` (NEW)<br/>`vscode-extension/media/chat/styles.css` (NEW)<br/>`tests/chat-view.test.mjs` (NEW) | `server/**`<br/>`vscode-extension/src/data/**`<br/>`vscode-extension/extension.js`<br/>`vscode-extension/package.json` | `node --test tests/chat-view.test.mjs` |
| **Wave 2** | **Mod F**<br/>总装接线、Manifest 升级与 E2E | `server/codex-mcp.mjs`（MCP 工具接入 `thread-chain.mjs` 与 `1.6.0`）<br/>`vscode-extension/package.json`<br/>`vscode-extension/extension.js`<br/>`tests/integration-e2e.test.mjs`<br/>`tests/extension-core.test.mjs`<br/>`tests/webview-render.test.mjs`<br/>`plugin.json`、`README.md`、`vscode-extension/CHANGELOG.md`、`vscode-extension/README.md` | 业务核心下沉到 Mod A–E，不在 `extension.js` 堆砌复杂逻辑 | `node --test tests/*.test.mjs`<br/>`agy plugin validate . --strict` |

---

## 2. 分 Mod 详细任务拆解

### Mod A：后端控制平面、Supervisor 与基线隐患加固（Backend Control Plane & Hardening）

- **目标**：实现原子控制文件协议、`worker-ctl.mjs` 全套干预子命令，以及 `codex-mcp.mjs` supervisor 的无竞态 `Steer` / `Queue` / `Stop` 执行闭环；同时顺带修复 v1.5 架构 Review 发现的 7 项底层稳定性/安全隐患（H1–H7）。
- **具体任务**：
  - [ ] **A1（原子协议 + H1/H3/H4 基础工具）**：新建 `server/control-protocol.mjs`，导出：
    - `assertValidJobId(jobId)` / `resolveSafeJobDir(jobsRoot, jobId)`（正则 `/^[\w-][\w.-]*$/` + 拒绝 `.`/`..` + 校验不逃逸 `jobsRoot`，修复 **H3**）；
    - `writeJsonAtomic(filePath, data)`（唯一临时名 `.<file>.<pid>.<rand>.tmp` + `renameSync` + Windows `EPERM`/`EBUSY`/`EACCES` 4 次短间隔退避重试与残留 tmp 清理，修复 **H1**）；
    - `isPidAlive(pid)`（将 `err.code === "EPERM"` 正确视为存活，与 `wait-job.mjs` 对齐，修复 **H4**）；
    - `cancel.json` / `steer.json` / `steer.ack.json` / `queue.json` 的原子读写删封装。
  - [ ] **A2（Meta Schema + 复用安全原语）**：在 `server/codex-mcp.mjs` 中把 `jobDirOf`、`writeMeta`、`isPidAlive` 接入 `control-protocol.mjs`（修复 **H1/H3/H4**），并扩展 `spawnCodexJob` 的 `meta.json` 初始化字段：`root_job_id`、`actor`（默认 `"coordinator"`）、`intervention_kind`、`cancelled_by`、`cancel_reason`、`superseded_by_job_id`、`continued_by_job_ids`、`queued_count`。
  - [ ] **A3（Supervisor 控制钩子 + H2/H5/H6/H7 加固）**：重构 `spawnCodexJob`：
    - 兼容读取 `cancel.json` 与旧 `cancel.requested`，区分 `user_stop` 与 `coordinator_cancel`，写入 `cancelled_by` / `cancel_reason`，并在 `timeline.jsonl` 追加 `USER_STOP`。
    - 检测到 `steer.json` 时：
      1. 若 `meta.session_id` 已就绪：终止当前子进程 → 启动子 job（`actor: "user"`, `intervention_kind: "user_steer"`, 继承 `root_job_id`/`session_id`/`effective_cwd || cwd`/`sandbox`/`model`/`reasoning_effort`）→ **在单次原子 `writeMeta` 中同时设置 `parent.superseded_by_job_id = child.job_id` 与 `parent.status = "cancelled"`** → 写入 `steer.ack.json`。
      2. 若 `meta.session_id` 尚未捕获：最多等待 `2500ms` 观察 `thread.started`；超时仍无 `session_id` 则以合成 Prompt（原 prompt + `[User Steering Instruction]`）新起 `codex exec` 子 job 并同样完成 `superseded_by_job_id` 原子落盘与 ack。
    - 当前轮正常 `exitCode === 0` 且 `queue.json` 非空时：弹出队首消息、将其余队列原子迁移至子 job 的 `queue.json`、启动子 job（`intervention_kind: "user_queue"`），在同一次 `writeMeta` 中写入 `superseded_by_job_id` 与 `status: "completed"`，并追加 `USER_QUEUE_DISPATCH` 时间线事件。
    - **修复 H2**：`launchAttempt()` 与 `launchLocalJob()` 的子进程 `cwd` 统一优先使用 `meta.effective_cwd || meta.cwd`，确保 `worktree: true` 在原地自动恢复及 `Steer`/`Queue`/`Resume` 场景下始终留在原 worktree。
    - **修复 H5**：`finish()` 在确认 `last-message.md` 兜底落盘（若文件不存在但 `job.assistantMessages` 非空则写出）并 `resolveDone` 后，释放 `job.assistantMessages` / `job.recentTimeline` / `job.fileActions` 并从 `activeJobs` 移除，消除长会话内存泄漏。
    - **修复 H6**：Watchdog 的 `reconnect_stall` 仅由有意义的 `stdout` 进展重置（不被 `stderr` 噪声清零），并增加基于 `last_meaningful_event_at` 的二级硬停滞上限 `CODEX_WORKER_MEANINGFUL_STALL_SEC`（默认 `900s`，范围 `60–7200`）。
    - **修复 H7**：`boundedCapture` 将当前 `AbortController` 挂载到 `job.activeCaptureController`，在 `job.cancel()`、`steer` 与 `cleanupOnExit()` 时立即 `abort()`。
  - [ ] **A4**：扩展 `launchLocalJob` 支持 `actor`、`intervention_kind`，继承 `effective_cwd || cwd`，并在 `resume`/`retry` 启动后把新 `job_id` 追加写回父 job 的 `meta.continued_by_job_ids`。
  - [ ] **A5**：升级 `server/worker-ctl.mjs`，支持全部 6 个子命令：`cancel`、`steer`、`queue`、`queue-remove`、`resume`、`retry`，复用 `isPidAlive` 处理“操作瞬间目标任务恰好结束”的自动降级（`steer`/`queue` → `resume`）及“supervisor 进程已死”的孤儿兜底。
  - [ ] **A6**：编写 `tests/control-plane.test.mjs`，使用 mock `codex` 可执行脚本验证：
    - `user_stop` 不写 `superseded_by_job_id` 且标注 `cancelled_by: "user"`；
    - `steer` 严格满足“先落子 job 与 `superseded_by_job_id`，再写父终态”；
    - 启动早期无 `session_id` 时的 `steer` 降级合成 prompt；
    - 多条 `queue` 按 FIFO 接续且剩余队列正确迁移；
    - `queue-remove` 准确更新 `queued_count`；
    - 回归覆盖 **H1–H6**：Windows `EPERM/EBUSY` 重试落盘、`jobDirOf("..")` 拒绝越权、`isPidAlive` 的 `EPERM` 判定、`worktree: true` 恢复保持 `effective_cwd`、`finish()` 后 `activeJobs` 释放、持续 `stderr` 噪声下二级 `MEANINGFUL_STALL_SEC` 触发。

---

### Mod B：AGY 同步与链式等待（Coordinator Sync & AGY Contract）

- **目标**：让 `wait-job.mjs` 无缝支持用户 Steer/Queue 链式跟随与用户 Stop 立即唤醒，抽离 `thread-chain.mjs` 提供给 MCP 工具调用，并更新 AGY 规则与 Skill 编排指南。
- **具体任务**：
  - [ ] **B1**：新建 `server/thread-chain.mjs`（纯 ESM，依赖仅限 Node 内置模块），导出：
    - `walkThreadChain(jobsRoot, startJobId, { maxHops = 20 })`：沿 `superseded_by_job_id` 与 `continued_by_job_ids`（及必要时的扫描回退）构建有序链，返回 `{ rootJobId, requestedJobId, latestJobId, latestMeta, chain, userIntervened, interventions }`。
    - `summarizeInterventions(chain, { maxItems = 10, maxPreviewChars = 200 })`：产出紧凑、上下文安全的 `thread_interventions` 数组。
    - `checkResumeGuard(jobsRoot, targetJobId, { acknowledgeUserInterventions = false })`：判定 `codex_resume` 是否因“用户正在运行中对话”或“存在未确认的用户后续轮次”而被拦截，并返回结构化错误信息与 `latest_job_id` / `wait_command`。
  - [ ] **B2**：升级 `server/wait-job.mjs`：
    - 支持 `--follow-chain`（默认开启）与 `--no-follow-chain`。
    - 当监听的 `current_job_id` 出现 `superseded_by_job_id` 时，防环（`visited` Set + `maxHops = 20`）并自动切换 `fs.watch` 与状态轮询至新尾节点，同时收集沿途 `interventions`。
    - 当尾节点到达终态且无 `superseded_by_job_id` 时退出，按 **Spec 契约 4** 输出包含 `requested_job_id`、`job_id`、`root_job_id`、`user_intervened`、`cancelled_by`、`cancel_reason`、`chain_length`、`interventions`、`recommended_action` 的 JSON。
    - 保持孤儿进程检测（5s 宽限期）在链式切换后的尾节点上同样有效。
  - [ ] **B3**：更新 `rules/AGENTS.md` 与 `skills/codex-worker/SKILL.md`：
    - 补充“用户干预协作规范”：遇到 `user_stopped_do_not_auto_restart` 禁止擅自重启；遇到 `user_intervened: true` 以 `latest_job_id` 为准读取结果并尊重用户插话指令；遇到 `codex_resume` 防覆盖拦截时先同步最新状态或等待用户结束。
  - [ ] **B4**：编写 `tests/coordinator-sync.test.mjs`，验证：
    - `user_stop` 立即唤醒 `wait-job.mjs` 并返回 `recommended_action: "user_stopped_do_not_auto_restart"`；
    - `user_steer` 链式跳接（`job_A` cancelled + `superseded_by_job_id: job_B` → `job_B` completed），`wait-job.mjs` 不提前退出，待 `job_B` 完成后输出完整 `interventions`；
    - `user_queue` 链式跳接（`job_A` completed + `superseded_by_job_id: job_B` → `job_B` completed）；
    - 循环指针与超长跳数安全终止不死循环；
    - `checkResumeGuard` 正确拦截运行中用户会话及未确认的过期父节点 resume。

---

### Mod C：扩展数据层、对话构建与控制客户端（Extension Data & Control Client）

- **目标**：在扩展数据层支持线程级聚合、完整未截断的聊天 Transcript 构建、新增状态推导（`steering` / `user_stopped`），并扩展 `controlClient.js` 调用新的 `worker-ctl.mjs` 能力。
- **具体任务**：
  - [ ] **C1**：更新 `vscode-extension/src/data/jobStore.js`：
    - `deriveDisplayState` 新增支持 `phase === "steering"`（显示 `Steering…`）及 `cancelled_by === "user" && cancel_reason === "user_stop"`（显示 `Stopped by you`）。
    - 读取每个 job 时同时探测 `queue.json`（轻量读取长度或复用 `meta.queued_count`），并把 `queued_count`、`superseded_by_job_id`、`actor`、`intervention_kind` 纳入变更指纹哈希。
    - 新增方法 `getThreads()` / `getThreadByJobId(id)` / `getThreadByKey(threadKey)`：基于 `session_id || root_job_id || 链根 job_id` 将 Resume 链归并为一个 `ThreadRecord`（含按时间排序的 `jobs[]`、`rootJob`、`latestJob`、`turnCount`、`userIntervened`、`queuedCount`），兼容旧 v1.5 无 `root_job_id` 的任务。
  - [ ] **C2**：更新 `vscode-extension/src/data/jobWatcher.js`：
    - 运行中 job 目录监听文件扩展为 `meta.json`、`timeline.jsonl`、`events.jsonl`、`queue.json`。
    - 新增 `onJobArtifactChange(jobId, filename)` 回调（向后兼容原 `onTimelineChange`），确保流式聊天和待发队列变动能以 150ms 防抖推送到已打开的 Chat 面板与 Sidebar。
  - [ ] **C3**：新建 `vscode-extension/src/data/transcriptBuilder.js`：
    - 导出 `createTranscriptBuilder({ diffService, renderSafeMarkdown })`，提供 `buildThreadPayload(thread, { store })` 返回严格符合 **Spec 契约 6A** 的 `ChatThreadPayload`。
    - 优先流式解析每轮 `events.jsonl`：
      - 完整提取 `agent_message`（不截断）并用 `renderSafeMarkdown` 渲染 `html`；
      - 完整提取 `reasoning`、`command_execution`（配对 start/done，保留耗时/退出码/输出，单条输出软上限 16KB）、`mcp_tool_call`、`web_search`、`file_change`、`todo_list`；
      - 若 `events.jsonl` 缺失或未产出助手文本，无缝回退至 `timeline.jsonl` + `last-message.md`（兼容旧版任务）。
    - 读取 `queue.json`（仅尾节点）填充 `queuedItems`；聚合整条链的文件改动（标注每文件最近所属 `jobId`）与累计 `totalUsage` / `totalElapsedMs`。
    - 为已终态的历史轮次建立 `(mtimeMs, size)` 内存缓存，避免每次流式刷新都重读历史大文件。
  - [ ] **C4**：扩展 `vscode-extension/src/services/controlClient.js`：
    - 新增 `steerJob(job, prompt)`、`queueJob(job, prompt)`、`removeQueuedJob(job, itemId)`；
    - 更新 `cancelJob(job, opts)` 优先调用 `worker-ctl.mjs cancel --actor user --reason user_stop`（失败时优雅降级为写 `cancel.json`），并保留二次确认配置项；
    - 更新 `resumeJob(job, prompt)` 传递 `--actor user`。
  - [ ] **C5**：编写 `tests/transcript-store.test.mjs`，覆盖：多轮链聚合（含无 `root_job_id` 的旧数据）、`events.jsonl` 完整消息与回退逻辑、终态轮次缓存命中、队列读写及 `controlClient` 新方法参数校验。

---

### Mod D：侧边栏 WebviewView（工作区均分布局 + 动态卡片）

- **目标**：实现全新的 `WorkersSidebarView`，替代原单行 `TreeView`，打造熟悉、大气、可快速点击和操作的桌面端侧边栏体验。
- **具体任务**：
  - [ ] **D1**：新建 `vscode-extension/src/views/workersSidebarView.js`：
    - 导出 `buildSidebarHtml(webview, extensionUri, vscode)`（严格 16-byte nonce CSP，零外部依赖）、`buildSidebarPayload({ store, vscode, config })`（严格符合 **Spec 契约 6B**）及 `createWorkersSidebarViewProvider({ vscode, extensionUri, store, actions, controlClient })`。
    - 实现 `resolveWebviewView(webviewView)`：设置 `enableScripts: true`、`localResourceRoots`、实时同步 `webviewView.badge`（运行数角标）与 `webviewView.description`。
    - 处理 **Spec 契约 6C** 中的 Sidebar → Host 消息白名单，做好输入校验与错误捕获。
  - [ ] **D2**：新建 `vscode-extension/media/sidebar/styles.css`：
    - 完全适配 VS Code 主题变量（`--vscode-sideBar-background`、`--vscode-editor-background`、`--vscode-focusBorder`、`--vscode-charts-blue` 等），同时兼容暗色与亮色主题。
    - 实现 **Workspace Split Panes 弹性均分布局**：
      - `.ws-container { display: flex; flex-direction: column; height: 100vh; overflow-y: auto; gap: 6px; }`
      - 展开分区 `.ws-pane { flex: 1 1 0; min-height: 160px; display: flex; flex-direction: column; overflow: hidden; }`
      - 折叠分区 `.ws-pane.collapsed { flex: 0 0 auto; min-height: 0; }`
      - 内部分区卡片列表 `.ws-body { flex: 1 1 auto; overflow-y: auto; padding: 6px 8px; display: flex; flex-direction: column; gap: 8px; }`
    - 设计大号动态 Worker 卡片 `.worker-card`：圆角、hover 浮起反馈、运行中左侧高亮条 + 柔和脉动状态点、清晰排版（标题 + 状态胶囊 / 动态预览 / 底部元信息行 / hover 快捷按钮）。
  - [ ] **D3**：新建 `vscode-extension/media/sidebar/index.js`：
    - 无框架纯 DOM 渲染（除图标 SVG 常量外全用 `textContent` 防 XSS）；
    - 使用 `api.getState()` / `api.setState()` 持久化各工作区折叠态与筛选条状态；
    - 客户端内置 1s 轻量计时器刷新运行中卡片的 Elapsed / Idle 显示（无需高频重新拉取数据）；
    - 实现筛选空态、目录缺失态、读取错误态及快捷操作按钮（点击卡片打开 Chat，点 Stop 阻止冒泡仅触发停止，点 Diff 打开变动）。
  - [ ] **D4**：编写 `tests/sidebar-view.test.mjs`，验证：CSP nonce 唯一性、`buildSidebarPayload` 线程去重与工作区排序（运行中优先 → 当前工作区优先 → 最新活跃）、消息白名单分发与 badge 更新。

---

### Mod E：桌面端聊天面板与 Composer（Desktop Chat WebviewPanel）

- **目标**：实现全新的 `WorkerChatPanel`，按线程单例复用，提供类似 Codex Desktop / Claude Desktop 的连续对话阅读、折叠工作过程、轻量化 Changes/Diagnostics 抽屉与运行中 Steer/Queue/Stop Composer。
- **具体任务**：
  - [ ] **E1**：新建 `vscode-extension/src/views/workerChatPanel.js`：
    - 导出 `buildChatHtml(webview, extensionUri, vscode)` 与 `createWorkerChatManager({ vscode, extensionUri, store, transcriptBuilder, diffService, controlClient, actions })`。
    - 面板 Map **按 `threadKey` 索引**：`open(jobOrThreadKey, initialDrawer)` 时自动解析 `threadKey`，同一线程任意历史/子 `job_id` 均复用同一面板并 `reveal()`；发起 `steer` / `queue` / `resume` / `retry` 产生新 `job_id` 时**保持在当前面板内原地更新**（不另开新 Tab！）。
    - 实现 **Spec 契约 6C** 全部 Chat → Host 消息处理，含 `jobPath` 路径逃逸防护、防并发双击锁（`state.busy`）以及 `promoteQueuedToSteer`（先删队列项再触发 `steer`）。
  - [ ] **E2**：新建 `vscode-extension/media/chat/styles.css`：
    - Codex Desktop / Claude Desktop 风格对话排版：居中舒适阅读宽度（如 `max-width: 860px`）、顶部吸顶精简 Header、中间可滚动对话流、底部固定圆角 Composer 卡片。
    - 差异化气泡样式：Coordinator / User 发起气泡（带角色胶囊，超长初始 Prompt 默认折叠可展开）、极简折叠工作过程条（`<details class="work-group">`）、干净的 Markdown 助手正文排版（代码块、表格、引用块、链接）、系统干预分割横幅。
    - 右侧滑出式 `Changes` 与 `Diagnostics` 抽屉（小窄屏自动退化为全宽覆盖层，不挤占聊天流）。
    - Composer 运行态双模式切换胶囊（`Steer` vs `Queue`）、待发队列条（Queued Strip）与红色 `Stop` 按钮。
  - [ ] **E3**：新建 `vscode-extension/media/chat/index.js`：
    - 按 `threadKey` 保存草稿与运行中发送模式（`steer` / `queue`）；
    - 智能贴底滚动：用户在底部时自动跟随新消息/新步骤；向上回看历史时暂停自动滚动并弹出 `↓ New activity` 浮动按钮；
    - 仅在 `assistantMessages[].html` 上使用 `innerHTML`（保留相对路径文件链接点击跳转 `openFile`），其余节点严格使用 `textContent`；
    - 记住用户手动展开/折叠的工作步骤 `<details>` 状态，流式刷新不抖动不丢输入框焦点。
  - [ ] **E4**：编写 `tests/chat-view.test.mjs`，验证：CSP nonce 安全、按 `threadKey` 面板单例复用（`job_A` 与子 `job_B` 打开同一 panel）、Steer/Queue/Stop/RemoveQueued 消息路由与路径校验防护。

---

### Mod F：Wave 2 总装接线、Manifest 迁移与 E2E 验证（Integration）

- **前置条件**：Mod A、B、C、D、E 全部合并且各自单测通过。
- **具体任务**：
  - [ ] **F1（MCP 服务端接线 + H8 修复）**：在 `server/codex-mcp.mjs` 中引入 `server/thread-chain.mjs`：
    - 升级 `handleCodexResult`（默认 `follow_chain: true`，附带 `latest_job_id`、`user_intervened`、`cancelled_by`、`cancel_reason`、`thread_interventions`、`recommended_action`）；
    - 升级 `handleCodexStatus`（透出线程与干预字段）；
    - 升级 `handleCodexResume`（接入 `checkResumeGuard` 防覆盖保护，新增 `acknowledge_user_interventions` 可选参数）；
    - **修复 H8**：在 `TOOLS` JSON Schema 中为 `codex_review` 和 `codex_resume` 补齐 `worktree` / `skip_git_repo_check` 字段声明，并在 `handleCodexReview` 带自定义 prompt 回退调用 `handleCodexStart` 时透传 `worktree` / `worktree_path`；
    - 更新 `TOOLS` 新增参数 Schema 与 `SERVER_VERSION = "1.6.0"`。
  - [ ] **F2（扩展 Manifest 与入口接线）**：
    - 更新 `vscode-extension/package.json`：将 `views.codexWorker[0]` 添加 `"type": "webview"`，保留视图标题栏命令，清理已失效的 `TreeView` 专属 `view/item/context` 菜单项，更新版本号至 `1.6.0`。
    - 更新 `vscode-extension/extension.js`：用 `vscode.window.registerWebviewViewProvider("codexWorker.jobsView", sidebarProvider)` 替代 `createTreeView`，用 `createWorkerChatManager` 替代 `createWorkerDetailManager`，连接 `transcriptBuilder`、`jobWatcher.onJobArtifactChange` 及快捷命令（`switchTask`、`openDetails`、`openLogs` 等统一打开 Chat 面板）。
  - [ ] **F3（全量测试与旧测试对齐）**：
    - 升级 `tests/integration-e2e.test.mjs` 的 mock VS Code Host（支持 `registerWebviewViewProvider`）并新增 3 条完整端到端场景：
      1. `AGY codex_start -> wait-job -> VS Code user_stop -> wait-job 立即唤醒 + codex_result 报 user_stopped_do_not_auto_restart`；
      2. `AGY codex_start -> wait-job -> VS Code user_steer -> wait-job 自动跟进 job_B 完成后唤醒 + codex_result 返回 job_B 结果与 user_interventions`；
      3. `AGY codex_start -> wait-job -> VS Code user_queue -> 自动接续 job_B -> codex_resume(job_A) 触发防覆盖保护`。
    - 清理或更新 `tests/extension-core.test.mjs`、`tests/webview-render.test.mjs` 以匹配新模块，确保 `node --test tests/*.test.mjs` 100% 通过。
  - [ ] **F4（发布元数据与文档）**：
    - 更新 `plugin.json`（`1.6.0`）、`README.md`、`vscode-extension/README.md`、`vscode-extension/CHANGELOG.md`；
    - 运行 `agy plugin validate C:\Users\Administrator\.gemini\config\plugins\codex-worker --strict` 验证通过。

---

## 3. 可直接派发的 Agent Brief 模板（Wave 1）

启动并行协作时（例如通过 `codex_start(..., worktree: true)` 或多 subagent / `/swarm`），可直接复制对应 Brief 派发：

### Agent Brief — Mod A
> **工作目录**：`C:\Users\Administrator\.gemini\config\plugins\codex-worker`
> **必读规范**：`docs/specs/desktop-chat-ux-and-steering-spec.md`（契约 1、2、3 与第 4.1 节 H1–H7）与 `docs/specs/desktop-chat-ux-and-steering-tasks.md`（Mod A）。
> **范围**：仅新建/修改 `server/control-protocol.mjs`、`server/worker-ctl.mjs`、`server/codex-mcp.mjs`（仅基础辅助函数与 supervisor/`spawnCodexJob`/`launchLocalJob` 部分）、`tests/control-plane.test.mjs`。严禁触碰 `wait-job.mjs`、`thread-chain.mjs`、`TOOLS` schema 和 `vscode-extension/**`。
> **完成标准**：实现原子控制文件协议、`worker-ctl.mjs` 6 个子命令、supervisor 无竞态 `steer`/`queue`/`cancel` 闭环，以及 H1–H7 基线隐患修复（Windows `EPERM/EBUSY` 原子写重试、`worktree: true` 恢复保留 `effective_cwd`、`jobDirOf` 路径穿越拦截、`isPidAlive` 支持 `EPERM`、`activeJobs` 终态释放、Watchdog 二级 `MEANINGFUL_STALL_SEC` 防活锁、`boundedCapture` 显式 abort）；运行 `node --test tests/control-plane.test.mjs tests/resilience.test.mjs` 全部通过，汇报改动文件与测试结果。

### Agent Brief — Mod B
> **工作目录**：`C:\Users\Administrator\.gemini\config\plugins\codex-worker`
> **必读规范**：`docs/specs/desktop-chat-ux-and-steering-spec.md`（契约 1、4、5）与 `docs/specs/desktop-chat-ux-and-steering-tasks.md`（Mod B）。
> **范围**：仅新建/修改 `server/thread-chain.mjs`、`server/wait-job.mjs`、`rules/AGENTS.md`、`skills/codex-worker/SKILL.md`、`tests/coordinator-sync.test.mjs`。严禁触碰 `server/codex-mcp.mjs`、`server/worker-ctl.mjs` 和 `vscode-extension/**`。
> **完成标准**：实现 `thread-chain.mjs` 链追踪与防覆盖守卫、`wait-job.mjs` 链式跟随与 `user_stop` 立即唤醒、以及 AGY 规则更新；运行 `node --test tests/coordinator-sync.test.mjs` 全部通过。

### Agent Brief — Mod C
> **工作目录**：`C:\Users\Administrator\.gemini\config\plugins\codex-worker`
> **必读规范**：`docs/specs/desktop-chat-ux-and-steering-spec.md`（契约 1、2、6A）与 `docs/specs/desktop-chat-ux-and-steering-tasks.md`（Mod C）。
> **范围**：仅新建/修改 `vscode-extension/src/data/jobStore.js`、`vscode-extension/src/data/jobWatcher.js`、`vscode-extension/src/data/transcriptBuilder.js`、`vscode-extension/src/services/controlClient.js`、`tests/transcript-store.test.mjs`。严禁触碰 `server/**`、`vscode-extension/src/views/**`、`extension.js`、`package.json`。
> **完成标准**：实现线程聚合、基于 `events.jsonl`（带回退与终态缓存）的完整 `ChatThreadPayload` 构建、Watcher 扩展与 `controlClient` 新方法；运行 `node --test tests/transcript-store.test.mjs` 全部通过。

### Agent Brief — Mod D
> **工作目录**：`C:\Users\Administrator\.gemini\config\plugins\codex-worker`
> **必读规范**：`docs/specs/desktop-chat-ux-and-steering-spec.md`（第 2.2 节、契约 6B/6C、第 4 节）与 `docs/specs/desktop-chat-ux-and-steering-tasks.md`（Mod D）。
> **范围**：仅新建 `vscode-extension/src/views/workersSidebarView.js`、`vscode-extension/media/sidebar/index.js`、`vscode-extension/media/sidebar/styles.css`、`tests/sidebar-view.test.mjs`。零外部依赖，适配 VS Code 亮/暗主题变量，严格遵循 CSP nonce 与防 XSS 规则。
> **完成标准**：实现工作区弹性均分/可折叠分区与大号动态线程卡片 WebviewView，运行 `node --test tests/sidebar-view.test.mjs` 全部通过。

### Agent Brief — Mod E
> **工作目录**：`C:\Users\Administrator\.gemini\config\plugins\codex-worker`
> **必读规范**：`docs/specs/desktop-chat-ux-and-steering-spec.md`（第 2.3 节、契约 6A/6C、第 4 节）与 `docs/specs/desktop-chat-ux-and-steering-tasks.md`（Mod E）。
> **范围**：仅新建 `vscode-extension/src/views/workerChatPanel.js`、`vscode-extension/media/chat/index.js`、`vscode-extension/media/chat/styles.css`、`tests/chat-view.test.mjs`。零外部依赖，复用 `src/views/markdownSafe.js`。
> **完成标准**：实现按 `threadKey` 单例复用的桌面端聊天面板、折叠式工作步骤、右侧 Changes/Diagnostics 抽屉以及运行中 Steer/Queue/Stop Composer；运行 `node --test tests/chat-view.test.mjs` 全部通过。
