# 管理体验演进方案（v0.6 提案）

> **状态**：方案评审草案（暂不实施） · **范围界定**：本提案聚焦 **Phase A（M1 / M2 / M3）设计共识**；Phase B（M4–M6）与 Phase C（M7–M8）作为方向性规划与前置风险备忘，后续按单项另起独立设计提案与内核修订 PR · **基线**：`v0.5+`（[kernel.yaml](../kernel.yaml) / [KERNEL.md](../KERNEL.md)） · **日期**：2026-12-19
>
> **阅读说明**：本文仅定义演进方案、安全护栏、内核影响矩阵与待拍板决策，不修改 [kernel.yaml](../kernel.yaml) 或任何运行时代码。评审达成共识后，再按阶段单独提交内核修订与实现 PR。

## 1. 背景与现状诊断

### 1.1 不可退让的架构护城河

经过 v0.5 内核收敛与多轮安全、并发、协议加固，Agent Studio 在**安全执行平面与多机统一治理**上已建立明确优势：

1. **物理级隔离与零密钥入容器（`I10`）**：Docker 沙箱强制 `--network none`、`--cap-drop ALL`、`no-new-privileges`，仅通过容器外宿主机 UDS `EgressGateway` 出网；上游代理账密、分流规则、LLM / Git / 远程 MCP 凭据仅在宿主机内存注入，永不落入容器磁盘或环境变量（见[沙箱与 Go Daemon 执行架构](10-sandbox-design.md)）。
2. **零 SSH、零 Node 的多机纳管（`N3`）**：单文件静态 Go `Host Daemon`（`linux/amd64` + `linux/arm64`）主动反向 WebSocket 外连中央控制面，支持一键引导接入、机器身份与容器世代防顶替（`I4`）、跨重启 fail-closed 墓碑（`I3`）以及断线保活 + `last_seq` 续播与幂等审批（`I11`）。
3. **统一配置下发与零 Core Fork（`N4`）**：单版本 `Profile` 覆盖分流规则、多协议模型目录、Skills、MCP Servers、GitHub / 自建 GitLab 插件与凭据引用，投影至 5 大后端，且全程以纯 `dsh` 插件形式运行，保持随上游 `dsh` 平滑升级。

### 1.2 横向对比：距离 T3 Code / Multica / Agent-Orchestrator 的核心差距

> 竞品事实均于 **2026-12-19** 核对公开仓库与文档快照，后续迭代以各项目上游为准：
> - **T3 Code**：[pingdotgg/t3code](https://github.com/pingdotgg/t3code)（线程收件箱、单仓库 Worktree、Diff/PR 集成、异步委派与预览工具流）
> - **Multica**：[multica-ai/multica](https://github.com/multica-ai/multica)（任务看板、BYOR Daemon、`.multica/worktree.toml`、Squads / Verifier / Autopilots）
> - **Agent-Orchestrator**：[OrchestratorInc/agent-orchestrator](https://github.com/OrchestratorInc/agent-orchestrator)（注意力泳道三栏工作台、PR/CI 自动反应、iOS/Android 移动端伴侣、35+ Harness 适配）

| 维度 | Agent Studio 现状 | 标杆参照（核对日期 2026-12-19） | 当前核心痛点 |
| --- | --- | --- | --- |
| **任务与注意力视图** | `workspaces / hosts / profiles / runs` 4-Tab 平铺列表，每 3 秒轮询全量 RPC（[client.js](../packages/dsh-agent-studio/client/client.js)） | T3 Code（Thread Inbox）、Agent-Orchestrator（Working / Needs you / In review / Merge 泳道 + SSE/CDC） | 并发 5～15 个任务时，审批请求淹没在平铺 Run 列表与多会话间，缺少跨工作区全局待审批提醒与实时刷新 |
| **同仓库并发隔离** | `Environment` 绑定固定 `remote_root`（`I1` 唯一约束），无内建任务级隔离副本/Worktree 管理 | T3 Code（每线程自动 Worktree + 基线选择 + 收尾清理）、Multica（`.multica/worktree.toml` 声明式初始化） | 同一仓库并行派发多个 Agent 需人工准备多目录或手动执行 `git worktree`，收尾清理繁琐 |
| **总控异步编排** | 层 2 提供 `studio_agent_dispatch` / `studio_agent_control` / `studio_agent_list`（[orchestrator-tools.mjs](../packages/dsh-agent-studio/cli/orchestrator-tools.mjs)），但无事件等待/唤醒 | T3 Code（异步委派自动唤醒 + 父子层级）、Multica（Squads 角色模板 + Verifier 审核层） | 总控派发子 Run 后必须轮询状态；UI 无法直观查看“总控 → 并行子 Run”的父子归属树 |
| **交付与 CI 闭环** | 止步于侧栏 Git commit / push 与 `AgentRun` 退出 | Agent-Orchestrator（PR / CI 失败 / Review Comment 自动回流修复）、T3 Code（Diff / PR 追踪） | 提 PR 后盯 CI 失败、拉评审意见、触发二次修复仍需人工来回切换 |
| **沙箱 Web 应用预览** | `--network none` 沙箱内本地端口无受控预览通道 | T3 Code（内建预览）、Agent-Orchestrator（本地 App Preview） | 在强隔离沙箱中开发前端或 Web 服务时，无法在浏览器安全预览 `127.0.0.1:<port>` |
| **无人值守与定时触发** | 仅支持人或会话手动触发 | Multica（Autopilots：Cron + Webhook）、T3 Code（定时任务） | 无法配置定期巡检、依赖更新或仓库事件驱动的沙箱任务 |
| **离桌移动端审批** | 首期刻意延后（见 [KERNEL.md](../KERNEL.md) 非目标说明） | Agent-Orchestrator（iOS/Android 扫码伴侣 + 推送审批） | 长任务触发权限审批时，离桌无法第一时间收到通知并裁决 |
| **CLI 后端广度** | 5 个深度适配枚举后端（`dsh` / `claude-code` / `codex` / `agy` / `opencode`） | Agent-Orchestrator（35+ Harness）、Multica（多 CLI 矩阵） | 接入新的 Coding CLI 需要同步改 Go 与 Node 多处硬编码 |

### 1.3 演进原则与明确不做

1. **绝不削弱 `I10` 安全隔离**：不取消沙箱 `--network none`；不将上游代理账密、LLM / Git / MCP 真实凭据送入容器；不将宿主机父仓 `.git` 目录读写暴露给沙箱；宿主侧读取沙箱可写目录中的 Git 元数据时必须全量硬化防反向 RCE。
2. **坚持零 Core Fork（`N4`）**：控制面全部能力继续通过 `dsh` 官方插件接口、HTTP 路由、UI Slots 与 `studio_*` 工具实现；依赖上游新扩展点的能力（如主动唤醒空闲 `dsh` 会话）先以兼容方案落地并向上游提需求。
3. **坚持单所有者受控基础设施定位**：不引入多租户团队 SaaS、组织计费或重做独立 Electron 桌面壳；不做静默跨主机迁移。
4. **演进增量可回滚**：所有新增契约遵循 [KERNEL.md](../KERNEL.md) K9 “只增不改 / 版本化迁移”原则，不破坏现有离线 CI、零 SSH E2E 与 `N2` 工作区时延基线（`workspace-latency.mjs --check-round-trips`）。

---

## 2. 总体演进路线与范围划分

- **本次评审达成共识（Phase A · P0）**：M1、M2、M3，按 **M1 → M2 → M3** 分独立小 PR 顺序推进。
- **方向性规划（Phase B · P1 / Phase C · P2）**：M4–M8 仅确立安全底线、内核影响边界与后续提案前提，实施前须按单项另起详细设计提案。

| 阶段 | 状态 | 优先级 | 编号 | 能力主题 | 核心目标 |
| --- | --- | --- | --- | --- | --- |
| **Phase A** | **本 PR 评审范围** | **P0** | **M1** | 实时事件推送（SSE）+ 注意力驱动的 Runs 收件箱 | 消除 3s 轮询延迟，秒级定位跨主机待审批/阻塞任务 |
| **Phase A** | **本 PR 评审范围** | **P0** | **M2** | 任务级 Git 隔离副本与 Worktree 生命周期 | 单仓库安全并发跑多个 Agent 并一键安全收尾 |
| **Phase A** | **本 PR 评审范围** | **P0** | **M3** | 总控委派电平触发等待与父子 Run 追踪树 | 消除总控轮询，清晰可视化并行派发层级 |
| **Phase B** | 方向性（另起提案） | P1 | M4 | PR / CI / Review Comment 自动反应循环（Reactions） | 打通“编码 → 提 PR → 盯 CI / 修评审 → 可合并”闭环 |
| **Phase B** | 方向性（另起提案） | P1 | M5 | 零打洞沙箱端口预览隧道（独立域隔离） | 不打破 `--network none` 与主站会话隔离下预览沙箱 Web 应用 |
| **Phase B** | 方向性（另起提案） | P1 | M6 | 轻量 Autopilot（定时 / Webhook）+ 机械只读 Verifier 模板 | 将定期巡检与“编码 + 独立只读评审”流水线产品化 |
| **Phase C** | 方向性（另起提案） | P2 | M7 | 移动端随身审批（WebPush PWA + IM 交互卡片） | 补齐二期离桌审批体验，避免维护独立原生 App |
| **Phase C** | 方向性（另起提案） | P2 | M8 | 声明式外部 CLI Harness 描述符（PTY 降级模式） | 在保留 5 大深度后端基础上低成本接入其他 CLI |

---

## 3. Phase A（本 PR 评审范围）详细方案

### M1：实时事件推送（SSE）+ 注意力驱动的 Runs 收件箱

- **现状问题**：
  - 管理面板在 [client.js](../packages/dsh-agent-studio/client/client.js) 中以 `POLL_MS = 3000` 轮询 6 类 RPC；[runs-tab.mjs](../packages/dsh-agent-studio/client/runs-tab.mjs) 虽已具备单调 `seq` 补播、未确认输入状态机与结构化审批卡片，但仍按时间平铺展示，且普通对话页看不到其他主机/沙箱的挂起审批。
  - 当前 `AgentRunCoordinator.subscribe(run_id, fn)`（[agent-run.mjs](../packages/dsh-agent-studio/router/agent-run.mjs)）仅支持按单个 `run_id` 订阅，尚无全局事件广播。
- **目标体验**：
  - 审批到达、Run 状态变更或主机断连后 **< 500ms** 推送到界面；`Runs` 页签默认按注意力分组：**待我处理（待审批 / 输入未确认 / 报错）** → **运行中** → **已完成待验收（有上限、尽力保留）** → **已中断 / 已归档**，支持按主机、工作区、父会话筛选，以及“一键跳回所属 `dsh` 会话”和“标记已阅”。
  - **与 D6-A 一致性说明**：在 D6-A 下，`AgentRun` 仅驻留中央内存、Daemon 侧也只保留有上限的近期终态 Run（见 [terminal_cache.go](../daemon/internal/runner/terminal_cache.go) `pruneTerminalLocked`），因此“已完成待验收”分组按**有上限、尽力保留**语义呈现，“标记已阅”默认保存为浏览器本地 UI 态；若后续需要跨设备/跨重启持久化验收记录，再统一并入 D6-B 增设最小中央 SQLite 表。
  - 在 `dsh` 官方 UI Slots（`sidebar.panellist` 图标角标及 `conversation.input.dock` 轻量提示条）聚合展示全局待审批计数；经用户授权后支持浏览器桌面通知（Notification API）。
- **关键工程设计**：
  1. **独立 K9 HTTP 契约 `owner_events`（并核验 `dsh connection` 推送能力）**：实施前先核验 `dsh` 现有 `ctx.connection` 是否已具备受控服务端推送通道；若具备则优先复用不新开 HTTP 通道。否则在 [plugin.mjs](../packages/dsh-agent-studio/plugin.mjs) 挂载独立 K9 HTTP 契约 `owner_events`（`GET /agent-studio-events`，形式 `http`，与 `sidebar_bridge` 同类；显式响应头 `Content-Type: text/event-stream`、`Cache-Control: no-cache, no-transform`、`X-Accel-Buffering: no`）。鉴权上，因 SSE 挂在 `webServer` 而非 `ctx.connection.rpc.handle`，必须复用 `ctx.connection.admit` + owner 判定（参考 [plugin-helpers.mjs](../packages/dsh-agent-studio/cli/plugin-helpers.mjs) `mountOwnerRpc` 回退分支）并严格校验 `Origin`。事件载荷自带版本字段（`schema_version: 1`、`event_id`、`topic`、`resource_id`、`summary`），发送 25s 心跳；并实测确认 `dsh` `webServer` 不缓冲或压缩流式响应。
  2. **全局 Fan-Out 与快照对齐（防计数漂移）**：在 `AgentRunCoordinator` 新增全局 `subscribeAll(listener)`，连同 `WorkspaceProvider`、`HostProvider`、`DaemonHub` 变更汇入有界环形事件缓冲。客户端建连/重连时采用 **“snapshot + 增量游标”** 模式：首次建连先下发带当前 `cursor` 的全量汇总快照，再按序应用 `event_id > cursor` 的增量事件；若重连携带的 `Last-Event-ID` 已被环形缓冲淘汰，服务端显式推送 `resync_required` 事件触发客户端全量刷新，避免待审批计数永久漂移。
  3. **多标签页连接复用（Web Locks 选主 + BroadcastChannel 分发）**：浏览器在 HTTP/1.1 下对同一 Origin 仅有 6 个并发连接上限；若多标签页各自持有 SSE 连接会直接饿死 `/agent-studio-rpc/*`。前端使用 **Web Locks API（`navigator.locks`）** 做互斥选主（防止竞态出现双主），由唯一主标签页持有 SSE 连接，并通过 `BroadcastChannel` 向其余同源标签页广播事件（不支持 Web Locks 的旧环境降级为仅可见页建连）；主标签页关闭释放锁后自动无缝切主。
  4. **Fail-Closed 与渐进降级**：401 / 403 立即关闭连接、通过 `BroadcastChannel` 通知所有同源标签页停止重试并清零本地缓存（与现有 `SessionEnvironment` 策略一致）；若外层代理破坏 SSE 流，退回安全轮询并在面板显示降级提示。
- **安全护栏**：严格执行 `I5` owner 认证（`ctx.connection.admit` + `Origin` 校验）；事件载荷仅包含状态摘要与已脱敏审批预览，绝不推送密文值或原始环境变量。
- **验收标准**：
  - 审批到达至角标更新端到端时延 `< 500ms`；
  - 确认 `dsh` `webServer` 流式直出不被缓冲/压缩，且非 owner 与跨 Origin 请求被拒绝；
  - 并发打开 8 个标签页仅建立 1 条 SSE 连接（无双主竞态），`/agent-studio-rpc/*` 无队头阻塞；
  - 模拟环形缓冲溢出触发 `resync_required` 后待审批计数与服务端一致；401 后立即断连并清零状态。

---

### M2：任务级 Git 隔离副本与 Worktree 生命周期

- **现状问题**：
  - `Environment` 锚定固定 `remote_root`（受 `I1` 唯一约束），同仓并发多个 Agent 需人工准备多份目录并手工清理。
- **目标体验**：
  - 创建工作区或派发任务时，可基于主机上已有 Git 仓库一键选择**“创建隔离分支工作副本”**（指定 `base_ref` 与新 `branch` 名）。
  - 任务结束后提供**安全收尾（Settle）**：查看相对基线分支的提交与变更摘要、按安全路径推送，并一键安全移除该托管副本与关联沙箱。
- **关键架构与安全设计（沙箱 / 裸机分治 + 双向防逃逸）**：
  1. **沙箱（`kind = sandbox`，默认强隔离）**：
     - 严禁将宿主机源仓 `.git` 目录读写挂载进容器（否则容器内 Agent 可修改源仓 `hooks` / `config` / 其他分支 refs 突破隔离）。
     - **受控托管根目录边界**：由 Go `Host Daemon` 在独立托管目录（`~/.agent-studio/worktrees/<env-id>`）创建**完全自包含的本地克隆**（`git clone --local --no-hardlinks`），仅将派生副本挂载为容器 `/workspace`。该托管根目录与 Daemon 的 `stateRoot`（`~/.agent-studio-daemon`）分离以合法通过 [root_guard.go](../daemon/internal/sandbox/root_guard.go) 中的 `ValidateWorkspaceRoot` 校验；在 rootful Docker（root daemon 降权为 `10001:<egid>`）模式下遵循 `#242` pre-chown 将副本目录属主对齐到容器运行身份（rootless / 非 root daemon 对齐宿主机当前用户）。同时控制面与 Daemon 必须**禁止用户将托管 worktree 根目录及其任意子路径作为普通工作区手动注册**，防止其他环境指向某个沙箱的托管副本。
     - **`origin` 规范改写与零宿主凭据推送**：`git clone --local` 后的 `origin` 默认指向宿主机源仓本地路径（容器内不可见，会导致 `git push` 失败）。创建完成后，Daemon 必须提取源仓的上游远端 URL 并规范化：
       - 若上游为 SSH 形式（如 `git@host:org/repo` 或 `ssh://...`），规范化为 `https://host/org/repo`，且校验 `host` 命中当前 Profile 网关路由白名单；
       - 若源仓无上游远端，显式移除派生副本 `origin`、标记不可推送，Settle 触发推送时返回明确 typed error（如 `worktree-no-upstream`）；
       - 派生副本 `.git/config` 仅写入规范 `https://` URL，**不把网关地址写死在副本内**，仍由托管 gitconfig 的 `insteadOf`（见 [git-parse.mjs](../packages/dsh-agent-studio/git/git-parse.mjs) `gatewayGitConfig`）经容器外 `EgressGateway` `/_git/<host>` 路由（遵循 `E19` 路径）；Settle 的“一键推送”同样必须在容器内或经外置网关执行，**严禁使用宿主机自身的 git 凭据**。
     - **关于共享只读对象目录备选的保密取舍**：若未来考虑 `--reference` 共享对象库以节省超大仓库磁盘，其 `.git/objects/info/alternates` 依赖绝对路径并要求按同路径 `:ro` 挂载源仓 `.git/objects`，这会使沙箱可读源仓**全部分支与历史提交对象**。因此默认仅采用完全自包含克隆；共享对象目录仅可作为显式关闭保密隔离的未来可选项。
  2. **裸机（`kind = host`，明标不隔离）**：
     - 直接使用原生 `git worktree add` 共享源仓对象库，兼顾大仓库零复制开销。
  3. **执行位置分工与宿主侧双向防逃逸（从根源消除 TOCTOU + 纵深防御）**：
     - 沙箱运行期间，派生副本的**整个 `.git` 目录**对容器完全可写。如果宿主机在容器仍在运行时读取 `.git` 或做递归删除，沙箱可在宿主 `lstat` 通过与 `git` 打开文件（或其子目录 `objects`/`refs`）之间通过符号链接切换制造经典 **TOCTOU 竞态**（即使显式设置 `GIT_DIR=<copy>/.git` 也会在路径解析时跟随符号链接），递归删除同理。
     - 与现有数据面一致（见 [workspace-changes-target.mjs](../packages/dsh-agent-studio/git/workspace-changes-target.mjs)：“Every filesystem & Git operation runs strictly on the execution target via `entry.subprocess`”，经 `docker exec` + `SAFE_GIT_SH_FLAGS` 在容器内执行），M2 明确执行位置分工，从根源收缩宿主机攻击面：

     | 操作 | 执行位置（`kind = sandbox`） | 理由与竞态消除 |
     | --- | --- | --- |
     | `worktree.create`（克隆、改写 `origin`、属主对齐） | **宿主机** | 发生在容器启动之前，源仓可信，派生副本尚未被沙箱触碰 |
     | `worktree.status` / Settle 摘要 / 运行中脏改动检测 | **容器内**（复用现有执行目标子进程通道 + `SAFE_GIT_SH_FLAGS`） | 沙箱只能欺骗自身，宿主机不执行也不读取任何沙箱可控内容，彻底消除运行期 TOCTOU |
     | `worktree.remove`（含 `force` 删除）与已停止容器/孤儿副本的收尾核验 | **宿主机，且严格限定在容器已停止或已删除之后** | 彻底消除容器并发替换符号链接的 TOCTOU 竞态；`lstat` 预检与不跟随符号链接的目录删除在此前提下真正可靠 |

     - *关于容器内“未推送提交检测”的定位说明*：由于容器对副本内 remote-tracking ref 具有写权限，容器内检测“是否存在未推送提交”本质上是面向正常开发者的**防误删体验守卫**（决定普通删除是否要求 `force`），不构成安全边界；真正的安全隔离由“宿主机绝不在运行期触碰沙箱可写目录”保证。
     - **第二道防线（宿主机侧结构预检 + 硬化 Git）**：面向**容器已停止后的收尾核验**、**孤儿副本对账**以及**裸机模式（`kind = host`）**，保留以下纵深防护，防止容器停止前已留下的篡改：
       1. **结构预检（`lstat` 与元数据校验）**：宿主对副本执行 git 前，先确认对应沙箱容器已停止/移除，再对 `<copy>/.git` 执行 `lstat` 确认它是托管根目录内的**真实目录**（非符号链接、非 gitfile 普通文件）；显式检查并拒绝非空的 `.git/objects/info/alternates` 与 `.git/commondir`；调用 git 时显式锁定 `GIT_DIR=<copy>/.git`、`GIT_WORK_TREE=<copy>`、`GIT_CEILING_DIRECTORIES=<worktrees_root>` 并强制清空 `GIT_ALTERNATE_OBJECT_DIRECTORIES`。
       2. **硬化参数与配置拦截**：Go 侧 `worktree.*` 与 [fetch.go](../daemon/internal/syncer/fetch.go) 抽取共享硬化 Git 执行常量（`GIT_CONFIG_NOSYSTEM=1`、`-c core.hooksPath=/dev/null`、`-c core.fsmonitor=false`、`-c protocol.ext.allow=never`、禁用 `diff.external` / `textconv` / `sshCommand` 等），并在执行前按 [git-service.mjs](../packages/dsh-agent-studio/git/git-service.mjs) / [git-parse.mjs](../packages/dsh-agent-studio/git/git-parse.mjs) / [workspace-changes-target.mjs](../packages/dsh-agent-studio/git/workspace-changes-target.mjs) 的 `BASE_CONFIG` / `unsafeConfigKeys` 语义拒绝含恶意配置的仓库。
  4. **仓库声明式初始化 `.agent-studio/worktree.json` 的执行边界**：
     - 仅允许声明白名单字段（依赖准备命令、允许的只读缓存卷声明）。
     - **沙箱模式**：准备命令只能在已创建好的 `--network none` 容器内（受 `EgressGateway` 约束）运行，绝不在宿主机运行。
     - **裸机模式**：自动执行仓库声明的准备命令等同于自动执行不可信仓库代码，**首次执行及命令摘要变更时必须要求人工显式确认**，默认关闭静默自动执行。
  5. **`removeEnvironment` 内核语义扩展、防数据丢失守卫与防删除死锁**：
     - 既有 `E8` 明确承诺 `removeEnvironment` 仅销毁容器、**不动宿主机项目文件**；自动清理托管派生副本属于对 `removeEnvironment` 动作效果的正式内核变更，实施前须先更新 [kernel.yaml](../kernel.yaml)（显式区分“用户自有目录：永不删除”与“Studio 托管派生副本：按守卫清理”）。
     - **防误删守卫、顺序与解死锁设计**：
       - 普通删除（`force = false`）若容器仍在运行，先在**容器内**执行脏改动/未推送提交检查（存在改动即返回 `worktree-dirty-or-unpushed` 拒绝，且不提前杀停容器）；若容器已停止/缺失，在确认容器未运行后由宿主按第 3 条第二道防线核验。
       - 通过检查或显式传入 `force: true` 后，**必须先停止并删除沙箱容器、确认容器不再运行**，再由宿主机执行 `worktree.remove`。
       - **防不可删除死锁**：若派生副本触发恶意配置拦截、`.git` 被替换为符号链接/gitfile 或含非法 `alternates`/`commondir`，状态按**“未知 / 视为脏”**拒绝普通删除并要求显式 `force: true`；而 **`force: true` 分支在容器停止/移除后完全不调用 `git`**，仅执行带托管根路径守卫且绝不跟随符号链接的目录删除，确保被篡改的沙箱不可能使自身永久无法删除。
     - **孤儿对账（对齐 `F4`）**：宿主机状态目录（而非容器可写目录内）记录 `env_id → managed_worktree_path` 归属索引；创建/删除途中失联落入 `EnvironmentState.unknown` 时，由 `reconcileEnvironments` 按 `env_id` 对账并支持安全清理孤儿副本，同时继续为已移除环境写入跨重启持久化墓碑（`I3`）。
- **契约增量**：
  - `daemon_rpc`（[daemon-rpc.v1.json](../daemon/proto/daemon-rpc.v1.json)）：新增 `worktree.create`、`worktree.status`、`worktree.remove`（校验合法 Git 仓库、`git check-ref-format`、防 `-` 参数注入、复用 `#169` `sandbox_root_guard` 路径防护；沙箱运行态的 `worktree.status` 委托容器内执行目标子进程通道）。
  - `sqlite_schema`：`workspaces` 表版本化新增可选列 `worktree_meta`（`parent_repo_root`、`base_ref`、`branch`、`isolation_mode`、`managed_worktree`）。
- **验收标准**：
  - 同仓库并发拉起 3 个沙箱（覆盖 HTTPS 上游、SSH→HTTPS 规范改写、无上游禁推三类场景）分别提交不同分支且经网关正常推送，互不干扰；
  - 禁止将托管 worktree 根目录内路径注册为普通工作区；
  - 容器内篡改 `.git/hooks` / `.git/config` 不会影响宿主机源仓，复用 [security-54.test.mjs](../packages/dsh-agent-studio/git/security-54.test.mjs) 与 [r3-g2-git.test.mjs](../packages/dsh-agent-studio/git/r3-g2-git.test.mjs) 恶意配置回归验证宿主侧零代码执行；
  - **`.git` 本体篡改、TOCTOU 并发压测与解死锁回归**：
    - 容器运行时，在容器内用紧循环反复将 `.git` 切换为指向宿主其他仓库的符号链接，同时并发调用 `worktree.status` 与 `removeEnvironment`，验证宿主机绝不触碰符号链接目标仓库；
    - 容器停止后保留已篡改的 `.git` symlink / gitfile 或 `objects/info/alternates` / `commondir`，验证宿主侧第二道防线拒绝读取且不泄露目标仓库；普通 `removeEnvironment` 拒绝并提示需 `force`；`force: true` 先确认容器已停再不调用 `git` 安全删除托管目录且绝不跟随符号链接误删目标仓库；
  - 存在未提交或未推送提交时 `removeEnvironment` 返回 `worktree-dirty-or-unpushed` 拒绝（且不杀停运行中的容器），`force: true` 后先删容器再删托管副本并保留源仓完好；
  - 模拟创建/删除中断后 `reconcileEnvironments` 正确识别并回收孤儿副本。

---

### M3：总控委派电平触发等待与父子 Run 追踪树

- **现状问题**：
  - [orchestrator-tools.mjs](../packages/dsh-agent-studio/cli/orchestrator-tools.mjs) 提供的 `studio_agent_dispatch` / `studio_agent_control` / `studio_agent_list` 缺少聚合等待与父子归属字段；[agent-run.mjs](../packages/dsh-agent-studio/router/agent-run.mjs) 中的 `AgentRun` 目前仅保存在中央内存 `Map` 中，中央重启后会丢失仅存内存的父子关系。
- **目标体验**：
  - 总控派发多个远端沙箱子 Run 时可声明 `parent_session_id` / `parent_run_id` / `label`，并调用单次聚合等待工具在首个子 Run 阻塞审批或结束时立刻收回结构化结果，彻底取代轮询。
  - `Runs` 收件箱按 `parent_session_id` 折叠展示“总控会话 → N 个并行子 Run”树状进度，中央重启重连后不丢失活 Run 的父子归属。
- **关键工程设计**：
  1. **带已观察去重的电平触发 `studio_agent_wait`（防空转、不漏事件）**：
     - 入参：`run_ids: string[]`、`events?: ("approval_request" | "exited")[]`、`since?: Record<run_id, number>`（各 Run 上次已观察到的事件游标）、`timeout_ms?: number`。
     - **触发语义、事件过滤与防空转**：在 `AgentRun`（[agent-run.mjs](../packages/dsh-agent-studio/router/agent-run.mjs)）显式维护目标事件序号 **`approval_seq`**（已有）与 **`exit_seq`**（新增），不能仅凭 `last_seq` 推断 `(since, last_seq]` 内是否出现目标事件。触发判断必须严格遵循入参 `events` 过滤（例如仅订阅 `["exited"]` 时，新到达的 `approval_request` 绝不触发提前返回，但 `observed_seq` 照常推进）。调用 `studio_agent_wait` 时先原子检查所有目标 Run：
       - 若传入 `since[run_id]`：仅当该 Run 在已订阅 `events` 范围内满足 **`exit_seq > since[run_id]` 或未决 `approval_seq > since[run_id]`** 时立即返回，杜绝因某条 Run 已结束或审批尚未处理而导致总控连续空转烧 Token；
       - 若未传 `since`（或缺失该 `run_id` 条目）：按已订阅 `events` 对当前状态做电平判断（如订阅了 `exited` 且已终态，或订阅了 `approval_request` 且存在未决审批，则立即返回），消除 `dispatch` 与首次 `wait` 之间的竞态漏检。
     - **游标推进**：每次返回值（无论触发返回还是超时快照）均携带每条 Run 的 `observed_seq`（对应本轮已观测到的最大 `approval_seq` / `exit_seq` / `last_seq`），供总控在下一次 `wait` 调用中推进 `since`。
     - **动态超时上限**：服务端 `timeout_ms` 上限不硬编码猜测值，须在运行时从 `dsh` 工具调用超时配置/常量推导（保留安全余量，若 `dsh` 未暴露则回退保守默认值并在插件配置注明出处），避免 `dsh` 升级后悄悄触发工具超时；超时不报错，返回 `status: "still_running"` 与各 Run 当前状态/`observed_seq` 快照。
     - **Abort 释放**：接入总控工具调用的 `AbortSignal`，当总控会话被打断或关闭时立即注销 `AgentRunCoordinator` 订阅器并释放挂起 Promise，零内存泄漏。
  2. **重启不丢父子归属的持久化选型（已拍板 D6-A，附安全前提）**：
     - **方案 A（采用）**：`agent.dispatch` 将 `parent_session_id`、`parent_run_id`、`label` 一并下发给 Go `Host Daemon` 保存在托管 Run 元数据中，中央重启后通过 `attachActiveRuns`（[daemon-client.mjs](../packages/dsh-agent-studio/hosts/daemon-client.mjs)）随运行态一并回传重建（仅需 `daemon_rpc` 增量字段，不增加中央 `sqlite_schema` 迁移负担，与 `I11` 一致）。
       - **权威主体校核（安全前提）**：中央重启回传重建时，Run 的归属主体必须严格以中央 `Environment.principal_id` 为准；Daemon 回传的 `parent_session_id` 仅作分组提示，中央必须校验该会话真实存在且属于同一 `principal_id` 后才采纳，绝不盲信执行端回传数据。
       - **生命周期边界**：D6-A 仅保证**“运行中 + Daemon 有上限缓存内的近期终态（`pruneTerminalLocked`）”**的父子树，不承诺跨重启永久历史。
     - **方案 B（后续可选演进）**：若未来需要跨重启完整历史树与持久化“已阅/验收”状态，再另起内核变更在中央 SQLite 新增轻表（同步更新 `K2`、`K9 sqlite_schema`、`K11` 保留与清理周期）。
  3. **上游 `dsh` 主动唤醒演进**：待核验 `dsh` 后续版本提供受控的跨会话系统通知注入扩展点后，再叠加异步唤醒（按 `run_id + seq` 幂等去重 + 防唤醒风暴限流），坚持 `N4` 零 Core Fork。
- **安全护栏**：延续 [orchestrator-tools.mjs](../packages/dsh-agent-studio/cli/orchestrator-tools.mjs) 的 `forbidden-in-workspace-session` 守卫，严禁沙箱/工作区子会话反向调用 `studio_*` 工具；回传的 `parent_session_id` 经中央主体归属二次校核。
- **验收标准**：
  - 模拟“子 Run 在首次 `wait`（不传 `since`）调用前已触发审批”场景，`studio_agent_wait` 零延迟立即返回审批详情与 `observed_seq`；
  - **防空转回归**：对已结束（或已报告未决审批）的 Run 携带其返回的 `observed_seq` 再次调用 `studio_agent_wait`，必须阻塞至超时（或另一条 Run 产出新目标事件）而绝不能立即空转返回；
  - 并发派发 3 个子 Run，任一新结束或新审批在 200ms 内返回；超时返回 `still_running` 快照；`AbortSignal` 触发时监听器计数立即归零；
  - 中央重启重连后，运行中与近期终态子 Run 的父子归属树完整恢复，且篡改/跨主体的伪造 `parent_session_id` 被拒绝忽略。

---

## 4. Phase B / C 方向性规划（另起提案，此处锁定安全与架构底线）

> 以下 5 项不纳入本 PR 实施承诺，待 Phase A 落地后分别提交独立设计提案与 `kernel.yaml` 修订 PR；以下结论作为后续提案必须遵守的前置约束：

### M4：PR / CI / Review Comment 自动反应循环（Reactions）
- **不可信输入边界**：**CI 日志、Check 摘要、第三方 PR 评论全部属于不可信外部输入**（代码、依赖与 fork PR 均可向 CI 输出注入 Prompt Injection）。所有回流给 Agent 的内容必须以隔离数据块形式传入，并强制长度截断与脱敏。
- **信任白名单**：**不将“PR 作者 / 所有者”默认视为可信**（防外部贡献者提 PR）；必须使用仓库级显式配置的评审者身份白名单。
- **预算键防死循环**：事件去重按 `(repo, pr_number, head_sha, source_id)` 执行，但自动修复轮次上限 `max_auto_rounds`（如默认 3）必须按 **PR / binding 累计**（而非按 `head_sha`，否则每次推送新 commit 都会重置计数形成无限循环）；绝不默认自动 `merge`。
- **出网与外部依赖（`K10`）**：中央直接调用 GitHub / 自建 GitLab API 会绕过 `Profile.egress_rules`（自建 GitLab 常仅对执行主机经上游代理可达），且当前 `K10` 未声明该依赖。后续独立提案须在“经执行主机 `EgressGateway` 反代调用”与“在 `K10` 新增中央代码托管平台外部依赖并声明可达性假设”之间明确裁决；接口按双平台抽象，首版先落地 GitHub、下个 PR 跟进 GitLab（见 D5）。

### M5：零打洞沙箱端口预览隧道
- **Cookie 与 Origin 隔离（修正安全前提）**：
  - RFC 6265 下 Cookie 不按端口隔离，同主域下的子域也属于 *same-site*（`SameSite` 失效且存在子域向 `.studio.example.com` 的 cookie tossing 风险）。因此**不能将“独立端口”或“同主域子域”当作等价隔离方案**。
  - 强制组合防线：
    1. **代理头清洗**：预览代理在转发给沙箱前**强制剥离 `Cookie` 与 `Authorization` 请求头**，仅放行预览专用 Cookie（采用 `__Host-` 前缀）；
    2. **5A 首选独立注册域**：使用与中央 `dsh` 完全不同 eTLD+1 的独立注册域（参考 `googleusercontent.com` 模式）；独立端口仅在确认全部 `dsh` 登录 Cookie 均为 `HttpOnly` 且已实施第 1 条强清洗的受限环境下作为折中备选；
    3. **5B 受限降级必须用响应头**：绝不依赖 `<iframe sandbox>`（新标签直开即绕过），改为对**所有预览响应**强制注入 `Content-Security-Policy: sandbox allow-scripts allow-forms` 响应头，并对 `/agent-studio-rpc/*` 强制校验 `Origin` 防 CSRF。
- **双向隧道与 Per-Env 身份隔离**：
  - 现有 [bridge.go](../daemon/internal/egress/bridge.go) 中的 `RunUDSBridge` 为单向转发（容器监听回环并 dial 宿主机共享 `egress.sock`），宿主机无法主动 dial 进入 `--network none` 容器网络命名空间，且共享 `egress.sock` 无法区分来源容器身份。
  - 后续提案须设计容器侧 bridge 主动建立的**多路复用持久回连**，且采用 **per-env 独立预览 UDS 挂载**（每个沙箱挂载独立只读/专用套接字，既防止沙箱 A 冒领沙箱 B 预览流，又避免向容器注入额外认证令牌引发 `I10` 边界争议）。
- **防队头阻塞（守住 `N2` / `I11`）**：预览 HTTP / WebSocket 数据流不得与控制面 RPC 及 `AgentRun` 事件流共享无隔离通道，须使用独立预览连接或独立流控通道，并将“预览高负载下 `workspace-latency.mjs --check-round-trips` 与 `I11` 事件续播零退化”写入 M5 验收门槛。

### M6：轻量 Autopilot（定时 / Webhook）与机械只读 Verifier 模板
- **机械只读保证**：Verifier 阶段的“只读”绝不依赖提示词约束，须通过独立沙箱以 **`:ro` 只读挂载** Coder 派生副本实现物理只读。
- **审批超时语义**：无人值守运行触发审批请求时必须定义超时策略（默认超时自动拒绝并将摘要转入收件箱），避免 Run 无限挂起占用资源。
- **Webhook 安全与权限模型**：Webhook 签名密钥必须走 `CredentialRef`（`AGENT_STUDIO_*`）；Issue / Label 载荷遵循 M4 不可信内容隔离规则；入站 Webhook 作为首个不经 owner 会话认证的外部入口，须在 `I5` / `K6` 正式定义角色归属（新增 `automation` 角色或显式归属 `orchestrator` 并固化审计字段）。

### M7：移动端随身审批（WebPush PWA + IM 交互卡片）
- 衔接 [KERNEL.md](../KERNEL.md) 二期规划：以 M1 事件总线为统一出口，先提供 PWA 移动审批视图 + WebPush 及可选 IM 交互卡片（验签 + 一次性 `nonce` + 复用 `controlAgentRun` 幂等 `op_id`）；IM 入站回调同样须在 `I5` / `K6` 明确鉴权边界，不重造原生 App。

### M8：声明式外部 CLI Harness 描述符
- `AgentBackend` 当前为封闭枚举并由 `I2` 逐后端校验协议兼容性。通用外部 Harness 只有在 CLI 支持 `baseURL` 覆写时才能复用外置 `EgressGateway` 凭据注入；无法通用映射工具卡/审批卡的 CLI 必须显式声明降级为 PTY 模式；自定义启动命令在 `kind = host` 裸机模式下属于新执行入口，必须限制路径白名单或要求人工显式确认。

---

## 5. 逐项内核影响矩阵（M1–M8 × K1–K12 / I 规则）

下表客观标注每项演进对 [kernel.yaml](../kernel.yaml) 各维度的实际影响（`—` 表示无内核变更）：

| 编号 | K2 对象/值类型 | K4 状态/动作 | K5/K6 规则与角色 | K8 失败语义 | K9 对外契约 | K10 外部依赖 | K11 生命周期 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **M1** | — | — | 复用 `I5`（`ctx.connection.admit` + `Origin` 校验） | — | **新增独立 HTTP 契约 `owner_events`**（`GET /agent-studio-events`，形式 `http`，与 `sidebar_bridge` 同类，版本化 schema） | — | 有界内存缓冲；验收/已阅态随 D6-A 有上限尽力保留 |
| **M2** | `Environment` 增派生元数据 | **改** `createEnvironment`、`removeEnvironment`（修订 `E8`）、`reconcileEnvironments` | 强化 `I10`（宿主 `.git` 结构预检 + 硬化 git + 沙箱独立克隆 + 禁注托管目录） | 增 `worktree-dirty-or-unpushed` / `worktree-no-upstream`；孤儿副本对齐 `F4` | **增** `daemon_rpc`（`worktree.*`）、`owner_rpc`、`sqlite_schema` 迁移 | — | 托管副本随环境清理与对账；`force` 路径不调 git |
| **M3** | `AgentRun` 增 `exit_seq` 与可选父关联字段（D6-A 不持久化） | 增 `studio_agent_wait` 只读等待；扩 `dispatchAgentRun` | 延续 `I5`、子会话禁调 `studio_*` 与回传主体校核 | — | **增** `owner_rpc`、`daemon_rpc`（D6-A）；若后续走 D6-B 再扩 `sqlite_schema` | — | D6-A 仅保运行中与近期终态；完整历史留 D6-B |
| **M4** | 新增 PR Binding 对象 | 新增绑定/反应编排动作 | 增不可信外部内容与预算不变量 | 新增 API 不可达/超预算降级 | 扩 `owner_rpc` / `sqlite_schema` | **新增** GitHub/GitLab API（或经主机网关） | 绑定与反应历史清理 |
| **M5** | 运行时预览隧道态 | 新增 `open/closePreview` | 增跨 Origin 隔离、每环境 UDS 归属与防队头阻塞约束（`N2`/`I11`） | 隧道断开/超限拒绝 | **增** `daemon_rpc`（`preview.*`）及独立预览 HTTP 契约 | — | 默认 TTL 与环境销毁回收 |
| **M6** | 新增 `Autopilot` / 模板持久化对象 | 新增定时/Webhook 触发与模板编排 | **修订 `I5`/`K6`**：新增非 owner 入站验签与自动化角色审计约定 | Webhook 验签失败/审批超时拒止 | 扩 `owner_rpc` / `sqlite_schema` / Webhook 入站契约 | 可选上游 Webhook 源 | 调度与运行记录保留周期 |
| **M7** | 订阅/回调令牌态 | 新增外部通知派发与回调裁决 | **修订 `I5`/`K6`** 与非目标边界（进入二期移动审批） | 验签/nonce 失效拒绝 | 新增推送与 IM 回调契约 | 推送服务 / IM 平台 | 订阅与 nonce 过期清理 |
| **M8** | 扩展 `AgentBackend` 或新增通用 Harness 声明 | 扩 `applyProfile`、`dispatchAgentRun` | 修订 `I2`（显式区分深度协议后端与 PTY 降级 Harness）；裸机命令确认 | 不支持 baseURL 时显式拒绝注入 | 扩 `Profile` schema / `daemon_rpc` | — | — |

---

## 6. 评审决策清单（D1–D6）

| 编号 | 决策主题 | 共识 / 建议方案 | 适用范围 |
| --- | --- | --- | --- |
| **D1** | **本 PR 范围与交付节奏** | **本 PR 仅就 Phase A 达成共识**，按 **M1 → M2 → M3** 分独立小 PR 实施；Phase B / C 作为方向性规划，后续逐项另起提案 | 全局 |
| **D2** | **M2 沙箱与裸机隔离策略** | 沙箱默认采用**自包含本地克隆**（`origin` 规范改写 `https://` 并走托管 `insteadOf` 经网关推送 + 运行期 `worktree.status`/Settle/脏改动检测落容器内、`worktree.remove` 严格在容器停止/移除后由宿主执行 + 宿主 `.git` `lstat`/环境变量隔离/硬化 Git 第二道防线 + `force` 不调 git 解死锁 + `removeEnvironment` 内核修订 + 禁注托管目录 + rootless/rootful 属主对齐），裸机使用原生 `git worktree` | **Phase A（M2）** |
| **D3** | **M3 总控等待与唤醒路径** | 先落**带已观察去重与 `events` 过滤（`exit_seq` / `approval_seq > since` + 返回 `observed_seq`）+ 动态超时上限 + AbortSignal 释放**的 `studio_agent_wait`；同步评估 `dsh` 上游跨会话唤醒扩展点（坚持 `N4` 零 Core Fork） | **Phase A（M3）** |
| **D4** | **M5 沙箱预览隔离策略** | 首选**独立注册域（不同 eTLD+1）+ 代理强制剥离主站 `Cookie`/`Authorization`（预览专用 `__Host-` Cookie）+ 全量预览响应 `CSP: sandbox allow-scripts allow-forms` 响应头 + `/agent-studio-rpc` Origin 校验**；不再将独立端口作为首选隔离手段 | Phase B 备忘（M5） |
| **D5** | **M4 代码托管平台实现顺序** | 接口层按 **GitHub + 自建 GitLab** 双平台抽象，首版先落地 GitHub 以缩短首个闭环周期，下个 PR 跟进自建 GitLab | Phase B 备忘（M4） |
| **D6** | **M3 重启后父子归属持久化路径** | **已达成共识采用选项 A**：随 `agent.dispatch` 将父关联元数据保存在 Go Host Daemon，重启由 `attachActiveRuns` 回传（仅 `daemon_rpc` 增量）；中央必须以 `Environment.principal_id` 为权威主体并校验 `parent_session_id` 归属；明确仅保证运行中与近期终态父子树，完整历史树及跨重启已阅态留给后续 D6-B | **Phase A（M3）** |

---

## 7. Phase A 实施验证门槛

后续每个 Phase A 实现 PR 均须通过既有全量质量门槛与对应专项回归：

1. **既有基线零退化**：
   - `scripts/ci/run-offline.sh`（文档校验、Python 单测、Go `-race` + `linux/amd64` & `linux/arm64` 静态构建、`check_alignment.py` 内核对齐、全量 Node 单元与集成测试）全绿；
   - `node daemon/sandbox/verify-zero-ssh.mjs`、`node daemon/sandbox/verify-docker-sandbox.mjs` 与 `scripts/bench/workspace-latency.mjs --check-round-trips` 全绿。
2. **Phase A 专项验收**：
   - **M1**：`dsh` `webServer` 流式非缓冲实测、`ctx.connection.admit` + `Origin` 拒绝回归、Web Locks 多标签单 SSE 选主（无双主）与 `BroadcastChannel` 广播回归、缓冲溢出 `resync_required` 计数校准、401 断连清态与 Playwright 面板收件箱交互测试；
   - **M2**：同仓 3 并发沙箱（含 SSH→HTTPS 规范改写、无上游禁推）经网关推送隔离、禁注托管 worktree 目录回归、容器运行时循环切换 `.git` 符号链接并发压测 `worktree.status`/`remove` 确认宿主机零触碰目标仓库、容器停止后第二道防线（[security-54.test.mjs](../packages/dsh-agent-studio/git/security-54.test.mjs) / [r3-g2-git.test.mjs](../packages/dsh-agent-studio/git/r3-g2-git.test.mjs) + `.git` symlink/gitfile 及 `alternates`/`commondir` 拦截）+ `force` 先停容器且不调 git 解死锁回归、脏工作区拒绝删除守卫、孤儿目录 `reconcileEnvironments` 回收与裸机 `.agent-studio/worktree.json` 首次确认回归；
   - **M3**：`studio_agent_wait` 首次不传 `since` 零漏检、按 `events` 过滤（如仅订 `["exited"]` 时审批不触发提前返回但 `observed_seq` 推进）、携带已结束/未决审批 Run 的 `observed_seq` 再次 `wait` 必须阻塞至超时防空转回归、动态超时返回快照、`AbortSignal` 释放零泄漏、子会话禁调 `studio_*` 以及重启后运行中/近期终态父子树恢复与跨主体伪造 `parent_session_id` 拒绝回归。
