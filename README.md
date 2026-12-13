# Agent Studio

一个跑在自己基础设施上的中央 `dsh` 控制台与全局调度平面：统一纳管多台 Linux 执行主机（`linux/amd64` + `linux/arm64`）及 Docker `--network none` 强隔离沙箱，在同一个 `dsh` 控制台中无缝直驱 5 类 Code Agent（`dsh`、`claude-code`、`codex`、`agy`、`opencode` 2.0），或由中央总控 Agent（`studio_*` 工具集）全局并发调度多沙箱任务与下发配置。

> **架构唯一真相源**：[kernel.yaml](kernel.yaml)（`status: confirmed`）与自动渲染视图 [KERNEL.md](KERNEL.md)。

## 当前状态（v0.5+ 内核收敛完成）

| 模块 / 阶段 | 内容 | 状态 |
| --- | --- | --- |
| **内核收敛与存储 v14** | 退役旧 v0.4 `preview`（33 源码 + 10 测试）；净化 [store.mjs](packages/dsh-agent-studio/store.mjs) 到 Schema v14；单版本 8 段 `Profile`（`egress_rules` / `model_config` / `skills` / `mcp_servers` / 支持 GitHub & 自建 GitLab 的 `plugins` / `git` / `sandbox_spec` / `secrets` 引用）；跨重启持久化删除墓碑与 `failed` 清理 | **已完成并验证** |
| **静态 Go `Host Daemon` & 容器外 `Egress Gateway`** | 零第三方依赖 Go 模块 [daemon/](daemon/)：`CGO_ENABLED=0` 双架构静态构建（`linux/amd64` + `linux/arm64`）、容器外 UDS `Egress Gateway`（默认拒绝 + 目标分流 + 外置 LLM/Git/MCP/Proxy 密文注入，密钥永不进容器）、Docker `--network none` 沙箱管理、主机隔离目录同步、进程保活 + 单调 `seq` 环形缓冲续播 + 幂等审批 | **已完成并验证**（Go `-race` + 双架构静态 ELF + Node↔Go 端到端） |
| **控制面双层调度与零 fork `dsh` 插件** | 0 行修改 `dsh` 核心源码（`N4`）；统一 `ctx.llm.registerAdapter` 接入 5 后端 + T3 Code 风格同后端实时切模型（`switchSessionModel`）；层 2 总控 15 个 `studio_*` 工具（与 `ds-harness-remote` 的 `remote_*` 及 `dsh-better-sidebar` 零冲突共存）；无构建模块化 Web 面板 | **已完成并验证** |
| **多架构沙箱镜像与真机验收** | [Dockerfile](daemon/sandbox/Dockerfile) 与 [build-multiarch.sh](daemon/sandbox/build-multiarch.sh) 支持 `linux/amd64` + `linux/arm64`。已在 Linux arm64 跑通[双容器编程回归](daemon/sandbox/verify-coding-session.mjs)：真实工具、确定性模型。 | **仍需跨主机、真实模型及其余后端验收** |

## 核心设计

- **一个中央 `dsh` 宿主（零 Core Fork）**：主对话历史、搜索、凭据库与双层控制面统一在中央 `dsh`；执行主机仅运行单文件静态 Go `Host Daemon`，不部署完整 `dsh`。
- **零手动主机接入（`dsh` 插件内双模式，首选零 SSH、零 Node）**：
  - **一键 Bash 命令接入（推荐）**：在「主机 → 注册主机 → 一键 Bash 命令接入」（或 CLI `agent-studio host bootstrap --name <name>` / 总控工具 `studio_host_bootstrap`）签发 10 分钟一次性令牌，生成 `curl -fsSL "http://<dsh-origin>/agent-studio/bootstrap.sh?token=..." | bash`，粘贴到目标机执行：自动下载并校验静态 Go `Host Daemon`、领取持久主机令牌，守护进程**主动反向 WebSocket 外连**中央 `/agent-studio/daemon-ws`（穿透 NAT/防火墙，无需入站 SSH、无需主机 Node.js）。文件读写/编辑/搜索、分片上传、Git、终端与命令、`host.browse`、`host.select`、Profile 与 Egress 同步、AgentRun 全部走这一条链路，断线后主机重连并自动恢复工作区（失效期间 fail-closed）；
  - **SSH 自动部署（可选回退）**：在「主机 → 注册主机」填写名称与 SSH 别名，按架构上传并校验 SHA-256 静态 Go `Host Daemon`、拉起守护进程并下发 Profile。
  - 端到端验收：`node daemon/sandbox/verify-zero-ssh.mjs`（真实 `dsh` + 真实静态守护进程，PATH 中无 `ssh`、无 `node`）。
- **容器外 `Egress Gateway` 防绕过与零明文密钥入容器**：Docker 沙箱强制 `--network none` 并仅挂载宿主机 UDS；分流规则、上游代理账密、LLM/Git/远程 MCP 凭据仅在宿主机内存外置注入，容器内绝不落真实密钥。
- **进程保活与 `last_seq` 无缝续播**：中央断线或重启不终止正在运行的沙箱 Code Agent，重连按 `last_seq` 补齐全部输出与待审批卡片且不重放已提交副作用。
- **双层控制面**：
  - **层 1（单会话直驱）**：在单个工作区/沙箱会话中直接切换 5 类后端，同后端内无缝切模型与推理档位；
  - **层 2（总控全局调度）**：中央总控 Agent 通过 `studio_*` 工具统一完成选机、档案/插件/分流规则下发、沙箱启停与多沙箱 Agent 派发控制。
- **单版本 `Profile` 统一配置下发**：统一声明网络分流、多协议模型目录、全局 `skills` / `mcp_servers` / 执行端 `plugins`（支持 GitHub & GitLab 含自建 GitLab）与 `AGENT_STUDIO_*` 凭据引用，变更立即同步并热重载网关。

## 文档

| 文档 | 内容 |
| --- | --- |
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
| [前期调研档案](docs/research/README.md) | 平台、插件、IDE 调研与容器实验快照 |

## 开发与验证

需要 Node 24+（`node:sqlite`）、Python 3.12+；如需本地编译与测试 Go `Host Daemon`，需 Go 1.24+。

```bash
# 宿主机一键安装、构建并执行真机 / Docker --network none 沙箱完整验收（如在 10.147.18.30 本机执行）
bash scripts/deploy/install-and-test.sh --local --install-dsh-profile

# 或从本机通过 SSH 一键推送代码并在远端宿主机部署验收
bash scripts/deploy/install-and-test.sh --remote ubuntu@10.147.18.30 --install-dsh-profile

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
- 两种模式都不调用商业模型或启动浏览器，不替代端到端人工验收。需要 [#92](https://github.com/huaer-ai/agent-studio/pull/92) 的容器内工具解析及 [#98](https://github.com/huaer-ai/agent-studio/pull/98) 的 dsh 0.3 文件作用域适配。
