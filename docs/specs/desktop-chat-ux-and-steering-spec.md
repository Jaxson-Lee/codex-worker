# Codex Worker v1.6 设计方案：桌面端对话式 UI、工作区均分布局与用户干预同步协议

- **日期**：2026-12-16
- **目标仓库**：`codex-worker`（本地路径 `~/.gemini/config/plugins/codex-worker`）
- **基线版本**：`v1.5.0`（commit `033fd9f`）
- **目标版本**：`v1.6.0`
- **技术约束**：零外部 npm 依赖（纯 Node.js ESM 服务端 + 纯 CommonJS VS Code 扩展 + 原生 HTML/CSS/JS Webview + `node:test` 测试套件）

---

## 1. 背景与核心目标

`v1.5.0` 引入了结构化活动卡片（5 Tab 的 `WorkerDetailPanel`）与原生 `TreeView` 侧边栏，但从高频使用的开发者视角存在四个核心体验断层：

1. **侧边栏信息密度与空间分布不合理**：原生 `TreeView` 受限于单行项展示，无法渲染高可读性的动态任务卡片；多工作目录全部挤在侧边栏顶部，视觉重心失衡。
2. **详情页偏“日志监控器”而非“对话工具”**：用户对 Codex Desktop / Claude Desktop 的心智模型是“连续对话流 + 可折叠工作步骤 + 底部随时可输入的 Composer”，而不是在 Overview / Activity / Result 三个 Tab 间来回跳转。
3. **运行中无法自然插话与改道**：当前输入框在运行中处于禁用状态，且每次 Resume 会弹出一个全新的孤立 Panel，割裂了同一会话的上下文。
4. **用户干预后与 AGY 父智能体的状态不同步**：用户在 VS Code 中点击停止（Stop）或中途插话改道（Steer / Queue）后，后端需要无竞态地维护会话链，并让挂起在 `wait-job.mjs` 上的 Antigravity（AGY）父智能体准确感知“用户截断”与“用户改道后的最终结果”，避免父智能体误判取消而擅自重跑、或覆盖用户刚刚给 Codex 的新指令。

### 明确的目标（In Scope）
- **侧边栏全面升级为 `WebviewView`**：工作目录采用弹性均分 / 可折叠分区（Split Panes）；每个子 Worker 线程渲染为大号、易点击的动态卡片。
- **详情页升级为桌面端聊天视图（`WorkerChatPanel`）**：按 `session_id` / Resume 链合并为单条连续对话流，展示完整未截断的 Markdown 消息、折叠式思考/命令/文件操作步骤组、内联文件 Diff 芯片，以及右上角轻量 `Changes` / `Diagnostics` 抽屉。
- **双模式运行中插入对话 + 独立截断**：输入框支持 `Steer`（立即打断并携新指令同会话续跑，默认）、`Queue`（排队待当前轮结束后自动接续）和独立 `Stop` 按钮。
- **后端无竞态控制平面 + AGY 协调器同步协议**：区分 `user_stop`（立即唤醒 AGY）与 `user_steer` / `user_queue`（`wait-job.mjs` 自动链式跟随至新尾节点完成后唤醒 AGY），并在 `wait-job`、`codex_result`、`codex_status`、`codex_resume` 及 `AGENTS.md` / `SKILL.md` 中完整透传用户干预摘要与防覆盖保护。

### 明确的非目标（Out of Scope）
- 不引入 React/Vue/Vite 等前端构建链或外部运行时依赖，保持零构建、直接 `git pull` + Reload 生效。
- 不替换底层 `codex exec --json` / `codex exec resume --json` CLI 为实验性长连接协议（继续基于稳定的子进程 supervisor + 原子控制文件实现，确保跨平台与自动恢复稳定）。
- 不依赖未公开的 Antigravity 内部私有 API 向空闲会话强行注入消息；AGY 同步严格通过官方 MCP 工具返回、`wait-job.mjs` 后台唤醒和 `AGENTS.md` / `SKILL.md` 契约实现。

---

## 2. 总体架构与交互设计

### 2.1 系统分层图

```mermaid
flowchart LR
  subgraph AGY["Antigravity (Parent Coordinator)"]
    Agent["AGY Agent<br/>(rules/AGENTS.md + SKILL.md)"]
    Wait["Background Watcher<br/>server/wait-job.mjs"]
  end

  subgraph Backend["codex-worker Backend (Node ESM)"]
    MCP["server/codex-mcp.mjs<br/>MCP Tools + Supervisor"]
    Ctl["server/worker-ctl.mjs<br/>CLI: steer/queue/cancel/resume/retry"]
    Proto["server/control-protocol.mjs<br/>Atomic File Protocol"]
    Chain["server/thread-chain.mjs<br/>Chain Traversal & Anti-Clobber"]
  end

  subgraph Disk["~/.gemini/codex-worker-jobs/<job_id>/"]
    Files["meta.json · prompt.txt · events.jsonl<br/>timeline.jsonl · last-message.md · changes.json<br/>cancel.json · steer.json · queue.json"]
  end

  subgraph VSCode["VS Code Extension"]
    Store["jobStore.js + jobWatcher.js<br/>+ transcriptBuilder.js"]
    Client["controlClient.js"]
    Side["Sidebar WebviewView<br/>(Workspace Split Panes + Dynamic Cards)"]
    Chat["Chat WebviewPanel<br/>(Codex/Claude Desktop Thread UI)"]
  end

  Agent -->|MCP stdio| MCP
  Agent -->|run_command bg| Wait
  MCP <--> Proto
  MCP <--> Chain
  Ctl <--> Proto
  Proto <--> Disk
  Chain <--> Disk
  Wait -->|fs.watch + follow chain| Disk
  Store -->|fs.watch + read| Disk
  Client -->|exec node worker-ctl.mjs| Ctl
  Side <-->|postMessage| Store
  Side -->|actions| Client
  Chat <-->|postMessage| Store
  Chat -->|steer/queue/stop/resume| Client
```

---

### 2.2 侧边栏设计（`WorkersSidebarView` — WebviewView）

替换原 `TreeView`（`codexWorker.jobsView` 改为 `"type": "webview"`），保留 Activity Bar 图标、`view.badge` 运行数角标以及顶部原生视图标题栏按钮（刷新、QuickPick 切换、状态筛选、仅当前工作区、打开目录、设置）。

#### A. 工作目录弹性均分布局（Workspace Split Panes）
- 外层容器为纵向 Flex 容器（`height: 100vh; display: flex; flex-direction: column; overflow-y: auto;`）。
- 每个工作目录为一个 `<section class="ws-pane">`：
  - **展开态**：`flex: 1 1 0; min-height: 160px; display: flex; flex-direction: column;`。
    - 当存在 **1 个**工作目录时，占满整个侧边栏高度。
    - 当存在 **2–3 个**工作目录时，均匀平分侧边栏可见高度，每个目录分区有自己的吸顶 Header（目录名、当前工作区 `★` 标识、运行中/已完成统计徽章、折叠箭头）和独立可滚动卡片区（`overflow-y: auto`）。
    - 当展开目录达到 **4 个及以上**时，由 `min-height: 160px` 保证每个目录仍有足够卡片可视空间，外层容器平滑纵向滚动，不挤压卡片。
  - **折叠态**：`flex: 0 0 auto; min-height: 0;`，仅保留紧凑的目录标题栏，把剩余高度自动均分给其他展开的工作目录。
  - 折叠状态按归一化工作区路径持久化在 `vscode.setState()` 中。
- 排序规则沿用并优化：有运行中任务的目录优先 → 当前打开的工作区优先 → 最近活跃时间倒序。

#### B. 线程级动态 Worker 卡片（Thread Cards）
- **去重聚合**：同一条 `session_id` / `root_job_id` 链上的多轮 Resume/Steer/Queue 不再拆成多条杂乱项，而是聚合为 **1 张动态 Worker 卡片**（点击直接打开整条对话流）。
- **可选主会话轻量分组**：同一工作区内，默认按 Antigravity 主会话（`coordinator_name`）以极简小标题分隔（仅 1 行次级标签，不做深层嵌套缩进）；切换为 Flat 模式时直接平铺卡片。
- **卡片信息结构**（大点击热区，Padding 10–12px，清晰圆角边框，活跃态左边框高亮 + 微弱呼吸动效）：
  1. **顶行**：任务标题（`label`） + 状态胶囊（`Running` 蓝色脉动 / `Steering…` / `Reconnecting 2/5` / `Recovering 1/3` / `Stalled` / `Completed` / `Failed` / `Stopped by You`）。
  2. **实时动态行**：运行中实时显示 `current_activity`（如 `Running command: npm test`）；结束后显示最新助手回复摘要（1–2 行省略）。
  3. **底行元信息条**：轮次徽章（`3 turns`）、耗时/空闲时长、改动文件数（`±4 files`）、干预标签（如 `User steered` / `1 queued`）。
  4. **悬停快捷操作**：运行中显示 `Stop` 图标按钮；有改动时显示 `Diff` 快捷图标；支持右键或菜单复制 `job_id`/`session_id`。
- **空状态与错误态**：Webview 内置优雅空态（无任务 / 筛选后为空 / 目录缺失 / 读取失败），提供一键重置筛选、显示全部工作区、打开设置等按钮。

---

### 2.3 对话式详情页设计（`WorkerChatPanel` — WebviewPanel）

将原 5 Tab 的 `WorkerDetailPanel` 重构为桌面端对话面板，**按线程键（`threadKey = session_id || root_job_id || job_id`）单例复用**——无论点击链上哪个旧 `job_id` 或发起 Steer/Resume 产生新 `job_id`，都在**同一个聊天窗口**中无缝续接，不再反复弹出新标签页。

#### A. 顶部紧凑栏（Header）
- **左区**：线程标题 + 面包屑（`Workspace / AGY Session`） + 实时状态胶囊 + 紧凑元数据条（累计耗时、模型、沙箱、累计 Token）。
- **右区**：
  - `Changes (N)` 按钮：切换右侧滑出抽屉（保留 `Task Snapshot` vs `Current Git` 范围切换、文件增删改徽章、`Open Diff` / `Open File`）。
  - `Diagnostics` 按钮：切换诊断抽屉（各轮 `job_id` / `session_id` 复制、恢复历史、`stderr.log` 尾部、`Open Raw Events`、`Open Folder`）。
  - 运行中显示醒目的 `Stop` 按钮。

#### B. 主对话流（Message Stream）
按时间线顺序渲染整条 Resume 链上的所有轮次（Turns）：

1. **发起消息气泡（User / Coordinator Bubble）**：
   - 右对齐或浅底色区分块，带发起者徽章：
     - `Antigravity`（`actor === "coordinator"`）
     - `You · Steered`（`intervention_kind === "user_steer"`）
     - `You · Queued`（`intervention_kind === "user_queue"`）
     - `You · Follow-up`（`intervention_kind === "user_followup"`）
     - `Auto-Recovery`（内部重试记录）
   - 展示 `prompt.txt` 全文（超长初始 Brief 默认折叠至 ~12 行，提供“展开全部”按钮，避免首屏被几百行 Prompt 霸屏）。
2. **折叠式工作过程组（Collapsible Work Group）**：
   - 类似 Codex / Claude Desktop 的过程折叠条，例如：
     `▸ Worked for 18s · 3 commands · 2 files edited · 1 plan update`（运行中默认展开最新进行中的步骤，完成后自动折叠或保持用户手动展开状态）。
   - 展开后按序呈现：
     - **Thinking**（完整思考文本，来自 `events.jsonl` 的 `reasoning` 项，回退到 `timeline.jsonl`）。
     - **Command / MCP**（配对的启动/完成条目，带退出码徽章、耗时、可展开完整命令输出）。
     - **File Edits**（内联可点击文件芯片 `[M] src/foo.js`，点击直接调用 `openBestDiff` 打开快照/Git Diff）。
     - **Plan / Todo**（紧凑进度清单）。
     - **Network / Recovery**（断线重连、HTTPS 降级、自动恢复提示）。
3. **助手回复消息（Assistant Markdown Bubble）**：
   - 展示该轮**完整未截断**的 `agent_message`（优先从 `events.jsonl` 解析每个 `agent_message` item，末条与 `last-message.md` 对齐去重；兼容无 `events.jsonl` 的旧任务）。
   - 经过 `markdownSafe.js` 安全渲染（支持代码块、表格、列表、工作区相对路径文件点击跳转），附带一键复制按钮。
4. **内联系统事件条（System Banners）**：
   - 当本轮被用户截断或改道时，在两轮之间插入清晰分隔条：
     - `⊘ Stopped by you — Antigravity coordinator has been notified.`
     - `↪ Interrupted & steered by you — continuing session in next turn.`
     - `◷ Queued message dispatched automatically.`

#### C. 底部常驻输入框（Persistent Composer）
- **空闲/结束态**：
  - 多行自适应输入框（`Enter` 换行，`Ctrl+Enter` / `Cmd+Enter` 发送，草稿按 `threadKey` 持久化）。
  - 主按钮：`Send`（有 `session_id` 时走 `resume`）；若上一轮失败/取消且尚未续聊，旁置 `Retry` 按钮。
- **运行态**：
  - 输入框**始终可用**！
  - 双模式切换胶囊（Segmented Control）：
    - **`Steer`（默认）**：立即打断当前子进程并带着新消息用同 `session_id` 续跑。
    - **`Queue`**：把消息加入待发送队列，当前轮正常完成后自动接续执行。
  - 独立 **`Stop`** 按钮（截断当前任务且不启动新轮次，唤醒 AGY）。
  - **待发队列条（Pending Queue Strip）**：当 `queue.json` 非空时，在输入框上方展示待发消息列表，每条支持删除（Cancel queued）或直接提升为立即 `Steer`。

---

## 3. 冻结接口契约（Phase 0 — 跨模块单一事实源）

> **并行开发铁律**：以下 6 份契约在 Wave 1 启动前冻结。所有 Mod 严格遵循字段名、枚举值与文件命名，严禁私自改名；确需变更必须走集成阶段协调。

### 契约 1：`meta.json` v1.6 增量 Schema（向后兼容 v1.5）

所有新增字段均为可选（读取旧 v1.5 `meta.json` 时按默认值回退）：

```jsonc
{
  // --- 既有字段保持不变 ---
  "job_id": "20261216-153000-fix-auth-a1b2",
  "parent_job_id": "20261216-152500-fix-auth-99aa",
  "session_id": "019c...",
  "status": "running", // running | completed | failed | cancelled | interrupted

  // --- v1.6 新增线程与干预字段 ---
  "root_job_id": "20261216-152500-fix-auth-99aa", // 整条链的根 job_id；首轮等于自身 job_id
  "actor": "user",                                 // "coordinator" | "user" | "auto_recovery" (默认 "coordinator")
  "intervention_kind": "user_steer",               // null | "user_steer" | "user_queue" | "user_followup"
  "cancelled_by": null,                            // null | "coordinator" | "user" | "watchdog"
  "cancel_reason": null,                           // null | "user_stop" | "user_steer" | "coordinator_cancel" | "stall"
  "superseded_by_job_id": null,                    // 若因 user_steer 或 user_queue 自动接续了下一轮，写入子 job_id
  "continued_by_job_ids": [],                      // 完成后被后续 resume/followup 接续的子 job_id 列表（便于父查子）
  "queued_count": 0                                // 当前 queue.json 中待派发消息条数（用于侧边栏快速展示）
}
```

### 契约 2：原子控制文件与 `worker-ctl.mjs` CLI 协议

目录：`~/.gemini/codex-worker-jobs/<job_id>/`
所有控制文件及 `meta.json` 必须通过 `server/control-protocol.mjs` 提供的统一原子写函数 `writeJsonAtomic()` 落盘（唯一临时名 `.<name>.<pid>.<rand>.tmp` + `fs.renameSync`；在 Windows NTFS 上遇到 `EPERM`/`EBUSY`/`EACCES` 时执行 4 次短间隔退避重试并在失败时清理残留临时文件），防止高频并发读句柄触发竞态崩溃或写出半截 JSON。所有涉及 `job_id` 的目录解析必须通过 `assertValidJobId()`（严格匹配 `/^[\w-][\w.-]*$/` 且拒绝 `.` / `..`，并校验相对路径不逃逸 `JOBS_ROOT`）。

| 文件名 | 用途 | JSON Schema |
| :--- | :--- | :--- |
| `cancel.json` | 替代/增强空文件 `cancel.requested`（同时保留对旧 `cancel.requested` 的兼容读取） | `{ "actor": "user" \| "coordinator", "reason": "user_stop" \| "coordinator_cancel", "requested_at": ISO }` |
| `steer.json` | 请求 supervisor 立即打断当前子进程并用新 prompt 续跑 | `{ "request_id": string, "actor": "user", "prompt": string, "requested_at": ISO }` |
| `steer.ack.json` | supervisor 接管 `steer.json` 并启动新子 job 后写出，供 `worker-ctl` 确认返回 | `{ "request_id": string, "ok": boolean, "job_id": string?, "error": string?, "at": ISO }` |
| `queue.json` | 当前 job 运行中排队的后续消息列表 | `{ "items": [{ "id": string, "actor": "user", "prompt": string, "created_at": ISO }] }` |

#### `server/worker-ctl.mjs` 子命令规范
所有命令统一返回单行 JSON 至 `stdout`，退出码 `0` 表示 `ok: true`，`1` 表示 `ok: false`：

1. `node worker-ctl.mjs cancel --job-id <id> [--actor user|coordinator] [--reason user_stop|coordinator_cancel] [--jobs-dir <dir>]`
   - 返回：`{ "ok": true, "job_id": "<id>", "status": "cancelled" | "running", "cancel_reason": "user_stop" }`
2. `node worker-ctl.mjs steer --job-id <id> --prompt-stdin [--actor user] [--jobs-dir <dir>]`
   - 行为：若目标 job 正在运行且 supervisor 存活，写入 `steer.json` 并等待 `steer.ack.json`（超时 8s）；若目标 job 在写入瞬间已自然结束，自动降级为 `resume`；若 supervisor 已死（孤儿进程），清理孤儿并由 detached runner 直接启动接续 job 且回写父 `superseded_by_job_id`。
   - 返回：`{ "ok": true, "job_id": "<new_job_id>", "parent_job_id": "<id>", "root_job_id": "<root>", "session_id": "<sid|null>", "mode": "steer" | "resume_fallback" }`
3. `node worker-ctl.mjs queue --job-id <id> --prompt-stdin [--actor user] [--jobs-dir <dir>]`
   - 行为：若目标 job 正在运行，原子追加至 `queue.json` 并更新 `meta.queued_count`；若写入瞬间目标 job 已完成，自动转为 `resume` 立即执行并返回 `dispatched_immediately: true` + `job_id`。
   - 返回：`{ "ok": true, "job_id": "<id>", "queued_item": { "id", "created_at" }, "queued_count": N }`（或立即派发时 `{ "ok": true, "dispatched_immediately": true, "job_id": "<new_id>", ... }`）
4. `node worker-ctl.mjs queue-remove --job-id <id> --item-id <item_id> [--jobs-dir <dir>]`
   - 返回：`{ "ok": true, "job_id": "<id>", "removed": true, "queued_count": N }`
5. `node worker-ctl.mjs resume --job-id <id> --prompt-stdin [--actor user] [--jobs-dir <dir>]`
   - 沿用现有能力，新增支持 `--actor user`（写入 `intervention_kind: "user_followup"`，并把新 `job_id` 追加写入父 job `meta.continued_by_job_ids`）。
6. `node worker-ctl.mjs retry --job-id <id> [--actor user] [--jobs-dir <dir>]`
   - 沿用现有能力，回写 `root_job_id` 与父 `continued_by_job_ids`。

---

### 契约 3：Supervisor 无竞态状态机与关键写序

```mermaid
stateDiagram-v2
  [*] --> Running: spawnCodexJob
  Running --> Steering: steer.json detected
  Running --> Cancelling: cancel.json / cancel.requested
  Running --> DrainingQueue: exit 0 & queue.json non-empty
  Running --> Completed: exit 0 & queue empty
  Running --> Recovering: transient failure
  Running --> Failed: fatal / retries exhausted

  Steering --> SupersededCancelled: 1. kill child\n2. spawn childJob\n3. write superseded_by_job_id + status=cancelled\n4. write steer.ack.json
  DrainingQueue --> SupersededCompleted: 1. pop queue[0] (transfer remaining queue to child)\n2. spawn childJob\n3. write superseded_by_job_id + status=completed
  Cancelling --> UserCancelled: kill child & write cancelled_by + cancel_reason (superseded_by_job_id=null)
```

#### 必须严格遵守的 4 条竞态安全不变量
1. **先落盘子任务与指针，再写父终态**：无论是 `Steering` 还是 `DrainingQueue`，必须先创建并落盘子 job 的 `meta.json`，再在**同一次原子 `writeMeta(parentMeta)`** 中同时写入 `parentMeta.superseded_by_job_id = child.job_id` 与 `parentMeta.status = "cancelled" | "completed"`。这样 `wait-job.mjs` 永远不可能读到“父已终态但 `superseded_by_job_id` 尚为 `null`”的中间态！
2. **`session_id` 尚未产出时的 Steer 兜底**：如果用户在 Codex 启动后前 1–2 秒内（`thread.started` 尚未到达）点击 `Steer`：
   - supervisor 最多等待 `2500ms` 观察 `meta.session_id` 是否到达；
   - 若已拿到 `session_id`，正常 kill 并 `codex exec resume <session_id>`；
   - 若超时仍未拿到 `session_id`，直接 kill 当前进程，用新的 `codex exec` 启动子 job，其 prompt 为 `originalPrompt + "\n\n[User Steering Instruction]:\n" + steerPrompt`，并同样建立 `parent_job_id` / `root_job_id` / `superseded_by_job_id` 链条，绝不丢失用户消息。
3. **多条队列消息转移**：若 `queue.json` 有 `[Q1, Q2]`，当 `job_A` 完成时弹出 `Q1` 启动 `job_B`，并将剩余 `[Q2]` 原子迁移写入 `job_B/queue.json`（同时清空 `job_A/queue.json`），从而保证 `Q2` 在 `job_B` 完成后继续自动触发 `job_C`。
4. **独立时间线事件**：Supervisor 在处理上述事件时向 `timeline.jsonl` 追加明确事件：
   - `USER_STOP` / `USER_STEER` / `USER_QUEUE_DISPATCH`，方便时间线日志和聊天流渲染系统分隔条。
5. **Worktree 续跑目录不变量**：无论是原地自动恢复（`launchAttempt`）还是用户发起的 `Steer` / `Queue` / `Resume`，子进程 `cwd` 一律优先使用 `meta.effective_cwd || meta.cwd`，确保 `worktree: true` 场景不会在恢复或插话后错误落回主工作区。
6. **早期打断秒级响应**：`boundedCapture`（`captureBaseline` / `captureChanges`）需把当前 `AbortController` 暂挂至 `job.activeCaptureController`，在 `job.cancel()`、`steer` 与 `cleanupOnExit()` 时立即 `abort()`，避免任务刚启动前 4 秒内点击 Stop/Steer 被 Git 基线扫描阻塞。

---

### 契约 4：`wait-job.mjs` 链式跟随与 AGY 唤醒协议

`wait-job.mjs` 新增开关 `--follow-chain`（默认 `true`，`codex-mcp.mjs` 生成的 `wait_command` 自动启用；传 `--no-follow-chain` 可兼容严格单 job 监听）。

#### 核心状态判定逻辑
对每个被监听的 `requested_job_id`：
- 维护 `current_job_id`（初始等于 `requested_job_id`）、`visited` 集合（最大跟随跳数 `MAX_CHAIN_HOPS = 20`，防环）、`interventions` 数组。
- 当读取 `current_job_id/meta.json` 发现 `meta.superseded_by_job_id` 非空且未访问过：
  - 关闭旧目录 `fs.watch`，切换监听 `meta.superseded_by_job_id`；
  - 读取子 job 的 `actor` / `intervention_kind` / `prompt_preview`，若 `actor === "user"`，记录到 `interventions`；
  - **不判定为完成**，继续等待新尾节点！
- 当尾节点进入终态（`completed | failed | cancelled | interrupted`）且 `superseded_by_job_id == null` 时，该条目就绪并按 `mode`（`all | any`）决定退出唤醒 AGY。

#### `wait-job.mjs` 标准输出 Schema（v1.6 兼容扩展）
```jsonc
{
  "mode": "all",
  "timed_out": false,
  "elapsed_seconds": 42.3,
  "jobs": [
    {
      "requested_job_id": "job_A",     // AGY 最初等待的 job_id
      "job_id": "job_B",               // 最终落脚的尾节点 job_id（无干预时等于 requested_job_id）
      "root_job_id": "job_A",
      "label": "fix-auth",
      "status": "completed",           // 或 "cancelled"
      "phase": "completed",
      "health": "healthy",
      "elapsed": "42s",
      "idle_seconds": 0,
      "exit_code": 0,
      "recovery_attempts": 0,
      "error": null,
      "last_message_preview": "...",

      // --- v1.6 用户干预透传字段 ---
      "user_intervened": true,
      "cancelled_by": null,            // 若纯 Stop 截断，此处为 "user"
      "cancel_reason": null,           // 若纯 Stop 截断，此处为 "user_stop"
      "chain_length": 2,
      "interventions": [
        {
          "job_id": "job_B",
          "kind": "user_steer",        // "user_steer" | "user_queue" | "user_followup" | "user_stop"
          "prompt_preview": "别用 Redis，改用进程内 LRU 缓存",
          "status": "completed"
        }
      ],
      "recommended_action": "read_latest_result" // "read_latest_result" | "user_stopped_do_not_auto_restart" | "done" | "inspect_logs"
    }
  ]
}
```

---

### 契约 5：MCP 工具（`codex_result` / `codex_status` / `codex_resume`）与 AGY 规则契约

抽离纯逻辑模块 `server/thread-chain.mjs` 提供链追踪、干预汇总、防覆盖检查，由 `server/codex-mcp.mjs` 调用：

1. **`codex_result(job_id, ...)`**：
   - 新增可选参数 `follow_chain`（默认 `true`）：当 `job_id` 存在下游 `superseded_by_job_id` 或用户后续 `continued_by_job_ids` 时，默认解析至尾节点 `latest_job_id` 返回最新结果（同时保留 `requested_job_id` 与 `latest_job_id` 字段）；若尾节点仍在运行中，返回 `status: "running"` + 指向尾节点的 `wait_command`！
   - 始终返回精简的 `user_intervened: boolean`、`cancelled_by`、`cancel_reason`、`thread_interventions`（最多保留最近 10 条，单条 `prompt_preview` 上限 200 字符，严防撑爆 AGY 上下文）。
   - 若 `cancelled_by === "user" && cancel_reason === "user_stop"`：`recommended_action = "user_stopped_do_not_auto_restart"`。

2. **`codex_status(job_id?)`**：
   - 单 job 查询增加：`root_job_id`、`actor`、`intervention_kind`、`superseded_by_job_id`、`latest_job_id`、`queued_count`、`user_intervened`、`cancelled_by`、`cancel_reason`。
   - 列表查询每项增加：`root_job_id`、`actor`、`user_intervened`、`superseded_by_job_id`、`queued_count`。

3. **`codex_resume(job_id, prompt, ...)` 防覆盖护栏**：
   - 检查 `job_id` 所在链的尾节点 `latest`：
     - 若 `latest.status === "running"`（例如用户正在 VS Code 里和该子 Worker 对话）：**拒绝执行**并抛出明确提示，附带 `latest.job_id` 与 `wait_command`，要求 AGY 等待用户对话完成再继续。
     - 若 `latest.job_id !== job_id` 且链上存在 `actor === "user"` 的更新轮次，除非显式传入 `acknowledge_user_interventions: true` 或直接传入 `latest.job_id`，否则返回错误并列出未读的 `thread_interventions` 与 `latest_job_id`，防止 AGY 在不知情的情况下覆盖用户的新指示！

4. **`rules/AGENTS.md` & `skills/codex-worker/SKILL.md` 同步更新**：
   - 明确指示 AGY 父智能体：
     - 收到 `user_stopped_do_not_auto_restart` 时，**禁止自动重试或重启**，应直接向用户汇报已按其操作中止并询问下一步。
     - 收到 `user_intervened: true` 时，务必以 `latest_job_id` 为准调用 `codex_result(latest_job_id)`，并将 `thread_interventions` 中用户插话的指令视为高于原 Brief 的权威变更。

---

### 契约 6：VS Code 扩展数据模型与 Webview 消息协议

#### A. `transcriptBuilder.js` 输出：`ChatThreadPayload`
```js
{
  threadKey: string,           // session_id || root_job_id || latestJobId
  rootJobId: string,
  latestJobId: string,
  title: string,               // 线程标题（取 root 或最新有效 label）
  workspaceName: string,
  cwd: string,
  coordinatorId: string | null,
  coordinatorName: string | null,
  active: boolean,             // 尾节点是否 running
  cancelling: boolean,
  displayState: { state, icon, color, label },
  meta: object,                // 尾节点 meta（含 model/sandbox/usage/transport/recovery）
  totalElapsedMs: number,
  totalUsage: { input_tokens, cached_input_tokens, output_tokens },
  queuedItems: [{ id, actor, prompt, created_at }],
  changes: { attribution, hasTaskSnapshots, files: [{ path, action, jobId }] },
  turns: [
    {
      jobId: string,
      actor: "coordinator" | "user" | "auto_recovery",
      interventionKind: string | null,
      status: string,
      cancelledBy: string | null,
      cancelReason: string | null,
      startedAt: string,
      finishedAt: string | null,
      durationMs: number,
      prompt: string,
      workItems: [             // 供折叠工作步骤区渲染（上限 400 条/轮）
        { id, kind: "THINK" | "CMD" | "MCP" | "FILE" | "SEARCH" | "PLAN" | "NET" | "WARN" | "ERROR",
          ts, summary, detail?, exitCode?, durationMs?, filePath?, fileAction?, plan? }
      ],
      workSummary: { commands, files, thoughts, errors, durationMs },
      assistantMessages: [     // 完整未截断 Markdown 消息列表
        { id, ts, raw, html }
      ],
      systemBanner: { kind, text } | null, // 如 user_stop / user_steer / queue_dispatch
      hasStderr: boolean
    }
  ],
  diagnostics: {
    stderrTail: string,        // 尾节点最近 120 行 stderr
    jobs: [{ jobId, status, actor, exitCode, error, warnings, recovery }]
  }
}
```
> **重要实现细节（已确认的 v1.5 痛点修复）**：`transcriptBuilder.js` 解析每轮 `workItems` 与 `assistantMessages` 时，优先流式读取该轮 `events.jsonl`（获取完整未截断的 `agent_message.text`、`reasoning.text`、`command_execution.aggregated_output`），并仅在 `events.jsonl` 缺失或无消息时回退至 `timeline.jsonl` + `last-message.md`；已终态的历史轮次按 `(mtimeMs, size)` 缓存在内存中，保证长多轮对话零卡顿。

#### B. `WorkersSidebarView` 输出：`SidebarStatePayload`
```js
{
  diagnostics: { state, errorMessage, unreadableCount, totalJobsCount },
  counts: { running, completed, failed, attention },
  filters: { statusFilter, onlyCurrentWorkspace, groupBy },
  workspaces: [
    {
      key: string,             // normalizedPath
      name: string,
      cwd: string,
      isCurrent: boolean,
      runningCount: number,
      doneCount: number,
      failedCount: number,
      sessions: [              // groupBy="flat" 时合并为单组
        {
          key: string,
          name: string,
          shortId: string | null,
          threads: [
            {
              threadKey: string,
              rootJobId: string,
              latestJobId: string,
              title: string,
              displayState: { state, icon, color, label },
              active: boolean,
              activityOrPreview: string,
              turnCount: number,
              changesCount: number,
              elapsedMs: number,
              idleSeconds: number,
              userIntervened: boolean,
              queuedCount: number,
              hasResult: boolean
            }
          ]
        }
      ]
    }
  ]
}
```

#### C. Webview ↔ Host 双向消息白名单
- **Sidebar Webview → Host**：`ready` | `openThread({ threadKey, jobId })` | `stopThread({ jobId })` | `openThreadDiff({ jobId })` | `copyText({ text })` | `setStatusFilter({ filter })` | `showAllWorkspaces` | `openSettings` | `openJobsDir` | `refresh`
- **Chat Webview → Host**：`ready` | `stop` | `steer({ prompt })` | `queue({ prompt })` | `removeQueued({ itemId })` | `promoteQueuedToSteer({ itemId })` | `resume({ prompt })` | `retry` | `openDiff({ jobId, path, scope })` | `openFile({ jobId, path })` | `copyText({ text })` | `openLogs({ jobId })` | `openStderr({ jobId })` | `openRawEvents({ jobId })` | `openJobDir({ jobId })` | `openResultFile({ jobId })`

---

## 4. 安全、性能与兼容性护栏

1. **CSP 与 XSS 防护**：Sidebar WebviewView 与 Chat WebviewPanel 均使用每次构建生成的 16-byte 随机 `nonce`；仅 `assistantMessages[].html`（由扩展侧 `markdownSafe.js` 严格转义产出）允许进入 `innerHTML`，其余所有文本一律通过 `textContent` 挂载。
2. **路径与 ID 校验**：沿用并扩展 `validId` 与 `jobPath` 边界检查，防止 Webview 伪造跨目录路径读取或删除文件；`queue.json` / `steer.json` 写入前验证目标目录直接位于 `JOBS_ROOT` 下。
3. **Watcher 与渲染性能**：
   - `jobWatcher.js` 对运行中 job 目录监听 `meta.json`、`timeline.jsonl`、`events.jsonl`、`queue.json`（均做 150ms debounce）；
   - Chat Webview 对流式刷新执行增量滚动保持（仅在用户贴底时自动跟随滚动，向上回看历史时弹出 `↓ New updates` 胶囊不抢滚动条）。
4. **旧数据兼容**：所有旧 v1.4 / v1.5 任务目录（无 `root_job_id`、无 `actor`、无 `queue.json`）在读取时自动推断默认值，无需任何数据迁移。

### 4.1 纳入本期的 v1.5 基线隐患治理（来自底层架构 Review）

经对照源码复核 [codex-worker架构详解](conversation://47b1dca0-02af-4621-bb6f-eb1238966e02) 发现的 8 项隐患，全部确认为真实问题且多数直接影响 v1.6 的 Windows 并发控制平面与 Worktree 续跑稳定性，统一纳入本期修复（不破坏 Wave 1 文件互斥边界）：

| 编号 | 级别 | 隐患摘要 | 纳入决策与理由 | 归属 Mod |
| :--- | :--- | :--- | :--- | :--- |
| **H1** | **P0** | `writeMeta()` 固定 `.tmp` + 无 Windows `EPERM/EBUSY` 重试，异常未捕获会误杀恢复中任务或导致磁盘永久卡死在 `running` | **必改**：v1.6 并发读句柄更高频，且 `wait-job` 强依赖 `superseded_by_job_id` 原子落盘 | **Mod A** |
| **H2** | **P0** | `worktree: true` 自动恢复 `launchAttempt()` 仍用 `meta.cwd`，导致续跑落回主工作区 | **必改**：同样影响 v1.6 的 `Steer` / `Queue` / `Resume`，必须统一用 `meta.effective_cwd \|\| meta.cwd` | **Mod A** |
| **H3** | **P1** | `jobDirOf()` 仅做 `path.basename()`，未拦截 `"."` / `".."` 路径穿越 | **必改**：v1.6 新增多个控制文件读写，统一以 `assertValidJobId()` 封死越权 | **Mod A** |
| **H4** | **P1** | `isPidAlive()` 未把 `EPERM` 视为存活，与 `wait-job.mjs` 不一致 | **必改**：v1.6 `worker-ctl` 孤儿兜底强依赖 supervisor 存活判定，误判会导致双写并发拉起 | **Mod A** |
| **H5** | **P1** | `activeJobs` Map 只增不删，长会话持续累积 `assistantMessages` 等大对象 | **应改**：v1.6 多轮对话会产生更多子 job，`finish()` 兜底落盘 `last-message.md` 后清理 Map | **Mod A** |
| **H6** | **P1** | `stderr` 噪声持续刷新 `last_output_at` 致 Watchdog 漏检活锁，且与 UI `last_meaningful_event_at` 口径不一致 | **应改**：`reconnect_stall` 不被 `stderr` 重置，并增设可配置的 `CODEX_WORKER_MEANINGFUL_STALL_SEC`（默认 900s）二级硬上限 | **Mod A** |
| **H7** | **P2** | `cleanupOnExit()` / `cancel()` 未显式 abort 正在运行的 `captureBaseline` | **顺手改**：v1.6 早期 Stop/Steer 需要秒级响应，挂 `job.activeCaptureController` 成本仅数行 | **Mod A** |
| **H8** | **P2** | `codex_review` / `codex_resume` 的 `inputSchema` 漏声明 `worktree` / `skip_git_repo_check`，且 review 回退 `handleCodexStart` 漏传 `worktree` | **顺手改**：Wave 2 本来就要更新 `TOOLS` Schema，一并对齐 | **Mod F** |

---

## 5. 分模块（Mod A–F）并行协作总览

详细任务书、文件独占锁表与可直接派发给各 Agent 的 Prompt Brief 见配套文档：[desktop-chat-ux-and-steering-tasks.md](./desktop-chat-ux-and-steering-tasks.md)。

```mermaid
flowchart TD
  P0["Phase 0: Frozen Contracts (本 Spec)"]
  P0 --> ModA["Mod A: Backend Control Plane & Supervisor<br/>(control-protocol.mjs, worker-ctl.mjs, codex-mcp supervisor)"]
  P0 --> ModB["Mod B: Coordinator Sync & AGY Contract<br/>(wait-job.mjs, thread-chain.mjs, AGENTS.md, SKILL.md)"]
  P0 --> ModC["Mod C: Extension Store, Transcript & Control Client<br/>(jobStore, jobWatcher, transcriptBuilder, controlClient)"]
  P0 --> ModD["Mod D: Sidebar WebviewView UI<br/>(workersSidebarView.js, media/sidebar/*)"]
  P0 --> ModE["Mod E: Desktop Chat WebviewPanel UI<br/>(workerChatPanel.js, media/chat/*)"]

  ModA --> ModF["Wave 2 — Mod F: Integration, Manifest & E2E<br/>(codex-mcp tool wiring, package.json, extension.js, E2E, docs)"]
  ModB --> ModF
  ModC --> ModF
  ModD --> ModF
  ModE --> ModF
```

- **Wave 1（5 路完全并行）**：`Mod A`、`Mod B`、`Mod C`、`Mod D`、`Mod E` 文件所有权 **100% 互斥**，每个 Mod 均可独立编写并运行自己的 `node --test` 单测，零合并冲突。
- **Wave 2（集成收口）**：`Mod F` 将 5 个模块接入 `codex-mcp.mjs` 工具入口、`extension.js`、`package.json`，补齐跨前后端端到端测试与文档，完成 `v1.6.0` 发布就绪验证。
