# Phase C · M7 独立设计提案：移动端随身审批（WebPush PWA + IM 交互卡片）

> **状态**：方案评审草案（暂不实施） · **范围界定**：Phase C · **M7**（零原生 App 维护成本的移动端随身审批体系：纯 Node 零依赖 RFC 8291/8292 WebPush + 移动端响应式审批 PWA + 可选 IM 交互通知卡片，含飞书 / Slack / Telegram / 钉钉适配） · **基线**：`main@b2821aa`（已完成 M1–M5；衔接 [M6 提案](17-m6-autopilot-verifier-proposal.md)；[kernel.yaml](../kernel.yaml) / [KERNEL.md](../KERNEL.md)） · **日期**：2026-12-19
>
> **阅读说明**：本文仅定义 M7 架构、零泄露推送原则、`kernel.yaml` `non_goals` 正式修订方案、IM 回调鉴权与一次性 Nonce 防重放机制、SQLite Schema 18、内核影响清单与待拍板决策（`M7-D1`–`M7-D4`），**不修改 [kernel.yaml](../kernel.yaml) 或任何运行时代码**。评审确认后，先由人确认内核修订，再分 `M7.1（WebPush + Mobile Approval PWA）→ M7.2（IM 交互卡片适配器与回调）` 小 PR 落地。

---

## 1. 背景、目标与内核边界演进

### 1.1 为什么现在进入二期移动审批

在 M1–M6 将多机并行编排、PR 自动修复与无人值守 Autopilot 全部跑通后，人离桌场景成为最后一块高频阻塞点：

1. **审批超时或长任务空等**：Agent 跑 10 分钟后请求执行某个关键命令或触碰受保护路径（M4 `pr-protected-path-modified`、M6 审批超时倒计时），人离开电脑就无法及时看到并裁决；
2. **不维护独立原生 App**：iOS/Android 原生 App 存在签名证书、应用商店分发、双端升级等沉重负担；现代移动端（iOS 16.4+ Safari 添加到主屏幕 PWA、Android Chrome PWA）与团队日常 IM（飞书 / Telegram / Slack / 钉钉）已能覆盖 99% 的离桌触达场景。

### 1.2 正式修订 `kernel.yaml` `non_goals` 声明

当前 [kernel.yaml](../kernel.yaml) 第 18 行写明：
> `手机端查看审批与推送通知（原 S5）不在首期范围，延后至后续里程碑`

M7 作为二期（Phase C）正式里程碑，拟将上述边界修订为：
> `不重造独立 iOS/Android 原生 App（移动端查看审批与推送通知统一以中央 dsh WebPush PWA 与受控 IM 交互卡片实现）`

### 1.3 明确不做（Non-Goals）

1. **绝不通过第三方推送服务器（APNs / FCM / IM 平台）传输敏感命令原文、文件 diff 或凭据**：推送通知仅含最小脱敏摘要，完整命令预览仅在经 `I5` 认证的中央 PWA 查看；
2. **绝不开放匿名免登录审批链接**：PWA 审批页强制经中央 `dsh` `ctx.connection.admit` 登录态认证；IM 交互回调必须同时通过“平台签名 + 显式操作人白名单 + 一次性加密 Nonce”三重校验；
3. **绝不破坏 `#162` 审阅完整性原则**：对高危或超长被截断的审批请求，IM 卡片默认禁止盲点 Allow，引导点开 PWA 看清完整命令后再批准（IM 侧仍允许随时一键 Deny）；
4. **绝不引入第三方 WebPush npm 重依赖或 Fork `dsh` 核心（守住 `N4`）**。

---

## 2. 核心架构与安全护栏

```mermaid
flowchart LR
    Hub["M1 OwnerEventHub<br/>(approval_request / pr / autopilot)"] --> Dispatcher["NotificationDispatcher<br/>(去重 + 桌面静默期 + 降噪)"]

    Dispatcher -->|"RFC 8291/8292 (零密文摘要)"| WebPush["纯 Node WebPush 发送器<br/>(ECDH P-256 + AES-128-GCM + VAPID)"]
    WebPush --> PhonePWA["手机 PWA /agent-studio-mobile/<br/>(I5 登录态 + 完整预览 + 1-Tap 裁决)"]

    Dispatcher -->|"Mode 7A (默认) / Mode 7B (可选)"| IMAdapter["IM 适配器<br/>(飞书 / Telegram / Slack / 钉钉)"]
    IMAdapter -->|"7A: 深链跳 PWA"| PhonePWA
    IMAdapter -->|"7B: POST /agent-studio/im-callback/:id<br/>(验签 + 操作人白名单 + 一次性 Nonce)"| Callback["IM Callback 守卫"]

    PhonePWA -->|"agent.control (op_id 幂等)"| Coord["AgentRunCoordinator<br/>(I11 既有审批与审计链路)"]
    Callback -->|"agent.control (op_id 幂等)"| Coord
```

### 2.1 零泄露推送原则（Push Data Minimization，`I17`）

WebPush 消息必须经过浏览器厂商推送网关（Apple APNs / Google FCM / Mozilla Autopush），IM 通知卡片会落入第三方 IM 服务器与聊天记录。因此 M7 强制最小化推送载荷：

1. **WebPush 加密载荷白名单**：仅允许包含 `{ type, event_id, run_id, approval_id, workspace_name, host_name, tool_name, expires_at, path }`（总计 `< 1 KiB`）；**严禁包含**原始命令参数、代码 diff、文件内容、环境变量或任何凭据片段；
2. **IM 通知卡片脱敏**：复用 [git-parse.mjs](../packages/dsh-agent-studio/git/git-parse.mjs) `redact()` 与 [forge-sanitize.mjs](../packages/agent-studio-extensions/forge/forge-sanitize.mjs) 清洗；默认仅展示工作区名、主机名、工具名（如 `bash` / `write`）与短摘要（`<= 240` 字符，经密文擦除）；
3. **订阅端点防 SSRF**：`push.subscribe` 校验客户端提交的 WebPush `endpoint` 必须是 `https://`、不含用户信息/非法端口，且经 DNS 解析拒绝全部回环/私网/链路本地/云元数据 IP（复用中央 SSRF 校验逻辑，防止恶意客户端把 WebPush 发信器变成内网探测跳板）。

### 2.2 纯 Node 零依赖 WebPush + 移动端审批 PWA（`M7.1`）

1. **零第三方依赖 RFC 8291 + RFC 8292 实现**：
   - 直接使用 Node.js 24 原生 `node:crypto` 实现：
     - **VAPID（RFC 8292）**：首次启动自动生成一对 ECDSA P-256 密钥存于 `store.deployment`（支持 `CredentialRef` 覆盖），每次发信签发 15 分钟有效 `ES256` JWT，仅通过 `push.vapid_public_key` 暴露公钥；
     - **内容加密（RFC 8291 `aes128gcm`）**：临时 ECDH P-256 密钥交换 + HKDF-SHA256 派生 CEK/Nonce + AES-128-GCM 加密，零 npm 依赖、零外部供应链风险；
   - **失效订阅自动摘除**：推送服务返回 `404` / `410 Gone` 时自动将 `push_subscriptions.state` 置为 `revoked`；网络瞬断按有界重试（最多 2 次）失败后仅记录 `last_error` 不阻塞主事件循环。
2. **移动端优先审批 PWA（`/agent-studio-mobile/`）**：
   - 通过 `dsh` 官方 `webServer.register` 挂载轻量静态资产：`manifest.json`、`sw.js`（Service Worker，接收 `push` 事件弹系统通知、`notificationclick` 聚焦或打开对应审批深链）与移动端单页审批收件箱 `index.html` / `mobile.mjs`；
   - **全量认证**：除 `manifest.json` / 图标外，所有数据接口直接复用既有 `GET /agent-studio-events` 与 `POST /agent-studio-rpc/*`（完整继承 `I5` `ctx.connection.admit` + 同源 `Origin` 校验，未登录自动引导 `dsh` 登录页）；
   - **完整预览与幂等裁决**：
     - 移动端卡片清晰展示工作区、主机、沙箱标识、待执行完整命令 / 文件变更清单（对齐 `#162`），大拇指友好的一键 **Allow / Deny / Interrupt** 按钮；
     - 裁决请求携带确定性 `op_id = mobile:<approval_id>:<client_nonce>`，直接复用 [agent-run.mjs](../packages/dsh-agent-studio/router/agent-run.mjs) `controlAgentRun` 的 `I11` 幂等落库与不确定投递状态机；
     - 订阅 SSE 或聚焦刷新，桌面端已审批的条目在手机端实时自动消隐。
3. **桌面在场静默窗（防双端骚扰）**：
   - 默认配置 `push_delay_sec = 10`（可设 `0..120`）：当 M1 `OwnerEventHub` 当前存在活跃桌面端 SSE 连接时，审批到达后延迟 `10s` 再发外部推送；若 owner 在 10 秒内已在桌面端处理，直接取消本次手机/IM 推送；若无活跃桌面连接（已离桌），**立即零延迟推送**。

### 2.3 可选 IM 交互审批卡片：双模式（Mode 7A 默认零公网 / Mode 7B 可选直批，`M7-D1` & `M7-D2`）

延续本系统“穿透 NAT、默认不要求暴露公网端口（`Q12`）”的设计哲学，IM 集成提供清晰的模式分级：

| 模式 | 网络要求 | 工作方式 | 安全属性 |
| --- | --- | --- | --- |
| **Mode 7A：`pwa_link_only`（默认推荐）** | **零入站公网端口**（仅中央出站调用 IM API） | 向绑定的 IM 私聊/群发送脱敏提醒卡片 + 指向中央 PWA `/agent-studio-mobile/?run_id=...&approval_id=...` 的深链 | 零公网回调攻击面；点击后在 PWA 经 `I5` 登录态看清完整命令再批（100% 满足 `#162`） |
| **Mode 7B：`interactive_callback`（显式开启）** | 中央需经 HTTPS 反代可达公网回调路径 `POST /agent-studio/im-callback/:channel_id` | 卡片内嵌 **Allow / Deny** 交互按钮，IM 平台回调中央执行裁决并原地刷新卡片状态为“已批准 / 已拒绝” | 强制四重纵深校验（见下），高危/截断审批强制降级回 PWA |

#### Mode 7B 交互回调四重纵深防线（`I17` / `F14`）

1. **平台加密签名校验（先验签后解析）**：
   - 凭据全部引用 `CredentialRef`（`AGENT_STUDIO_*`），明文密钥永不落库或回显；
   - **飞书 / Lark**：校验 `X-Lark-Signature`（SHA-256 签名）+ `X-Lark-Request-Timestamp`（`<= 300s`）+ Challenge URL 验证；
   - **Slack**：校验 `X-Slack-Signature`（`v0=HMAC-SHA256(signing_secret, 'v0:' + ts + ':' + rawBody)` + `timingSafeEqual`）+ `X-Slack-Request-Timestamp`（`<= 300s`）；
   - **Telegram**：校验 `X-Telegram-Bot-Api-Secret-Token`（`timingSafeEqual`）+ 支持仅出站 `getUpdates` 轮询作为零公网直批备选（`M7-D3`）；
   - **钉钉**：校验 `timestamp`（`<= 300s`）+ `sign`（`HMAC-SHA256` Base64 + `timingSafeEqual`）。
2. **操作人强白名单（`allowed_user_ids` 必填）**：
   - 开启 Mode 7B 时 `allowed_user_ids` 绝不允许为空；回调中提取的平台不可伪造操作人 ID（如飞书 `open_id`、Slack `user.id`、Telegram `from.id`、钉钉 `senderStaffId`）必须精确命中白名单，否则立即拒绝并返回 `403` + 记录 `audit_events`（`im.callback.denied`），彻底杜绝群内无关成员误点或恶意点按钮。
3. **一次性加密 Action Nonce（防重放、防跨审批篡改）**：
   - 发卡片时为每个按钮生成 128-bit 随机 `nonce`，仅将其 `SHA-256` 摘要连同 `(channel_id, principal_id, run_id, approval_id, decision, payload_sha256, expires_at)` 写入 `approval_nonces`（默认 TTL `10 min`，与 M6 审批超时联动取较小值）；
   - 回调核销在 SQLite 单事务中执行原子 CAS：`UPDATE approval_nonces SET used_at=? WHERE nonce_hash=? AND channel_id=? AND used_at IS NULL AND expires_at > ?`；
   - 核销成功后同时将同一 `(run_id, approval_id)` 其余未消费按钮 Nonce 置为失效，再调用中央 [agent-run.mjs](../packages/dsh-agent-studio/router/agent-run.mjs) `controlAgentRun(principal, { op_id: 'im:' + noncePrefix, run_id, command: 'approve', approval_id, decision })`，无缝复用 `I11` 幂等审批与审计！
4. **高危与截断预览降级守卫（`high_risk_require_pwa = true` 默认开启）**：
   - 若审批命令触发高危模式（例如破坏性删除、提权、修改 CI/内核/凭据路径、或命令预览因长度超出卡片限额被截断），Mode 7B 卡片**不渲染 Allow 按钮**，仅保留 **“打开 PWA 查看完整命令后审批”** 与 **“直接拒绝（Deny）”**，严格守住 `#162`“必须审阅完整命令才能放行”的承诺。

---

## 3. 数据模型与对外契约

### 3.1 SQLite Schema 18（向前兼容迁移）

在 [store.mjs](../packages/dsh-agent-studio/store.mjs) 升级至 `CURRENT_SCHEMA_VERSION = 18`（若与 M6 顺序合并则依次为 17 → 18）：

1. **`push_subscriptions`**（持久化对象 `PushSubscription`）：
   - `sub_id`（主键）、`principal_id`、`label`、`endpoint`（同所有者唯一）、`p256dh`、`auth_secret`、`user_agent`、`state`（`PushSubscriptionState`: `active` / `revoked`）、`last_ok_at`、`last_error`、`created_at`、`updated_at`
2. **`notification_channels`**（持久化对象 `NotificationChannel`）：
   - `channel_id`（主键）、`principal_id`、`kind`（`NotificationChannelKind`: `feishu` / `slack` / `telegram` / `dingtalk` / `webhook_notify`）、`name`、`config_json`（chat_id / webhook URL / app_id 等非密文配置）、`secret_ref`（`CredentialRef`）、`signing_secret_ref`（可选回调验签 `CredentialRef`）、`allowed_user_ids_json`、`callback_mode`（`pwa_link_only` / `interactive_callback`）、`high_risk_require_pwa`、`push_delay_sec`、`state`（`NotificationChannelState`: `enabled` / `paused` / `removed`）、`created_at`、`updated_at`
3. **`approval_nonces`**（短生命期一次性回调票据表，24 小时后自动清理）：
   - `nonce_hash`（主键）、`channel_id`、`principal_id`、`run_id`、`approval_id`、`decision`、`payload_sha256`、`expires_at`、`used_at`、`created_at`

### 3.2 控制面接口与 UI

- **`owner_rpc`（`packages/dsh-agent-studio/cli/notify-rpc.mjs`）**：
  - `notify.vapid_public_key`、`notify.push.subscribe`、`notify.push.unsubscribe`、`notify.push.list`、`notify.push.test`
  - `notify.channel.create`、`notify.channel.update`、`notify.channel.list`、`notify.channel.test`、`notify.channel.pause`、`notify.channel.resume`、`notify.channel.remove`
- **HTTP 契约**：
  - `GET /agent-studio-mobile/*`（移动端审批 PWA 入口与 Service Worker）
  - `POST /agent-studio/im-callback/:channel_id`（仅在存在启用的 Mode 7B 通道时受理，验签失败统一返回 `401`）
- **面板 UI**：
  - 在设置/通知抽屉中提供 **“移动端随身审批（PWA & IM）”** 配置面板：二维码 / 一键打开手机 PWA 链接、一键开启本机浏览器 WebPush 与“发送测试通知”、添加/测试/启停飞书/Telegram/Slack/钉钉通知通道及 Mode 7A/7B 切换。

---

## 4. 拟议 `kernel.yaml` 变更清单（留待独立内核 PR 由人审定）

> 本提案 PR **不修改** [kernel.yaml](../kernel.yaml)。以下为 M7 实施前提交人审的内核增量：

| 维度 | 拟议内核增量 |
| --- | --- |
| **顶层 `non_goals`** | 修订“手机端查看审批与推送通知延后至后续里程碑”为“不重造独立原生 App，移动端随身审批以 WebPush PWA 与受控 IM 交互卡片实现” |
| **K2 对象/值类型** | 新增持久化对象 `PushSubscription`、`NotificationChannel`；值类型 `NotificationChannelKind`（`feishu` / `slack` / `telegram` / `dingtalk` / `webhook_notify`）、`ApprovalCallbackMode`（`pwa_link_only` / `interactive_callback`）；状态机 `PushSubscriptionState`（`active` / `revoked`）与 `NotificationChannelState`（`enabled` / `paused` / `removed`） |
| **K3 模块** | 新增树枝模块 `notify`（`packages/dsh-agent-studio/notify/`，白名单依赖 `store, router, profiles, providers, forge`） |
| **K4 动作** | 新增 `manageNotificationChannel`、`dispatchMobileNotification`、`handleMobileApprovalCallback`（复接既有 `controlAgentRun`） |
| **K5 / K6 规则与角色** | 修订 `I5` 明确受控签名 + 白名单 + 一次性 Nonce 的 IM 回调入口与 `owner` 唯一主体归属；新增 **`I17`**（零密文推送载荷 + 订阅端点防 SSRF + Mode 7B 平台签名/操作人白名单/一次性 Nonce 原子核销 + 高危/截断审批强制回 PWA 审阅完整命令 + 复用 `I11` 幂等 `op_id`） |
| **K8 失败语义** | 新增 **`F14`**（WebPush 404/410 自动吊销订阅、端点 SSRF 拒止 `notify-endpoint-forbidden`、IM 回调签名/时间戳非法 `401`、非白名单操作人 `403`、Nonce 已消费/过期 `410`） |
| **K9 对外契约** | `owner_rpc`（`notify.*`）、新增独立 HTTP 契约 `mobile_approval`（`/agent-studio-mobile/*` PWA 与 `POST /agent-studio/im-callback/:channel_id`）、`sqlite_schema` 升级至 **Schema 18** |
| **K10 外部依赖** | 新增 `push_and_im`（`kind: service`, `replaceable: easy`：标准 WebPush 推送服务与可选飞书/Slack/Telegram/钉钉 API，零原生 App 依赖，全部凭据经 `CredentialRef` 且仅外发脱敏摘要） |
| **K11 生命周期** | `approval_nonces` 默认 TTL 10 分钟、24 小时自动清理；失效 WebPush 订阅遇 404/410 即刻摘除 |
| **K13 验收例子** | 新增 **`E28`**（纯 Node RFC 8291/8292 WebPush 端到端加密验签 + 载荷零密文断言 + SSRF 私网端点拦截 + Mobile PWA 经 `I5` 登录态幂等 Approve/Deny）与 **`E29`**（IM 回调签名校验、非白名单操作人拒绝 `403`、一次性 Nonce 二次重放拒绝 `410`、高危审批强制回 PWA 降级） |

---

## 5. 分阶段交付计划

| 阶段 | 交付内容 | 独立验收门槛 |
| --- | --- | --- |
| **M7.1（内核 Schema 18 + 纯 Node WebPush + 移动端审批 PWA）** | 人工应用 M7 内核补丁（修订 `non_goals`、Schema 18、`notify` 模块、`I17`/`F14`/`E28`–`E29`）；落地零依赖 RFC 8291/8292 WebPush 发送器、端点 SSRF 守卫、桌面在场静默窗、`/agent-studio-mobile/` 审批 PWA 与 `notify.push.*` RPC | `kernel_model.py validate` + `check_alignment.py` 0 违规 + WebPush 加密/解密互操作与 SSRF 单测 + Playwright 移动端视口审批 PWA 集成测试 + `E28` 全绿 |
| **M7.2（IM 交互卡片适配器 + Mode 7A/7B 回调 + 通知设置 UI）** | 统一 `ImChannelAdapter`（优先落地 **飞书 + Telegram + Slack**，随后补齐钉钉）、Mode 7A 深链卡片、Mode 7B 签名/白名单/一次性 Nonce 回调路由与高危降级守卫、通知配置面板 UI | 各平台签名验签测试向量、非白名单拒绝、Nonce 并发双发防重放、高危降级测试 + `E29` 全绿 + 全量离线 CI 绿 |

---

## 6. 待拍板决策清单（M7-D1 – M7-D4）

以下 4 项均给出推荐默认值；如无异议即按默认方案进入实施：

| 编号 | 决策主题 | 推荐方案（默认） | 备选方案 |
| --- | --- | --- | --- |
| **M7-D1** | IM 通知默认交互模式 | **默认 Mode 7A（零公网回调，IM 卡片深链跳中央 PWA 审批）**，显式配置签名密钥与 `allowed_user_ids` 后解锁 Mode 7B 卡片直批 | 强制要求公网 HTTPS 回调才能使用 IM 集成 |
| **M7-D2** | 首期优先支持的 IM 平台 | **WebPush PWA 全平台通用 + IM 首期落地飞书（Lark）、Telegram 与 Slack（通用适配器接口便于追加钉钉/企微）** | 首期仅做 WebPush PWA，不做 IM 适配器；或仅做单一 IM 平台 |
| **M7-D3** | Telegram 零公网直批备选 | **保留可选出站 Long-Polling（`getUpdates`）开关**，让内网 NAT 环境也能直接用 Telegram 按钮交互而无需暴露公网端口 | Telegram 与其他平台统一仅支持 Mode 7A/7B |
| **M7-D4** | 桌面在场静默延迟 | **默认 `10s`（有活跃桌面 SSE 时延迟推送，桌面已处理则自动取消；无桌面连接时 0 秒立推）**，支持在通道配置中改为 `0s` 立即双端推送 | 永远双端同时立即推送 |
