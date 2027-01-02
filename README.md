# Agent Studio

一个跑在自己基础设施上的中央 `dsh` 控制台与全局调度平面：统一纳管多台 Linux 执行主机（`linux/amd64` + `linux/arm64`）及 Docker `--network none` 强隔离沙箱，在同一个 `dsh` 控制台中无缝直驱 5 类 Code Agent（`dsh`、`claude-code`、`codex`、`agy`、`opencode`），或由中央总控 Agent（`studio_*` 工具集）全局并发调度多沙箱任务与下发配置。

## 快速开始

只在**中央机**装一次。准备 Linux、Bash、Git、Node.js `^24.22.3 || >=26.13.1`（含 npm）、Go 1.24+、Make、`sha256sum` 和 npm 网络访问。用普通用户在独立的源码目录**一行命令完成安装并启动**：

```bash
git clone https://github.com/huaer-ai/agent-studio.git
cd agent-studio
bash scripts/quickstart.sh
```

只需安装但不启动服务时，可传 `--install-only`（等价于 `bash scripts/deploy/install-and-test.sh --install-only`）。本版本[锁定](scripts/ci/deps.lock.json) **DSH `0.4.0-rc.1`**，不跟随 npm 标签。旧环境请先读[升级与回滚](docs/12-upgrade-and-rollback.md)，不要在运行中覆盖 Profile。**启动成功后**不要换成全局 `dsh`；后续重启可随时运行 `bash scripts/quickstart.sh --skip-install` 或直接执行：

```bash
DSH_HOME="$HOME/.dsh" node "$PWD/.deps/lib/node_modules/@deepseek-ai/dsh/lib/bin.js" --profile agent-studio --host 127.0.0.1 --port 3081 --no-open
```

1. 保持进程运行，用浏览器打开 `~/.agent-studio/state/login.url` 中的**完整登录链接**（严格保密）。进入侧栏 **Agent Studio** 控制台。
2. 选 **基础设施 / 主机 → 注册主机 → 一键 Bash 命令接入**，填写名称和**执行主机可访问的中央地址**。同机试用可用 `http://127.0.0.1:3081`；跨机请先配置 [HTTPS 反代和 WebSocket](docs/13-getting-started.md)，不能直接用回环地址。把生成的命令仅粘贴到目标 Linux 主机运行。
3. 等主机就绪并在线，在 **工作区 → 打开目录** 选择该主机上的项目绝对路径（或拉起 Docker `--network none` 强隔离沙箱），打开后即可开启会话、多模型并行竞速 + `:ro` 只读校验或用原生 Android 瘦客户端扫码配对。

另开中央机终端，按安装输出设置 CLI（以下为默认路径）：

```bash
export PATH="$HOME/.dsh/profiles/agent-studio/bin:$PATH"
export AGENT_STUDIO_ROOT="$HOME/.agent-studio/state"
agent-studio status
```

详见 [首次使用指南](docs/13-getting-started.md)：远程浏览器登录、可信私网的风险、接入检查、档案、原生 Android 客户端、CLI、重启与排错。请保留安装目录。

> **架构唯一真相源**：根系统地图 [kernel.yaml](kernel.yaml) / [KERNEL.md](KERNEL.md)（5 子系统无截断拆分：[daemon/KERNEL.md](daemon/KERNEL.md) · [packages/dsh-agent-studio/KERNEL.md](packages/dsh-agent-studio/KERNEL.md) · [packages/agent-studio-extensions/KERNEL.md](packages/agent-studio-extensions/KERNEL.md) · [packages/agent-studio-assistant/KERNEL.md](packages/agent-studio-assistant/KERNEL.md) · [apps/android/KERNEL.md](apps/android/KERNEL.md)）。

## 当前状态（v1.1 · 三层业务架构 Q13–Q22 + M1–M8 + 原生 Android 瘦客户端）

| 模块 / 阶段 | 内容 | 状态 |
| --- | --- | --- |
| **五子系统内核与存储 v22** | 顶层系统地图 + `daemon` / `control_plane` / `extensions` / `assistant` / `android` 五子系统无环拆分（清零 `C18`/`C29` 告警，运行态维持单 SQLite / 单插件 / 单面板）；单 SQLite 原子事务演进至 Schema v22（支持嵌套 `SAVEPOINT` 事务与 10 条热点复合二级索引，覆盖 `run_history` / `run_events` 与 10 张 L1–L3 业务表含 `studio_assistant_tasks`、`hosts.transport IN ('ssh','daemon')`）；单版本 `Profile`（含 `harnesses`）、跨重启删除墓碑与 `K11` 自动留存裁剪 | **已完成并验证** |
| **静态 Go `Host Daemon` & 容器外 `Egress Gateway`** | 零第三方依赖 Go 模块 [daemon/](daemon/)：`CGO_ENABLED=0` 双架构静态构建（`linux/amd64` + `linux/arm64`）、容器外 UDS `Egress Gateway`（默认拒绝 + 目标分流 + 外置 LLM/Git/MCP/Proxy/Forge 密文注入，密钥永不进容器）、Docker `--network none` 沙箱与机械 `:ro` Verifier 挂载、反向 `preview.sock` 隧道、5 后端 + **M8 声明式 ACP/NDJSON/Text CLI Harness** 进程保活、O(1) 环形缓冲续播与异步 RPC panic 隔离 | **已完成并验证**（Go `-race` + 双架构静态 ELF + Node↔Go 端到端） |
| **Phase A（M1–M3 + D6-B + 工程工作台）** | M1 实时 SSE 事件流与多标签页 Web Locks 收件箱；M2 安全 `git worktree` / 沙箱克隆及批量安全清理；M3 电平触发 `agent.wait`、**D6-B 持久化 Run 日志与跨重启父子 Run 树/事件回放/工作区变更审阅卡**；**多主机 4 列任务看板、渐进展开全量 Diff、并行竞速 → `:ro` 校验 → 晨间决策卡闭环、全局 `Cmd+K` 命令面板与单次/舰队 Token·费用汇总**；0 行修改 `dsh` 核心源码（`N4`） | **已完成并验证**（含 Chromium 真浏览器 E2E） |
| **Phase B（M4–M6）自动化与交付闭环** | M4 GitHub + 自建 GitLab PR/CI 自动反应（防注入、受保护路径守卫、跨 `head_sha` 累计预算、禁自动合并）与可选只读语义 PR 导览；M5 零打洞端口预览（Mode 5A 独立域 / Mode 5B 强 CSP、硬禁 `18080`、挂起瞬时 `410`）；M6 Cron/验签 Webhook Autopilot 与 Linux VFS `:ro` 物理只读 Verifier 编排 | **已完成并验证**（Node↔Go 集成 + 桌面 Tab + CLI/MCP） |
| **Phase C（M7 + M7.2 + Q22 原生 Android 瘦客户端）** | 纯原生 Kotlin + Jetpack Compose Android 瘦客户端 [apps/android/](apps/android/)（离线扫码配对、Keystore 加密仓、常驻前台 SSE 通知栏幂等审批 + 生物识别门禁、多通道切换、全双工 WebSocket PTY 终端、Diff Hunk、PR/CI、竞速与 `:ro` 校验、受控自托管 APK 签名校验更新，零本地引擎、零上游密文落盘）；同时保留纯 Node 零依赖 RFC 8291/8292 WebPush PWA 与飞书 / Slack / Telegram / 钉钉交互审批卡片及双向轻指令 | **已完成并验证**（Android CI 单测 + APK 构建 + Chromium 移动视口 E2E） |
| **M8 声明式 ACP/CLI Harness & 三层业务架构（L1 助手 / L2 编排壳 / L3 执行底座）** | 内置 `grok-build` / `muse-code` / `cursor-cli` / `kimi-cli` / `pi-cli` 预设与 Profile 自定义 `harnesses`（零改代码复用 Go 原生 ACP/NDJSON 引擎与 `--network none` + 外置 `EgressGateway` 边界，并支持单会话 `studio:harness` 直驱）；**Layer 1 常驻个人助手**（`dsh-schedule` 管定时巡检、无工具 `dsh-auxiliary-model` 管外部事件只读分诊、长期记忆、注意力压缩与 Project 级 `BudgetLedger` + `llm/stream` 同步硬熔断）；**Layer 2 分离异步通用编排壳**（确定性 `op_id` 重启续跑、纯声明式零 `eval` 外部 Playbook 配置包与零活进程过夜检查点 `sleeping_awaiting_human`）；**DSH Super Agent** 接入带外 `studio-sandbox` 子代理与声明式 `studio_sandbox_batch`，严格机械无 shell / 无 workflow-vm / 无 web_fetch（`I3`）及 `#162` 禁自批/禁治理篡改门禁 | **已完成并验证**（Go `-race` + 真 `dsh 0.4.0-rc.1` 全链路实测 + 全面安全与并发审查修复） |
| **多架构沙箱镜像与真机验收** | [Dockerfile](daemon/sandbox/Dockerfile) 与 [build-multiarch.sh](daemon/sandbox/build-multiarch.sh) 支持 `linux/amd64` + `linux/arm64`。已在 Linux arm64 跑通[双容器编程回归](daemon/sandbox/verify-coding-session.mjs)与[零 SSH 反向 WS 验收](daemon/sandbox/verify-zero-ssh.mjs) | **待跨主机、真实模型与外部 IM/Forge 真机实战** |

## 核心设计

- **一个中央 `dsh` 宿主（零 Core Fork）**：主对话历史、搜索、凭据库与单面板控制面统一在中央 `dsh`；执行主机仅运行单文件静态 Go `Host Daemon`，不部署完整 `dsh`。
- **零手动主机接入（`dsh` 插件内双模式，首选零 SSH、零 Node）**：
  - **一键 Bash 命令接入（推荐）**：在「主机 → 注册主机 → 一键 Bash 命令接入」（或所有者 CLI `agent-studio host bootstrap --name lab --origin https://studio.example.com`；严格仅限人类所有者触发）签发 10 分钟一次性令牌，生成接入命令，粘贴到目标机执行：自动下载并校验静态 Go `Host Daemon`、领取持久主机令牌，守护进程**主动反向 WebSocket 外连**中央 `/agent-studio/daemon-ws`（穿透 NAT/防火墙，无需入站 SSH、无需主机 Node.js）。文件读写/编辑/搜索、分片上传、Git、终端与命令、`host.browse`、`host.select`、Profile 与 Egress 同步、AgentRun 全部走这一条链路，断线后主机重连并自动恢复工作区（失效期间 fail-closed）；
  - **SSH 自动部署（可选回退）**：在「主机 → 注册主机」填写名称与 SSH 别名，按架构上传并校验 SHA-256 静态 Go `Host Daemon`、拉起守护进程并下发 Profile。
  - 端到端验收：`node daemon/sandbox/verify-zero-ssh.mjs`（真实 `dsh` + 真实静态守护进程，PATH 中无 `ssh`、无 `node`）。
- **容器外 `Egress Gateway` 防绕过与零明文密钥入容器**：Docker 沙箱强制 `--network none` 并仅挂载宿主机 UDS；分流规则、上游代理账密、LLM/Git/远程 MCP 凭据仅在宿主机内存外置注入，容器内绝不落真实密钥。
- **进程保活与 `last_seq` 无缝续播**：中央断线或重启不终止正在运行的沙箱 Code Agent，重连按 `last_seq` 补齐全部输出与待审批卡片且不重放已提交副作用。
- **三层业务架构（`Q13`–`Q17`，维持单库单插件单面板）**：
  - **Layer 1（常驻个人助手）**：复用 `dsh-schedule` 管定时巡检、无工具 `dsh-auxiliary-model` 管外部高频事件只读分诊、受控跨会话推进，Studio 补齐长期记忆、注意力压缩与安全隔离；
  - **Layer 2（分离异步通用编排壳）**：确定性 `op_id` 重启续跑、纯声明式零 `eval` 权限只减不增的外部 Playbook 配置包与零活进程过夜检查点（`sleeping_awaiting_human`）；
  - **Layer 3（跨订阅安全执行底座）**：在单个工作区/沙箱会话中直驱 5 类后端 + M8 Harness，同后端内无缝切模型与推理档位，由全栈 `BudgetLedger` 与 `llm/stream` 同步硬熔断统一兜底成本边界。
- **单版本 `Profile` 统一配置下发**：统一声明网络分流、多协议模型目录、全局 `skills` / `mcp_servers` / 执行端 `plugins`（支持 GitHub & GitLab 含自建 GitLab）与 `AGENT_STUDIO_*` 凭据引用，变更立即同步并热重载网关。

## 文档

| 文档 | 内容 |
| --- | --- |
| [首次使用指南](docs/13-getting-started.md) | 安装与启动、打开面板、接入主机、首个会话、模型配置和 CLI |
| [系统内核视图](KERNEL.md) | 由 [kernel.yaml](kernel.yaml) 生成的系统元模型、对象、不变量、状态机与契约总览 |
| [产品需求](docs/01-product-requirements.md) | 目标、范围、功能与非功能需求 |
| [核心功能与关键场景](docs/02-features-and-scenarios.md) | 17 个可验证场景与 Git 能力范围 |
| [系统架构](docs/03-system-architecture.md) | 组件职责、核心对象、路由不变式、provider 契约、会话后端、档案、安全 |
| [集成方案](docs/04-integration-plan.md) | dsh 官方接口、会话后端插件、模型端点、主机与沙箱、社区参考 |
| [交付与验收](docs/05-delivery-and-acceptance.md) | 阶段门槛、需求—场景追踪、非功能验证、测试层级 |
| [决策与风险](docs/06-decisions-and-risks.md) | ADR-01 至 ADR-10、风险与待决定事项 |
| [设计评审记录](docs/07-design-review.md) | v0.4 → v0.5 的评审过程、发现与决定 |
| [执行计划](docs/08-execution-plan.md) | V5-S 与 M1–M3 的任务、依赖与验收依据 |
| [工作区数据面设计](docs/09-workspace-data-plane.md) | 侧栏性能根因、按会话路由的数据面、网络优化、时延预算 |
| [沙箱与 Go Daemon 执行架构](docs/10-sandbox-design.md) | 静态 Go `Host Daemon`、容器外 `Egress Gateway`、`--network none` 沙箱与双层控制面 |
| [真机验收清单](docs/11-real-host-acceptance.md) | 一条命令的真机检查（`scripts/real-host-check.mjs`）与手工验收步骤 |
| [升级与回滚](docs/12-upgrade-and-rollback.md) | 状态备份与恢复、Schema 迁移与升级回滚步骤（CK-03） |
| [管理体验演进方案（v0.6 提案）](docs/14-management-ux-roadmap.md) | Phase A 管理体验演进设计（SSE 收件箱、安全 Worktree、电平触发等待）与 Phase B/C 方向性规划（Phase A 已落地） |
| [Phase B · M4 设计提案（PR/CI 自动反应）](docs/15-m4-pr-reactions-proposal.md) | PR / CI / Review Comment 自动反应循环设计（执行机 EgressGateway 代理、防注入隔离、累计预算、GitHub + 自建 GitLab 双平台；已落地） |
| [Phase B · M5 设计提案（零打洞沙箱端口预览）](docs/16-m5-sandbox-preview-proposal.md) | 零打洞沙箱端口预览隧道设计（每环境 UDS 反向多路复用、独立预览 WS 防队头阻塞、Mode 5A/5B Origin 隔离；已落地） |
| [Phase B · M6 设计提案（Autopilot 与只读 Verifier）](docs/17-m6-autopilot-verifier-proposal.md) | Cron 定时与验签 Webhook 无人值守触发、审批超时 Fail-Closed 拒止、Linux VFS `:ro` 物理只读 Verifier 沙箱与 Coder→Verifier 编排（已落地） |
| [Phase C · M7 设计提案（移动端随身审批）](docs/18-m7-mobile-approval-proposal.md) | 纯 Node 零依赖 WebPush PWA 移动端审批与可选 IM 交互卡片（飞书 / Telegram / Slack / 钉钉、零密文推送、一次性 Nonce 防重放；已落地） |
| [前期调研档案](docs/research/README.md) | 平台、插件、IDE 调研与容器实验快照 |

## 开发与验证

以下是开发者验收命令，**不是首次安装步骤**。需要与安装相同的 Node.js 版本范围（`node:sqlite`）、Python 3.12+；如需本地编译与测试 Go `Host Daemon`，需 Go 1.24+。

```bash
# 离线验证安装入口（隔离的模拟依赖、临时 HOME，不启动服务）
node --test scripts/deploy/install-and-test.test.mjs

# 专用测试机：安装、构建并执行真机 / Docker --network none 沙箱完整验收
bash scripts/deploy/install-and-test.sh --local --install-dsh-profile

# 或从本机通过 SSH 推送代码到远端测试机部署验收（替换示例账号和主机）
bash scripts/deploy/install-and-test.sh --remote user@host.example.com --install-dsh-profile

# 运行完整离线检查（文档、Python、Go -race + 双架构静态构建、内核对齐、Node 单测）
scripts/ci/run-offline.sh

# 启动本机 2 节点 OpenSSH 夹具以运行真实 dsh + SSH 集成测试
scripts/ci/ssh-host-fixture.sh start 2
```

### 两个真实沙箱中的编程与断线回归（按需运行）

在能访问本地 Docker 的 Linux 开发机上运行，需 `git`、`rg`、`curl`。首次安装依赖或构建镜像需要联网。已有可信的本地 Studio 镜像时可省略 `docker build`，改用它的完整名称。脚本不使用当前用户的 dsh 会话、模型密钥或现有项目；会创建两个独立 Git 仓库、两个 `--network none` 容器和仅监听回环的临时服务，退出时核对目标后清理。

```bash
scripts/ci/setup-deps.sh
make -C daemon build-all
docker build -t agent-studio-sandbox:local -f daemon/sandbox/Dockerfile daemon
SANDBOX_IMAGE=agent-studio-sandbox:local node daemon/sandbox/verify-coding-session.mjs
```

- **S3 / E19**：[测试模型](daemon/sandbox/coding-model.mjs)只决定下一个工具并校验上次工具结果，不代写文件、不提供测试输出。真实 dsh AgentLoop 先复现两项失败，再检索、读取、跨文件修复、补测、构建、处理中文文件名并选择性提交。分别核对 Git 暂存区、工作目录和第二份项目。
- **S5 / E7、E8、E18**：给已构建的 CLI 派发一个明确命令；运行中拒绝移除。只切断测试反向连接，离线时拒绝新访问，原进程继续处理订单。重连后校验事件序号和重复派发的收据，账本只能有一条记录。移除后旧会话不能再读或执行，第二个项目仍可用。
- **可选：让真实 OpenCode 在断线期间编程（S3 / S5、I10 / I11）**。将 `SANDBOX_IMAGE` 指向预装了可信 OpenCode CLI 的本地镜像（基础镜像不含它；已实测 1.2.20），在上述命令末尾加 `--opencode`。脚本在第二个沙箱里从原生 dsh 会话发送任务，不覆盖后端命令。[回环模型](daemon/sandbox/opencode-replay.mjs)通过 Egress Gateway 提供工具选择，在 OpenCode 复现失败并读完两个源文件后暂缓响应。确认主机失联、新读取被拒后，才允许 OpenCode 编辑两处、跑测试、构建、记账。先确认 dsh 自动收到一份完整答复，再查询事件序号，防止人为补播掩盖重连问题。检查用户暂存和未暂存的内容未被覆盖、没有额外提交、只有一条账目。
- 两种模式都使用本仓库锁定的 dsh，无需切换到升级分支。它们不调用商业模型，也不启动浏览器，不能替代跨主机或浏览器端到端验收。
