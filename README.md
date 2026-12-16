# codex-worker (Antigravity Plugin)

一个面向 Google Antigravity（`agy` / IDE / App）的零依赖插件：把本机 **OpenAI Codex CLI** 封装为异步 MCP Worker，支持自然语言派活、实时进度与可读时间线日志、自动发现最新可用模型、多轮续聊返工、独立 Code Review 以及跨平台进程树清理。

## v1.6.0 更新

VS Code 侧栏按工作区展示会话卡片，点击即可在同一面板查看多轮对话、命令和文件变更。运行时可用 **Steer** 立即改向、**Queue** 排队续跑或 **Stop** 停止任务。

`wait-job` 自动跟随改向和排队产生的子任务。`codex_result` 默认读取最新结果，传入 `follow_chain: false` 可查看原任务。收到 `user_stopped_do_not_auto_restart` 时请勿自动重启。续跑前先读 `thread_interventions`，再对 `latest_job_id` 调用 `codex_resume`。审查和续跑均支持 `worktree` 与 `skip_git_repo_check`。

## 功能一览（8 个 MCP 工具）

| 工具 | 作用 |
| :--- | :--- |
| `codex_models` | 实时读取本机 `codex --version`、`~/.codex/config.toml` 默认配置，以及 `~/.codex/models_cache.json` 中的最新可用模型和推理档位 |
| `codex_start` | 异步启动 `codex exec --json` 任务，立即返回 `job_id`（支持 `read-only` / `workspace-write` / `danger-full-access` 及 `--worktree` 隔离） |
| `codex_review` | 异步发起独立代码审查（`uncommitted` / `base` / `commit` / `custom`） |
| `codex_resume` | 基于历史 `job_id` 或 `session_id` 续聊返工（`codex exec resume`） |
| `codex_status` | 查看单个任务实时状态、最近步骤、`git diff --stat`、token 用量，或列出全部历史任务 |
| `codex_logs` | 查看人类可读时间线（`timeline`）、原始 JSONL 事件（`raw`）或 `stderr` |
| `codex_result` | 获取完整最终输出与改动摘要，支持 `wait_seconds`（0–120s）等待短任务完成 |
| `codex_cancel` | 干净终止运行中的任务及其整个子进程树（Windows / macOS / Linux 均适配） |

## 防上下文爆炸护栏

为避免工具返回撑爆主智能体上下文，本插件内置了上下文预算保护：
- **硬截断 + 原始文件落盘**：`codex_result` 的 `final_message`（默认上限 6,000 字符）、`codex_logs`（默认上限 6,000 字符，单行截断防巨型 stdout）以及 `git_summary` 超长时会自动截断，并附带完整本地路径（`final_message_file` / `log_file`）供按需切片读取。
- **状态查询默认瘦身**：`codex_status` 默认 `include_git_diff_stat: false`，所有工具返回使用紧凑 JSON 序列化。
- **省额度协作纪律**：[SKILL.md](./skills/codex-worker/SKILL.md) 明确约束主智能体只派重活、不替 Codex 预读大段源码、禁止高频轮询。

## 环境要求

- **Node.js >= 20**（零外部 npm 依赖，无需 `npm install`）
- 本机已安装并登录 **OpenAI Codex CLI**（`codex --version` 可用）
- **Antigravity**（`agy` / Antigravity IDE / Antigravity App）

## 多设备同步与安装

直接将本仓库克隆到各设备的 Antigravity 全局插件目录即可，跨 Windows / macOS / Linux 通用：

### Windows (PowerShell)
```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.gemini\config\plugins" | Out-Null
git clone https://github.com/Jaxson-Lee/codex-worker.git "$env:USERPROFILE\.gemini\config\plugins\codex-worker"
agy plugin validate "$env:USERPROFILE\.gemini\config\plugins\codex-worker" --strict
```

### macOS / Linux
```bash
mkdir -p ~/.gemini/config/plugins
git clone https://github.com/Jaxson-Lee/codex-worker.git ~/.gemini/config/plugins/codex-worker
agy plugin validate ~/.gemini/config/plugins/codex-worker --strict
```

安装完成后，**新开一个 Antigravity 会话**即可自动加载全部 8 个工具、规则与编排 Skill。

### 后续多设备更新
在任意设备上同步最新改动：
```bash
git -C ~/.gemini/config/plugins/codex-worker pull
```

## 任务监督与本地控制（v1.5.0）

Resilient Job Supervisor 会区分传输重连、HTTPS 回退和任务失败。Stall Watchdog 检测长时间无进展的任务，遇到可恢复故障时在原任务内自动续跑。已有会话时复用会话 ID，恢复记录保留在时间线中。

- 零 Token 等待可运行 `node server/wait-job.mjs <job_id> --timeout 600`。脚本只读本地状态，支持多个 ID 和 `--mode any`。
- 使用 `node server/worker-ctl.mjs resume --job-id <id> --prompt "继续检查"` 续聊，或用 `retry --job-id <id>` 重跑原始提示。两者都会新建关联任务。
- Task Diff Snapshots 将任务前后的文件内容与归属信息记录到任务目录。快照可用时 **Open Diff** 展示任务差异，否则打开当前 Git 差异。**Open Current Git Diff** 始终查看当前工作区，可能包含其他编辑。

## VS Code Worker Workbench（v1.6.0）

点击会话卡片打开聊天面板，可查看计划进度、配对的命令卡片、Markdown 结果和变更，也可直接 Resume 或 Retry。用 **Switch Task** 快速切换任务，按状态筛选，或查看重连、HTTPS 回退、停滞与恢复状态。通知按工作区范围合并，可只接收失败通知。

在仓库根目录运行以下命令之一，将扩展链接到编辑器，然后重新加载窗口。无需 `npm install`，以后执行 `git pull` 并重载窗口即可更新。

- Windows（PowerShell）`powershell -ExecutionPolicy Bypass -File ./vscode-extension/install.ps1 -Target vscode`
- macOS / Linux `sh ./vscode-extension/install.sh --target vscode`

目标可选 `vscode`（默认）、`antigravity`、`cursor` 或 `all`。点击左下角的 Codex 状态栏，在 **Codex Workers** 侧栏查看运行中的任务、耗时、用量和最近步骤，追踪实时日志、打开结果、查看文件差异或取消任务。任务完成或失败时会弹出通知。

侧栏默认按 **工作区 → Antigravity 主会话 → 任务** 分组。主智能体在启动、审查和续聊时传入真实 Conversation ID（`coordinator_id`）和简短标题（`coordinator_name`）。缺少标题时，服务器会尝试异步查询。无会话 ID 的旧任务归入 Earlier Jobs (Unlabeled)。★ 标出当前工作区，活动栏显示运行数量，工具栏可切换平铺视图或仅显示当前工作区。

从旧版升级时，请为已安装的编辑器重新运行一次安装脚本。脚本会清理指向本扩展的旧版本链接，改用固定目录名 `jaxsonlee1212.codex-worker-monitor`。

扩展监听目录变化，监听不可用时默认每 1.5 秒轮询。若 MCP 单独设置了环境变量，请将编辑器的 `codexWorker.jobsDir` 指向同一目录。还可通过 `codexWorker.pollIntervalMs`、`codexWorker.maxJobs` 和 `codexWorker.notifyOnComplete` 调整刷新间隔、显示数量和通知。

### 打包与发布扩展

安装 `@vscode/vsce` 和 `ovsx` 后，从仓库根目录进入扩展子目录打包。配置好对应平台的发布凭据后，按需执行发布命令。

```sh
cd vscode-extension
vsce package
vsce publish  # VS Code Marketplace
ovsx publish  # Open VSX
```

MCP 客户端调用 `codex_result` 时，在 `params.arguments` 中设置正数 `wait_seconds`，并提供 `params._meta.progressToken`。等待期间，当前服务器为该任务的每条新增时间线记录发送 `notifications/progress`，携带原令牌、事件序号和摘要。等待结束后停止发送。

## 可选环境变量

默认情况下插件会自动发现本机 `codex` 可执行文件、读取 `~/.codex` 并将任务日志持久化到 `~/.gemini/codex-worker-jobs/`。如有特殊路径，可在 `mcp_config.json` 的 `env` 或系统环境变量中覆盖：

- `CODEX_BIN`：显式指定 `codex` 可执行文件路径
- `CODEX_HOME`：覆盖 Codex 配置/缓存目录（默认 `~/.codex`）
- `CODEX_WORKER_JOBS_DIR`：覆盖任务元数据与日志存储目录（默认 `~/.gemini/codex-worker-jobs`）

监督器环境变量均以 `CODEX_WORKER_` 开头。默认自动恢复上限为 `MAX_AUTO_RETRIES=2`，退避基准为 `RETRY_BASE_DELAY_MS=5000`。常规与重连停滞阈值分别为 `STALL_TIMEOUT_SEC=480` 和 `RECONNECT_STALL_SEC=90`，检查间隔为 `WATCHDOG_INTERVAL_MS=5000`。

## 目录结构

```text
codex-worker/
├── plugin.json                 # Antigravity 插件清单
├── mcp_config.json             # 基于 ${PLUGIN_ROOT} 的跨平台 MCP 启动配置
├── rules/
│   └── AGENTS.md               # 全局触发规则（自动优先使用 MCP 工具与动态查模型）
├── skills/
│   └── codex-worker/
│       └── SKILL.md            # 主智能体与 Codex 的分工编排手册
├── vscode-extension/           # 零依赖实时监控扩展及链接脚本
└── server/
    ├── wait-job.mjs            # 本地等待
    ├── worker-ctl.mjs          # 续聊与重试
    └── codex-mcp.mjs           # 零依赖 Node.js MCP Server（JSON-RPC 2.0 over stdio）
```
