# 系统内核：android

> **由 `kernel.yaml` 生成（内核元模型 v2），不要手改。** 改内核就改 `kernel.yaml`，再运行 `python3 .kernel-map/bin/kernel_model.py render --write`。
> **状态：** 已确认 · 2026-12-31 · 元素 35 · 待决问题 0 · 未经人确认 0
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

纯原生 Android 瘦客户端（Kotlin + Jetpack Compose Material 3，按 Q22 引入）：不内置本地执行引擎、不落盘上游模型/Git/MCP 密文，直接经已鉴权 /agent-studio-rpc/*、/agent-studio-events SSE 与域隔离预览 WebView 连接用户自有中央控制面，提供扫码配对与多控制台 Keystore 加密仓、常驻前台 SSE 通知栏一键幂等审批 + 生物识别门禁、四视图原生工作台（收件箱/看板/Muse 语音图文多模态助手/工作区 Diff·终端·端口预览）。

**刻意不做（边界）：** 不在手机内置 PRoot/Node/Docker 执行引擎，也不把上游模型/Git/MCP/代理真密文落盘到手机；不经第三方中继服务器转发凭据或审批指令，不依赖 Google Play Services（ZXing 本地离线扫码）；不在通知或日志回显明文 Token/API Key，不跳过确定性 op_id 幂等与生物识别门禁

### 核心场景（用户旅程）

- **S1 扫码/深链配对与多控制台 Keystore 接入**（owner）：`pairConsole` ⇒ 非法协议/缺 Token 立拒，凭据仅存 AES256-GCM Keystore 且 Cookie 严格按 origin 隔离
- **S2 常驻 SSE 通知栏一键审批与生物识别门禁**（owner）：`syncSseStream` → `decideApproval` ⇒ 通知零密文、重复点击幂等、断线自动退避重连
- **S3 移动任务看板、语音图文助手对话与工作区巡检**（owner）：`manageWorkTask` → `sendChatPrompt` → `inspectWorkspace` ⇒ 全链路直连中央控制面且零上游密文落盘，401 自动单次重握并严格按 origin 隔离 Cookie

## 2. 名词：系统是什么

### K1 术语

_（无）_

### K2 值类型

| 值类型 | 语义 | 说明 | 锚点 |
| --- | --- | --- | --- |
| `MainTabKind` | enum（INBOX / TASKS / ASSISTANT / WORKSPACES） | 底部四视图导航枚举 | `app/src/main/java/ai/agentstudio/android/ui/StudioRootScreen.kt::MainTab` |

### K2 对象

| 对象 | 属性（键加粗） | 模块 | 持久化 | 锚点 |
| --- | --- | --- | --- | --- |
| `ConsoleProfile` | **id: string** [immutable] · owner_id: string [immutable] · name: string · origin: string · token: string · sse_state: SseConnectionMachine | android_data | 是 | `app/src/main/java/ai/agentstudio/android/data/ConsoleStore.kt::ConsoleProfile` |
| `PendingApproval` | **id: string** [immutable] · run_id: string [immutable] · op_id: string · decided: bool | android_api | 否 | `app/src/main/java/ai/agentstudio/android/data/StudioModels.kt::PendingApprovalDto` |
| `MobileWorkspaceView` | **id: string** [immutable] · tab: MainTabKind | android_api | 否 | `app/src/main/java/ai/agentstudio/android/data/StudioModels.kt::WorkspaceDto` |

### K2 关系

| 关系 | 方向 | 基数 | 经由 | 删除时 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `console_approval` | PendingApproval → ConsoleProfile | n:1 | run_id | — | 待审批项归属当前激活的控制面配对档案 |

### K3 边界

| 模块 | 层 | 负责 | 路径 | 可以依赖（白名单） |
| --- | --- | --- | --- | --- |
| `android_data` | 内核 | 移动端核心安全原语：配对解析、SHA-256 确定性 op_id 与脱敏、Keystore 主密钥自愈同步加密仓及禁重定向单飞重握域隔离 HTTP/SSE 传输（Q23/Q24） | `app/src/main/java/ai/agentstudio/android/data/PairingParser.kt`, `app/src/main/java/ai/agentstudio/android/data/ConsoleStore.kt`, `app/src/main/java/ai/agentstudio/android/data/ApprovalOpId.kt`, `app/src/main/java/ai/agentstudio/android/data/StudioRpcClient.kt` | （不依赖任何模块） |
| `android_api` | 树枝 | 随服务端演进的业务线 DTO 与仓库调用封装（Q23 由 android_data 下沉至 branch） | `app/src/main/java/ai/agentstudio/android/data/StudioModels.kt`, `app/src/main/java/ai/agentstudio/android/data/StudioRepository.kt` | android_data |
| `android_util` | 树枝 | 生物识别门禁、多模态图片压缩编码、OTA 验签与 Material 3 主题令牌 | `app/src/main/java/ai/agentstudio/android/util/`, `app/src/main/java/ai/agentstudio/android/ui/theme/` | android_data, android_api |
| `android_screens` | 树枝 | 配对/离线扫码、收件箱审批、看板任务、Muse 多模态聊天与工作区 Diff/终端/预览页面 | `app/src/main/java/ai/agentstudio/android/ui/pairing/`, `app/src/main/java/ai/agentstudio/android/ui/inbox/`, `app/src/main/java/ai/agentstudio/android/ui/tasks/`, `app/src/main/java/ai/agentstudio/android/ui/assistant/`, `app/src/main/java/ai/agentstudio/android/ui/workspaces/` | android_data, android_api, android_util |
| `android_shell` | 树枝 | Application 容器、MainActivity 深链入口、根导航框架与前台 SSE/通知栏审批服务 | `app/src/main/java/ai/agentstudio/android/StudioApp.kt`, `app/src/main/java/ai/agentstudio/android/MainActivity.kt`, `app/src/main/java/ai/agentstudio/android/ui/StudioRootScreen.kt`, `app/src/main/java/ai/agentstudio/android/service/` | android_data, android_api, android_util, android_screens |

## 3. 动词：系统怎么变

### K4 状态与迁移

**`SseConnectionMachine`**（`ConsoleProfile.sse_state`）：IDLE（未连接或服务未运行）；CONNECTING（握手与建连 SSE 中）；LIVE（SSE 实时长连在线）；RECONNECTING（断线指数退避重连中）；UNAUTHORIZED（认证失效需重新配对）。初始 IDLE；终止 —。状态只能在 `app/src/main/java/ai/agentstudio/android/service/StudioEventsService.kt`, `app/src/main/java/ai/agentstudio/android/StudioApp.kt` 里写入；其余迁移一律非法。锚点 `app/src/main/java/ai/agentstudio/android/StudioApp.kt::SseConnectionState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| IDLE → CONNECTING | `syncSseStream` | owner | — |
| CONNECTING → LIVE | `syncSseStream` | owner | — |
| CONNECTING → RECONNECTING | `syncSseStream` | owner | — |
| CONNECTING → UNAUTHORIZED | `syncSseStream` | owner | — |
| LIVE → RECONNECTING | `syncSseStream` | owner | — |
| LIVE → UNAUTHORIZED | `syncSseStream` | owner | — |
| LIVE → IDLE | `syncSseStream` | owner | — |
| RECONNECTING → CONNECTING | `syncSseStream` | owner | — |
| RECONNECTING → UNAUTHORIZED | `syncSseStream` | owner | — |
| RECONNECTING → IDLE | `syncSseStream` | owner | — |
| UNAUTHORIZED → CONNECTING | `syncSseStream` | owner | — |
| UNAUTHORIZED → IDLE | `syncSseStream` | owner | — |

### 动作

| 动作 | 做什么 | 作用于 | 效果 | 前置 | 调用 | 模块 | 锚点 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `pairConsole()` | 解析扫码/深链/粘贴输入并验证协议安全，握手验证后加密写入 Keystore 凭据仓 | ConsoleProfile | 创建 ConsoleProfile；改 ConsoleProfile.origin, ConsoleProfile.token | — | owner_rpc | android_data | `app/src/main/java/ai/agentstudio/android/data/PairingParser.kt::PairingParser` |
| `syncSseStream()` | 经前台服务订阅 /agent-studio-events，解析待审批快照并发出脱敏系统通知与退避重连 | ConsoleProfile, PendingApproval | SseConnectionMachine: IDLE→CONNECTING；SseConnectionMachine: CONNECTING→LIVE；SseConnectionMachine: CONNECTING→RECONNECTING；SseConnectionMachine: CONNECTING→UNAUTHORIZED；SseConnectionMachine: LIVE→RECONNECTING；SseConnectionMachine: LIVE→UNAUTHORIZED；SseConnectionMachine: LIVE→IDLE；SseConnectionMachine: RECONNECTING→CONNECTING；SseConnectionMachine: RECONNECTING→UNAUTHORIZED；SseConnectionMachine: RECONNECTING→IDLE；SseConnectionMachine: UNAUTHORIZED→CONNECTING；SseConnectionMachine: UNAUTHORIZED→IDLE | — | owner_rpc | android_shell | `app/src/main/java/ai/agentstudio/android/service/StudioEventsService.kt::StudioEventsService` |
| `decideApproval(op_id: string)` | 通过通知栏动作或生物识别门禁生成确定性 SHA-256 op_id 并调用中央 agent.approve | PendingApproval | 改 PendingApproval.op_id, PendingApproval.decided | — | owner_rpc | android_shell | `app/src/main/java/ai/agentstudio/android/service/ApprovalActionReceiver.kt::ApprovalActionReceiver` |
| `manageWorkTask()` | 创建、筛选、推进状态及查看 Multica 任务详情与评论 | ConsoleProfile | — | — | owner_rpc | android_api | `app/src/main/java/ai/agentstudio/android/data/StudioRepository.kt::StudioRepository` |
| `sendChatPrompt()` | 经 owner-only session.chat.* 桥接拉取历史、提交文字/语音转写与压缩图片并支持中止回合 | ConsoleProfile | — | — | owner_rpc | android_api | `app/src/main/java/ai/agentstudio/android/data/StudioRepository.kt::StudioRepository` |
| `inspectWorkspace()` | 经已鉴权 RPC 获取 Git 状态/Diff、执行受控终端命令并在 origin 锁定的 WebView 打开零打洞预览 | MobileWorkspaceView | — | — | owner_rpc | android_api | `app/src/main/java/ai/agentstudio/android/data/StudioRepository.kt::StudioRepository` |

### K5 规则

| 编号 | 类型 | 规则 | 约束 | 为什么 | 由什么强制 |
| --- | --- | --- | --- | --- | --- |
| I22 | 不变量 | 瘦客户端与域隔离：零本地执行引擎、零上游模型/Git/MCP 密文落盘；配对仅接受 http/https 且禁 userinfo；ScopedCookieJar 严格按 scheme+host+port 隔离会话 Cookie，禁用 30x 自动重定向并按 origin 以 Mutex+authEpoch 单飞执行冷启动与 401 重握单次重试（Q23/Q24） | ConsoleProfile.origin, MobileWorkspaceView.tab | 防止手机端泄露会话 Cookie、发生并发 401 刷新风暴或成为高危密钥与执行面扩张点 | `app/src/main/java/ai/agentstudio/android/data/PairingParser.kt::PairingParser`, `app/src/main/java/ai/agentstudio/android/data/StudioRpcClient.kt::ScopedCookieJar`, `app/src/main/java/ai/agentstudio/android/data/StudioRpcClient.kt::StudioRpcClient` |
| I23 | 不变量 | Keystore 加密凭据仓与通知零密文脱敏：访问令牌仅加密存于 Android Keystore AES256-GCM EncryptedSharedPreferences，损坏自愈同步清理 prefs 与 AndroidKeyStore 主密钥别名且状态 RMW 经 stateLock 串行化；URL 展示与前台 SSE 通知载荷强制脱敏，严禁泄露 Token/Bearer/API Key（Q23/Q24） | ConsoleProfile.token | 守住与 I17 同等级的移动锁屏零密文底线与本地静态凭据保护 | `app/src/main/java/ai/agentstudio/android/data/ConsoleStore.kt::ConsoleStore`, `app/src/main/java/ai/agentstudio/android/data/ApprovalOpId.kt::ApprovalOpId`, `app/src/main/java/ai/agentstudio/android/service/StudioEventsService.kt::StudioEventsService` |
| I24 | 不变量 | 确定性幂等审批与生物识别门禁：通知栏与应用内审批均使用基于 run_id/approval_id/decision 的 SHA-256 确定性 op_id 防重放，应用内审批在硬件支持时强制经 BiometricPrompt 验证 | PendingApproval.op_id | 消除通知栏误触/重试双批风险并保护高危审批决策 | `app/src/main/java/ai/agentstudio/android/data/ApprovalOpId.kt::ApprovalOpId`, `app/src/main/java/ai/agentstudio/android/util/BiometricGate.kt::BiometricGate`, `app/src/main/java/ai/agentstudio/android/service/ApprovalActionReceiver.kt::ApprovalActionReceiver` |

不变量由谁守住：改了它约束的数据的动作，都可能让它不成立。

| 不变量 | 可能破坏它的动作 | 怎么守住 |
| --- | --- | --- |
| I22 | pairConsole（创建 ConsoleProfile、写 ConsoleProfile.origin；例子 E39） | 这些动作都要调用 `PairingParser`, `ScopedCookieJar`, `StudioRpcClient`（检查器核对） |
| I23 | pairConsole（创建 ConsoleProfile、写 ConsoleProfile.token；例子 E39） | 这些动作都要调用 `ConsoleStore`, `ApprovalOpId`, `StudioEventsService`（检查器核对） |
| I24 | decideApproval（写 PendingApproval.op_id；例子 E40） | 这些动作都要调用 `ApprovalOpId`, `BiometricGate`, `ApprovalActionReceiver`（检查器核对） |

### K6 权限与归属

| 角色 | 类型 | 是谁 | 能触发的动作 |
| --- | --- | --- | --- |
| `owner` | human | 持有手机并经配对令牌与生物识别验证操作自有控制面的人类所有者 | pairConsole, syncSseStream, decideApproval, manageWorkTask, sendChatPrompt, inspectWorkspace |

| 对象 | 归属属性 | 租户属性 | 谁看得见 |
| --- | --- | --- | --- |
| `ConsoleProfile` | owner_id | — | owner |

### K7 一致性与并发

| 动作 | 原子 | 幂等键 | 并发控制 |
| --- | --- | --- | --- |
| `pairConsole` | 是 | natural | none |
| `syncSseStream` | 否 | natural | none |
| `decideApproval` | 是 | op_id | none |
| `manageWorkTask` | 否 | none | none |
| `sendChatPrompt` | 否 | none | none |
| `inspectWorkspace` | 否 | none | none |

### K8 失败语义

| 编号 | 动作 | 原因 | 系统行为 | 对象停在 | 用户看到 | 错误类型 |
| --- | --- | --- | --- | --- | --- | --- |
| F16 | pairConsole, manageWorkTask, sendChatPrompt, inspectWorkspace | rejected（owner_rpc）（违反 I22） | fail | SseConnectionMachine.UNAUTHORIZED | 非法配对链接 / 认证失败 / 控制台不可达 | — |
| F17 | syncSseStream, decideApproval | unavailable（owner_rpc）（违反 I24） | retry | SseConnectionMachine.RECONNECTING | SSE 自动重连 / 幂等审批结果提示 | — |

## 4. 承诺：对外承诺了什么（不可逆）

### K9 对外契约

| 契约 | 形式 | 暴露 | 唯一来源 | 兼容策略 | 谁在依赖 |
| --- | --- | --- | --- | --- | --- |
| `owner_events_in` | event · 入站（别人发来） | syncSseStream, decideApproval | `app/src/main/java/ai/agentstudio/android/service/StudioEventsService.kt` | 只增不改 | — |

### K10 外部依赖

| 依赖 | 用途 | 我们的假设 | 端口（只许在这里用） | 包 | 失效时 | 可替换 |
| --- | --- | --- | --- | --- | --- | --- |
| `owner_rpc` | 中央控制面 /agent-studio-rpc/* 与 session.chat.* owner-only RPC | GET /?token=... Cookie 握手 + JSON-RPC 200 信封 + 401 过期语义 | `app/src/main/java/ai/agentstudio/android/data/StudioRpcClient.kt` | — | F16, F17 | 困难 |

### K11 数据生命周期

| 对象 | 保留 | 删除 | 迁移 | 存量体检 |
| --- | --- | --- | --- | --- |
| `ConsoleProfile` | Keystore 加密保存直到用户手动移除控制台 | hard | — | — |

### K12 质量约束

| 编号 | 指标 | 阈值 | 约束谁 | 怎么测 |
| --- | --- | --- | --- | --- |
| N1 | JUnit 单元测试与 Debug APK 构建结果 | gradle testDebugUnitTest 与 assembleDebug 100% 通过 | 整个系统 | `app/src/test/java/ai/agentstudio/android/StudioRpcClientTest.kt`, `app/src/test/java/ai/agentstudio/android/ConsoleStoreTest.kt` |

## 5. 证据：怎么知道它是对的

### K13 验收例子（测试在 `app/src/test/java/`，测试名或注释里带编号）

**主场景用例**

- **E39** [S1] 给定用户扫码或粘贴 login.url / agentstudio://pair 深链（或非法 javascript:/带 userinfo URL），当 `pairConsole`，则合法输入解析出 origin 与 token 并脱敏展示；非法协议/userinfo/缺 token 立拒（I22, I23）。（验证 I22, I23）
- **E40** [S2] 给定同一待审批项多次点击允许/拒绝，且原始命令含 Bearer/sk-/token= 敏感串，当 `decideApproval`，则同一决策生成完全一致的确定性 op_id、不同决策隔离，通知文案抹除全部敏感串（I23, I24）。（验证 I23, I24）
- **E41** [S3] 给定并发 RPC 请求同时遇到 401 会话过期或冷启动未握手，或同一主机存在不同端口/协议的两个控制台，当 `inspectWorkspace`，则ScopedCookieJar 严格按 scheme+host+port 隔离 Cookie，按 origin 单飞执行一次重握避免刷新风暴并单次重试映射领域错误（I22）。（验证 I22）
- **E42** [S2] 给定已配对控制台开启 /agent-studio-events 实时 SSE 快照流，当 `syncSseStream`，则附带配对 origin 会话 Cookie 建立 SSE 订阅并接收待审批快照，断线自动退避重连（I22, I23）。（结束于 SseConnectionMachine.LIVE · 验证 I22, I23）
- **E43** [S3] 给定移动端在看板创建任务、推进状态并刷新列表，当 `manageWorkTask`，则通过已鉴权 /agent-studio-rpc/task.* 持久化并同步最新看板状态（I22）。（验证 I22）
- **E44** [S3] 给定移动端向助手会话发送语音转写文本与压缩图片并拉取历史记录，当 `sendChatPrompt`，则经 owner-only /agent-studio-rpc/session.chat.* 发送多模态内容并渲染历史消息（I22）。（验证 I22）

## 6. 肉体（可以整块重新生成）

只要满足以上各节，下面这些模块的内部实现由 AI 决定；验收看行为，不审实现：`android_api`（app/src/main/java/ai/agentstudio/android/data/StudioModels.kt, app/src/main/java/ai/agentstudio/android/data/StudioRepository.kt）、`android_util`（app/src/main/java/ai/agentstudio/android/util/, app/src/main/java/ai/agentstudio/android/ui/theme/）、`android_screens`（app/src/main/java/ai/agentstudio/android/ui/pairing/, app/src/main/java/ai/agentstudio/android/ui/inbox/, app/src/main/java/ai/agentstudio/android/ui/tasks/, app/src/main/java/ai/agentstudio/android/ui/assistant/, app/src/main/java/ai/agentstudio/android/ui/workspaces/）、`android_shell`（app/src/main/java/ai/agentstudio/android/StudioApp.kt, app/src/main/java/ai/agentstudio/android/MainActivity.kt, app/src/main/java/ai/agentstudio/android/ui/StudioRootScreen.kt, app/src/main/java/ai/agentstudio/android/service/）。

## 7. 与“平均项目”不同的决定

_（无）_

## 8. 决定

### 待决问题

_（无）_
