# Agent Studio

一个跑在自己基础设施上的中央 dsh 控制台：把 4–5 台机器注册进来，选择环境（某台机器，或机器上的沙箱）开会话，在会话里用 dsh 原生 Agent、Claude Code 或 Codex 开发；跨环境的侧栏文件、搜索、Git、终端体验与原生一致。浏览器和手机（DSH Go 类 Android app，经 Tailscale）都能随时查看和干预。

## 当前状态

**v0.5 基线（2026-11-28 用户确认）**。程序里不依赖真机的部分已经写完并在 CI 里验证（2026-11-29，340 项测试）；需要真实主机、真实模型、真实手机的验证还没有做。

| 阶段 | 目标 | 状态 |
|---|---|---|
| V5-S 验证 | 测试与 CI、时延基线、环境路由器原型、远端 CLI 会话、手机接入 | 离线部分完成：CI、时延基线、路由器接入真实 dsh（原生工具、终端、文件树、搜索、项目指令与技能都在主机上运行）；Claude Code 与 Codex 只用记录脚本验证了环境，**没有跑过真实模型**；手机接入未做 |
| M1 单主机可用 | 主机接入、三种会话后端、平滑侧栏与 Git 面板、入口与通知、断线重连 | 部分完成：主机接入与身份核验、管理面板、变更观察（轮询）、常驻搜索已做；社区 Sidebar（dsh-better-sidebar）的文件树、编辑器与 Git（含 push、pull）经桥接在主机工作区上可用（可选依赖，原来管理页里自己写的 Git 与文件面板已删除）；入口与通知、断线续接未做；**真机验收（V-108）未做** |
| M2 沙箱与档案 | Docker 沙箱、环境档案、声明式管理 | 档案部分完成（主机上后端的环境变量与凭据引用，有版本，可声明式应用与导出导入）；Docker 沙箱未开始，设计待写 |
| M3 多主机与自动化 | 4–5 台主机、按标签选机、自动化规则、重启恢复、升级回滚 | 命令行与 MCP 管理工具、按标签选机、状态备份恢复与升级回滚演练已做（回滚演练用的是模拟的上一个版本）；自动化规则未做；重启恢复（`kill -9`）与并发写保护已复核；4 台以上主机未试 |

“已验证”指：CI 里用真实 dsh、真实 OpenSSH 夹具（与中央同一台机器上的两个 sshd）、真实 Chromium 跑过。它不等于真实远端机器与真实网络上的结果；逐项的验证方式、已知限制与剩余风险见[设计评审记录](docs/07-design-review.md)第 6 节。命令行用 `packages/dsh-agent-studio/cli/agent-studio.mjs`（`--help` 列出命令，`mcp` 子命令是给 Agent 用的 MCP 服务器）。

v0.4 的源码（绑定与状态库、本地与远程 provider、helper 通道、原生模型会话、ACP 桥、环境管理、任务恢复）是 v0.5 的起点，按[系统架构](docs/03-system-architecture.md)第 14 节演进。v0.4 的文档、账本、证据与验收脚本已移入[归档](archive/README.md)。

## 核心设计

- **一个中央 dsh 宿主**：管理全局会话与环境配置；主机只运行轻量 helper，不装完整 dsh。
- **可插拔环境 provider**：首期 `host`（主机目录）与 `sandbox-docker`（主机上的容器），后续可加 Coder、Kubernetes、VM 等。
- **一个数据面**：Agent Studio 实现 dsh 官方的 `ctx.fs`／`ctx.subprocess` seam 并按会话路由。原生侧栏、原生工具与 Claude Code／Codex 插件启动的进程自动落在会话绑定的环境里。
- **原生会话体验**：Claude Code、Codex 复用生态插件作为 dsh 会话后端；审批、提问、中断、恢复都在主对话框里完成。
- **环境档案**：集中配置 CLI、兼容模型端点、MCP、skills、插件与凭据引用，版本化并下发。
- **infra 与自动化**：主机清单、标签、沙箱生命周期、空闲回收、批量操作；同一套接口供界面、命令行和 MCP 调用。

## 文档

| 文档 | 内容 |
|---|---|
| [产品需求](docs/01-product-requirements.md) | 目标、范围、功能与非功能需求 |
| [核心功能与关键场景](docs/02-features-and-scenarios.md) | 17 个可验证场景与 Git 能力范围 |
| [系统架构](docs/03-system-architecture.md) | 组件职责、核心对象、路由不变式、provider 契约、会话后端、档案、安全、v0.4 代码去向 |
| [集成方案](docs/04-integration-plan.md) | dsh 官方接口、会话后端插件、模型端点、主机与沙箱、移动端、社区参考 |
| [交付与验收](docs/05-delivery-and-acceptance.md) | 阶段门槛、需求—场景追踪、非功能验证、测试层级 |
| [决策与风险](docs/06-decisions-and-risks.md) | ADR-01 至 ADR-10、风险与待决定事项 |
| [设计评审记录](docs/07-design-review.md) | v0.4 → v0.5 的评审过程、发现与决定 |
| [执行计划](docs/08-execution-plan.md) | V5-S 与 M1–M3 的任务、依赖与验收依据 |
| [工作区数据面设计](docs/09-workspace-data-plane.md) | 侧栏性能根因、按会话路由的数据面、网络优化、时延预算 |
| [沙箱设计](docs/10-sandbox-design.md) | sandbox-docker 的设计与待决定问题（只有设计，没有实现） |
| [真机验收清单](docs/11-real-host-acceptance.md) | 一条命令的真机检查（`scripts/real-host-check.mjs`）与需要真实模型、手机的手工步骤 |
| [升级与回滚](docs/12-upgrade-and-rollback.md) | 状态备份与恢复、升级回滚步骤与演练（CK-03） |
| [前期调研档案](docs/research/README.md) | 平台、插件、IDE 调研与容器实验快照 |

## 开发

需要 Node 24（`node:sqlite`）与 Python 3.12 以上。在项目根目录运行离线检查：

```bash
scripts/ci/run-offline.sh
```

它依次运行文档结构检查、Python 单测和 Node 测试；CI（`.github/workflows/ci.yml`）在每次推送时执行同一脚本。

- 首次运行会从 npm 把 [deps.lock.json](scripts/ci/deps.lock.json) 里固定版本的 dsh SDK 安装到 `.deps/`（已在 `.gitignore` 中）。
- 设置 `AGENT_STUDIO_SDK` 可改用已安装的 SDK。
- 主机后端测试需要本机 SSH 夹具：先运行 `scripts/ci/ssh-host-fixture.sh start 2`（需要 openssh-server 与 ripgrep），它在 127.0.0.1 上起两个 sshd 充当主机；没有夹具时这些用例显式跳过。
- dsh-ssh-remote helper 候选包是 GitHub 发布资产，不在 npm 上。缺少时相关用例显式跳过并说明原因；设置 `AGENT_STUDIO_HELPER_CANDIDATE` 指向解包目录即可启用。
