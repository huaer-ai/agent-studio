# 系统地图：agent-studio

> **由 `kernel.yaml` 生成（内核元模型 v2 · 系统地图），不要手改。** 改地图就改 `kernel.yaml`，再运行 `python3 .kernel-map/bin/kernel_model.py render --write`。
> **面向个人的三层业务架构 Agent 工作台（运行时维持单 SQLite bindings.sqlite、单 DSH 插件与单面板）：业务 Layer 1 常驻个人助手（dsh-schedule 管定时巡检、无工具 dsh-auxiliary-model 管外部高频事件只读分诊、受控 followup 管跨会话推进，Studio 补齐长期记忆、注意力压缩与安全隔离）；业务 Layer 2 分离异步通用编排运行壳（确定性 op_id 重启续跑 + 纯声明式零 eval 外部 Playbook 配置包 + 出厂默认通用编排，不写死行业流程）；业务 Layer 3 跨订阅安全执行底座（中央 dsh 控制面与唯一薄 DSH 0.4 适配缝、Project 归属与全栈 BudgetLedger、静态 Go Host Daemon、--network none 沙箱与容器外 Egress Gateway、PR 反应、零打洞预览、:ro Verifier 与移动端审批）。**
> **刻意不做：** 不在每台执行主机部署完整 dsh 再聚合；不 fork 或魔改 dsh 核心源码（全插件化可随上游升级）；不在沙箱容器内塞 sshd，也不要求执行主机安装 Node/Python（统一零依赖静态 Go Host Daemon）；不把上游代理账密、分流规则或模型/Git/远程 MCP 真密文放进沙箱容器，禁止绕过外置网关直连外网或未放行私网；不做本地镜像同步式远程开发、code-server 或逐环境 IDE；不做 ProfileVersion 多版本表、多租户或静默跨主机迁移；不在移动端内置 PRoot/Node/Docker 本地执行引擎或落盘上游模型/Git/MCP 密文（允许提供直连用户自有控制面的纯原生瘦客户端，且保留认证 WebPush PWA 与受控 IM 卡片）；不把特定垂直行业（App 研发、游戏制作、短视频等）的角色与流程写死进 Studio 内核；Layer 2 仅装载纯声明式、零 eval、权限只减不增的外部 Playbook 配置包（出厂仅带 1 个默认通用编排；行业自定义代码走沙箱 M8/MCP 或独立上游 DSH 插件，绝不向中控进程加载第三方 JS 代码）；不重造 DSH 0.4 已原生提供的定时巡检（dsh-schedule）、跨会话底座（sessionController）、目标循环（dsh-goal）、共享任务板（dsh-agent-team）与辅助模型（dsh-auxiliary-model）；不把 dsh-schedule（60s 节流/单飞锁）误作高频外部事件总线，也不无 ACL 全局放开 session_send_message；不为业务三层而拆多 SQLite 库或割裂的多套 DSH 插件与 Web 面板（维持单库 bindings.sqlite 事务一致性与单面板；内核文档可按 24 KB / 80 元素上限独立演进拆分）
> **怎么读：** 先读这一页，再读你要改的那个系统目录里的 KERNEL.md；系统之间只经下面的契约来往，不直接引用对方的代码（exports 除外）。

## 1. 系统

| 系统 | 管什么 | 目录 | 负责 | exports | 元素 | 错误 | 缺口 | 提示 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `daemon` | 执行端零依赖静态 Go Host Daemon（linux/amd64 & linux/arm64）、容器外 Egress Gateway、--network none Docker 沙箱、机械 :ro Verifier 挂载与反向 preview.sock 隧道 | `daemon/` | runtime | `daemon/proto/` | 40 | 0 | 0 | 3 |
| `control_plane` | 业务 Layer 3 中央控制面核心与唯一薄 DSH 0.4 适配缝（单库 bindings.sqlite、Project 归属与全栈 BudgetLedger、透明路由 5 后端 + M8 Harness、dsh-schedule/dsh-auxiliary-model/sessionController/llm-stream 桥接、唯一桌面面板与 CLI/MCP 入口） | `packages/dsh-agent-studio/` | owner | `packages/dsh-agent-studio/ext-sdk.mjs`、`packages/dsh-agent-studio/ext-test-sdk.mjs` | 80 | 0 | 0 | 7 |
| `extensions` | 纯 Node 零 DSH 依赖交付与执行扩展引擎（N1）：M4 PR 自动反应、M5 零打洞预览代理、M6 Autopilot 熔断与 :ro Verifier、M7 移动 PWA/WebPush 与 IM 审批 | `packages/agent-studio-extensions/` | owner | `packages/agent-studio-extensions/schema.mjs`、`packages/agent-studio-extensions/index.mjs` | 76 | 0 | 0 | 14 |
| `assistant` | 纯 Node 零 DSH 依赖业务 L1/L2 核心（N1，按 Q13 拆分内核文档、零拆库零拆插件）：业务 Layer 1 常驻个人助手（长期记忆、无工具只读分诊、零进程过夜检查点、跨工作区目标任务）+ 业务 Layer 2 声明式零 eval Playbook 与确定性 op_id 分离异步编排引擎 | `packages/agent-studio-assistant/` | owner | `packages/agent-studio-assistant/schema.mjs`、`packages/agent-studio-assistant/index.mjs` | 52 | 0 | 0 | 10 |
| `android` | 纯原生 Android 瘦客户端（Kotlin + Jetpack Compose Material 3，按 Q22 引入）：扫码配对与多控制台 Keystore 加密仓、常驻前台 SSE 通知栏一键幂等审批与生物识别门禁、四视图工作台（收件箱/看板/Muse 多模态语音图文助手/工作区 Diff·终端·端口预览），零本地执行引擎与零上游密文落盘 | `apps/android/` | owner | — | 35 | 0 | 0 | 10 |

## 2. 系统之间

实线：同步调用（调用方 → 提供方，标契约）；虚线：事件（发出方 → 订阅方）。

```mermaid
flowchart LR
  n0["daemon"]
  n1["control_plane"]
  n2["extensions"]
  n3["assistant"]
  n4["android"]
  n1 -->|"daemon_rpc"| n0
  n1 -->|"extensions_api"| n2
  n1 -->|"assistant_api"| n3
  n2 -->|"daemon_rpc"| n0
  n2 -->|"preview_ws"| n0
  n2 -->|"assistant_api"| n3
  n1 -.->|"lifecycle_events"| n2
  n4 -->|"owner_rpc"| n1
  n1 -.->|"owner_events"| n4
```

## 3. 跨系统的契约

| 提供方 | 契约 | 形式 | 兼容 | 使用方 |
| --- | --- | --- | --- | --- |
| `daemon` | `daemon_rpc` | rpc | versioned | control_plane（调用）、extensions（调用） |
| `extensions` | `extensions_api` | lib | additive | control_plane（调用） |
| `assistant` | `assistant_api` | lib | additive | control_plane（调用）、extensions（调用） |
| `daemon` | `preview_ws` | rpc | additive | extensions（调用） |
| `control_plane` | `lifecycle_events` | event | additive | extensions（订阅） |
| `control_plane` | `owner_rpc` | rpc | additive | android（调用） |
| `control_plane` | `owner_events` | event | additive | android（订阅） |

## 4. 地图的发现

_（无）_

## 5. 决定

### 待决问题

_（无）_

### 已做的决定

| 编号 | 问题 | 选择 | 理由 | 影响 | 日期 |
| --- | --- | --- | --- | --- | --- |
| Q1 | 强隔离沙箱的网络与出网凭据边界？ | B：--network none + 容器外 Egress Gateway UDS + 零模型/Git/MCP/代理密钥入容器（显式限定例外：仅目标可写 agy 容器允许只读单挂宿主私有目录的短效 Antigravity OAuth 令牌，严禁挂入非 agy 与 :ro Verifier） | 物理阻断绕过分流代理与容器内偷读真密钥，同时为 agy CLI 订阅鉴权定义最小可审计的短效单容器只读边界 | — | — |
| Q2 | 环境移除后重启中央控制面如何处理旧会话？ | B：持久化移除墓碑跨重启 fail-closed | 防止重启后旧会话误回退到中央空锚点 | — | — |
| Q3 | 启动时发现外部删容器或孤儿容器如何处理？ | B：按 owner/environment/generation 标签启动对账补偿 | 保证宿主事实与控制面状态严格一致 | — | — |
| Q4 | 文件写冲突语义如何选择？ | B：交互编辑强 CAS、批量上传显式原子覆写 | 防止编辑器静默覆盖同时兼顾批量上传体验 | — | — |
| Q5 | 历史 v0.4 数据表如何处理？ | C：向前迁移并解耦旧 v0.4 表 | 避免旧架构死代码拖累核心不变量 | — | — |
| Q9 | Profile 是否保留多版本历史与回滚表？ | A：单版本 Profile 直接更新同步 | 消除过度设计并保持改档案即刻同步重连生效 | — | — |
| Q11 | 多架构沙箱镜像与 Go Host Daemon 的分发范围？ | B：同时支持 linux/amd64 与 linux/arm64 静态产物 | 兼容异构 Linux x86 与 ARM64 执行主机池 | — | — |
| Q12 | 执行主机接入的主传输方式？ | B：反向 WebSocket 外连为主（零 SSH/零 Node）+ OpenSSH 可选回退 | 穿透 NAT/防火墙并做到一行 curl\|bash 零依赖纳管 | — | — |
| Q13 | 业务三层与工程运行边界、内核文件边界如何映射？ | A：运行与部署维持单 SQLite（bindings.sqlite）、单 DSH 插件与单面板；control_plane 持有唯一薄 DSH 0.4 适配缝，extensions 保持纯 Node 零 DSH 依赖（N1）；内核文档与运行部署解耦，后续随 L1/L2 建模逼近 24 KB / 80 元素上限时可独立拆内核文档而不拆库拆插件 | 同时保住单库 VACUUM INTO 原子热备份与外键级联（N2）、避免隐性双向依赖环（S7），又防止未来 L1/L2 元素撑爆 C18/C29 截断内核视图 | — | — |
| Q14 | 业务 Layer 1 个人助手如何复用 DSH 0.4 且避开其运行时陷阱？ | A：dsh-schedule 仅管用户定时提醒与周期巡检；外部高频突发事件（PR/CI/Webhook/Run 终态）走无工具 dsh-auxiliary-model（studio-triage 槽位，禁 studio:* 与贵模型静默回退）直接写结构化建议落库，不进主助手上下文；跨会话推进先修 dsh-llm-bridge-format 来源解析，再用带 Project 校验与 agent.followup() 队列语义的受控通道（禁全局无 ACL 放开 session_send_message）；Studio 自建长期记忆、注意力压缩与 IM/PWA | 避开 dsh-schedule 60s 节流/单飞锁丢事件、session_send_message 零 ACL 越权与 steer() 打断真人、以及 dsh-llm-bridge 跳过非 user 来源等 4 个源码级实测陷阱，同时零 fork 复用 DSH 0.4 | — | — |
| Q15 | 业务 Layer 2 通用编排壳、外部行业场景包与 M6 Autopilot 如何收敛与定界？ | A：Studio Layer 2 仅提供分离异步持久化通用编排引擎（start 即返 workflow_run_id、确定性 op_id、重启经 reconcileEnvironment 续接，统一收敛 sandbox_pipeline / sandbox_review_loop / Autopilot 执行核）+ 纯声明式、零 eval、权限只减不增（Project Profile 白名单交集）的外部 Playbook 配置包契约 + 1 个默认通用编排；M6 Autopilot 保留为后台 Webhook/Cron 熔断触发源与 dsh-schedule 交互提醒分责；行业自定义代码走沙箱内 M8/MCP 或独立上游 DSH 插件 | 杜绝第三方可执行代码进入持有全量凭据与主机 RPC 的中控进程（守住 I1/I2/I3/I10），消除同步 tool.execute 重启即死问题并统一 3 套重复编排核 | — | — |
| Q16 | Layer 1 接入外部事件与长期记忆后，如何机械守住安全边界与全栈成本上限？ | A：机械切分无工具只读分诊态（外部事件禁写记忆、禁跨项目发指令、禁入主助手历史）与人类驱动态，拆分 owner / assistant_action / assistant_triage / automation 角色边界（收回 orchestrator 越权）；引入 Project 与全栈唯一 BudgetLedger，经 llm/stream 同步抛 LlmError 硬熔断（禁 pre-step reject 吞消息与 finish error 死循环，补保守兜底单价禁 $0 漏计并加并发预扣），收口中控助手/Verifier/Autopilot/交互远端回合 | 彻底封堵外部事件间接注入投毒长期记忆与零审批跨项目横向劫持的致命三元组，修复现有 4 处预算漏口与默认模型 $0 计费盲区 | — | — |
| Q17 | 离桌与过夜场景下，短期高危审批与长周期人工决策如何解耦？ | A：保持短期高危审批 Nonce 与签名卡片/PWA 校验（I17），将过夜等待实现为零活进程、阶段边界持久化检查点（sleeping_awaiting_human 存 git ref / expected_head_sha / native_session_id 并释放进程与并发槽）；非审批晨间摘要严格走 I17 脱敏与最小载荷，晨醒复核快照与 BudgetLedger 后重新触发并签发新短期 Nonce | 适配非 ACP 后端启动即关 stdin 及 OAuth/看门狗/Egress 驱逐的机械事实，既守住短期防重放与零密文推送底线，又防止晨醒 TOCTOU 错跑 | — | — |
| Q18 | Round 7 架构治理收口（依赖环、Schema v20、不变量锚点与验收、编排核收敛与 v0.4 遗留清理）如何落地？ | A：① store 零反向导入 extensions 且所有 control_plane->extensions 经单一 cli/extensions-port.mjs 端口收口；② 升至 Schema v20 将 9 张 L1/L2/L3 表纳入正式迁移与 verifyBackup 并扩展 hosts.transport 为 ('ssh','daemon')；③ 19 条 I# 补 ::Symbol 锚点并实测化三套验收套件；④ sandbox_pipeline/sandbox_review_loop 接入 Layer 2 WorkflowEngine 持久化执行；⑤ 清理/归档 v0.4 遗留目录与死测试并从生产 Profile 排除测试夹具 | 彻底消除隐性循环、备份盲区与验收假绿，使定义态内核与运行态代码 100% 咬合 | — | — |
| Q19 | studio_assistant_tasks 正式入库与 Q13 业务 L1/L2 内核拆分如何落地？ | A：① SQLite 升至 Schema v21 正式迁移 studio_assistant_tasks 及双索引并纳入 verifyBackup 与 COUNTED；② 按 Q13 拆出第四子系统内核 assistant（packages/agent-studio-assistant/，纯 Node 零 DSH 依赖 N1），显式建模 L1（AssistantMemory/TriageItem/HumanCheckpoint/AssistantTask）与 L2（Playbook/WorkflowRun）及 I18–I21 与实测验收 E32–E38；③ 运行时维持单 SQLite bindings.sqlite、单 DSH 插件、单面板与单 control_plane 适配端口 cli/extensions-port.mjs，形成无环 DAG | 消除热备与迁移盲区，同时在不拆库不拆插件前提下解除 control_plane 80/80 与 extensions 74/80 视界上限并实现 L1/L2 100% 内核级契约与不变量守护 | — | — |
| Q20 | 内核保护区深度优化（Schema v22 复合索引、嵌套 SAVEPOINT 事务、Go ringbuf 环形队列、router/agent-run 拆解与 DDL 去重对齐）如何落地？ | A：① SQLite 升至 Schema v22 为 approval_nonces/audit_events/autopilot_runs/studio_triage_items/budget_ledger_entries 补齐 10 条复合二级索引；② Store.transaction() 用 SAVEPOINT 支持嵌套事务与局部回滚；③ Go ringbuf.Buffer 改 O(1) 环形数组 + O(log N) 二分 + 锁外 JSON 序列化并补齐 role_guard/attach Go 单测；④ router/agent-run.mjs 拆出 agent-run-reconcile.mjs 保持全锚点与 writes_in；⑤ control_plane 与 assistant 内部单真源复用 DDL、extensions-port 注册 Phase B 迁移并以 CI 结构比对测试杜绝跨包 DDL 漂移 | 消除热表全表扫描、嵌套事务崩溃、高吞吐事件流写锁抖动与 445/450 行贴边风险，同时严格遵守 KC-01/N1 单向无环边界 | — | — |
| Q21 | Kanban 任务看板与个人助手的 TaskStatus 回退与重开规则如何建模？ | A：TaskStatus 允许任意开放态回退到 todo（in_progress/waiting_human/blocked -> todo）以支持看板拖拽回退；允许仅 human owner 将 done -> todo\|in_progress、cancelled -> todo 重开并重新校验 200 条开放上限（assistant_action 仍将 done/cancelled 视为终态且不可直建终态）；因元模型规则不允许 terminal 列出存在出边的状态，TaskStatus.terminal 置空并在 I18 声明 owner-only 重开不变量 | 消除 Multica 看板左移/Muse 任务勾选重开与内核状态机定义冲突，同时守住 assistant_action 不可自重开或绕过 200 上限的安全边界（Q16） | — | — |
| Q22 | 移动端是否引入纯原生 Android 客户端及其安全/架构边界如何定义？ | A：修订原 non_goals[4] 并在本仓库 apps/android/ 登记第 5 子系统 android（纯 Kotlin + Jetpack Compose 瘦客户端，直接消费 control_plane 的 owner_rpc 与 owner_events）：严禁在手机内置 PRoot/Node/Docker 执行引擎或落盘上游模型/Git/MCP 密文；凭据仅存 Android Keystore EncryptedSharedPreferences、ScopedCookieJar 严格按 scheme+host+port 隔离、通知载荷强制脱敏且审批强制确定性 op_id + 生物识别门禁；同时新增 owner-only session.chat.{history,send,cancel} 桥接支持原生语音与图片多模态对话，并保留 PWA/IM 渠道 | 在完全守住零本地执行引擎、零密文上手机、零第三方中继（I1/I2/I3/I17/I22-I24）的前提下，以原生前台 SSE、通知栏审批、生物识别、CameraX+ZXing 离线扫码与原生语音/相册多模态补齐手机高频体验 | — | — |
| Q23 | 如何消除 Android 内核冻结悖论（ARCH-P0-2）、统一 I24 SHA-256 op_id 与零重定向传输，并校准遗留内核/状态机漂移？ | A：① 将 apps/android/kernel.yaml 的 android_data (kind: kernel) 收窄为 4 个纯安全原语（PairingParser / ConsoleStore / ApprovalOpId / StudioRpcClient），将 StudioModels 与 StudioRepository 下沉为 branch 模块 android_api；② 升级内核 ApprovalOpId 为真正 SHA-256 确定性 op_id（android:<40 hex>，approve->allow 归一化）并补齐密钥脱敏模式与 E40 测试；③ StudioRpcClient 禁用重定向（followRedirects=false, followSslRedirects=false）并兼容 30x+Set-Cookie 握手；④ ConsoleStore 补齐 Keystore/AEADBadTagException 损坏自愈；⑤ 对齐 SseConnectionMachine (IDLE/CONNECTING/LIVE/RECONNECTING/UNAUTHORIZED) 与 extensions/kernel.yaml 非目标文案 | 彻底消除冻结整个 DTO/Repository 导致的 6 路影子类网络层与 I24 op_id 分裂，同时封堵 30x 重定向令牌泄露与 Android 备份还原 Keystore 崩溃环 | — | — |
| Q24 | 如何加固 Android 内核原语 ConsoleStore 的 Keystore 主密钥损坏自愈与并发 RMW 原子性，以及 StudioRpcClient 的并发 401 刷新风暴？ | A：① ConsoleStore 在 Keystore/EncryptedSharedPreferences 损坏自愈时同步清理损坏的 SharedPreferences 文件与 AndroidKeyStore 主密钥别名（_androidx_security_master_key_）后再重建，并用 synchronized(stateLock) 串行化全部状态读-改-写；② StudioRpcClient 为每个规范化 origin 维护独立 Mutex 与单调 authEpoch，将首次冷启动握手与并发 401/403 刷新收敛为单飞（single-flight）重握，杜绝重复 clearHost/authenticate 竞态；③ 补齐 ConsoleStoreTest 与 StudioRpcClientTest 并发单飞验收测试 | 彻底消除系统备份还原后损坏主密钥导致的二次重建崩溃、并发写丢控制台档案以及并发 401 互清会话 Cookie 的认证风暴 | — | — |

## 6. 变更记录

| 日期 | 改了什么 | 为什么 | 受影响 |
| --- | --- | --- | --- |
| 2026-12-04 | 确立中央 dsh 控制面 + 静态 Go Host Daemon + 外置 Egress Gateway 架构并锁定 Q1–Q12 | 实现零密钥入容器、零魔改 dsh 核心与跨主机透明路由 | daemon, control_plane |
| 2026-12-19 | 完成 Phase A（M1–M3）、Phase B（M4 PR 反应 / M5 零打洞预览 / M6 Autopilot 与 :ro Verifier）与 Phase C（M7 移动端审批 PWA/IM），Schema 演进至 v18 | 补齐多机多沙箱并行编排、自动化与离桌随身审批闭环 | daemon, control_plane, extensions |
| 2026-12-19 | 将单文件 182 元素 / 107 KB 内核拆分为顶层系统地图 + daemon / control_plane / extensions 三子系统内核，清零 C18/C29 告警并保持单 SQLite 事务一致性 | 消除 AGENTS.md 24 KB 截断并确保每个子系统内核独立可读、跨系统仅经显式 exports 与契约协作 | daemon, control_plane, extensions |
| 2026-12-20 | v0.7 扩展 M8 声明式 ACP/CLI Harness 协议与 D6-B 持久化 Run 日志（SQLite Schema 19 run_history/run_events）及 M7.2 双向 IM 轻指令 | 零改代码纳管 Grok Build/Muse/Cursor CLI/Kimi/Pi、跨重启保留父子 Run 树与历史回放，并补齐移动端 IM 轻调度闭环 | daemon, control_plane, extensions |
| 2026-12-29 | 确立三层业务架构并经双路独立红队实测修订 Q13–Q17（解耦单库单插件部署与内核拆分、精确化 DSH 0.4 复用边界与无工具分诊、锁定零 eval 声明式 Playbook 与分离异步引擎、llm/stream 同步硬熔断、零进程过夜检查点，并清理子系统内核越权与陈旧失实项） | 消除原 Super Agent 职责混同、修正 orchestrator 越权与 4 处陈旧失实，并提前规避 DSH 0.4 源码实测陷阱 | control_plane, extensions |
| 2026-12-29 | Round 7 全量治理清零（Q1 显式限定 agy 短效只读单容器例外、Q18 锁定 Schema v20/单端口解耦/19 条 I# ::Symbol 锚点与实测验收/编排核收敛/v0.4 归档清理，并加固 ringbuf OOM 上限与 gitguard lfs/alternates） | 清零 Round 7 全仓安全、可靠性与内核一致性审计全部遗留项 | daemon, control_plane, extensions |
| 2026-12-30 | 锁定 Q19：SQLite 升至 Schema v21 正式纳入 studio_assistant_tasks 与热备校验，并按 Q13 拆分第四纯 Node 子系统内核 assistant（建模 L1/L2 全部对象、状态机、I18–I21 与 E32–E38 实测验收，维持单库单插件单面板无环 DAG） | 消除跨工作区目标表的迁移与热备盲区，并解除 80 元素/24 KB 内核视界上限以实现 L1/L2 完整契约守护 | control_plane, extensions, assistant |
| 2026-12-31 | 锁定 Q20：落地 5 项内核保护区优化（Schema v22 复合索引、Store SAVEPOINT 嵌套事务、Go ringbuf O(1) 环形数组与锁外序列化 + Go 单测补齐、router/agent-run-reconcile.mjs 拆解及单真源 DDL 对齐） | 消除高负载下的查询全扫、嵌套事务报错、ringbuf O(N) 写锁卡顿与 router 450 行上限贴边风险 | daemon, control_plane, extensions, assistant |
| 2026-12-31 | 锁定 Q21：校准 TaskStatus 状态机（允许开放态回退 todo 与仅 owner 重开 done/cancelled 并复检开放上限），同步收口 Wave I 安全/产品闭环/交互对齐治理 | 使 Multica 看板回退、Muse 任务重开与内核元模型 100% 咬合，同时机械阻断非 owner 重开或绕过 200 条开放任务上限 | assistant, control_plane |
| 2026-12-31 | 锁定 Q22：修订移动端非目标并在 apps/android/ 登记第 5 子系统 android（纯 Kotlin + Compose 瘦客户端，消费 control_plane.owner_rpc/owner_events，建模 I22–I24 与 E39–E44），同步接入 owner-only session.chat.* 多模态桥接与 Android CI 自动编译测试 | 补齐手机端扫码配对、常驻 SSE 通知栏幂等审批、生物识别、离线扫码与语音/图文多模态对话体验，同时机械守住零本地引擎与零上游密文底线 | control_plane, android |
| 2027-01-02 | 锁定 Q23：收窄 android_data 内核至 4 个纯安全原语并拆出 branch 模块 android_api，升级 ApprovalOpId 为 SHA-256 确定性 op_id、StudioRpcClient 禁重定向、ConsoleStore Keystore 损坏自愈，并校准 SseConnectionMachine 与 extensions 非目标文案 | 消除 Post-Wave-T 审计暴露的 ARCH-P0-2 影子类分裂与 I24 op_id 漂移，加固重定向/Keystore 边界并对齐全部子系统内核定义 | android, extensions |
| 2027-01-02 | 锁定 Q24：加固 android_data 内核原语——ConsoleStore 损坏自愈同步清理 AndroidKeyStore 主密钥别名并加 synchronized(stateLock) 串行化状态 RMW；StudioRpcClient 按 origin 加 Mutex+authEpoch 实现冷启动与 401 并发单飞重握并补齐并发验收测试 | 封堵备份还原主密钥残留崩溃环、并发写丢控制台配置与并发 401 刷新风暴互清 Cookie 竞态 | android |
