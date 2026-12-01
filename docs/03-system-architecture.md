# 系统架构与边界

版本：v0.5；日期：2026-11-28。工作区数据面的细节见[工作区数据面设计](09-workspace-data-plane.md)；v0.4 架构见[归档](../archive/v0.4/docs/03-system-architecture.md)。

## 1. 总体结构

```text
浏览器／DSH Go 类 Android app
        │  Tailscale 或 HTTPS 反向代理（入口认证）
中央 dsh 宿主：全局会话与环境配置
  ├─ 会话层：原生会话；后端 = dsh 原生 Agent／Claude Code 插件／Codex 插件
  ├─ 工作区界面：原生文件树、预览、搜索、终端；Agent Studio 的 Git 与环境面板（UI slots）
  ├─ 管理面（Agent Studio 插件）：主机、环境、档案、自动化、审计
  └─ 环境层（Agent Studio 核心）
       ├─ provider 注册表：host、sandbox-docker，可扩展（Coder、K8s、VM、云沙箱）
       ├─ 清单、标签、生命周期作业、世代事件
       ├─ 环境档案：版本化、下发
       └─ 路由器：实现官方 ctx.fs／ctx.subprocess／沙箱 seam，按会话分派到环境
              │  每主机一条常驻连接：控制通道（RPC、事件）＋数据通道（文件、进程流、终端）
主机 helper（可常驻为 host agent）
  ├─ fs、进程、PTY、inotify、结构化 Git、rg
  ├─ host 环境：主机上的目录（不隔离）
  └─ sandbox 环境：Docker 容器（按档案装配：CLI、MCP、skills、模型端点、凭据引用）
```

## 2. 职责划分

| 组件 | 负责 | 不负责 |
|---|---|---|
| dsh 宿主 | 会话、消息流、工具卡、审批与提问卡、模型调用、插件加载、UI 框架、入口认证 | 远程文件与进程的具体实现 |
| 会话后端插件 | 原生 Agent，或 Claude Code、Codex 的进程管理与事件映射（复用生态插件） | 决定进程在哪台机器运行；这由路由器决定 |
| Agent Studio 环境层 | provider、清单、生命周期、档案、绑定、路由、连接、重连、审计 | 会话 UI；不复制 dsh 已有的能力 |
| Agent Studio 管理面 | 主机、环境、档案、自动化的界面与 Remote 接口、命令行、MCP 工具 | 会话管理（沿用原生） |
| helper | 在主机上执行 fs、进程、PTY、监听、Git、搜索；管理沙箱容器；心跳 | 认证主体、授权决策 |

## 3. 核心对象与身份

| 对象 | 关键字段 | 说明 |
|---|---|---|
| Host | host_id、连接方式（SSH 别名／host agent）、标签、主机身份（主机密钥指纹）、helper 版本、资源 | 一台注册的机器 |
| Provider | provider_id、类型、版本、能力清单 | 环境的提供方式 |
| Environment | environment_id、kind（`local`／`host`／`sandbox`）、host_id、provider_id、根目录、**世代**、档案版本、隔离级别 | 会话执行的目标；世代在重建、重新注册时递增 |
| Profile | profile_id、版本、内容摘要 | 环境档案，不可变版本 |
| Binding | binding_id、版本、environment_id、世代、项目根、档案版本 | 会话的执行身份 |
| Session | 原生 dsh 会话 ID、binding、后端类型 | 与绑定一一对应；换环境开新会话 |
| Operation | operation_id、请求摘要、远端进程身份（PID、启动时间）、结果 | 副作用操作的去重与恢复依据 |

### 环境生命周期状态

`creating` → `starting` → `ready` → `stopping` → `stopped` → `destroying` → `destroyed`；任一步可进入 `failed` 或 `unknown`。`ready` 才允许派发；`unknown` 不自动重试。

### 世代与绑定

- 同世代内的短暂断线、停止后启动，绑定保持有效。断线期间暂停派发；恢复后先核验连接身份。
- 重建、重新注册、根目录或档案变化会递增世代。旧绑定变为只读，旧审批和句柄失效；继续工作需在新世代上开新会话。
- provider 之外的变化（如手工删除容器）由心跳或清单刷新检测，按世代变化处理。

## 4. 路由不变式

1. 会话通过绑定解析环境，不根据 cwd、路径形状或模型参数选择环境。
2. 每个 fs、进程、PTY 调用都携带会话身份；路由器按“会话 → 绑定 → 环境 → 连接”分派，并比对连接世代与绑定世代。
3. 环境不可用、绑定失效或世代不符时拒绝，**不回退中央本机**。
4. 子任务与后台任务继承主会话的绑定；需要另一个环境时从对应会话发起。
5. 结果未知的副作用保持 unknown，不换 ID 重跑；重复请求只能关联既有结果。
6. 本机打开器、URL scheme 等中央机器专属入口在远程环境中禁用。

## 5. Provider 契约

| 方法组 | 内容 |
|---|---|
| 发现 | 列出可管理的目标、模板或镜像，带标签、健康、资源、世代 |
| 生命周期 | `create`、`start`、`stop`、`destroy`、`rebuild`，返回作业 ID；作业可轮询、可订阅；丢响应时结果为 unknown |
| 连接 | 为环境返回一组 fs、subprocess、沙箱后端实例（复用主机连接） |
| 装配 | 接收档案版本，在环境内落地配置；返回装配摘要用于核验 |
| 事件 | 推送世代变化、健康变化、外部删除 |

首期实现 `host` 与 `sandbox-docker`。后续 provider 可独立发布为插件；Coder provider 可复用 v0.4 的 Coder 代码（[coder_broker.py](../packages/dsh-agent-studio/adapters/coder_broker.py)、[Coder 模板](../infra/coder-fresh/template/main.tf)）。

## 6. 工作区数据面

- 原生文件树、预览、搜索、终端、原生工具、Claude／Codex 插件只调用官方 `ctx.fs`／`ctx.subprocess`；路由器实现这些 seam，所以一套代码覆盖本机、主机和沙箱。
- 身份核验在连接层完成（建连核验、心跳租期、世代事件），每次操作只做 O(1) 世代比对。
- helper 提供 inotify 推送、结构化 Git、rg、条件读取、压缩；控制通道与数据通道分离，交互请求优先。
- 不做本地镜像加同步。

时延预算、网络优化与缓存一致性见[工作区数据面设计](09-workspace-data-plane.md)。

## 7. 会话后端

| 后端 | 实现 | 说明 |
|---|---|---|
| dsh 原生 Agent | dsh 自带 Agent 循环与工具 | 工具经路由器在目标环境执行 |
| Claude Code | 复用生态插件（经 Claude Agent SDK 驱动 Claude Code 进程） | 进程经路由器在目标环境启动 |
| Codex | 复用生态插件（经 `codex app-server` 驱动 Codex） | 同上 |
| 兜底 | 官方 ACP 适配器，加改造后的 Agent Studio ACP 客户端 | 生态插件不可用时启用，同样进入主对话框 |

所有交互都落在 dsh 原生会话原语上（消息流、工具卡、审批卡、提问卡、中断、恢复），不另做侧栏任务面板。这样浏览器和手机 app 都能原生呈现。必须满足的条件：

- 任务时长以小时计；同一 CLI 会话支持多轮追问；
- 输出持久化并分页；
- MCP 按档案下发；
- 插件不得继承中央完整环境变量，凭据只按档案注入。

## 8. 环境档案

| 字段 | 内容 |
|---|---|
| 基础 | 沙箱：镜像、资源、网络策略、初始化脚本；主机：工作目录约定 |
| CLI | 允许的后端及版本、默认审批模式 |
| 模型端点 | 每个端点：接口地址、凭据引用、模型名映射、协议类型；可被多个 CLI 和 dsh 原生模型复用 |
| MCP、skills、插件 | 定义、来源与版本、适用后端 |
| 凭据引用 | API key、Git 凭据等的引用；值只在中央凭据库 |

- **下发**：按各 CLI 的原生配置格式写入环境的专用 CLI HOME，不改动主机用户自己的配置目录。
- **版本**：档案版本不可变，只影响新建的沙箱和新会话。
- **声明式**：档案可用 YAML／JSON 文件导入导出，并纳入版本管理。

## 9. 管理面与自动化

- **dsh Remote 方法**：主机、环境、档案、作业、自动化规则、审计的增删改查与动作。浏览器面板、命令行、MCP 工具都调用这同一组方法。
- **自动化规则**：空闲 TTL 停止、按档案批量创建或重建、过期清理（销毁需确认，保留策略可配）、定时任务。
- **授权与审计**：Agent 经 MCP 调用管理动作时，与用户在界面操作受同一套授权和审计约束；破坏性动作需要显式确认。

## 10. 连接、断线与恢复

- 每台主机一条常驻多路复用连接，打开会话时预热；心跳租期到期视为断线。
- helper 常驻：中央断线时远端进程继续运行，PTY 输出缓存在有界环形缓冲区中。
- 重连时带上次事件序号：helper 补发事件，或要求客户端全量刷新；进程和 PTY 按原身份（helper 会话、进程 ID、PID、启动时间）接回，不重发命令、输入或审批。v0.4 的恢复逻辑在此复用（[task-recovery.mjs](../packages/dsh-agent-studio/task-recovery.mjs)）。
- 副作用请求的去重沿用 v0.4 规则：主体、绑定、世代作用域；参数摘要；执行前原子登记；结果可查；日志保留期；无法证明未执行时保持 unknown。

## 11. 时限

| 项 | 默认 | 可配置 |
|---|---|---|
| 连接建立 | 15 秒 | 是 |
| 心跳租期 | 30 秒 | 是 |
| 交互请求（list、read、stat、save） | 10 秒 | 是 |
| 会话后端任务 | 无硬上限，空闲提醒 | 是，按档案 |
| 审批与提问 | 等待用户，不自动通过；会话可设置提醒与过期 | 是 |
| 断线后进程保留 | 24 小时 | 是，按档案 |

## 12. 状态与数据位置

| 数据 | 位置 |
|---|---|
| 会话、消息、原生日志 | 中央 dsh 会话存储 |
| 主机、环境、档案、绑定、作业、操作记录、审计 | 中央 Agent Studio 状态库（SQLite，向前迁移） |
| 凭据值 | 中央凭据库，0600；状态库与日志只存引用 |
| 项目代码 | 只在环境中（主机目录或容器卷）；中央不保存副本 |
| 环境内 CLI 配置 | 环境的专用 CLI HOME，由档案下发 |

## 13. 安全边界

- **入口**：dsh 入口必须认证；经 Tailscale 或 HTTPS 反向代理访问，不直接暴露公网。
- **凭据**：
  - 主机 SSH 私钥只在中央，Agent 和环境内进程看不到；
  - 档案凭据按引用注入目标进程；
  - 不继承中央环境变量；
  - 凭据不进日志和模型上下文。
- **隔离**：
  - `host` 环境与主机用户同权限，界面明确标注“不隔离”，只用于可信项目；
  - `sandbox` 用容器隔离，可选 rootless 或 gVisor 等运行时；普通容器共享内核，不宣称等同 VM。
- **helper**：
  - 摘要校验后才启用；
  - 控制通道之外的数据流使用独立通道，避免程序输出伪造控制回复；
  - 连接释放与心跳到期时清理托管进程（断线保留策略除外）。

## 14. 从 v0.4 代码的演进

| v0.4 模块 | v0.5 去向 |
|---|---|
| [store.mjs](../packages/dsh-agent-studio/store.mjs)、[bindings.mjs](../packages/dsh-agent-studio/bindings.mjs) | 保留；增加 Host、Provider、Profile、作业表 |
| [bound-provider.mjs](../packages/dsh-agent-studio/adapters/bound-provider.mjs)、host-files、bound-reads、bound-watch | 语义保留，重构为路由器；去掉每次操作的 broker 身份复查、远端 Python 读 worker 和 2.5 秒轮询 |
| [helper-channel.mjs](../packages/dsh-agent-studio/adapters/helper-channel.mjs)、helper 扩展 | 演进为常驻 helper：推送、Git、rg、重连 |
| [local-provider.mjs](../packages/dsh-agent-studio/adapters/local-provider.mjs) | `local` 环境；可切换为官方 fs-local／subprocess-local |
| [model-session.mjs](../packages/dsh-agent-studio/model-session.mjs) | dsh 原生 Agent 后端的模型端点接入 |
| [acp-session.mjs](../packages/dsh-agent-studio/acp-session.mjs) | ACP 兜底路径；放开时长、轮次、输出与 MCP 限制，改为主对话框后端 |
| [environment-manager.mjs](../packages/dsh-agent-studio/environment-manager.mjs)、Coder broker | 抽象为 provider 契约；Coder 成为可选 provider |
| [task-recovery.mjs](../packages/dsh-agent-studio/task-recovery.mjs) | 断线重连的进程与 PTY 接回 |
| 压缩包投影（sidebar-projection.mjs、预览启动器、被投影的 `*-sidebar.mjs`） | 已退出并删除（2026-12-01），改用官方 UI slots；见[集成方案](04-integration-plan.md)第 9 节 |
