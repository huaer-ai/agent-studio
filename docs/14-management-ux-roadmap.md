# 管理体验演进方案（v0.6 提案）

> **状态**：方案评审草案（暂不实施） · **基线**：`v0.5+`（内核已确认，见 [kernel.yaml](../kernel.yaml) 与 [KERNEL.md](../KERNEL.md)） · **日期**：2026-12-19
>
> **阅读说明**：本文只定义演进目标、架构落点、安全边界与待确认决策，不修改 [kernel.yaml](../kernel.yaml) 或任何运行时代码。经评审确认优先级与内核决策后，再按阶段单独提交内核变更与实现 PR。

## 1. 背景与现状诊断

### 1.1 我们已建立的不可退让护城河

经过 v0.5 内核收敛与多轮安全、并发、协议加固，Agent Studio 在**安全执行平面与多机统一治理**上已形成明确优势：

1. **物理级隔离与零密钥入容器（`I10`）**：Docker 沙箱强制 `--network none`、`--cap-drop ALL`、`no-new-privileges`，仅通过容器外宿主机 UDS `EgressGateway` 出网；上游代理账密、分流规则、LLM/Git/远程 MCP 凭据均在容器外宿主机内存注入，永不落入容器磁盘或环境变量（见[沙箱与 Go Daemon 执行架构](10-sandbox-design.md)）。
2. **零 SSH、零 Node 的多机纳管（`N3`）**：单文件静态 Go `Host Daemon`（`linux/amd64` + `linux/arm64`）主动反向 WebSocket 外连中央控制面，支持一键引导接入、机器身份与容器世代防顶替（`I4`）、跨重启 fail-closed 墓碑（`I3`）以及断线保活 + `last_seq` 续播与幂等审批（`I11`）。
3. **统一配置下发与零 Core Fork（`N4`）**：单版本 `Profile` 覆盖分流规则、多协议模型目录、Skills、MCP Servers、GitHub / 自建 GitLab 插件与凭据引用，投影至 5 大后端，且以纯 `dsh` 插件形式运行，保持随上游 `dsh` 平滑升级。

### 1.2 横向对比：距离 T3 Code / Multica / Agent-Orchestrator 的核心差距

与聚焦“个人高频并发流”的 T3 Code、聚焦“任务看板与角色自动化”的 [Multica](https://github.com/multica-ai/multica)、以及聚焦“注意力泳道与 PR 自动闭环”的 [Agent-Orchestrator](https://github.com/OrchestratorInc/agent-orchestrator) 相比，Agent Studio 当前呈现典型的**“底座极硬、上层仍是运维控制台”**特征：

| 维度 | Agent Studio 现状 | 标杆参照 | 当前核心痛点 |
| --- | --- | --- | --- |
| **任务与注意力视图** | `workspaces / hosts / profiles / runs` 4-Tab 平铺列表，每 3 秒轮询全量 RPC（[client.js](../packages/dsh-agent-studio/client/client.js)） | T3 Code（Thread Inbox）、Agent-Orchestrator（Working / Needs you / In review / Merge 泳道 + SSE/CDC） | 并发 5～15 个任务时，审批请求淹没在平铺 Run 列表与多会话间，缺少跨工作区全局待审批提醒与实时刷新 |
| **同仓库并发隔离** | `Environment` 绑定固定 `remote_root`（`I1` 唯一约束），无内建任务级分支/Worktree 管理 | T3 Code（每线程自动 Worktree + 基线选择 + 收尾清理）、Multica（`.multica/worktree.toml` 声明式初始化） | 同一仓库并行派发多个 Agent 需人工准备多目录或手动执行 `git worktree`，收尾清理繁琐 |
| **总控异步编排** | 层 2 提供 `studio_agent_dispatch` / `studio_agent_control` / `studio_agent_list`（[orchestrator-tools.mjs](../packages/dsh-agent-studio/cli/orchestrator-tools.mjs)），但无事件唤醒 | T3 Code（`delegate_task` 自动唤醒 + 父子层级）、Multica（Squads 角色模板 + Verifier 审核层） | 总控派发子 Run 后必须轮询状态；UI 无法直观查看“总控 → 并行子 Run”的父子归属树 |
| **交付与 CI 闭环** | 止步于侧栏 Git commit / push 与 `AgentRun` 退出 | Agent-Orchestrator（PR / CI 失败 / Review Comment 自动回流修复）、T3 Code（Diff / PR 追踪 / `watch_pull_request`） | 提 PR 后盯 CI 失败、拉评审意见、触发二次修复仍需人工来回粘贴上下文 |
| **沙箱 Web 应用预览** | `--network none` 沙箱内本地端口无受控预览通道 | T3 Code（`preview_*`）、Agent-Orchestrator（本地 App Preview） | 在强隔离沙箱中开发前端或 Web 服务时，无法在浏览器直接预览 `127.0.0.1:<port>` |
| **无人值守与定时触发** | 仅支持人或会话手动触发 | Multica（Autopilots：Cron + Webhook）、T3 Code（`schedule_task`） | 无法配置定期巡检、依赖更新或仓库事件驱动的沙箱任务 |
| **离桌移动端审批** | 首期刻意延后（见 [KERNEL.md](../KERNEL.md) 非目标说明） | Agent-Orchestrator（iOS/Android 扫码伴侣 + 推送审批） | 长任务触发权限审批时，离桌无法第一时间收到通知并裁决 |
| **CLI 后端广度** | 5 个深度适配枚举后端（`dsh` / `claude-code` / `codex` / `agy` / `opencode`） | Agent-Orchestrator（35+ Harness）、Multica（10+ CLI） | 接入新的 Coding CLI 需要同步改 Go 与 Node 多处硬编码 |

### 1.3 演进原则与明确不做

所有改进必须同时满足以下红线：

1. **绝不削弱 `I10` 安全隔离**：不取消沙箱 `--network none`，不将任何上游代理账密、LLM/Git/MCP 真实凭据送入容器，不将宿主机父仓 `.git` 目录直接读写暴露给沙箱。
2. **坚持零 Core Fork（`N4`）**：控制面全部能力继续通过 `dsh` 官方插件接口、HTTP 路由、UI Slots 与 `studio_*` 工具实现；若个别能力（如主动唤醒空闲 `dsh` 会话）受限于 `dsh` 扩展点，先以兼容降级方案落地并同步向上游提交扩展点需求。
3. **坚持单所有者受控基础设施定位**：不引入多租户团队 SaaS、组织计费或重做独立 Electron 桌面壳；不做静默跨主机迁移。
4. **演进增量可回滚**：所有新增 `daemon_rpc`、`owner_rpc`、`sqlite_schema` 遵循 [KERNEL.md](../KERNEL.md) K9 “只增不改 / 版本化迁移”兼容契约，不破坏现有离线 CI、零 SSH E2E 与工作区时延基准。

---

## 2. 总体演进路线（Phase A / B / C）

| 阶段 | 优先级 | 编号 | 能力主题 | 对标价值 | 对 `kernel.yaml` 影响 |
| --- | --- | --- | --- | --- | --- |
| **Phase A** | **P0** | **M1** | 实时事件推送（SSE）+ 注意力驱动的 Runs 收件箱 | 消除 3s 轮询延迟，秒级定位待审批/阻塞任务 | 纯实现增强（仅增只读 SSE 通道与 UI 视图） |
| **Phase A** | **P0** | **M2** | 任务级 Git 隔离副本与 Worktree 生命周期 | 单仓库零摩擦并发跑多个 Agent 并一键收尾 | 需小幅修订（`Environment` 可选派生元数据 + `daemon_rpc` 增量方法） |
| **Phase A** | **P0** | **M3** | 总控委派事件唤醒与父子 Run 追踪树 | 消除总控轮询，清晰可视化并行派发层级 | 需小幅修订（`AgentRun` 可选父关联字段 + `owner_rpc` 增量事件/等待接口） |
| **Phase B** | **P1** | **M4** | PR / CI / Review Comment 自动反应循环（Reactions） | 打通“编码 → 提 PR → 盯 CI / 修评审 → 可合并”闭环 | 需评审新增对象/动作（如 `ReactionRule` 或扩展总控编排契约） |
| **Phase B** | **P1** | **M5** | 零打洞沙箱端口预览隧道（Reverse WS HTTP Proxy） | 不打破 `--network none` 预览沙箱内 Web 应用 | 需小幅修订（`daemon_rpc` 新增隧道方法 + 独立安全约束） |
| **Phase B** | **P1** | **M6** | 轻量 Autopilot（定时 / Webhook）+ Coder/Verifier 模板 | 将“编码 + 独立只读评审”与定期巡检产品化 | 需评审新增持久化调度实体与自动化触发约束 |
| **Phase C** | **P2** | **M7** | 移动端随身审批（WebPush PWA + IM 交互卡片） | 补齐二期离桌审批体验，避免重造原生 App | 需显式更新 [kernel.yaml](../kernel.yaml) 非目标中“延后移动审批”的阶段边界 |
| **Phase C** | **P2** | **M8** | 声明式外部 CLI Harness 描述符 | 在保留 5 大深度后端基础上低成本扩展新 CLI | 需评估 `AgentBackend` 枚举与 `Profile` 校验扩展方式 |

---

## 3. 详细方案设计

### Phase A（P0）：日常并发体验跃迁

#### M1：实时事件推送（SSE）+ 注意力驱动的 Runs 收件箱

- **现状问题**：
  - 管理面板在 [client.js](../packages/dsh-agent-studio/client/client.js) 中以 `POLL_MS = 3000` 定时并发拉取 `host.list`、`workspace.list`、`profile.list`、`agent.list`、`profile.check`、`egress.status`。
  - [runs-tab.mjs](../packages/dsh-agent-studio/client/runs-tab.mjs) 虽然已具备单调 `seq` 增量补播、未确认输入状态机与结构化审批卡片，但列表本身没有按“是否需要人介入”分桶，且在普通 `dsh` 对话页面无法看到其他主机/沙箱是否有挂起审批。
- **目标体验**：
  - 面板与全局红点在审批到达、Run 完成或主机失联后 **< 500ms** 实时更新；断网或服务重启时自动带游标重连，不可用时退回安全轮询。
  - `Runs` 页签默认以**注意力泳道/分组**呈现：`待我处理（待审批 / 输入未确认 / 报错）` → `运行中` → `已完成待验收` → `已中断 / 已归档`，支持按主机、工作区、父会话过滤，以及“一键跳回对应 `dsh` 会话”和“标记已阅”。
  - 在 `dsh` 官方 UI Slots（`sidebar.panellist` 图标角标及 `conversation.input.dock` 轻量提示条）聚合展示全局待审批数量；用户手动授权后支持浏览器桌面通知（Notification API）。
- **技术落点**：
  - **控制面事件总线**：在 [plugin.mjs](../packages/dsh-agent-studio/plugin.mjs) 挂载仅 owner 可访问的 `GET /agent-studio-events`（Server-Sent Events），订阅 `AgentRunCoordinator`（[agent-run.mjs](../packages/dsh-agent-studio/router/agent-run.mjs)）、`WorkspaceProvider`、`HostProvider` 与 `DaemonHub` 的状态变更，发送轻量事件包（`event_id`、`topic`、`resource_id`、`summary`），附带 25s 心跳与有界环形重放缓冲支持 `Last-Event-ID`。
  - **前端订阅层**：浏览器在面板外也维护单例轻连接（页面隐藏时降低频率或按 `visibilitychange` 同步），401/403 立即断开并清空状态，延续 `SessionEnvironment` 的 fail-closed 纪律。
  - **渐进降级**：若反向代理缓冲 SSE 或连接失败，客户端自动回退既有 3s 轮询并显示降级提示。
- **安全护栏**：严格复用 `I5` owner 认证；事件载荷只携带状态摘要与已脱敏审批预览，绝不推送密文值、宿主路径泄漏或原始环境变量。
- **验收标准**：审批产生到 UI 角标亮起端到端时延 `< 500ms`；模拟 SSE 断流后自动重连且不丢待审批计数；401 后立即停止重连并清空未授权缓存。

---

#### M2：任务级 Git 隔离副本与 Worktree 生命周期

- **现状问题**：
  - 当前每次并行开发同一仓库的不同分支，用户必须在宿主机手工准备多个目录并分别注册为 `Environment`，完成合并后再手动清理目录与沙箱。
- **目标体验**：
  - 在「创建工作区」或总控派发任务时，可基于已有仓库一键选择**“创建隔离分支工作副本”**（指定 `base_ref`、自动或自定义 `branch` 名、是否自动应用仓库声明式初始化脚本）。
  - 任务结束后提供**一键收尾（Settle）**：展示相对基线分支的提交/文件摘要、一键推送或清理；移除环境时按托管标记自动安全清理该派生副本，绝不误删源仓库。
- **关键架构与安全设计（沙箱与裸机分治）**：
  - 标准 `git worktree add` 会在派生目录写入 `.git` 指针文件，指向源仓库的 `.git/worktrees/<name>`。**如果直接把标准 Worktree 挂载进 `--network none` Docker 沙箱，会触发两难陷阱**：不挂载源仓 `.git` 则容器内所有 `git` 命令不可用；把源仓 `.git` 读写挂载进容器则沙箱内 Agent 可修改源仓 `hooks` / `config` / 其他分支 refs，直接击穿沙箱隔离边界。
  - 因此必须按 `EnvironmentKind` 严格区分隔离实现：
    1. **Docker 沙箱（`kind = sandbox`，默认推荐）**：由 Go `Host Daemon` 在宿主机托管目录（`~/.agent-studio/worktrees/<env-id>`）执行**独立自包含本地克隆**（`git clone --local --no-hardlinks --branch <base>`，或使用只读共享对象目录方案并确保容器内 `.git` 完全可写且与源仓 `hooks`/`config`/`refs` 物理隔离），仅把派生副本作为 `/workspace` 挂载入容器。容器内 `git status/commit/diff/push` 完全原生工作，且无法触碰源仓任何文件。
    2. **主机裸机（`kind = host`）**：本身已明标不隔离，直接使用原生 `git worktree add` 共享对象库，兼顾大仓库零复制开销。
- **技术落点**：
  - **Daemon RPC 增量（[daemon-rpc.v1.json](../daemon/proto/daemon-rpc.v1.json)）**：新增 `worktree.create`、`worktree.status`、`worktree.remove`；严格校验源目录是合法 Git 仓库、校验分支名与 ref（`git check-ref-format`，禁止 `-` 开头参数注入）、拒绝路径穿越与受保护根目录（复用现有 `#169` `sandbox_root_guard` 逻辑）。
  - **仓库初始化钩子**：可选读取源仓声明的 `.agent-studio/worktree.json`（仅允许白名单声明：缓存目录映射、创建后在目标环境/沙箱内运行的依赖准备命令），**严禁在宿主机特权上下文静默执行仓库内任意脚本**——沙箱模式的初始化命令只能在已创建好的 `--network none` 容器内（受 `EgressGateway` 规则约束）执行。
  - **控制面与存储**：`Environment` 增加可选派生元数据（`parent_repo_root`、`base_ref`、`branch`、`isolation_mode`、`managed_worktree`），其 `remote_root` 仍为独立绝对路径，完全兼容 `I1`、`I3`、`I4` 与现有侧栏/Git 路由。
- **验收标准**：对同一仓库并发拉起 3 个沙箱，分别提交不同分支且互不干扰；确认容器内修改 `.git/hooks` 不会影响宿主机源仓；移除派生环境后自动清理容器与托管工作副本并保留源仓完好，同时持久化删除墓碑（`I3`）。

---

#### M3：总控委派事件唤醒与父子 Run 追踪树

- **现状问题**：
  - 中央总控 Agent 调用 `studio_agent_dispatch` 启动多个远端沙箱任务后，必须反复调用 `studio_agent_list` / `studio_agent_control(attach)` 轮询进度，既浪费 Token 也拉高响应延迟；UI 中所有 `AgentRun` 扁平混排，难以区分哪些是同一总控会话派发的子任务。
- **目标体验**：
  - 总控派发子 Run 时可声明归属关系与订阅事件（如 `approval_request`、`exited`）；子 Run 结束或阻塞在审批时，控制面主动汇总结构化结果（退出码、最后输出摘要、待审批详情、改动文件统计）并唤醒/通知总控或直接推送到人类收件箱。
  - 在 `Runs` 收件箱中，同一 `parent_session_id` 派发的子 Run 可按树状分组折叠展示（例如 `总控会话 #12：2 运行中 · 1 待审批 · 1 已完成`）。
- **技术落点**：
  - **关联元数据**：`dispatchAgentRun`（[agent-run.mjs](../packages/dsh-agent-studio/router/agent-run.mjs)）与 `studio_agent_dispatch`（[orchestrator-tools.mjs](../packages/dsh-agent-studio/cli/orchestrator-tools.mjs)）增加可选参数 `parent_session_id`、`parent_run_id`、`label`、`notify_on`。
  - **唤醒机制（双轨兼容 `N4`）**：
    - **近期立即可用（无上游依赖）**：新增 `studio_agent_wait(run_ids, timeout_ms, events)` 阻塞聚合等待工具，底层直接监听 `AgentRunCoordinator.subscribe(...)`，任一子 Run 触发 `approval_request` 或 `exited` 立即返回结构化事件，彻底替代高频轮询。
    - **理想形态（依赖 `dsh` 官方扩展点核验）**：若 `dsh` 提供受控会话消息注入 / 异步唤醒 API，则在子 Run 状态跃迁时按 `(run_id, seq)` 幂等向父会话投递系统通知并自动触发下一轮编排（带并发锁与防唤醒风暴限流）。
- **安全护栏**：延续 [orchestrator-tools.mjs](../packages/dsh-agent-studio/cli/orchestrator-tools.mjs) 的隔离守卫——工作区/沙箱子会话内绝对禁止反向调用 `studio_*` 总控工具（`forbidden-in-workspace-session`），避免递归失控派发。
- **验收标准**：总控并发派发 3 个跨主机沙箱 Run，`studio_agent_wait` 在首个子 Run 触发审批或结束时 200ms 内返回；UI 父子分组实时更新且断线重连后归属关系不丢失。

---

### Phase B（P1）：交付闭环与安全自动化

#### M4：PR / CI / Review Comment 自动反应循环（Reactions）

- **现状问题**：
  - Agent 写完代码并 `git push` 后，开发流程中最耗精力的“创建 PR → 等 CI → 看失败日志 → 修 Review 意见 → 再推”仍全部依赖人工在浏览器与终端间来回切换。
- **目标体验**：
  - 工作区或任务单关联 PR（支持 GitHub 与自建 GitLab）后，控制面实时追踪 PR 状态、Check Runs 与未解决评审评论。
  - 用户可按任务显式开启 **Reaction 自动修复模式**（如 `on_ci_failed`、`on_review_comment`）：CI 失败或白名单评审人提出修改意见时，自动收集脱敏失败摘要并唤醒所属 `AgentRun` 修复推送；全部检查通过且无未解决评审时，在收件箱自动推进到 **Ready to merge** 等待人最终确认合并。
- **技术落点**：
  - **零密钥外泄调用**：PR/CI API 请求完全在中央控制面发起，直接解析中央 `dsh` 凭据库中的 `AGENT_STUDIO_*` GitHub/GitLab Token（与外置 `EgressGateway` `/_git/<host>` 复用同一凭据体系，Token 仍永不进沙箱）。
  - **控制面状态机与预算闸门**：按 `(repo, pr_number, head_sha)` 记录已处理的检查失败与评论 ID，内置严格上限：`max_auto_rounds`（默认 3）、冷却窗口、单轮超时与人工一键暂停。
  - **新增总控工具**：`studio_pr_bind`、`studio_pr_status`、`studio_pr_watch`（或并入 Reaction 策略配置）。
- **安全护栏（关键：防 Prompt Injection）**：
  - **仅信任白名单作者**：只响应 PR 所有者、明确配置的仓库维护者或指定代码审查机器人（如 CI checks 日志）的反馈，忽略公开仓库陌生人评论，防止外部评论向沙箱 Agent 注入恶意指令。
  - **绝不默认自动合并**：Reaction 引擎负责把 PR 推到“绿灯可合并”，最终 `merge` 操作默认留给人类确认；高危命令审批依然走现有 `approval_request` 闸门。

---

#### M5：零打洞沙箱端口预览隧道（Reverse WS HTTP Proxy）

- **现状问题**：
  - `--network none` 保证了极强隔离，但也导致沙箱内启动的 Vite / Next.js / FastAPI 等本地开发服务无法从中央浏览器访问，削弱了全栈与前端开发体验。
- **目标体验**：
  - 用户或 Agent 在工作区面板声明“预览端口 `127.0.0.1:3000`”，控制面生成临时受控预览链接，一键在浏览器打开正在沙箱内运行的 Web 应用（支持 HTTP 与热更新 WebSocket），停止环境或超时后自动关闭隧道。
- **技术落点**：
  - **复用现有零打洞链路**：容器内已有 PID 1 `agent-studio-daemon uds-bridge` 通过宿主机只读 UDS 与容器外 Go `Host Daemon` 通信。新增受控反向数据流（宿主机 Daemon → 容器 `uds-bridge` → 容器 `127.0.0.1:<port>`），再复用主机的反向 WebSocket 隧道回传中央控制面（或按需复用多路复用流），全程**不给容器分配任何网卡、不暴露宿主机监听端口**。
  - **Daemon RPC 增量**：新增 `preview.open(env_id, port, ttl_sec)`、`preview.close(preview_id)`、`preview.list(env_id)`。
- **安全护栏（关键：防同源 XSS 窃取中央 `dsh` 登录态）**：
  - **严格禁止与中央 `dsh` 管理面同源运行沙箱页面**：沙箱内运行的页面属于不可信前端代码，若直接挂在中央 `dsh` 同一 Origin（相同 host:port）的子路径下，页面脚本可能同源访问 `/agent-studio-rpc/*` 或窃取 `dsh` 登录态。
  - 因此设计必须强制采用**源隔离方案**（在评审阶段二选一拍板）：
    - **方案 5A（推荐）**：中央插件按需绑定**独立回环/监听端口**或**独立通配子域**（如 `preview-<token>.studio.example.com`），配合一次性短生命周期预览鉴权 Cookie（`HttpOnly; SameSite=Lax; Path=/`），与主 `dsh` Origin 完全物理隔离；
    - **方案 5B（受限回退）**：在仅单端口反代环境下，强制通过 `sandbox="allow-scripts allow-forms"`（**严禁** `allow-same-origin`）独立沙箱页渲染静态预览，并禁用同源 Cookie 携带。
  - 仅允许转发容器内回环 `127.0.0.1:<port>`（拒绝任意目标 IP/域名，杜绝变为通用内网穿透跳板）；默认 30 分钟空闲自动回收，限制并发流数量与带宽速率。

---

#### M6：轻量 Autopilot（定时 / Webhook）与 Coder+Verifier 派发模板

- **现状问题**：
  - 定期安全巡检、依赖升级、每日测试回归以及“写代码 → 独立只读评审 → 修复”这类高频多步流程目前全靠人工重复发起。
- **目标体验**：
  - **声明式工作流模板（Templates）**：内置并支持自定义多角色模板，首选落地 **Coder + Verifier 两段式模板**：
    1. 阶段 1（`coder`）：在可写沙箱（配合 M2 隔离分支）完成实现与自测；
    2. 阶段 2（`verifier`）：自动拉起独立只读视角（可指定不同模型/后端，如 Claude 编码 + Codex 审查）核对 Diff、测试与 `kernel.yaml` 对齐，输出结构化发现；
    3. 阶段 3（可选）：若有阻断级发现，自动打回 `coder` 修正（受 `max_rounds` 上限约束），通过后进入人工验收收件箱。
  - **轻量 Autopilot**：支持按 Cron 表达式或受控 Webhook（GitHub/GitLab Push / Issue / Label 事件）自动触发指定 Profile + 仓库 + 模板任务。
- **技术落点**：
  - 控制面 SQLite 新增版本化表（`autopilots`、`autopilot_runs`），复用现有 `AgentRunCoordinator` 与 `WorkspaceProvider` 执行，无需引入外部消息队列或独立调度集群。
  - Webhook 入口强制校验签名（HMAC-SHA256）、时间戳防重放、按规则限流与并发数上限（默认 `max_concurrency = 1`）。
- **安全护栏**：所有自动触发任务严格以单所有者 `principal_id` 审计落库（`I5`）；破坏性动作与对外推送仍服从审批策略，防止无人值守误操作。

---

### Phase C（P2）：离桌控制与生态延展

#### M7：移动端随身审批（WebPush PWA + IM 交互卡片）

- **定位衔接**：[KERNEL.md](../KERNEL.md) 已明确“手机端查看审批与推送通知不在首期范围，延后至后续里程碑”。待 Phase A/B 成熟进入二期时，无需像 Agent-Orchestrator 那样维护独立 iOS/Android 原生 App，可用极低维护成本拿到核心离桌体验：
  1. **事件出口插件化**：在 M1 事件总线上暴露统一的审批通知适配接口（`approval_request`、`run_failed`、`run_ready_to_merge`）。
  2. **PWA + WebPush**：为现有 Web 控制面板补充窄屏移动审批视图（仅聚焦“待审批队列 + 日志摘录 + 允许/拒绝/回复一句”），通过标准 WebPush 推送到手机浏览器。
  3. **可选 IM Bot / Webhook 交互卡片**：支持对接企业微信、飞书、Slack 或 Telegram，回调请求强制校验签名与一次性 `nonce`，复用 `controlAgentRun` 的幂等 `op_id` 防止网络重试重复裁决。

#### M8：声明式外部 CLI Harness 扩展描述

- **定位衔接**：继续保持 `dsh`、`claude-code`、`codex`、`agy`、`opencode` 5 个核心后端的深度协议投影与实时切模型体验（`switchSessionModel`），同时在 `Profile` 中提供可选的声明式外部 Harness 规范（启动命令、非交互/流式输出格式适配器、状态目录路径、协议映射声明），允许用户无需改 Go/Node 源码即可将其他兼容 CLI 纳入托管沙箱运行，且依然严格受限于 `I10` 零密钥入容器与 `EgressGateway` 代理路由。

---

## 4. 内核影响评估与待评审决策点

在进入实施前，建议评审团队重点确认以下 5 项决策（均为设计取舍，确认后再同步更新 [kernel.yaml](../kernel.yaml)）：

| 编号 | 决策主题 | 备选方案 | 建议倾向 | 原因说明 |
| --- | --- | --- | --- | --- |
| **D1** | **Phase A 首期范围** | A：M1 + M2 + M3 一起推进；B：先落 M1（SSE + 收件箱），再分 PR 落 M2、M3 | **B（分阶段小 PR）** | M1 几乎不碰 `kernel.yaml` 与 Go Daemon，最快见效且回归面最小；M2/M3 随后独立评审落地 |
| **D2** | **M2 沙箱 Worktree 隔离方式** | A：沙箱用自包含独立本地克隆（裸机用原生 `git worktree`）；B：沙箱也挂载宿主机父仓 `.git` | **A（强推荐）** | 彻底避免沙箱内 Agent 经 `.git/hooks` 或 `config` 逃逸污染宿主机源仓库，守住 `I10` 边界 |
| **D3** | **M3 总控唤醒实现路径** | A：先落 `studio_agent_wait` 长连接等待工具 + 面板树视图，同时评估 `dsh` 会话注入扩展点；B：等待 `dsh` 上游新增会话唤醒接口后再做 | **A** | 不阻塞当前交付，同时坚持 `N4` 零 core fork 原则 |
| **D4** | **M5 沙箱预览域隔离策略** | A：独立端口 / 独立通配子域 Origin 隔离；B：仅单端口反代 + 无 `allow-same-origin` 受限 iframe | **A 为首选，B 作受限降级** | 杜绝不可信沙箱前端代码与中央 `dsh` 同源执行导致窃取登录态或调 owner RPC |
| **D5** | **M4 PR/CI 反应循环平台支持** | A：首版仅支持 GitHub；B：从一开始用统一抽象同时支持 GitHub 与自建 GitLab | **B** | 与我们现有 `Profile.plugins`（原生支持 GitHub 与自建 GitLab）保持同一产品心智 |

---

## 5. 分阶段验证门槛与风险控制

无论未来实施哪一阶段，每个 PR 均须守住既有质量基线并补充对应自动化验证：

1. **既有基线零退化**：
   - `scripts/ci/run-offline.sh`（文档校验、Python 单测、Go `-race` + `linux/amd64` & `linux/arm64` 静态构建、内核对齐检查 `check_alignment.py`、全量 Node 单元与集成测试）全绿；
   - `node daemon/sandbox/verify-zero-ssh.mjs`（零 SSH / 零 Node 反向 WebSocket E2E）与 `scripts/bench/workspace-latency.mjs --check-round-trips`（工作区往返时延天花板）全绿；
   - `node daemon/sandbox/verify-docker-sandbox.mjs` 验证 `I10` 零明文密钥落盘与默认拒绝出网规则不退化。
2. **新增阶段专属回归**：
   - **M1**：SSE 断流重连、401 清态、高并发审批到达排序与浏览器桌面通知降级单测 + Playwright 面板验收；
   - **M2**：同仓 3 并发沙箱提交隔离、`unsafe-sandbox-root` 防逃逸、容器内篡改 `.git/hooks` 不影响宿主机源仓、异常中断后孤儿 Worktree 对账清理；
   - **M3**：`studio_agent_wait` 多 Run 竞态唤醒、子会话调用 `studio_*` 持续拒绝、断线重连后父子关系保留；
   - **M4 / M5 / M6**：非白名单 PR 评论防 Prompt Injection 阻断测试、预览隧道跨 Origin 隔离与回环外地址拒绝测试、Webhook 伪造签名与并发上限压测。
