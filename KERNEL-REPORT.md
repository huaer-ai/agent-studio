# 内核对齐与重构验收报告：agent-studio

> 2026-12-04 · 依据：已锁定内核 [kernel.yaml](kernel.yaml)（`status: confirmed`，118 元素，Q1–Q12）、自动渲染视图 [KERNEL.md](KERNEL.md)、Go `-race` + 双架构静态 ELF 验证、真实 `dsh-llm`/`dsh-tools` 协议联调、全量离线测试与 `.kernel-map/bin/check_alignment.py` 对齐检查结果。

## 0. 一页结论

- **内核合法性**：`kernel_model.py validate` 为 **合法（0 错误 · 0 模型缺口 · 0 待决）**；存在 2 条只读结构提示（`C29` `KERNEL.md` 体积、 `C18` 118 元素 > 80），待人通过 `kernel_studio.py` 决定是否裁剪。
- **肉体代码对齐度**：`.kernel-map/bin/check_alignment.py --base origin/main` 为 **对齐（0 违规 · 0 超长文件 · 0 裸状态字面量）**；变更全程遵守 `kernel-guard`，未改动任何受内核锁保护路径（`kernel.yaml`、`KERNEL.md`、`store.mjs`、`router/`、`scripts/dev/`）。
- **本轮内核审查与肉体补齐成果**：
  1. **真实 `dsh` SDK 零 fork 兼容性（N4 / S3 / S4）**：
     - 新增符合真实 `@deepseek-ai/dsh-llm` `LlmRuntime` 与 `BlockAssembler` 契约的 [dsh-llm-bridge.mjs](packages/dsh-agent-studio/cli/dsh-llm-bridge.mjs) 并挂载至 [plugin.mjs](packages/dsh-agent-studio/plugin.mjs)（补齐 `providerRetryPolicy`/`imageRequestPricing`/`imageRequestTarget`、带索引的 `block-start`/`text-delta`/`tool-call-delta`/`block-end`/`finish` 分块、`attach`+`subscribe` 按 `seq` 去重、`approval_request`/`stderr`/`error` 回显、跨轮 `native_session_id` 持久化与 `session.switch_model` 轮间默认值生效）。
     - 修复 [orchestrator-tools.mjs](packages/dsh-agent-studio/cli/orchestrator-tools.mjs) 中 `studio_host_assign_profile` 的 JSON Schema（`oneOf` 替代数组 `type`），并补齐 `studio_workspace_create`/`remove`/`reconcile`、`studio_egress_status`，全部 20 个 `studio_*` 工具通过真实 `@deepseek-ai/dsh-tools` `assertSupportedJsonSchema` 校验。
     - `plugin.mjs` 启动不再强制要求 `AGENT_STUDIO_SSH_MODULES`（仅在调用 SSH 回退时懒校验），实现真正零 SSH/零 Node 主路径（Q12）。
  2. **I10 零密钥入容器、SSRF 防护与 F10 缺失凭据快速失败**：
     - [git-parse.mjs](packages/dsh-agent-studio/git/git-parse.mjs)、[git-service.mjs](packages/dsh-agent-studio/git/git-service.mjs)、[host-git.mjs](packages/dsh-agent-studio/git/host-git.mjs) 与 [plugin.mjs](packages/dsh-agent-studio/plugin.mjs)：Docker 沙箱内 `git push/pull` 强制走容器外 Egress Gateway `/_git/<host>/` `insteadOf` 路由，绝不通过环境变量把明文 Git Token 注入容器；裸机环境保留原有凭据 helper。
     - [ssrf.go](daemon/internal/egress/ssrf.go)、[rules.go](daemon/internal/egress/rules.go)、[gateway.go](daemon/internal/egress/gateway.go)：实现 DNS 预解析 + 私网/回环/云元数据（`169.254.169.254`）/RFC1918/ULA/CGNAT IP 阻断与直连已校验 IP（防 DNS 重绑定，仅显式 CIDR/IP 规则放行）；阻断 `llm_gateway` 规则的直接 CONNECT/HTTP 绕过；反代 `/_llm/`、`_mcp/`、`_git/` 支持按 `egress_rules` 走 `upstream_proxy`；`google-generative-ai` 注入 `x-goog-api-key`；缺失已声明凭据时严格返回 `503 credential-missing`（F10）。
     - [daemon-environment.mjs](packages/dsh-agent-studio/hosts/daemon-environment.mjs) 沙箱模式对 `DaemonFileSystem.resolve/lstat/stat` 强制 `/workspace` 映射与根目录隔离（越界抛 `FS_PERMISSION_DENIED`）；[daemon-deployer.mjs](packages/dsh-agent-studio/hosts/daemon-deployer.mjs) 补齐 SSH `StrictHostKeyChecking=yes` 与 `ForwardAgent=no`。
  3. **执行端 Syncer / Runner / Sandbox 与多机编排完善**：
     - [syncer](daemon/internal/syncer/) 新增 5 后端非密文原生配置投影（`backends/{claude-code,codex,opencode,agy,dsh}/`）、`gitconfig` 网关重写，以及基于宿主内存瞬态认证的 GitHub/GitLab（含自建 GitLab）插件预同步（零密文落盘）。
     - [runner](daemon/internal/runner/) 补齐 `parse.go`（解析真实 Claude Code `stream-json`、Codex `--json`、OpenCode `--format json`、Agy `stream-json` 与 `native_session` 事件发射）、按后端协议格式化审批与切模型控制帧、一次性 Prompt 自动关闭 stdin，以及容器内托管环境变量注入。
     - [sandbox/docker.go](daemon/internal/sandbox/docker.go) 与 [workspace-provider.mjs](packages/dsh-agent-studio/providers/workspace-provider.mjs)：补齐 `agent-studio.owner` / `agent-studio.generation` 容器标签、`workspace_volume` 卷挂载、宿主侧瞬态 `docker login --password-stdin` 私有镜像拉取、禁止无守护进程静默创建无容器沙箱、销毁途中守护进程断连落盘 `unknown`（F4）、`reconcile` 按 `host_id` 过滤与卡死裸机 `creating` 收敛，以及 SSH 主机上沙箱经 `openDaemonEnvironment` 真实入容器执行。
  4. **CLI、MCP、灾备与 Web 面板完备性**：
     - [mcp-server.mjs](packages/dsh-agent-studio/cli/mcp-server.mjs) 与 [agent-studio.mjs](packages/dsh-agent-studio/cli/agent-studio.mjs) 在保持原有 `TOOLS` 契约不变的基础上新增 `--allow-orchestrator` S4 编排工具集；[commands.mjs](packages/dsh-agent-studio/cli/commands.mjs) 补齐 `agent`、`sandbox`、`daemon`、`egress`、`session switch-model` 一等 CLI 命令；[state.mjs](packages/dsh-agent-studio/cli/state.mjs) 灾备备份/校验/恢复现包含 `daemon-tokens.json`。
     - [client/](packages/dsh-agent-studio/client/) 保持 5 静态资源路由不变，新增第 4 页签「代理与网关（Runs & Egress）」（AgentRun 实时列表/审批/打断/日志回放/同后端切模型 + Egress Gateway 监控）、`workspace.list({ include_failed: true })` 故障项展示与「对账恢复」按钮、Docker Rootless/Rootful 显式标记（Q11=B）、沙箱自定义镜像输入与按标签选机传 `require_docker`。

## 1. 当前模块地图

| 层 | 模块 | 路径 | 职责 |
| --- | --- | --- | --- |
| 内核（受护） | `store` | `packages/dsh-agent-studio/store.mjs` | Schema v14 SQLite 持久化、迁移链与冻结状态枚举 |
| 内核（受护） | `router` | `packages/dsh-agent-studio/router/` | 透明路由、Fail-Closed 墓碑、`AgentRun` / `RunState`、`RemoteBackendAdapter` |
| 执行底座 | `daemon` | `daemon/` | `daemon/proto/daemon-rpc.v1.json` 唯一契约源、静态 Go `Host Daemon`（amd64/arm64）、容器外 `Egress Gateway`（SSRF + F10）、5 后端 `Syncer`、`Runner`、Docker `--network none` 沙箱 |
| 树枝 | `profiles` | `packages/dsh-agent-studio/profiles/` | 单版本 8 段 `Profile` 校验、多协议模型兼容检查、共享密文解析、零明文 `gitHosts`、立即同步 |
| 树枝 | `providers` | `packages/dsh-agent-studio/providers/`、`hosts/` | 主机池、Reverse WS Hub、一键 Bootstrap、工作区/沙箱生命周期、双架构 SSH 回退分发、`DaemonEnvironment` |
| 树枝 | `data_plane` | `packages/dsh-agent-studio/{sidebar,transfer,git}/` | `dsh-better-sidebar` 透明桥接、分片传输、目标环境 Git 队列（沙箱零密钥 `/_git/` 网关） |
| 树枝 | `entry` | `packages/dsh-agent-studio/{plugin.mjs,cli/,client/}` | 纯插件入口、`dsh-llm-bridge`、统一 `owner_rpc`、20 个层 2 `studio_*` 工具、CLI/MCP/灾备、无构建模块化 Web 面板 |

## 2. 剩余人审内核项与真机项（受 `kernel-guard` 保护，需人工确认）

以下事项涉及受 `kernel-guard` 锁定的核心文件（`kernel.yaml`、`store.mjs`、`router/`、`scripts/dev/`），本轮故意未越权修改，建议人在 `python3 .kernel-map/bin/kernel_studio.py` 或人工提交中跟进：

1. **内核元模型与验收对齐（`kernel.yaml` + `scripts/dev/`）**：
   - 在 `scripts/dev/` 补齐并标注 `E1–E19` 内核验收测试，将 `check_alignment.py` 的 19 项验收缺口清零；
   - 将 `kernel.yaml` 中 `I6.enforced_by`、`action.registerHost/assignHostProfile/connectEnvironment`、`S1/S2/S4` 路径与 Q12 反向 WebSocket 主路径完全收口，并决定是否收紧 `KERNEL.md` 体积/元素数（`C29`/`C18`）；
   - 将 `scripts/dev/daemon-rpc.test.mjs` 的 SSH fixture 判定补上端口可达性检查（与 `dsh-smoke.test.mjs` 一致），避免存在陈旧 `.fixtures/ssh/fixture.json` 时误报失败；
   - 清理旧 `profiles/agent-studio-preview/` 目录与 `scripts/dev/test_studio_fs_ext.py` 残留（待人工批准移除该测试）。
2. **受护内核实现升级（`store.mjs` + `router/`）**：
   - `store.mjs` Schema v15：增加原生 `transport='daemon'`、持久化 `docker_rootless` 列、`agent_runs` 重启续传表，以及 `host_id`/`profile_id` 外键规范化；
   - 将 `cli/dsh-llm-bridge.mjs` 的真实 `dsh-llm` 协议修复合回 `router/remote-adapter.mjs`；
   - 在 `router/agent-run.mjs` 落盘 `AgentRun` 元数据与 `last_seq`，实现中央 `dsh` 重启后自动重挂执行端保活任务（I11 跨中央重启）；
   - 在 `router/agent-routing.mjs` 为沙箱环境增加 `ctx.fs` 路径边界复核（除 `DaemonFileSystem` 外加一层防线）。
3. **带 `dockerd` 宿主机真机验收**：
   - 在具备 `dockerd` + Docker Buildx 的 Linux 宿主机运行 `daemon/sandbox/build-multiarch.sh` 与 `node daemon/sandbox/verify-docker-sandbox.mjs`（不带 `--no-docker`）实测真实 `--network none` 多架构容器与真实 5 后端模型调用。
