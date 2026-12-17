# Codex Worker 持久连接双引擎与桌面端实时流式聊天方案（`app-server` 优先 + `exec` 自动降级）

- **目标仓库**：`codex-worker`（本地路径 `~/.gemini/config/plugins/codex-worker`）
- **定位**：在保留现有 **AGY 派活 + VS Code 侧边栏与聊天视图**（不增加手动 `+ New Chat` 入口）的基础上，将底层执行引擎升级为 **持久连接双引擎（`codex app-server` 优先、`codex exec` 自动降级）**，让聊天视图具备与 Codex Desktop / Claude Desktop 一致的**逐字流式输出**与**不断进程实时插话（`turn/steer`）**体验。
- **技术约束**：零外部 npm 依赖（纯 Node.js >= 20 ESM 服务端 + CommonJS VS Code 扩展 + 原生 Webview）。

---

## 1. 为什么升级为双引擎（`app-server` + `exec` 降级）

现有 `codex exec --json` 存在两个结构性体验瓶颈：
1. **非逐字流式**：`codex exec --json` 仅在整条 `item.completed` 后才输出完整消息与命令结果，聊天窗口长时间只能看到静态活动条，最后突然整段弹出。
2. **插话/中断开销高**：运行中点击 `Steer` 需要 `kill` 进程 + 重新启动 `codex exec resume` + 新建子 `job_id`，存在明显停顿感。

实测本机 `codex.exe` 已内置官方桌面端同源的 **`codex app-server`（JSON-RPC 2.0 v2 协议）**，原生提供：
- **长连接线程管理**：`initialize`、`thread/start`、`thread/resume`、`review/start`
- **原地实时控制**：`turn/start`、`turn/steer`（不断进程原地插话）、`turn/interrupt`（毫秒级优雅中断）
- **逐字流式推送**：`item/agentMessage/delta`、`item/reasoning/summaryTextDelta`、`item/reasoning/textDelta`、`item/commandExecution/outputDelta`、`item/fileChange/patchUpdated`、`turn/diff/updated`、`thread/tokenUsage/updated`

同时由于 `codex app-server` 仍标注 `[experimental]`，本方案采用 **双引擎自动降级（`CODEX_WORKER_ENGINE=auto | app-server | exec`，默认 `auto`）**：只要 `app-server` 启动、握手或运行出现不兼容异常，自动无缝回落到已验证稳定的 `codex exec` 引擎，保证零阻断。

---

## 2. 总体架构

```mermaid
flowchart LR
  AGY["Antigravity Coordinator"] -->|MCP stdio| MCP["server/codex-mcp.mjs"]
  AGY -->|bg run_command| Wait["server/wait-job.mjs"]

  subgraph Engines["Dual Execution Engine (auto / app-server / exec)"]
    Client["server/app-server-client.mjs<br/>Persistent stdio JSON-RPC 2.0"]
    AppSrv["codex app-server --listen stdio://<br/>(Long-lived child process)"]
    Exec["Legacy codex exec --json<br/>(Automatic Fallback)"]
  end

  MCP --> Client
  Client <-->|NDJSON pipes| AppSrv
  MCP -.->|fallback| Exec

  MCP -->|writeMeta + events.jsonl<br/>+ stream.jsonl (50ms flush)| Disk["~/.gemini/codex-worker-jobs/<job_id>/"]
  Wait -->|fs.watch meta.json| Disk
  VSC["VS Code Chat Webview"] <-->|jobWatcher + transcriptBuilder| Disk
  VSC -->|steer.json / queue.json / cancel.json| Disk
  MCP -->|turn/steer · turn/interrupt| Client
```

---

## 3. 核心设计细则

### 3.1 持久连接客户端（`server/app-server-client.mjs`）
- **传输层**：使用 `spawn(CODEX_BIN, ["app-server", "--listen", "stdio://"])` 维护**单 MCP 实例共享的 1 个常驻 `app-server` 子进程**（纯匿名管道 NDJSON，零端口占用、零 WebSocket 鉴权配置复杂度、跨 Windows/macOS/Linux 一致）。
- **懒启动与健康探针**：
  - 首次任务启动时拉起 `app-server` 并发送 `initialize`（超时 `3000ms`）；
  - 握手失败、协议报错或非预期退出（连续失败超过阈值）时，将该次及后续任务平滑降级为 `exec` 引擎，并在 `meta.warnings` 记录降级原因。
- **审批策略**：AGY 后台子 Worker 传入 `approvalPolicy: "never"`（沿用 `sandbox: read-only | workspace-write | danger-full-access` 边界）；如收到 `ServerRequest`（如 `item/commandExecution/requestApproval`），按既定沙箱策略自动安全应答或拒绝，防止后台线程挂死。
- **并发与生命周期**：单个 `app-server` 天然支持多路并行 `threadId`（分别对应多个并行 Mod）；`codex-mcp.mjs` 退出（`SIGINT`/`SIGTERM`/stdin 关闭）时先对活跃 turn 发送 `turn/interrupt`，再干净终止 `app-server` 进程树。

### 3.2 不断进程原地 `Steer` 与瞬时 `Stop`
- **`meta.json` 新增字段（增量兼容）**：
  - `engine`: `"app-server" | "exec"`
  - `turn_id`: 当前活跃 `turnId`（`app-server` 模式）
  - `in_place_interventions`: `[{ id, kind: "user_steer", actor: "user", prompt_preview, at }]`（记录在同一 job 内通过 `turn/steer` 原地插入的用户指令）
- **原地 `Steer` 流程（`app-server` 模式）**：
  1. 用户在 VS Code 聊天框点击 `Steer` → `worker-ctl.mjs` 写入 `steer.json`（沿用现有原子控制协议，零 UI 破坏）。
  2. Supervisor 检测到 `steer.json` 后，**不杀进程、不新建 `job_id`**，直接调用：
     ```json
     {
       "method": "turn/steer",
       "params": {
         "threadId": "<session_id>",
         "expectedTurnId": "<turn_id>",
         "input": [{ "type": "text", "text": "<user prompt>" }]
       }
     }
     ```
  3. 同步向 `events.jsonl` / `timeline.jsonl` 写入 `USER_STEER` 事件与用户插话气泡记录，追加 `meta.in_place_interventions`，并立即写出 `steer.ack.json`（返回同一 `job_id` 与 `mode: "in_place_steer"`）。
  4. 若 `turn/steer` 返回错误（如 turn 恰好结束），自动无缝转为同线程 `turn/start` 或 `exec` 降级，绝不丢消息。
- **瞬时 `Stop` 流程（`app-server` 模式）**：
  - 收到 `cancel.json`（`user_stop` 或 `coordinator_cancel`）时，直接发送 `turn/interrupt({ threadId, turnId })`，秒级停止当前 turn（无需 Windows `taskkill`），标记 `cancelled_by` / `cancel_reason` 并唤醒 `wait-job.mjs`。
- **AGY 协调器同步**：
  - `wait-job.mjs` 与 `thread-chain.mjs` 同时汇总 `chain` 中跨 job 的干预和单 job 内的 `meta.in_place_interventions`，保证 AGY 收到 `user_intervened: true` 与完整的用户插话摘要。

### 3.3 实时逐字流式落盘与前端渲染（`stream.jsonl`）
- **服务端节流落盘（避免磁盘写放大）**：
  - `app-server` 收到高频 `item/agentMessage/delta`、`item/reasoning/summaryTextDelta`、`item/commandExecution/outputDelta` 后，在内存中按 `itemId` 合并缓冲，每 **60ms**（或单次缓冲达到 512 字节、或 `item/completed` 到达时）批量写入 `stream.jsonl`（每行一条聚合 delta：`{ ts, kind, item_id, delta }`）。
  - `item/completed` 到达后仍照常写入完整的 `events.jsonl` 与 `timeline.jsonl`；任务结束后可删除或忽略 `stream.jsonl`（终态以 `events.jsonl` / `last-message.md` 为权威）。
- **VS Code 扩展增量流式渲染**：
  - `jobWatcher.js` 增加监听 `stream.jsonl`（缩短运行中流式防抖至 `60ms`）。
  - `transcriptBuilder.js` 对运行中的尾轮次叠加 `stream.jsonl` 未完成 item 的实时文本，构建 `streamingItems`（含实时思考、实时命令输出、实时 Markdown 回复）。
  - `media/chat/index.js` 对正在流式生成的助手回复与命令输出框做**局部 DOM 增量更新**（不重绘整轮节点，保留用户选区与输入框焦点），带柔和流式光标指示，视觉体感与 Codex Desktop / Claude Desktop 对齐。

### 3.4 交互范围边界（严格按确认结论）
- **保留**：侧边栏工作区均分 + `task_name/wave/mod` 层级卡片 + 桌面端聊天视图 + `Steer` / `Queue` / `Stop` + `Changes` / `Diagnostics` 抽屉。
- **不引入**：不在插件中新增手动 `+ New Chat` 入口（仅查看、实时围观和插话/续聊 AGY 派出的子 Worker）；不再引入任何终端 TUI 接管逻辑。

---

## 4. 并行模块拆解（待你确认后再启动）

| Wave | Mod | 独占文件范围 | 核心交付与独立测试 |
| :--- | :--- | :--- | :--- |
| **Wave 1** | **Mod P1**<br/>App-Server 持久连接客户端 | `server/app-server-client.mjs` (NEW)<br/>`tests/app-server-client.test.mjs` (NEW) | stdio JSON-RPC 2.0 客户端、`initialize` 握手、请求/响应路由、流式通知分发、崩溃检测与自动降级判定 |
| **Wave 1** | **Mod P2**<br/>双引擎 Supervisor 与原地 Steer | `server/codex-mcp.mjs`<br/>`server/worker-ctl.mjs`<br/>`server/thread-chain.mjs`<br/>`server/wait-job.mjs`<br/>`tests/app-server-engine.test.mjs` (NEW) | `auto/app-server/exec` 调度、`turn/steer` 原地插话、`turn/interrupt` 瞬时停止、`stream.jsonl` 60ms 节流落盘、`in_place_interventions` 同步给 AGY |
| **Wave 1** | **Mod P3**<br/>前端实时流式渲染与局部更新 | `vscode-extension/src/data/jobWatcher.js`<br/>`vscode-extension/src/data/transcriptBuilder.js`<br/>`vscode-extension/src/views/workerChatPanel.js`<br/>`vscode-extension/media/chat/index.js`<br/>`vscode-extension/media/chat/styles.css`<br/>`tests/chat-streaming.test.mjs` (NEW) | `stream.jsonl` 增量读取与叠加、实时 Markdown / 思考 / 命令输出局部 DOM 更新、原地 `user_steer` 气泡渲染、流式光标与丝滑贴底滚动 |
| **Wave 2** | **Mod P4**<br/>集成 E2E 与发布 | `tests/integration-e2e.test.mjs`、文档与版本更新 | 双引擎切换（`app-server` 正常 + 故障自动降级 `exec`）端到端测试、全量回归与 `agy plugin validate --strict` |
