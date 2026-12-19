# 系统内核：control_plane

> **由 `kernel.yaml` 生成（内核元模型 v2），不要手改。** 改内核就改 `kernel.yaml`，再运行 `python3 .kernel-map/bin/kernel_model.py render --write`。
> **状态：** 已确认 · 2026-12-19 · 元素 80 · 待决问题 0 · 未经人确认 0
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

中央 dsh 插件控制面：持久化主机/档案/环境/墓碑，透明路由文件/工具/终端与 5 后端至执行端，提供面板、CLI/MCP 与 ext-sdk 导出。

**刻意不做（边界）：** 不改 dsh 核心（N4）；不做 ProfileVersion；失效环境不回退中央空锚点

### 核心场景（用户旅程）

- **S1 档案下发与主机纳管**（owner）：`manageProfile` → `manageHost` ⇒ 非密文落隔离目录，真密文留外置网关
- **S2 启停沙箱与裸机环境**（owner）：`manageHost` → `manageEnvironment` → `syncEnvironmentChannel` ⇒ 沙箱物理隔离，外部删容器/换机 fail-closed
- **S3 单会话直驱与文件/Git**（owner）：`switchSessionModel` → `executeOnEnvironment` → `accessEnvironmentFiles` → `operateEnvironmentGit` ⇒ 操作落地执行端，中央锚点为空
- **S4 总控调度与审批接管**（orchestrator）：`manageHost` → `dispatchAgentRun` → `controlAgentRun` ⇒ op_id 幂等且随时人工接管
- **S5 断线续传与重启保护**（runtime）：`syncEnvironmentChannel` → `controlAgentRun` → `manageEnvironment` ⇒ 零丢输出，墓碑跨重启 fail-closed

## 2. 名词：系统是什么

### K1 术语

_（无）_

### K2 值类型

| 值类型 | 语义 | 说明 | 锚点 |
| --- | --- | --- | --- |
| `CredentialRef` | string；格式 ^AGENT_STUDIO_[A-Z0-9_]{1,100}$ | 中央凭据库专属命名空间引用键（非明文） | `profiles/profile-service.mjs::CREDENTIAL_REF` |
| `AgentBackend` | enum（dsh / claude-code / codex / agy / opencode） | 5 种会话与 Code Agent 后端 | — |
| `EnvironmentKind` | enum（host / sandbox） | 执行环境形态（裸目录 / Docker 沙箱） | — |

### K2 对象

| 对象 | 属性（键加粗） | 模块 | 持久化 | 锚点 |
| --- | --- | --- | --- | --- |
| `Host` | **id: string** [immutable] · principal_id: string [immutable] · name: string · state: HostState · generation: int · identity: string? · profile_id: string? | store | 是 | `store.mjs::hosts` |
| `Profile` | **id: string** [immutable] · principal_id: string [immutable] · name: string · secrets: [CredentialRef] · state: ProfileState | store | 是 | `store.mjs::environment_profiles` |
| `Environment` | **id: string** [immutable] · principal_id: string [immutable] · host_id: string [immutable] · kind: EnvironmentKind · anchor_path: string [unique, immutable] · generation: int · state: EnvironmentState · tombstone: bool | store | 是 | `store.mjs::workspaces` |
| `EnvironmentChannel` | **environment_id: string** [immutable] · state: ChannelState · generation: int | router | 否 | `router/session-router.mjs::SessionRouter` |
| `AgentRun` | **id: string** [immutable] · environment_id: string [immutable] · session_id: string [immutable] · backend: AgentBackend · model: string · state: RunState · last_seq: int | router | 否 | `router/agent-run.mjs::AgentRun` |

### K2 关系

| 关系 | 方向 | 基数 | 经由 | 删除时 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `host_environments` | Host → Environment | 1:n | host_id | — | 主机承载零到多个环境（I6） |
| `host_profile` | Host → Profile | n:1 | profile_id | — | 每主机至多绑定一个单版本档案 |
| `environment_channel` | EnvironmentChannel → Environment | 1:1 | environment_id | — | 每环境对应一条运行时通道 |
| `environment_runs` | AgentRun → Environment | n:1 | environment_id | — | 受管运行态归属执行环境 |

### K3 边界

| 模块 | 层 | 负责 | 路径 | 可以依赖（白名单） |
| --- | --- | --- | --- | --- |
| `store` | 内核 | SQLite 持久化内核、迁移链与基础校验原语 | `store.mjs`, `store-migrations.mjs` | （不依赖任何模块） |
| `router` | 内核 | 透明路由器、锚点映射、fs 加速与 AgentRun 协调层 | `router/` | store |
| `profiles` | 树枝 | 单版本档案校验、多协议模型目录与 5 后端投影 | `profiles/` | store |
| `providers` | 树枝 | 主机池、反向 WS/SSH 回退、环境生命周期与对账续连 | `providers/`, `hosts/` | store, router, profiles |
| `data_plane` | 树枝 | Sidebar 桥接（强 CAS / 原子上传）、传输与安全 Git | `sidebar/`, `transfer/`, `git/` | store, router |
| `entry` | 树枝 | 插件装配、RPC/SSE、面板、CLI/MCP 与 ext-sdk 导出 | `plugin.mjs`, `shims.mjs`, `ext-sdk.mjs`, `ext-test-sdk.mjs`, `cli/`, `client/` | store, router, profiles, providers, data_plane |

## 3. 动词：系统怎么变

### K4 状态与迁移

**`HostState`**（`Host.state`）：registering（注册中）；ready（就绪）；failed（失败）；removed（已删）。初始 registering；终止 removed。状态只能在 `providers/host-provider.mjs` 里写入；其余迁移一律非法。锚点 `store.mjs::hosts`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| registering → ready | `manageHost` | owner, orchestrator | I5 |
| registering → failed | `manageHost` | owner, orchestrator | I5 |
| failed → ready | `manageHost` | owner, orchestrator | I5 |
| ready → removed | `manageHost` | owner, orchestrator | I5 |
| failed → removed | `manageHost` | owner, orchestrator | I5 |

**`ProfileState`**（`Profile.state`）：ready（就绪）；removed（已删）。初始 ready；终止 removed。状态只能在 `profiles/profile-service.mjs` 里写入；其余迁移一律非法。锚点 `store.mjs::environment_profiles`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| ready → removed | `manageProfile` | owner, orchestrator | I5 |

**`EnvironmentState`**（`Environment.state`）：creating（创建中）；ready（就绪）；failed（失败）；unknown（待对账）；removed（已删留墓碑）。初始 creating；终止 removed。状态只能在 `providers/workspace-provider.mjs` 里写入；其余迁移一律非法。锚点 `store.mjs::workspaces`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| creating → ready | `manageEnvironment` | owner, orchestrator | I5 |
| creating → failed | `manageEnvironment` | owner, orchestrator | I5 |
| creating → unknown | `manageEnvironment` | owner, orchestrator | I5 |
| unknown → ready | `syncEnvironmentChannel` | owner, orchestrator, runtime | I5 |
| unknown → failed | `syncEnvironmentChannel` | owner, orchestrator, runtime | I5 |
| ready → removed | `manageEnvironment` | owner, orchestrator | I5 |
| failed → removed | `manageEnvironment` | owner, orchestrator | I5 |
| unknown → removed | `manageEnvironment` | owner, orchestrator | I5 |

**`ChannelState`**（`EnvironmentChannel.state`）：disconnected（未连）；connecting（建连中）；connected（已连）；suspended（挂起）。初始 disconnected；终止 —。状态只能在 `router/session-router.mjs`, `providers/workspace-provider.mjs` 里写入；其余迁移一律非法。锚点 `router/session-router.mjs::SessionRouter`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| disconnected → connecting | `syncEnvironmentChannel` | owner, orchestrator, runtime | I5 |
| connecting → connected | `syncEnvironmentChannel` | owner, orchestrator, runtime | I5 |
| connecting → suspended | `syncEnvironmentChannel` | owner, orchestrator, runtime | I5 |
| connected → suspended | `syncEnvironmentChannel` | owner, orchestrator, runtime | I5 |
| suspended → connecting | `syncEnvironmentChannel` | owner, orchestrator, runtime | I5 |
| connected → disconnected | `manageEnvironment` | owner, orchestrator | I5 |
| suspended → disconnected | `manageEnvironment` | owner, orchestrator | I5 |

**`RunState`**（`AgentRun.state`）：starting（启动中）；running（运行中）；completed（完成）；failed（失败）；interrupted（已打断）。初始 starting；终止 completed, failed, interrupted。状态只能在 `router/agent-run.mjs` 里写入；其余迁移一律非法。锚点 `router/agent-run.mjs::AgentRun`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| starting → running | `dispatchAgentRun` | owner, orchestrator | I5 |
| starting → failed | `dispatchAgentRun` | owner, orchestrator | I5 |
| running → completed | `controlAgentRun` | owner, orchestrator | I5 |
| running → failed | `controlAgentRun` | owner, orchestrator | I5 |
| running → interrupted | `controlAgentRun` | owner, orchestrator | I5 |

### 动作

| 动作 | 做什么 | 作用于 | 效果 | 前置 | 调用 | 模块 | 锚点 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `manageProfile()` | 校验单版本 Profile、协议兼容与零明文密钥并按 I6 守卫删除 | Profile, Host | ProfileState: ready→removed；创建 Profile；改 Profile.name, Host.profile_id | I5 | — | profiles | `profiles/profile-service.mjs::apply` |
| `manageHost()` | 选机、经反向 WS/SSH 纳管刷新主机身份并按 I6 守卫删除 | Host | HostState: registering→ready；HostState: registering→failed；HostState: failed→ready；HostState: ready→removed；HostState: failed→removed；创建 Host；改 Host.name, Host.generation, Host.identity | I5 | daemon_rpc, openssh | providers | `providers/host-provider.mjs::register` |
| `manageEnvironment()` | 打开裸机/沙箱环境与空锚点；移除写持久墓碑并广播事件 | Environment, EnvironmentChannel | EnvironmentState: creating→ready；EnvironmentState: creating→failed；EnvironmentState: creating→unknown；EnvironmentState: ready→removed；EnvironmentState: failed→removed；EnvironmentState: unknown→removed；ChannelState: connected→disconnected；ChannelState: suspended→disconnected；创建 Environment；创建 EnvironmentChannel；改 Environment.tombstone, Environment.generation；发出 lifecycle_events | I5 | daemon_rpc, openssh | providers | `providers/workspace-provider.mjs::create` |
| `syncEnvironmentChannel()` | 核验身份与容器标签建连/对账，断线挂起保活并广播事件 | Environment, EnvironmentChannel | EnvironmentState: unknown→ready；EnvironmentState: unknown→failed；ChannelState: disconnected→connecting；ChannelState: connecting→connected；ChannelState: connecting→suspended；ChannelState: connected→suspended；ChannelState: suspended→connecting；改 Environment.generation, EnvironmentChannel.generation；发出 owner_events；发出 lifecycle_events | I5 | daemon_rpc, openssh | providers | `providers/workspace-provider.mjs::connect` |
| `switchSessionModel()` | 校验协议兼容与世代匹配后即时切换模型并装配扩展 | AgentRun, Profile | 改 AgentRun.model | I5 | daemon_rpc, extensions_api | entry | `cli/orchestrator-tools.mjs::switchSessionModel` |
| `executeOnEnvironment()` | 校验通道与世代后转发文件/工具/终端至执行端，封堵锚点泄露 | Environment, EnvironmentChannel | [路由] | I5 | dsh_core | router | `router/agent-routing.mjs::routeToolCalls` |
| `dispatchAgentRun(op_id: string)` | 按 op_id 幂等拉起受管后端进程并记录谱系 | Environment, AgentRun | RunState: starting→running；RunState: starting→failed；创建 AgentRun | I5 | — | router | `router/agent-run.mjs::dispatchAgentRun` |
| `controlAgentRun(op_id: string)` | 按 last_seq 补播并按 op_id 幂等投递审批/输入/打断，广播事件 | AgentRun | RunState: running→completed；RunState: running→failed；RunState: running→interrupted；改 AgentRun.last_seq；发出 owner_events；发出 lifecycle_events | I5 | — | router | `router/agent-run.mjs::controlAgentRun` |
| `accessEnvironmentFiles()` | 交互编辑强 CAS、分片批量上传原子覆写并防越界 | Environment, EnvironmentChannel | [路由] | I5 | — | data_plane | `sidebar/bridge.mjs::installSidebarBridge` |
| `operateEnvironmentGit()` | 串行执行 Git 并禁用仓库钩子与危险 config | Environment, EnvironmentChannel | [路由] | I5 | — | data_plane | `git/host-git.mjs::WorkspaceGit` |

### K5 规则

| 编号 | 类型 | 规则 | 约束 | 为什么 | 由什么强制 |
| --- | --- | --- | --- | --- | --- |
| I1 | 不变量 | 锚点为空：文件/终端/工具全落地执行端 | Environment.anchor_path | 防漂移与中央污染 | `router/session-router.mjs`, `router/agent-routing.mjs`, `acceptance/core-acceptance.test.mjs` |
| I2 | 不变量 | 零明文落盘：仅存 CredentialRef，拒明文与高危变量 | Profile.name | 防凭据泄露 | `profiles/schema.mjs`, `profiles/profile-service.mjs`, `acceptance/core-acceptance.test.mjs` |
| I3 | 不变量 | 跨重启 Fail-Closed：挂起/换机/墓碑禁回退中央 | Environment.tombstone, Environment.generation | 防误操作中央机 | `router/session-router.mjs`, `providers/workspace-provider.mjs`, `router/agent-run.mjs`, `acceptance/core-acceptance.test.mjs` |
| I4 | 不变量 | 主机身份绑定：身份变更立阻自动重连 | Host.identity, Host.generation | 防换机错发代码 | `providers/host-provider.mjs`, `hosts/daemon-hub.mjs`, `acceptance/core-acceptance.test.mjs` |
| I5 | 授权 | 唯一所有者认证：全部入口须 owner 准入，工作区禁调 studio_* | Host.principal_id, Environment.principal_id；角色 owner, orchestrator | 防未认证与越权控他机 | `plugin.mjs`, `cli/rpc-dispatch.mjs`, `cli/owner-events.mjs`, `acceptance/core-acceptance.test.mjs` |
| I6 | 不变量 | 引用完整：含活跃环境禁删在线主机，在用禁删 Profile | Host.profile_id | 防孤儿与悬空引用 | `providers/host-provider.mjs`, `profiles/profile-service.mjs`, `acceptance/core-acceptance.test.mjs` |
| I7 | 不变量 | 路径与 Git 安全：禁越界根目录、禁仓库钩子与危险 config | Environment.anchor_path | 防穿越与恶意执行 | `sidebar/bridge.mjs`, `transfer/file-transfer.mjs`, `git/git-parse.mjs`, `acceptance/core-acceptance.test.mjs` |
| I9 | 不变量 | 多协议兼容：5 后端按协议投影，不兼容立拒 | AgentRun.model | 防无效模型配置 | `profiles/schema.mjs`, `cli/orchestrator-tools.mjs`, `acceptance/core-acceptance.test.mjs` |
| I10 | 不变量 | 沙箱零密钥：禁直注 backends.*.credentials，密文走外置网关 | Profile.name | 守沙箱零密文底线 | `profiles/profile-service.mjs`, `providers/workspace-provider.mjs`, `acceptance/core-acceptance.test.mjs` |
| I11 | 不变量 | 续传去重与幂等：按 last_seq 补播、op_id 幂等防冲突 | AgentRun.last_seq | 防丢事件与重复审批 | `router/agent-run.mjs`, `router/remote-adapter.mjs`, `acceptance/core-acceptance.test.mjs` |

不变量由谁守住：改了它约束的数据的动作，都可能让它不成立。

| 不变量 | 可能破坏它的动作 | 怎么守住 |
| --- | --- | --- |
| I1 | manageEnvironment（创建 Environment；例子 E3） | 例子验证 |
| I2 | manageProfile（创建 Profile、写 Profile.name；例子 E1） | 例子验证 |
| I3 | manageEnvironment（创建 Environment、写 Environment.tombstone、写 Environment.generation；例子 E3）；syncEnvironmentChannel（写 Environment.generation；例子 E4） | 例子验证 |
| I4 | manageHost（创建 Host、写 Host.identity、写 Host.generation；例子 E2） | 例子验证 |
| I6 | manageProfile（写 Host.profile_id；例子 E1）；manageHost（创建 Host；例子 E2） | 例子验证 |
| I7 | manageEnvironment（创建 Environment；例子 E3） | 例子验证 |
| I9 | switchSessionModel（写 AgentRun.model；例子 E5）；dispatchAgentRun（创建 AgentRun；例子 E7） | 例子验证 |
| I10 | manageProfile（创建 Profile、写 Profile.name；例子 E1） | 例子验证 |
| I11 | dispatchAgentRun（创建 AgentRun；例子 E7）；controlAgentRun（写 AgentRun.last_seq；例子 E8） | 例子验证 |

### K6 权限与归属

| 角色 | 类型 | 是谁 | 能触发的动作 |
| --- | --- | --- | --- |
| `owner` | human | 中央 dsh 唯一人类所有者 | manageProfile, manageHost, manageEnvironment, syncEnvironmentChannel, switchSessionModel, executeOnEnvironment, dispatchAgentRun, controlAgentRun, accessEnvironmentFiles, operateEnvironmentGit |
| `orchestrator` | system | 经 studio_* 工具全局调度多机沙箱的代理 | manageProfile, manageHost, manageEnvironment, syncEnvironmentChannel, switchSessionModel, executeOnEnvironment, dispatchAgentRun, controlAgentRun, accessEnvironmentFiles, operateEnvironmentGit |
| `runtime` | system | 启动对账与断线重连调度器 | syncEnvironmentChannel |

| 对象 | 归属属性 | 租户属性 | 谁看得见 |
| --- | --- | --- | --- |
| `Host` | principal_id | — | owner, orchestrator |
| `Profile` | principal_id | — | owner, orchestrator |
| `Environment` | principal_id | — | owner, orchestrator |

### K7 一致性与并发

| 动作 | 原子 | 幂等键 | 并发控制 |
| --- | --- | --- | --- |
| `manageProfile` | 是 | none | none |
| `manageHost` | 是 | none | none |
| `manageEnvironment` | 是 | none | none |
| `syncEnvironmentChannel` | 否 | none | none |
| `switchSessionModel` | 是 | none | none |
| `executeOnEnvironment` | 否 | none | none |
| `dispatchAgentRun` | 是 | op_id | none |
| `controlAgentRun` | 是 | op_id | none |
| `accessEnvironmentFiles` | 否 | none | none |
| `operateEnvironmentGit` | 否 | none | none |

### K8 失败语义

| 编号 | 动作 | 原因 | 系统行为 | 对象停在 | 用户看到 | 错误类型 |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | manageHost, manageEnvironment, syncEnvironmentChannel, switchSessionModel | unavailable（daemon_rpc） | fail | HostState.failed | daemon-unreachable / host-identity-changed | `store.mjs::StudioError` |
| F2 | switchSessionModel | unavailable（extensions_api） | fail | — | credential-missing / incompatible-backend-protocol | `store.mjs::StudioError` |
| F3 | manageHost, manageEnvironment, syncEnvironmentChannel | unavailable（openssh） | fail | EnvironmentState.failed | container-destroyed-externally / ssh-environment-timeout | `store.mjs::StudioError` |
| F4 | executeOnEnvironment | unavailable（dsh_core） | fail | ChannelState.suspended | channel-disconnected（不杀远端任务、不回退中央） | `store.mjs::StudioError` |
| F5 | dispatchAgentRun, controlAgentRun | rejected（违反 I11） | fail | RunState.failed | unauthorized / workspace-removed / idempotency-key-conflict | `store.mjs::StudioError` |
| F6 | accessEnvironmentFiles, operateEnvironmentGit | conflict（违反 I7） | fail | — | file-changed / outside-workspace / git-unsafe-config | `store.mjs::StudioError` |

## 4. 承诺：对外承诺了什么（不可逆）

### K9 对外契约

| 契约 | 形式 | 暴露 | 唯一来源 | 兼容策略 | 谁在依赖 |
| --- | --- | --- | --- | --- | --- |
| `dsh_runtime_seam` | lib | executeOnEnvironment, manageEnvironment | `plugin.mjs` | 只增不改 | dsh_core |
| `owner_rpc` | rpc | manageProfile, manageHost, manageEnvironment, syncEnvironmentChannel, switchSessionModel, dispatchAgentRun, controlAgentRun | `cli/rpc-dispatch.mjs` | 只增不改 | 面板, CLI/MCP |
| `owner_events` | event | Environment, EnvironmentChannel, AgentRun | `cli/owner-events.mjs` | 只增不改 | 面板, PWA |
| `sidebar_bridge` | http | accessEnvironmentFiles, operateEnvironmentGit | `sidebar/bridge.mjs` | 只增不改 | Sidebar |
| `sqlite_schema` | db | Host, Profile, Environment | `store.mjs` | 只增不改 | backup/restore |
| `lifecycle_events` | event | Environment, EnvironmentChannel, AgentRun | `cli/owner-events-wire.mjs` | 只增不改 | extensions |

### K10 外部依赖

| 依赖 | 用途 | 我们的假设 | 端口（只许在这里用） | 包 | 失效时 | 可替换 |
| --- | --- | --- | --- | --- | --- | --- |
| `dsh_core` | @deepseek-ai/dsh 官方插件运行时 | 稳定插件 API 与鉴权 | `plugin.mjs`, `router/`, `cli/` | — | F4 | 困难 |
| `openssh` | 可选 OpenSSH 回退传输 | ~/.ssh/config 免密可达 | `hosts/` | — | F3 | 容易 |
| `daemon_rpc` | Go Host Daemon 反向 WS RPC | daemon-rpc.v1.json 与单调 seq | `hosts/`, `providers/` | — | F1 | 困难 |
| `extensions_api` | Phase B/C 扩展装配与 RPC | exports 窄边界 | `cli/owner-events-wire.mjs` | — | F2 | 容易 |

### K11 数据生命周期

| 对象 | 保留 | 删除 | 迁移 | 存量体检 |
| --- | --- | --- | --- | --- |
| `Host` | 软删除前持久保留 | soft | — | — |
| `Profile` | 软删除前持久保留 | soft | — | — |
| `Environment` | 移除后留跨重启墓碑 | soft | — | — |

### K12 质量约束

| 编号 | 指标 | 阈值 | 约束谁 | 怎么测 |
| --- | --- | --- | --- | --- |
| N1 | 文件往返延迟 | 往返无退化 | 整个系统 | `transfer/daemon-sc07-latency.test.mjs` |
| N2 | 行数与恢复校验 | <=450 行且 100% 完整 | 整个系统 | `cli/state.test.mjs` |
| N4 | 核心改动数 | 0 处改动 | 整个系统 | `plugin.mjs` |

## 5. 证据：怎么知道它是对的

### K13 验收例子（测试在 `acceptance/`，测试名或注释里带编号）

**主场景用例**

- **E1** [S1] 给定单版本 Profile 与主机绑定，当 `manageProfile`，则拒明文与高危变量（I2）、验多协议（I9）与零密钥（I10）、在用禁删（I6）。（结束于 ProfileState.ready · 验证 I2, I5, I6, I9, I10）
- **E2** [S1] 给定主机注册、换机与含活跃环境删除，当 `manageHost`，则换机阻断重连（I4），含环境禁删主机（I6）。（结束于 HostState.ready · 验证 I4, I5, I6）
- **E3** [S2] 给定就绪主机创删裸机/沙箱环境，当 `manageEnvironment`，则锚点为空（I1）、路径受限（I7）、移除留墓碑跨重启 fail-closed（I3）。（结束于 EnvironmentState.ready · 验证 I1, I3, I5, I7）
- **E4** [S2, S5] 给定断线挂起、外部删容器与对账，当 `syncEnvironmentChannel`，则挂起不回退中央，对账按标签恢复或标失效（I3）。（结束于 ChannelState.suspended · 验证 I3, I4, I5）
- **E5** [S3] 给定已连会话切换兼容与不兼容模型，当 `switchSessionModel`，则兼容模型即时生效，不兼容协议被 I9 立拒。（验证 I5, I9）
- **E6** [S3] 给定会话调用文件与终端工具，当 `executeOnEnvironment`，则全转发目标机且锚点为空（I1），挂起/墓碑 fail-closed（I3）。（验证 I1, I3, I5）
- **E7** [S4] 给定总控派发受管 Agent 与重复 op_id，当 `dispatchAgentRun`，则按 op_id 幂等（I11）、验模型（I9）、工作区禁调 studio_*（I5）。（结束于 RunState.running · 验证 I5, I9, I11）
- **E8** [S4, S5] 给定断线携 last_seq 补播并提交审批/打断，当 `controlAgentRun`，则严格去重补播且审批按 op_id 幂等（I11）。（结束于 RunState.completed · 验证 I5, I11）
- **E9** [S3] 给定Sidebar 交互编辑保存与分片传输，当 `accessEnvironmentFiles`，则交互编辑强 CAS、越界路径立拒（I7）。（验证 I5, I7）
- **E10** [S3] 给定目标环境执行 Git 操作与含钩子仓库，当 `operateEnvironmentGit`，则串行安全执行并禁危险配置（I7）。（验证 I5, I7）

## 6. 肉体（可以整块重新生成）

只要满足以上各节，下面这些模块的内部实现由 AI 决定；验收看行为，不审实现：`profiles`（profiles/）、`providers`（providers/, hosts/）、`data_plane`（sidebar/, transfer/, git/）、`entry`（plugin.mjs, shims.mjs, ext-sdk.mjs, ext-test-sdk.mjs, cli/, client/）。

## 7. 与“平均项目”不同的决定

_（无）_

## 8. 决定

### 待决问题

_（无）_
