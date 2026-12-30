# 集成方案

版本：v0.5；日期：2026-11-28。外部包与项目事实来自 2026-11-28 对 npm 发布包和公开文档的只读核对，采用前须按实际版本复核。v0.4 集成方案见[归档](../archive/v0.4/docs/04-integration-plan.md)。

## 1. 集成原则

1. **官方扩展点优先**：`ctx.fs`／`ctx.subprocess`／沙箱 seam、Remote 接口、UI slots。
2. **生态插件其次**：会话后端、移动端访问等已有成熟插件的，先复用，再按需补丁。
3. **修改 dsh 最后**：只在扩展点不够时修改，改动尽量提交上游；本仓库记录每处改动及原因。
4. **不追压缩包内部函数**：v0.4 的哈希锁定投影补丁逐步退出（见第 9 节）。

## 2. dsh 版本与接口

项目验证基线锁定 [dsh `0.4.0-rc.1`](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1)、同版 SSH 依赖和可选 Better Sidebar `0.37.0`，以[依赖锁](../scripts/ci/deps.lock.json)和 `scripts/ci/setup-deps.sh` 为准。这是候选版，不是 `0.4.0` 正式版，不跟随 `latest` 或 `next` 浮动。安装仅更新仓库内 `.deps`，不替换全局宿主。

- Web：从官方 token 插件的 `webserver/entry-url` 获取同源登录入口；仅引导脚本、二进制、注册回调和反向 WS 使用各自的机器凭据，不要求浏览器 Cookie。面板、RPC 和侧栏仍限 owner。关联服务键遵循 Cordis 冒号记法（`connection:authentication`、`remote:session`）。
- 会话：SSH 投影先安装 `sessionData`。0.4 的 `dsh-api-workspace-files` 将 `WorkspaceFileScope` 改为 `roots: [{ host, rootDir }]` 且全部 6 个 RPC 改收绝对路径 `location: { path, hostId? }`；对活会话仍以 `sessionId` 取不可变会话目录，再按路由器将 `roots` 与 `location.path` 翻译到目标执行端，冷会话从 `stat().header.cwd` 恢复。工作区面板同时覆盖 `conversation.session.panel.environment.row` 下的受管目录行，避免经 Edit workspace 暴露中央空锚点。
- 模型目录：Agent Studio 的远程/沙箱直驱（`studio:claude-code`、`studio:codex`、`studio:agy`、`studio:opencode` 及 M8 `studio:harness`）经原生 `DshLlmBridgeAdapter` → Go Host Daemon 驱动，不依赖社区会话插件（`dsh-plugin-claude` / `dsh-plugin-codex-app-server` 均未发布 0.4 兼容版本，已从依赖锁移除）。[回归](../scripts/deploy/session-plugins.test.mjs)通过隔离的内建测试夹具插件与真实 `models/catalog` 验证模型注册与 `ctx.subprocess` 透明路由。
- 命令目录：标准预设不再提供 `working_directory`。原生 shell 的 `workdir` 仅对本条命令生效。在已绑定的 Studio 会话里，[插件入口](../packages/dsh-agent-studio/cli/command-workdir.mjs)在启动任务前按当前工作区和执行端目录校验这个参数；不是对裸机 shell 的隔离承诺。
- 升级验收：`session/modelCatalog` 已迁到 `models/catalog`；命令目录要验证子目录、下一条恢复与项目外拒绝；Better Sidebar 的 Markdown 用 `Edit` 模式标签，不是按钮。人审迁移跟踪 [#97](https://github.com/huaer-ai/agent-studio/issues/97)，切换版本见[升级与回滚](12-upgrade-and-rollback.md)。

| 用途 | 官方包 | 用法 |
|---|---|---|
| 文件 seam | `dsh-fs`（契约）、`dsh-fs-local`、`dsh-fs-sandbox`、`dsh-fs-ssh`、`dsh-fs-e2b` | 路由器实现 `ctx.fs` 契约；本机环境委托 fs-local |
| 进程 seam | `dsh-subprocess`、`dsh-subprocess-local`、`dsh-subprocess-ssh`、`dsh-subprocess-e2b` | 路由器实现 `ctx.subprocess`；会话后端插件经它启动 CLI |
| SSH 传输 | `dsh-ssh`（OpenSSH 连接复用、管理 RPC、每流独立通道加 TLS PSK、心跳租期） | 主机连接的首选实现或参考；官方说明不支持 watch、重连、自动配置远端 |
| 工作区 Remote | `dsh-api-workspace-files`（read、readBytes、stat、list、search、changes） | 原生侧栏和脚本共用；经路由器作用于目标环境 |
| 原生侧栏 | `dsh-client-ui-sidebar-files`、`dsh-client-ui-sidebar-terminal` | 直接沿用 |
| UI 扩展 | `dsh-client-ui-slots` | Agent Studio 的 Git、环境、管理面板注册于此 |
| 其他 | `dsh-mcp-client`、`dsh-skill`、`dsh-user-approval`、`dsh-credentials` | 档案下发、审批、凭据 |

**升级流程**：dsh 发新版时，跑契约测试与 CI，然后更新兼容记录；不要求永久停留在某个版本。构建与测试所对的 dsh SDK 版本固定在 [deps.lock.json](../scripts/ci/deps.lock.json)，由 `scripts/ci/setup-deps.sh` 安装，CI 的依赖缓存以它为键；升级它之前要读那个版本的变更。v0.4 的来源核对工具与带哈希的来源锁（用来保证投影补丁只改它认得的字节）已随投影补丁一起退出。

## 3. 会话后端

| 后端 | 复用对象 | 已知事实 | 需要的适配 |
|---|---|---|---|
| Claude Code | [dsh-plugin-claude](https://www.npmjs.com/package/dsh-plugin-claude)，备选 [relay-dsh-plugin-claude](https://www.npmjs.com/package/relay-dsh-plugin-claude) | 经 Claude Agent SDK 运行 Claude Code，作为 dsh 模型提供方；每会话一个常驻进程；工具镜像为 dsh 卡片；`canUseTool` 转审批卡；`AskUserQuestion` 转提问卡；replayState 恢复；`interrupt()` 中断；进程由 dsh subprocess 服务管理 | 关闭 `inheritCredentials`；可执行文件改由配置或环境层解析，不检查中央本机路径；cwd 使用绑定根目录 |
| Codex | [dsh-plugin-codex-app-server](https://www.npmjs.com/package/dsh-plugin-codex-app-server)，备选 [relay-dsh-plugin-codex](https://www.npmjs.com/package/relay-dsh-plugin-codex) | 经 `codex app-server` 作为模型提供方；`thread/start/resume/fork`；命令和文件审批转 dsh 审批卡；`requestUserInput` 转提问卡；MCP elicitation；`turn/interrupt` | 同上；Codex 的配置目录指向环境的专用 CLI HOME |
| dsh 原生 Agent | dsh 自带 | 工具经 `ctx.fs`／`ctx.subprocess` | 无，路由器生效即可 |
| ACP 兜底 | [claude-agent-acp](https://www.npmjs.com/package/@agentclientprotocol/claude-agent-acp)、[codex-acp](https://www.npmjs.com/package/@agentclientprotocol/codex-acp) 加 Agent Studio ACP 客户端 | v0.4 客户端限 180 秒、单轮、1MiB 输出，`mcpServers` 为空 | 放开这些限制并改为主对话框后端；仅在生态插件不可用时启用 |

插件适配优先通过配置和路由器完成；需要改插件代码时，先尝试提交上游，否则以最小补丁 fork，并在本仓库记录版本与差异。

## 4. 模型端点配置

用户只使用兼容的模型端点，不使用官方订阅登录。档案中的每个端点定义接口地址、凭据引用、模型名映射和协议类型，并按 CLI 生成配置：

| 目标 | 配置方式 |
|---|---|
| Claude Code | 环境变量与设置文件：兼容 Anthropic 协议的接口地址、认证令牌、默认模型与各档模型名 |
| Codex | 配置文件中的自定义 model provider：名称、接口地址、读取 key 的环境变量名、wire 协议、默认模型 |
| dsh 原生 Agent | dsh 模型 provider 配置，凭据经 dsh 凭据服务按引用解析 |

具体字段名以各 CLI 当前文档为准，接入时以实测为准。凭据值只在中央凭据库，下发时注入目标进程环境，不写入环境内的明文配置文件。

## 5. 主机接入

- **SSH 模式**：使用部署方的 OpenSSH 别名或 Tailscale 主机名；主机密钥严格校验；`BatchMode`；禁止认证代理转发。
- **传输底座（已定）**：直接采用官方 `dsh-ssh`、`dsh-fs-ssh`、`dsh-subprocess-ssh`。每个环境根目录一个独立 Cordis 上下文，得到现成的 `ctx.fs`／`ctx.subprocess`，交给路由器（[ssh-host.mjs](../packages/dsh-agent-studio/hosts/ssh-host.mjs)）。
- **helper 部署**：helper 是官方 `@deepseek-ai/dsh-ssh` 包自带的 Node 入口，与中央同版本。
  - 默认从中央上传同版本的安装树：主机不需要访问 npm，先解压到临时目录再改名就位；
  - 也可选择让主机自己从 npm 安装；
  - 两种方式都要求主机上 helper 入口的 sha256 等于中央同版本副本，否则拒绝；
  - 注册时同时记录主机身份（machine-id 与主机名的摘要）、Node 版本与可用的 rg、git；
  - 主机要求：POSIX、Node 22 以上、`sha256sum`、`tar`。
- **host agent 模式**：同一 helper 以用户级服务常驻，负责心跳、资源上报、Docker 沙箱管理，并保证中央断线时进程继续运行。

## 6. 沙箱 provider

| provider | 实现 | 状态 |
|---|---|---|
| `sandbox-docker` | host agent 调用主机 Docker；每个沙箱一个容器加一个数据卷；容器标签记录 environment_id 与世代；可选 rootless Docker 或 gVisor 运行时；网络策略按档案设置 | 首期 |
| `sandbox-coder` | 复用 v0.4 归档的 Coder broker 思路与[模板](../archive/v0.4/infra/coder-fresh/template/main.tf) | 可选，后续 |
| Kubernetes、VM、云沙箱 | 新 provider 插件 | 后续 |

沙箱内的文件与进程访问复用主机连接：helper 在容器内执行，或经 Docker exec 进入容器。这样 fs 与进程语义与主机模式一致。

## 7. 移动端与入口

- **客户端**：[DSH Go](https://www.besthub.dev/articles/run-deepseek-harness-on-android-dsh-go-lets-you-remote-control-desktop-ai-agents-a69225f753e3)，社区非官方 Android 客户端（AGPL-3.0）。
  - 连接方式：SSH（默认执行 `dsh web`），或第三方加密中继；
  - 能回应工具审批和提问，显示原生工具卡，可在多主机间切换；
  - 文档未提推送通知；iOS 尚未公开发布。
- **入口**：Tailscale（SSH 路线直接用 Tailscale 主机名），或 HTTPS 反向代理加 dsh 入口认证。需要验证 DSH Go 能否连接已运行的 Agent Studio profile（启动命令可配置）。
- **通知**：复用支持推送的 dsh 手机插件（如 [@kinocode/dsh-mobile](https://www.npmjs.com/package/@kinocode/dsh-mobile)），或接自建推送服务；事件来自 dsh 的审批、提问和会话结束事件。
- **兜底**：app 不能渲染的 Agent Studio 面板，提供浏览器入口。

## 8. 社区参考

| 项目 | 参考点 |
|---|---|
| [dsh-remote](https://www.npmjs.com/package/dsh-remote) | 每身份一条常驻 ssh2 连接、SFTP 会话复用、keepalive、搜索有界流水线、断链自愈；其“本地镜像 + 自定义远程工具”架构不采用 |
| [dsh-better-sidebar](https://www.npmjs.com/package/dsh-better-sidebar) | 会话右侧栏的文件树、Git、编辑器。其宿主侧直接用本机 fs 与 git，所以对主机工作区只看到空的锚点目录；本项目不改它，而是用插件为读工作区的接口注册精确路由，对主机工作区从主机回答，其余原样交还给它（见[设计评审记录](07-design-review.md)“Sidebar 在主机工作区上的桥接”） |
| [dsh-remote-local-plugin](https://www.npmjs.com/package/dsh-remote-local-plugin) | 用官方 UI slots 扩展会话与侧栏的方式；其“每台远端跑一套 dsh”的路线不采用 |

## 9. 退出 v0.4 投影补丁（已完成，2026-12-01）

v0.4 通过“唯一匹配投影”改写已安装 Sidebar 与 dsh 客户端的压缩包，并由一个预览启动器装配私有 profile。退出已经完成：

1. 路由器生效后，原生文件树、预览、搜索、终端直接作用于远程环境，不再接管 better-sidebar 的 `/sidebar/api`。
2. 主机、工作区、Git、文件、档案的面板经官方 UI slots 注册（见[设计评审记录](07-design-review.md)的管理面板一节）。
3. 投影器、预览启动器、各个被投影的侧栏模块及其界面测试、来源核对工具与来源锁都已删除，依赖里不再安装 Sidebar；SDK 版本改由 [deps.lock.json](../scripts/ci/deps.lock.json) 固定。它们仍在 git 历史里，需要时可从 `52cb449` 取回。
