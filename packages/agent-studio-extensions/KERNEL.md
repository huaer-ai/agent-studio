# 系统内核：extensions

> **由 `kernel.yaml` 生成（内核元模型 v2），不要手改。** 改内核就改 `kernel.yaml`，再运行 `python3 .kernel-map/bin/kernel_model.py render --write`。
> **状态：** 已确认 · 2026-12-30 · 元素 76 · 待决问题 0 · 未经人确认 0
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

纯 Node 零 DSH 扩展（N1）：M4 PR、M5 预览、M6 Autopilot/:ro、M7 PWA/IM。

**刻意不做（边界）：** 禁自动合 PR/未验签 Webhook/匿名审批/降级 :ro 与 auto_allow；零手机本地执行引擎与密文/零 DSH 核心改造/零三方 WebPush（Q22 允许单仓原生瘦客户端）

### 核心场景（用户旅程）

- **S1 M4 · PR 自动反应**（owner）：`bindPullRequest` → `reactToPullRequest` → `controlPullRequestBinding` ⇒ 累计预算、清洗输入、禁自动合并
- **S2 M5 · 端口预览代理**（owner）：`openPreview` → `closePreview` ⇒ 禁 18080、剥 Cookie、挂起瞬时 410
- **S3 M6 · Autopilot + Verifier**（automation）：`manageAutopilotRule` → `triggerAutopilot` → `runReadOnlyVerifier` ⇒ 超时 fail-closed，Verifier 物理只读
- **S4 M7 · 移动 PWA 与 IM 审批**（owner）：`manageNotificationChannel` → `handleMobileApprovalCallback` ⇒ 防 SSRF、单次 Nonce、高危回 PWA

## 2. 名词：系统是什么

### K1 术语

_（无）_

### K2 值类型

| 值类型 | 语义 | 说明 | 锚点 |
| --- | --- | --- | --- |
| `ForgeProvider` | enum（github / gitlab） | 托管平台 | `schema.mjs::ForgeProvider` |
| `PreviewIsolationMode` | enum（isolated_domain / csp_sandbox） | 预览模式（5A/5B） | `preview/preview-service.mjs::PreviewIsolationMode` |
| `AutopilotTriggerKind` | enum（cron / webhook / manual） | 触发源 | `automation/constants.mjs::AutopilotTriggerKind` |
| `AutopilotTemplateKind` | enum（single_sandbox / coder_verifier / verifier_only） | 执行模板 | `automation/constants.mjs::AutopilotTemplateKind` |
| `NotificationChannelKind` | enum（feishu / slack / telegram / dingtalk / webhook_notify） | IM 平台 | `notify/constants.mjs::NotificationChannelKind` |
| `ApprovalCallbackMode` | enum（pwa_link_only / interactive_callback） | 回调模式（7A/7B） | `notify/constants.mjs::ApprovalCallbackMode` |

### K2 对象

| 对象 | 属性（键加粗） | 模块 | 持久化 | 锚点 |
| --- | --- | --- | --- | --- |
| `PrBinding` | **id: string** [immutable] · principal_id: string [immutable] · environment_id: string [immutable] · provider: ForgeProvider · state: PrBindingState · auto_rounds_used: int | ext_schema | 是 | `schema.mjs::EXTENSION_TABLES` |
| `PreviewSession` | **id: string** [immutable] · principal_id: string [immutable] · environment_id: string [immutable] · target_port: int [immutable] · mode: PreviewIsolationMode · state: PreviewState | preview | 否 | `preview/preview-service.mjs::PreviewService` |
| `AutopilotRule` | **id: string** [immutable] · principal_id: string [immutable] · trigger_kind: AutopilotTriggerKind · template_kind: AutopilotTemplateKind · approval_on_timeout: string · daily_run_cap: int · state: AutopilotRuleState | ext_schema | 是 | `schema.mjs::autopilot_rules` |
| `AutopilotRun` | **id: string** [immutable] · rule_id: string [immutable] · principal_id: string [immutable] · trigger_key: string [immutable] · state: AutopilotRunState · verdict: string? | ext_schema | 是 | `schema.mjs::autopilot_runs` |
| `PushSubscription` | **id: string** [immutable] · principal_id: string [immutable] · endpoint: string · state: PushSubscriptionState | ext_schema | 是 | `schema.mjs::push_subscriptions` |
| `NotificationChannel` | **id: string** [immutable] · principal_id: string [immutable] · kind: NotificationChannelKind · callback_mode: ApprovalCallbackMode · state: NotificationChannelState | ext_schema | 是 | `schema.mjs::notification_channels` |

### K2 关系

| 关系 | 方向 | 基数 | 经由 | 删除时 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `rule_autopilot_runs` | AutopilotRun → AutopilotRule | n:1 | rule_id | — | 规则幂等产生运行记录 |

### K3 边界

| 模块 | 层 | 负责 | 路径 | 可以依赖（白名单） |
| --- | --- | --- | --- | --- |
| `ext_schema` | 内核 | Schema 16–18 与枚举 | `schema.mjs` | （不依赖任何模块） |
| `forge` | 树枝 | M4 PR 反应 | `forge/` | ext_schema |
| `preview` | 树枝 | M5 预览代理 | `preview/` | ext_schema |
| `autopilot` | 树枝 | M6 Autopilot/:ro Verifier | `automation/` | ext_schema, forge |
| `notify` | 树枝 | M7 WebPush/PWA 与 IM | `notify/` | ext_schema, forge |
| `ext_entry` | 树枝 | 导出装配 | `index.mjs` | ext_schema, forge, preview, autopilot, notify |

## 3. 动词：系统怎么变

### K4 状态与迁移

**`PrBindingState`**（`PrBinding.state`）：watching（监听中）；reacting（修复中）；awaiting_human（待人工）；ready_to_merge（待合并）；paused（暂停）；closed（关闭）。初始 watching；终止 closed。状态只能在 `forge/pr-reactions.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::PrBindingState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| watching → reacting | `reactToPullRequest` | owner, orchestrator | — |
| watching → awaiting_human | `reactToPullRequest` | owner, orchestrator | — |
| watching → ready_to_merge | `reactToPullRequest` | owner, orchestrator | — |
| reacting → watching | `reactToPullRequest` | owner, orchestrator | — |
| reacting → awaiting_human | `reactToPullRequest` | owner, orchestrator | — |
| watching → paused | `controlPullRequestBinding` | owner, automation | — |
| paused → watching | `controlPullRequestBinding` | owner, automation | — |
| awaiting_human → watching | `controlPullRequestBinding` | owner, automation | — |
| awaiting_human → reacting | `controlPullRequestBinding` | owner, automation | — |
| watching → closed | `controlPullRequestBinding` | owner, automation | — |
| paused → closed | `controlPullRequestBinding` | owner, automation | — |
| awaiting_human → closed | `controlPullRequestBinding` | owner, automation | — |
| ready_to_merge → closed | `controlPullRequestBinding` | owner, automation | — |

**`PreviewState`**（`PreviewSession.state`）：active（有效）；closed（已吊销）。初始 active；终止 closed。状态只能在 `preview/preview-service.mjs` 里写入；其余迁移一律非法。锚点 `preview/preview-service.mjs::PreviewState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| active → closed | `closePreview` | owner, orchestrator | — |

**`AutopilotRuleState`**（`AutopilotRule.state`）：enabled（启用）；paused（暂停）；removed（已删）。初始 enabled；终止 removed。状态只能在 `automation/autopilot-service.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::AutopilotRuleState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| enabled → paused | `manageAutopilotRule` | owner | — |
| paused → enabled | `manageAutopilotRule` | owner | — |
| enabled → removed | `manageAutopilotRule` | owner | — |
| paused → removed | `manageAutopilotRule` | owner | — |

**`AutopilotRunState`**（`AutopilotRun.state`）：queued（排队）；coding（编码）；verifying（验证）；awaiting_human（待放行）；completed（完成）；failed（失败）；cancelled（取消）。初始 queued；终止 completed, failed, cancelled。状态只能在 `automation/autopilot-service.mjs`, `automation/autopilot-executor.mjs`, `automation/autopilot-helpers.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::AutopilotRunState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| queued → coding | `triggerAutopilot` | owner, orchestrator, automation | — |
| queued → verifying | `triggerAutopilot` | owner, orchestrator, automation | — |
| queued → awaiting_human | `triggerAutopilot` | owner, orchestrator, automation | — |
| awaiting_human → queued | `triggerAutopilot` | owner, orchestrator, automation | — |
| coding → verifying | `triggerAutopilot` | owner, orchestrator, automation | — |
| coding → completed | `triggerAutopilot` | owner, orchestrator, automation | — |
| coding → failed | `triggerAutopilot` | owner, orchestrator, automation | — |
| verifying → completed | `triggerAutopilot` | owner, orchestrator, automation | — |
| verifying → coding | `triggerAutopilot` | owner, orchestrator, automation | — |
| verifying → awaiting_human | `triggerAutopilot` | owner, orchestrator, automation | — |
| verifying → failed | `triggerAutopilot` | owner, orchestrator, automation | — |
| queued → cancelled | `triggerAutopilot` | owner, orchestrator, automation | — |
| awaiting_human → cancelled | `triggerAutopilot` | owner, orchestrator, automation | — |
| coding → cancelled | `triggerAutopilot` | owner, orchestrator, automation | — |
| verifying → cancelled | `triggerAutopilot` | owner, orchestrator, automation | — |

**`PushSubscriptionState`**（`PushSubscription.state`）：active（有效）；revoked（已吊销）。初始 active；终止 revoked。状态只能在 `notify/notify-service.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::PushSubscriptionState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| active → revoked | `manageNotificationChannel` | owner | — |

**`NotificationChannelState`**（`NotificationChannel.state`）：enabled（启用）；paused（暂停）；removed（已删）。初始 enabled；终止 removed。状态只能在 `notify/notify-service.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::NotificationChannelState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| enabled → paused | `manageNotificationChannel` | owner | — |
| paused → enabled | `manageNotificationChannel` | owner | — |
| enabled → removed | `manageNotificationChannel` | owner | — |
| paused → removed | `manageNotificationChannel` | owner | — |

### 动作

| 动作 | 做什么 | 作用于 | 效果 | 前置 | 调用 | 模块 | 锚点 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `bindPullRequest()` | 校验分支绑定 GitHub/GitLab PR | PrBinding | 创建 PrBinding | — | code_forge | forge | `forge/pr-reactions.mjs::bind` |
| `reactToPullRequest()` | ETag 轮询清洗与预算修复 | PrBinding | [编排]；PrBindingState: watching→reacting；PrBindingState: watching→awaiting_human；PrBindingState: watching→ready_to_merge；PrBindingState: reacting→watching；PrBindingState: reacting→awaiting_human；改 PrBinding.auto_rounds_used | — | code_forge, daemon_rpc, assistant_api | forge | `forge/pr-reactions.mjs::pollAndReact` |
| `controlPullRequestBinding()` | 启停、重置预算、触发或解绑 | PrBinding | PrBindingState: watching→paused；PrBindingState: paused→watching；PrBindingState: awaiting_human→watching；PrBindingState: awaiting_human→reacting；PrBindingState: watching→closed；PrBindingState: paused→closed；PrBindingState: awaiting_human→closed；PrBindingState: ready_to_merge→closed；改 PrBinding.auto_rounds_used | — | code_forge | forge | `forge/pr-reactions.mjs::control` |
| `openPreview()` | 校验端口与配额创建 Mode 5A/5B 租约 | PreviewSession | 创建 PreviewSession | — | preview_ws | preview | `preview/preview-service.mjs::open` |
| `closePreview()` | 关闭或随环境挂起瞬时终止流返 410 | PreviewSession | PreviewState: active→closed | — | preview_ws | preview | `preview/preview-service.mjs::close` |
| `manageAutopilotRule()` | 校验 >=5m Cron/验签与禁 auto_allow | AutopilotRule | AutopilotRuleState: enabled→paused；AutopilotRuleState: paused→enabled；AutopilotRuleState: enabled→removed；AutopilotRuleState: paused→removed；创建 AutopilotRule；改 AutopilotRule.daily_run_cap, AutopilotRule.approval_on_timeout | — | — | autopilot | `automation/autopilot-service.mjs::createRule` |
| `triggerAutopilot(trigger_key: string)` | 验签/Cron/预算熔断并编排 Coder->Verifier | AutopilotRule, AutopilotRun | [编排]；AutopilotRunState: queued→coding；AutopilotRunState: queued→verifying；AutopilotRunState: queued→awaiting_human；AutopilotRunState: awaiting_human→queued；AutopilotRunState: coding→verifying；AutopilotRunState: coding→completed；AutopilotRunState: coding→failed；AutopilotRunState: verifying→completed；AutopilotRunState: verifying→coding；AutopilotRunState: verifying→awaiting_human；AutopilotRunState: verifying→failed；AutopilotRunState: queued→cancelled；AutopilotRunState: awaiting_human→cancelled；AutopilotRunState: coding→cancelled；AutopilotRunState: verifying→cancelled；创建 AutopilotRun；改 AutopilotRun.verdict；编排 runReadOnlyVerifier | — | daemon_rpc, assistant_api | autopilot | `automation/autopilot-service.mjs::handleWebhook` |
| `runReadOnlyVerifier()` | 拉起 /workspace:ro 临时沙箱审查并清理 | AutopilotRun | [编排] | — | daemon_rpc | autopilot | `automation/verifier-runner.mjs::runReadOnlyVerifier` |
| `manageNotificationChannel()` | 防 SSRF 订阅 WebPush 及维护 IM 通道 | PushSubscription, NotificationChannel | PushSubscriptionState: active→revoked；NotificationChannelState: enabled→paused；NotificationChannelState: paused→enabled；NotificationChannelState: enabled→removed；NotificationChannelState: paused→removed；创建 PushSubscription；创建 NotificationChannel | — | push_and_im | notify | `notify/notify-service.mjs::createChannel` |
| `handleMobileApprovalCallback(action_nonce: string)` | 验签、白名单与单次 Nonce 核销及 M7.2 轻指令 | NotificationChannel | [编排] | — | push_and_im | notify | `notify/notify-service.mjs::handleImCallback` |

### K5 规则

| 编号 | 类型 | 规则 | 约束 | 为什么 | 由什么强制 |
| --- | --- | --- | --- | --- | --- |
| I12 | 不变量 | PR 清洗并禁推受保护路径 | PrBinding.provider | 防注入 | `forge/forge-sanitize.mjs::stripUnsafeText`, `forge/pr-reactions.mjs::bind` |
| I13 | 不变量 | 累计预算，未信评审挂起，禁合 | PrBinding.auto_rounds_used | 防失控 | `forge/pr-reactions.mjs::bind`, `forge/pr-reactions.mjs::pollAndReact`, `forge/pr-reactions.mjs::control` |
| I14 | 不变量 | 禁 18080，5A 剥 Cookie/5B CSP，挂起 410 | PreviewSession.target_port, PreviewSession.mode | 防反弹 | `preview/preview-service.mjs::open`, `preview/preview-proxy.mjs::createPreviewProxy` |
| I15 | 不变量 | 缺 :ro 立拒，禁 auto_allow，缺结论 needs_human | AutopilotRule.approval_on_timeout, AutopilotRun.verdict | 保只读 | `automation/autopilot-service.mjs::createRule`, `automation/autopilot-service.mjs::handleWebhook`, `automation/verifier-runner.mjs::runReadOnlyVerifier` |
| I16 | 不变量 | 先验签，trigger_key 去重，Cron>=5m，3 错熔断 | AutopilotRule.daily_run_cap, AutopilotRun.trigger_key | 防滥用 | `automation/autopilot-service.mjs::createRule`, `automation/autopilot-service.mjs::handleWebhook` |
| I17 | 不变量 | 防 SSRF/零密文，7B 验签/单次 Nonce，高危回 PWA | PushSubscription.endpoint, NotificationChannel.callback_mode | 防泄密重放 | `notify/notify-service.mjs::createChannel`, `notify/notify-service.mjs::handleImCallback` |

不变量由谁守住：改了它约束的数据的动作，都可能让它不成立。

| 不变量 | 可能破坏它的动作 | 怎么守住 |
| --- | --- | --- |
| I12 | bindPullRequest（创建 PrBinding；例子 E22） | 这些动作都要调用 `stripUnsafeText`, `bind`（检查器核对） |
| I13 | bindPullRequest（创建 PrBinding；例子 E22）；reactToPullRequest（写 PrBinding.auto_rounds_used；例子 E21）；controlPullRequestBinding（写 PrBinding.auto_rounds_used；例子 E23） | 这些动作都要调用 `bind`, `pollAndReact`, `control`（检查器核对） |
| I14 | openPreview（创建 PreviewSession；例子 E24） | 这些动作都要调用 `open`, `createPreviewProxy`（检查器核对） |
| I15 | manageAutopilotRule（创建 AutopilotRule、写 AutopilotRule.approval_on_timeout；例子 E28）；triggerAutopilot（创建 AutopilotRun、写 AutopilotRun.verdict；例子 E27） | 这些动作都要调用 `createRule`, `handleWebhook`, `runReadOnlyVerifier`（检查器核对） |
| I16 | manageAutopilotRule（创建 AutopilotRule、写 AutopilotRule.daily_run_cap；例子 E28）；triggerAutopilot（创建 AutopilotRun；例子 E26, E27） | 这些动作都要调用 `createRule`, `handleWebhook`（检查器核对） |
| I17 | manageNotificationChannel（创建 PushSubscription、创建 NotificationChannel；例子 E30） | 这些动作都要调用 `createChannel`, `handleImCallback`（检查器核对） |

### K6 权限与归属

| 角色 | 类型 | 是谁 | 能触发的动作 |
| --- | --- | --- | --- |
| `owner` | human | 人类所有者 | bindPullRequest, reactToPullRequest, controlPullRequestBinding, openPreview, closePreview, manageAutopilotRule, triggerAutopilot, runReadOnlyVerifier, manageNotificationChannel, handleMobileApprovalCallback |
| `orchestrator` | system | 受控行动代理（禁自批与治理提权） | bindPullRequest, reactToPullRequest, openPreview, closePreview, triggerAutopilot, runReadOnlyVerifier |
| `automation` | system | Webhook/Cron 触发与 7B 回调 | controlPullRequestBinding, triggerAutopilot, runReadOnlyVerifier, handleMobileApprovalCallback |

| 对象 | 归属属性 | 租户属性 | 谁看得见 |
| --- | --- | --- | --- |
| `PrBinding` | principal_id | — | owner, orchestrator |
| `PreviewSession` | principal_id | — | owner, orchestrator |
| `AutopilotRule` | principal_id | — | owner, orchestrator |
| `AutopilotRun` | principal_id | — | owner, orchestrator |
| `PushSubscription` | principal_id | — | owner |
| `NotificationChannel` | principal_id | — | owner |

### K7 一致性与并发

| 动作 | 原子 | 幂等键 | 并发控制 |
| --- | --- | --- | --- |
| `bindPullRequest` | 是 | none | none |
| `reactToPullRequest` | 否 | none | none |
| `controlPullRequestBinding` | 是 | none | none |
| `openPreview` | 是 | none | none |
| `closePreview` | 是 | none | none |
| `manageAutopilotRule` | 是 | none | none |
| `triggerAutopilot` | 是 | trigger_key | none |
| `runReadOnlyVerifier` | 否 | none | none |
| `manageNotificationChannel` | 是 | none | none |
| `handleMobileApprovalCallback` | 是 | action_nonce | none |

### K8 失败语义

| 编号 | 动作 | 原因 | 系统行为 | 对象停在 | 用户看到 | 错误类型 |
| --- | --- | --- | --- | --- | --- | --- |
| F11 | bindPullRequest, reactToPullRequest, controlPullRequestBinding | rejected（code_forge）（违反 I13） | fail | PrBindingState.awaiting_human | pr-budget-exhausted | — |
| F12 | openPreview, closePreview | unavailable（preview_ws） | fail | PreviewState.closed | preview-port-forbidden / 410 | — |
| F13 | reactToPullRequest, triggerAutopilot, runReadOnlyVerifier | rejected（daemon_rpc）（违反 I16） | fail | AutopilotRunState.awaiting_human | 401 / 429 / read-only-unsupported | — |
| F14 | manageNotificationChannel, handleMobileApprovalCallback | unavailable（push_and_im） | fail | PushSubscriptionState.revoked | 401 / 403 / 410 | — |
| F15 | reactToPullRequest, triggerAutopilot | unavailable（assistant_api） | fail | — | unavailable | — |

## 4. 承诺：对外承诺了什么（不可逆）

### K9 对外契约

| 契约 | 形式 | 暴露 | 唯一来源 | 兼容策略 | 谁在依赖 |
| --- | --- | --- | --- | --- | --- |
| `extensions_api` | lib | bindPullRequest, reactToPullRequest, controlPullRequestBinding, openPreview, closePreview, manageAutopilotRule, triggerAutopilot, runReadOnlyVerifier, manageNotificationChannel, handleMobileApprovalCallback | `index.mjs` | 只增不改 | control_plane |
| `preview_proxy` | http | openPreview, closePreview | `preview/preview-proxy.mjs` | 只增不改 | 浏览器 |
| `autopilot_webhook` | http | triggerAutopilot | `automation/webhook-guard.mjs` | 只增不改 | Webhooks |
| `mobile_approval` | http | manageNotificationChannel, handleMobileApprovalCallback | `notify/mobile-pwa.mjs` | 只增不改 | PWA, IM |
| `control_lifecycle_in` | event · 入站（别人发来） | closePreview, controlPullRequestBinding, handleMobileApprovalCallback | `index.mjs` | 只增不改 | — |

### K10 外部依赖

| 依赖 | 用途 | 我们的假设 | 端口（只许在这里用） | 包 | 失效时 | 可替换 |
| --- | --- | --- | --- | --- | --- | --- |
| `code_forge` | GitHub/GitLab API | REST+ETag | `forge/` | — | F11 | 容易 |
| `push_and_im` | WebPush 与 IM | RFC 8291/8292 | `notify/` | — | F14 | 容易 |
| `daemon_rpc` | Daemon RPC | daemon-rpc.v1 | `forge/`, `automation/` | — | F13 | 困难 |
| `preview_ws` | 预览隧道 | preview.sock | `preview/` | — | F12 | 困难 |
| `assistant_api` | 清洗与 L2 桥接 | exports | `forge/`, `automation/` | — | F15 | 容易 |

### K11 数据生命周期

| 对象 | 保留 | 删除 | 迁移 | 存量体检 |
| --- | --- | --- | --- | --- |
| `PrBinding` | 级联关闭 | soft | — | — |
| `AutopilotRule` | 软删前保留 | soft | — | — |
| `AutopilotRun` | 有界去重保留 | hard | — | — |
| `PushSubscription` | 404/410 自动吊销 | soft | — | — |
| `NotificationChannel` | 软删前保留 | soft | — | — |

### K12 质量约束

| 编号 | 指标 | 阈值 | 约束谁 | 怎么测 |
| --- | --- | --- | --- | --- |
| N1 | 依赖与验收 | 0 依赖 / 100% 绿 | 整个系统 | `acceptance/extensions-acceptance.test.mjs` |

## 5. 证据：怎么知道它是对的

### K13 验收例子（测试在 `acceptance/`，测试名或注释里带编号）

**主场景用例**

- **E20** [S1] 给定CI 失败，当 `reactToPullRequest`，则清洗禁敏（I12）。（验证 I12）
- **E21** [S1] 给定未信评审/超预算，当 `reactToPullRequest`，则挂起禁合（I13）。（结束于 PrBindingState.awaiting_human · 验证 I12, I13）
- **E22** [S1] 给定绑定 PR，当 `bindPullRequest`，则进 watching。（结束于 PrBindingState.watching · 验证 I12, I13）
- **E23** [S1] 给定控/删环境，当 `controlPullRequestBinding`，则审计关闭。（结束于 PrBindingState.closed · 验证 I13）
- **E24** [S2] 给定18080/3000，当 `openPreview`，则拒 18080 放 3000（I14）。（结束于 PreviewState.active · 验证 I14）
- **E25** [S2] 给定挂起关闭，当 `closePreview`，则剥 Cookie/410（I14）。（结束于 PreviewState.closed · 验证 I14）
- **E26** [S3] 给定Cron/Webhook，当 `triggerAutopilot`，则401/429 去重（I16）。（验证 I16）
- **E27** [S3] 给定Coder->:ro，当 `triggerAutopilot`，则超时 deny 清理（I15）。（验证 I15, I16）
- **E28** [S3] 给定非法规则，当 `manageAutopilotRule`，则拒 <5m/auto_allow。（结束于 AutopilotRuleState.enabled · 验证 I15, I16）
- **E29** [S3] 给定:ro Verifier，当 `runReadOnlyVerifier`，则强 :ro 缺结论挂起。（验证 I15）
- **E30** [S4] 给定WebPush，当 `manageNotificationChannel`，则防 SSRF 零密文。（结束于 PushSubscriptionState.active · 验证 I17）
- **E31** [S4] 给定7B 回调，当 `handleMobileApprovalCallback`，则高危回 PWA/Nonce 410。（验证 I17）

## 6. 肉体（可以整块重新生成）

只要满足以上各节，下面这些模块的内部实现由 AI 决定；验收看行为，不审实现：`forge`（forge/）、`preview`（preview/）、`autopilot`（automation/）、`notify`（notify/）、`ext_entry`（index.mjs）。

## 7. 与“平均项目”不同的决定

_（无）_

## 8. 决定

### 待决问题

_（无）_
