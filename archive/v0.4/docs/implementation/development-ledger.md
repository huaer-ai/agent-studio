# 开发决策与账本

基线日期：2026-10-31 暂停快照（WIP）。收到后续“继续推进”后，仅恢复一轮有界的本地可靠性、schema 验证与 D08 UI／harness 源码修复；**不重新部署／重启预览，不执行远端负载、Coder 生命周期或真实断连／恢复，不改写 13 条 unknown**。此前 `/goal clear` 的暂停事实保留在第 14 节；本轮范围与本地验证另记第 15 节，不能用新源码或离线通过覆盖旧失败，也不自动恢复此前无限连续开发安排。

## 1. 开发预览与正式验收分开

采用可运行优先的**隔离开发次序例外**：M1 独立审核中断与已登记遗留项暂缓处理，不再阻止 T-201 及后续隔离开发。**D-01／T-201 的限定开发实现已验证，正式 T-201／M1 仍未验收通过。** 开发预览／实现验证只说明实际运行过的限定能力，不等于正式阶段验收或发布；[执行计划](../08-execution-plan.md)的任务编号、依赖及正式完成条件和[验收标准](../05-delivery-and-acceptance.md)保持不变。

此前按“持久绑定 → 远程文件／命令／PTY → 现有侧边栏 → local provider → 原生模型 → ACP → 环境管理”推进。D-01 至 D06已做各自限定验证；D07阶段结论仍为**环境发现及新UI链路有通过证据，最终综合两次实跑未通过，根因未全定位**。之后 D08 初版已部署并完成只读预检，但唯一真实 UI 尝试失败，尚未执行 transport 断连／恢复；该真实实验仍保持暂停，本轮只做第 15 节的本地源码修复与离线回归。离线 fixture 不是实际 LLM 或外部 CLI；全项目及正式门禁未通过。生产、全局配置、额外资源或基础设施变更仍须对应授权。

## 2. 当前开发切片

| 切片／关联任务 | 状态 | 实现验证出口（不是阶段通过） |
|---|---|---|
| D-01：持久绑定，T-201 | **限定开发验证通过**；不是正式任务／阶段通过 | 原 Web／侧边栏真实加载；SQLite 完整读回和 native JSONL／Workspace 关联；重启保留身份并协调 pending；3 项单测、76 项集成及 Playwright 通过，范围见下文 |
| D-02：远程文件／命令／PTY，T-203、T-204 | **限定开发验证通过**，仅现有 m1-a | 25 项真实远程集成：字节／强版本、命令／PTY／SIGINT／取消、unknown 不重放、中央 canary；4 项运行中停止／重启／身份保留检查；不是正式任务验收 |
| D-03：现有侧边栏，T-205、T-207、T-208 | **D03-core 限定开发验证通过**，仅已授权 m1-a | 原 Files／Terminal 保留；只读 Git status／暂存区与工作树 Diff、文件名／内容搜索、共享远端轮询与 dirty 冲突、具名原绑定文件快照引用；11 集成 + 3 生命周期 + 8 原 UI 流程，详情与限制见第 8 节，不是完整 M2 验收 |
| D04-local：真实本地 provider | **限定开发验证通过**，仅新的受控合成目录 | 与原远程共用 Bindings／Host Files／Agent terminal／BoundReads／Watch；10 集成 + 5 生命周期 + 11 原 local UI，local↔remote 同名文件和旧任务所有权实测；见第 9 节 |
| D05-model-session：原生模型会话与绑定工具 | **限定开发验证通过**，显式离线协议 fixture；非真实 LLM 验收 | 原 Models／picker／Send／Stop／审批／问答 UI、真实本地及 m1-a 六工具、SQL／JSONL／重启；21 单测 + 10 本地 + 4 远端 + 7 原 UI + 6 最终检查，见第 10 节 |
| D06-ACP-client | 限定桥接／离线协议验证通过 | 真实installed SDK、local/m1-a stdio、原审批／问答／取消／持久历史；不是真实CLI或SC-12通过，见第11节 |
| D07-environment，含 T-202 | **阶段交接，最终综合实跑未通过** | 真实只读发现、原环境UI、一次性生命周期executor和世代失效有分层证据；历史SSH255／TTL／helper timeout五条unknown保留，见第12节 |
| D08：同 Host 原任务恢复，含 T-206 | **WIP；本轮仅本地源码修复，真实恢复仍暂停** | 历史离线36项／observer4项、只读预检6项有通过证据；唯一UI尝试输入换行丢失、SyntaxError退出1并released，无断连恢复或UI重试；本轮修复单行输入与实际原terminal tab入口但未部署，离线范围见第15节，历史记录见第13、14节 |

## 3. 延期问题与保留门槛

| 延期项 | 当前处理 | 仍阻断的正式出口／补齐条件 |
|---|---|---|
| L-01：M1 独立审核归档、repair2 独立验证（T-107） | 登记延期；review2 被 HTTP400 中断且无最终 validation，repair2 只有本地自测；不阻止上述开发 | **正式 M1／T-107 完成及依赖它的正式阶段完成、发布仍受阻**；需完整有效的独立验证与归档；不恢复受阻审核或换通道规避拦截 |
| L-02：U-03 镜像依赖、资源配额与隔离 | 不改写成已支持，也不视为永久禁止；待资源范围审议 | **对应搜索、资源／隔离验收及依赖这些 P0 能力的正式发布仍受阻**；需获准的镜像／存储／策略交付和真实行为验证，私有实验依赖不能冒充镜像已满足 |
| L-03：完整 M3 多机／真实手机（T-301 至 T-309） | 留待后续，不能用同机容器或模拟视口代替 | **正式 M3 与第一阶段发布仍受阻**；需真实多机、故障／生命周期／持久化等完整证据及真实触屏手机闭环 |
| L-04：第二阶段 IDE（T-501 至 T-503） | 保留单份中央 code-server 目标，按第二阶段推进 | **正式第二阶段／IDE 发布仍受阻**；需合格连接方案和真实研发回归；它不是第一阶段新增门槛，不能用逐环境 IDE 或仅文件挂载替代 |

这些是延期登记，不是全部 P0 的永久豁免。历史报告、失败、源码快照和 checksum 保留；开发验证成功不能回写旧验收结论。既有证据入口见[M1 收尾记录](m1-closeout-tasks.md)。

## 4. 开发预览也不可跳过

- **实际绑定与当前身份**：派发目标来自真实绑定和当前通道核验，不信任公开 cwd、路径形状或旧缓存相等。
- **主体权限**：主体、环境、会话和操作权限必须匹配；未知／无权请求拒绝，不能为演示绕过授权。
- **远端失败无中央回退**：连接、身份或能力不可用时明确失败，不把本地文件服务／执行器当后备。
- **未知任务不自动重跑**：保持未知状态及原任务身份，不换操作 ID 或新任务冒充恢复。
- **真实数据读回／检索**：写入后直接检查存储，再完整读回并按 ID／名称检索，不能只看 API 成功值。
- **没有真实运行不得宣称可用**：接口存在、单测或旧探针只证明各自范围；只有实际隔离 profile 的闭环证据才能标记对应预览能力可用。

## 5. D-01 实际交付与验证

2026-10-30，单一实现者完成，无再委派、安装、远程连接或生产变更。实现入口为 [Store](../../packages/dsh-agent-studio/store.mjs)、[绑定服务](../../packages/dsh-agent-studio/bindings.mjs)、[插件 RPC](../../packages/dsh-agent-studio/index.mjs)、[Host 适配](../../packages/dsh-agent-studio/adapters/host.mjs) 和 [launcher](../../scripts/dev/preview.mjs)。启动／停止／重启、认证文件位置和测试命令见 [README](../../README.md)。

- **持久数据**：原生 SQLite schema v1、WAL／事务／外键／不可变快照触发器；项目、环境、实例记录、绑定版本、会话与审计真实落盘。owner 来源是已认证 dsh peer，绑定根及凭据引用来自私有 operator catalog，不接收客户端路径／秘密。
- **原生会话**：真正 Agent factory → 显式 flush → native persistence/inspect → Workspace attach → SQLite ready；跨存储先 pending，重启协调同一 ID，10 分钟过期置失败。ready anchor 不重建，inode／dev／空目录／native cwd／Workspace 归属核对；旧版本不可派发，历史会话仍可读。
- **边界**：`POST /agent-studio-rpc/<method>` 使用原认证与 envelope。`dispatch.check` 只判定 local metadata，不执行。未核验 remote、FS、命令、PTY 均拒绝。Gateway owner/unary/stream 守卫与 sidebar HTTP／升级守卫覆盖服务端旁路；原 UI 选择／创建会话转到同一绑定服务。只有精确的原生欢迎确认允许配置元数据写，其余配置变更和所有模型入口禁用。
- **复用来源**：初轮基线为 dsh 0.2.1-rc.4、原侧边栏 0.28.2，来源 hash／许可证及确切改动列于 [sources.lock.json](../../profiles/agent-studio-preview/sources.lock.json)；当前 SDK／Gateway 基线已按后续授权迁移到 0.2.1-rc.5，见第 15 节。私有 Gateway 投影只改守卫 seam，并保留原 dual-face manifest/client；侧边栏保留原 manifest、client chunks、locale、LICENSE，只替换 Host wrapper；未挂载候选 SSH 整包。
- **真实验证**：8 个 ESM 文件语法通过；3 项 Store 单测；[集成测试](../../scripts/dev/integration.mjs) 76 项（新随机根，测试后仅停止自有进程）；另对持久 `.preview/agent-studio` 完整 SQL→RPC→list 及重启前后逐字段相等验证，`PRAGMA integrity_check=ok`。有效认证成功，公开 health 200，受保护页面／接口缺失和无效认证 401，错误 Origin 403，HTTP 200 的失败 RPC 被识别。
- **浏览器**：[Playwright](../../scripts/dev/browser.py) 使用已有 Python/Chromium 登录新 profile，显示 `D01 Preview Project · v1`、原 blank session 和原 Files 面板；截图已查看。pageerror 0、非预期 console/RPC 错误 0、外部浏览器请求 0。FS/Git 409、fs-watch 403、skills/list disabled 如实保留。模型路由为空、进程 network/subprocess/generation 拦截计数为 0，拒绝操作前后 JSONL 不变、目标项目目录为空；这是无模型集成，不是实际模型对话验证。
- **隔离限定**：私有持久根 0700、敏感文件 0600；子进程环境精确白名单，不继承 canary；动态回环地址；新测试根两次启动日志为空。进程内防护和依赖 symlink **不等于 OS 沙箱或强制只读挂载**，不承诺恶意代码／多租户隔离。持久日志仍保留早期失败，不能声称历史全绿。

简洁新证据为 [d01-development-selftest.json](evidence/d01-development-selftest.json)，只引用本轮源码／产物路径和 hash，不嵌套旧报告。早期 Gateway owner 守卫未替换、Gateway 客户端 manifest 缺失、JSONL 压缩路径与 terminal 测试参数问题的失败产物均保留；已修正后以新测试根重跑，不用旧成功替代当前源码验证。文档夹具遗漏新增源码目录曾导致 2 项失败，已保留记录并补复制范围／负例；最终 20 份文档、185 个本地链接、39 项文档回归及 `git diff --check` 通过。

## 6. D-01 交付时的 D-02 接续契约（历史）

本节保留 D01 当时状态；下节记录后续实际实现，未完成项不能据此误读为已经验收。

1. **稳定入口**：沿用 `agentStudio` 服务、服务端 Principal、`session_id` 权威解析、`(binding_id, version)` 不可变快照和 native session／Workspace 关联。请求中的 binding/version/cwd 不得选择另一环境。新世代、root 或 policy 必须形成新实例快照／绑定版本和新会话；当前 D-01 无外部生命周期登记／更新接口，不能原地修改旧记录。
2. **接入面**：在 `Bindings.check` 的权威校验之后接真实通道身份／当前能力校验与 provider；保留 `dispatch.check` 的纯判定语义，真实文件／命令／PTY 另设执行接口。当前返回的 `local-metadata` 不能冒充远程可用。远端失败明确拒绝，不回落中央服务，不按 anchor／路径形状选路。
3. **守卫面**：按 provider 的实际完成项逐条接入 Gateway 和 sidebar Host 适配，默认未知方法拒绝。继续保留原客户端；禁止整包挂中央 root，自动标题／sidechat／提交消息和本机 opener 不随文件能力自动放开。当前 UI 仍可见不可用按钮／disabled 提示，改善交互不应先于服务端能力。
4. **当时仍待开发**：真实 remote FS／命令／PTY／取消和生命周期、环境管理、模型调用、会话内审批／澄清、完整原侧边栏闭环、OS 隔离及后续正式多机／手机验收。凭据仅受控引用，任何新增连接／资源／依赖仍按授权边界推进。D-01 不扩大为全部 M2，不解除第 3 节正式门槛。

## 7. D-02／D-03 最小闭环交付（历史）

2026-10-30，同一实现者写测，无再委派、npm 安装、模型调用、commit/push 或生产变更。只连接已授权的现有 **m1-a / lab-v3**（workspace `ff136352-6a92-41d4-9c2c-6cc783cb989b`）；未 create/stop/update/rebuild Coder 实例，未操作 m1-b 负载。原始用户授权已核对，不把协调代理消息当新授权。

### 已实现

- [中央 broker](../../packages/dsh-agent-studio/adapters/coder_broker.py) 仅固定 register/check/install/connect/proxy 流程，受控 binding/version 解析；当前 Coder API／SQL 记录、严格已登记 Host key、同一 SSH 进程 observation→ACK→exec。凭据只在中央官方 CLI 网络通道使用，未进入预览／浏览器／DB／远端工具环境。helper 来源、组合 SHA 和许可锁定；不挂候选全包或 runtime-router。
- [BoundProvider](../../packages/dsh-agent-studio/adapters/bound-provider.mjs) 每次派发经 Bindings 权威身份、当前平台记录和活通道；固定版本根与 ownership marker，重连不换 HOME、不删除旧目录。真实文件 list/read/write/mkdir、强版本 CAS，命令 argv/cwd/env/output/exit、PTY input/resize/foreground signal/cancel/release。未知操作无自动重放，新通道不能接管旧任务。
- SQLite v2 迁移保留 D01，增加不可变 operation ID／请求摘要／channel／helper session／remote process ID／远端 PID／状态；v3 增加持久 `file_read_versions`。重复运行 ID 不能移除原进程跟踪；取消状态不被读取伪装成普通完成。
- [Host Files](../../packages/dsh-agent-studio/adapters/host-files.mjs) 实接原 sidebar 树、UTF-8 编辑保存和 Host workspaceFiles，而非只给 Agent 装 fs。原 mtime 协议映射到已读的强 version；同 timestamp 多版本永久拒绝，不因重启抹去歧义。session 权威解析之后才允许其精确 anchor 别名，不从公开路径猜环境。单文件上限 196608 bytes。
- [Agent terminal](../../packages/dsh-agent-studio/adapters/agent-terminal.mjs) 在真实 factory setup、发布前提供独立 Agent realm subprocess／workingDirectory；原 TerminalController 与原 Web／sidebar 客户端保持。冷 `session/follow` 的 stock promotion 之前完成绑定 Agent 创建。原生 terminal 的 session/tab ID 确定性映射到 durable operation ID，重启后相同标签不能新建 operation 或自动重跑 shell；该负例已实测，新的终端须显式新标签。未知 subprocess 方法拒绝；shell 活动无法证明时为 unknown。正常关闭先确认本轮进程终止并 release，再关闭 workspace/session/transport；断连绝不声称已取消。
- [launcher](../../scripts/dev/preview.mjs) 增加 `register-remote`（要求本预览已停止）和幂等 `remote-demo`。不更改旧世代；显式重连核验，稳定根及 D01 行保留。启动入口、认证私有路径及操作步骤见 README。

### 实际验证

- **6 单测 + 76 local 回归 + 25 remote 集成 + 4 持久重启检查**。local 新随机根已停止。远端真实 UTF-8／二进制写入后独立观察 hash、完整读回与 list；operation 独立 readonly SQL→完整 API→ID/list；强版本冲突保留原内容。
- 真正命令 cwd/env/stdout/stderr/exit 7 与远端 PID；PTY isatty、输入、resize、前台 PGID／SIGINT 由子进程实际观察。独立精确 PID/startTick、cwd 和 Coder 凭据缺失布尔检查；未用中央 SSH PID 充当远端 PID。
- 仅中断本轮精确自有 broker，已开始任务变 unknown，原 ID／请求／任务身份保留，重复 ID 拒绝且不回退中央；中央 canary 不变。失联任务有测试自身的有限生命周期，随后独立观察停止，**不是取消成功声明**。
- 在原生终端与命令运行时正常停止自有预览，独立确认 PID/startTick 已停止、记录 released；随后重启逐字段比较 D01/D02 项目／环境／实例／绑定／会话／强版本基线，全部 operation 身份保留、unknown 不重跑。未显式重连时文件拒绝，remote-demo 再核验后复用根，native terminal 再次创建／关闭成功，SQLite integrity_check=ok。
- [Playwright](../../scripts/dev/remote.browser.py) 冷启动原 Web，选择同一 D02 session/binding，原 Files 编辑保存→独立实际字节→完整读回/list；原生终端键盘输入→真实远端输出回到浏览器→独立文件/PID；原生关闭后再次观察 PID。3 个闭环通过，截图已查看；JS、非预期 console／RPC／HTTP、外部请求均 0。Git／changes 409、watch 403、skills disabled 为明确延期，不掩盖为成功。
- [简洁证据](evidence/d02-d03-development-selftest.json) 只引用新产物和 hash。D01 交付源码在 `artifacts/d02/d01-baseline/` 冻结，旧证据不回写。没有全套重跑 M1，也不签正式阶段通过。

### 失败与修复记录

1. 初次命令使用 lab 不存在的 `/usr/bin/python3`，operation 实际 failed/E_NOT_FOUND、无远端 PID；核对已有环境后改为 PATH 的 `python3`，一次有依据重试通过，失败文件保留。
2. Agent setup 中 strict Cordis lookup 在 fiber 尚未 active 时返回 undefined；改为安装断言用非 strict 查询，实际执行仍取 active 服务。失败命名 `D03_AGENT_SETUP_STRICT_LOOKUP`，有依据重试通过。
3. 浏览器第一次选择了未显示的 Terminal 按钮，截图证实原菜单名为 New terminal；修正选择器。第二次实际输入成功，但测试将原生 void close 响应误当含 value，修正解析；已有真实输出截图和失败报告保留。
4. 冷浏览器发现 session/follow 后台 promotion 先取得 native 写句柄；在该入口前发布绑定 Agent 后，新的冷启动 UI 完整通过。Files 初始请求带 native anchor，权威绑定解析后增加精确 alias 映射，未开放任意 cwd/anchor。

### 当时仍未完成／接续

该最小闭环交付时 Git、搜索／watch 尚未实现；下节记录随后 D03-core 的实际接入，旧证据不回写。大文件／上传／归档／批量操作、真正 local provider、环境管理与受控生命周期／新世代版本迁移、真实模型和 CLI 会话内审批／澄清、正式 OS／资源隔离、多机、真实手机、第二阶段 IDE 仍待开发和验证。当前单可信用户预览的 shell 不是根目录沙箱，依赖 symlink 不是强制只读；合法 broker 活动不计为 blocked，不能以 blocked=0 宣称没有任何网络／进程活动。长期 helper daemon／稳定目录保留，不宣称平台上所有远端进程均已清空。

## 8. D03-core 交付（历史）

2026-10-30，同一实现者继续写测，无再委派、依赖下载／安装、模型调用、commit/push 或 Coder 生命周期操作。范围仍是现有 m1-a 及本绑定自有合成目录，原持久根、远端 HOME、DB schema v3、D01 行与旧 operation 身份均保留。

### 产品实现

- [BoundReads](../../packages/dsh-agent-studio/adapters/bound-reads.mjs) + [固定只读 worker](../../packages/dsh-agent-studio/adapters/remote-read.py)：已认证 session→权威 binding/version→当前真实 BoundProvider 命令通道。产品 Git／搜索参数固定，客户端不提交脚本；结果带绑定／仓库身份与持久 operation ID，结束后停止／release，取消不换 ID 重跑，清理无法确认时明确 unknown。没有中央仓库／文件后备。
- **Git 只读**：status、暂存区与工作树 Diff、原 Changes UI；空 Diff 保持所选侧，中文／空格路径、非仓库、unborn HEAD 已实跑。每条 Git 子进程 stdout+stderr ≤196608 bytes、status ≤1000 项，超限拒绝而非假完整。禁用 hooks、fsmonitor、external diff、textconv、全局配置和凭据交互；绑定内真实 `.git` 与 repo_id 校验。linked worktree、历史／graph／show、写入口仍禁用；unborn 的 diff-head gutter 明确 unavailable。原 Stage／Unstage／Commit／生成控件已禁用，后端仍最终拒绝。
- **搜索**：文件名／路径与 `content:` UTF-8 字面匹配，结构化路径／行号／预览及每项 identity。未安装／上传 rg，不声称正则或完整 gitignore；扫描 ≤5000 项、≤200 hits、深度 ≤24、文件 ≤196608 bytes、内容 ≤8 MiB。binary／encoding／symlink／大文件等跳过或触顶有 `complete:false`／具体原因。没有完整分页能力；原 UI 明示 partial。
- [BoundWatch](../../packages/dsh-agent-studio/adapters/bound-watch.mjs)：原 fs-watch 升级路由接真实 helper 共享目录轮询，周期 2500 ms 加请求耗时，不冒充原生事件。非递归，每目录 ≤1000 项，≤32 目录／16 sockets；大目录拒绝。每轮重新核验所有订阅 session 与通道；最后订阅关闭移除定时器，断连发送 incomplete，dispose 等待在途 poll，不监测中央 anchor。
- [私有 client 投影](../../scripts/dev/sidebar-projection.mjs)只改三个锁定 chunk，保留原 dsh／原 sidebar UI 和已安装包，不另造页面。原 editor clean 自动读回；dirty 保留草稿并显示 conflict，Save 仍用持久强版本 CAS。先词法校验相对路径，再 repoRoot join，不能用 `../` 被 normalize 吞掉。
- **打开／引用绑定**：搜索／Git 结果打开原编辑器；引用为带原 session／binding／version、path、strong_version、SHA256 和全文的快照，label 与 clipboard 明示 remote 原绑定，不设本机 file appearance。原 dsh 会把 blank 输入草稿携带到另一 workspace；实测迁移后 native Lexical chip 的 ref 字节不变，不按新绑定重新找文件，旧搜索结果不显示、foreign path resolve 拒绝。目录引用不支持，模型仍禁用。

### 最新源码验证

| 实跑 | 通过项 | 证据 |
|---|---:|---|
| Store／scope／worker／projection 单测 | 10 | `artifacts/d03/unit-final.tap` |
| D01 独立随机根回归，结束后停止 | 76 | `artifacts/d02/local-regression-9bb48bdd-b994-472b-a2b2-f5cabb79386e/integration.json` |
| D02 远端文件／PTY／transport 回归 | 25 | `artifacts/d02/integration-69073e77-b7a0-433f-b51c-6c67c1fa7c03.json` |
| 运行中任务停止／持久重启回归 | 4 | `artifacts/d02/restart-99f62b76-7eb9-4d20-9905-0457f5187b6c.json` |
| D03-core Git／搜索／watch／认证／负例 | 11 | `artifacts/d03/integration-c84e592b-4984-4b0a-9a56-906f59fa725f.json` |
| 取消／断连／带订阅重启 | 3 | `artifacts/d03/lifecycle-9f41a681-3929-4b7a-9b60-447840b4fa1a.json` |
| 最新重启后的原 UI 全链路 | 8 | `artifacts/d03/browser-final-5/browser.json` |
| 最终认证／全量 SQL-API-list／部署／权限／语法 | 5 | `artifacts/d03/final-verification-6c7ba240-d4fe-4469-9c5c-5334b3508f20.json` |

测试命令见 README 和 [D03-core 简洁证据](evidence/d03-core-development-selftest.json)。独立 readonly SQL→完整 operation API→ID/list、实际远端 hash→完整读回/list 均通过；取消后精确远端 PID 独立观察停止。重启逐字段比较项目／环境／实例／绑定／会话／强版本基线和全部 operation 身份；没有重置 DB、改旧世代或自动重放。

原 UI 从真实认证登录开始，依次搜索→编辑器→引用→跨 workspace 快照不变；两类 Diff 实际展开→Git context 打开原 editor；原 native terminal 外部写→clean 刷新／dirty 冲突并 Save409。引用 native Lexical JSON 已直接读回；真实 terminal 输出与远端文件/PID 交叉核验，终端关闭后精确 PID/startTick 已停止。最终 8 流程及截图已查看；JS、非预期 HTTP／RPC／console、外部浏览器请求均 0。只允许精确尚未适配 history／generation 等错误，不能宽泛忽略 Git／搜索／watch 错误。

### 保留失败与纠正

- `D03_GIT_RESERVED_MARKER`：新合成 repo 的 ownership marker 成 untracked，status 路径守卫拒绝整份结果；只跳过精确保留行，未放宽直接路径守卫。
- `D03_EDITOR_WATCH_SYMBOL`：editor chunk 无 main bundle 的 helper；改用该 chunk 已有 hostRouteUrl 并转换 ws/wss，真实 UI 重跑通过。
- 投影 seam 缩进不匹配先明确失败，改为唯一计数校验；Files native tab、中文 CSS selector、Diff 默认折叠与 PTY 换行的测试假设均经实际 DOM／截图／输出修正，失败产物保留。
- 原 blank 草稿跨工作区不会自动清空；撤回该测试假设，改为具名快照且验证 ref 字节／原身份不变，不掩盖原生 transfer 行为。
- `D03_UI_SIDEBAR_TRANSITION`：切回 workspace 的临时打开按钮在自动恢复时 detach；改等实际 native 标签栏。
- `D03_UI_TERMINAL_NOT_WRITABLE`：测试在 emulator 存在但 native 输入控制尚未 ready 时键入；改等 xterm 反映 native writable 的 textarea 状态，没有重放未知命令。最后两轮完整 8 流程均通过。
- `D03_FINAL_OBSERVER_BATCH_LIMIT`：最终测试把 29 个本预览历史 PTY PID 一次交给上限 20 的只读观察器，请求被拒绝；保持观察器限制，分批一次有依据重试。最终 29 个 PID 均独立观察为不存在／zombie，pending/running=0、watch clients/directories=0。私有权限、30 个锁定来源文件、16 个 D01 冻结文件、部署源码／投影摘要及旧证据均核对；本轮新启动日志增量 0，历史 5360 bytes 失败日志保留。

原 D01／D02 证据及冻结源码保留，新增证据只引用实际产物和摘要，不回写历史失败。本轮 D03-core 可交付继续调度 **local provider → 模型／会话交互**；Git 写／历史、完整大目录与分页、大文件／上传、正式隔离等仍按原范围补齐，**不宣布全项目或正式 M1/M2 完成**。

## 9. D04-local 交付（历史）

2026-10-30，同一实现者写测，无再委派、下载／安装、模型／外部 CLI 会话、commit/push、全局／生产修改或 Coder 生命周期操作。只修改本机产品和自有持久预览，回归沿用已授权 m1-a；未碰 m1-b。原 D01 metadata-only、D02 remote 数据和不可变策略保留，不把 agent 消息作为新增权限。

### 产品实现与可重复入口

- [LocalProvider](../../packages/dsh-agent-studio/adapters/local-provider.mjs) 只在已认证 principal/session/version 权威解析及 `kind=local`、`provider=local-managed`、显式 execution policy 之后进入。remote、unknown、失效绑定无本地后备。目录 dev/inode/realpath、相对路径／逐级 symlink 与本地执行授权分别检查；cwd 不是 containment。
- 复用已安装并锁定的 `LocalFileSystem`、`LocalSubprocessRuntime` 和 native node-pty；装在**实际 factory Agent** 的派生服务 scope，由该 Agent 的 guarded fs/subprocess 和同一 Host Files 消费。没有第二个页面、第二套 factory 或 metadata-only 假执行。原 list/read/write/mkdir、强版本保存、BoundReads Git/search/reference、BoundWatch 与 TerminalController 均复用。
- `preview.mjs stop → register-local → start --host <loopback> → local-demo`，具体命令见 [README](../../README.md)。登记仅创建新的自有 `.preview/agent-studio/projects/d04-local-v1`；catalog 为 `local-managed-d04-v1`／`d04-trusted-local-v1`。重复登记核验并复用，local-demo 不重复创建绑定和会话。独立 HOME/tmp 在 `.preview/agent-studio/local/d04-local-v1`，不读真实用户项目／生产 profile。根／策略改变仍需新快照、版本及会话。
- [fence](../../scripts/dev/fence.mjs) 仅给受管 local 启动一次精确 argv/cwd/env capability，跨异步续段到期；保留 broker 和 generic subprocess/network/model 默认拒绝。child 启动只含 PATH、独立 HOME、LANG、LC_ALL、TMPDIR，public env 只允许 TERM/COLORTERM；native DSH_SESSION_ID 验证后剥离。SDK systemd probe 只获得固定短时探测权限，不开放任意 systemd 启动。
- schema **v4** 在旧表追加 `execution_kind` 和独立 local runtime/process/PID/startTick；SQL trigger 禁止本地身份更改或混入 remote helper/channel 字段。旧 operation 不重写，unknown／旧 native tab 重启不能新建 shell 冒充恢复。normal shutdown 等待在途启动和同一 mutation queue，独立确认进程停止后 release，watch 先清理；晚到 cancel 不降级 released。
- local 文件写仅无 NUL 的 UTF-8，读写上限 196608 bytes。真实输出 ring ≤1 MiB、每 read ≤64 KiB，过期游标明确 truncated；每 binding ≤8／全局 ≤32 个任务（包含启动中）。Git／搜索／watch 的既有限制与 partial 原样保留。引用和轮询明确 local/remote；原 blank 草稿迁移保留原快照，而非按新环境重新读路径。
- **这是受信任单用户执行，不是 OS 沙箱**。SDK 当前使用 process-group/tree 管理；shell 可执行可信用户命令，cwd/文件 guard/独立 HOME 不等于 root、网络或同 UID 强隔离。全局 fence 未撤销，但不承诺阻止可信 shell 自行启动网络命令。

### 当前源码真实验证

| 实跑 | 通过项 | 产物 |
|---|---:|---|
| Store／local authority／identity／ring／shutdown race／fence | 15 | `artifacts/d04/unit-final.txt` |
| local API、物理字节/SHA、SQL/full API/list、Git/search/ref/watch/PTY | 10 | `artifacts/d04/integration-e7453830-d295-4c9d-82a4-9b2ff5649da4.json` |
| local native PTY+command 停服、持久重启、旧 tab、remote断连／同名文件 | 5 | `artifacts/d04/restart-7cba53ed-fb59-4cc0-ae05-37deddcf5e08.json` |
| 原 local UI Save／Git／search／ref／PTY／两绑定切换／冲突 | 11 | `artifacts/d04/browser-final/browser.json` |
| D01 新随机根回归（已停止） | 76 | `artifacts/d02/local-regression-63b39e06-d447-4050-aa38-f0ec3b128aeb/integration.json` |
| D02 remote API／停止重启 | 25 + 4 | `artifacts/d02/integration-0c33c960-69fd-4381-8b9f-fb9147f822ef.json`；`artifacts/d02/restart-5bad7b0e-8a96-40bd-a615-9258f917cc6f.json` |
| D03-core／取消与watch生命周期 | 11 + 3 | `artifacts/d03/integration-146aba32-490b-466f-bb1a-ee8a80408410.json`；`artifacts/d03/lifecycle-e7a425f4-aa43-4c07-a64b-822cb773dbbe.json` |
| 原 remote UI 完整回归 | 8 | `artifacts/d04/remote-browser-regression/browser.json` |
| 最终全量 SQL/API/list、进程／来源／权限／语法／认证 | 5 | `artifacts/d04/final-verification-76cf91b9-7043-428d-842b-f37c179af2f1.json` |

- schema v3→v4 前 535 条旧 operation 及全部旧元数据原列 hash 不变。local 写入后独立物理字节/hash→完整 API→list/search；新增 identity 直接 readonly SQL→完整 API→list；停服重启保留。未删除测试数据或 reset DB。
- 本轮最后完整 checkpoint 比较 **928 条 operation**；integrity_check=ok，pending/running=0、watch clients/directories=0。独立观察 **100 个 local PID/startTick 身份、36 个 remote PTY PID**，均已停止或 PID 身份已变化。保留 5 条历史 unknown 与 1 条早期竞态 cancelled（其进程也已停止），没有回写假绿。全部 local operation 的 remote 字段为 NULL。
- public health200、local/remote 新读接口无／错 auth401、正常 auth200，原浏览器登录到数据加载。两绑定同一相对文件名显示不同字节，remote 断连 read/write/command/search/reference 拒绝且 local canary hash 不变；旧 local task 换成 remote session 拒绝。原 Files 保存、staged/worktree Diff、native PTY 输入输出／resize／cancel、clean polling 刷新／dirty 保留与 Save409 均实跑；截图已查看。两个浏览器结果的 pageerror、非预期 HTTP/RPC/console、外部请求均 0。
- 44 个锁定来源（含 14 个 local SDK／PTY 文件）、部署源码及投影、16 个冻结 D01 文件和三份 D01–D03 旧证据 hash 通过。23 个 ESM／6 个 Python 语法通过；私有根 0700、敏感文件 0600-or-stricter、gitignore 通过。新启动日志增量 0，历史 5360 bytes 日志保留。ESM＋预编译原客户端没有额外 build；本轮不改容器／镜像，因此不执行未授权的 Docker rebuild。

### 失败保留与纠正

1. `D04_FIXTURE_GIT_SYMLINK_UNTRACKED`：负例 symlink 成为 untracked，原 Git worker 正确拒绝；只在自有 fixture 新增精确 `.gitignore`，不删除链接／数据、不放宽产品。保留 `integration-f90640f3-54f0-42f0-867f-61a5ea6b9195.json`。
2. `D04_NATIVE_TERMINAL_SESSION_ENV`：实际原 TerminalController 传 DSH_SESSION_ID 被 local whitelist 拒绝；核对上游后由 adapter 先验证权威 session 再剥离，public env 权限不扩大。保留 `restart-c8caf28c-b0c8-477a-b056-f641a29f34e7.json`。
3. `D04_SHUTDOWN_CANCEL_RELEASE_RACE`：进程实际已停，但晚到 native cancel 将 released 降回 cancelled；改为与 dispose 共用 operation queue，新增确定性单测并真实停服复验。保留 `restart-31b9ce7b-2a27-4939-9386-da4aec5acedc.json` 及原 cancelled DB 行，不事后改状态。
4. `D04_UI_HIDDEN_WORKSPACE_SELECTORS`：原 UI 保留隐藏 pane，测试 strict selector 找到两个搜索框；查看失败截图后仅给当前 workspace selector 加 `:visible`，一次有依据重试通过。保留 `artifacts/d04/browser-1/browser.json`，后续 `browser-2` 与 `browser-final` 均 11 项通过。

新 [D04 简洁证据](evidence/d04-local-development-selftest.json) 保存真实命令、输出／失败路径及 hash，不嵌套旧报告。运行预览继续保留；本轮只是 D04-local 出口，**不是全项目、正式 M1/M2 或发布完成**。

### D04 当时的下一切片交接（历史，仅记录）

- 后续环境调查指出 `coder_broker.current()` 只接受 running+connected；`register()` 写 catalog 并拒绝快照变化，二者都不是实时环境发现。已有 `scripts/m1/coder_template.py` 的 owner:me workspace 列表查询仍须产品授权过滤。Store `newBinding(binding_id+expected_version)` 可追加版本；environment 重复登记当前仅返回旧行，后续需可信实例观测／失效处理。
- 协调器读到的 Coder v2.37.8 公开源码说明：创建 build 为 `POST /api/v2/workspaces/{id}/builds`、预期 201、transition=start|stop；可选 template_version_id/rich_parameter_values；查询 build 为 `GET /api/v2/workspacebuilds/{id}`。**这只是公开接口依据，尚未校验 tag/commit/部署镜像对应关系，未执行生命周期**。下一实现应核对确切版本、接真实执行器；缺少某动作实跑授权只限制该动作／验收，不应用永久 stub 冒充功能。
- UI 候选为原 sidebar `betterSidebar.registerTab/openTab`，无会话首次入口还需核对。D04 当时不实现发现，不启用／运行 create/start/stop，不改 m1-a/m1-b 生命周期；当时待调度的模型／会话交互现见第 10 节，旧 M1 受阻审核保持不动。

## 10. D05-model-session 交付（历史 checkpoint）

2026-10-31，同一实现者写测，无再委派、依赖安装、真实外部模型／编程 CLI 调用、commit/push、生产／全局修改或 Coder 生命周期操作。只使用新的自有本地合成项目和已授权现有 m1-a；不碰 m1-b。保留原持久根、旧不可变策略和所有失败。**本节是离线协议驱动的真实 native 路径验证，不是模型质量、真实供应商连接、正式 M1/M2 或全项目通过。**

### 产品实现与入口

- [ModelSessions](../../packages/dsh-agent-studio/model-session.mjs) 复用 settings revision、原 provider/modelCatalog、credentials.resolve、sessionController 与 Agent loop。原 Models／picker／composer／Stop 原样使用；显式 `studio-model-*` 路由和 `STUDIO_MODEL_*` 引用，HTTPS 的 `openai-completions` wire 有真实 installed adapter 调用路径，不用永久 disabled 或 fixture 回答替代产品实现。只开放 text、无 reasoning；自动发现、其它协议与后台生成仍拒绝。
- [私有 credentials](../../packages/dsh-agent-studio/credentials.mjs) 只接新显式受保护凭据，固定 vault 0600、固定浏览器认证 record；不接客户端路径／生产发现，describe 不返回值，损坏 vault 的诊断不引用原始秘密。配置 SQL／日志／工具环境不存凭据值。
- `register-model-local`／`register-model-remote` 停预览后追加新快照 `d05-model-local-v1`／`d05-model-helper-v1`；`model-local-demo`／`model-remote-demo` 幂等复用。旧 D01–D04 权限不放宽，m1-a 目录仍按新 binding/version 长期拥有。具体使用／真实模型所需输入及命令见 [README](../../README.md)。
- 每次真实 `llm/stream` 再核验 Agent-loop 来源、权威 principal/session/binding/version、active request/native signal、provider/model、配置 revision 及规范化 settings SHA。accepted 仅入队；真实完成／失败／中断及消息落原生 JSONL。每 session 最多一个未终结请求；steer/updateQueue 未开放。
- [Agent tools](../../packages/dsh-agent-studio/adapters/agent-tools.mjs) 安装在真实 Agent realm，native read/write/edit/bash/questions 与 scoped literal search 消费已绑定 provider，未适配工具不可用。mutation 逐 call 原生审批、批准后再核验、读前强版本 CAS、未读 create-if-absent；bash 仅前台 ≤60 秒。SQL＋AsyncLocalStorage 关联 request→call→真实 operation／远端身份，断连不回退、不换 ID 重放。
- [ModelState](../../packages/dsh-agent-studio/model-state.mjs) 的 schema v5 保存配置／选择／请求／tool call／operation 关联及 controls。原 approval/userQuestions UI 和已认证 reply 接 principal/session/binding/version/request/call/event/run、硬 deadline、一次性转换与 delivery；正常 60 秒，显式 fixture 15 秒。取消／重启使旧允许失效；已有 native turn 断连后仍可取消，不要求活执行通道，也不产生新 provider 操作。
- D03/D04 快照保持原身份／版本／内容／SHA，不按新 cwd 解释。跨绑定发送在入队前拒绝，原 UI 留可修正 chip 草稿；原生 file/image/未知内容分支拒绝。fixture 只发受控 SSE／tool call，不执行工具或写产品 JSONL；窄网络能力限显式动态回环 POST，默认 DNS／网络／generic subprocess fence 保留。可信单用户不是 OS 沙箱。

### 最新源码实际验证

| 实跑 | 通过项 | 产物 |
|---|---:|---|
| 单测：旧 Store/local 加 controls、revision、vault、取消、窄网络能力 | 21 | `artifacts/d05/unit-21.tap` |
| 本地原生 adapter／Agent／六工具、审批／问答、错误／截断／取消／重启 | 10 | `artifacts/d05/integration-d7642d1f-d749-4943-933a-3306248c89a8.json` |
| m1-a 六工具／独立物理字节／中央 canary／断连拒发与取消 | 4 | `artifacts/d05/remote-39a2f340-21f3-47ae-a8ae-923aeea64e39.json` |
| 原 UI Models／picker／local+remote Send／审批／问答／取消／引用草稿 | 7 | `artifacts/d05/ui-final/browser.json` |
| 重启后全量 SQL/API/list、物理 JSONL、来源／权限／认证／语法 | 6 | `artifacts/d05/final-verification-23c45808-d571-4fea-b131-b69b2aa95d27.json` |
| D01 新随机根（已停止） | 76 | `artifacts/d02/local-regression-ac5c6ceb-eb8d-47b9-bdc8-e98420f4acf4/integration.json` |
| D02 remote／停服重启 | 25 + 4 | `artifacts/d02/integration-759e999f-cad4-4a90-82c5-9f2c330c299c.json`；`artifacts/d02/restart-a0bc8188-acfb-405d-be99-c363ff2d4688.json` |
| D03 core／生命周期 | 11 + 3 | `artifacts/d03/integration-5cc3eafe-052a-42bf-b62c-bb5eb42e2231.json`；`artifacts/d03/lifecycle-376e7de4-99a4-4d70-80bc-595b55c6c432.json` |
| D04 local／重启 | 10 + 5 | `artifacts/d04/integration-6da63395-56d3-40e1-a394-7bc7765338f6.json`；`artifacts/d04/restart-c4773a05-001d-484f-ada8-f3c067bd5199.json` |
| 原 local／remote UI 旧功能回归 | 11 + 8 | `artifacts/d05/d04-ui-regression/browser.json`；`artifacts/d05/d03-ui-final/browser.json` |

- **存储闭环**：直接 SQL→完整 API→list 检查 1356 operations、39 model requests、59 controls；9 个完成过会话的物理 JSONL（含 zstd）→解析→native inspect/list→重启保持。schema v4 的 7 表旧行完全不变，含 928 operations；integrity=ok，无 active operation/request/call/control/watch。178 个历史 local PID/startTick、45 个 remote PTY PID 独立观察已停止／zombie／身份变化。6 条 unknown operation、9 failed／2 interrupted request 和 failed config revision2 原样保留。
- **认证与 UI**：public health200，model/config/control/native 保护端点无／错认证401，正常认证成功；原浏览器登录到数据加载。三次 Allow once＋一次 question Submit 均真实到达 native tools；未批准无写、一次批准至多一次、跨主体／会话／绑定／版本、重复／过期／重启拒绝，断连后批准不能生成工具副作用。流式错误／截断不当完成。自动化同意仅为 synthetic fixture 授权。
- **UI 创建证据区分**：`ui-settings-verified/browser.json` 第一项确由原 Models UI 新建 route／credential，后续 picker timing 失败保留；最终 `ui-final` 复用该已持久化配置完成 7 组，不冒称这次重新创建。跨绑定 chip 的 native Lexical ref 字节不变、拒发前 request 数不增，纠正草稿在新 remote session 实际使用 native default。approval／question／cross-binding／cancel-reopened 截图已查看，最终非预期 JS/HTTP/RPC/console 与外部浏览器请求均 0。
- **运行与边界**：66 来源锁（新增 22 native model/settings/tool/control/UI 文件）、16 冻结 D01 文件、D01–D04 证据不变；30 ESM／7 Python 语法通过。293 私有文件／89 目录权限通过，保留历史 5360-byte log、新启动增量0。`closeout-data.json` 扫描 180 文件无 synthetic model credential 泄漏，vault0600、两个 ref 的实际值仅私下比较。回环扫描仅显式测试 host、动态端口及 endpoint guard；未读真实 `.env`，未改容器／镜像，不执行授权外 Docker rebuild。

### 保留失败及修复

- `D05_CREDENTIAL_RECORD_CONTRACT`／`D05_CONFIG_SCHEMA_DEFAULTS`：核对 native 浏览器认证 record 与 settings 规范化，不用猜测 API。工具严格 Cordis 注入、bash description／shellEnv、取消等待真实 in-flight 请求、remote full-read 强版本均实际修正；原失败 integration／remote JSON 保留。
- `D05_UI_MODEL_DEFAULT_ARRAY`：原表单省略 input，schema 规范化成 []；写前明确 text-only／reasoning=false，失败 revision2 不改写。`D05_SETTINGS_VIEW_INJECTION`：settings/mutate 返回原 namespace view 并补真实 settingsController 注入，经独立 RPC 后再 UI 验证。
- `D05_NATIVE_DEFAULT_NOT_INSTALLED`：只存 SQL fallback 会导致新会话 `{{model}}` 缺值；现在先调用真正 native selectModel 安装，再持久选择。原 `ui-native-selection` 失败及后续两轮完整 UI 成功都保留。
- `D05_CANCEL_BINDING_LOOKUP`：断连取消修复误用不存在的 studio.binding；改 Store.binding，增加 ownership/no-live-provider 单测，本地10＋远端4＋UI7均复验。失败 `integration-4413480a-3bff-414a-a05b-7b92db046729.json` 不覆盖。
- UI harness 的隐藏 custom fields、workspace scope 切换、menuitemradio／当前模型 no-op、文件名查询与 `.written` 重复匹配均按实际 DOM 纠正，失败目录保留。D03 回归8个功能已过后仅 schedule/catalog disabled 未列预期；只补该精确拒绝，`d03-ui-final` 再完整通过，不忽略其它 Git/search/watch 错误。

简洁 [D05 证据](evidence/d05-model-session-development-selftest.json) 保存实际命令、产物／失败路径及 SHA；未嵌套改写历史报告。文档检查为 20 份文档／214 本地链接、39 项回归通过，两份 SHA256SUMS 与 `git diff --check` 通过，实际输出留在 `artifacts/d05/docs-validation.json`。最终只读认证再核对 9 个模型／控制／原生端点的无／错认证，共 18 个401，正常 descriptor revision9 与 health200；记录在 `artifacts/d05/final-auth.json`。预览与显式 fixture 保留运行，私有登录入口路径见 README，不发布 token/cookie。**下一切片仍为 ACP 会话交互、环境管理与恢复；真实模型接入需要自选 HTTPS endpoint／model／受控新 credential／明确 prompt 与绑定后另做验收。** 本轮不恢复受阻 M1 审核，不宣布全目标完成。

## 11. D06-ACP-client 本轮交付

2026-10-31，分类 build、采用 loop；同一唯一写入者完成协议核对、实现、逐步验证与文档收口，没有再委派。**限定结论：桥接实现及本地／m1-a 离线 ACP 协议验证通过；真实外部编程 CLI／模型、正式 SC-12 和原任务恢复未执行／验收。** 不恢复受阻 M1 审核，不宣布整个 goal 完成。仅操作新自有 local 项目及既有授权 m1-a 的新绑定目录；无依赖安装、生产／全局／镜像修改、Coder 生命周期、m1-b 操作、真实秘密复制、commit/push 或公网开放。

### 实现与真实路径

- [AcpSessions](../../packages/dsh-agent-studio/acp-session.mjs) 直接用 installed `@agentclientprotocol/sdk` **1.4.0** 的 client builder／`ndJsonStream`，执行 initialize／能力协商／session/new／prompt／update／cancel。不是 dsh-acp 服务端、PTY 喂字或只批准启动。SDK 合作式 cancellation 外另设硬 deadline；task180秒，initialize/new各15秒，普通control60秒、peer15秒，清理有界。
- [受控 backend registry](../../packages/dsh-agent-studio/acp-backends.mjs) 从私有0600 catalog加载固定 executable/version/hash/argv、协议、kind/policy、专用 `STUDIO_ACP_*` refs、bootstrap和assets。客户端仅提交backend ID、prompt和身份断言。新 `d06-acp-local-v1`／`d06-acp-helper-v1` 与绑定／会话不放宽旧快照；按 authenticated principal/session 解析后才派发，A→B及payload自称批准均在零operation时拒绝。
- [版本化 launcher](../../packages/dsh-agent-studio/adapters/acp-launch-v1.py) 通过同一 Provider 安装／完整读回 hash，核验 bootstrap/binary/assets、cwd、专用 HOME/env。内部 WeakMap 一次性 capability 传专用secret，不进持久input／manifest／operation。exec保持真实PID/startTick；首帧identity关联task/instance/binding/version/manifest/operation。新私有XDG/HOME不读旧账号配置。受管可信代码执行仍不是OS sandbox。
- [有界 stdio](../../packages/dsh-agent-studio/adapters/acp-stdio.mjs) 复用 frozen helper 既有stdin pipe／write／read／status／terminate，新增产品内部EOF适配，不修改冻结helper、不在远端装完整dsh。真实7-byte分片／UTF-8、JSON-RPC分帧、序号／base64、stdout1MiB／stderr16KiB／frame64KiB／event1000及总payload1MiB限制；不完整EOF、异常退出、超限明确失败。fs/terminal不广告且明确unsupported，无中央默认文件服务。
- [AcpState](../../packages/dsh-agent-studio/acp-state.mjs) 复用 D05 ControlState，schema6保存task／stream event／operation lineage／controls及不可变response。原scope的 approval/question事件和server-owned WeakMap接原UI，不伪造native model turn。control绑定principal/session/binding/version/run/task、CLI session/instance、RPC request与deadline；一次消费，实际Provider写stdin前再次核验迟到／取消／重复。仅CLI原提供的once选项；typedform按schema验证，unsupported不吞掉。
- [原 sidebar ACP tasks](../../packages/dsh-agent-studio/acp-sidebar.mjs) 由hash-locked投影装入原会话：选登记backend、Start／进度／Cancel／history，权限和问题仍由原Allow once／Reject／Submit处理。ACP journal不是native模型历史。`stdio-written-unconfirmed`不冒充peer ack；实际使用回答由本轮receipt和流更新另证。
- 退出／取消核对真实进程已停后release；断连保留unknown且不fallback、不换ID、不重放旧决定。graceful restart真实阻塞peer被停止、旧control失效、不启动替代CLI；crash recovery、session/load/resume及原任务恢复不在通过范围。每session1个活动task、每task至多4个待答control；URL elicitation、pattern/format等明确不支持。

### 最新源码实际验证

| 实跑 | 通过项 | 产物 |
|---|---:|---|
| Store／共享controls／backend／实际mutation gate／重复RPC | 27 | `artifacts/d06/unit-27.tap` |
| installed SDK＋真实LocalProvider stdio／错误／一次性批准／typed form／真实待审批重启 | 15 | `artifacts/d06/local-71034b28-3607-46fc-9e9a-989e4c1c5bd1.json` |
| m1-a form／分帧／取消／精确broker断连，独立字节与PID观察 | 4 | `artifacts/d06/remote-4cd09830-e4b9-4e12-9bdd-db4841420a25.json` |
| 原ACP UI local+remote／拒绝／超时／取消／reload／390px | 7 | `artifacts/d06/ui-final/browser.json` |
| D05原生本地／m1-a定向回归 | 10 + 4 | `artifacts/d05/integration-6ae4aa0b-e275-443b-beb0-018a2544d114.json`；`artifacts/d05/remote-83a894de-79a2-40f2-a758-2d6db97b82da.json` |
| D05原UI配置读回／picker／local+remote六工具与controls／引用／取消 | 7 | `artifacts/d06/d05-ui-regression/browser.json` |
| 重启后SQL/API/list、真实日志、auth、来源、权限、语法 | 7 | `artifacts/d06/final-verification-dc9c4700-c4b9-425b-92aa-fa5efbff92d2.json` |

- **迁移 checkpoint**：`pre-migration-snapshot.json`→`schema6-preservation.json`，13表旧行完全一致，含1356 operations／39 requests／59 controls；schema6、integrity=ok。后续D05回归合法新增revision／更新选择，不能把迁移时比较冒充当前所有模型配置字段永不改变。最终另验证schema4的7张基线表旧行（含928 operations）仍不变。
- **最终存储闭环**：1587 operations、23 ACP tasks、26 ACP controls、320 events直接只读SQL→完整API→ID/list/events→重启读回；52 model requests／78 controls及11个完成过会话的物理JSONL／zstd→native inspect/list保持。D06 sessions的model_requests为0，无active operation/task/control/watch。203个local身份、45个旧remote PTY PID及10个ACP remote身份独立核对已停／zombie／身份已变。2个unknown ACP tasks、8条unknown operations及早期失败保留。
- **认证／凭据**：public health200；8个ACP端点无／错auth均401，正常登录→原UI→读写成功。synthetic ACP credential由原credentials/set写固定vault→私下直接读回→describe/backend readiness，414个非vault文件扫描不含该值；357文件／111目录私有权限通过。客户端不能伪造WeakMapticket或用MODELref替代ACPref。
- **真实副作用**：批准前无业务receipt，once只对应原实例；拒绝／超时／晚答不写。form的string/integer/boolean答案真正进入peer文件；本地完整bytes/hash/API/search，m1-a独立只读Docker观察实际文件hash、cwd、PID/startTick，与API/SQL一致。远端失败同名中央canary不变。断连只终止经cmdline/PPID/startTick核对的本轮broker，不动平台Agent；旧remotePID后来独立确认消失，但task仍unknown，不冒称cancelled。
- **原UI**：最终local/remote真实Start→原审批→原typed question→完成；reject／timeout／cancel及reload历史通过。最终远端approval/question/complete和390px截图已实看，document scroll390、panel宽389，无横向溢出；不是实际手机验收。JS/console/非预期RPC/HTTP/外部请求均0，skills/list disabled按原边界保留。D05回归local/remote完成截图已查看；该轮复用已有provider（created=false），不冒称重新建配置。
- **来源与运行**：75个来源锁（含9个ACP SDK文件）、16个冻结D01文件及旧证据不改写；38 ESM／10 Python语法通过。新启动log增量0，历史5360-byte日志保留。配置扫描只见显式回环测试host／动态端口和endpoint guard，无新增固定目标端口；未读真实.env，未进行授权外Docker rebuild。没有为凑数重跑无关M1；D01–D05受影响Store、身份／来源／文件读接口及native controls/UI完成定向回归。

### 保留失败及修复

- `D06_TEST_SCHEMA_EXPECTATION`：首次schema6单测20/21，旧断言仍预期5；修正断言并补ACP测试，阶段24/24、最终27/27。失败 `unit-schema6-regression.tap` 和各阶段通过TAP均保留。
- `D06_UI_PAREN`：首次sidebar语法检查报 `Unexpected token ')'`，移除多余闭括号后syntax及24单测通过；错误来自当时命令输出，未伪造失败TAP。另一次credentials helper批量替换造成的中间递归在部署／运行前定点修正，后续vault真实链路通过。
- `D06_TEST_NATIVE_QUESTION_AUTOADVANCE`：原单选控件已自动下一题，测试又点Next导致空整数题超时；按实际原组件去掉多点，业务receipt未写、deadline正常。`artifacts/d06/ui-first/browser.json`及failure截图保留，包括原cleanup_error；后续cleanup先确认任务仍live。
- `D06_TEST_HIDDEN_SESSION_PANES`：第二轮local四组已过，切remote后locator误匹配保留的hidden pane；改为visible panel内定位，非修改产品绕过。`ui-native-questions/browser.json`／failure截图保留；之后`ui-visible-scope`和最终`ui-final`各7组完整通过。

### 交接与未执行项

简洁 [D06 证据](evidence/d06-acp-client-development-selftest.json)索引8条实际测试命令、39个产物引用、40个源码指纹、12张最终截图及保留失败；README给出入口、显式登记与复跑命令。JSON完整读回与全部引用hash核对通过，旧D05 evidence SHA不变。文档20份／本地链接224个／文档回归39项、8份调研和32项实施SHA、`git diff --check`通过；实际输出与最终文件摘要保存在 `artifacts/d06/docs-validation.json`。最终 `final-auth.json` 再核对health200、匿名根页401、8个ACP端点无／错auth共16个401，已认证descriptor／完整task list与SQL一致；D05常驻fixture cmdline/startTick也已核对，不输出秘密。

保留可运行预览 PID1234150、run `32ba1cd1-8817-4d8d-9287-dd78447ea8e7`，当前origin `http://127.0.0.1:35047`（动态值，后续以status为准）；私有认证文件 `/home/ubuntu/workspace/agent-studio/.preview/agent-studio/login.url`，不输出token/cookie。D05模型协议fixture PID538557／任务`bit7syyr7`是必要常驻测试服务，不重复启动／等待退出；D06peer按task启动，最终没有活动peer／待完成测试。

只读inventory保存于 `backend-inventory-local.json`／`backend-inventory-remote.json`：本机OpenCode1.2.20仅查到ACP binary markers，Codex／Claude Code仅元数据，没有调用这些CLI；m1-a managed PATH没有node/opencode/codex/claude，Python3.13已核验。真实外部CLI还缺批准的实际可执行版本/hash/协议argv、允许kind/policy/绑定、专用认证与必要非秘密配置、允许的任务／副作用；未自动安装或运行真实模型。**正式SC-12、真实模型、实际手机、强隔离、crash recovery／原任务恢复均未通过；下一切片继续环境管理与原任务恢复，不结束总goal。**

## 12. D07-environment 阶段交接（最终综合实跑未通过）

2026-10-31，build／fix采用loop，同一唯一写入者，无再委派。**阶段结论：环境发现及新UI链路有通过证据，最终综合实跑未通过。** 遵照收敛指令停止追加远端负载、综合／全UI重试；最后只做离线时序、源码、存储及认证核查并保留预览。未启动D08，不以阶段报告冒充D07完整交付或正式验收。

### 已实现的路径与边界

- [环境状态](../../packages/dsh-agent-studio/environment-state.mjs)／[Manager](../../packages/dsh-agent-studio/environment-manager.mjs)：schema7保存不可变observations、head revision、lifecycle requests和connection links。注册快照不冒充live status，lifecycle/build/job/platform Agent/helper/channel/identity与观测时效分别显示。query失败／陈旧明确拒绝派发；旧17表及原实例／绑定历史保留。
- [中央执行器](../../packages/dsh-agent-studio/adapters/coder_environment.py)复用原broker专用凭据，owner＋org＋workspace/template allowlist过滤，current build/resources与直接只读SQL关联。已核对运行版本`v2.37.8+7ac93cf`、commit `7ac93cffea828ca2d9514cfc6c0ad6337834aebe`，Coder server镜像digest `sha256:8514c20c3c7811a9835eb903c5123b0090ba6538dc8bcc8281624d0bdedd9063`；不要与workspace image `sha256:35749aeb9ddb29fa2e5213a531d81f8827d8d29ea4348488d2155a27a95a40b5`混淆。
- 固定commit公开源码确认create为`POST /api/v2/users/{owner_id}/workspaces`，start/stop为`POST /api/v2/workspaces/{workspace_id}/builds`，201；poll只GET持久build ID。真实写executor存在但本轮仅受控transport执行；private policy为0600、read_only=true/actions=[]，真实lifecycle请求／attempt均0，客户端不能改scope。固定参数不收secret，不开放delete/rebuild/credentials/state/orphan等旁路。
- prepare/confirm绑定认证主体、目标、固定模板、参数／policy hash、副作用、phrase与期限，确认CAS＋POST前attempted_at一次消费；同目标锁防并发。accepted不等于ready；job失败／deadline／未知提交分开，unknown/timeout不POST重试且保留锁。stop不隐式删数据，不冒称原进程取消成功。
- [原环境面板](../../packages/dsh-agent-studio/environment-sidebar.mjs)由hash-locked原sidebar投影挂入全局native dialog及tab。未选会话可用；选择m1-a→注册对照→已有/新binding→已有/新native session→原Files/terminal。`environment.open`持久saga，request ID异参数拒绝、不自动重做。新增project `project-13c95874-8a7b-40d7-82a3-2510430e05fd`，binding `binding-6113005c-b396-4807-b48a-90f697c1395e@1`，session `session-e5dea400-7d8d-4f76-8296-4269325fdf30`及其受管子目录保留。
- buildId不作generation。同世代停／断连／陈旧只暂停、撤销旧controls并保留恢复身份；新generation/root/policy撤销旧版本，用户显式追加InstanceRecord／version／anchor／新session，不改旧任务。模型、ACP、普通operation与controls统一级联。普通remote.connect只是新认证，不是旧任务恢复；仅保留D08恢复资格失效接缝。

### 实际验证分层

| 证据 | 结果／范围 | 产物 |
|---|---|---|
| 最终离线状态／时序／旧回归 | **45/45** | `artifacts/d07/unit-stage-45.tap` |
| Python真实executor代码＋隔离transport | **5/5**；不访问真实POST | `artifacts/d07/python-stage-5.txt` |
| 真实readonly API／auth／SQL／独立broker及restart | **6项**，17表迁移旧行完整；后续新Send时间戳变化单列 | `artifacts/d07/integration-1841027f-251e-43b5-84c6-d678f7102139.json`、`integration-a3d78e7e-caad-45af-a8ad-df95f17e5ed5.json` |
| 原Web新成功链路 | **8项**；无会话入口、原Files/terminal、新native session/newbinding、390px、Escape、401；5张截图实看 | `artifacts/d07/ui-new-path/browser.json` |
| D04–D06定向真实provider／离线模型/ACP | **8项**；local命令/文件、cold local/remote六工具/审批、流取消、local/remote ACP typed form | `artifacts/d07/regression-8a70d6fc-4aa5-498f-9ee7-6d90b13815e2.json` |
| 最终综合检查及唯一一次复测 | **均未通过，0项检查完成**；前者TTL，后者helper start timeout/EOF | `artifacts/d07/final-verification-dad2d917-5207-44df-9b73-6091924d0432.json`、`final-verification-7131584c-e5b3-49c1-8f1d-e20cc07611e3.json` |
| 最后本地源码／存储／认证收口 | **5项**；不执行远端任务、不代替失败的综合检查 | `artifacts/d07/stage-closeout-final.json` |

1. migration时schema6的17表完整行均保留。D07新Send正常更新两行`model_selections.updated_at`，provider/model/revision与配置不变；时间戳与新request对应核验，不回填旧值假装immutable。随后当前17表逐字段重启比较、全部operation SQL→full API/list及links读回通过；model/ACP/native历史在前一restart检查完整重读。真实lifecycle request始终0。
2. 本地／远端冷Send分别用新request `ccb670c0-771d-494e-b93a-1a75eff630bd`／`8bc3de37-98a0-439a-88fa-b588156790df`，未经picker重选，六工具、4controls、真实字节／hash／搜索及operation lineage通过；远端流`98a9c39e-4a05-47d9-901b-032e1001daaf`真正cancelled。新ACP两任务均真实PID/startTick核对停止并release；不是外部编程CLI。
3. UI不是零网络错误：03:18:22.298 D02 channel.connected后，03:18:30.350出现`changes.ops`409/provider-unavailable；它走Host固定禁用session-change history的拒绝分支，在新session/newbinding切换前出现，不是通道故障，不声称此route恢复。原Files/terminal随后成功。清cookie场景401返回非JSON，JSONDecodeError来自harness `r.json()`监听器，原UI正确显示HTTP401。对原报告的HTTP/RPC/decode错误精确分类断言，没有笼统忽略409；JS错误和外部请求确为0。390px不是实际手机。
4. 最后部署当前源码、来源锁／projection、全部JS/Python语法、私有权限／gitignore、startup日志增量与自有preview认证值排除检查均有输出。只检查受控preview配置；不读生产.env、不读取/复制Coder秘密到产品，不做授权外Docker rebuild。常驻fixture PID538557/startTicks634479748未重启。

### 独立保留的失败与修复

- `D07_TEST_BASELINE_KEY`：无PK表不能按PK比较，改完整行多重集，旧失败保留。`D07_UI_DISCOVERY_SELECTION_RACE`：异步refresh旧闭包清空selection，改functional update＋busy禁止选择；新UI已实际越过该步骤。`D07_UNIT_NULL_PROTO`及`D07_STAGE_OBSERVATION_COLUMN`为新测试的SQLite null-prototype比较／字段名错误，定点修正一次后通过，失败文件仍保留。
- `D07_COLD_MODEL_SELECTION_NOT_INSTALLED`：已保存SQL选择的冷Agent没有原生selection，assembly报`{{model}}`缺值，request `ff850703-40b9-45bc-943a-3c86b5d375ee`实际failed、未产生工具调用。新Send先按当前权威scope/revision/credential ref安装原生同一选择；select/Send串行，撤销/过期/跨主体/aborted/mismatch/replay与已加载新选择均有定向负例。原失败不重发，不改真实供应商／配置。
- `D07_REMOTE_SEARCH_SSH_255`：历史三条unknown及原channel `aeeff644-1035-425e-886d-6a3ac7867ca0`、helper session `9f544479c7ab7ac69854247e0cdd12a7`保留。`966626f2-738a-4c34-a38d-2b90f8c12072`的process `fcf20fbe-6c6d-4791-af89-d4da27a3f6a5`／PID23134后来只读观察不存在，无原startTick/exitcode故仍unknown；`408cf66d-9600-4792-a4c0-0409a6a2f457`／`a2d2adc8-17f4-419d-9be8-85646e7a3bdd`的process分别`a42a019c-4b12-4a7c-a3c6-82203c5ee72c`／`083f3139-0930-4131-bb73-f4ce5df48be8`，无PID不等于未启动。stderr已丢失、40秒窗口脱敏分类不足定因，明确未定位，不无限扫描。`failure-ssh255-original-observation.json`保存边界；新single-read／UI成功不是历史修复。
- `D07_OBSERVATION_TTL_DISPATCH_RACE`：综合检查的`90a931c8-55fe-4e7a-8982-638ea7aa3feb`／process `72ec1377-ab1f-4286-8cb0-94531c7b8e8d`／PID23731，channel `09428b92-52ab-43fd-b0e1-7388ee8c5e8d`、helper session `14f59478188ed6f7e638e84905a00b12`，03:41:28派发期间观测过期，原cleanup未确认。已改连接空闲期也半TTL真实刷新、near-expiry派发先等刷新；失败仍拒绝，超期仍立即失效。随后定向离线证明共享刷新、刷新失败拒发、迟到旧观测不能覆盖新世代撤销、dispose停止timer/忽略在途响应。停止追加负载前已发生的真实空闲期控制面观测跨TTL保存于最后report；不是仅更新时间戳。原operation仍unknown，未追加远端证明其结果。
- 同时补 **unknown单调保护**：旧代码late start ACK可把失联记录写回running，后续关闭又改变error；当前保持unknown，可信迟到PID只作原身份补充，追加`operation.late-result`关联原request hash/channel/helper session/process/PID/旧原因，不恢复权限。status/read和晚到error不清除unknown。45项离线结果覆盖该竞态；未把历史error字段改回假造的原因，原audit链保留。
- `D07_HELPER_START_TIMEOUT_EOF`：唯一综合复测新增`17e4b4af-a7ef-441b-a4e5-61e145a724a2`，channel `0a9c8ae3-0633-46b0-ab6a-efa2d9329574`、helper session `946b442ca297fa4222056ba64a4b7a06`、process `b73ef497-d29d-4ad3-9c05-bbe5a4c437df`，PID未确认；03:44:16.798 start至03:44:26.805超时，03:44:30.770 helper EOF。该次没有把TTL当原因，仍属未定位传输/响应故障，不能确认原进程未启动。`final-retry-diagnostic.json`保留，未第三次综合重试、未广域清理。

### 交接与未完成项

[D07简洁阶段证据](evidence/d07-environment-stage-selftest.json)分别引用真实readonly/UI、离线executor、冷Send修复、最终45项守卫、两次综合失败及最后本地收口，不嵌套旧报告、不改D01–D06 evidence。总计13条unknown（早期8＋本轮5），无pending/running记录并不证明未知远端进程全部结束。只清理已确认自有任务；无PID的3条及PID23731当前结果仍未知，原PID23134缺退出事实。未停止平台Agent/workspace，未删除项目数据。

当前policy只读，真实create/start/stop/rebuild/delete、第三实例、模板／镜像／资源变更、m1-b负载、真实模型／外部CLI、手机/多机/强隔离及D08恢复均未做。保留预览与原D05fixture；认证文件仍是私有`/home/ubuntu/workspace/agent-studio/.preview/agent-studio/login.url`，实际无token origin见`stage-closeout-final.json`或status。由协调器核验本阶段结果后再接续恢复／传输可观测性，不宣布整个goal完成。

## 13. D08 同 Host 原任务恢复窄闭环（初版 WIP 已暂停）

D07阶段结果已由协调器核验，仍不是完整验收。D08 开发期间唯一写入者、无再委派，按build/fix＋loop执行；D05常驻fixture及13条历史unknown不改写／重放。首个计划出口仅是同Host内短暂transport丢失后，显式恢复原helper session／process，接续原输出，核验单次副作用，再取消并release；不扩到跨Host crash、ACP业务协议resume、真实模型／编程CLI或后台任务体系。**该出口尚未完成，以下为暂停前的开发计划，不自动继续执行。**

1. 先补有限脱敏broker／SSH／helper RPC／观测暂停诊断，做只读身份／能力预检，不用新负载掩盖不稳。
2. schema7增量迁移，保存不可变启动身份、实际retention、任务deadline、首次失联固定恢复deadline及独立游标／事件；resume token只在中央私有vault，旧身份缺失明确拒绝。
3. 独立显式恢复入口与原task接口关联；不调用workspace/open或process/start替代，不重发输入／审批。提交前再次核验原绑定／世代／策略，恢复同helper session串行化。原终端读循环可暂停，未核验禁止输入；输出缺口与native frame序号分开。
4. 先离线身份／期限／并发／撤销负例和本地同Host句柄验证，再在m1-a既有自有根做一个有截止时间的合成任务及原UI流程。只断自有transport，不停平台／Agent／daemon。SQL→完整API→列表、schema旧行、认证、语法／部署／启动日志逐项核对；实测若阻断按命名、一次定点重试、换方案保留失败，不无限重试。

### 暂停前实际进展（不是恢复验收）

- 初版已实现 [RecoveryState](../../packages/dsh-agent-studio/recovery-state.mjs) schema8、[TaskRecovery／私有 vault](../../packages/dsh-agent-studio/task-recovery.mjs)、[固定受绑定只读探针](../../packages/dsh-agent-studio/adapters/task-observe.py)，以及 `task.preflight/recovery/recoveries/recover/detach` 和原 task status/read/cancel/release 关联。原 operation 身份不被 current transport 覆盖，首次失联期限固定、helper session恢复串行；不重发命令／输入／审批，不调用 workspace/open 或 process/start 替代原任务。token仅私有 vault，DB/API/audit只引用；首轮不声称 fsync crash-durability 或跨 Host 恢复。
- 历史定向 Node **36/36**（含D08及受影响D07守卫）、固定 observer Python **4/4**、四个原 sidebar chunk seam／语法通过。本地只验证进程内保留句柄／缺句柄拒绝，未做真实 SDK 同 Host 恢复端到端。
- 真实只读 preflight **6项通过**，run `db970a50-ad64-4de9-89c0-28b37272e51b`：schema7 的21张业务表完整行多重集及13条unknown迁移后不变；原官方transport／同channel身份／helper0.13.1、retention30000ms、resume capability核验；workspace/open=0、process/start=0。缺／错auth共10次401，public health200、匿名根页401；12个部署源码匹配，新启动log增量0。**能力预检不是一次原session恢复**。
- 唯一真实UI run `ff60899a-dd0e-4b6d-b3e7-96cc30c67abd` 失败，原报告 `D08_SINGLE_TASK_UI_FAILED`、完成检查0。诊断命名 `D08_HARNESS_MULTILINE_TEXT_INPUT`：Playwright insert_text经原textarea移除Python换行，`exec python3` 在同PID24266中 `SyntaxError` 退出1。operation `terminal-5f97a051068c5c6bd0e27ac7f85bfc7045cc636e6a9f54a660b84e63df650c49`，原channel `31aad43d-8d26-4b8a-a2bc-21ceafb8463e`、helper session `3c90a39f0f87747bcc05b861a0547fc8`、process `8be121dd-2df7-414c-b7c9-79b156051c49`。已保存complete启动快照；失败后原native close/readback确认released，暂停前最后SQL的pending/running=0。
- **没有执行task.detach/task.recover，没有UI重试**。初版只接原bottom-terminal投影；实际原生terminal tab组件不同，恢复入口仅定位、未补。`scripts/dev/recovery.browser.py`仍保留失败时的输入逻辑，不能作为已修复或通过的测试。原终端读循环暂停虽已接线，没有真实断连／输出接续／单次副作用／取消恢复闭环证据。

## 14. 截至 2026-10-31 暂停快照

`/goal clear` 后在安全点暂停，后续仅准备文档／代码 WIP 版本快照。未启动拟议的UI重试、transport断连／恢复、新远端负载或下一切片；本次不修功能、不重启预览／D05fixture、不动平台Agent/workspace/daemon、不重置DB或13条unknown，不删除项目／历史失败数据。**pending/running=0只说明记录中无活动测试，不证明未知远端进程全部停止**。

暂停前最后部署观测为PID1914320、run `b478c159-9a65-4fca-950b-0ecf9b6391c4`、动态回环 `http://127.0.0.1:39261`；这是开发机历史观察，不是固定端口、远程入口或本次在线保证。认证入口只给私有路径 `/home/ubuntu/workspace/agent-studio/.preview/agent-studio/login.url`，不发布内容／token／cookie。D05常驻fixture PID538557保留、不重复启动。真实Coder生命周期request仍0，真实外部模型／编程CLI未验，正式M1/M2／SC-12／全项目／发布门禁未通过。

本次版本快照只运行无远端负载的本地验证：文档检查与39项文档测试、D08受影响Node集合、Python executor／observer隔离单测、源码／projection语法、校验和与git diff --check；**不重跑真实远端端到端、UI、生命周期，也不重建未改的冻结容器**。完整命令、实际结果及历史产物SHA见 [d08-paused-status.json](evidence/d08-paused-status.json)；原始artifacts／截图／运行数据不随仓库发布。公开提交前另对每个拟暂存文件读全、检查类型／大小并扫描秘密，引用vault路径或synthetic测试字段须分类，不等于真实凭据值可发布。

后续待办仅登记、不自动接续：

1. 修复合成输入的单行传输与实际原生terminal tab恢复入口，再按授权做单任务同helper/session/process/PID/startTick恢复、原输出／缺口、单次副作用、取消/status退出/release。
2. 补真实local SDK同Host句柄闭环及缺句柄／换Host拒绝，实际SQL→完整API→列表与新增请求／事件读回。
3. 另外安排跨Host持久恢复、ACP业务resume和传输未定位故障调查；不把新成功回写D07两次失败或13条unknown。
4. 真实生命周期、外部模型／CLI、强隔离、多机／手机及正式门禁仍各需相应授权和独立证据；WIP提交／推送不代表验收通过。

## 15. 继续推进后的本地收口（未部署、未重跑真实恢复）

收到“继续推进”后，在原暂停源码基线上恢复有限本地开发。只使用临时测试目录、受控本地子进程和显式离线协议 fixture；不启动新预览／服务，不调用 Coder、SSH 或真实模型／CLI，不变更运行数据库、13 条 unknown 或历史证据。工作树改动未提交／推送。

### 当前 schema 门禁

[Store](../../packages/dsh-agent-studio/store.mjs) 导出 `CURRENT_SCHEMA_VERSION=8`，四个当前运行验证脚本 [local](../../scripts/dev/local.integration.mjs)、[ACP](../../scripts/dev/acp.integration.mjs)、[environment](../../scripts/dev/environment.integration.mjs)、[core](../../scripts/dev/core.verify.mjs) 的版本断言和当前报告元数据统一引用它。编号迁移 1–8、历史迁移 fixture 及 [recovery preflight](../../scripts/dev/recovery.preflight.mjs) 的 schema7→8 基线断言保持不变。

新增 [schema 回归](../../scripts/dev/schema-version.test.mjs) 验证新库完整迁移序列、重开后 principal／迁移历史保持及四个脚本的静态门禁；**只读脚本源码，不 import／执行这些有部署或负载副作用的入口**。该 6 项与既有 Store／environment／recovery 的 69 项合计 75 项通过。

### broker／transport 的有限收口

新增 [child boundary](../../packages/dsh-agent-studio/adapters/child-boundary.mjs)，由 [EnvironmentBroker](../../packages/dsh-agent-studio/adapters/environment-broker.mjs) 与 [helper channel](../../packages/dsh-agent-studio/adapters/helper-channel.mjs) 共同使用。只托管本次固定 launcher 返回的原 child，不接管 PID、不操作远端任务或平台 daemon；超时先 TERM、再 KILL、最后独立截止。真实 `close` 才确认 transport 关闭；`exit`、发出信号、`.killed` 或最终 unref 都不能证明业务停止。没有 close 时返回 uncertain／unknown，提交响应丢失不重放。

stdout／proof 在解码前按字节固定容量收集，首次超限后停止收集；Environment stdout 上限 1 MiB、stderr 末尾 4 KiB，helper read 64 KiB、proof 8 KiB，helper stderr 只增量记录字节数／摘要。安装只上传经双重摘要核对的原样完整 bundled helper asset，不再与另一个 installer 生命周期竞争。初始化保留真实 RPC 的原始 stdio；detach 幂等且只关闭 transport，不调用业务 cancel／release。终态清除活动监听与定时器、销毁自有本地管道；每个 emitter 仅留一个共享无闭包的 error sink 防御已排队迟到错误，原有监听保留。

operation timeout 与清理预算必须分开：默认 TERM 宽限 15 秒、最终等待 1 秒；Environment 为 80+16 秒，helper check 20+16 秒、initialize 60+16 秒、install 120+16 秒（之后才进入 connect／initialize），detach 默认另有 1 秒 EOF grace。它们依赖 Node event loop 调度，不是 OS 硬实时保证；KILL 后缺少 close 仍不确认远端取消或释放。[新增 50 项回归](../../scripts/dev/child-boundary.test.mjs)覆盖永不 close、信号失败、输出与 proof、安装／初始化／detach、迟到错误与资源清理，并用两只本次自有短寿命 Node child 验证真实 close／TERM→KILL。

### 原生 Terminal 与合成输入

[单行 command helper](../../scripts/dev/recovery_command.py)将完整 Python 源码字节 base64 编码后放入一行 `exec python3 -I -u -c` 命令，规避 textarea 移除源码换行；仍是原 shell 的 exec，不重发命令或创建替代恢复任务。[离线 Python 回归](../../scripts/dev/test_recovery_command.py)验证多行／Unicode／引号／CRLF 字节，以及仅在自有临时目录执行一次短合成计数任务。[真实 browser harness](../../scripts/dev/recovery.browser.py)已引用该 pure helper，但未执行。

[原生投影](../../scripts/dev/sidebar-projection.mjs)实际接入 SDK 的 `TerminalBody`，不把 better-sidebar bottom view 误当作原生 tab。采用真实 `model.sessionId`／`model.id`，以 `terminal-SHA256(sessionId + NUL + model.id)` 对齐 Host 原 operation，不使用 tab／content ID。保留原 model、xterm 生命周期、输出 frame／ACK；初始关闭输入，输入回调也核对当前可写／可见 gate。恢复 panel 对原 session／operation／kind 和当前 view generation 做 fail-closed 检查；失联、动作进行中、身份／可见性变化及迟到响应不能沿用旧输入授权，A→B→A 也不能复用旧 proof。

[profile patch](../../profiles/agent-studio-preview/cordis.patch.yml)禁用准确 stock plugin `ui-sidebar-terminal`、只插入一个 profile-local native-terminal Host；[launcher](../../scripts/dev/preview.mjs)在受控私有目录投影，保留原 manifest、Host、client factory、locale、许可证及类型，不写穿 SDK namespace symlink。新来源锁与唯一 seam 均需通过；[UI 离线回归](../../scripts/dev/recovery-ui.test.mjs)测试当前安装 Registry 的 Host→本地 manifest→原 client lazy factory→投影 chunk 解析和实际 model 分配身份，但不启动插件／服务或浏览器，不构成完整兼容基线或真实恢复 E2E 验证。

### 最终合并复查与纯本地检查

两路实现停止写入后复查合并差异；新增的三组 Node 回归共 73 项、Python 回归 3 项。最终执行：

- `node --test scripts/dev/schema-version.test.mjs scripts/dev/store.test.mjs scripts/dev/environment.test.mjs scripts/dev/recovery.test.mjs scripts/dev/child-boundary.test.mjs scripts/dev/recovery-ui.test.mjs`：**142/142**，无失败／跳过／取消。
- `python3 -I -B scripts/dev/test_environment_broker.py`：5/5；`python3 -I -B scripts/dev/test_task_observe.py`：4/4；`python3 -I -B scripts/dev/test_recovery_command.py`：3/3，合计 **12/12**。`-B` 避免产生 bytecode 文件。
- `scripts/` 与 `packages/` 范围：**74 个 MJS** 通过 `node --check`、**45 个 Python** 通过源码 `compile`；没有 import／执行 integration、browser 或其他 operational 入口。
- `python3 -I -B scripts/check_docs.py` 与 `python3 -I -B scripts/test_check_docs.py`：20 份文档结构校验与 **39/39** 回归通过；45 条外链只计数、不联网逐一核验。
- 两份历史 `SHA256SUMS`：8 项调研 + 34 项实施证据共 **42/42** 通过；没有重写旧证据或改成新的验收结论。
- `git diff --check` 通过；变更仅限源码／测试／受控 profile／状态文档，未提交／推送。

### 部署前来源一致性阻断（上一轮观察，已由下文迁移解除）

最终只读审计按[来源锁](../../profiles/agent-studio-preview/sources.lock.json)检查 **98 个资产，95 个匹配、3 个不匹配**；native Terminal 的全部 23 项及单独的 stock patch 均匹配。SDK／Gateway 安装为 `0.2.1-rc.5`，锁仍要求 `0.2.1-rc.4`；不匹配清单为 Gateway、local filesystem、local subprocess 的 package manifest。sidebar `0.28.2`、native UI `0.2.1-rc.5` 与本地 helper artifact `0.13.3` 的各自版本锁匹配，不能抵消根 SDK／Gateway 不一致，也不能把本地 artifact 版本当成当前远端 helper 版本。

来源准入检查为 **fail（exit 1）**，与上面的离线回归通过分别报告；当时 launcher 会拒绝该组合，也未执行 prepare／start。该阻断保留为上一轮观察，后续按明确授权迁移基线（见下）解除；它不构成真实验收结论。

### rc.5 基线迁移与持续升级入口（未部署）

按“升级到 `0.2.1-rc.5`、版本会持续更新”的授权，把根 SDK／Gateway 兼容基线从 `0.2.1-rc.4` 提升到本机实际安装的 `0.2.1-rc.5`。改动限定在[来源锁](../../profiles/agent-studio-preview/sources.lock.json)：两个版本字段、Gateway 与 local filesystem／subprocess 的两份 package manifest 摘要，以及把 native Terminal 的 `change` 文案从“根锁保持 rc.4”改为“独立可升级基线”。全部实现文件摘要、sidebar `0.28.2`、native Terminal `0.2.1-rc.5`、ACP `1.4.0`、helper artifact `0.13.3` 与唯一 Gateway seam 均未改；没有安装／升级依赖、修改上游安装、执行 prepare／start 或重启预览。

新增[来源核对／候选工具](../../scripts/dev/source-lock.mjs)：默认 `--check` 完全只读，逐项输出 6 个包版本、98 个受控资产及单独的 stock patch，漂移 exit 1，`--json` 供自动化读取；`--candidate --sdk-version VERSION` 要求目标与实际安装一致，只向 stdout 输出结构化候选，stderr 标记 **UNVERIFIED**，不覆盖当前锁。缺失／不可读／无效 JSON／包名不符的源不能进入候选；源码路径必须是来源根内相对路径；重复的 Gateway 来源摘要必须一致；每个绝对路径只读取并复制一次，版本与摘要取同一字节快照，避免并发替换 manifest 时混合旧版本与新摘要；所有已锁定 `package.json`（不只 6 个版本根）都要通过 JSON、包名与有效版本校验。候选仍只是字节记录，代码／接缝／helper 变化必须另行适配复核。

[launcher](../../scripts/dev/preview.mjs) 的 SDK 版本错误改为 `Unverified dsh baseline`，明确差异代表基线待复核而非新版永不受支持；包身份与完整摘要检查仍失败关闭。[UI 回归](../../scripts/dev/recovery-ui.test.mjs) 不再写死 rc.4／rc.5 数字，断言当前锁与真实安装一致、未知漂移与错误包名被拒，并保留原生 Terminal 23 项资产摘要、唯一 stock seam 与私有投影检查。

最终离线复核（未部署）：7 个 Node 文件 **157/157** 通过（新增[来源工具回归](../../scripts/dev/source-lock.test.mjs) 15 项，含未来版本候选、混合字节快照、无效 manifest、路径越界与 CLI 不写锁）；Python 环境／观察／命令 **12/12**；`scripts/` 与 `packages/` 范围内 **76 个 MJS** 通过 `node --check`、**45 个 Python** 通过源码 `compile`；两份历史 `SHA256SUMS` 共 **42/42**；`git diff --check` 通过。来源审计实跑 **98/98 资产、6/6 包版本、stock patch 匹配**。另一路独立只读复核确认“版本与摘要混合快照”“非版本根 manifest 未校验”两项 P2 已闭合、无其他阻断，未改文件、未运行 UI／合并测试或任何服务；跨文件字节不属于原子系统快照的边界已在工具中显式声明。以上是离线兼容与来源核对，不是真实部署、D07／D08 恢复或 M1 验收。

历史 M1 实验脚本（`scripts/m1/install_candidate.py` 的 rc.4 peer 断言、`t107_matrix.py` 的 rc.4 组合描述）仍绑定 T-103／T-107 当时的运行事实，**不是当前 launcher 来源门禁，也不应直接重跑并当作 rc.5 兼容证明**；若要复跑实验，须另按新基线显式调整并重新取证，不能改写原实验记录。

### rc.5 运行时原 UI 回归（2026-11-02，未验收）

在 WIP 快照本地 commit `afa9e13`（未推送）后推进运行态验证。先在随机 `/tmp/agent-studio-test-*` 根执行 launcher `prepare`：rc.5 投影成功（`sdk 0.2.1-rc.5`、原生 Terminal 23 资产、sidebar 13、helper 12、studio 文件复制、stock patch 禁用一次＋native 插入一次）；二次 prepare 幂等；临时根已删除，仓库与上游安装未变。

随后把现有开发预览重启到 rc.5（旧 PID `1914320` 停止）。初次重启由受限文件沙箱内的 shell 启动，导致 `/dev/ptmx` 被拒、`forkpty(3) failed` 与 `local-provider-error`；独立 Python `pty.fork` 同样失败，确认这是**启动环境限制而非 rc.5 或产品缺陷**。以完整权限重启后 PTY 正常（真实 bash、PID／startTick、输出可读）。**运行预览须在不限制设备访问的环境中启动**，不能让预览继承文件沙箱。

原 UI 回归结果（成功与失败目录均保留）：

- **D01**：通过（证据 `artifacts/d01/ui-rc5-regression-4/browser.json`）。适配：rc.5 外壳新增 `schedule/catalog` 探测保持 Studio 明确禁用；harness 显式选择 D01 工作区；禁用 Files 断言改为当前 `provider-unavailable` 状态，并继续要求 `/sidebar/api/fs.trees` 409。
- **D04 local**：通过 11 项（证据 `artifacts/d04/ui-rc5-regression-9/browser.json`）。适配：同一 m1-a 绑定可有多个 ready 会话，远端身份断言改为精确 `kind=remote`＋绑定，不写死演示会话 ID；切换工作区后只点击可见 right-pane tab；rc.5 侧边栏导轨会覆盖原生加号按钮，终端步骤直接派发真实按钮 click；失败报告保留类型与 traceback。中间失败目录 `ui-rc5-regression-2..8` 未删除。
- **D05**：通过 7 项（证据 `artifacts/d05/ui-rc5-regression-2/browser.json`）。离线 fixture 重启后端口与合成凭据轮换，用产品 `credentials/set` 与 `model.describe/configure` 把持久路由更新到新 `baseURL`（模型配置 revision 11），harness 等待 provider 列表加载；仍是显式离线协议 fixture，不是真实 LLM。
- **D06**：通过 7 项（证据 `artifacts/d06/ui-rc5-run2/browser.json`）。本地 ACP peer 全流程通过；远端需重启后显式 `acp-remote-demo` 重连，首次失败 `ui-rc5-run1` 保留。
- **D02／D03 remote**：最初未通过，远端 helper 报 `helper-call-disconnect`（证据 `artifacts/d03/ui-rc5-regression-2/browser.json`），与 D07 历史 SSH255／helper EOF 同属外部不稳定边界。远端恢复后重跑 D03 远端原 UI **8 项通过**（证据 `artifacts/d03/ui-rc5-run2/browser.json`）；先前失败记录保留，不以新成功抹去旧失败。
- **D08 真实恢复（当时未执行）**：远端通道当时不可用，无法安全获得原 helper／process 身份；不重发命令／输入／审批，不以新任务冒充恢复，13 条历史 unknown 不变。2026-11-02T13:19 复查：broker 连接 `exit_code 255`、`helper-stdout-ended`、channel lost；两条长连接分别约 29／32 分钟后失败，与 D07 历史 SSH255 同类。随后远端恢复，D08 已按授权执行一次，结果见下节；当时未执行状态如实保留。
- 本轮源码适配：`browser.py`（D01）、`core.browser.py`（D04／D03）、`model.browser.py`（D05）为测试 harness；`adapters/local-provider.mjs` 新增有界失败审计消息；未改 Gateway／sidebar／native 投影语义。DB 新增 D05 远端会话与模型配置 revision 11，均为测试数据；历史 evidence 未改。
- 以上是开发预览回归，不是 M1、D07、D08 或发布验收。

### M1-10 归一化旁路独立复验（2026-11-02）

repair2 已把 `scripts/m1/t107_repair_guard.mjs` 的动作分类改为与安装 sidebar 完全同源的 `new URL(req.url ?? "/", "http://dsh.internal").pathname`；剩余工作是独立验证，而不是再改代码。本轮由独立代理在全新私有夹具中复跑：28/28 聚焦单测通过；实际安装 sidebar／host 注册入口的受限 Node 探针 exit 0，**51 个负例零副作用、10 个本地正例各一次真实效果、8 个 recorder 全部回收、routes/listeners 残留 0、networkAttempts 0、sourceUnchanged true**。独立自写探针覆盖 27 个 target（canonical、`./`、`%2e`、`%2E`、`foo/../`、query/fragment、绝对／协议相对／无前导斜杠、编码斜杠、反斜杠等）：凡安装语义会派发 `open.external` 的拼写，remote／absent／forged 均为 **403 且 delegate 0**，local 为 200 且 delegate 1；其余拼写按安装语义 delegate，无旁路。parse failure 与 forged binding／claim mismatch 均 403、delegate 0。源码与安装哈希全部匹配（guard `49796a…`、入口 `612fcb…`、测试 `4d534c…`、sidebar `871e8d…`、host-open-in-app `b1d17a…`）。

独立记录见[复验证据](evidence/t107-repair2-independent-validation.json)。非阻断观察：guard 与安装实现的 body/错误码差异均为更严格拒绝；fixture 的 socket／准入仍是 stub；按声明范围未跑真实 controller／远端／DOM。历史 review2 归档保持不完整且未改写。

### D08 单任务同 Host 真实恢复（2026-11-02，通过）

远端通道恢复后，按授权用[原 UI 恢复 harness](../../scripts/dev/recovery.browser.py) 在既有 m1-a binding `binding-6113005c-b396-4807-b48a-90f697c1395e@1`／session `session-e5dea400-7d8d-4f76-8296-4269325fdf30` 上执行**一次**受限的真实恢复：原 UI 建一个原生 PTY，写入一个 90 秒截止的合成程序（每 0.2 秒输出 tick 并只写一次文件），记录完整不可变身份后显式 detach 自有 transport，再在原 UI 点击一次恢复，随后取消、关闭并 release。

- 结果 **pass-single-task-same-host**，exit 0，5/5 检查通过：只启动一个 PTY（operation `terminal-ade0393f…`，remote PID `46117`、process `a923701e…`、startTick `656970403`、helper session `a8a890c2…`、server epoch `80e4dc18…`）；恢复后 transport 由 `0845c705…` 变为 `eb135275…`，而 helper session／process／PID／startTick 与 operation 完全一致；输出从 cursor `6` 续到 `43`，继续出现 `D08_ORIGINAL_TICK … COUNT 1` 且无重复/无缺口；取消后 `running:false`、`SIGTERM`，native close/release 最终为 `released`；独立只读 observer 确认副作用文件 37 字节 SHA256 `f0b32c85…` 且原 PID `46117` 已不存在；SQL→API→list 的 1 次恢复请求、6 个事件与快照一致；原 UI 401 面板不重试。

- 保留：13 条历史 unknown 全部不变；另有 9 条 2026-11-02 远端 helper 不稳期间产生的 unknown 记录也保持原样，未删除或改写；D08 本任务自身无新 unknown。环境 request 仍为 0，仅一次业务 `pty.open`。

- 边界：这是**单任务、同 Host、合成程序**的开发自测通过；不是跨 Host／崩溃／restart 窗口恢复，不含 ACP 业务 resume、真实模型／CLI、完整 M2／M3 或 D07 SSH255 根因，也不构成正式 M1／发布验收。历史首轮 D08 UI 失败仍是有效失败记录。证据与截图摘要见[D08 单任务恢复证据](evidence/d08-single-task-recovery-2026-11-02.json)。

### 远端通道中断复盘（2026-11-02）

当天远端曾两次中断：12:54:20 仅 4.6 秒后恢复；13:19:25 断开至 13:50:27 才恢复，持续约 **31 分 2 秒**。用新增的[只读诊断工具](../../scripts/dev/remote-diagnostics.mjs)对已持久化的 Coder 控制面观测、审计与 operation 记录做关联（不新建通道、不连 SSH、不写 DB）：长中断窗口前后有 10 条 precursor channel loss、窗口内 8 条 channel loss、1 条 precursor／2 条窗口内 broker connect `exit_code 255`；窗口内 workspace `lifecycle=running`、build `running`（未重建、未停止）。中断期间所有绑定环境 `environment.unavailable` 并保留恢复身份；本地按 fail-closed 记录 unknown，没有重放或伪造取消。agent 恢复后，D03 远端原 UI **8/8**、D08 单任务恢复 **5/5** 均在当天通过。

影响：当天新增 **9 条** unknown（12:52:41 / 12:54:01 / 13:19:05 各 3 条 `helper-stdout-ended`／`helper-call-timeout`），与 13 条历史 unknown 一并保留，未删除或改写。结论：**2026-11-02 的中断是远端 Coder agent 连接丢失，本地 broker exit 255、helper EOF 与 unknown 是下游症状，不是本地 broker/helper/投影缺陷的证据**。只读观测无法给出 agent 断开的初始原因（需要 Coder agent／控制面日志）；观测历史从 2026-10-31T02:56 才开始，**历史 D07 两次综合失败仍不能据此回溯定性**。证据见[远端中断分析](evidence/d07-remote-agent-outage-2026-11-02.json)，无基础设施或远端负载动作。

### M1 放行准备与协调者决定（2026-11-02）

证据层面：review2 的 11 个门禁中 10 个为 `pass`，唯一 `fail` 的 **M1-10** 已由 repair2 修复并经[独立复验](evidence/t107-repair2-independent-validation.json)关闭 `T107-R2-IA-04`（28 项单测、实际入口 51 负例／10 本地正例、27 行独立探针 0 旁路）。review2 的 finding disposition：IA-01、IA-03、OBS-01 已关闭；**IA-02 记录的唯一未闭合阻断就是 R2-IA-04**，后者独立关闭后，若协调者接受这一映射，IA-02 在声明技术范围内可视为关闭（仍保留“非完整产品 UI 集成”范围限制）。因此**本机声明技术范围内 11/11 门禁均有通过记录**。

仍不能自动放行的原因：① review2 归档本身不完整（两次 HTTP 400 中断、缺最终 validation，不能称为完整 review3）；② M1-05 的通过只覆盖 healthy same-instance acknowledged non-PTY 任务，**重启／世代故障矩阵与 PTY 输出游标恢复未验**（本轮 D08 只完成同 Host 单任务恢复）；③ U-03 的隔离／PID／硬磁盘配额与镜像 rg 仍是已知缺口；④ 真实外部模型／CLI、跨 Host 恢复、D07 历史两次综合失败根因仍未验证；⑤ review2 明确要求协调者决定后才可启动 T-201。

可选决策：**A** 在声明技术范围放行 M1 并启动 T-201（保留上述范围限制）；**B** 保持未放行，先补重启／世代故障矩阵与 PTY 输出游标恢复；**C** 等 Coder agent／控制面日志继续追 D07 初始原因；**D** 先做跨 Host／崩溃恢复设计。建议 A 或 B 由协调者明确选择，不默认启动 T-201。

### M1 放行决定与 T-201 启动（2026-11-02）

协调者明确选择 **A：在声明技术范围放行 M1，并启动 T-201**。放行记录见[M1 放行证据](evidence/t107-m1-release-2026-11-02.json)：review2 的 10 个 pass 门禁、M1-10 的独立关闭、IA-02 唯一阻断映射到已关闭的 R2-IA-04，构成本机声明技术范围的 11/11 通过记录；**review2 归档不完整、M1-05 重启／世代矩阵、U-03 隔离缺口、真实模型／CLI、跨 Host 与 D07 历史根因仍按原文保留，不因放行改写**。

T-201 已启动，但**尚未交付／验收**。差距分析：现有 D-01–D08 源码已具备大部分后端契约——schema v8 的项目／环境／实例／绑定版本／会话／anchor 持久化与不可变快照，`bindings.check/resolve` 统一派发守卫，按次 `provider.authorized/verify` 当前通道核验，anchor dev/ino/realpath 登记与公开 cwd 约束，以及世代变化时新建不可变绑定版本与会话；相应单测分散在 store／environment／recovery 回归中。正式 T-201 还缺：① 打包成 T-201 专用验收证据（写入→直接查存储→API 完整读回→按 ID 检索）；② 明确命名“旧缓存相等不能放行新通道”的回归；③ 把 D-01 预览证据与 T-201 验收证据区分；产品 UI 部分仍归 T-205／T-207。

**首个离线切片已完成（2026-11-02）**：[t201.acceptance.mjs](../../scripts/dev/t201.acceptance.mjs) 在随机 `/tmp/agent-studio-test-t201-*` 根用 Store + Bindings 与进程内 fake workspace/session persistence 跑通 6 项：项目／环境／绑定持久化与内部 anchor 登记；session 绑定 ready 版本、native cwd 跟随 anchor 且已附加 workspace；写入→直接只读 SQL→Store API 按 ID→会话列表保留完整 operation 身份；重启/回读保留不可变 binding/session/anchor/operation 身份，running 变为 unknown `preview-restarted` 且不重放；版本 CAS 新建不可变绑定版本与会话、旧版本/会话仍可读；**明确命名回归“cached ready-binding equality cannot authorize a new channel”**——缓存 binding 行必须逐次 live `provider.verify`，被 superseded 的旧版本被拒。证据见[T-201 离线切片](evidence/t201-offline-acceptance-slice-2026-11-02.json)，临时根已删除、无预览／远端／网络／模型调用。

**离线验收矩阵已组装（2026-11-02）**：新的[T-201 验收矩阵](evidence/t201-acceptance-matrix-2026-11-02.json)把 T-201 验收依据映射到实际通过的命令——store.test 32/32、environment.test 13/13（含“同/新世代级联且不擦除身份”）、t201 离线切片 6/6；覆盖项目／环境／绑定／会话持久化、统一派发守卫与逐次 live 通道核验、anchor 与公开 cwd、换代新建不可变绑定版本／会话、写入→直接存储→API 按 ID 回读、旧缓存不能授权新通道。

**产品 RPC 面切片已通过（2026-11-02）**：[t201.rpc.acceptance.mjs](../../scripts/dev/t201.rpc.acceptance.mjs) 对已运行的本地 rc.5 预览发认证 `/agent-studio-rpc` 请求（仅回环、不重启、不连远端）：project.create／environment.register／binding.create／session.create 到达 ready 版本化绑定与会话；写入→直接只读 SQL→RPC 按 ID／list 返回相同不可变行；RPC dispatch guard 拒绝版本不匹配，metadata.read 仅非执行判定。证据见[T-201 RPC 验收](evidence/t201-rpc-acceptance-2026-11-02.json)。该切片在私有预览 DB 新建了项目／环境／绑定／会话测试夹具（不可变审计，无删除 API），未改写任何历史／unknown 行。

仍不是 T-201 完成：**世代变化端到端尚未通过产品 RPC 驱动**（现引 environment.test 离线 manager fixture 覆盖）；正式 T-201 验收打包／签署、T-202／T-203／T-204 适配器与 T-205／T-207 UI 未开始。

### T-201 声明后端范围验收（2026-11-02）

协调者已授权连续推进 M2 里程碑。按 T-201 的验收依据（SC-01／SC-03／SC-13）汇总三组证据：[离线切片](evidence/t201-offline-acceptance-slice-2026-11-02.json) 6/6、[验收矩阵](evidence/t201-acceptance-matrix-2026-11-02.json)（store.test 32/32、environment.test 13/13 含世代级联）、[产品 RPC 切片](evidence/t201-rpc-acceptance-2026-11-02.json) 3/3；综合记录见[T-201 验收](evidence/t201-acceptance-2026-11-02.json)。结论：**T-201 后端契约在声明范围验收通过**——持久化关系、统一派发守卫与逐次 live 通道核验、anchor 与 cwd 约束、换代新版本/会话、写入→存储→API 按 ID 回读、旧缓存不能授权新通道均有实际通过证据。

限制：世代级联由离线 EnvironmentManager fixture 覆盖，未通过产品 RPC 驱动（真实世代变化需环境/生命周期授权）；T-201 不含产品 UI（T-205／T-207）、不含 T-202 远端生命周期与 T-203／T-204 适配器；不构成完整 M2。RPC 切片在私有预览 DB 新建的测试夹具是不可变测试数据，历史失败与 22 条 unknown 未改。

下一里程碑：T-203 本地文件/搜索/watch/版本 CAS 与 T-204 本地命令/PTY/取消/release 的验收矩阵（仅本地、不重启预览、无远端生命周期动作）；T-202 需要显式远端资源授权后才推进。

### T-203／T-204 本地声明范围验收（2026-11-02）

按协调者“连续推进里程碑”的授权，用现有本地预览跑[local.integration](../../scripts/dev/local.integration.mjs)：exit 0、**10/10** 通过，覆盖真实字节/hash 读写→完整回读、搜索/Git status 与双 diff/命名快照、**strong CAS 与时间戳桥拒绝外部覆盖**、真实 watch 轮询与清理、真实 SDK 命令的 cwd/env/PID/startTick/stop/release、真实本地 PTY 的输入输出/resize/物理文件/PID/startTick/cancel/release 且不重放；另有 child-boundary／recovery 离线回归 **74/74**（有界 stdio、TERM/KILL 收敛、unknown close、取消/release 语义）。综合记录见[T-203／T-204 本地验收](evidence/t203-t204-local-acceptance-2026-11-02.json)。结论：**T-203（文件/搜索/watch/版本 CAS）与 T-204（命令/PTY/取消/release）在本地声明范围验收通过**；运行前后 unknown 均 22（13 历史 + 9 远端中断），未新增、未改写。

限制：仅本地 D04；远端 T-203/T-204、外部任意写入者最终提交竞争、T-202 生命周期、T-205/T-207 UI、T-206 真实 CLI 均未验，不构成完整 M2。

下一里程碑：T-202 需要显式远端 Coder 资源/生命周期授权；收到授权前不推进。

### T-205 本地声明范围验收（2026-11-02）

复用既有本地证据打包 T-205（现侧边栏文件/搜索/保存/引用/Git/watch 与本机打开器/scheme/快捷键拦截）的本地声明范围验收：D04 本地原 UI 回归 `artifacts/d04/ui-rc5-regression-9/browser.json` 11 项（本地部分：搜索→原编辑器、保存物理字节/hash→完整 API、引用快照、Git status 与双 diff 保持绑定、终端外部修改 polling/CAS 冲突）、[local.integration](../../scripts/dev/local.integration.mjs) 10/10（文件/搜索/Git/快照/watch/CAS/PTY）、[M1-10 独立复验](evidence/t107-repair2-independent-validation.json)（本机打开器/Host API/scheme/快捷键：本地正例与 remote/absent/forged 拒绝、非法拼写零副作用）。D04 UI 无 JS 错误、无未预期 RPC/HTTP、无外部请求。综合记录见[T-205 本地验收](evidence/t205-local-acceptance-2026-11-02.json)。结论：**T-205 本地声明范围验收通过**；本里程碑仅复用已记录运行，未新增远端生命周期、未产生新 unknown。

限制：不含同一 D04 跑批中的跨绑定/远端检查；M1-10 打开器证据来自隔离自有 fixture，不是用户桌面或完整产品 UI；远端侧边栏/打开器、T-202、T-206、T-207 与完整 M2 未验。

下一里程碑：T-202 需显式远端 Coder 资源/生命周期授权；远端 T-203/T-204/T-205、T-206 与 T-207 依赖相应授权与外部输入。

### T-202 授权预检（2026-11-02，待人工授权）

T-202 需要远端 Coder 生命周期动作，而当前私有环境策略仍是 **`read_only:true, actions:[]`**，`environment_requests` 为 0。新增[只读预检](../../scripts/dev/t202.preflight.mjs)：不写策略、不连 Coder/SSH/网络，只校验当前策略、无待处理 request，并离线验证最小授权补丁（`read_only:false, actions:["start","stop"]`，仅现有 m1-a）schema 合法；可选 create 方案单独列出。记录见[T-202 授权预检](evidence/t202-authorization-preflight-2026-11-02.json)。

**离线预验收矩阵已组装（2026-11-02）**：[T-202 离线矩阵](evidence/t202-offline-acceptance-matrix-2026-11-02.json) 把 SC-02／SC-07／SC-16 映射到 environment.test **13/13** 通过用例（读只读策略/owner/template/target 负例、confirmation 一次性与并发、response-loss 不重提、build-failure/deadline/state-race、restart 不重提、同/新世代与级联、create/start/stop 状态机、policy 有界固定模板）；预检记录当前策略只读、无 pending request。**授权后只剩一次真实受限运行**：改策略（read_only:false，actions 至少 start/stop，仅现有 m1-a）、prepare→confirm→submit→poll、记录真实平台响应与无副作用负例；不声称 create/rebuild/delete 或 M3。

**真实运行尝试失败（2026-11-02，未通过）**：按 Continue 授权以最小范围对现有 m1-a 执行 stop→start。stop 被 Coder 接受且确实成功（build job succeeded、lifecycle stopped），但 **`environment.poll` 的 broker 调用失败**，request 落为 unknown `environment-broker-failed`；恢复 start 被两个产品缺口阻塞：① stopped 观测带 `environment-identity-unavailable` 时 `prepare(start)` 被 `fresh()` 拒绝（本轮已修复并加离线回归）；② unknown stop 仍受 durable target lock（DB unique index）约束，无产品解决路径，需操作者基于已验证观测手工解决 request（本轮已记录 audit `environment.manual-resolution`）。手工解决后 start 被 Coder 接受，workspace 经 discover 验证 **running、agent connected**，但 poll 再次 unknown；stop/start 产生新 agent generation，旧 m1-a bindings 全部被产品正确 revoke，旧 D02/D05/D06/D07 会话需 `environment.open` 新世代流程 renew 后才能重连。政策已按字节恢复 `read_only:true/actions:[]`，workspace 已恢复运行，22 条 unknown 未变。证据见[T-202 真实失败记录](evidence/t202-real-lifecycle-failure-2026-11-02.json)。**最小真实生命周期验收通过（2026-11-02）**：把验收脚本的 poll 改为对 transient unknown 在 durable deadline 内显式重试后重跑，**5/5 通过**——临时策略仅 start/stop；stop 真实成功并 poll 到 lifecycle stopped；start 真实成功并 poll 回 running；本次两个 request 均 succeeded 且 SQL 回读；policy 按字节恢复只读并在触达 Coder 前拒绝后续 start prepare。workspace 经 discover 验证 running／agent connected，22 条 unknown 未变。证据见[T-202 最小真实验收](evidence/t202-minimal-lifecycle-acceptance-2026-11-02.json)。

遗留：① transient poll unknown 需显式 retry，产品自动重试/退避仍缺；② unknown／timed-out lifecycle request 的 durable target lock 没有产品解决 API，本轮两次对测试 request 依已验证控制面观测手工解决并留 audit；③ stop/start 产生新 agent generation，旧 m1-a 绑定全部 revoked（产品正确的级联），D02/D05/D06/D07 远端会话需 `environment.open` 新世代 renew 后才能继续远端验收；④ T-202 create 分支仍只有离线覆盖，未真实验证。

### m1-a 绑定新世代 renew（2026-11-02，部分完成）

T-202 stop/start 改变 agent generation 后，用产品 `environment.open` renew 旧绑定：**4 个绑定 v2 ready**（`binding-1dfc57ad…`、`47f844e0…`、`6113005c…`、`7b85475c…`），各自新 native session ready；其中 D06 对应绑定的 environment link 在 `helper-stdout-ended` 后失敗，远端通道未确认。**D02 `binding-ec5ddf7b…` 仍为 v1 invalid**：renew 即使每轮重新 discover 仍稳定返回 `environment-selection-changed`（4 次），未创建 v2。旧 demo／fixture 仍引用 v1 标识，远端验收前必须使用新 id 或更新夹具。证据见[绑定 renew 部分结果](evidence/t202-binding-renew-partial-2026-11-02.json)。m1-a 仍 running，政策只读，22 条 unknown 未变；本步无生命周期/create/delete 动作。

### renew/connect 修复与远端 agent 阻塞（2026-11-02）

已修复 `environment.open` 两处竞态并加离线回归（environment.test **16/16**）：renew 路径改用 refresh 后的当前观测（普通 open 仍保持选择钉扎）；选择比较只用稳定身份 generation+record，不再受连接时间戳等易变字段影响。产品 renew 得到 **5 个 v2 ready binding**（1dfc／47f8／6113／7b85／ec5d），其中 47f8／6113 的 link ready；7b85 因 `helper-stdout-ended`、ec5d 首次因 `environment-suspended` 未建立通道。随后 Coder agent 再次 **disconnected**，而 environment.open 要求 ready 观测（running＋job succeeded＋agent connected），因此剩余 channel 重连被远端状态阻塞；`t202.connect.bindings.mjs` 以新鲜观测重试仍被校验拒绝，属远端不稳定而非身份比较缺陷。证据见[renew/connect 记录](evidence/t202-renew-connect-blocker-2026-11-02.json)。

状态：策略只读字节恢复、m1-a lifecycle running、22 unknown 未变；本步无 create/rebuild/delete/凭据动作。下一步：agent 恢复后重跑 connect，更新本地 demo/fixture 到 v2 新会话，再恢复远端验收；并行实现 poll 自动重试与 unknown lifecycle 锁解决策略。

### unknown lifecycle request 的安全 resolve（2026-11-02）

新增产品 `environment.resolve`（RPC + manager 方法）：只允许把 **unknown／timed-out** 的 start／stop request 依据**新鲜且已验证的观测**解决为 succeeded——要求 observation 的 build id 与 request 的 build id 一致，且 stop 需 lifecycle stopped＋job succeeded、start 需 lifecycle running＋job succeeded＋agent connected；成功后写入 `resolution` 证据、`environment.resolve` 审计并释放 durable target lock。create 与任何不匹配状态一律拒绝；已 resolved 的请求再次 resolve 被拒。离线回归已加入（environment.test **17/17**）。这替代了此前手工 DB 解决测试 request 的做法，且不删除或改写历史 unknown operation 行。

**poll 有界重试已实现（2026-11-02）**：`environment.poll` 对只读 GET 的瞬态 transport 失败做 3 次有界退避重试（150/300ms）后才落 unknown；durable deadline 仍生效，测试用一次性 transport 失败验证最终 succeeded（environment.test **18/18**）。

仍未做：agent 恢复后的 v2 通道重连与本地 fixture 更新；远端 T-203／T-204／T-205 恢复；create 分支真实覆盖。

### v2 绑定运行态切换与远端夹具播种准备（2026-11-02）

生成换代后，私有运行态的 `remote-demo.json`／`model-remote-demo.json`／`acp-remote-demo.json` 已切换到 v2 binding／session／target_root（D02 `ec5ddf7b…-v2` + `session-93cbbebe…`；D05 `1dfc57ad…-v2` + `session-14a72d5a…`；D06 `7b85475c…-v2` + `session-b41aee10…`）。注意 v2 target root 是**新目录**，v1 远端夹具文件不会迁移，远端文件/搜索验收前需重新播种。新增 [t202.seed.remote.mjs](../../scripts/dev/t202.seed.remote.mjs)：通过产品 `fs.write`／`fs.read` 在各 v2 会话根写一个合成 fixture 并读回，不启生命周期。当前 agent 仍 disconnected，脚本尚未执行。

### T-202 create 分支离线验收（2026-11-02）

按硬约束（不 create／rebuild／delete），create 分支只做离线验收：[environment.test](../../scripts/dev/environment.test.mjs) **18/18** 覆盖 create policy gate（read_only、actions、create_names）、confirmation 一次性／deadline、durable attempt 单次 POST 与 restart 不重提、accepted 不冒充 ready、build failed／deadline／superseded、模板参数有界与无浏览器提权、SQL/API/list 回读。证据见[T-202 create 离线验收](evidence/t202-create-offline-acceptance-2026-11-02.json)。

真实 create **未执行**，需要单独显式授权与固定目标／资源确认；不影响已通过的 start/stop 最小真实验收。远端 agent 自 16:50Z 起 disconnected，v2 connect／seed 与远端 T-203／T-204／T-205 仍阻塞。

### environment.open 失败原因细分（2026-11-02）

把 open 的笼统 `environment-selection-changed` 拆成可行动原因：当前/选择观测不 ready 时返回 `environment-not-ready`（带 lifecycle/job/agent 状态提示），只有稳定身份 generation+record 真正变化才返回 `environment-selection-changed`。离线回归加入（environment.test **19/19**），已部署到预览；当前 agent disconnected 时 connect 现在会得到 `agent-studio/environment-not-ready`，便于区分远端未就绪与选择竞态。

### m1-a 单通道恢复与通道突发观察（2026-11-02）

连续多轮 agent disconnected 后，按最小 start/stop 授权再做一次受控恢复：stop→start 重建 agent（lifecycle acceptance **5/5** 通过，策略字节恢复只读）；只 renew **D02** 绑定 v3→v4（新 session `session-e15a3d67…`，target root `…-v4`），只建立一条通道（ready/connected），并通过产品 `fs.write`／`fs.read` 写入并读回 seed 文件（54 bytes，SHA `27abcd0a…`）；8 秒后 agent 仍 connected。

观察（**相关性，未证明根因**）：此前连续 5 条 SSH/helper 通道的 renew/connect 突发之后，Coder agent 反复 `disconnected`／`helper-stdout-ended`；而单通道受控路径保持稳定。指向冻结 lab 的 SSH session／agent 容量或突发敏感性。证据见[单通道恢复记录](evidence/m1a-single-channel-recovery-2026-11-02.json)。

状态：D02 v4 可用；D05/D06/D07 与第二个 D02 绑定仍是最新世代下的 invalid v3，需逐条 renew/connect。策略只读、22 unknown 未变、无 create/delete、未推送。下一轮在 D02 通道上恢复远端 T-203/T-204/T-205 验收，并逐条恢复其余绑定。

### T-203 远端验收切片（2026-11-02）

在**单通道** D02 v4（`binding-ec5ddf7b…@4`／`session-e15a3d67…`）上用产品 RPC 完成 T-203 远端切片 **3/3**：binding 根内 `fs.write` → 完整字节/hash 读回；`fs.write` 携带旧 `expected_version` 被 strong CAS 拒绝（`E_STALE_VERSION`），当前字节保持；`fs.list`／`fs.search(content:)`／`reference.create` 全部返回 remote 身份并看到绑定字节。证据见[T-203 远端验收](evidence/t203-remote-acceptance-2026-11-02.json)。

限制：单一 remote binding／路径；不含外部直接写入者竞争、多连接并发、Git／watch 远端 UI、上传或真实 CLI。单通道是当前必要手段（burst 会触发 agent 断连，见 T202-F5）。下一轮：同一通道上做 T-204 远端命令/PTY/cancel/release，再逐条恢复其余绑定。

### T-204 远端验收切片（2026-11-02）

同一**单通道** D02 v4 上完成 T-204 远端切片 **2/2**：远程 bash 命令经 `command.start`／`task.read` 流式取回 marker，`task.status`／`task.release` 正常；stock `/api/terminal/create` 建立远程 PTY，`task.input` 写入后 `task.read` 取回 marker，`task.cancel`＋terminal close 后 operation 落到 released/completed/cancelled。全程有界、单通道、无 lifecycle/create/delete。证据见[T-204 远端验收](evidence/t204-remote-acceptance-2026-11-02.json)。

限制：单一 binding/session，不含多绑定并发、跨绑定子任务矩阵、真实编程 CLI／模型轮次或远端后台任务。下一轮：逐条 renew/connect 其余绑定（间隔、单通道纪律），再准备远端 T-205 侧边栏前置与 T-206 真实 CLI 前置。

### 逐条恢复剩余绑定（2026-11-02，部分成功）

按单通道纪律逐条 renew/connect 其余 m1-a 绑定并间隔 4–5 秒检查 agent：**D05（1dfc57ad…→v4）、D06（7b85475c…→v4）成功连接**，`model-remote-demo.json`／`acp-remote-demo.json` 已更新到 v4；D07（6113…）connect 遇 `channel-disconnected`，第二个 D02（47f8…）renew 遇 `helper-install-failed`。完成两条额外通道后 agent 再次 `disconnected`（所有 v4 binding ready 但 channel 断开），进一步支持“通道数／突发容量敏感”的相关性观察。证据见[剩余绑定恢复记录](evidence/t202-remaining-binding-restore-partial-2026-11-02.json)。

策略调整：日常远端验收只保留 **一条** 所需通道（D02 v4）；其他绑定保持 ready 不长期连接，需要时单独连接并在用完后断开。当前 agent disconnected，需再次受控 stop/start 才能继续远端工作。

### T-205 远端侧边栏服务端前置（2026-11-02）

同一单通道 D02 v5 上验证原侧边栏服务端路由 **3/3**：`fs.search(content:)` 命中绑定 v5 根内文件并返回 remote 身份；`reference.create` 返回 remote binding 身份与快照；`/sidebar/write` 时间戳桥对过期 mtime 返回 **409** 且远端字节不变；remote session 的本机 opener 路由被拒绝而不是在中央主机派发。证据见[T-205 远端前置](evidence/t205-remote-prerequisites-2026-11-02.json)。

限制：仅 HTTP 服务端路由，不含浏览器 DOM／原生桌面、远端 Git/watch UI 或完整侧边栏渲染；单 binding/单通道。

### 单通道逐条恢复 D07（2026-11-02）

按单通道纪律执行：断开 D02（cleanup confirmed）→ 单独 renew D07 `6113005c…` v4→v5（session `session-71bc2e2a…`，连接验证通过）→ 断开 D07（cleanup confirmed）→ 重连 D02 v5（channel ready/connected）；两次 agent 检查均 connected，最终仅一条 D02 通道。期间修正 connect 脚本把 `only` 声明放在使用之后的回归。证据见[D07 单独恢复](evidence/t202-individual-d07-restore-2026-11-02.json)。

状态：D02 v5 单通道为工作通道；D07 v5 ready 但不保持连接；第二个 D02（47f844e0）未恢复；策略只读、22 unknown 未变。

### M2 里程碑状态与证据索引（2026-11-02）

T-201 声明后端范围验收；T-203／T-204 本地与远端单通道切片验收；T-205 本地验收与远端服务端前置验收；T-202 start/stop 最小真实验收通过、create 仅离线。产品修复包括 renew-open 当前观测、稳定身份选择、poll 有界重试、unknown lifecycle 的 verified resolve。证据索引与前置清单见[M2 状态与证据索引](evidence/m2-status-and-evidence-index-2026-11-02.json)。

T-206 未开始，需要批准的真实编程 CLI（可执行文件／版本／hash、ACP 协议 argv、专用凭据 ref、policy/kind、项目绑定、允许任务与副作用、时限）；T-207 依赖 T-202／T-203／T-205／T-206，UI 覆盖项目选择、会话目标标识、侧边栏布局、保存冲突与审批 UI、草稿保留；真实设备验收另计。

当前运行态：m1-a running／agent connected；仅 D02 v5 单通道连接；D07 v5 ready 不连接；D05／D06／第二个 D02 为上一世代 invalid。策略只读、22 unknown 未变；通道突发与 agent 断连的相关性保留（未证明根因）。

### 长期自主运行最终状态（2026-11-02）

全部 5 个 m1-a 绑定均到最新 **v5 ready**（D02／D05／D06／D07／第二个 D02）；按单通道容量纪律仅保留 **D02 v5** 连接，其余 ready 待按需单独连接。D02／D05／D06 的 demo 文件均指向 v5 新会话。远端单通道切片：T-203 3/3、T-204 2/2、T-205 服务端前置 3/3。最终验证：environment **19/19**、主 Node 套件 **163/163**、diagnostics **8/8**、M1-10 **28/28**、Python **12/12**、语法 89 MJS／45 Python、文档 293 链接／39 回归、证据校验和与 diff 全通过；策略只读、22 unknown、0 pending lifecycle request。最终索引见[M2 最终状态](evidence/m2-final-state-2026-11-02.json)。

### T-205 浏览器级远端检查（2026-11-02，受限）

浏览器打开远端 D02 工作区并显示 Files/搜索控件，**无 JS／console／HTTP 错误、无外部请求**；但搜索 0 命中：shell 恢复/选中的是同一 D02 项目的**另一个同名 workspace**（`D02 Remote Project · v5` 对应 47f844e0 绑定，其 v5 根不含 T-205 fixture），而服务端搜索／引用已在连接中的 ec5ddf7b 绑定上通过。证据见[T-205 浏览器受限检查](evidence/t205-remote-browser-limited-2026-11-02.json)。

发现 **T205-F1**：同一项目两个绑定共享显示名，浏览器级验收需要确定性的 workspace／binding 选择（不同显示名，或删除重复绑定——删除不在现有硬约束内）。因此 T-205 浏览器级通过仍未达成，不能把本次 DOM 加载当作通过。

### T-205 浏览器级远端验收（2026-11-02）

在单通道纪律下完成 T-205 **浏览器级远端切片**：先断开 D02 ec5d，单独连接 D02 第二绑定 47f8 v5 并在其 v5 根通过产品 `fs.write` 写入 marker fixture；浏览器打开远端 workspace，Files 面板 content 搜索 **6 秒命中 1 条**，点击后原编辑器渲染远端文件并包含 marker；无 JS page error、无外部浏览器请求；仅一条预期 409 控制台资源（远端 Git/watch 未启用）。截图与报告见[T205 远端浏览器验收](evidence/t205-remote-browser-acceptance-2026-11-02.json)。

T205-F1 已在产品侧修复：`bindings.mjs` materializeBinding 的 workspace 显示名追加 binding 后缀（`… · vN · <binding last8>`），并加 store 离线回归（store.test **33/33**）；已存在且已 materialize 的重复 workspace 仍保留旧名，本次浏览器验收在 47f8 绑定上完成，未用删除操作。验收后已断开 47f8、恢复 ec5d v5 单通道，agent connected。

剩余：远端 Git/watch UI、原生桌面；T-206 真实 CLI 需外部输入；T-207/T-208；真实 create；跨 Host/M3。

### unknown operation 追加记录（2026-11-02 交付修正）

交付时核对发现 unknown operation 总数为 **25**：22 条既有（13 历史＋9 条 2026-11-02 远端中断）保持不变，另有 **3 条新记录**于 17:21:42–43Z 在 47f8 D02 v5 绑定上因重复 workspace 浏览器尝试触发 `helper-stdout-ended` 而产生（kind `command.exec`）。未删除、未改写、未 resolve 任何行；历史证据与校验和保持。已更新 README／交付清单并新增[unknown 追加说明](evidence/m2-unknown-operations-addendum-2026-11-02.json)。这 3 条不影响 T-203／T-204／T-205 已接受的切片，但作为可见残留如实携带。

### 交付后审查与优化第 1 轮（2026-11-02）

独立复核交付物与运行态，修复 4 项：① `environment.open` renew 增加 ready 门禁，agent/lifecycle 未就绪时在创建 link/binding 前直接 `environment-not-ready`，杜绝历史出现的 orphan binding 版本；离线回归断言 renew 失败后 binding 仍只有 1 行、无 link 行。② `environment.resolve` 对 malformed／非对象 `result_json` 安全回退，避免解析异常。③ 清理 connect 脚本未使用变量。④ 新增可复现交付审计 [verify_delivery.mjs](../../scripts/dev/verify_delivery.mjs)：manifest 7 个证据哈希、SHA256SUMS、只读策略、DB unknown/pending/最新绑定、`--runtime` 单通道/agent 检查，首次运行 **6/6 通过**。审查同时确认 25 条 unknown 分类（13＋9＋3）与数据库一致、交付清单哈希全部匹配。证据见[交付后审查第 1 轮](evidence/delivery-review-round1-2026-11-02.json)。

### 交付后审查与优化第 2 轮（2026-11-02）

对抗性复验：把单通道切到 47f8 v5，直读 T-205 浏览器 fixture 的远端字节，marker／SHA（`c17eaceb…`）与浏览器验收证据完全一致，证明证据非伪造且远端文件持久；随后断开 47f8、恢复 ec5d v5 单通道，agent connected。`verify_delivery.mjs` 增强为同时校验证据内嵌的 artifact／截图路径与 SHA，**7/7 通过**；unknown 追加说明 3 条与数据库逐字段一致（总计 25、pending 0）；全套测试 164/164、diagnostics 8/8、M1-10 28/28、Python 12/12、语法 90 MJS／45 Py、文档与校验和、diff 全部通过。证据见[交付后审查第 2 轮](evidence/delivery-review-round2-2026-11-02.json)。两轮审查未发现已接受证据的完整性不一致；残余项（既有重名 workspace、25 条 unknown 可见、远端 Git/watch／T-206／真实 create／跨 Host）保持不变。

### 交付后审查与优化第 3 轮（2026-11-02，仅离线与无凭据只读复核）

本轮收口分三组，均是本地源码／fixture 复验，**不是重跑真实验收或部署**：

1. **交付门禁**：[交付验证器](../../scripts/dev/verify_delivery.mjs)按 schema v2 清单递归核对 evidence／带 SHA 的 addenda、JSON 内 `{path,sha256}` 引用和历史 snapshot，再核对当前完整校验索引；逻辑路径与 realpath 均限公开目录，仓库内私有别名和仓库外软链拒绝。历史源码索引的指纹只对应其存档，不可覆盖今天的可变索引。默认仅公开证据；显式 `--local-state` 使用 SQLite 只读事务，严格比对 5 组 v5 binding／session／native anchor／Coder workspace 身份、25 条 unknown 完整逐行内容哈希、pending=0、只读空 actions 策略。native anchor 与 Coder workspace 是不同模型，不可强行相等；缓存状态不证明 agent／通道在线或远端 unknown 进程停止。
2. **生命周期边界**：STOP resolve 要求新鲜且 owner／organization／template／workspace／build／transition 相符的成功 stopped 观测，允许该状态对应的 identity-unavailable；START 仍要求 verified ready 身份。poll 在等待前后遵守 durable deadline／剩余预算，晚到成功不能释放锁；并发 poll／open 合并及复检，malformed 既有 payload 保留而非清空。修复前已选用修正 freshness 的 fixture 复现：**31 tests／21 pass／10 fail**；旧 `environment-observation-stale` 也是当时 resolve 行为的一部分，不能归咎于仍未修 fixture。先前修复后定向记录为 **85/85**，不是最终总套件数字。
3. **实际验收 runner**：T-203／T-204／T-205 入口显式 `--expected-version`，必须观测 `stale===false` 与 `identity.verified===true`（字段缺失也拒绝），不把 opaque strong version 作字典序时钟；describe 可保留旧 invalid 世代，必须从同 binding 的全部状态行选唯一最高 safe-integer version 后再核对显式选择，不得忽略新 invalid／pending 世代而退回旧 ready。search／reference／citation 必须对应真实 binding／session／root 与字节 SHA。T-204 必须输出独立 PTY challenge（完整 nonce 不在输入中）、stdout／zero exit 与确切 provider process／channel 身份，且确认 cancel／release，不接受 echo、running、nonzero 或 unknown cleanup。T-205 先用实际观察的 baseline 成功保存，再以同一旧 baseline 触发 provider-dispatched CAS stale 409，核对新字节／版本未丢失；任意 409 或 `version-baseline-unavailable` 不算通过。T-202 restore／connect 的断连、全 skip、link-ready 但 channel-not-connected 与部分成功但总体失败由其实际导出 runner 的离线测试收口：positive fixture 保留旧 invalid v4 与当前 ready v5，renew 必须版本增加、得到新 native anchor／root 并保留 project／environment，随后核对真实返回的 session／channel；零目标、缺项、partial renewal 或最终跨 binding 掉线不能 aggregate PASS。最终定向 T-202 **50/50**、T-203／T-204／T-205 contracts **47/47**（各 0 fail／skip）；先前 44／45 等是中间 fixture 快照，不新增计作审查轮次。T-202 只有实际 import smoke，不能冒称 deny-network／filesystem guard；后者仅对应另行记录的 contracts 导入用例。

旧 **6/6／7/7** 是较弱门禁的历史结果，现由递归完整性和精确身份门禁明确取代，不改写原报告。归档的 FALSE-PASS 重现来自离线 mock／损坏副本／错误身份回包，**不是原始历史产物损坏证明，也不是 fresh live RPC 结果**。独立审查者对其当时快照报告 **130/130＋3/3 synthetic public-symlink 拒绝**，无该快照内遗留缺陷；这是 reviewer-reported-only、无已知持久日志，与本轮可复现总回归分列。之后 parent review 单独发现并修复 native anchor／Coder workspace 源模型不一致，不把旧审查范围夸大为整个产品零缺陷。

**T-202 声明收窄**：历史报告“workspace data/lifecycle preserved”仅能说明记录到的 stop/start lifecycle／build／request／policy 状态，未独立 sentinel 测试工作区数据完整性；旧 JSON 与产物保持原字节。SDK rc.5 的来源锁是可持续更新的兼容快照，非永久 pin；来源匹配也不代表部署或完整产品验收。

冻结源码的最终总 Node 命令在协调者当前已授权上下文 **359/359 pass，0 fail／cancel／skip，6386.083702ms**；委派上下文首次 **359 tests／358 pass／1 fail，6530.020774ms**，唯一失败为真实私有 SQLite 只读诊断 CLI 开库；同源定向复查 **7/8 fail1**，协调者上下文原样 **8/8 pass**，源码／测试未变、无筛选或跳过，两上下文日志均保留，不把 OS／SHM 原因猜测写成已证实。其他实测：Python broker **5/5**、observe **4/4**、safe recovery **3/3**；文档单测 **39/39**；文档检查 **20 docs／345 local links**；syntax-only **94 MJS／45 Python**；来源锁 **98/98 资产、6 包、stock patch** 相符。定向 47／50／85 等均是子集或历史中间快照，不与总数相加。若干调用误带既有 workspace-write／danger-full-access mode 参数，属程序性偏差，不宣称完全省略参数；没有审批／新增权限，未由此执行真实运行态操作。

精确最终命令、计数、带哈希归档与无凭据复核边界见[第 3 轮报告](evidence/delivery-review-round3-2026-11-02.json)。本轮无真实凭据读取、live main／RPC、真实生命周期／运行策略／运行 DB 修改；不对真实预览 runtime 根构造 Store，不 prepare／start／restart／安装／部署／push。经协调者明确澄清，既有离线单测可在自有随机 `/tmp` fixture 根构造 Store、写 fixture DB／伪 driver，这不等于真实运行态 DB 写入。此前 Node 基线 200 已含 M1-10 的 28，不重复相加。无 commit，须协调者明确批准后才可提交。历史 unknown、失败与旧归档均不重写，未验收切片与后续真实实验授权边界不变。

### 仍未验证与下一步授权边界

> 下列保留段落记录早期审查／暂停边界；其中“正式 M1 仍未最终放行”不覆盖上文及当前交付清单已记录的 2026-11-02 协调者限定技术范围放行。review2 独立归档仍不完整，未验收切片、真实实验与完整 M2／M3／发布门槛不因此消失。

本地边界修复不是 D07 SSH255／helper EOF／timeout 的已证实根因；2026-11-02 的中断已定位为远端 Coder agent 连接断开（只读证据见上），但历史两次综合失败仍无对应控制面历史，不能回溯定性或改写；不撤销最终两次综合失败，也不宣称 13 条 unknown 已停止或已取消。D08 历史 UI 输入失败仍是有效失败记录；本轮已用修复后的单行输入与原生 Terminal 接线上线一次真实同 Host 单任务恢复并通过（见上节），但它只覆盖这一声明范围，不是跨 Host／崩溃恢复或正式验收。后续真实实验仍须单独授权，并核对原 helper／session／process／PID／startTick、输出接续及缺口、单次副作用、取消与 release；不得重发命令／输入／审批或以新任务冒充恢复。

正式 M1 仍未有最终放行决定：[review2](evidence/t107-independent-review2.json) 记录 `repair-required`、`m1Passed=false`，归档仍缺最终 validation，不能称为完整独立验收归档；M1-05 只在声明技术范围通过。repair2 对 T107-R2-IA-04 的 URL 归一化修复已由[独立复验](evidence/t107-repair2-independent-validation.json)在本机声明技术范围关闭：28 项单测、实际入口 51 负例／10 本地正例、8 个 recorder 全回收、0 旁路、安装源码哈希匹配。正式 M1 放行与 T-201、真实外部模型／CLI、生命周期、多机／手机、完整 M2／M3 与发布门槛均未因本轮修复而通过。

## 16. ACP 与目录 watch 源码收口（文档结案，未部署）

**当前声明范围**：Source5 冻结，ACP／tree 分别完成独立最终源码复核，所有有界 blocker 已关闭；复核者只审源码，不能把他们的结论记作其亲自执行测试。原会话 ACP tasks 增加持久任务详情、prompt／结果、CLI／任务／运行身份及有序协议记录（最多 500 块／100000 字符，超限显式截断），历史与决策只读；readiness 异常禁用启动但仍展示历史。Cancel 绑定当前活跃身份、不自动 resume／replay；busy 世代及任务选择隔离迟到事件，取消同一选中任务后恢复轮询。树使用既有 DOM／原生 notice；非递归 2500ms、32 dirs／16 clients／每目录 1000 项。初始／重连 ACK 强制实际 native list，pending 合并一次后续刷新；重订阅 ACK 仅针对新订阅，须检查自身确认路径。ACK 不是异步 list 完成，UI 新鲜度仍 UNKNOWN；watch sticky cause 与 native `loadError` 分离，读取失败保留 cache 与 native warning。合成 interleaving 回归不等于真实远端观察。产品说明见[README](../../README.md)，未来真实验收只列输入和观察条件的[CLI／watch 计划](cli-watch-acceptance-plan.md)未执行。

**实际执行的离线验证（写入者运行，非独立审查者运行）**：最终公开范围明确列出 12 个 `scripts/dev` 文件及 `scripts/m1/t107_repair.test.mjs`，共 13 文件；命令与源码冻结时的实测报告保存在 `/tmp/agent-studio-ack-final-_xsveeol/test-execution.json`、`final-review.json`。精确名称过滤 `D05 network capability: real exact POST only, no redirect, unrelated connection or async escape`，该真实 HTTP 用例未出现在 Node 输出中（Node 未将其计为 skip）；整个 `scripts/dev/remote-diagnostics.test.mjs` 的 8 项未导入、未计数也未计 skip，另有两个无关的 M1 t106 文件不在范围内。执行 **379 tests／379 pass／0 fail／cancelled／skip／todo，子进程退出 0**；Node 原生输出时长 **6515.818749ms**、封装墙钟约 **6.562s**。这不是无限制全套 0 skip，也不与此前不同源码快照的 359/359 或 pre-guard 379/379 相加。最终 syntax-only：公开 **97 MJS `node --check`、45 Python 源字节 compile（`python -I -B`，不 import／不写 pycache）均为 0 失败**；投影客户端的两个 hash-locked 编译检查已包含在上述 Node 测试内。此前本延续的安全基线另有 Python broker 5＋observe 4＋safe recovery 3 共 12 pass，公开来源 98/98 资产／6 包、公开交付验证 2 项／67 条索引哈希且 `liveRpcChecked:false`，均为分开的既有观测，不算本次新鲜重跑。

**失败及纠正记录（定向子集不与最终 379 相加）**：round2 ACP 11 项／4 fail（退出 1），watch 7 项／6 fail（退出 1）；round3 ACP 17 项／4 fail（工具未返回可核对的数值退出码）、watch 10 项／3 fail（退出 1），各自修正后定向分别 58/58、27/27。Cancel 轮询 rearm 新用例曾 18 项／1 fail（退出 1），后定向 59/59；重订阅 set 曾 11 项／1 fail（退出 1），后定向 28/28；修正 set 后还有旧首次添加断言失败并已更正，未单独报告计数。最后 ACK 路径资格守卫的**单例** pre-guard 1 项／1 fail（退出 1）：预期 list 1 次、实际 2 次；修复后纳入最终 379/379。这是合成 VM 交错，不声称 live host 复现。先前拟议的综合命令因私有／loopback 预检与本次边界冲突**未执行**，不是 Node 测试失败。收集公开证据的一次 Python `SyntaxError` 发生在 Git 命令之前，修正收集器后四项只读 Git 调用均退出 0；未为取得状态码重跑 Node。此前一次 Lead 只读 `pwd`／Git status／diff 调用误带 `sandbox_permissions:danger-full-access`（空 justification），属于实际程序性偏差；未观察到新授权、批准或运行态修改，外层数值退出码不可得。随后原生命令均省略权限／模式／升级字段。一次 full refocusing trace（两树、full depth）只返回 topology/work `TRACEGAP`、无相关节点，外层数值退出码不可得，未重复请求。

**边界与残余**：本次文档结案未投影／部署、未提交／暂存／推送，没有真实 CLI、模型、远端 watch／Git、浏览器或在线协议验收，也没有私有 DB／配置／策略／凭据／vault 读取、live main／RPC、真实 HTTP loopback 或生命周期动作；不以旧 unknown 记录推断进程已停或已取消。完整 native cache／request-token／loader-race 重设计、Git 空分支／错误 UI seam 留待后续；额外的非阻断 advisory mutation 回包仍按已授权服务端契约使用，未新增任意不可信回包形状的全套 UI 防御；轮询可能清掉一次 action 失败 warning，公开已安装 client 路径的测试可移植性尚未解决。这些是已知延期／边界，不声称已证实利用或阻断，更不宣称全产品零缺陷。rc.5 来源锁未改，是可重复升级基线而非永久 pin；历史交付归档、失败和旧 unknown 均原样保留。

本次文档检查：`python3 -I -B scripts/test_check_docs.py` **39/39、退出 0**；`python3 -I -B scripts/check_docs.py` **21 文档／356 本地链接、退出 0**。本次调用数值码和 stdout／stderr 位于 `/tmp/agent-studio-doc-wording-h5m8o15w/docs-check-report.json`；只读 Git diff-check／status／stat／差异及冻结文件哈希核对见同目录 `final-git-review.json`，七项 Git 子进程均退出 0，暂存区为空；Source5、来源锁和两份不可变证据与文档修改前哈希一致。

## 17. Git 读取 UI 源码收口与文档结案（未部署）

**范围与复核**：Git3 冻结；只改文档说明，不改本节以前的历史记录。两个受来源哈希约束的原生客户端由[投影器](../../scripts/dev/sidebar-projection.mjs)插入[错误码辅助函数](../../packages/dsh-agent-studio/git-read-sidebar.mjs)，并由[Git 投影合成测试](../../scripts/dev/git-read-ui.test.mjs)覆盖。独立必要审查者完成**源码审查**，未指出有源码依据的 blocker 或错误的可执行断言；这不是审查者运行测试、浏览器／provider 实测或全产品无缺陷证明。公开后端仍只允许 `status`／`diff`／`worktrees`／`diff-head` 只读；`git.branch` 有意返回 `agent-studio/provider-unavailable`，合成的空分支响应不是已经启用的分支读取。来源锁的 SDK／Gateway `0.2.1-rc.5` 是可重复升级的兼容性快照，不是永久 pin 或回滚结论；历史失败、证据与 unknown 不改写。

**冻结实现与可观察语义**：[投影器](../../scripts/dev/sidebar-projection.mjs)给共享 status slot 保存失败标记及经校验的 `errorCode`，失败或重试 pending 保留已有 snapshot／错误；同一有效 scope 的权威成功读取（包括原 `sameStatus` 判等的成功）清掉错误。显示逻辑在 `status.error`，或上次 status 仍在而本次 `status.snapshot === null` 时，禁止将回退行标成新鲜 clean／notRepo，显示新鲜度未确认；当前槽位为空即使没有 error 也不能把上次行当新读回。分支结果用现有 scope 世代、选中路径和新增的最新 branch 请求序号共同约束，迟到成功与迟到失败都不能覆盖新请求；成功空列表、未确认与失败分别展示，失败原因保留到同目标成功，scope 切换则有意重置派生状态。实际投影的 Notice `div`（`role="alert"`／`data-kind`）、分支菜单和 Retry 表达式可被合成求值；Retry 只接既有 `status.refresh` 与 lens `refresh(false)`，不增加 mutation API。[辅助函数](../../packages/dsh-agent-studio/git-read-sidebar.mjs)只核对 code 为字符串、长度 ≤80 和字符语法，错误回退为 `read-failed`；不会展示原始 message／stack，但**不是** namespace／语义白名单，未来合语法 code 的隐私安全未获普遍证明。`sameStatus` 的相等逻辑未改，不能推断 unborn／head／repo_id 或额外身份元数据已被消费；worktree inventory 原生错误、GitGraph、完整 React／session-rebind／请求 token／cache 重设计和 unborn／noHEAD UI 均不在此保证内。

**实测与边界（写入者测量，不归于独立审查者）**：冻结后的 14 文件显式清单，以 README 所列精确 D05 过滤器和 `--test-concurrency=1 --test-reporter=tap` **串行**执行；`/tmp/agent-studio-serial-UDAGrzfy/suite.report.json` 及同目录 TAP／stderr／立即落盘的数值 rc／manifest／collector 记录 **returncode 0、391 tests／391 pass／0 fail／cancelled／skipped／todo、Node 14262.328217ms、墙钟 14363.508ms、first_failure=null**。其中 Git 6 项 × 2 个客户端＝12 项已经包含在 391，不能另加。精确 D05 真实 HTTP case 不在 TAP／未计数也未计 skip；整个 `remote-diagnostics.test.mjs` 的 8 项及两个 M1 t106 文件未导入、未计数或计 skip。这不是未过滤全套 0 skip；上一轮 ACP／tree 13 文件 379/379 是不同范围和源码快照，不与本轮相加。`/tmp/agent-studio-final-syntax-c5evt_8p.json` 使用先前已列出的公开路径，仅解析 **99 MJS `node --check`、45 Python 源字节 `compile(..., 'exec')`，0 fail，墙钟 2.873916s**；Python 未 import／生成 pycache。`/tmp/agent-studio-final-hashes-l6e_p17z.json` 核对九项不可变字节 **9/9**，当时 Git 三项 SHA256 分别为：投影器 `a7491d3ad07bee4042abb1cdbdc325dd54f45ab67223fbdbe61e15722d84042e`、辅助函数 `196833d24216e3e7c8474ef506b252b3d06f035c8cfd748ebe2d3418a6116671`、测试 `0a1b3de9f29cea634b0de69ae7d09da8b5f5a8b49dd695ab7a6f95e63dadf421`。这些摘要仅定位本次冻结源码，不把更早的 helper 摘要冒充已恢复字节。

测试在同一 VM 内提取实际投影的 store／hook、Notice／菜单、repo／worktree 选择、status slot、branch owner 与 `runOnce`／`refresh`，共享假 API／scope refs／队列；覆盖初次失败和回退行、null current slot、sameStatus 成功清错、两个方向的迟到 branch 竞态、pending Retry 及目标变化后的调用归属。**JSX 合成 host 不是浏览器 DOM**；React 状态 setter／effect／subscription 调度被 fixture 替换，view 手工桥接主 worktree 与 scope，未执行 `lastStatus` key reset 或完整 retained-row 渲染。不能把这些断言扩展为 session-rebind 时序、后端 linked-worktree 授权、现场 Git／CLI／provider、真实远端 watch、模型／RPC、浏览器或预览运行验收。源码尚未投影到正在运行的预览，未部署、暂存、提交或推送；未来输入与观察条件仍见[CLI／watch 计划](cli-watch-acceptance-plan.md)。

**过程中的失败与纠正（均不加到最终 391）**：最初 Git fixture 6 项仅 4 pass／2 fail，原因为重复 helper 声明；修正后定向 8/8，早期报告未暴露数值退出码或耗时，故不补造。更早的 14 文件、后续补强前快照曾 387/387、rc 0，Node 9740.141916ms、墙钟 9799.614ms，记录在 `/tmp/agent-studio-validation-h5eq0gmm-test.json`，并非本轮冻结后的最终值。后续首个收集器误调用不存在的 `python`，在 Node 启动前失败且数值退出码不可核对；改用 `python3`。补强期间五份 12 项定向报告均 rc 1，依次 **6 pass／6 fail**（Notice 截取及 `POLL_BASE_MS`）、**8 pass／4 fail**（反向 stale-error 预期及 `slots$1`）、**10 pass／2 fail**（trim slot）、**10 pass／2 fail**（主 worktree 预期）、**10 pass／2 fail**（原生 0 可见 trim-slot fixture）。逐项修正 fixture 后 `/tmp/agent-studio-git-read-followup-in6jf4p2/report.json` 记 12/12、rc 0、墙钟 2.4429561514407396s；它发生在随后 helper／测试的两行修正之前，不能充当当前最终验证。未为这些早期运行补写未暴露的数字或推断产品故障。

辅助函数曾有较早观察摘要 `7f0a1a7d034a5d30acf8fa6443f7d57d9c2d440433aab786e64b76eb3a0f8289`；纠正工作者采用预期的宽**语法** regex，并把无效码测试样例改为空字符串，显式接受合法的未来 provider code 与 `read-failed` 回退。**这些编辑之后**才发现旧摘要与新摘要 `196833d24216e3e7c8474ef506b252b3d06f035c8cfd748ebe2d3418a6116671` 不符，遂在测试前停止；旧字节不可用，不能断言是谁改动或声称已恢复原字节。随后 Lead 明确授权对**新六行快照**独立复核，以新的冻结摘要、独立源码审查及上面的 391 串行项核验。首次最终默认并发 14 文件尝试的 capture wrapper 未写出报告，`/tmp/agent-studio-final-tap-i7j819qm.json` 为空；该次 rc／TAP 数量／耗时均未知，既不是可归档通过，也不能称产品失败。新的 collector 先创建 streams／manifest，用 synthetic 预检确认预期退出 7 与 stdout（`/tmp/agent-studio-serial-UDAGrzfy/selftest.report.json`，非产品测试且不加计数），再在新的运行中串行测量；数值 rc 在 JSON 解析前持久写入。

**程序性偏差与可审计限制**：此前 recovery-ui `pwd` 只读调用误带 `workspace-write`，确有执行但只取得 cwd；外层数值退出码／审批未暴露。acceptance-hardening 首次 `pwd` 在 validation 阶段被拒，随后带 `workspace-write` 的重试因已有 `danger-full-access` 而被拒，两者均未执行或改文件。此后 Lead 又有三次带禁用权限字段及空 justification 的 edit 调用（两次在一组 parallel，一次直接），均被 `invalid justification: expected a non-empty sentence` 在 I/O 前拒绝；这不是实际 sandbox 路径拒绝，也没有观察到新批准。随后停止该路径，原生文档编辑与命令省略所有权限／升级／mode 字段。相关 full trace 未送达，仅有 topology／work `TRACE GAP`，不声称完整 trace、恢复历史或从未出现参数偏差。既有 intentional job `bash-0c433b0240bd4b7c` 未收取、触碰或重启；本轮未读私有运行 DB／策略／认证材料，也未访问网络或运行真实操作 Git。

**文档检查证据定位**：此前文档快照已测文档单测 **39/39、rc 0、墙钟 6.435959327s**；检查器 **21 文档／364 本地链接、rc 0、墙钟 0.164297153s**。这组数字来自以下此前报告，**是在本次措辞精修之前测得**，不预报本次数字。本次最终文本完成后才生成下列新报告；它们的数值退出码、stdout／stderr、文档数量／本地链接、只读 Git 状态与 SHA 核验才是**最终快照**的权威记录，不从路径预填结果。

```text
此前文档报告：/tmp/agent-studio-git3-doc-final-xohwcwr2/docs.report.json
此前只读复核：/tmp/agent-studio-git3-doc-final-xohwcwr2/final-review.json
本次最终文档报告：/tmp/agent-studio-git3-doc-precision-aMiBgww3/docs.report.json
本次最终只读复核：/tmp/agent-studio-git3-doc-precision-aMiBgww3/final-review.json
```

## 18. DSH 0.2.2-rc.3 至 0.2.2-rc.5 来源与离线兼容适配（未部署）

**授权范围与实际基线**：响应“升级 版本适配”，将[来源锁](../../profiles/agent-studio-preview/sources.lock.json)中的 SDK／Gateway／原生 Terminal `0.2.2-rc.3` 适配到已安装的 `0.2.2-rc.5`；sidebar 保持 `0.32.1`、ACP SDK `1.4.0`、remote helper `0.13.3`。此前 README 当前说明仍写 `0.2.1-rc.5`，本轮只纠正当前基线和持续升级示例，不改写第 1–17 节的运行观察、历史失败、unknown 或旧测试数字。本轮是来源和限定离线协议兼容适配，不是新安装、部署／浏览器／真实恢复验收。

**字节与接口审查**：原有 98 项受控资产中 93 项不变；5 项变化是 Gateway、原生 Terminal、fs-local、subprocess-local 的 4 份 package manifest，以及 LLM `lib/index.js`。官方旧／新 manifest 比较表明仅发行版本与内部 DSH 依赖版本变化，导出、engines 和外部运行依赖不变；根 SDK manifest 也作同类比较，根 manifest 本身不在资产摘要库存内，SDK 身份／版本由来源工具单独核对。LLM 两个官方发布包先校验 registry SHA512 SRI／SHA1，再在隔离临时目录静态比较：均 84 文件，仅 7 文件不同；已安装的 84 个发布文件全部匹配 rc.5。唯一实现变化为新增 `CONTENT_REFUSED: {}`，其源文件、类型声明、编译错误枚举及两份 sourcemap 同步变化，另有 manifest 内部版本变化。模型适配器、Agent／工具／审批／提问等既有受控实现摘要不变，未发现必须引入运行时 shim 的接口变更。Gateway 实现与原生 Terminal stock patch 均不变；实际安装入口／自有投影仍由既有离线测试核验，不运行 launcher prepare。

**来源锁采用**：使用[只读来源工具](../../scripts/dev/source-lock.mjs)生成目标版本候选，先断言漂移清单恰好为上述 5 项且 stock patch 未变，复核后才采用；候选自身仍保持 UNVERIFIED／不写活动锁的语义。本轮人工显式补审并纳入 LLM manifest 和编译错误枚举模块 2 项，而不是让工具自动扩大信任库存。采用后为 **100/100 资产、6 个既有包版本及 stock patch 匹配**；[来源工具测试](../../scripts/dev/source-lock.test.mjs)新增对这两个库存项的保留断言。其余未列入库存的依赖不据此宣称全面审查或固定。

**4 项新增限定回归**：在既有[Store／模型测试](../../scripts/dev/store.test.mjs)内验证：（1）两个编译入口的错误枚举一致、`CONTENT_REFUSED` 不在重试候选／默认重试码中，Studio 仍拒绝调用方配置 retryPolicy；（2）SDK 进程内精确对象标记，以及 session／provider／model／signal／文本内容／凭据边界均在适配器分发前生效；（3）合成适配器在 dispatch／iteration 抛出带类型的拒绝时只产生 terminal error finish；（4）该 finish 穿过 Studio 流围栏后，以原生 `{kind:'error', error:…}` 形状合成 turn/end，请求变 failed、活动请求清除、待答控制变 cancelled、迟到批准和再次分发被拒。测试只使用临时 SQLite、合成凭据、能力桩与合成适配器，无 HTTP 请求、服务激活或模型调用；单次 adapterStream 断言不等于执行整个 SDK retry loop。新枚举不证明现有 pi-ai 路由能够检测真实供应商拒绝；SDK 可接受显式配置的任意重试码，不能泛称所有 SDK 配置都不会重试拒绝。Studio 自身的禁止重试配置策略未改变。

**审查与纠正**：独立审查者只读源码，不运行测试或读取私有状态；指出两项低风险夹具问题，均已修正：失败清理应先取消控制再恢复全局 Symbol／关闭 SQLite，合成 turn/end 应使用 native error 字段而不是流的 failure 字段。初次新增回归为 3/4，失败源于测试对既有能力载荷误写了 camelCase requestId；核对真实实现后改为 session_id／request_id／revision，随后 4/4。一次采用脚本误用不存在的 lock.sdk.root，因 ENOENT 在写活动锁之前退出；改用工具公开的 DEFAULT_ROOTS.sdk 后采用成功。原始未适配基线的 392 项回归为 388 pass／4 fail，均指向来源／版本漂移；不把后来的通过追写成首次就通过。

**离线验证范围与结果**：沿用 [README](../../README.md) 明列的 13 个 dev 文件＋1 个 M1 文件，共 14 文件，串行执行，精确按名称排除真实 HTTP 的 D05 network capability 用例；该用例未出现在输出中，也不计入 skip。remote-diagnostics 文件及两个 M1 t106 文件不在此范围，不能称为不加过滤的全部测试。首轮和审查修正后的最终 Node 回归均为 **396/396、0 fail／cancelled／skip／todo、退出 0**；Python fresh-browser／fs-ext／docs 最终 **94/94、退出 0**，仍有 fd 3／4 的 unclosed socket ResourceWarning。文档检查通过（25 文档、379 个本地链接）；来源核验通过（100/100 资产、6 个包版本、stock patch）；公开交付校验通过（含 67 条校验索引，`liveRpcChecked:false`）。两份修改过的测试文件通过语法检查，`git diff --check` 通过。上述数字不与旧 391／392 或定向 4 项相加。

**执行边界与程序性偏差**：未运行 npm install／前端构建／launcher prepare／start／stop／restart，未写共享 SDK 或运行预览，未读取私有 DB／策略／配置／凭据，未访问 live RPC、真实模型或远端任务，未提交／暂存／推送；仓库修改不会自动更新当前 GUI。主代理多次、发布包审计子代理 5 次误带用户禁用的 sandbox_permissions／justification 字段，属于实际程序性偏差，不能声称全过程省略了权限字段；未观察到新批准或权限授予，操作仍限定为公开来源审查、隔离临时审计和仓库内修改。一次 refocusing light trace 退出 0，但 topology／work 均返回 TRACE GAP，未据此宣称已恢复完整路径上下文，也未虚构或重复追踪节点。

## 19. 差距补齐：Sidebar 0.33.0、任务续期与真实后端验收门禁（未部署）

**本轮范围**：响应“先把差距补齐”，先修已安装 Sidebar 的受控投影兼容、可离线复现的终端可靠性问题与验收脚本假通过边界；真实模型／真实 CLI／多机及运行态验收只整理条件，未经另行确认不执行。沿用第 18 节既有 rc.5 改动，不覆盖此前工作；历史失败、unknown 和验收边界保留。

**Sidebar 0.33.0**：来源初查为 92/100；复核已安装 manifest／发行说明及受控投影边界后，将[来源锁](../../profiles/agent-studio-preview/sources.lock.json)的 Sidebar `0.32.1→0.33.0` 与恰好 8 项受控资产摘要一起更新。未安装／替换已安装包，也没有旧版完整源码副本，不能据此声称完成全部上游源码差异审计。引擎要求为 `>=0.2.2-rc.3 <0.3.0`，当前生产依赖为 `ws`、`yaml`。所有锁定 Sidebar 发布资产逐个投影／语法检查；仅四个既定客户端资产允许投影改动，其余保持字节一致，输入漂移仍拒绝。Git Retry 两项初次失败是夹具截取范围误包含新增仓库标签逻辑；[测试](../../scripts/dev/git-read-ui.test.mjs)改为在实际状态边界截止，没有给生产代码补假接口或放松投影 seam。来源＋Git 定向 28/28；该数字包含新增全资产回归，不与综合数字相加。

**可确定复现的 PTY 租期错误**：单例在约五分钟后的合法终端 read 触发 `ERR_SQLITE_ERROR: immutable task startup identity`，原因是续期更新了不可变启动快照，而不是已证实的真实远端断线根因。[schema 10 迁移](../../packages/dsh-agent-studio/store.mjs)事务式增加 `task_recovery_state.task_deadline_ms` 并从快照回填；快照全字段不可变 trigger、首次断线固定期限 trigger 保持原样。[续期](../../packages/dsh-agent-studio/task-recovery.mjs)仅在当前 Host run、running PTY、live／recovered 且授权和驱动成功后执行，unknown／lost／revoked／released／expired／非 PTY 均不复活。有效活跃租期可更新，但 first-loss 的恢复预算不顺延。[回归](../../scripts/dev/recovery.test.mjs)还覆盖真实临时 schema9 SQLite 的 lost／unknown 迁移、历史与快照不变、重开幂等、失败授权／驱动不续期。只支持向前迁移；旧 schema9 runtime 会拒绝 schema10，没有伪装成支持降级。recovery／schema-version／child-boundary 三文件定向 100/100；不与综合数字相加。

**Coder 提交路径的额外确定性缺陷**：扩大 Python 离线范围后，[旧夹具](../../scripts/dev/test_environment_broker.py)五项先因缺少绑定 `expected.owner` 报错；将 transport／metadata key／期望身份对齐当前 fresh 契约后，进一步复现五个 `load_policy() missing ... owner` 错误。[生产提交前复查](../../packages/dsh-agent-studio/adapters/coder_environment.py)只补传已绑定的 `broker.transport.expected['owner']`，保留权限、policy 内容一致性和持久 single-attempt 门禁，不削弱身份检查。修后原成功／unknown 不重放用例和新增 owner 错配／提交前 owner 或权限变化拒绝用例共 7/7。没有向真实 Coder 发起 create／start／stop。

**恢复路径独立审查**：只读检查确认未发现阻断性实现缺陷，且 operation-id 重用仍在分发前拒绝、恢复身份与首次断线窗口仍是提交门禁。审查指出迁移测试的 requests 原为空；整合者通过产品 `begin`／`fail` 建立非空 `failed`＋`verifying` 两行后再迁移，显式比较历史保持，增强后的 recovery 文件 **41/41、退出 0**。受控时钟／传输／授权 seam 不证明真实 timer 清理、本地 PTY、Coder／SSH 或跨 Host／崩溃恢复已通过；这些仍需独立实跑。

**来源与公开证据复核**：来源锁最终再次 `MATCH 100/100`，6 个版本和 stock patch 匹配；公开交付校验 `public-evidence-only` 两项通过，递归闭包 roots 14／documents 40／artifacts 296／files 336，校验索引 67 条，`liveRpcChecked:false`。它证明所引用公开历史证据的字节完整性，不证明当前服务在线或本轮部署成功。

**执行边界与程序性偏差**：未执行安装、prepare／start／stop／restart、前端构建或替换正在运行的 GUI；未读取私有运行 DB／策略／配置／凭据，未调用 live RPC、真实模型、外部编程 CLI 或远端业务任务，未暂存／提交／推送。离线测试仅使用临时测试根、合成凭据／传输／进程夹具，以及明确声明的临时回环合成 HTTP 能力测试。主代理在本轮仍多次误带已禁用的 `sandbox_permissions`／justification 字段，静态审查者也报告只读 Git 调用曾误带不必要的 full-access 参数，属于实际程序性偏差，不声称全过程遵守省略权限字段；未观察到新增批准或权限授予。本轮 refocusing light trace 的 topology／work 仍为 `TRACE GAP`，没有编造完整路径、追踪节点或把缺失闭环说成完成。
