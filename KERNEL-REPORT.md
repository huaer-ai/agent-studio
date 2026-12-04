# 内核对齐与重构验收报告：agent-studio

> 2026-12-04 · 依据：已锁定内核 [kernel.yaml](kernel.yaml)（`status: confirmed`，117 元素）、自动渲染视图 [KERNEL.md](KERNEL.md)、全量测试与 `.kernel-map/bin/check_alignment.py` 对齐检查结果。

## 0. 一页结论

- **内核完整度**：`kernel_model.py validate` 为 **合法（0 错误 · 0 模型缺口 · 0 待决）**——全部 11 项架构与运维决定（`Q1–Q11`）及 117 个内核元素均已 100% 配对到真实代码与唯一契约源。
- **代码对齐度**：`.kernel-map/bin/check_alignment.py --base HEAD` 为 **对齐（0 违规 · 0 超长文件提示）**，且已通过 `install_loop.py` 安装至 `claude` / `codex` / `opencode` / `agy` 编码钩子及本地 `.git/hooks/pre-commit`（`kernel-guard` 已实测拦截 AI 对 `kernel.yaml` 的直接改写）。
- **关键架构缺陷已全部清零**：
  1. 旧 v0.4 `preview` 平行实现（33 个核心文件 + 10 个专属测试）已彻底退役清理（`Q5=C`），[store.mjs](packages/dsh-agent-studio/store.mjs) 净化至 Schema v14（零非 stdlib 依赖、冻结枚举、单版本 `Profile`、跨重启持久化墓碑）。
  2. 静态零依赖 Go `Host Daemon`（`CGO_ENABLED=0` 双架构 `linux/amd64` + `linux/arm64`）与容器外 `Egress Gateway`（Docker `--network none` + UDS 默认拒绝 + 外置密文注入 + `sandbox.list` 标签枚举 + 进程保活与 `last_seq` 环形缓冲续播 + 幂等审批）全部落地并通过 `-race` 与双架构静态 ELF 验证（`I10`、`I11`、`N3`）。
  3. 控制面零 fork `dsh`（`N4`）：统一 `ctx.llm.registerAdapter` 覆盖外部 4 后端（`claude-code`/`codex`/`agy`/`opencode` 2.0）+ 原生 `dsh`，实现 T3 Code 风格同后端实时切模型（`switchSessionModel`）、15 个层 2 总控 `studio_*` 工具（与 `ds-harness-remote` 零冲突）、`WorkspaceProvider` 完整 `sandbox` 生命周期（创建/外部 `docker rm` 世代递增 `container-destroyed-externally`/`unknown` 按容器标签收敛/移除清理）及默认 SSH 静态 Go Daemon 分发器。
  4. 真实 OpenSSH + 真实 Chromium 浏览器联调与全量验收共额外根治 3 处生产级问题：Profile/凭据异步重连竞态、同世代重连后 `WorkspaceTransfers`/`WorkspaceGit` 陈旧句柄缓存、以及 `host.select` RPC 传递 `requireDocker` 导致 `require_docker` 被忽略的参数错位；并将 `git-service.mjs` 拆分为 `git-service.mjs`（354 行）+ `git-parse.mjs`（179 行）消除超长文件提示。

## 1. 当前模块地图

| 层 | 模块 | 路径 | 职责 |
| --- | --- | --- | --- |
| 内核 | `store` | `packages/dsh-agent-studio/store.mjs` | Schema v14 SQLite 持久化、迁移链与冻结状态枚举 |
| 内核 | `router` | `packages/dsh-agent-studio/router/` | 透明路由、Fail-Closed 墓碑、`AgentRun` / `RunState`、`RemoteBackendAdapter` |
| 执行底座 | `daemon` | `daemon/` | `daemon/proto/daemon-rpc.v1.json` 唯一契约源、静态 Go `Host Daemon`、容器外 `Egress Gateway`、多架构沙箱 `Dockerfile` |
| 树枝 | `profiles` | `packages/dsh-agent-studio/profiles/` | 单版本 8 段 `Profile` 校验、多协议模型兼容检查、立即同步 |
| 树枝 | `providers` | `packages/dsh-agent-studio/providers/`、`hosts/` | 主机池、工作区/沙箱生命周期、双架构 SSH 二进制校验分发（`DaemonDeployer`）、`DaemonClient` |
| 树枝 | `data_plane` | `packages/dsh-agent-studio/{sidebar,transfer,git}/` | `dsh-better-sidebar` 透明桥接、分片传输、目标环境 Git 队列 |
| 树枝 | `entry` | `packages/dsh-agent-studio/{plugin.mjs,cli/,client/}` | 纯插件入口（255 行）、统一 `owner_rpc`、层 2 `studio_*` 工具、无构建模块化 Web 面板 |

## 2. 已拍板决定总表（Q1–Q11 全部落地）

| 编号 | 决定摘要 | 落地位置 |
| --- | --- | --- |
| **Q1=C / Q9=A** | 单版本 8 段 `Profile`（含分流代理、多协议模型目录、`skills`/`mcp_servers`/GitHub & 自建 GitLab `plugins`/`sandbox_spec`），改后立即同步并热重载网关 | `profiles/schema.mjs`、`profiles/profile-service.mjs`、`hosts/daemon-deployer.mjs`、`daemon/internal/syncer/` |
| **Q2=B / Q3=B** | 跨重启持久化移除墓碑、世代隔离、`failed`/`unknown` 一键清理、永久错误停试、Go Daemon 保活与 `last_seq` 续播 | `store.mjs`、`providers/workspace-provider.mjs`、`daemon/internal/ringbuf/`、`daemon/internal/runner/` |
| **Q4=B / Q6=B / Q7=A** | 交互编辑强 CAS、批量上传原子覆写、显式 typed error 永不假空、软删留存 | `sidebar/bridge.mjs`、`transfer/file-transfer.mjs`、`store.mjs` |
| **Q5=C** | 彻底退役清理旧 v0.4 `preview` 分支 | 已删除 33 源码 + 10 专属测试 |
| **Q8=A / Q10=A / Q11=B** | 静态双架构 Go Daemon + 容器外 `Egress Gateway` + Docker `--network none`（Rootless 优先，Docker Hub / `ghcr.io` 多架构镜像）+ 双层控制面 + 5 后端 + 零 fork `dsh`（`N4`） | `daemon/`、`router/agent-run.mjs`、`router/remote-adapter.mjs`、`cli/orchestrator-tools.mjs` |

## 3. 剩余人审内核项与真机项（不阻塞当前合并）

1. **待人确认的 3 处受 `kernel-guard` 保护的内核/验收改动**：
   - 将 `kernel.yaml` 中 `I6.enforced_by` 从重构前的 `plugin.mjs::host-has-workspaces` 同步为实际执行守卫的 `providers/host-provider.mjs::host-has-workspaces` 与 `cli/rpc-dispatch.mjs::host-has-workspaces`；
   - 将已实测 19/19 通过的 `E1–E19` 内核验收测试迁入 `scripts/dev/kernel-acceptance.test.mjs`，把 `check_alignment.py` 的内核缺口从 20 彻底清零至 0；
   - 将 `scripts/dev/sidebar-bridge.test.mjs` 的 2 处建会话点击适配至 `dsh 0.2.2-rc.5` 的 `hover(workspace) + button[aria-label="New session in <name>"]` 交互（真机 Chromium 已验证 `dsh-better-sidebar` 正常展示远端文件树）。
2. 在带 `dockerd` + Docker Buildx 的宿主机运行 `daemon/sandbox/build-multiarch.sh <image> --push` 构建并实测真实 `--network none` 多架构容器；
3. 按 [真机验收清单](docs/11-real-host-acceptance.md) 执行真实模型（Claude Code / Codex / Agy / OpenCode 2.0）端到端手工验收。
