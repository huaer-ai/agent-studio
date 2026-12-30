# 系统内核：daemon

> **由 `kernel.yaml` 生成（内核元模型 v2），不要手改。** 改内核就改 `kernel.yaml`，再运行 `python3 .kernel-map/bin/kernel_model.py render --write`。
> **状态：** 已确认 · 2026-12-19 · 元素 40 · 待决问题 0 · 未经人确认 0
> **给 AI：** 紧凑版：每一行都是硬约束，用编号引用；肉体可自由实现，其余只能提议修改；代码要和锚点配对。

## 0. 维度

| 维度 | 状态 | | 维度 | 状态 |
| --- | --- | --- | --- | --- |
| K1 术语 | 已定 | | K8 失败语义 | 已定 |
| K2 实体与数据 | 已定 | | K9 对外契约 | 已定 |
| K3 边界 | 已定 | | K10 外部依赖 | 已定 |
| K4 状态与迁移 | 已定 | | K11 数据生命周期 | 已定 |
| K5 不变量 | 已定 | | K12 质量约束 | 已定 |
| K6 权限与归属 | 已定 | | K13 验收例子 | 已定 |
| K7 一致性与并发 | 已定 | |  |  |

## 1. 系统做什么

运行在每台 Linux 执行主机上的零依赖静态 Go 守护进程（linux/amd64 与 linux/arm64），主动经反向 WS 接入中央控制面，提供裸机文件/Git/子进程数据面、--network none Docker 沙箱与 :ro Verifier 挂载、容器外目标分流与凭据注入 Egress Gateway、受管 Agent 运行时单调 seq 缓冲及零打洞 preview.sock 反向隧道。

**刻意不做（边界）：** 不依赖主机 Node/Python 运行时或容器内 sshd；不把真实模型/Git/远程 MCP/上游代理密文或分流规则暴露进沙箱容器；不使用 docker -p 暴露宿主端口，也不放行回环端口 18080 网关反弹

### 核心场景（用户旅程）

- **S1 零依赖反向 WS 接入、配置投影与受管 Agent 保活续传**（control_plane_client）：`serveDaemonRpc` → `reloadEgressRules` → `runManagedAgent` ⇒ 断线不杀子进程、重连按 last_seq 补播且无 SSH/Node 依赖
- **S2 强隔离 --network none 沙箱、机械 :ro Verifier 与零打洞预览隧道**（control_plane_client）：`manageSandbox` → `tunnelPreviewStream` ⇒ 物理阻断绕过代理与 Verifier 篡改，硬禁 18080 端口反弹

## 2. 名词：系统是什么

### K1 术语

| 词 | 指 | 定义 | 不是 | 代码里不许叫 |
| --- | --- | --- | --- | --- |
| HostDaemon | — | 静态编译（CGO_ENABLED=0）单文件 Go 守护进程，主动反向外连中央控制面并承载执行主机全部数据面与运行时 | 容器内 sshd 或依赖主机 Node/Python 的脚本 | — |
| EgressGateway | — | 运行在容器外经只读 UDS 承接沙箱出网流量的分流代理与凭据反代注入网关 | 可被容器内 unset HTTP_PROXY 绕过的内置代理 | — |

### K2 值类型

| 值类型 | 语义 | 说明 | 锚点 |
| --- | --- | --- | --- |
| `HostArch` | enum（linux/amd64 / linux/arm64） | 执行主机 OS/CPU 架构枚举 | — |

### K2 对象

| 对象 | 属性（键加粗） | 模块 | 持久化 | 锚点 |
| --- | --- | --- | --- | --- |
| `SandboxContainer` | **container_id: string** [immutable] · environment_id: string [immutable] · arch: HostArch · read_only: bool [immutable] · state: SandboxState | sandbox_runtime | 否 | `internal/sandbox/docker.go::Manager` |
| `EgressRouteTable` | **revision: string** | egress_gateway | 否 | `internal/egress/gateway.go::Gateway` |
| `ManagedAgentProcess` | **run_id: string** [immutable] · last_seq: int | agent_runtime | 否 | `internal/runner/runner.go::Supervisor` |
| `PreviewTunnel` | **env_id: string** [immutable] · socket_path: string [immutable] | preview_mux | 否 | `internal/preview/hub.go::Manager` |

### K2 关系

| 关系 | 方向 | 基数 | 经由 | 删除时 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `sandbox_preview_tunnel` | SandboxContainer → PreviewTunnel | 1:1 | environment_id | — | 每个沙箱容器仅只读挂载自身专属 preview.sock，跨容器隔离 |

### K3 边界

| 模块 | 层 | 负责 | 路径 | 可以依赖（白名单） |
| --- | --- | --- | --- | --- |
| `proto_core` | 内核 | RPC 线协议类型、反向 WS 帧、单调 seq 环形缓冲与 Git 路径安全原语 | `internal/proto/`, `proto/`, `internal/ringbuf/`, `internal/rws/`, `internal/gitguard/`, `internal/testutil/` | （不依赖任何模块） |
| `egress_gateway` | 树枝 | 容器外 UDS/Loopback 分流代理、防 SSRF、Forge 代理与模型/MCP 密文反代注入 | `internal/egress/` | proto_core |
| `preview_mux` | 树枝 | 零打洞每环境 preview.sock 监听、二进制帧多路复用与 /agent-studio/preview-ws 客户端 | `internal/preview/` | proto_core |
| `sandbox_runtime` | 树枝 | Docker --network none 沙箱启停对账、根目录守卫、机械 :ro Verifier 挂载与 Worktree 操作 | `internal/sandbox/`, `internal/worktree/`, `sandbox/` | proto_core, preview_mux |
| `agent_runtime` | 树枝 | 受管 5 后端 Agent 进程托管、实时流解析、宿主文件/命令数据面与托管配置同步 | `internal/runner/`, `internal/hostfs/`, `internal/hostexec/`, `internal/syncer/` | proto_core |
| `rpc_entry` | 树枝 | Daemon JSON-RPC 分发服务与二进制入口装配 | `internal/rpc/`, `cmd/` | proto_core, egress_gateway, preview_mux, sandbox_runtime, agent_runtime |

## 3. 动词：系统怎么变

### K4 状态与迁移

**`SandboxState`**（`SandboxContainer.state`）：running（容器运行中且挂载与标签核验通过）；stopped（容器已停止可原地重启）；removed（容器已移除）。初始 running；终止 removed。状态只能在 `internal/sandbox/docker.go`, `internal/sandbox/start.go` 里写入；其余迁移一律非法。锚点 `internal/sandbox/docker.go::Manager`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| running → stopped | `manageSandbox` | control_plane_client | — |
| stopped → running | `manageSandbox` | control_plane_client | — |
| running → removed | `manageSandbox` | control_plane_client | — |
| stopped → removed | `manageSandbox` | control_plane_client | — |

### 动作

| 动作 | 做什么 | 作用于 | 效果 | 前置 | 调用 | 模块 | 锚点 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `serveDaemonRpc()` | 通过单连接并发分发主机信息、数据面、Profile 同步、沙箱、Agent 与预览 RPC | SandboxContainer, EgressRouteTable | [路由]；路由到 reloadEgressRules → manageSandbox → runManagedAgent → tunnelPreviewStream | — | — | rpc_entry | `internal/rpc/server.go::ServeConn` |
| `reloadEgressRules()` | 原子切换 Egress Gateway 内存规则与模型/Git/MCP 反代凭据，绝不落入沙箱容器 | EgressRouteTable | 改 EgressRouteTable.revision | — | — | egress_gateway | `internal/egress/gateway.go::UpdatePolicy` |
| `manageSandbox()` | 校验非敏感项目根路径与 :ro Verifier 挂载约束后创建/重启/巡检/清理 --network none 容器 | SandboxContainer | SandboxState: running→stopped；SandboxState: stopped→running；SandboxState: running→removed；SandboxState: stopped→removed；创建 SandboxContainer | — | docker_engine | sandbox_runtime | `internal/sandbox/start.go::StartWithGuard` |
| `runManagedAgent()` | 拉起并保活 5 后端与 M8 声明式 ACP/NDJSON/text Harness 进程，写入单调 seq 环形缓冲并响应输入、审批与切换模型 | ManagedAgentProcess | 创建 ManagedAgentProcess；改 ManagedAgentProcess.last_seq | — | — | agent_runtime | `internal/runner/runner.go::Start` |
| `tunnelPreviewStream()` | 校验目标端口（硬禁 18080 与特权端口）后经每环境 preview.sock 与 /agent-studio/preview-ws 转发流量 | PreviewTunnel | [路由]；创建 PreviewTunnel | — | — | preview_mux | `internal/preview/channel.go::ChannelOpen` |

### K5 规则

| 编号 | 类型 | 规则 | 约束 | 为什么 | 由什么强制 |
| --- | --- | --- | --- | --- | --- |
| I1 | 不变量 | 容器外分流、防 SSRF 与零密钥入容器（含 Q1 显式限定的目标可写 agy 单容器短效只读 OAuth 投影，严禁挂入非 agy 与 :ro Verifier）：沙箱强制 --network none，仅经容器外 Egress Gateway UDS 出网，默认拦截未显式放行的私网/回环/元数据 IP 与私有 DNS | EgressRouteTable.revision | 物理杜绝沙箱绕过代理或读取上游密文 | `internal/egress/gateway.go::UpdatePolicy`, `internal/egress/ssrf.go::safeDialContextPolicy`, `internal/egress/policy_hardening_test.go` |
| I2 | 不变量 | 机械只读 :ro Verifier 挂载与安全根目录守卫：禁止挂载系统/家目录/凭据目录；verify_source_env_id 仅在 workspace_read_only=true 且严格匹配托管 worktree 非符号链接目录时放行，巡检核验 RW=false 与 read_only 标签 | SandboxContainer.read_only | 防止沙箱破坏宿主敏感路径或 Verifier 篡改代码凑绿 | `internal/sandbox/start.go::StartWithGuard`, `internal/sandbox/verifier_mount.go::ValidateWorkspaceRootForSandbox`, `internal/sandbox/root_guard.go::ValidateWorkspaceRoot`, `internal/sandbox/verifier_ro_test.go` |
| I3 | 不变量 | 预览端口防反弹与每环境 UDS 隔离：目标端口严格限定 1024..65535 并硬禁 18080 及常见基础端口；每环境独立 preview.sock 互不串流，托管进程严格维护单调 seq 有界环形缓冲（超限发 resync_required） | PreviewTunnel.socket_path, ManagedAgentProcess.last_seq | 防止通过回环预览反弹访问 Egress Gateway 凭据注入路由并保证断线补播不丢序不 OOM | `internal/preview/hub.go::EnsureEnvListener`, `internal/preview/channel.go::ChannelOpen`, `internal/runner/runner.go::Start`, `internal/ringbuf/ringbuf.go::AppendOnly`, `internal/preview/preview_test.go`, `internal/ringbuf/r7_ringbuf_test.go` |

不变量由谁守住：改了它约束的数据的动作，都可能让它不成立。

| 不变量 | 可能破坏它的动作 | 怎么守住 |
| --- | --- | --- |
| I1 | reloadEgressRules（写 EgressRouteTable.revision；例子 E2） | 这些动作都要调用 `UpdatePolicy`, `safeDialContextPolicy`（检查器核对） |
| I2 | manageSandbox（创建 SandboxContainer；例子 E3） | 这些动作都要调用 `StartWithGuard`, `ValidateWorkspaceRootForSandbox`, `ValidateWorkspaceRoot`（检查器核对） |
| I3 | runManagedAgent（创建 ManagedAgentProcess、写 ManagedAgentProcess.last_seq；例子 E4, E6）；tunnelPreviewStream（创建 PreviewTunnel；例子 E5） | 这些动作都要调用 `EnsureEnvListener`, `ChannelOpen`, `Start`, `AppendOnly`（检查器核对） |

### K6 权限与归属

| 角色 | 类型 | 是谁 | 能触发的动作 |
| --- | --- | --- | --- |
| `control_plane_client` | external | 经认证反向 WS 链路调用 Host Daemon RPC 与预览隧道的中央控制面 | serveDaemonRpc, reloadEgressRules, manageSandbox, runManagedAgent, tunnelPreviewStream |
| `host_runtime` | system | 守护进程内部的生命周期管理、空闲回收与连接守护 | reloadEgressRules |

### K7 一致性与并发

| 动作 | 原子 | 幂等键 | 并发控制 |
| --- | --- | --- | --- |
| `serveDaemonRpc` | 否 | none | none |
| `reloadEgressRules` | 是 | none | none |
| `manageSandbox` | 否 | none | none |
| `runManagedAgent` | 否 | none | none |
| `tunnelPreviewStream` | 否 | none | none |

### K8 失败语义

| 编号 | 动作 | 原因 | 系统行为 | 对象停在 | 用户看到 | 错误类型 |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | manageSandbox | unavailable（docker_engine） | fail | SandboxState.stopped | docker-unavailable / unsafe-sandbox-root / sandbox-read-only-mismatch | — |
| F2 | reloadEgressRules, serveDaemonRpc | rejected（违反 I1） | fail | — | egress-ssrf-blocked / 502 | — |
| F3 | tunnelPreviewStream | rejected（违反 I3） | fail | — | preview-port-forbidden / preview-bridge-unsupported | — |

## 4. 承诺：对外承诺了什么（不可逆）

### K9 对外契约

| 契约 | 形式 | 暴露 | 唯一来源 | 兼容策略 | 谁在依赖 |
| --- | --- | --- | --- | --- | --- |
| `daemon_rpc` | rpc | serveDaemonRpc, reloadEgressRules, manageSandbox, runManagedAgent | `proto/daemon-rpc.v1.json` | 版本化 | control_plane, extensions |
| `preview_ws` | rpc | tunnelPreviewStream | `internal/preview/channel.go` | 只增不改 | extensions |

### K10 外部依赖

| 依赖 | 用途 | 我们的假设 | 端口（只许在这里用） | 包 | 失效时 | 可替换 |
| --- | --- | --- | --- | --- | --- | --- |
| `docker_engine` | 执行主机本地 Docker CLI / 引擎，承载 --network none 强隔离与 :ro 只读沙箱 | 支持 --network none、bind mount :ro 与按标签 inspect/rm | `internal/sandbox/` | — | F1 | 困难 |

### K11 数据生命周期

已定

### K12 质量约束

| 编号 | 指标 | 阈值 | 约束谁 | 怎么测 |
| --- | --- | --- | --- | --- |
| N3 | 双架构静态构建结果 | CGO_ENABLED=0 双架构构建 100% 静态通过 | 整个系统 | `Makefile` |

## 5. 证据：怎么知道它是对的

### K13 验收例子（测试在 `internal/`，测试名或注释里带编号）

**主场景用例**

- **E1** [S1] 给定反向 WS 连接的 Go Host Daemon 收到 daemon.info 与 profile.sync RPC，当 `serveDaemonRpc`，则声明 sandbox_read_only_support=true 并并发安全分发各数据面与运行时 RPC。（验证 I1, I2）
- **E2** [S1] 给定Egress Gateway 热加载含上游代理与私网禁止规则的策略，当 `reloadEgressRules`，则拦截私网/元数据 IP 与 DNS 绕过，模型/Git 反代注入密文不进容器。（验证 I1）
- **E3** [S2] 给定请求在托管 worktree 创建 workspace_read_only=true 的 Verifier 沙箱，当 `manageSandbox`，则拒绝非 worktree 或符号链接路径；合法请求挂载 /workspace:ro 并校验 RW=false。（结束于 SandboxState.running · 验证 I2）
- **E4** [S1] 给定托管 Agent 运行中客户端断连后携带 last_seq 重连，当 `runManagedAgent`，则进程保活不退出，环形缓冲按序无重复补播全部缺失事件。（验证 I3）
- **E5** [S2] 给定沙箱内服务监听 3000 端口，客户端尝试打开 18080 与 3000 预览流，当 `tunnelPreviewStream`，则18080 与特权端口立拒；3000 经每环境 preview.sock 与多路复用通道双向转发。（验证 I3）
- **E6** [S1] 给定使用声明式 M8 ACP/CLI Harness（harness:<id>）启动受管进程或提交含 shell 元字符的非法可执行文件，当 `runManagedAgent`，则非法可执行名立拒；合法 ACP/NDJSON Harness 经零 shell exec 在同等 --network none + 外置网关边界下运行。（验证 I1, I3）

## 6. 肉体（可以整块重新生成）

只要满足以上各节，下面这些模块的内部实现由 AI 决定；验收看行为，不审实现：`egress_gateway`（internal/egress/）、`preview_mux`（internal/preview/）、`sandbox_runtime`（internal/sandbox/, internal/worktree/, sandbox/）、`agent_runtime`（internal/runner/, internal/hostfs/, internal/hostexec/, internal/syncer/）、`rpc_entry`（internal/rpc/, cmd/）。

## 7. 与“平均项目”不同的决定

_（无）_

## 8. 决定

### 待决问题

_（无）_
