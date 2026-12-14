# codex-worker (Antigravity Plugin)

一个面向 Google Antigravity（`agy` / IDE / App）的零依赖插件：把本机 **OpenAI Codex CLI** 封装为异步 MCP Worker，支持自然语言派活、实时进度与可读时间线日志、自动发现最新可用模型、多轮续聊返工、独立 Code Review 以及跨平台进程树清理。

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

## 可选环境变量

默认情况下插件会自动发现本机 `codex` 可执行文件、读取 `~/.codex` 并将任务日志持久化到 `~/.gemini/codex-worker-jobs/`。如有特殊路径，可在 `mcp_config.json` 的 `env` 或系统环境变量中覆盖：

- `CODEX_BIN`：显式指定 `codex` 可执行文件路径
- `CODEX_HOME`：覆盖 Codex 配置/缓存目录（默认 `~/.codex`）
- `CODEX_WORKER_JOBS_DIR`：覆盖任务元数据与日志存储目录（默认 `~/.gemini/codex-worker-jobs`）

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
└── server/
    └── codex-mcp.mjs           # 零依赖 Node.js MCP Server（JSON-RPC 2.0 over stdio）
```
