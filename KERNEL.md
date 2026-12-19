# 系统内核：agent-studio

> **由 `kernel.yaml` 生成（内核元模型 v2），不要手改。** 改内核就改 `kernel.yaml`，再运行 `python3 .kernel-map/bin/kernel_model.py render --write`。
> **状态：** 已确认 · 2026-12-04 · 元素 182 · 待决问题 0 · 未经人确认 0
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

一个跑在中央的 dsh 控制面，通过每台执行主机上的零依赖静态 Go Host Daemon 与容器外 Egress Gateway， 统一驾驭多台执行主机及其强隔离 Docker 沙箱。既支持人在单工作区/单沙箱会话内直驱 dsh 原生 Agent、 Claude Code、Codex、Agy、OpenCode 2.0 并随时切模型，也支持中央 dsh 总控 Agent 全局选机、 统一下发 Profile（网络目标分流代理、多协议模型目录、全局 skill/MCP/plugin 预装集成、secret、环境变量）并并行调度、实时回显与控制各沙箱内的 Code Agent。

**刻意不做（边界）：** 绝不是每台执行主机各自部署一套完整 dsh 再做多端聚合；不 fork 或魔改 dsh 核心源码；全部控制面集成以官方插件与扩展点实现，保持 dsh 随上游平滑可升级；不在 Docker 沙箱容器内塞入 sshd，也不要求主机安装 Node/Python 依赖来运行守护进程（执行端统一静态 Go Host Daemon）；不把上游代理账密、目标分流规则或模型/Git/远程 MCP 真实凭据放进沙箱容器，也不允许沙箱直连外网或未放行私网绕过外置代理；不做本地项目镜像加文件同步式远程开发，也不做 code-server 或逐环境 IDE；不维护过度设计的多版本 ProfileVersion 历史表，不做多租户、组织计费或静默跨主机迁移；不重造独立 iOS/Android 原生 App（移动端查看审批与推送通知统一以中央 dsh WebPush PWA 与受控 IM 交互卡片实现，见 M7）

### 核心场景（用户旅程）

- **S1 统一配置下发并纳管多台执行主机**（owner）：`applyProfile` → `registerHost` → `assignHostProfile` ⇒ 主机仅运行静态 Go Host Daemon 与容器外 Egress Gateway；非密文配置与预装 skills/MCP/plugins 落主机托管隔离目录，目标分流代理与模型/Git/远程 MCP 密文只留在容器外网关，改档案立即同步重连生效
- **S2 按档案启停强隔离 Docker 沙箱（外置分流代理 + 零密钥入容器）**（owner）：`selectHost` → `createEnvironment` → `applyProfile` ⇒ 沙箱无网卡无公网路由，物理级无法绕过容器外目标分流代理；真实模型 API Key 与上游代理账密永不进容器；支持按标签自动对账与清理重建
- **S3 单会话直驱多后端开发与切模型（原生 / Claude / Codex / Agy / OpenCode 2.0）**（owner）：`connectEnvironment` → `switchSessionModel` → `executeOnEnvironment` → `accessEnvironmentFiles` → `operateEnvironmentGit` ⇒ 原生 Agent、Claude Code、Codex、Agy、OpenCode 2.0 统一落入 dsh 原生消息流、工具卡与审批卡，侧栏文件与 Git 透明直达目标主机或沙箱
- **S4 中央 dsh 总控 Agent 全局调度多机/多沙箱 Code Agent**（orchestrator）：`selectHost` → `applyProfile` → `createEnvironment` → `dispatchAgentRun` → `controlAgentRun` ⇒ 多台沙箱内的 Code Agent 并行推进，输出与审批事件经 Go Host Daemon 实时回显到中央控制面，人可随时点进任一子会话接管审批或打断
- **S5 断线保活续传、换机/外部删容器与故障安全保护（Fail-Closed）**（runtime）：`suspendEnvironment` → `reconcileEnvironments` → `refreshHost` → `connectEnvironment` → `removeEnvironment` ⇒ 断线不杀沙箱内任务、重连不丢输出与待审批卡；已知失效环境绝不静默回退到中央空锚点

## 2. 名词：系统是什么

### K1 术语

| 词 | 指 | 定义 | 不是 | 代码里不许叫 |
| --- | --- | --- | --- | --- |
| 执行端主机 | `Host` 对象 |  | 独立部署完整 dsh 的节点 | — |
| 环境档案 | `Profile` 对象 |  | 多版本配置快照表（不需要 ProfileVersion）；明文密钥库 | — |
| 执行环境 | `Environment` 对象 |  | 本地项目镜像目录 | — |
| PR/MR 反应绑定 | `PrBinding` 对象 |  | 自动合并流水线；公网入站 Webhook 端点 | — |
| 端口预览租约 | `PreviewSession` 对象 |  | Docker -p 端口映射；公网匿名分享链接；持久化数据库表 | — |
| 自动化规则 | `AutopilotRule` 对象 |  | 多租户公网匿名 Webhook；默认自动放行审批的无人值守脚本 | — |
| 自动化运行记录 | `AutopilotRun` 对象 |  | 通用聊天消息历史 | — |
| WebPush 设备订阅 | `PushSubscription` 对象 |  | 独立原生移动 App 推送令牌 | — |
| IM 审批通知通道 | `NotificationChannel` 对象 |  | 匿名群聊免登录审批机器人 | — |
| CentralDsh | — | 唯一的中央控制面宿主，统一持有原生会话、凭据库、单会话直驱与总控 Agent 全局调度入口；执行端绝不部署完整 dsh | 每台主机各自跑一套 dsh 再聚合 | — |
| HostDaemon | — | 部署在每台执行主机上的零依赖单文件静态 Go 守护进程（必须同时支持 linux/amd64 与 linux/arm64），主动向中央 dsh 发起反向 WebSocket 外连（/agent-studio/daemon-ws，持久每主机令牌），统一管理裸机目录文件与子进程数据面、Docker 沙箱、托管隔离目录、受管 Agent 运行时进程与单调 seq 环形事件缓冲 | 在每个 Docker 容器里塞 sshd，或强依赖主机 SSH 入站、Node/Python 运行时 | — |
| EgressGateway | — | 运行在容器外部（与 Go Host Daemon 集成或同机侧车）的出网网关，通过只读挂载的 UDS 承接 --network none 沙箱流量，执行目标分流代理、防 SSRF 与模型/Git 反向代理凭据注入 | 暴露在容器内部可被 Agent 读到配置或通过 unset HTTP_PROXY 绕过的代理 | — |

### K2 值类型

| 值类型 | 语义 | 说明 | 锚点 |
| --- | --- | --- | --- |
| `CredentialRef` | string；格式 ^AGENT_STUDIO_[A-Z0-9_]{1,100}$ | 指向中央 dsh 凭据库的专属命名空间键名（AGENT_STUDIO_*），绝非明文密钥值；真值可随时更新并即刻同步至外置网关 | `packages/dsh-agent-studio/profiles/profile-service.mjs::CREDENTIAL_REF` |
| `AgentBackend` | enum（dsh / claude-code / codex / agy / opencode） | 执行端支持的 5 种会话与 Code Agent 后端；不同后端由统一模型目录经各自协议投影器生成原生配置并校验协议兼容性 | — |
| `EnvironmentKind` | enum（host / sandbox） | 执行环境形态：host 为主机裸目录（明标不隔离），sandbox 为 Docker 强隔离容器（--network none + 外置 Egress Gateway UDS） | — |
| `HostArch` | enum（linux/amd64 / linux/arm64） | 执行主机操作系统与 CPU 架构（仅支持 Linux x86_64 与 ARM64，用于匹配对应静态 Go Host Daemon 二进制与多架构沙箱镜像） | — |
| `ForgeProvider` | enum（github / gitlab） | M4 支持的代码托管平台类型（github 为 GitHub / GHE，gitlab 为 GitLab 及自建 GitLab） | `packages/dsh-agent-studio/store.mjs::ForgeProvider` |
| `PreviewIsolationMode` | enum（isolated_domain / csp_sandbox） | M5 浏览器预览隔离模式（isolated_domain 为 Mode 5A 独立 eTLD+1 域，csp_sandbox 为 Mode 5B 强制全响应 CSP 沙箱不透明 null Origin） | `packages/dsh-agent-studio/preview/preview-service.mjs::PreviewIsolationMode` |
| `AutopilotTriggerKind` | enum（cron / webhook / manual） | M6 Autopilot 触发来源类型（cron 定时、webhook 验签入站、manual 手动试跑或人工放行） | `packages/dsh-agent-studio/automation/constants.mjs::AutopilotTriggerKind` |
| `AutopilotTemplateKind` | enum（single_sandbox / coder_verifier / verifier_only） | M6 Autopilot 执行模板类型（single_sandbox 单沙箱、coder_verifier 编码加物理只读验证闭环、verifier_only 独立物理只读验证） | `packages/dsh-agent-studio/automation/constants.mjs::AutopilotTemplateKind` |
| `NotificationChannelKind` | enum（feishu / slack / telegram / dingtalk / webhook_notify） | M7 移动端 IM 通知通道类型（feishu / slack / telegram / dingtalk / webhook_notify） | `packages/dsh-agent-studio/notify/constants.mjs::NotificationChannelKind` |
| `ApprovalCallbackMode` | enum（pwa_link_only / interactive_callback） | M7 IM 卡片交互模式（pwa_link_only 零公网回调深链跳 PWA；interactive_callback 显式验签与一次性 Nonce 直批） | `packages/dsh-agent-studio/notify/constants.mjs::ApprovalCallbackMode` |

### K2 对象

| 对象 | 属性（键加粗） | 模块 | 持久化 | 锚点 |
| --- | --- | --- | --- | --- |
| `Host` | **id: string**（持久化主键 host_id） [immutable] · principal_id: string [immutable] · name: string（同一所有者下非移除主机唯一短名（小写字母数字与连字符，1-63 字符）） · endpoint: string（反向 WebSocket 接入主机记录其来源地址；可选 SSH 回退时为 OpenSSH 别名） · state: HostState · generation: int（已接受机器身份代次，换机刷新时递增） · identity: string?（机器稳定身份 SHA-256（machine-id + hostname）） · arch: HostArch?（执行主机探测到的架构（linux/amd64 或 linux/arm64），用于分发匹配的静态 Go Host Daemon） · daemon_sha256: string?（静态 Go Host Daemon 二进制校验摘要） · docker_ready: bool（主机是否具备可用 Docker 引擎以承载强隔离沙箱） · profile_id: string?（绑定的环境档案 ID（至多一个），纳管或变更时自动加载） · managed_config_dir: string?（主机侧 Studio 托管隔离配置目录（存放非密文配置与预装 skills，不污染宿主原有配置）） · error_code: string? | store | 是 | `packages/dsh-agent-studio/store.mjs::hosts` |
| `Profile` | **id: string**（持久化主键 profile_id） [immutable] · principal_id: string [immutable] · name: string（同一所有者下就绪档案唯一名称） · egress_rules: string（有序网络目标分流规则（域名/CIDR/模型端点/远程 MCP → 上游代理/直连/外置反代/阻断，默认防 SSRF），仅运行在容器外 Egress Gateway） · model_config: string（借鉴 dsh-llm-pi-ai 的统一 provider/model 注册表（api 协议、baseURL、apiKeyRef、models、compat、reasoningEfforts）及按 AgentBackend 的绑定与参数覆写） · skills: [string]（预装到主机/沙箱托管隔离目录的全局技能包清单） · mcp_servers: string（全局 MCP 服务器配置清单（远程 HTTP/SSE MCP 经容器外 Egress Gateway 分流并注入认证密文；本地 stdio MCP 投影至托管隔离目录），按 5 后端格式自动渲染） · plugins: string（执行端全局 Agent 插件集成配置（不是中央 dsh 宿主插件！专指下发给主机/沙箱内 Claude Code/OpenCode/Agy/Codex 的插件与仓库源，必须支持 GitHub 与 GitLab 含自建 GitLab 源码仓库以及 npm/marketplace，由主机侧凭 CredentialRef 预同步到只读托管隔离目录）） · secrets: [CredentialRef]（密文凭据引用列表（模型/Git/远程 MCP 走外置网关注入不进容器；非 HTTP 业务密文按白名单仅内存注入）） · env: string（普通受控环境变量映射（拒绝疑似明文密钥及 PATH/LD_* 等高危宿主变量）） · sandbox_spec: string?（默认沙箱基础镜像、CPU/内存/PID 上限与工作目录卷策略） · state: ProfileState | store | 是 | `packages/dsh-agent-studio/store.mjs::environment_profiles` |
| `Environment` | **id: string**（持久化主键 environment_id / workspace_id） [immutable] · principal_id: string [immutable] · host_id: string [immutable] · kind: EnvironmentKind [immutable] · name: string · remote_root: string（执行端绝对项目根目录（沙箱默认 /workspace）） [immutable] · container_id: string?（Docker 沙箱容器 ID（带 owner/environment/generation 标签用于对账）；裸机环境为空） · anchor_path: string（中央 dsh 私有空锚点目录） [unique, immutable] · dsh_workspace_id: string?（dsh workspaceRegistry 返回的原生工作区 ID） · generation: int（当前有效世代号（换机、重建或外部删容器时递增，隔离旧会话）） · state: EnvironmentState · tombstone: bool（跨重启持久化移除墓碑标记（见 Q2=B），确保旧会话重启后仍 fail-closed） · error_code: string? · worktree_meta: string?（可选受管任务隔离副本元数据 JSON（mode/parent_repo_root/base_ref/base_commit/branch/has_upstream/upstream_url，见 M2）） | store | 是 | `packages/dsh-agent-studio/store.mjs::workspaces` |
| `EnvironmentChannel` | **environment_id: string** [immutable] · state: ChannelState · generation: int（当前已建连通道核验通过的世代号） · code: string?（挂起、断线或移除原因码（如 host-identity-changed、container-destroyed-externally、workspace-removed）） | router | 否 | `packages/dsh-agent-studio/router/session-router.mjs::SessionRouter` |
| `AgentRun` | **id: string**（运行实例 ID（run_id）） [immutable] · environment_id: string [immutable] · session_id: string（关联的中央 dsh 会话或总控子任务 ID） [immutable] · backend: AgentBackend · model: string（当前选用的模型标识与推理档位，同后端内支持会话中无缝切换） · state: RunState · last_seq: int（Host Daemon 产出的最新单调事件序号，用于实时回显与断线补播） · pending_approval_id: string?（当前阻塞等待人或策略裁决的审批/提问 ID） · exit_seq: int?（终态 exited 事件的单调序号，供 studio_agent_wait 防空转判定（见 M3）） · parent_session_id: string?（可选总控父会话 ID（D6-A 由执行端回传并经中央权威主体校核，见 M3）） · parent_run_id: string?（可选父 Run ID（D6-A，见 M3）） · label: string?（可选并行子任务展示标签（D6-A，见 M3）） | router | 否 | `packages/dsh-agent-studio/router/agent-run.mjs::AgentRun` |
| `PrBinding` | **id: string**（持久化主键 binding_id） [immutable] · principal_id: string [immutable] · environment_id: string [immutable] · provider: ForgeProvider [immutable] · host: string（规范化代码托管平台域名） [immutable] · repo: string（仓库路径（owner/repo 或 GitLab 多级组路径）） [immutable] · pr_number: int（PR/MR 编号） [immutable] · branch: string（绑定的任务分支名） · last_head_sha: string?（最近观测到的 PR HEAD 提交 SHA） · state: PrBindingState · auto_rounds_used: int（跨 head_sha 累计已消耗的自动修复轮次（I13，永不因推送新提交重置）） · active_run_id: string?（当前正在执行自动修复的受管 AgentRun ID） · error_code: string? | store | 是 | `packages/dsh-agent-studio/store.mjs::pr_bindings` |
| `PreviewSession` | **id: string**（128-bit 随机不可预测租约 ID（DNS 标签安全）） [immutable] · principal_id: string [immutable] · environment_id: string [immutable] · host_id: string [immutable] · target_port: int（目标回环端口（1024..65535，硬性排除 18080 及宿主基础端口）） [immutable] · mode: PreviewIsolationMode [immutable] · state: PreviewState · error_code: string? | preview | 否 | `packages/dsh-agent-studio/preview/preview-service.mjs::PreviewService` |
| `AutopilotRule` | **id: string**（持久化主键 rule_id） [immutable] · principal_id: string [immutable] · name: string（同一所有者下未删除规则唯一名称） · trigger_kind: AutopilotTriggerKind · template_kind: AutopilotTemplateKind · approval_timeout_sec: int（无人值守审批超时秒数（30..3600，默认 300）） · approval_on_timeout: string（审批超时动作（仅允许 deny 或 interrupt，硬禁 auto_allow）） · daily_run_cap: int（UTC 自然日触发次数上限（1..50）） · state: AutopilotRuleState · error_code: string? | store | 是 | `packages/dsh-agent-studio/store-migrations.mjs::autopilot_rules` |
| `AutopilotRun` | **id: string**（持久化主键 ap_run_id） [immutable] · rule_id: string [immutable] · principal_id: string [immutable] · trigger_kind: AutopilotTriggerKind [immutable] · trigger_key: string（幂等去重键（cron:<minute> 或 delivery:<id>）） [immutable] · state: AutopilotRunState · coder_env_id: string? · verifier_env_id: string? · verdict: string? · error_code: string? | store | 是 | `packages/dsh-agent-studio/store-migrations.mjs::autopilot_runs` |
| `PushSubscription` | **id: string**（持久化主键 sub_id） [immutable] · principal_id: string [immutable] · endpoint: string（经 SSRF 校验的公网 HTTPS WebPush 端点） · state: PushSubscriptionState | store | 是 | `packages/dsh-agent-studio/store-migrations.mjs::push_subscriptions` |
| `NotificationChannel` | **id: string**（持久化主键 channel_id） [immutable] · principal_id: string [immutable] · kind: NotificationChannelKind · callback_mode: ApprovalCallbackMode · state: NotificationChannelState | store | 是 | `packages/dsh-agent-studio/store-migrations.mjs::notification_channels` |

### K2 关系

| 关系 | 方向 | 基数 | 经由 | 删除时 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `host_environments` | Host → Environment | 1:n | host_id | — | 一台执行主机承载零到多个裸机工作区或 Docker 沙箱；存在非移除环境时由 I6 禁止移除主机 |
| `host_profile` | Host → Profile | n:1 | profile_id | — | 一台主机至多绑定一个单版本环境档案，纳管或变更时自动下发隔离配置并刷新外置网关，多台主机可共用同一档案 |
| `environment_channel` | EnvironmentChannel → Environment | 1:1 | environment_id | — | 每个执行环境对应一条中央到执行端的运行时路由通道 |
| `environment_runs` | AgentRun → Environment | n:1 | environment_id | — | 每条由 Go Host Daemon 托管保活的受管代理运行态归属于一个执行环境（直驱或总控派发） |
| `environment_pr_binding` | PrBinding → Environment | 1:1 | environment_id | — | 一个执行环境至多绑定一个活跃 PR/MR 反应记录；环境移除时自动级联关闭活跃绑定 |
| `environment_previews` | PreviewSession → Environment | n:1 | environment_id | — | 一个已连接执行环境至多挂载 3 个活跃运行时端口预览租约；环境挂起或移除时立即吊销全部预览与在途流 |
| `rule_autopilot_runs` | AutopilotRun → AutopilotRule | n:1 | rule_id | — | 一条自动化规则按 (rule_id, trigger_key) 幂等产生零到多条有界保留的自动化运行记录 |

### K3 边界

| 模块 | 层 | 负责 | 路径 | 可以依赖（白名单） |
| --- | --- | --- | --- | --- |
| `store` | 内核 | 持久化内核表结构（hosts、environments、profiles、tombstones、audit）、SQLite 迁移链与统一错误校验原语 | `packages/dsh-agent-studio/store.mjs`, `packages/dsh-agent-studio/store-migrations.mjs` | （不依赖任何模块） |
| `router` | 内核 | 中央透明路由器与运行态协调层：按锚点与会话将文件、工具、终端与 5 种后端定向到目标主机/沙箱，执行跨重启 fail-closed 与总控/直驱统一调度抽象 | `packages/dsh-agent-studio/router/` | store, daemon |
| `daemon` | 树枝 | 执行端零依赖静态 Go 守护进程（必须同时支持 linux/amd64 与 linux/arm64，CGO_ENABLED=0）与容器外 Egress Gateway（管理裸机目录、Docker --network none 沙箱、目标分流代理、模型/Git 密文反代注入、进程保活与 seq 缓冲） | `daemon/` | （不依赖任何模块） |
| `profiles` | 树枝 | 统一环境档案校验、借鉴 dsh 的多协议模型目录与 5 后端配置投影器（dsh/claude/codex/agy/opencode），负责控制面与总控下发同步 | `packages/dsh-agent-studio/profiles/` | store, daemon |
| `providers` | 树枝 | 多主机资源池、裸机/Docker 沙箱生命周期、启动外部事实对账补偿（Q3=B）、断线挂起与带 last_seq 续连编排 | `packages/dsh-agent-studio/providers/`, `packages/dsh-agent-studio/hosts/` | store, router, profiles, daemon |
| `data_plane` | 树枝 | 透明工作区数据面：Sidebar 桥接（交互编辑强 CAS、批量上传原子覆写，见 Q4=B）、分片传输与目标环境 Git 操作队列 | `packages/dsh-agent-studio/sidebar/`, `packages/dsh-agent-studio/transfer/`, `packages/dsh-agent-studio/git/` | store, router |
| `forge` | 树枝 | Phase B M4 代码托管平台 PR/CI/评审自动反应引擎：统一 ForgeAdapter（GitHub REST v3 / 自建 GitLab REST v4）、不可信输入清洗与受保护路径守卫（I12）、累计预算与去重调度（I13） | `packages/dsh-agent-studio/forge/` | store, router, profiles, providers, data_plane, daemon |
| `preview` | 树枝 | Phase B M5 零打洞沙箱/裸机端口预览代理与租约管理：专用 /agent-studio/preview-ws 二进制流多路复用、Mode 5A 独立预览域与 Mode 5B 强制 CSP 沙箱代理、端口防反弹与 Fail-Closed 瞬时吊销（I14、F12） | `packages/dsh-agent-studio/preview/` | store, router, providers, daemon |
| `autopilot` | 树枝 | Phase B M6 轻量 Autopilot（Cron 定时与验签入站 Webhook 触发、并发与日预算、熔断）与物理只读（:ro）Verifier 沙箱及审批超时 Fail-Closed 引擎（I15、I16、F13） | `packages/dsh-agent-studio/automation/` | store, router, profiles, providers, data_plane, forge, daemon |
| `notify` | 树枝 | Phase C M7 移动端随身审批与通知模块：纯 Node 零依赖 RFC 8291/8292 WebPush、认证移动端审批 PWA（/agent-studio-mobile/*）、可插拔 IM 交互卡片适配器（飞书/Slack/Telegram/钉钉）及一次性加密 Nonce 防重放守卫（I17、F14） | `packages/dsh-agent-studio/notify/` | store, router, profiles, providers, forge |
| `entry` | 树枝 | 中央控制面插件装配、统一 owner RPC、单会话模型切换、Web 面板、CLI 与总控 Agent MCP/调度工具 | `packages/dsh-agent-studio/plugin.mjs`, `packages/dsh-agent-studio/shims.mjs`, `packages/dsh-agent-studio/cli/`, `packages/dsh-agent-studio/client/` | store, router, profiles, providers, data_plane, forge, preview, autopilot, notify, daemon |

## 3. 动词：系统怎么变

### K4 状态与迁移

**`HostState`**（`Host.state`）：registering（已入库占位，正在部署并校验静态 Go Host Daemon、机器身份、Docker 能力及绑定 Profile）；ready（已核验就绪，纳入中央资源池，可承载裸机工作区与 Docker 沙箱）；failed（核验失败，记录 error_code，可通过 refreshHost 重试恢复或直接 removeHost）；removed（已软删除，释放名称唯一性）。初始 registering；终止 removed。状态只能在 `packages/dsh-agent-studio/providers/host-provider.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/store.mjs::hosts`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| registering → ready | `registerHost` | owner, orchestrator | I5 |
| failed → ready | `refreshHost` | owner, orchestrator | I5 |
| ready → removed | `removeHost` | owner, orchestrator | I5, I6 |
| failed → removed | `removeHost` | owner, orchestrator | I5, I6 |
| registering → removed | `removeHost` | owner, orchestrator | I5, I6 |

**`ProfileState`**（`Profile.state`）：ready（有效单版本环境档案，可原地更新并立即同步给已绑定主机及外置网关）；removed（已软删除，不可再绑定给主机）。初始 ready；终止 removed。状态只能在 `packages/dsh-agent-studio/profiles/profile-service.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/store.mjs::environment_profiles`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| ready → removed | `removeProfile` | owner, orchestrator | I5, I8 |

**`EnvironmentState`**（`Environment.state`）：creating（创建进行中（建库、建锚点、拉起容器/绑定目录、向 dsh 登记））；ready（已就绪并在中央 dsh 登记，受启动自动对账管辖）；failed（创建或补偿明确失败，可经 reconcileEnvironments 自动修复或 removeEnvironment 清理（不再成为无出口黑洞，见 Q3=B））；unknown（创建或销毁途中失联、外部结果未明，严禁盲目重放，须经 reconcileEnvironments 按主机容器标签对账收敛）；removed（已软删除并持久化跨重启墓碑（Q2=B），沙箱容器与中央锚点已清理）。初始 creating；终止 removed。状态只能在 `packages/dsh-agent-studio/providers/workspace-provider.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/store.mjs::workspaces`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| creating → ready | `createEnvironment` | owner, orchestrator | I5, I7 |
| failed → ready | `reconcileEnvironments` | owner, orchestrator, runtime | — |
| unknown → ready | `reconcileEnvironments` | owner, orchestrator, runtime | — |
| creating → removed | `removeEnvironment` | owner, orchestrator | I5 |
| ready → removed | `removeEnvironment` | owner, orchestrator | I5 |
| failed → removed | `removeEnvironment` | owner, orchestrator | I5 |
| unknown → removed | `removeEnvironment` | owner, orchestrator | I5 |

**`ChannelState`**（`EnvironmentChannel.state`）：disconnected（尚未建立与 Host Daemon 的环境通道）；connecting（正在建连、核验世代身份、刷新外置网关密文并按 last_seq 对齐保活运行态）；connected（通道已就绪并绑定 SessionRouter，透明承接单会话直驱、总控调度与数据面）；suspended（不可用、换机或容器被外部删除，拒绝全部访问（fail-closed））。初始 disconnected；终止 —。状态只能在 `packages/dsh-agent-studio/providers/workspace-provider.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/providers/workspace-provider.mjs::setConnection`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| disconnected → connecting | `connectEnvironment` | owner, orchestrator, runtime | — |
| suspended → connecting | `connectEnvironment` | owner, orchestrator, runtime | — |
| connecting → connected | `connectEnvironment` | owner, orchestrator, runtime | — |
| connected → suspended | `suspendEnvironment` | runtime | — |
| disconnected → suspended | `suspendEnvironment` | runtime | — |

**`RunState`**（`AgentRun.state`）：running（Code Agent 或 PTY 正在主机/沙箱内执行（若 pending_approval_id 非空则阻塞等待人或策略审批），事件经 Host Daemon 按 seq 实时回显并写环形缓冲）；completed（本轮执行正常结束）；interrupted（被人或总控 Agent 显式打断终止）；failed（进程异常退出或因换机/删容器导致世代失效终止）。初始 running；终止 completed, interrupted, failed。状态只能在 `packages/dsh-agent-studio/router/` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/router/agent-run.mjs::RunState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| running → completed | `dispatchAgentRun` | owner, orchestrator | I5 |
| running → interrupted | `controlAgentRun` | owner, orchestrator | I5 |

**`PrBindingState`**（`PrBinding.state`）：watching（条件 ETag 轮询监听 PR/CI/评审状态中）；reacting（正在预算内驱动受管 AgentRun 修复失败检查或白名单评审意见（单飞互斥））；awaiting_human（暂停等待人工决策（待审推送、非白名单评论、触碰受保护路径、分支分叉、合并冲突或预算耗尽））；ready_to_merge（CI 全绿、无未决修改要求且无冲突，通知人工合并（绝不自动合并））；paused（人工暂停、主机离线、凭据缺失或触发平台限流退避）；closed（终态（PR 已合并/关闭、人工解绑或关联环境移除））。初始 watching；终止 closed。状态只能在 `packages/dsh-agent-studio/forge/pr-reactions.mjs`, `packages/dsh-agent-studio/providers/workspace-provider.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/store.mjs::PrBindingState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| watching → reacting | `reactToPullRequest` | owner, orchestrator, runtime | — |
| watching → awaiting_human | `reactToPullRequest` | owner, orchestrator, runtime | — |
| watching → ready_to_merge | `reactToPullRequest` | owner, orchestrator, runtime | — |
| watching → paused | `controlPullRequestBinding` | owner, orchestrator | I5 |
| reacting → watching | `reactToPullRequest` | owner, orchestrator, runtime | — |
| reacting → awaiting_human | `reactToPullRequest` | owner, orchestrator, runtime | — |
| awaiting_human → reacting | `controlPullRequestBinding` | owner, orchestrator | I5 |
| awaiting_human → watching | `controlPullRequestBinding` | owner, orchestrator | I5 |
| ready_to_merge → watching | `reactToPullRequest` | owner, orchestrator, runtime | — |
| paused → watching | `controlPullRequestBinding` | owner, orchestrator | I5 |
| watching → closed | `controlPullRequestBinding` | owner, orchestrator | I5 |
| awaiting_human → closed | `controlPullRequestBinding` | owner, orchestrator | I5 |
| ready_to_merge → closed | `controlPullRequestBinding` | owner, orchestrator | I5 |
| paused → closed | `controlPullRequestBinding` | owner, orchestrator | I5 |
| watching → closed | `removeEnvironment` | owner, orchestrator | I5 |
| awaiting_human → closed | `removeEnvironment` | owner, orchestrator | I5 |
| ready_to_merge → closed | `removeEnvironment` | owner, orchestrator | I5 |
| paused → closed | `removeEnvironment` | owner, orchestrator | I5 |

**`PreviewState`**（`PreviewSession.state`）：opening（正在校验端口、配额、专用 /agent-studio/preview-ws 通道与容器 preview.sock 桥接就绪态）；active（预览租约有效，按 Mode 5A 独立域或 Mode 5B 强制 CSP 沙箱代理 HTTP/WS 流量）；closed（已关闭、到期或随环境挂起/移除吊销，所有在途流立断且后续访问返 410）。初始 opening；终止 closed。状态只能在 `packages/dsh-agent-studio/preview/preview-service.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/preview/preview-service.mjs::PreviewState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| opening → active | `openPreview` | owner, orchestrator | I5 |
| active → closed | `closePreview` | owner, orchestrator, runtime | I5 |

**`AutopilotRuleState`**（`AutopilotRule.state`）：enabled（规则已启用，接受 Cron 调度与验签入站 Webhook 触发）；paused（规则已暂停（人工暂停、目标主机/环境被移除或连续 3 次基础架构故障触发熔断））；removed（规则已软删除，释放名称唯一性且不再受理触发）。初始 enabled；终止 removed。状态只能在 `packages/dsh-agent-studio/automation/autopilot-service.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/store-migrations.mjs::AutopilotRuleState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| enabled → paused | `manageAutopilotRule` | owner, orchestrator, runtime | I5 |
| paused → enabled | `manageAutopilotRule` | owner, orchestrator, runtime | I5 |
| enabled → removed | `manageAutopilotRule` | owner, orchestrator, runtime | I5 |
| paused → removed | `manageAutopilotRule` | owner, orchestrator, runtime | I5 |

**`AutopilotRunState`**（`AutopilotRun.state`）：queued（已通过验签、去重与配额校验，等待启动执行）；coding（正在隔离沙箱中执行 Stage 1 Coder 受管 AgentRun（挂载审批超时看门狗））；verifying（正在独立物理只读（:ro）Docker 沙箱中执行 Stage 2 Verifier 验证）；awaiting_human（外部 Webhook 发送者不在白名单、审批超时拒止或 Verifier 给出 fail/needs_human，等待人工复核）；completed（本轮执行与 Verifier 验证全部通过）；failed（因基础架构故障异常失败（计入连续失败熔断计数））；cancelled（被所有者显式取消终止）。初始 queued；终止 completed, failed, cancelled。状态只能在 `packages/dsh-agent-studio/automation/autopilot-service.mjs`, `packages/dsh-agent-studio/automation/autopilot-executor.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/store-migrations.mjs::AutopilotRunState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| queued → coding | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| queued → verifying | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| queued → awaiting_human | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| coding → verifying | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| coding → awaiting_human | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| coding → completed | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| coding → failed | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| verifying → coding | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| verifying → completed | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| verifying → awaiting_human | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| verifying → failed | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| awaiting_human → queued | `triggerAutopilot` | owner, orchestrator, automation | I5 |
| queued → cancelled | `manageAutopilotRule` | owner, orchestrator, runtime | I5 |
| coding → cancelled | `manageAutopilotRule` | owner, orchestrator, runtime | I5 |
| verifying → cancelled | `manageAutopilotRule` | owner, orchestrator, runtime | I5 |
| awaiting_human → cancelled | `manageAutopilotRule` | owner, orchestrator, runtime | I5 |

**`PushSubscriptionState`**（`PushSubscription.state`）：active（有效推送订阅，接收零密文审批摘要通知）；revoked（已退订或推送网关返回 404/410 Gone 自动摘除）。初始 active；终止 revoked。状态只能在 `packages/dsh-agent-studio/notify/notify-service.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/store-migrations.mjs::PushSubscriptionState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| active → revoked | `manageNotificationChannel` | owner, orchestrator | I5 |

**`NotificationChannelState`**（`NotificationChannel.state`）：enabled（通道已启用，接收脱敏审批卡片并按配置模式受理回调）；paused（通道已暂停，不外发通知且拒绝回调）；removed（通道已软删除）。初始 enabled；终止 removed。状态只能在 `packages/dsh-agent-studio/notify/notify-service.mjs` 里写入；其余迁移一律非法。锚点 `packages/dsh-agent-studio/store-migrations.mjs::NotificationChannelState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| enabled → paused | `manageNotificationChannel` | owner, orchestrator | I5 |
| paused → enabled | `manageNotificationChannel` | owner, orchestrator | I5 |
| enabled → removed | `manageNotificationChannel` | owner, orchestrator | I5 |
| paused → removed | `manageNotificationChannel` | owner, orchestrator | I5 |

### 动作

| 动作 | 做什么 | 作用于 | 效果 | 前置 | 调用 | 模块 | 锚点 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `selectHost(tags: [string]?, require_docker: bool?)` | 按标签、Docker 沙箱能力与实时 CPU/内存余量探测主机池并返回排序候选（控制面与总控 Agent 共用） | Host, Environment | [只读] | I5 | openssh | providers | `packages/dsh-agent-studio/providers/host-provider.mjs::rank` |
| `applyProfile(name: string)` | 在控制面 UI 或总控会话中创建/原地更新单版本档案（校验目标分流规则、dsh 风格多协议模型目录与 5 后端兼容性、全局 skills/MCP/plugins、密文引用与 env），并按 Q1=C 立即同步已绑定主机与外置网关重建连接生效 | Profile, Host | [编排]；创建 Profile；改 Profile.name, Profile.egress_rules, Profile.model_config, Profile.skills, Profile.mcp_servers, Profile.plugins, Profile.secrets, Profile.env, Profile.sandbox_spec；编排 assignHostProfile | I5 | — | profiles | `packages/dsh-agent-studio/profiles/profile-service.mjs::apply` |
| `assignHostProfile(host_id: string, profile_id: string?)` | 为主机绑定、更新或清空档案：将非密文配置、后端投影文件与预装 skills/MCP/plugins 同步至主机托管隔离目录，热更新容器外 Egress Gateway 分流规则与密文反代映射，并重建受影响连接（见 Q1=C、I10） | Host, Profile | 改 Host.profile_id, Host.managed_config_dir | I5 | dsh_core, openssh | profiles | `packages/dsh-agent-studio/profiles/profile-service.mjs::assign` |
| `removeProfile(profile_id: string)` | 确认无主机绑定后软删除环境档案 | Profile | ProfileState: ready→removed | I5, I8 | — | profiles | `packages/dsh-agent-studio/profiles/profile-service.mjs::remove` |
| `registerHost(name: string, endpoint: string, profile_id: string?)` | 登记执行端（首选一行 curl\|bash 引导：主机下载并校验静态 Go Host Daemon、领取持久主机令牌并由守护进程反向 WebSocket 外连，全程零 SSH 零 Node；可选 SSH 自动部署作回退）、探测机器身份与 Docker 能力；若指定 profile_id 则自动加载托管隔离目录与外置网关规则，成功转 ready | Host, Profile | HostState: registering→ready；创建 Host；改 Host.identity, Host.arch, Host.daemon_sha256, Host.docker_ready, Host.profile_id, Host.managed_config_dir, Host.error_code | I5 | openssh, docker_engine, dsh_core | providers | `packages/dsh-agent-studio/providers/host-provider.mjs::register` |
| `refreshHost(host_id: string, profile_id: string?)` | 重验 Go Host Daemon、机器身份（换机则递增 generation 并挂起隔离旧环境）与 Docker 能力，重载当前或新指定的 Profile 至托管目录与外置网关 | Host, Profile | HostState: failed→ready；改 Host.generation, Host.identity, Host.arch, Host.daemon_sha256, Host.docker_ready, Host.profile_id, Host.managed_config_dir, Host.error_code | I5 | openssh, docker_engine, dsh_core | providers | `packages/dsh-agent-studio/providers/host-provider.mjs::refresh` |
| `removeHost(host_id: string)` | 确认无非移除环境后关闭该主机通道、软删除主机记录并解除 Profile 绑定 | Host, Environment | HostState: ready→removed；HostState: failed→removed；HostState: registering→removed；改 Host.profile_id | I5, I6 | — | providers | `packages/dsh-agent-studio/providers/host-provider.mjs::remove` |
| `createEnvironment(host_id: string, kind: EnvironmentKind, root: string, name: string)` | 在 ready 主机上创建裸机目录工作区或 --network none Docker 沙箱（挂载外置 Egress Gateway UDS、托管只读配置与命名卷/指定绑定），建私有空锚点、连通道并向中央 dsh 登记，成功转 ready | Environment, Host, Profile, EnvironmentChannel | EnvironmentState: creating→ready；创建 Environment；创建 EnvironmentChannel；改 Environment.container_id, Environment.dsh_workspace_id, Environment.generation, Environment.error_code | I5, I7 | openssh, docker_engine, dsh_core | providers | `packages/dsh-agent-studio/providers/workspace-provider.mjs::create` |
| `removeEnvironment(environment_id: string)` | 先确认删除 dsh 原生登记（避免提前清空状态），再按类型销毁沙箱容器（绝不删裸机项目文件）、软删除并持久化跨重启墓碑（Q2=B）、关通道并删中央锚点；亦支持清理 failed/unknown 环境 | Environment, EnvironmentChannel, PrBinding | EnvironmentState: creating→removed；EnvironmentState: ready→removed；EnvironmentState: failed→removed；EnvironmentState: unknown→removed；PrBindingState: watching→closed；PrBindingState: awaiting_human→closed；PrBindingState: ready_to_merge→closed；PrBindingState: paused→closed；改 Environment.tombstone, EnvironmentChannel.code | I5 | docker_engine, dsh_core | providers | `packages/dsh-agent-studio/providers/workspace-provider.mjs::remove` |
| `connectEnvironment(environment_id: string, force_reconnect: bool?)` | 以单飞方式连接目标主机 Go Host Daemon、核验主机/容器世代与身份、刷新外置网关密文、绑定 SessionRouter，并携带 last_seq 接回保活中的 AgentRun 实时流；断线后对瞬时错误指数退避重连（永久认证/换机错误停止自动重试） | Environment, Host, EnvironmentChannel, AgentRun | ChannelState: disconnected→connecting；ChannelState: suspended→connecting；ChannelState: connecting→connected；改 EnvironmentChannel.generation, EnvironmentChannel.code, AgentRun.last_seq | — | openssh, docker_engine | providers | `packages/dsh-agent-studio/providers/workspace-provider.mjs::connect` |
| `suspendEnvironment(environment_id: string)` | 启动恢复、通道中断、换机或检测到外部删容器时将路由置为 suspended，拒绝全部项目访问并记录原因码（Host Daemon 侧不杀运行中任务） | EnvironmentChannel | ChannelState: connected→suspended；ChannelState: disconnected→suspended；改 EnvironmentChannel.code | — | — | providers | `packages/dsh-agent-studio/providers/workspace-provider.mjs::onLost` |
| `reconcileEnvironments(host_id: string?)` | 按 Q3=B 在启动或显式触发时核验主机 Docker 容器标签、中央锚点与 dsh 登记事实：将外部已删容器递增世代并标挂起、将可恢复的 creating/failed/unknown 收敛到 ready 或清晰报错，绝不盲目重放副作用 | Environment, Host, EnvironmentChannel | EnvironmentState: failed→ready；EnvironmentState: unknown→ready；改 Environment.generation, Environment.container_id, Environment.error_code, EnvironmentChannel.code | — | openssh, docker_engine, dsh_core | providers | `packages/dsh-agent-studio/providers/workspace-provider.mjs::reconcile` |
| `switchSessionModel(session_id: string, backend: AgentBackend, model: string)` | 参照 T3 Code 体验，在当前工作区/沙箱会话内按 Profile 模型目录校验后端协议兼容性并无缝切换同后端模型或推理档位；跨后端切换（如 Claude→Codex/Agy/OpenCode）启动或分叉新会话保持状态纯净 | Environment, Profile, AgentRun | 改 AgentRun.backend, AgentRun.model | I5 | dsh_core | entry | `packages/dsh-agent-studio/cli/orchestrator-tools.mjs::switchSessionModel` |
| `executeOnEnvironment()` | 层 1 单会话直驱主干：按工作区空锚点与会话上下文，将原生 Agent 工具、终端及外部后端（Claude/Codex/Agy/OpenCode）透明定向到目标主机/沙箱，经 Go Host Daemon 执行并实时回显 | Environment, EnvironmentChannel, Profile, AgentRun | [路由] | — | — | router | `packages/dsh-agent-studio/router/agent-routing.mjs::routeAgentServices` |
| `dispatchAgentRun(op_id: string, environment_id: string, session_id: string, backend: AgentBackend, model: string)` | 层 2 总控全局调度与层 1 外部后端统一执行入口：经 Go Host Daemon 在目标主机或沙箱拉起指定 AgentBackend（claude-code/codex/agy/opencode）运行任务，将结构化事件打单调 seq 实时推回中央控制面并写入主机环形缓冲 | Environment, EnvironmentChannel, Profile, AgentRun | RunState: running→completed；创建 AgentRun；改 AgentRun.last_seq, AgentRun.pending_approval_id | I5 | openssh, docker_engine, dsh_core | router | `packages/dsh-agent-studio/router/agent-run.mjs::dispatchAgentRun` |
| `controlAgentRun(op_id: string, run_id: string, command: string, last_seq: int?)` | 向运行中的 AgentRun 发送审批裁决、提问回答、多轮追问、显式中断信号或按 last_seq 拉取断线期间缓冲事件（人与中央总控 Agent 使用同一套接口与权限审计） | AgentRun, EnvironmentChannel | RunState: running→interrupted；改 AgentRun.last_seq, AgentRun.pending_approval_id | I5 | openssh | router | `packages/dsh-agent-studio/router/agent-run.mjs::controlAgentRun` |
| `accessEnvironmentFiles()` | 将中央 dsh 侧栏的文件树、预览编辑保存（交互编辑强制版本 CAS，批量上传原子覆写，见 Q4=B）、搜索与分片传输透明路由到目标主机或沙箱，不镜像项目且绝不回退中央 | Environment, EnvironmentChannel | [路由] | — | — | data_plane | `packages/dsh-agent-studio/sidebar/bridge.mjs::installSidebarBridge` |
| `operateEnvironmentGit()` | 将中央 dsh 的 Git status/diff/stage/commit/branch/push/pull 透明路由到目标主机或沙箱执行，远程推送拉取经容器外 Egress Gateway 注入 Git 凭据 | Environment, EnvironmentChannel, Profile | [路由] | — | — | data_plane | `packages/dsh-agent-studio/git/host-git.mjs::WorkspaceGit` |
| `bindPullRequest(environment_id: string, pr_number: int?)` | 将就绪执行环境（优先 M2 托管 Worktree）绑定到 GitHub PR 或自建 GitLab MR，校验分支与仓库归属并初始化预算与白名单策略 | PrBinding, Environment | 创建 PrBinding；改 PrBinding.last_head_sha, PrBinding.branch | I5 | code_forge | forge | `packages/dsh-agent-studio/forge/pr-reactions.mjs::bind` |
| `reactToPullRequest(binding_id: string)` | 经主机 EgressGateway 受限只读代理（或显式中央直连）执行条件 ETag 轮询，清洗封装不可信失败日志与白名单评论，按防抖合并与累计预算 CAS 派发受管 AgentRun 修复，并经受保护路径守卫收敛至待人工审推、可选自动推或 ready_to_merge | PrBinding, Environment, AgentRun | [编排]；PrBindingState: watching→reacting；PrBindingState: watching→awaiting_human；PrBindingState: watching→ready_to_merge；PrBindingState: reacting→watching；PrBindingState: reacting→awaiting_human；PrBindingState: ready_to_merge→watching；改 PrBinding.last_head_sha, PrBinding.auto_rounds_used, PrBinding.active_run_id, PrBinding.error_code；编排 dispatchAgentRun | — | code_forge | forge | `packages/dsh-agent-studio/forge/pr-reactions.mjs::pollAndReact` |
| `controlPullRequestBinding(binding_id: string, command: string)` | 由所有者显式暂停、恢复、重置累计预算、对收件箱内待人工项一键放行修复或解绑关闭 PR 监听，全部写操作记入审计 | PrBinding | PrBindingState: watching→paused；PrBindingState: awaiting_human→reacting；PrBindingState: awaiting_human→watching；PrBindingState: paused→watching；PrBindingState: watching→closed；PrBindingState: awaiting_human→closed；PrBindingState: ready_to_merge→closed；PrBindingState: paused→closed；改 PrBinding.auto_rounds_used, PrBinding.error_code | I5 | code_forge | forge | `packages/dsh-agent-studio/forge/pr-reactions.mjs::control` |
| `openPreview(workspace_id: string, port: int)` | 校验端口合法性（1024..65535 且硬禁 18080）、配额与反向 WS 在线态，按需拉起专用 /agent-studio/preview-ws 并验证沙箱 preview.sock 桥接就绪后签发短时预览租约 | PreviewSession, Environment | PreviewState: opening→active；创建 PreviewSession；改 PreviewSession.error_code | I5 | — | preview | `packages/dsh-agent-studio/preview/preview-service.mjs::open` |
| `closePreview(preview_id: string)` | 由所有者显式关闭或由运行时在环境挂起/移除、主机断线及租约到期时立即吊销预览租约、断开全部活跃 HTTP/WS 代理流并记入审计 | PreviewSession | PreviewState: active→closed；改 PreviewSession.error_code | I5 | — | preview | `packages/dsh-agent-studio/preview/preview-service.mjs::close` |
| `manageAutopilotRule(rule_id: string?, name: string?)` | 创建、更新、暂停、恢复或软删除 AutopilotRule，校验 Cron 频次下限（>=5 分钟）、审批超时硬禁 auto_allow 及凭据引用格式，或取消进行中的 AutopilotRun | AutopilotRule, AutopilotRun | AutopilotRuleState: enabled→paused；AutopilotRuleState: paused→enabled；AutopilotRuleState: enabled→removed；AutopilotRuleState: paused→removed；AutopilotRunState: queued→cancelled；AutopilotRunState: coding→cancelled；AutopilotRunState: verifying→cancelled；AutopilotRunState: awaiting_human→cancelled；创建 AutopilotRule；改 AutopilotRule.error_code | I5 | — | autopilot | `packages/dsh-agent-studio/automation/autopilot-service.mjs::createRule` |
| `triggerAutopilot(rule_id: string, trigger_key: string)` | 经 Cron skip-misfire、验签 Webhook（先验签后解析、不可信 Nonce 封装、发送者白名单守卫）或人工放行触发，在单事务内原子校验去重键、并发上限与日预算后推进 Coder->物理只读 Verifier 编排与审批超时拒止 | AutopilotRule, AutopilotRun | AutopilotRunState: queued→coding；AutopilotRunState: queued→verifying；AutopilotRunState: queued→awaiting_human；AutopilotRunState: coding→verifying；AutopilotRunState: coding→awaiting_human；AutopilotRunState: coding→completed；AutopilotRunState: coding→failed；AutopilotRunState: verifying→coding；AutopilotRunState: verifying→completed；AutopilotRunState: verifying→awaiting_human；AutopilotRunState: verifying→failed；AutopilotRunState: awaiting_human→queued；创建 AutopilotRun；改 AutopilotRun.verdict, AutopilotRun.error_code | I5 | — | autopilot | `packages/dsh-agent-studio/automation/autopilot-service.mjs::handleWebhook` |
| `runReadOnlyVerifier(workspace_id: string, backend: string?)` | 在目标执行主机拉起挂载 /workspace:ro 的临时 --network none Docker 沙箱（经 Go Daemon 与 DaemonClient 能力协商 Fail-Closed 校验），执行独立模型/后端审查并解析结构化结论，退出后自动销毁临时容器 | Environment, Host | [编排]；编排 dispatchAgentRun → controlAgentRun | I5 | — | autopilot | `packages/dsh-agent-studio/automation/verifier-runner.mjs::runReadOnlyVerifier` |
| `manageNotificationChannel(channel_id: string?, sub_id: string?)` | 订阅或吊销 WebPush 设备（校验端点防 SSRF）以及创建、更新、启停、测试或删除 IM 通知通道（Mode 7B 强制必填操作人白名单与验签 CredentialRef） | PushSubscription, NotificationChannel | PushSubscriptionState: active→revoked；NotificationChannelState: enabled→paused；NotificationChannelState: paused→enabled；NotificationChannelState: enabled→removed；NotificationChannelState: paused→removed；创建 PushSubscription；创建 NotificationChannel | I5 | push_and_im | notify | `packages/dsh-agent-studio/notify/notify-service.mjs::createChannel` |
| `handleMobileApprovalCallback(channel_id: string, action_nonce: string)` | 校验 Mode 7B IM 平台加密签名、时间戳窗口、操作人白名单与一次性 128-bit approval_nonces 原子核销（同时吊销同审批兄弟按钮），再以确定性 op_id 委托既有 controlAgentRun 执行幂等审批 | NotificationChannel, AgentRun | [编排]；编排 controlAgentRun | I5 | push_and_im | notify | `packages/dsh-agent-studio/notify/notify-service.mjs::handleImCallback` |

### 自动触发

| 动作 | 什么时候 | 一致性 | 执行者 |
| --- | --- | --- | --- |
| `connectEnvironment` | 进入 ChannelState.suspended 满 1s | 定时、等待，或事后执行（最终一致） | owner, orchestrator, runtime |

### K5 规则

| 编号 | 类型 | 规则 | 约束 | 为什么 | 由什么强制 |
| --- | --- | --- | --- | --- | --- |
| I1 | 不变量 | 非移除主机按 (principal_id, name) 唯一，非移除环境按 (principal_id, host_id, remote_root) 唯一，就绪档案按 (principal_id, name) 唯一，且 anchor_path 全表唯一 | Host.name, Environment.remote_root, Environment.anchor_path, Profile.name | — | `packages/dsh-agent-studio/store.mjs::hosts_live_name`, `packages/dsh-agent-studio/store.mjs::workspaces_live`, `packages/dsh-agent-studio/store.mjs::environment_profiles_name` |
| I2 | 不变量 | 单版本 Profile 仅存目标分流规则、借鉴 dsh 的多协议模型目录（并强制校验每个 AgentBackend 的协议兼容性）、全局 skills/MCP/plugins、AGENT_STUDIO_* 密文引用与普通环境变量；拒绝明文密钥及 PATH/LD_* 等高危宿主变量 | Profile.egress_rules, Profile.model_config, Profile.skills, Profile.mcp_servers, Profile.plugins, Profile.secrets, Profile.env | 消除多版本过度设计（Q9=A）并在保存期拦截后端不支持的模型协议与明文密钥泄漏 | `packages/dsh-agent-studio/profiles/profile-service.mjs::normalizeContent`, `packages/dsh-agent-studio/profiles/profile-service.mjs::create`, `packages/dsh-agent-studio/profiles/profile-service.mjs::update` |
| I3 | 不变量 | 跨重启 Fail-Closed（Q2=B）：挂起、世代不符或已移除（持久化墓碑）环境的一切项目访问与 Sidebar 桥接必须显式报错拒绝，绝不静默回退到中央空锚点或伪装成成功空值（Q6=B） | Environment.tombstone, EnvironmentChannel | 防止断线、删环境或重启后读写误落中央机器，同时修补现有 Sidebar 桥接绕过移除墓碑的漏洞 | `packages/dsh-agent-studio/router/session-router.mjs::forCwd`, `packages/dsh-agent-studio/router/session-router.mjs::serving`, `packages/dsh-agent-studio/router/session-router.mjs::suspendWorkspace`, `packages/dsh-agent-studio/router/agent-run.mjs::resolveExecutionEnv`, `packages/dsh-agent-studio/providers/workspace-provider.mjs::openAndBind`, `packages/dsh-agent-studio/providers/workspace-provider.mjs::connect` |
| I4 | 不变量 | 不静默换机或顶替容器：打开通道或派发任务必须匹配已接受的主机身份与环境世代；换机或外部删容器必须递增 generation 并隔离旧会话，仅显式确认或对账后可恢复 | Host.identity, Host.generation, Environment.generation, EnvironmentChannel.generation | 防止同名别名指向新机器或手工重建容器后把旧会话指令与文件误发到错误的执行环境 | `packages/dsh-agent-studio/providers/host-provider.mjs::openEnvironment`, `packages/dsh-agent-studio/providers/host-provider.mjs::refresh`, `packages/dsh-agent-studio/providers/host-provider.mjs::verify`, `packages/dsh-agent-studio/providers/workspace-provider.mjs::openAndBind`, `packages/dsh-agent-studio/providers/workspace-provider.mjs::connect` |
| I5 | 授权 | 仅经中央 dsh Connection 认证的部署所有者（owner）及经其授权的中央总控 Agent（orchestrator）可调用管理、配置下发与多沙箱调度接口，且两者受同一套授权与审计约束 | Host.principal_id, Environment.principal_id, Profile.principal_id；角色 owner, orchestrator | 单人受控基础设施必须守住入口鉴权并让总控 Agent 与人工操作同权同审 | `packages/dsh-agent-studio/plugin.mjs::principalOf` |
| I6 | 前置 | 主机下仍有任意非移除环境（含 creating/ready/failed/unknown）时禁止移除该主机，且守卫必须下沉到 HostProvider/存储边界 | Host, Environment | 现有实现只在 plugin.mjs 查了 ready 工作区且 HostProvider.remove 未守卫，须彻底收口 | `packages/dsh-agent-studio/providers/host-provider.mjs::host-has-workspaces`, `packages/dsh-agent-studio/cli/rpc-dispatch.mjs::host-has-workspaces` |
| I7 | 前置 | 仅处于 ready 状态的主机允许创建环境；创建 Docker 沙箱还要求 Host.docker_ready 为真 | Host.state, Host.docker_ready | 避免向未核验通过或无 Docker 能力的主机下发环境与容器创建指令 | `packages/dsh-agent-studio/providers/workspace-provider.mjs::create` |
| I8 | 前置 | 仍被主机绑定的环境档案禁止移除 | Profile, Host.profile_id | — | `packages/dsh-agent-studio/profiles/profile-service.mjs::remove` |
| I9 | 不变量 | 数据库打开与离线恢复拒绝高于当前代码支持版本的 SQLite 库，绝不静默降级损坏数据 | Host, Environment, Profile | 回滚或混用旧版二进制打开新版库会导致表结构损坏，必须 fail-closed 拒绝 | `packages/dsh-agent-studio/store.mjs::CURRENT_SCHEMA_VERSION`, `scripts/dev/schema-version.test.mjs` |
| I10 | 不变量 | 隔离下发、外置代理防绕过与零明文密钥入容器：非密文配置与预装 skills/MCP/plugins 仅落主机只读托管隔离目录不污染宿主；沙箱强制 --network none + 挂载容器外 Egress Gateway UDS，目标分流规则、上游代理账密与模型/Git/远程 MCP 真实凭据永不进容器（仅外置网关注入，非 HTTP 业务密文按白名单仅内存注入）；改档案立即同步并重建连接（Q1=C、Q9=A）；托管工作区副本（~/.agent-studio/worktrees/<env_id>）仅授权对应 env_id 沙箱挂载且禁止手动注册，运行期仅在容器内检查，停止后宿主机执行 .git 结构与配置预检 | Profile.egress_rules, Profile.model_config, Profile.skills, Profile.mcp_servers, Profile.plugins, Profile.secrets, Profile.env, Host.managed_config_dir | 容器内代理易被绕过且易泄露凭据；只有容器外 Egress Gateway 才能做到分流不可绕过与密钥永不进容器 | `daemon/internal/egress/gateway.go`, `daemon/internal/sandbox/docker.go`, `daemon/internal/syncer/syncer.go`, `daemon/internal/egress/gateway_test.go`, `scripts/dev/daemon-rpc.test.mjs` |
| I11 | 不变量 | 执行端进程保活与事件续传：中央断线或重启时 Go Host Daemon 不终止托管中的沙箱 Code Agent 与 PTY，所有结构化输出与审批请求按单调 seq 写入主机环形缓冲，重连携带 last_seq 无缝续播且不重放已提交副作用 | AgentRun.last_seq, AgentRun.pending_approval_id | 解决现有裸 stdio 管道一断线任务即失联的核心短板，由 Go Host Daemon 环形缓冲与幂等审批落地强制 | `packages/dsh-agent-studio/router/agent-run.mjs::applyEvent`, `packages/dsh-agent-studio/router/agent-run-bindings.mjs::claimDispatchRegistration`, `packages/dsh-agent-studio/router/agent-run-bindings.mjs::claimControlOp`, `packages/dsh-agent-studio/providers/workspace-provider.mjs::openAndBind`, `packages/dsh-agent-studio/hosts/daemon-client.mjs::attachActiveRuns`, `daemon/internal/ringbuf/ringbuf.go::Buffer`, `daemon/internal/runner/runner_test.go`, `scripts/dev/daemon-rpc.test.mjs`, `scripts/dev/step3-control-plane.test.mjs` |
| I12 | 不变量 | 不可信 Forge 外部输入隔离与受保护路径守卫：所有 CI 日志、Check 摘要与 PR/MR 评论均属不可信外部数据，入库与派发前强制截断、剥离 ANSI/BiDi/HTML 注释、二次密文脱敏并封装于随机 Nonce 数据信封；Forge Token 仅经宿主机 EgressGateway 内存注入永不进容器；自动修复触及受保护路径（.github/workflows/**、.gitlab-ci.yml、.agent-studio/**、kernel.yaml、KERNEL.md）时必须阻断自动推送并升级人工审批 | PrBinding.active_run_id | 防止 CI 日志、第三方依赖输出或外部评论 Prompt Injection 劫持 Agent 篡改 CI 流水线或窃取凭据 | `packages/dsh-agent-studio/forge/forge-sanitize.mjs`, `packages/dsh-agent-studio/forge/pr-helpers.mjs`, `packages/dsh-agent-studio/profiles/forge-schema.mjs`, `daemon/internal/egress/forge_proxy.go`, `daemon/internal/rpc/profile_secrets.go`, `packages/dsh-agent-studio/forge/pr-reactions.test.mjs`, `scripts/dev/m4-pr-reactions.test.mjs` |
| I13 | 不变量 | PR 自动反应去重与累计预算边界：事件去重键 (binding_id, event_kind, head_sha, source_id) 与累计预算 pr_bindings.auto_rounds_used < max_auto_rounds（默认 3，跨 head_sha 永不重置，仅人工重置可续额）严格分离；非白名单评审评论绝不自动派发；绝不默认自动合并 PR | PrBinding.auto_rounds_used, PrBinding.state | 杜绝每次自动提交刷新 head_sha 造成无限自修死循环，并防止外部贡献者评论越权触发执行或未经人工审批误合并 | `packages/dsh-agent-studio/store.mjs::pr_bindings`, `packages/dsh-agent-studio/forge/pr-reactions.mjs::consumeAutoRoundBudget`, `packages/dsh-agent-studio/forge/pr-reactions.test.mjs`, `scripts/dev/m4-pr-reactions.test.mjs` |
| I14 | 不变量 | 零打洞端口预览隔离与防反弹守卫：沙箱预览仅经每环境独立只读挂载 preview.sock（零令牌入容器）与专用 /agent-studio/preview-ws 承载（绝不复用 /agent-studio/daemon-ws 影响 N2/I11）；容器与宿主机双重硬阻断 18080 及 EgressGateway/dsh 敏感回环端口；Mode 5A 独立 eTLD+1 域经一次性 handoff 换取 __Host-as_preview 并在进沙箱前剥离预览 Cookie 与主站 Authorization；Mode 5B 对全响应强制覆写 CSP sandbox（严禁 allow-same-origin）并双向剥离 Cookie/Authorization/Set-Cookie；环境挂起或删除立即吊销全部预览返 410 | PreviewSession.target_port, PreviewSession.mode | 在维持 --network none 与 I10 零凭据入容器底线的前提下，防止回环反弹访问网关凭据路由、防止主站 Cookie 泄漏与 cookie tossing，并隔离重负载流量保护控制面时延 | `daemon/internal/preview/policy.go`, `daemon/internal/preview/bridge_client.go`, `daemon/internal/preview/hub.go`, `daemon/internal/preview/channel.go`, `packages/dsh-agent-studio/preview/preview-service.mjs`, `packages/dsh-agent-studio/preview/preview-proxy.mjs`, `packages/dsh-agent-studio/preview/preview.test.mjs`, `scripts/dev/m5-sandbox-preview.test.mjs` |
| I15 | 不变量 | 机械只读 Verifier 与无人值守审批超时 Fail-Closed 守卫：Verifier 沙箱必须在 Linux 挂载层强制 /workspace:ro 与 agent-studio.read_only=true（且 DaemonClient 校验 daemon.info.sandbox_read_only_support 与创建回执，旧守护进程立拒）；跨环境验证源 verify_source_env_id 仅在 workspace_read_only=true 且严格匹配目标托管 worktree 非符号链接目录时放行；无人值守审批超时仅允许 deny 或 interrupt（Schema 硬禁 auto_allow），缺失或非法 Verifier 结论一律降级 needs_human | AutopilotRule.approval_on_timeout, AutopilotRun.verdict | 确保 Verifier 物理级不可篡改代码或测试凑绿，并杜绝无人值守任务无限挂起或静默自动批准危险命令 | `daemon/internal/sandbox/verifier_mount.go`, `packages/dsh-agent-studio/hosts/daemon-client.mjs`, `packages/dsh-agent-studio/automation/verifier-runner.mjs`, `packages/dsh-agent-studio/automation/autopilot-helpers.mjs`, `packages/dsh-agent-studio/automation/autopilot.test.mjs`, `scripts/dev/m6-autopilot-verifier.test.mjs` |
| I16 | 不变量 | 验签入站 Webhook 防重放、不可信载荷隔离与 Autopilot 有界预算：Webhook 必须在解析 JSON 前完成基于 CredentialRef 的恒定时间加密验签（含时间戳偏斜校验），以 UNIQUE(rule_id, trigger_key) 幂等防重放，外部载荷经清洗脱敏封装于随机 Nonce 信封；GitHub/GitLab 未命中发送者白名单一律挂起 awaiting_human；Cron 强制 >=5 分钟间隔且重启 skip-misfire；严格执行单规则/全局并发上限、UTC 日预算、冷却间隔与连续 3 次基础故障熔断 | AutopilotRule.daily_run_cap, AutopilotRun.trigger_key | 防止未认证入站滥用、Webhook 重放风暴、Prompt Injection 与失控算力消耗 | `packages/dsh-agent-studio/automation/cron-parser.mjs`, `packages/dsh-agent-studio/automation/webhook-guard.mjs`, `packages/dsh-agent-studio/automation/autopilot-service.mjs`, `packages/dsh-agent-studio/automation/autopilot.test.mjs`, `scripts/dev/m6-autopilot-verifier.test.mjs` |
| I17 | 不变量 | 零泄露移动推送、端点防 SSRF 与一次性签名审批守卫：WebPush 载荷经纯 Node RFC 8291/8292 加密且严禁包含原始命令、diff 或密文；订阅端点强制公网 HTTPS 且拒绝回环/私网/元数据 IP；Mobile PWA 页面强制 I5 owner 认证；Mode 7B IM 交互回调强制平台签名、非空操作人白名单、SQLite 原子单次核销 approval_nonces（重放返 410），高危或截断审批隐藏 Allow 按钮强制回 PWA 审阅完整命令（#162）并复用 I11 幂等 op_id | PushSubscription.endpoint, NotificationChannel.callback_mode | 避免第三方推送网关或聊天记录泄露代码与凭据，防止 SSRF 与群聊越权/重放误批危险操作 | `packages/dsh-agent-studio/notify/webpush-crypto.mjs`, `packages/dsh-agent-studio/notify/im-adapters.mjs`, `packages/dsh-agent-studio/notify/mobile-pwa.mjs`, `packages/dsh-agent-studio/notify/notify-service.mjs`, `packages/dsh-agent-studio/notify/notify.test.mjs`, `scripts/dev/m7-mobile-approval.test.mjs` |

不变量由谁守住：改了它约束的数据的动作，都可能让它不成立。

| 不变量 | 可能破坏它的动作 | 怎么守住 |
| --- | --- | --- |
| I1 | applyProfile（创建 Profile、写 Profile.name；例子 E9）；registerHost（创建 Host；例子 E1）；createEnvironment（创建 Environment；例子 E4） | 结构上破坏不了：`packages/dsh-agent-studio/store.mjs::hosts_live_name`, `packages/dsh-agent-studio/store.mjs::workspaces_live`, `packages/dsh-agent-studio/store.mjs::environment_profiles_name` |
| I2 | applyProfile（创建 Profile、写 Profile.egress_rules、写 Profile.model_config、写 Profile.skills、写 Profile.mcp_servers、写 Profile.plugins、写 Profile.secrets、写 Profile.env；例子 E9） | 这些动作都要调用 `normalizeContent`, `create`, `update`（检查器核对） |
| I3 | createEnvironment（创建 Environment、创建 EnvironmentChannel、失败 F2 时停在 ChannelState.suspended）；removeEnvironment（写 Environment.tombstone、写 EnvironmentChannel.code；例子 E8）；connectEnvironment（迁移 ChannelState、失败 F2 时停在 ChannelState.suspended、失败 F3 时停在 ChannelState.suspended、写 EnvironmentChannel.generation、写 EnvironmentChannel.code；例子 E6）；suspendEnvironment（迁移 ChannelState、写 EnvironmentChannel.code；例子 E7）；reconcileEnvironments（失败 F2 时停在 ChannelState.suspended、失败 F3 时停在 ChannelState.suspended、写 EnvironmentChannel.code）；dispatchAgentRun（失败 F2 时停在 ChannelState.suspended、失败 F3 时停在 ChannelState.suspended）；controlAgentRun（失败 F2 时停在 ChannelState.suspended） | 这些动作都要调用 `forCwd`, `serving`, `suspendWorkspace`, `resolveExecutionEnv`, `openAndBind`, `connect`（检查器核对） |
| I4 | registerHost（创建 Host、写 Host.identity）；refreshHost（写 Host.identity、写 Host.generation；例子 E2）；createEnvironment（创建 Environment、写 Environment.generation、创建 EnvironmentChannel）；connectEnvironment（写 EnvironmentChannel.generation；例子 E5, E6）；reconcileEnvironments（写 Environment.generation） | 这些动作都要调用 `openEnvironment`, `refresh`, `verify`, `openAndBind`, `connect`（检查器核对） |
| I9 | applyProfile（创建 Profile、写 Profile.name、写 Profile.egress_rules、写 Profile.model_config、写 Profile.skills、写 Profile.mcp_servers、写 Profile.plugins、写 Profile.secrets、写 Profile.env、写 Profile.sandbox_spec）；assignHostProfile（写 Host.profile_id、写 Host.managed_config_dir）；removeProfile（迁移 ProfileState）；registerHost（创建 Host、迁移 HostState、失败 F1 时停在 HostState.failed、写 Host.identity、写 Host.arch、写 Host.daemon_sha256、写 Host.docker_ready、写 Host.profile_id、写 Host.managed_config_dir、写 Host.error_code）；refreshHost（迁移 HostState、失败 F1 时停在 HostState.failed、写 Host.generation、写 Host.identity、写 Host.arch、写 Host.daemon_sha256、写 Host.docker_ready、写 Host.profile_id、写 Host.managed_config_dir、写 Host.error_code）；removeHost（迁移 HostState、写 Host.profile_id）；createEnvironment（创建 Environment、写 Environment.container_id、写 Environment.dsh_workspace_id、写 Environment.generation、迁移 EnvironmentState、失败 F4 时停在 EnvironmentState.unknown、失败 F7 时停在 EnvironmentState.failed、写 Environment.error_code）；removeEnvironment（迁移 EnvironmentState、失败 F4 时停在 EnvironmentState.unknown、失败 F5 时停在 EnvironmentState.ready、写 Environment.tombstone）；reconcileEnvironments（写 Environment.container_id、写 Environment.generation、迁移 EnvironmentState、失败 F4 时停在 EnvironmentState.unknown、失败 F7 时停在 EnvironmentState.failed、写 Environment.error_code） | 结构上破坏不了：`packages/dsh-agent-studio/store.mjs::CURRENT_SCHEMA_VERSION` |
| I10 | applyProfile（创建 Profile、写 Profile.egress_rules、写 Profile.model_config、写 Profile.skills、写 Profile.mcp_servers、写 Profile.plugins、写 Profile.secrets、写 Profile.env；例子 E9）；assignHostProfile（写 Host.managed_config_dir；例子 E10）；registerHost（创建 Host、写 Host.managed_config_dir；例子 E1）；refreshHost（写 Host.managed_config_dir；例子 E2） | 例子验证 |
| I11 | connectEnvironment（写 AgentRun.last_seq）；dispatchAgentRun（创建 AgentRun、写 AgentRun.last_seq、写 AgentRun.pending_approval_id；例子 E15）；controlAgentRun（写 AgentRun.last_seq、写 AgentRun.pending_approval_id；例子 E18） | 这些动作都要调用 `applyEvent`, `claimDispatchRegistration`, `claimControlOp`, `openAndBind`, `attachActiveRuns`, `Buffer`（检查器核对） |
| I12 | bindPullRequest（创建 PrBinding；例子 E22）；reactToPullRequest（写 PrBinding.active_run_id；例子 E20, E21） | 例子验证 |
| I13 | removeEnvironment（迁移 PrBindingState）；bindPullRequest（创建 PrBinding、失败 F11 时停在 PrBindingState.paused）；reactToPullRequest（写 PrBinding.auto_rounds_used、迁移 PrBindingState、失败 F11 时停在 PrBindingState.paused；例子 E20, E21）；controlPullRequestBinding（写 PrBinding.auto_rounds_used、迁移 PrBindingState、失败 F11 时停在 PrBindingState.paused；例子 E23） | 结构上破坏不了：`packages/dsh-agent-studio/store.mjs::pr_bindings` |
| I14 | openPreview（创建 PreviewSession；例子 E24） | 例子验证 |
| I15 | manageAutopilotRule（创建 AutopilotRule；例子 E28）；triggerAutopilot（创建 AutopilotRun、写 AutopilotRun.verdict；例子 E27） | 例子验证 |
| I16 | manageAutopilotRule（创建 AutopilotRule；例子 E28）；triggerAutopilot（创建 AutopilotRun；例子 E26） | 例子验证 |
| I17 | manageNotificationChannel（创建 PushSubscription、创建 NotificationChannel；例子 E30） | 例子验证 |

### K6 权限与归属

| 角色 | 类型 | 是谁 | 能触发的动作 |
| --- | --- | --- | --- |
| `owner` | human | 经中央 dsh Connection 认证的唯一所有者（通过 Web 控制面或 CLI 使用单会话直驱与全局管理） | selectHost, applyProfile, assignHostProfile, removeProfile, registerHost, refreshHost, removeHost, createEnvironment, removeEnvironment, connectEnvironment, reconcileEnvironments, switchSessionModel, executeOnEnvironment, dispatchAgentRun, controlAgentRun, accessEnvironmentFiles, operateEnvironmentGit, bindPullRequest, reactToPullRequest, controlPullRequestBinding, openPreview, closePreview, manageAutopilotRule, triggerAutopilot, runReadOnlyVerifier, manageNotificationChannel, handleMobileApprovalCallback |
| `orchestrator` | system | 运行在中央 dsh 控制面会话中的全局调度 Agent，持有全部主机/沙箱/Profile 视角，通过统一 studio_* 工具前缀（避免与 ds-harness-remote 的 remote_* 冲突）及与人一致的控制面 API 与审计链路完成配置下发、选机启沙箱及多沙箱 Code Agent 并行调度 | selectHost, applyProfile, assignHostProfile, removeProfile, registerHost, refreshHost, removeHost, createEnvironment, removeEnvironment, connectEnvironment, reconcileEnvironments, switchSessionModel, dispatchAgentRun, controlAgentRun, accessEnvironmentFiles, operateEnvironmentGit, bindPullRequest, reactToPullRequest, controlPullRequestBinding, openPreview, closePreview, manageAutopilotRule, triggerAutopilot, runReadOnlyVerifier, manageNotificationChannel, handleMobileApprovalCallback |
| `runtime` | system | 中央插件内部的启动自动对账、断线检测与瞬时故障指数退避重连调度器 | connectEnvironment, suspendEnvironment, reconcileEnvironments, reactToPullRequest, closePreview, manageAutopilotRule |
| `automation` | system | 绑定于唯一部署所有者 principal_id 的受控系统角色，仅能通过 Cron 调度或经加密签名验证的 POST /agent-studio/webhooks/:rule_id 触发已启用的 AutopilotRule 并全量审计，绝不可访问通用 owner_rpc 或任意主机接口（M6） | triggerAutopilot, runReadOnlyVerifier, handleMobileApprovalCallback |

| 对象 | 归属属性 | 租户属性 | 谁看得见 |
| --- | --- | --- | --- |
| `Host` | principal_id | — | owner, orchestrator |
| `Profile` | principal_id | — | owner, orchestrator |
| `Environment` | principal_id | — | owner, orchestrator |
| `PrBinding` | principal_id | — | owner, orchestrator |
| `PreviewSession` | principal_id | — | owner, orchestrator |
| `AutopilotRule` | principal_id | — | owner, orchestrator, automation |
| `AutopilotRun` | principal_id | — | owner, orchestrator, automation |
| `PushSubscription` | principal_id | — | owner |
| `NotificationChannel` | principal_id | — | owner |

### K7 一致性与并发

| 动作 | 原子 | 幂等键 | 并发控制 |
| --- | --- | --- | --- |
| `applyProfile` | 否 | natural | serial |
| `assignHostProfile` | 否 | natural | serial |
| `removeProfile` | 是 | none | serial |
| `registerHost` | 否 | none | none |
| `refreshHost` | 否 | natural | none |
| `removeHost` | 否 | none | none |
| `createEnvironment` | 否 | none | none |
| `removeEnvironment` | 否 | none | none |
| `connectEnvironment` | 否 | natural | serial |
| `suspendEnvironment` | 是 | natural | none |
| `reconcileEnvironments` | 否 | natural | serial |
| `switchSessionModel` | 是 | natural | serial |
| `dispatchAgentRun` | 否 | op_id | serial |
| `controlAgentRun` | 否 | op_id | serial |
| `bindPullRequest` | 否 | natural | serial |
| `reactToPullRequest` | 否 | natural | serial |
| `controlPullRequestBinding` | 是 | natural | serial |
| `openPreview` | 否 | none | none |
| `closePreview` | 是 | natural | serial |
| `manageAutopilotRule` | 是 | none | none |
| `triggerAutopilot` | 是 | trigger_key | none |
| `runReadOnlyVerifier` | 否 | none | none |
| `manageNotificationChannel` | 是 | none | none |
| `handleMobileApprovalCallback` | 是 | action_nonce | none |

### K8 失败语义

| 编号 | 动作 | 原因 | 系统行为 | 对象停在 | 用户看到 | 错误类型 |
| --- | --- | --- | --- | --- | --- | --- |
| F1 | registerHost, refreshHost | unavailable（openssh） | fail | HostState.failed | ssh-unreachable / ssh-auth-failed / ssh-host-key-failed（永久认证或主机密钥错不自动重试） | `packages/dsh-agent-studio/hosts/ssh-host.mjs::sshFailureCode` |
| F2 | createEnvironment, connectEnvironment, reconcileEnvironments, dispatchAgentRun, controlAgentRun | unavailable（openssh） | fail | ChannelState.suspended | channel-disconnected / host-unreachable（中央 fail-closed 拒回退；执行端 Host Daemon 保活运行中的 AgentRun，重连按 last_seq 续播） | `packages/dsh-agent-studio/hosts/ssh-host.mjs::sshFailureCode` |
| F3 | connectEnvironment, reconcileEnvironments, dispatchAgentRun | conflict（docker_engine） | fail | ChannelState.suspended | host-identity-changed / container-destroyed-externally（递增 generation、停止自动重连，须显式确认或重建） | `packages/dsh-agent-studio/providers/host-provider.mjs::StudioError` |
| F4 | createEnvironment, removeEnvironment, reconcileEnvironments | partial（docker_engine） | fail | EnvironmentState.unknown | environment-result-unknown（严禁自动盲目重放，可经 reconcileEnvironments 按容器标签对账或 removeEnvironment 一键清理） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F5 | removeEnvironment | conflict（dsh_core） | fail | EnvironmentState.ready | workspace-in-use（严格先校验删除 dsh 登记，失败时不提前清空 Git/传输态，环境保持 ready） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F6 | switchSessionModel, dispatchAgentRun | invalid（dsh_core） | fail | RunState.failed | credential-not-configured / incompatible-backend-protocol（一律返回显式 typed error，绝不伪装成空结果，见 Q6=B） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F7 | createEnvironment, reconcileEnvironments | partial（dsh_core） | fail | EnvironmentState.failed | workspace-create-failed（清理锚点并标记 failed，可经 reconcileEnvironments 自动补偿或 removeEnvironment 清理） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F8 | selectHost, assignHostProfile | unavailable（openssh） | degrade | — | host-unreachable / host-profile-sync-failed（选机显式归入 excluded，档案同步报错不静默吞错且可重试） | `packages/dsh-agent-studio/hosts/ssh-host.mjs::sshFailureCode` |
| F9 | registerHost, refreshHost | unavailable（docker_engine） | degrade | — | docker-unavailable（标记 Host.docker_ready=false，仅禁建 Docker 沙箱，不阻塞裸机主机工作区） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F10 | registerHost, refreshHost, assignHostProfile | unavailable（dsh_core） | degrade | — | credential-missing（非密文配置与档案绑定正常落盘，缺失密文显式标 missing 并在外置网关/启动对应后端或远程 MCP 时拒绝） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F11 | bindPullRequest, reactToPullRequest, controlPullRequestBinding | unavailable（code_forge） | degrade | PrBindingState.paused | forge-unavailable / forge-rate-limited / credential-missing（显式退避或暂停监听，绝不静默吞错或绕过白名单） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F12 | openPreview, closePreview | unavailable | fail | PreviewState.closed | preview-bridge-unsupported / preview-port-forbidden / preview-port-unreachable / preview-quota-exceeded / preview-requires-reverse-ws（或代理层 410/503，绝不放行非法端口或复用旧容器流） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F13 | triggerAutopilot, runReadOnlyVerifier | rejected（违反 I16） | fail | AutopilotRunState.awaiting_human | 401 unauthorized / 429 autopilot-quota-exceeded / autopilot-approval-timeout / autopilot-circuit-open / sandbox-read-only-unsupported（绝不静默降级为 :rw 或自动放行审批） | `packages/dsh-agent-studio/store.mjs::StudioError` |
| F14 | manageNotificationChannel, handleMobileApprovalCallback | unavailable（push_and_im） | fail | PushSubscriptionState.revoked | notify-endpoint-forbidden / 401 unauthorized / 403 forbidden / 410 nonce-expired-or-replayed（失效 WebPush 订阅自动吊销，高危审批回退 PWA） | `packages/dsh-agent-studio/store.mjs::StudioError` |

## 4. 承诺：对外承诺了什么（不可逆）

### K9 对外契约

| 契约 | 形式 | 暴露 | 唯一来源 | 兼容策略 | 谁在依赖 |
| --- | --- | --- | --- | --- | --- |
| `dsh_runtime_seam` | lib | executeOnEnvironment, accessEnvironmentFiles | `packages/dsh-agent-studio/router/agent-routing.mjs` | 只增不改 | dsh 原生 Agent, Claude Code 插件, Codex 插件, Agy 适配层, OpenCode 2.0 适配层, 浏览器终端 |
| `daemon_rpc` | rpc | registerHost, refreshHost, assignHostProfile, createEnvironment, removeEnvironment, connectEnvironment, reconcileEnvironments, dispatchAgentRun, controlAgentRun, bindPullRequest, reactToPullRequest | `daemon/proto/daemon-rpc.v1.json` | 只增不改 | 中央 Studio 插件, Host Daemon (Go) |
| `owner_rpc` | rpc | selectHost, applyProfile, assignHostProfile, removeProfile, registerHost, refreshHost, removeHost, createEnvironment, removeEnvironment, connectEnvironment, reconcileEnvironments, switchSessionModel, dispatchAgentRun, controlAgentRun, accessEnvironmentFiles, operateEnvironmentGit, bindPullRequest, reactToPullRequest, controlPullRequestBinding, manageAutopilotRule, triggerAutopilot, runReadOnlyVerifier, manageNotificationChannel, handleMobileApprovalCallback | `packages/dsh-agent-studio/plugin.mjs` | 只增不改 | Web 控制面板, agent-studio CLI, 中央总控 Agent (MCP) |
| `owner_events` | http | registerHost, createEnvironment, dispatchAgentRun, controlAgentRun, reactToPullRequest, openPreview, closePreview, manageAutopilotRule, triggerAutopilot, runReadOnlyVerifier | `packages/dsh-agent-studio/cli/owner-events.mjs` | 只增不改 | Web 控制面板, 全局侧栏徽章与会话审批条 |
| `preview_proxy` | http | openPreview, closePreview | `packages/dsh-agent-studio/preview/preview-proxy.mjs` | 只增不改 | 所有者浏览器, Go Host Daemon preview tunnel |
| `sidebar_bridge` | http | accessEnvironmentFiles, operateEnvironmentGit | `packages/dsh-agent-studio/sidebar/bridge.mjs` | 只增不改 | dsh-better-sidebar |
| `autopilot_webhook` | http | triggerAutopilot | `packages/dsh-agent-studio/automation/webhook-guard.mjs` | 只增不改 | GitHub Webhooks, GitLab Webhooks, 自有签名 CI 回调 |
| `mobile_approval` | http | manageNotificationChannel, handleMobileApprovalCallback | `packages/dsh-agent-studio/notify/mobile-pwa.mjs` | 只增不改 | 所有者手机浏览器 PWA, 飞书/Slack/Telegram/钉钉回调 |
| `sqlite_schema` | db | Host, Profile, Environment, PrBinding, AutopilotRule, AutopilotRun, PushSubscription, NotificationChannel | `packages/dsh-agent-studio/store.mjs` | 版本化 | 中央 Studio 插件, CLI state 备份恢复 |

### K10 外部依赖

| 依赖 | 用途 | 我们的假设 | 端口（只许在这里用） | 包 | 失效时 | 可替换 |
| --- | --- | --- | --- | --- | --- | --- |
| `dsh_core` | 中央 dsh 宿主（认证、原生会话/消息流/审批卡、dsh-llm-pi-ai 模型配置范式、workspaceRegistry、credentials、webServer） | 单一部署所有者认证模型；workspaceRegistry 拒绝删除活跃工作区；凭据库可按引用实时更新与解析 | `packages/dsh-agent-studio/plugin.mjs` | @deepseek-ai/dsh-home-paths, @deepseek-ai/dsh-llm, @deepseek-ai/dsh-scope | F5, F6, F10, F7 | 不能 |
| `docker_engine` | 执行主机上的 Docker 引擎，由 Go Host Daemon 直接经本机 Docker Socket 调用，从 Docker Hub 或 GitHub Container Registry（ghcr.io）拉取多架构（linux/amd64、linux/arm64）沙箱基础镜像并创建 --network none 强隔离容器 | 主机具备可用 Docker 引擎（优先 Rootless，兼容传统 Docker 并在 UI 显式标注）；镜像由 Docker Hub / ghcr.io 分发（私仓凭据走 CredentialRef）；容器仅使用 --cap-drop=ALL、no-new-privileges、--network none 与资源上限，不挂 docker.sock 进沙箱 | `daemon/` | — | F3, F9, F4 | 困难 |
| `openssh` | 可选回退：OpenSSH 受控通道（StrictHostKeyChecking=yes、BatchMode=yes、ForwardAgent=no），仅用于无法外连中央时由中央主动上传校验静态 Go Host Daemon 并建立控制隧道；首选路径为守护进程反向 WebSocket，不依赖 SSH | 部署环境已配置受控 SSH 别名与 known_hosts；远端主机仅需 POSIX 环境即可拉起零依赖 Go Host Daemon | `packages/dsh-agent-studio/hosts/` | — | F1, F2, F8 | 容易 |
| `code_forge` | 代码托管平台 REST API（GitHub REST v3 / GitLab 及自建 GitLab REST v4），默认经执行主机 EgressGateway 受限只读代理 forge.request 访问（遵守 Profile.egress_rules 与内存凭据注入），显式配置时可选中央直连 | 支持条件 ETag（If-None-Match/304）轮询与速率限制响应头；自建 GitLab 可经执行主机代理或放行私网规则访问；默认仅需只读最小权限 Token | `daemon/internal/egress/forge_proxy.go`, `packages/dsh-agent-studio/forge/` | — | F11 | 容易 |
| `push_and_im` | 标准 WebPush 浏览器推送网关（APNs/FCM/Autopush）与可选飞书/Slack/Telegram/钉钉出站通知与回调接口，全部凭据经 CredentialRef 管理且外发仅含零密文最小摘要（M7、I17） | WebPush 订阅端点为公网 HTTPS 且支持 RFC 8291 aes128gcm 与 RFC 8292 VAPID；IM 平台回调提供可验证签名与不可伪造操作人 ID | `packages/dsh-agent-studio/notify/` | — | F14 | 容易 |

### K11 数据生命周期

| 对象 | 保留 | 删除 | 迁移 | 存量体检 |
| --- | --- | --- | --- | --- |
| `Host` | 软删除留存即可，不做复杂自动 GC（见 Q7） | soft | SQLite 向前迁移并拒绝高于代码版本的库；按 Q5 清理旧 v0.4 表耦合 | — |
| `Profile` | 软删除留存，单版本原地覆盖（见 Q7、Q9） | soft | 将旧版 environment_profile_versions 折叠收敛为单表当前态 | — |
| `Environment` | 软删除保留墓碑（见 Q2、Q7），锚点目录随移除删除 | soft | 兼容原 workspaces 表升级，补齐 kind/container_id/generation/tombstone 列 | — |
| `PrBinding` | 已关闭绑定的反应事件保留 30 天且每绑定上限 200 条（prunePrEvents）；移除环境时自动级联关闭活跃绑定 | soft | SQLite schema 15→16 新增 pr_bindings 与 pr_reaction_events 表 | — |
| `AutopilotRule` | 永久保留直至所有者软删除 | soft | — | — |
| `AutopilotRun` | 保留 30 天后定期清理 | hard | — | — |
| `PushSubscription` | 持续保留直至所有者退订或推送网关返回 404/410 自动吊销 | soft | — | — |
| `NotificationChannel` | 永久保留直至所有者软删除 | soft | — | — |

### K12 质量约束

| 编号 | 指标 | 阈值 | 约束谁 | 怎么测 |
| --- | --- | --- | --- | --- |
| N1 | 越界回退中央次数、沙箱绕过外置代理出网次数及明文 API Key 入容器次数 | 0（全部 fail-closed、沙箱 --network none 物理隔离且模型/Git 凭据只在容器外 Egress Gateway 注入） | router, daemon, sidebar_bridge | `scripts/dev/router.test.mjs`, `scripts/dev/sidebar-bridge.test.mjs` |
| N2 | 断线续传事件丢失数、未完上传泄漏数及工作区 100ms 合成 RTT 往返增量 | 0 丢失、0 泄漏且通过 workspace-latency.mjs --check-round-trips；首期须完成真实多主机与真实多后端模型验收 | daemon, data_plane, router | `scripts/dev/restart-recovery.test.mjs`, `scripts/bench/workspace-latency.mjs` |
| N3 | Go Host Daemon 跨架构静态构建与沙箱镜像多架构分发支持 | CGO_ENABLED=0 静态构建同时覆盖 linux/amd64 与 linux/arm64（无外部运行时依赖），且 Docker Hub / ghcr.io 沙箱镜像提供 linux/amd64 与 linux/arm64 多架构清单 | daemon | `daemon/Makefile`, `daemon/sandbox/Dockerfile`, `daemon/sandbox/build-multiarch.sh` |
| N4 | dsh 核心源码修改行数与升级兼容性（零 fork 纯插件边界） | 0 行修改 dsh 核心源码；全部集成仅走官方插件扩展点（ctx.llm.registerAdapter、ctx.tools、ctx.typertGateway、ctx.credentials、ctx.workspaceRegistry、UI slots、fs/subprocess provider），外部 4 后端直连 Go Host Daemon 不劫持第三方 spawn，每次升级 dsh 通过冒烟回归 | entry, router, dsh_runtime_seam | `scripts/dev/dsh-smoke.test.mjs` |

## 5. 证据：怎么知道它是对的

### K13 验收例子（测试在 `scripts/dev/`，测试名或注释里带编号）

**主场景用例**

- **E1** [S1] 给定一台未占用名称的新执行主机与一个就绪的单版本 Profile，当 `registerHost`，则部署并校验零依赖静态 Go Host Daemon 摘要与机器身份，同步非密文配置与预装 skills 到主机托管隔离目录、加载外置网关分流规则并转为 ready。（结束于 HostState.ready · 验证 I1, I10）
- **E2** [S5] 给定一台换机后身份变化或曾核验失败的主机，当 `refreshHost`，则重新校验 Go Host Daemon 与机器身份，换机递增 generation 并挂起旧环境，重载托管隔离目录与外置网关规则后进入 ready。（HostState.failed → HostState.ready · 验证 I4, I10）
- **E4** [S2] 给定一台 docker_ready=true 的 ready 主机与含目标分流规则和模型凭据引用的 Profile，当 `createEnvironment`，则创建 --network none 沙箱容器、挂载外置 Egress Gateway UDS 与托管只读配置目录，容器内直连公网/私网失败且 env/磁盘不含真实 API Key，成功转 ready。（结束于 EnvironmentState.ready · 验证 I1, I7, I10）
- **E5** [S3] 给定一个已就绪的执行环境，主机身份与世代一致，当 `connectEnvironment`，则单飞连上 Go Host Daemon、核验世代、刷新外置网关密文并绑定 SessionRouter，进入 connected。（ChannelState.connecting → ChannelState.connected · 验证 I4）
- **E6** [S5] 给定一个已挂起的沙箱在外部被手工 docker rm 删除，或所在主机身份已变更，当 `connectEnvironment`，则拒绝建连并递增 generation，返回 container-destroyed-externally 或 host-identity-changed，通道保持 suspended 且绝不回退中央。（验证 I3, I4 · 演示 F3）
- **E7** [S5] 给定一个正在运行 Code Agent 的沙箱通道突然断线（或中央 dsh 重启），当 `suspendEnvironment`，则中央进入 suspended 对新访问 fail-closed，但执行端 Go Host Daemon 保活运行中进程并缓存事件，重连携带 last_seq 无缝补播输出与待审批卡。（ChannelState.connected → ChannelState.suspended · 验证 I3, I11）
- **E8** [S5] 给定一个无活跃会话的 ready 环境，或处于 failed/unknown 的残余环境，当 `removeEnvironment`，则确认删 dsh 登记后销毁沙箱容器；普通裸机目录不动用户代码，若带受管 worktree_meta 则在脏/未推保护校验（或显式 force）后清理托管副本（不碰父仓库）；写入跨重启持久化墓碑并删锚点，重启后旧会话与 Sidebar 桥接仍返回 fail-closed 错误。（EnvironmentState.ready → EnvironmentState.removed · 验证 I3）
- **E9** [S1] 给定在控制面 UI 或总控会话提交含目标分流代理、dsh 风格多协议模型目录、全局 skills/MCP/plugins、密文引用与 env 的 Profile，当 `applyProfile`，则校验后端协议兼容性并拒绝明文密钥与高危变量，单版本原地更新（无 ProfileVersion 表）并立即同步已绑定主机与外置网关、重建连接生效。（结束于 ProfileState.ready · 验证 I1, I2, I10）
- **E10** [S1] 给定一台 ready 主机绑定或更新了 Profile，或中央凭据库轮换了 API Key / 远程 MCP Token，当 `assignHostProfile`，则更新主机只读托管隔离目录中的 skills/MCP/plugins 与后端投影配置（宿主原 ~/.claude/~/.codex/~/.config/opencode 未被改动），热刷新容器外 Egress Gateway 密文与分流规则并重建受影响连接生效。（验证 I10）
- **E12** [S5] 给定创建沙箱中途 SSH/Daemon 失联留下 unknown 记录，主机上容器可能已建或未建，当 `reconcileEnvironments`，则启动或显式对账读取主机容器标签，收敛到 ready 或 failed，绝不盲目重复建双份容器。（EnvironmentState.unknown → EnvironmentState.ready · 演示 F4）
- **E13** [S3] 给定一个已连接沙箱会话正在使用某后端（如 codex / claude-code / agy / opencode / dsh），当 `switchSessionModel`，则同后端内按 Profile 模型目录校验协议兼容后无缝切换模型与推理档位；若协议不兼容则返回 typed error 拒绝。（验证 I2 · 演示 F6）
- **E14** [S3] 给定一个已连接的沙箱或主机工作区会话，当 `accessEnvironmentFiles`，则交互编辑器保存带版本校验（被外部改动时强 CAS 冲突拒绝），批量上传原子覆写，绝不读中央空锚点。（验证 I3）
- **E15** [S4] 给定中央总控 Agent 收到跨两台主机的并行开发任务，当 `dispatchAgentRun`，则总控经同一套控制面 API 选机、下发 Profile、在两台沙箱分别派发 Codex 与 Claude/Agy/OpenCode 任务，按 seq 实时回显进度。（验证 I5, I10, I11）
- **E16** [S2] 给定中央资源池存在多台带标签与不同 Docker 能力、CPU/内存余量的主机，当 `selectHost`，则按标签、require_docker 过滤并实时探测余量排序返回候选主机，不可达主机显式标注而非静默吞错。（验证 I5）
- **E17** [S3] 给定一个已连接的沙箱或主机工作区直驱会话，当 `executeOnEnvironment`，则原生 Agent 工具、浏览器终端与 5 种外部后端全部经 SessionRouter 与 Go Host Daemon 落在目标环境并实时回显。（验证 I3, I10）
- **E18** [S4] 给定一个运行中且阻塞在审批卡或断线重连后的 AgentRun，当 `controlAgentRun`，则人或总控 Agent 回传审批裁决、追问、中断信号或携带 last_seq 补播断线缓冲事件，操作按 op_id 幂等且不重放副作用。（RunState.running → RunState.interrupted · 验证 I5, I11）
- **E19** [S3] 给定一个已连接的沙箱或主机工作区会话执行 Git 操作，当 `operateEnvironmentGit`，则status/diff/stage/commit/push/pull 在目标环境执行，远程推送拉取经容器外 Egress Gateway 注入 Git 凭据，真实凭据不入容器。（验证 I3, I10）

**边缘与异常用例**

- **E3** 给定一台主机下仍有至少一个非移除环境（含 creating/failed/unknown/ready），当 `removeHost`，则HostProvider 边界直接拒绝移除并返回 host-has-workspaces，主机保持 ready。（开始于 HostState.ready · 验证 I6）
- **E11** 给定一个仍被主机绑定的环境档案，当 `removeProfile`，则拒绝移除并返回 profile-in-use，档案保持 ready。（开始于 ProfileState.ready · 验证 I8）
- **E20** 给定一个绑定到同仓非 Fork PR 的 M2 托管 Worktree 沙箱环境，在当前 head_sha 上多个 CI Check 失败，当 `reactToPullRequest`，则经宿主机 EgressGateway 受限只读代理拉取并清洗截断日志，在防抖窗口内合并为 1 轮自动修复并扣减累计预算；若 Agent 修改了 .github/workflows 等受保护路径则阻断自动推送并转入 awaiting_human。（PrBindingState.watching → PrBindingState.awaiting_human · 验证 I10, I12, I13）
- **E21** 给定一个已绑定 PR 收到非白名单用户评论，或其跨 head_sha 累计自动修复预算已达 max_auto_rounds，当 `reactToPullRequest`，则非白名单评论仅入 M1 收件箱绝不自动派发；累计预算耗尽后即使推送新 head_sha 仍转入 awaiting_human 拒止自动派发，直至所有者显式调用 controlPullRequestBinding 重置预算。（PrBindingState.watching → PrBindingState.awaiting_human · 验证 I12, I13）
- **E22** 给定一个已推送分支的就绪 M2 Worktree 执行环境，所在主机 Profile 已声明目标代码托管平台与凭据引用，当 `bindPullRequest`，则校验分支与仓库归属，落库持久化 PrBinding（唯一活跃索引防重复绑定）并进入 watching 条件 ETag 轮询态。（结束于 PrBindingState.watching · 验证 I5, I10, I12）
- **E23** 给定一个处于 awaiting_human（预算耗尽或非白名单评论）或 paused 状态的 PR 绑定，当 `controlPullRequestBinding`，则所有者显式暂停、恢复、重置累计预算、单次放行修复或解绑关闭，写操作完整审计并按 PrBindingState 合法迁移。（PrBindingState.awaiting_human → PrBindingState.watching · 验证 I5, I13）
- **E24** 给定一个在线反向 WS 执行主机及其运行真实 Go Host Daemon 与 PID 1 uds-bridge --preview-socket 的环境，监听 127.0.0.1 本地 HTTP 服务，当 `openPreview`，则中央按需拉起专用 /agent-studio/preview-ws 经二进制流多路复用成功转发 HTTP 流量；对 18080、uds-bridge 监听端口或同机中央回环端口的预览尝试一律以 preview-port-forbidden 拒止。（结束于 PreviewState.active · 验证 I5, I10, I14）
- **E25** 给定一个处于 active 状态的端口预览租约（Mode 5A 独立域或 Mode 5B 强制 CSP 沙箱），当 `closePreview`，则Mode 5A 一次性 handoff 换取 __Host-as_preview 并向沙箱剥离预览 Cookie 与主站 Authorization；Mode 5B 全响应强制 CSP sandbox 且不含 allow-same-origin 并双向剥离 Cookie/Set-Cookie；关闭或环境挂起后立即吊销在途流并返 410。（PreviewState.active → PreviewState.closed · 验证 I3, I5, I14）
- **E26** 给定一条已启用的 Cron 规则与一条配置了签名 CredentialRef 与日预算上限的 Webhook 规则，当 `triggerAutopilot`，则重启积压的 Cron 刻度执行 skip-misfire 绝不补发风暴；非法签名 Webhook 返 401，合法 Webhook 经随机 Nonce 不可信信封封装并按 (rule_id, trigger_key) 幂等去重，超日预算返 429 autopilot-quota-exceeded。（验证 I5, I16）
- **E27** 给定真实编译的静态 Go Host Daemon 与已启用审批超时自动拒止的 Coder->Verifier 规则，当 `triggerAutopilot`，则Go Host Daemon 在 daemon.info 声明 sandbox_read_only_support=true；物理只读 Verifier 强制挂载 /workspace:ro（跨环境 :rw 必被拒）；无人值守审批超时后以确定性 op_id 自动下发 deny 并将任务转入 awaiting_human。（结束于 AutopilotRunState.awaiting_human · 验证 I5, I10, I11, I15）
- **E28** 给定所有者通过 manageAutopilotRule 创建并维护 Cron/Webhook 自动化规则，当 `manageAutopilotRule`，则小于 5 分钟的高频 Cron 与 approval_on_timeout=allow 均在入库前被拒绝；合法规则落库为 enabled，目标环境移除时自动转 paused。（结束于 AutopilotRuleState.enabled · 验证 I5, I15, I16）
- **E29** 给定一个就绪的 Docker 沙箱工作区与在线 Go Host Daemon，当 `runReadOnlyVerifier`，则拉起挂载 /workspace:ro 的独立只读 Verifier 容器执行审查，解析结构化 <verifier_verdict>（缺失或畸形降级 needs_human），并在结束后自动回收临时容器。（验证 I5, I10, I15）
- **E30** 给定所有者注册移动端 WebPush 订阅并触发受管 AgentRun 权限审批，当 `manageNotificationChannel`，则私网或云元数据端点被 notify-endpoint-forbidden 拒绝；合法公网 HTTPS 订阅接收纯 Node RFC 8291/8292 加密的零密文最小载荷（不含原始命令或密文）；未认证访问 /agent-studio-mobile/ 被 I5 拒绝返回 401。（结束于 PushSubscriptionState.active · 验证 I5, I17）
- **E31** 给定一条启用 Mode 7B 的飞书 IM 审批通道（配置签名 CredentialRef 与白名单 ou_owner），当 `handleMobileApprovalCallback`，则高危命令在卡片上隐藏 Allow 仅保留 PWA 审阅与 Deny（#162）；常规命令回调验签失败返 401、非白名单操作人返 403、白名单首次点击原子核销一次性 Nonce 并以 I11 幂等 op_id 批准、重复点击返 410。（验证 I5, I11, I17）

## 6. 肉体（可以整块重新生成）

只要满足以上各节，下面这些模块的内部实现由 AI 决定；验收看行为，不审实现：`daemon`（daemon/）、`profiles`（packages/dsh-agent-studio/profiles/）、`providers`（packages/dsh-agent-studio/providers/, packages/dsh-agent-studio/hosts/）、`data_plane`（packages/dsh-agent-studio/sidebar/, packages/dsh-agent-studio/transfer/, packages/dsh-agent-studio/git/）、`forge`（packages/dsh-agent-studio/forge/）、`preview`（packages/dsh-agent-studio/preview/）、`autopilot`（packages/dsh-agent-studio/automation/）、`notify`（packages/dsh-agent-studio/notify/）、`entry`（packages/dsh-agent-studio/plugin.mjs, packages/dsh-agent-studio/shims.mjs, packages/dsh-agent-studio/cli/, packages/dsh-agent-studio/client/）。

## 7. 与“平均项目”不同的决定

| 编号 | 决定 | 本项目 | 平均项目的做法 |
| --- | --- | --- | --- |
| Q1 | 修改环境档案（Profile）或轮换凭据后，已绑定主机与外置网关何时生效？ | C：立即同步到已绑定主机与外置网关并重建连接，强制立刻生效 | 常见配置系统修改后只对新会话惰性生效，不主动重建已有连接与网关规则 |
| Q2 | Fail-Closed 保护时效与换机/外部删容器确认粒度如何定义？ | B：跨重启持久化移除墓碑与世代隔离，换机或外部删容器递增 generation，旧会话一律 fail-closed | 常见实现只在进程内存保留路由表，重启后旧会话可能静默回退到中央目录 |
| Q7 | 软删记录留存与离线备份恢复需要做到什么程度？ | A：软删除留存即可，不做复杂自动 GC 与跨路径迁址恢复 | 常见多节点管理系统会构建定时 GC 清理、留存窗口与跨路径迁址恢复体系 |
| Q9 | 环境档案（Profile）的职责范围、是否保留多版本，以及密文与非密文在执行端如何落地？ | A：单版本 Profile 承载完整配置（目标分流代理、借鉴 dsh 的多协议模型目录与后端绑定、全局 skills/MCP/plugins 集成、密文引用、env、沙箱规格），删除 ProfileVersion；非密文落主机只读托管隔离目录不污染宿主；模型/Git/远程 MCP 密文由容器外 Egress Gateway 注入永不进容器（非 HTTP 业务密文按白名单仅内存注入） | 常见配置中心会引入不可变多版本表（ProfileVersion）或将代理与 API Key 直接放进容器环境变量 |
| Q10 | 执行端守护底座与双层控制面（单会话直驱 + 总控全局调度）采用什么技术路线？ | A：每台主机部署零依赖静态 Go Host Daemon + 容器外 Egress Gateway（彻底放弃容器内塞 sshd 套娃），统一托管裸机与 --network none Docker 沙箱及 5 种后端（dsh/claude-code/codex/agy/opencode），单会话支持 T3 Code 风格切模型，同时开放统一控制面 API 供中央总控 Agent 全局配置下发与并行调度 | 原设计为迁就 dsh-ssh 强行往每个 Docker 容器塞 sshd 与 Node helper，且无进程保活与全局总控调度层 |

## 8. 决定

### 待决问题

_（无）_

### 已做的决定

| 编号 | 问题 | 选择 | 理由 | 影响 |
| --- | --- | --- | --- | --- |
| Q1 | 修改环境档案（Profile）或轮换凭据后，已绑定主机与外置网关何时生效？ | C：立即同步到已绑定主机与外置网关并重建连接，强制立刻生效 | 用户拍板选 C：改 Profile 或更新密文后立即同步到已绑定主机与容器外 Egress Gateway 并重建连接，保证配置即时一致 | E9, E10, I10, Profile, applyProfile, assignHostProfile |
| Q2 | Fail-Closed 保护时效与换机/外部删容器确认粒度如何定义？ | B：跨重启持久化移除墓碑与世代隔离，换机或外部删容器递增 generation，旧会话一律 fail-closed | 用户拍板选 B：跨重启持久化墓碑与世代隔离，杜绝旧会话在重启、换机或外部删容器后误落中央 | E6, E8, Environment, EnvironmentChannel, F3, I3, I4 |
| Q3 | creating/failed/unknown 中间态如何处置？重启与断线恢复承诺到哪一层？ | B：启动时自动核验主机外部事实（容器标签/锚点/dsh 登记）并补偿收敛，结合 Go Host Daemon 进程保活与 seq 缓冲续传 | 用户拍板选 B：彻底闭环 EnvironmentState.failed/unknown 黑洞，启动自动按容器标签与主机事实对账补偿，并由 Go Host Daemon 保活进程与按 seq 续传 | AgentRun, E7, E12, Environment, EnvironmentState, F4, I11, connectEnvironment, reconcileEnvironments |
| Q4 | 文件保存、编辑与上传接缝如何处理并发写入冲突？ | B：按接缝区分：交互编辑器保存强制版本冲突（CAS），批量上传与工具写采用原子覆写 | 用户拍板选 B：兼顾交互编辑不丢外部改动与批量上传/工具写入的顺畅度 | E14, accessEnvironmentFiles, sidebar_bridge |
| Q5 | 占全包 46.5% 代码且造成 store↔preview 循环依赖的旧 v0.4 preview 分支如何处置？ | C：退役清理：移除 v0.4 运行入口与 adapters，彻底拆断 store↔preview 循环依赖 | 用户拍板选 C：彻底清理旧 v0.4 历史包袱，消除 4 条边界违规并防止 AI 在两套模型间写串 | entry, sqlite_schema, store |
| Q6 | 缺能力、未配置、断线、换机与协议不兼容何时必须与“成功空值”区分？ | B：断线、换机、缺凭据与协议不兼容一律返回显式 typed error，绝不伪装成空结果；仅明确的非关键查询可在 UI 显式提示降级 | 用户拍板选 B：防止故障被沉默吞掉误导人或总控 Agent | E13, F6, I3, owner_rpc, sidebar_bridge |
| Q7 | 软删记录留存与离线备份恢复需要做到什么程度？ | A：软删除留存即可，不做复杂自动 GC 与跨路径迁址恢复 | 用户拍板选 A：个人基础设施场景软删留存即可，不做过度设计 | Environment, Host, Profile, sqlite_schema |
| Q8 | Docker 沙箱（含容器外目标分流代理）、双层控制面、多后端（含 agy / opencode 2.0）与手机通知的范围如何定界？ | A：Docker 沙箱 + 外置目标分流代理 + 双层控制面（直驱 + 总控调度）+ 5 后端（dsh/claude/codex/agy/opencode）+ 真机真实模型验收进入当前核心内核；手机查看审批与通知延后至后续里程碑 | 用户明确手机不着急，但沙箱外置防绕过代理、控制面↔沙箱实时调用控制回显与总控全局调度是执行架构的核心，必须作为当前主干立稳 | AgentBackend, Environment, N1, N2, S2, S3, S4, docker_engine |
| Q9 | 环境档案（Profile）的职责范围、是否保留多版本，以及密文与非密文在执行端如何落地？ | A：单版本 Profile 承载完整配置（目标分流代理、借鉴 dsh 的多协议模型目录与后端绑定、全局 skills/MCP/plugins 集成、密文引用、env、沙箱规格），删除 ProfileVersion；非密文落主机只读托管隔离目录不污染宿主；模型/Git/远程 MCP 密文由容器外 Egress Gateway 注入永不进容器（非 HTTP 业务密文按白名单仅内存注入） | 用户拍板：执行端主机与沙箱由统一 Profile 全量供给且不依赖本地配置，最好不让 Agent 读到明文密码且密文随时可更新，多版本属于过度设计 | E9, E10, Host, I2, I10, Profile, applyProfile, assignHostProfile |
| Q10 | 执行端守护底座与双层控制面（单会话直驱 + 总控全局调度）采用什么技术路线？ | A：每台主机部署零依赖静态 Go Host Daemon + 容器外 Egress Gateway（彻底放弃容器内塞 sshd 套娃），统一托管裸机与 --network none Docker 沙箱及 5 种后端（dsh/claude-code/codex/agy/opencode），单会话支持 T3 Code 风格切模型，同时开放统一控制面 API 供中央总控 Agent 全局配置下发与并行调度 | 用户拍板：Host Daemon 用 Go 实现零依赖更干净；两层控制面都要，支持总控 Agent 全局调度与配置下发，单会话按 T3 Code 体验切模型，后端补齐 agy 与 opencode 2.0 | AgentRun, E15, EgressGateway, HostDaemon, I11, controlAgentRun, daemon, daemon_rpc, dispatchAgentRun, switchSessionModel |
| Q11 | 目标执行主机的 Docker 运行方式与沙箱基础镜像如何分发？ | B：优先 Rootless Docker（兼容传统 Docker 并在 UI 显式标注）+ 从 Docker Hub 或 GitHub Container Registry（ghcr.io）拉取多架构（linux/amd64、linux/arm64）沙箱基础镜像（私有仓库凭据走 CredentialRef） | 用户拍板 Q11 选 Docker Hub 或 GitHub（ghcr.io）镜像仓库，并补充硬限制：Go 守护进程与沙箱镜像必须同时支持 linux/amd64（x86）与 linux/arm64 | Environment, Host, N3, createEnvironment, docker_engine |
| Q12 | 主通信信道应由中央 SSH 进入主机，还是由主机守护进程主动反向外连中央？ | B：反向 WebSocket 为主（守护进程外连 /agent-studio/daemon-ws，一行 curl\|bash 接入，穿透 NAT，Go 守护进程自带零 Node 文件/子进程数据面），SSH 仅作可选回退 | 用户拍板一步落地反向 WebSocket 主通道与零 SSH/零 Node 数据面；已由真实 dsh + 真实静态 Go 守护进程在无 ssh、无 node 的 PATH 下端到端验证（daemon/sandbox/verify-zero-ssh.mjs） | Host, HostDaemon, I6, I11, N3, daemon_rpc, openssh, registerHost |
