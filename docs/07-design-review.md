# 设计评审记录

版本：v0.5；日期：2026-11-28。本文记录 v0.4 → v0.5 的评审过程、发现与决定。v0.4 及更早的评审见[归档](../archive/v0.4/docs/07-design-review.md)；评审期间的完整修订提案见[v0.5 修订提案](../archive/v0.5-design-revision-proposal.md)。

## 1. 评审过程

| 轮次 | 输入 | 产出 |
|---|---|---|
| 1 | 审查 v0.4 设计与研发状态 | 研发状态与可复现性问题（第 2 节） |
| 2 | 用户澄清目标：中央控制台，浏览器与手机访问；主机注册到一个 dsh，切换环境；会话内调用 Claude Code、Codex；集中装配环境；4–5 台机器；code-server 不做 | 设计偏差 G1–G8（第 3 节）与修订提案 |
| 3 | 用户答复：可改 dsh，插件优先；交互要与原生 dsh 一样，类似 T3 Code；主机经 SSH 或 host agent 接入并打标签，可在其上建沙箱；手机用 DSH Go 类 app 经 Tailscale 或代理 | 外部事实核对（第 4 节） |
| 4 | 用户答复：主机与沙箱两种模式且可扩展，要 infra 管理与自动化；侧栏要平滑快速、对网络优化、与原生一致；只用兼容模型端点；管理面可做插件；同意轻量流程 | 决策 D1–D6（第 5 节）与[工作区数据面设计](09-workspace-data-plane.md) |
| 5 | 用户确认修订，要求大刀阔斧调整 | 本次 v0.5 文档基线；v0.4 资产归档 |

## 2. v0.4 研发状态审查发现

- **进度**：M1 在声明技术范围放行；M2 部分切片验收；M3–M5 未开始。D07 最终综合实跑失败；远端通道不稳，记录了 25 条结果未知的操作。
- **可复现性**：在干净容器中，声明的 15 文件离线回归只跑出 300 项，其中 21 项失败（提交记录为 454/454）。原因是测试硬编码开发机路径（`/home/ubuntu/...`）并依赖被忽略的私有产物；交付验证器在干净环境直接失败；仓库没有 CI。
- **文档一致性**：README 长达 73KB，历史与当前混写；多处测试数字与阶段状态互相矛盾。
- **投入结构**：产品代码约 7k 行，测试与验收脚本约 23k 行，证据 JSON 约 940KB；流程与证据的开销超过产品本身。

## 3. 与澄清后目标的偏差

| # | v0.4 | 偏差 |
|---|---|---|
| G1 | 环境只有本机与 Coder 工作区 | 没有“注册主机、打标签、在其上直接开发或建沙箱”的模型 |
| G2 | 编程 CLI 走侧栏 ACP 任务：180 秒上限、单轮、1MiB 输出、MCP 为空 | 主路径最弱，且不在主对话框 |
| G3 | 无环境装配对象 | 集中配置插件、MCP、模型、skill 缺失 |
| G4 | 预览只监听回环地址，无通知 | 手机无法访问与干预 |
| G5 | 手机要求完整编辑闭环 | 范围错位：手机用于查看与干预 |
| G6 | 侧栏取最低能力 | Git 写禁用，文件 196KB 上限，无上传下载 |
| G7 | 对压缩包做投影补丁 | 每次上游发版都要重审 |
| G8 | 逐步独立复验与证据门禁 | 成本过高且不可在 CI 复现 |

## 4. 外部事实核对（2026-11-28）

- dsh 开源，当前 `0.2.2-rc.5`。官方有 `ctx.fs`／`ctx.subprocess`／沙箱 seam 及 SSH、E2B 后端，以及只消费这些接口的原生文件树与终端。
- Claude Code 与 Codex 已有生态插件作为 dsh 会话后端，提供工具卡、审批卡、提问卡、中断与恢复，进程经 dsh subprocess 服务启动。
- DSH Go 是社区 Android 客户端，经 SSH 或中继连接 dsh，可回应审批与提问。
- 社区 dsh-remote 采用“本地镜像 + 自定义远程工具”，网络手法可借鉴，架构不采用。

细节与链接见[集成方案](04-integration-plan.md)与[工作区数据面设计](09-workspace-data-plane.md)。

## 5. 决定

| 编号 | 决定 | 落实 |
|---|---|---|
| D1 | 环境由可插拔 provider 提供，至少主机与沙箱模式；infra 管理与自动化是核心能力 | [ADR-02](06-decisions-and-risks.md)、FR-02、FR-03、FR-04、FR-12 |
| D2 | 侧栏走一个按会话路由的数据面，与原生一致，有时延预算 | ADR-06、FR-08、NF-02、[数据面设计](09-workspace-data-plane.md) |
| D3 | 只接兼容模型端点，不用官方订阅登录 | ADR-08、FR-05 |
| D4 | 手机先支持 Android（DSH Go 类 app）与浏览器 | FR-10、SC-08 |
| D5 | 轻量验收：场景跑通加 CI 回归，保留三条硬约束测试 | ADR-10、[交付与验收](05-delivery-and-acceptance.md) |
| D6 | 会话管理沿用原生 dsh；接入、环境、档案管理做成插件，由 dsh 宿主统一管理 | ADR-09 |
| D7 | code-server 移出路线图 | [产品需求](01-product-requirements.md)非目标 |

## 6. V5-S 验证记录

### V-003 环境路由器（2026-11-28，原型与离线验证）

在 dsh `0.2.2-rc.5`（从 npm 安装）上核对了各消费方取 fs 与 subprocess 服务的位置：

| 消费方 | 取服务的位置 | 路由方式 |
|---|---|---|
| 原生工具、原生终端控制器 | Agent 上下文的 `fs`、`subprocess`、`workingDirectory` | v0.4 已在 Agent 创建时注入绑定服务（`setupAgent`），沿用 |
| 原生 workspaceFiles（文件树、预览、搜索、文件资源） | 宿主上下文的 `this.ctx.fs`、`this.ctx.get('subprocess')`；但每个方法都收到带 `sessionId` 的 `workspaceFileScope` | 按 `sessionId` 包装实例方法，原生方法体在会话服务上运行，不重写原生逻辑 |
| Claude Code、Codex 后端插件 | 插件自身服务上下文的 `ctx.subprocess.spawn`，cwd 为会话工作目录 | 宿主级 subprocess 包装：cwd 位于已登记锚点内的 spawn 转到该会话的环境，并强制过滤中央环境变量 |

原型见 [session-router.mjs](../packages/dsh-agent-studio/router/session-router.mjs)，测试见 [router.test.mjs](../scripts/dev/router.test.mjs)。测试使用真实的原生 workspaceFiles 类与真实的 fs-local 实例，模拟“中央宿主”和“会话环境”两个世界，10 项全部通过：

- 绑定会话读、stat、list 都落在环境内，从不读锚点目录或宿主；未托管会话保持原生行为。
- 同一相对路径在不同环境返回不同字节（SC-06）。
- 会话暂停时失败关闭，不回退宿主。
- 原生搜索的 rg 进程在会话的 subprocess 上启动，cwd 为环境侧路径。
- 锚点独占，按会话释放，前缀相同的兄弟目录不会被误判。
- 路由后的进程只保留终端变量和档案变量，中央凭据被过滤。

发现与后续：

1. 原生搜索把中央机器上打包的 rg 绝对路径作为 `argv[0]` 传给 subprocess。远程环境后端必须把它映射为环境内的 rg（V-103）。
2. Codex 插件启动时会在中央用 `process.cwd()` 启动一次 `codex app-server` 查询模型列表。中央没有 Codex 时需要改为配置的模型列表，或在环境内查询（V-004）。
3. 插件的 `inheritCredentials` 默认会传中央完整环境；路由层已强制过滤，插件配置仍应关闭（V-105）。
4. 尚未完成：把路由器接入运行中的 dsh（插件装配、`changes` 流的会话隔离实测），以及远端主机后端。这些在 V-101 至 V-103 中完成。

### V-101 主机后端（2026-11-28，第一部分）

- **主机后端**：[ssh-host.mjs](../packages/dsh-agent-studio/hosts/ssh-host.mjs) 在官方 `dsh-ssh` 系列包上，提供 helper 部署与摘要校验、主机身份记录、连接丢失通知（与主动关闭区分）。
- **host provider 与主机清单**：[host-provider.mjs](../packages/dsh-agent-studio/providers/host-provider.mjs) 对应状态库 schema 11 的 `hosts` 表，提供注册、标签、筛选、刷新（身份变化时递增世代并关闭其环境）、删除、打开环境、把会话绑定到环境。
- **测试夹具**：[ssh-host-fixture.sh](../scripts/ci/ssh-host-fixture.sh) 在 127.0.0.1 上起多个 sshd 充当主机，固定主机密钥，不改用户的 `~/.ssh`，CI 中同样启动。
- **实测**（[ssh-host.test.mjs](../scripts/dev/ssh-host.test.mjs)，真实 OpenSSH 加真实原生 workspaceFiles，7 项通过）：
  - 注册加上传加校验约 5 秒；摘要不符的 helper 被拒绝；
  - 两个会话分别读、stat、list 各自主机的同名文件；
  - 原生搜索在主机上用其自带 rg 执行；
  - 版本守卫拒绝陈旧写入；
  - 路由的进程只带档案变量、不带中央凭据；
  - 断开 SSH 后会话失败关闭，重新打开环境后恢复。
- **发现**：
  - 在 SSH 会话里执行 `npm install` 拿不到中央的出站代理配置，所以默认改为从中央上传；
  - 官方 SSH 后端按环境根目录各建一条连接（沙箱策略的工作区根随连接固定）。同一主机多个环境会有多条主连接，是否复用留到 V-002 基准后再定。
- **尚未完成**：主机清单的 Remote 接口与管理面板（V-104），推送式监听、结构化 Git（V-103），自动重连（V-107）。

### V-003 / V-101 接入运行中的 dsh（2026-11-28）

新插件 [plugin.mjs](../packages/dsh-agent-studio/plugin.mjs) 不带 v0.4 的 Coder、绑定与预览围栏，只装配主机清单、工作区与路由器，经 dsh 自己的 Connection 认证后提供主机与工作区的管理接口。端到端测试（[dsh-smoke.test.mjs](../scripts/dev/dsh-smoke.test.mjs)）启动**真实的 dsh 进程**（固定版本 SDK 的 web profile，无模型、无浏览器）加真实 OpenSSH 夹具主机：注册主机、创建工作区、在其中创建会话，再经 dsh 原生 Gateway 调用 `workspaceFiles` 的列目录、读文件、搜索，读到的是主机上的文件，路径也是主机命名空间的路径，中央的锚点目录始终为空；SIGTERM 干净退出，重启后工作区在后台自动重连。

这一步抓到两个单元测试看不到的接入问题：

1. **Cordis 的追踪代理会替换 `this.ctx`**：真实的 `workspaceFiles` 实例是追踪代理，经它调用的原生方法里 `this.ctx` 永远解析为调用点的上下文，按会话换上下文的做法会失效。改为从代理背后取原始实例（`Symbol.for('cordis.original')`）再派生会话视图。
2. **dsh 的会话创建不调用我们的 `setup`**：浏览器里新建会话走 dsh 自己的会话控制器，调用方不是我们。所以路由改为按**工作区锚点**而不是按会话登记：会话的 cwd 落在已绑定的锚点内，就由对应主机环境服务，不需要任何会话级登记。没有在服务的锚点（启动中、断线、主机身份变化、已删除）对其中的所有会话包括新会话都失败关闭，不会把中央空目录当成项目。

工作区层的行为（真实 OpenSSH 加原生 workspaceFiles 测试）：

- 创建前先核实远端目录；失败不留锚点、不通知 dsh；
- 重启后每个工作区先处于“连接中”并失败关闭，再在后台重开；
- 断线后失败关闭，按 1 秒起、30 秒封顶的退避自动重连；
- 主机身份变化后保持挂起，不自动重连，需显式 `reconnect` 接受；
- 删除遵循 dsh 自己的规则（有会话的工作区也可删除），其中仍被 dsh 列出的会话失败关闭（`workspace-removed`）。

宿主级 `subprocess` 同样原地包装（`routeHostSubprocess`）：经宿主服务、cwd 落在已绑定锚点内的 spawn（Claude Code 与 Codex 后端插件的启动方式）在真实 dsh 中已验证运行在主机目录里，中央凭据被过滤；锚点失效时直接抛错，不在中央运行。

**Agent 级服务的实测结论**（为下一步做准备）：

- `agent/created` 事件在 dsh 自己创建的会话上也会触发，载荷含 `agent`，其 `agent.ctx` 可用 v0.4 的隔离映射做法（为该上下文单独遮蔽 `fs`、`subprocess` 等服务名后 `provide`）换成会话专属服务，宿主上下文不受影响（已实测）；
- 原生 bash 工具注入的是 `shell`、`shellEnv`、`workingDirectory` 这几个宿主级服务，不是 `subprocess`；`shell` 还要配对远端沙箱（`dsh-sandbox-ssh`，本仓库尚未安装），否则中央的沙箱包装会作用到远端命令上；
- 模型看到的工作目录来自 `workingDirectory` 的上下文文本（会话头的 cwd，即锚点路径）。要让模型只看到主机上的真实路径，需要在该文本处把锚点换成远端根目录，并让 Agent 级 `fs`、`workingDirectory` 以远端路径为准。

**仍未做**：管理面板；推送式监听；模型端点上的真实验证（详见下一小节）。

### V-003 原生工具与终端在主机上运行（2026-11-29）

**先在真实 dsh 里复现问题**：用 dsh 自己的会话控制器（浏览器的路径）在主机工作区里建会话，经工具管线直接调用原生工具，结果是：

- `bash` 在主机目录里运行，但套的是**中央沙箱**（工作区根是中央锚点），写主机文件被拒；
- `write` 把文件写进了**中央锚点目录**，`read` 在中央找文件，主机上什么都没有；
- 会话预设把工具装在“预设作用域”里，同一预设的所有 Agent 共用，所以工具里的 `ctx.fs`、`ctx.shell` 看不出是哪个会话，上一节设想的“agent.ctx 换服务”对这些工具不起作用（直接在 `agent.ctx` 上 `provide('fs')` 会因已有提供方而失败）。

**做法**（[agent-routing.mjs](../packages/dsh-agent-studio/router/agent-routing.mjs)、[agent-act.mjs](../packages/dsh-agent-studio/router/agent-act.mjs)）：

- 工具管线（`tools/execute`）、终端控制器和工作目录操作都知道自己服务哪个 Agent，所以在这些入口进入一个“Agent 行动”（异步本地存储）：身份取自会话头里不可变的锚点，而不是路径形状。行动内，宿主级 `fs`、`sandbox`、`sandboxPolicy`、`subprocess` 的调用全部转给该工作区的主机环境；行动外原样走原提供方。
- 行动内无论路径长什么样都进主机环境：模型从 `pwd` 抄来的主机绝对路径不会落到中央机器；工作区没在服务时一律抛错，不回退。
- 沙箱：官方 `dsh-sandbox-ssh` 挂进每个环境，由主机上的 helper 选择并应用它自己的沙箱后端；`sandboxPolicy.resolve` 对工作区会话把写入边界改成主机项目根，并丢掉中央配置的额外可写目录；主机没有沙箱提供方时直接失败，绝不套中央包装。
- 子进程环境只放行终端事实和 bash 工具的输出设置（`NO_COLOR`、`PAGER`、`GIT_PAGER`）及 `DSH_SHELL`、`DSH_SESSION_ID`；`DSH_HOME` 等中央路径和密钥都不会到主机。
- 工作目录：会话里记录的仍是锚点路径（子代理继承 cwd、会话日志、恢复都认锚点），只在调用主机环境时换算；`cd` 出工作区根被拒绝，否则会话会带着没有锚点能识别的路径。每个目录操作按它自己的 Agent 进入行动，所以别的 Agent 的工具调用里创建的子代理（中央 cwd）不会继承父会话的主机世界。

**真实 dsh 中验证**（[dsh-smoke.test.mjs](../scripts/dev/dsh-smoke.test.mjs)）：浏览器路径建的会话，系统提示和工具结果里是主机路径、没有锚点，`bash` 在主机项目目录运行并能写项目、主机沙箱拒绝写项目之外、环境里没有中央路径；`read`（相对与主机绝对路径）、`write`、`edit` 落在主机；`cd` 之后 `bash` 的目录随之改变、越界被拒；终端的 shell 进程运行在主机项目目录，没有任何进程以中央锚点为工作目录；全程中央锚点保持为空；工作区删除后同一会话的 `bash` 失败关闭，主机上不留文件。语义边界另有 10 个不依赖 SDK 的单元测试（[agent-routing.test.mjs](../scripts/dev/agent-routing.test.mjs)）。

**已知限制**（未改变，仍在清单上）：

- **模型可见路径**已在同日补上（[presentation.mjs](../packages/dsh-agent-studio/router/presentation.mjs)）：系统提示的上下文与工具结果的文本块里，锚点换成主机项目根，所以模型看到的工作目录、`read` 的 `<path>`、`cd` 的回复都是主机路径；结果的 `meta` 与 `value` 保持锚点形式，dsh 自己的界面靠它经路由后的 `workspaceFiles` 打开文件。这只是呈现，不是安全边界：行动内任何路径（包括主机绝对路径）本来就进主机环境。唯一反方向要处理的是 `subagent.cwd`：它会成为子会话不可变的 cwd，即工作区唯一的身份，传入主机绝对路径会得到一个没有锚点能识别、会在中央运行的会话，所以被拒绝并提示改用相对工作区的路径；省略或相对路径由 dsh 按锚点解析。真实 dsh 与 4 个单元测试覆盖。
- 行动之外的功能仍读中央锚点（空目录）：项目指令文件（AGENTS.md）、技能发现、`@文件` 引用、附件；它们不会泄漏，但在主机工作区里暂时看不到主机上的内容。
- 后台任务（`run_in_background`）与超时转后台的命令都在主机上启动（已在真实 dsh 验证）；它们的输出读取（`job_output`）在中央会话里也只返回“无新输出”，是 dsh 诊断调用路径的既有行为，本轮没有对输出读取做断言。
- Claude Code 与 Codex 后端插件的模型调用没有在真实模型端点上验证；它们的启动通路（宿主 `subprocess` 按锚点路由）已在真实 dsh 里验证。

### V-002 时延基准（2026-11-28）

- **基准**：[workspace-latency.mjs](../scripts/bench/workspace-latency.mjs) 走真实栈。本环境内核没有 netem，往返时延改由用户态延迟代理注入，CI 与本地方法一致。
- **加速前**：原生调用序列每个操作要多次顺序往返（列目录约 4 次、读文件约 8 次）。插桩显示每次都是 `resolve(根) → lstat → resolve(路径) → 操作`，读取另有 stream 加 3 次拉取。
- **加速后**：[fs 加速层](../packages/dsh-agent-studio/router/fs-accelerator.mjs)在不改原生代码的前提下，把列目录、stat、保存降到 1 次往返，读文件降到 2 次。数据见[工作区数据面设计](09-workspace-data-plane.md)第 2.1 节。
- **剩余差距**：
  - 读文件要降到 1 次，需要 helper 提供合并操作；
  - 搜索与启动进程分别约 7 次与 6 次往返，来自官方 subprocess-ssh 的每流转发加 TLS，列为 R-09，由 V-103 处理。

## 7. 对 v0.4 资产的处置

- v0.4 文档、实施账本、证据、验收与实验脚本、Coder 实验环境，原样移入[归档](../archive/README.md)，不再参与门禁。
- 产品源码保留，按[系统架构](03-system-architecture.md)第 14 节演进。
- v0.4 的保留失败、unknown 记录与验收边界在归档中原样保存，不改写。
