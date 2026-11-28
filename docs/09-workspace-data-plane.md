# 工作区数据面设计

版本：v0.5；日期：2026-11-28；状态：用户已确认的基线。本文回应“侧栏一定要平滑、速度快、易于自动化、对网络优化、体验和原生一致”的要求，是[系统架构](03-system-architecture.md)第 6 节的展开，对应需求 FR-08、FR-09 与 NF-02。外部包事实来自 2026-11-28 对 npm 发布包的只读检查（未安装、未运行），采用前须按实际版本复核。

## 1. 结论先行

1. **v0.4 侧栏慢的根因在架构，不在界面。** 每次远程文件操作都会启动一个 Python broker 进程，向 Coder API 复查 3 次以上身份。Git 和搜索还要额外走“启动任务 → 轮询输出 → 查状态 → 取消 → 释放”的完整生命周期。监听靠每目录 2.5 秒轮询，而且每次轮询都重走这条链。
2. **dsh 官方已经有“一个数据面”所需的全部接口**：`ctx.fs`／`ctx.subprocess`／沙箱 seam，可替换后端（本地、沙箱、SSH、E2B）；原生文件树、搜索、预览和终端都只消费这些接口。
3. **推荐方案：Agent Studio 只做一个“按会话路由的环境后端”**，实现这些官方接口，把调用分派到会话绑定的环境。原生侧栏、原生工具、Claude Code／Codex 插件启动的进程都自动落在正确的环境里，体验天然与原生一致。Agent Studio 只补官方没有的部分：
   - 逐会话多环境路由；
   - 推送式文件监听；
   - 断线重连；
   - 结构化 Git；
   - 网络优化。
4. **不再维护第二套侧栏数据面**，逐步退出对压缩包的投影补丁。

## 2. 体验目标：可度量的预算

“平滑、快”必须能测。设 r 为客户端到主机的往返时延（Tailscale 直连通常为个位数到几十毫秒，跨地域更高）。

| 操作 | 目标往返次数 | 体验预算（p95） |
|---|---|---|
| 展开目录 | 1 次往返；命中缓存时 0 次并后台校验 | r + 30ms |
| 打开文本文件（≤2MiB） | 1 次往返（stat 与内容合并） | r + 传输时间 + 30ms |
| 保存 | 1 次往返（带版本的 CAS 写） | r + 30ms |
| 外部改动出现在侧栏 | 推送 1 次单程 + 去抖 | r/2 + 150ms |
| 搜索首个结果 | 1 次往返 + rg 首个命中 | r + 100ms |
| Git status | 1 次往返 | r + git 自身耗时 |
| 终端按键回显 | 1 次往返，无轮询等待 | r + 10ms |
| 新开会话后侧栏首屏 | 连接已预热时 1 次往返 | r + 100ms |

验收办法见第 9 节（对应 SC-07、CK-02）：用注入延迟的 CI 环境测 p50 和 p95，退化即失败。

## 3. v0.4 现状诊断

基于当前源码逐条核对：

| 环节 | 现状 | 每次操作的代价 |
|---|---|---|
| 身份复查 | 每个文件、任务操作都经 `authorized()` → `Bindings.check()` → `provider.verify()` → `checkCurrent()`（[bound-provider.mjs](../packages/dsh-agent-studio/adapters/bound-provider.mjs)、[bindings.mjs](../packages/dsh-agent-studio/bindings.mjs)）；`checkCurrent` 启动 Python broker，调用 `users/me`、`workspaces/{id}`、`workspacebuilds/{id}/resources` 三个 Coder API（[coder_broker.py](../packages/dsh-agent-studio/adapters/coder_broker.py)） | 每次操作都有 1 次进程启动和 3 次以上 HTTPS 往返，之后才是真正的 helper 调用 |
| Git 和搜索 | [BoundReads.run](../packages/dsh-agent-studio/adapters/bound-reads.mjs) 每次把约 260 行 Python 脚本作为 argv 发到远端执行：`process/start` → 多次 `process/read` → `status` → `cancel` → `release`，每一步都重走身份复查链 | 至少 4–5 次身份复查、5 次以上 helper 往返、1 次远端 Python 冷启动；且每个绑定只允许 4 个并发 |
| 监听 | [BoundWatch](../packages/dsh-agent-studio/adapters/bound-watch.mjs) 每目录 2.5 秒轮询一次完整 list，用指纹比对；最多 32 目录、16 个客户端 | 改动最迟 2.5 秒以上才可见；32 个目录意味着每秒约 13 次身份复查链 |
| 读写上限 | 单文件 196608 字节，Git 输出合计 196608 字节，目录 1000 项 | 大一点的文件或 diff 直接失败 |
| 终端输出 | `process/read` 轮询，`waitMs:100` | 每批输出至少一次往返，空闲时也在轮询 |
| 侧栏接入 | 对已安装压缩包做唯一匹配的投影补丁，另接管 better-sidebar 的 `/sidebar/api` | 每次上游发版都要重审；侧栏和原生文件面是两套数据路径 |
| 连接 | 一个 SSH 子进程承载 helper RPC；身份复查另起进程 | 控制流与数据流共用一条 stdio，大输出会阻塞交互请求 |

v0.4 这样做有其原因（每步都要防串环境、防陈旧身份），但安全目标可以用更便宜的方式达到：在连接建立、心跳租期和世代变化事件时复查身份，每次操作只比对内存中的连接世代（O(1)）。见第 5.2 节。

## 4. 可复用的上游与生态

| 组件 | 是什么 | 可用之处 | 不足 |
|---|---|---|---|
| `ctx.fs` seam（`@deepseek-ai/dsh-fs`） | 官方文件系统契约：resolve、stat、有界读、list、watch、版本化写、`editText` 同锁 CAS、`patchText`、删除、移动；后端可替换 | **唯一数据面的接口标准**；原生工具和原生文件面都只调用它 | 一个 profile 挂一个后端，没有逐会话选择 |
| `ctx.subprocess` seam 与终端 | 官方进程与 PTY 契约 | 原生 bash 工具、原生终端，以及 Claude／Codex 插件启动子进程都走它 | 同上 |
| `dsh-ssh`、`dsh-fs-ssh`、`dsh-subprocess-ssh`、`dsh-sandbox-ssh`（0.2.2-rc.5） | 官方 SSH 后端：OpenSSH 连接复用承载管理 RPC；每条程序流用独立转发的 Unix 套接字和独立 SSH 通道，带 TLS 预共享密钥；helper 心跳租期；文件语义复用 fs-local／fs-sandbox | **传输设计正确**：控制流与数据流分离，不互相阻塞；可直接作为主机模式的后端或参考实现 | 官方文档写明：不支持 watch；不自动配置远端；不重连、不重放；Web 工作区界面仍假定能访问主机文件系统；按部署配置，不按会话 |
| `dsh-fs-e2b`、`dsh-subprocess-e2b` | 官方 E2B 沙箱后端 | 证明“沙箱 = 另一组 fs／subprocess 后端”是官方认可的模型 | 绑定 E2B 云服务 |
| `dsh-api-workspace-files` | 原生文件 Remote：read（按行分页）、readBytes（字节窗口）、stat、list、search（rg）、changes（变更流）；默认单页 2MiB、整文件 32MiB、目录 2000 项 | 原生侧栏、文件预览、文件引用都经它；脚本也能通过同一 Remote 调用 | 内部经 `ctx.fs`／`ctx.subprocess`；后端不支持 watch 时 changes 不可用 |
| `dsh-client-ui-sidebar-files`、`dsh-client-ui-sidebar-terminal` | 原生右侧栏文件树（逐层懒加载、每个展开节点订阅 changes、搜索栏、排除规则）和终端 tab | **原生体验本身**；只要数据面按会话路由，本地和远程完全一致 | 没有 Git 面板 |
| `dsh-client-ui-slots` | 官方 UI 扩展点：slot、Component Factory、store | Agent Studio 的环境、Git 等面板应注册在这里，替代压缩包投影 | — |
| `dsh-better-sidebar` 0.33.0 | 社区侧栏：文件树（readdir 加目录缓存）、`fs.watch` 失效、rg／fd 搜索、完整 Git、sidechat 等 | 功能丰富，可作为交互参考 | 宿主侧直接用 Node `fs`、`fs.watch`、本机 spawn git／rg，天然只认中央本机；要远程必须整套接管 |
| `dsh-remote` 1.5.0 | 社区 SSH 多主机工作区 | 网络手法值得借鉴：每个身份一条常驻 ssh2 连接、SFTP 会话复用、15 秒 keepalive、搜索有界流水线、断链自愈 | 架构是“本地镜像 + 同步”，Agent 用自定义 `rw_*` 远程工具而非原生工具；远程外部改动不能推送；与“原生一致、不镜像”冲突 |

## 5. 推荐架构：一个按会话路由的数据面

```text
浏览器／手机 App
  原生会话 · 原生文件树／预览／搜索 · 原生终端 · Agent Studio 面板（环境、Git，经 UI slots）
        │ dsh Remote（workspaceFiles、终端、Agent Studio API）
中央 dsh
  原生工具（fs／bash）· Claude／Codex 插件 · workspaceFiles · 终端控制器
        │ 只调用 ctx.fs ／ ctx.subprocess ／ sandbox
  Agent Studio 环境路由器（实现上述 seam）
    按会话 → 绑定 → 环境，O(1) 查表分派
    ├─ local 后端：官方 fs-local／subprocess-local
    ├─ host 后端：每主机一条常驻连接（复用或参照 dsh-ssh）
    └─ sandbox 后端：同一主机连接内进入容器
        │ 控制通道（RPC、事件推送）＋ 独立数据通道（大文件、进程流、终端）
主机 helper（常驻，host agent 模式）：fs、进程、PTY、inotify、git、rg、沙箱管理
```

### 5.1 为什么这样做

- **原生一致**：原生文件树、预览、搜索、终端、原生工具，以及 Claude／Codex 插件，都只认 `ctx.fs`／`ctx.subprocess`。路由器在这一层把会话映射到环境后，所有消费方不改一行就是正确的环境，不存在“侧栏看本机、Agent 写远端”的分裂。
- **一套代码三种环境**：本机、主机、沙箱只是不同后端，体验差异只剩延迟。
- **跟随上游**：官方接口按版本演进，比追压缩包里的内部函数稳定得多。

### 5.2 身份与安全检查下沉到连接层

- 连接建立时完整核验：主机身份、helper 摘要、绑定世代。
- 之后由 helper 心跳租期维持；环境世代变化（沙箱重建、主机重新注册）以事件形式推送，连接立即失效。
- 每次操作只比对“会话绑定的世代 = 当前连接世代”，内存 O(1)。
- 保留 v0.4 的硬约束：不回退本机、失联记 unknown 不重放、写操作带版本 CAS。

这一项去掉了第 3 节中每次操作的进程启动和 HTTPS 往返，是最大的单项提速。

### 5.3 官方 SSH 后端之外需要补的部分

| 缺口 | 补法 |
|---|---|
| 逐会话路由 | 路由器按会话选择后端实例；同一主机的多个会话共享一条连接 |
| watch | helper 用 inotify 监听已展开目录与打开的文件，合并去抖（约 100ms）后推送；上限可配，超限降级为该目录轮询并在界面标注 |
| 重连 | helper 常驻（不随 SSH 会话退出）；重连带上次事件序号，helper 补发或要求全量刷新；进程与 PTY 按原身份接回（复用 D08 恢复逻辑），不重放 |
| 自动配置 | 注册主机时自动上传并校验 helper 与 rg 等依赖，见[系统架构](03-system-architecture.md)第 9 节与 FR-02 |
| Web 界面的主机路径假设 | 逐个找出仍直接访问中央文件系统的界面入口；能经 Remote 的改走 Remote，不能的在远程环境禁用并标注，必要时向上游提交修复 |

## 6. 网络优化清单

| 手段 | 作用 |
|---|---|
| 每主机一条常驻多路复用连接，打开会话时预热 | 消除每次操作的建连和认证；Tailscale 下优先直连路径 |
| 控制通道与数据通道分离（官方 dsh-ssh 的做法） | 大文件、diff、终端洪泛输出不阻塞展开目录、保存这类交互请求 |
| 交互优先级队列 | 交互类请求（展开、打开、保存、按键）插队；搜索、上传、大 diff 走后台通道并可取消 |
| 合并请求 | 一次往返列出多个目录（恢复展开状态时）；stat 和内容一次返回；保存返回新版本，免去回读 |
| 条件读取 | 客户端带上已知版本，未变化时只回“未修改”，不传内容 |
| 先显示缓存再校验 | 目录和文件先显示缓存并标注“正在刷新”，校验后再替换；watch 推送使缓存失效 |
| 预取 | 展开目录时预取下一层首屏；打开文件时预取同目录的 Git 状态 |
| 压缩 | 大于阈值（如 16KiB）的文本内容和 diff 压缩传输 |
| 流式与分页 | 大文件按字节窗口分页；搜索结果边扫边回；终端输出按约 16ms 一帧推送，输入立即发送 |
| helper 内建 Git、rg | 结构化 RPC 直接返回结果，不再每次远端冷启动 Python 脚本 |
| 有界并发流水线 | 高时延链路上多请求并行在途（参照 dsh-remote 的 SFTP 流水线），但限制在途数量，避免拥塞 |

## 7. 一致性与缓存

- **版本**：每个文件有强版本（helper 计算，取代 v0.4 用 mtime 做中央映射的做法）。保存用 CAS，冲突时保留草稿并提示，沿用 v0.4 已验证的语义。
- **缓存键**：（环境、世代、路径、版本）。世代变化时整体失效，避免旧沙箱内容冒充新沙箱。
- **监听语义**：推送的是“失效通知”，不是内容；客户端收到后按需重新读取。断线期间的变化在重连时补发或全量刷新，界面明确显示“变化未知，正在刷新”。
- **外部写入**：Agent、终端、Claude／Codex 直接写盘的改动经 inotify 推送；对受管保存与外部写入的竞争边界，沿用 v0.4 的披露（NF-08、SC-12）。

## 8. Git、搜索、终端

- **Git 面板**：原生没有，改由 Agent Studio 经 UI slots 提供（可参考 better-sidebar 的交互）。数据由 helper 的结构化 Git RPC 提供，在目标环境执行：
  - 读：status、diff、日志、分支；
  - 写：stage、unstage、commit、切换分支、push。push 凭据由环境档案按引用注入。
  - 禁用 hooks 与凭据交互等安全设置沿用 v0.4，可在档案里放开。
- **搜索**：helper 和沙箱镜像自带 rg，原生 workspaceFiles 的 search 经路由器在目标环境执行，结果流式返回；遵守 `.gitignore` 和排除规则。
- **终端**：沿用原生终端 tab 与 PTY 契约；输出改为推送，取消 100ms 轮询；断线后按原 PTY 身份接回。

## 9. 自动化

“易于自动化”指：界面能做的事，脚本和 Agent 都能用同一接口做，并且能在 CI 里稳定测试。

- **同一接口**：侧栏的所有操作都是 dsh Remote 方法（原生 workspaceFiles 与 Agent Studio 的环境、Git API），浏览器、手机、脚本、测试共用一套接口，没有界面专用后门。
- **命令行与 MCP**：提供 `agent-studio` 命令行，并把环境管理（注册主机、创建沙箱、打开会话、执行命令、读写文件）暴露为 MCP 工具。外部 Agent 和定时任务都可以驱动。
- **可重复的测试环境**：CI 里用 2 个运行 sshd 的容器模拟主机。用 `tc netem` 注入 0／30／100／200ms 往返时延，跑第 2 节的操作预算，记录 p50 和 p95；超出预算或比基线退化即失败。
- **契约测试**：同一套用例对 local、host、sandbox 三种后端各跑一遍，验证行为一致（同一文件同名不同字节、CAS 冲突、监听推送、断线重连）。

## 10. 实施顺序

| 步骤 | 内容 | 对应任务 |
|---|---|---|
| 1 | 在 CI 搭好多主机加延迟注入的基准环境，先测出 v0.4 的基线数字 | V-001、V-002 |
| 2 | 环境路由器原型：实现 `ctx.fs`／`ctx.subprocess`，host 后端先复用官方 dsh-ssh 或其传输设计；验证原生文件树、预览、搜索、终端在远程会话下可用 | V-003 |
| 3 | 身份检查下沉到连接层，删除每次操作的 broker 调用 | V-102 |
| 4 | helper 补齐 inotify 推送、结构化 Git、rg、重连 | V-103、V-107 |
| 5 | 经 UI slots 提供 Git 面板和环境面板，退出压缩包投影补丁 | V-104 |
| 6 | sandbox 后端：在主机连接内进入容器，复用同一套 fs／进程实现 | V-201 |

## 11. 风险与待验证

- **逐会话选择 seam 实例**：v0.4 已在 Agent realm 为终端注入绑定的 subprocess provider，说明可行；但要逐一确认原生 workspaceFiles、文件资源、Claude／Codex 插件都从会话 realm 而不是根 realm 取服务。这是第 10 节步骤 2 的首要检查项。
- **官方 SSH 后端的成熟度**：dsh-ssh 系列在 0.2.2-rc.5 有发布，但官方声明不重连、不 watch。直接采用还是只借鉴其传输设计，在步骤 2 中按实测决定。
- **Web 界面残留的主机路径假设**：需要逐个排查，部分可能要向上游提交修复。
- **inotify 上限**：大仓库可能耗尽 `max_user_watches`。只监听已展开的目录和打开的文件，并允许 host agent 在注册时调整内核参数。

返回[系统架构](03-system-architecture.md)。
