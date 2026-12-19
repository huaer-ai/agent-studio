# Phase B · M6 独立设计提案：轻量 Autopilot（定时 / Webhook）与机械只读 Verifier 模板

> **状态**：方案评审草案（暂不实施） · **范围界定**：Phase B · **M6**（Cron 定时任务、验签入站 Webhook 无人值守触发、审批超时 Fail-Closed 策略，以及基于容器 `:ro` 只读挂载的 Coder → Verifier 两阶段编排模板） · **基线**：`main@b2821aa`（已完成 M1–M5；[kernel.yaml](../kernel.yaml) / [KERNEL.md](../KERNEL.md)，SQLite Schema 16） · **日期**：2026-12-19
>
> **阅读说明**：本文仅定义 M6 架构、安全边界、`I5`/`K6` 角色修订方案、状态机、SQLite Schema 17、内核影响清单与待拍板决策（`M6-D1`–`M6-D4`），**不修改 [kernel.yaml](../kernel.yaml) 或任何运行时代码**。评审确认后，再按 `M6.1（Go Daemon :ro Verifier 挂卷与验证）→ M6.2（内核 Schema 17 + Autopilot 调度/Webhook/Verifier 引擎 + RPC/UI）` 分独立 PR 落地。

---

## 1. 背景与目标

### 1.1 M1–M5 之后的自动化断点

M1–M5 已补齐“实时注意力收件箱（M1）→ 安全 Worktree/沙箱克隆（M2）→ 总控电平等待与父子树（M3）→ PR/CI/评审自动反应（M4）→ 零打洞端口预览（M5）”，但仍缺少**无人在场时的自主触发与机械隔离审核**两块关键能力：

1. **周期巡检与事件驱动仍靠人手动开跑**：每日依赖安全扫描、夜间全量测试回归、仓库新增特定标签 Issue 时自动在隔离沙箱内排查并提草稿分支等场景，目前只能人工手动发起；
2. **缺少独立机械只读 Verifier 流水线**：如果用同一个可写沙箱让 Agent 既写代码又自审，不仅提示词级“请勿修改代码”不可信，还容易出现修改测试凑绿；真正的 Verifier 需要在**Linux VFS 挂载层强制 `:ro` 只读**，并允许使用与 Coder 不同的后端/模型做交叉审查；
3. **无人值守审批挂死风险**：无人值守 Run 一旦触发权限审批（`pending_approval_id`），若无有界超时自动拒止与收件箱升级策略，会无限占用沙箱与并发槽位。

### 1.2 目标与明确不做（Non-Goals）

- **目标**：
  1. 提供受单所有者治理的 **Autopilot 规则引擎**（支持 `cron` 定时、`webhook` 验签入站与 `manual` 手动试跑）；
  2. 提供 **机械只读 Verifier 沙箱**（`-v <resolvedRoot>:/workspace:ro`），并支持 **`coder_verifier`**（先隔离编码、后只读验证、可配有限轮次自修）与 **`verifier_only`**（对现有工作区/提交做独立只读巡检）两种模板；
  3. 固化**无人值守审批超时 Fail-Closed 策略**（超时仅可自动 `deny` 或 `interrupt`，**永不自动 `allow`**）；
  4. 与 M1 SSE（`topic: 'autopilot'`）及 [M7 移动端随身审批提案](18-m7-mobile-approval-proposal.md) 无缝联动。
- **明确不做**：
  1. **绝不削弱 `I10` 物理隔离**：Autopilot 触发的沙箱仍强制 `--network none`、零凭据入容器、受 `Profile.egress_rules` 约束；
  2. **绝不在无人值守时自动放行权限审批（零 `auto_allow`）**：超时仅允许 `deny` 或 `interrupt`，绝不静默批准危险命令；
  3. **绝不默认自动 Merge PR 或直接向主分支推送**：Coder 产物落在 M2 受管隔离分支并经受保护路径守卫（复用 `I12`）与 Verifier 验收，合入始终交由人决定；
  4. **绝不引入多租户或任意无鉴权公网 Webhook**：所有入站 Webhook 必须携带归属于唯一 `owner` 凭据库（`CredentialRef`）的签名校验与防重放；
  5. **绝不 Fork `dsh` 核心源码（守住 `N4`）**。

---

## 2. 核心架构与安全护栏

```mermaid
flowchart LR
    Cron["Cron 调度器<br/>(SQLite next_run_at + skip misfire)"] --> Engine["AutopilotEngine<br/>(单飞锁 + 日预算 + 熔断)"]
    WH["POST /agent-studio/webhooks/:rule_id<br/>(强制验签 + 去重 + 不可信信封)"] --> Engine
    Manual["owner RPC / studio_autopilot_trigger"] --> Engine

    Engine -->|"Stage 1 (M2 隔离分支)"| Coder["Coder 沙箱 (--network none)<br/>/workspace:rw + 审批超时守卫"]
    Coder -->|"退出后静止树"| Verifier["Verifier 沙箱 (--network none)<br/>/workspace:ro 物理只读挂载"]
    Verifier -->|"verdict: pass / fail / needs_human"| Inbox["M1 SSE 收件箱 & M7 移动推送"]
    Verifier -->|"fail 且 rounds < max_verify_rounds"| Coder
```

### 2.1 机械只读 Verifier 沙箱（物理只读，绝不依赖提示词，`I15`）

现有 [docker.go](../daemon/internal/sandbox/docker.go) 第 150 行固定使用 `resolvedRoot + ":/workspace:rw"`，[root_guard.go](../daemon/internal/sandbox/root_guard.go) 仅允许环境自身 `env_id` 挂载自己的托管 worktree 目录。M6 在 Go `Host Daemon` 上做最小、严密的增量扩展：

1. **`daemon_rpc` 扩展 `sandbox.create`**：
   - 新增两个可选字段：`workspace_read_only: bool`（默认 `false`）与 `verify_source_env_id: string`（可选，仅在 `workspace_read_only == true` 时合法）。
2. **Docker 挂载层强制 `:ro`**：
   - 当 `workspace_read_only == true` 时，[docker.go](../daemon/internal/sandbox/docker.go) 将项目目录挂载为 **`<resolvedRoot>:/workspace:ro`**，并写入容器标签 `agent-studio.read_only=true`；
   - 容器内仍保持 `--read-only` 根文件系统、受限 `/tmp`（512 MiB）与 `/var/tmp`（256 MiB）tmpfs 以及独立的 `/var/lib/agent-studio/state`（只读 Verifier 自身状态目录，与 Coder 的 `agent-state` 完全分离），确保 Verifier 可以正常运行 linter / 静态分析 / 测试脚本将临时缓存写到 `/tmp`，同时**Linux 内核拒绝任何对 `/workspace` 与 `.git` 的写入尝试（`EROFS`）**。
3. **跨环境只读验证路径守卫（[root_guard.go](../daemon/internal/sandbox/root_guard.go)）**：
   - 当 `workspace_read_only == true` 且声明 `verify_source_env_id` 时，Daemon 仅允许解析 `managedWorktreeLookup(verify_source_env_id)` 对应的**真实托管 worktree 目录**（再次经 `Lstat` 非符号链接校验），且中央控制面在发起前校验源 Coder 环境属于同一 `principal_id` 且处于 `EnvironmentState.ready`；
   - **绝不允许** `workspace_read_only == false` 时使用 `verify_source_env_id`（拒绝返回 `unsafe-sandbox-root`）；
   - **静止快照约定**：在 `coder_verifier` 模板中，必须等待 Coder `AgentRun` 进入终态（不再写入 `/workspace`）后才拉起 Verifier 沙箱；Verifier 退出后默认自动销毁临时 Verifier 沙箱（仅当 `retain_verifier_on_fail: true` 时保留并受 TTL 回收）。
4. **独立模型/后端交叉审查**：
   - Verifier 阶段独立配置 `backend` 与 `model`（例如 Coder 用 `codex`、Verifier 用 `claude-code` 或 `dsh`），并在退出时解析结构化结论信封（`verdict: pass | fail | needs_human`、`findings[]`、`commands_run[]`）；无法解析合法结构化结论时按 **`needs_human`** 处理，绝不误判为 `pass`。

### 2.2 无人值守审批超时 Fail-Closed 策略（`I15` / `F13`）

所有由 Autopilot 派发的受管 `AgentRun` 均绑定强制审批超时看门狗：

- **配置范围**：`approval_timeout_sec` 默认 `300`（允许范围 `30..3600`），`approval_on_timeout ∈ {'deny', 'interrupt'}`（默认 `'deny'`；**Schema 校验硬拒绝 `'allow'`**）。
- **状态协同**：
  1. 当托管 Run 发出 `approval_request`（`pending_approval_id` 非空）时，Autopilot 立即向 M1 `OwnerEventHub` 发布 `topic: 'autopilot', action: 'approval_pending'`（同步触发 M7 手机推送，携带 `expires_at` 倒计时）；
  2. 若人在超时前经桌面端或 M7 移动端完成审批，看门狗自动撤除；
  3. 若超时仍未处理，看门狗以确定性幂等 `op_id = ap-timeout:<ap_run_id>:<approval_id>` 调用既有 [agent-run.mjs](../packages/dsh-agent-studio/router/agent-run.mjs) `controlAgentRun`：
     - `deny`：下发 `{ command: 'approve', approval_id, decision: 'deny', reason: 'autopilot-approval-timeout' }`，将超时摘要送入 M1 收件箱，由 Agent 自行中止或降级；
     - `interrupt`：直接下发 `{ command: 'interrupt' }` 终止该 Run 并把本次 `AutopilotRun` 标为 `awaiting_human`（原因码 `autopilot-approval-timeout`）。
  4. **中央重启恢复**：重启后对仍处于运行态且归属活跃 `AutopilotRun` 的挂起审批重新挂载剩余时长定时器（已超过 `expires_at` 的立即按 `approval_on_timeout` 收口）。

### 2.3 入站 Webhook 安全与 `I5` / `K6` 角色修订（`I16` / `M6-D1`）

入站 Webhook 是首个不经 `owner` 浏览器会话 Cookie 认证的外部 HTTP 入口，须在内核层面清晰界定边界、避免削弱现有 `I5`：

1. **新增系统角色 `automation`（修订 `K6` / `I5`）**：
   - 严格绑定单一部署所有者 `store.principal`（不引入多租户）；
   - `automation` 角色**只能**通过受控入口 `triggerAutopilot` 触发已显式启用（`state = enabled`）的 `AutopilotRule`，绝不能访问通用 `owner_rpc`、`sidebar_bridge`、`preview_proxy` 或任意主机/凭据接口；
   - 全部成功触发与拒绝记录写入 `audit_events`（`principal_id = store.principal`、`action = 'autopilot.webhook'` / `'autopilot.cron'`、`details.actor = 'automation'`、`details.rule_id`、`details.delivery_id`）。
2. **专用 Webhook 路由 `POST /agent-studio/webhooks/:rule_id`**：
   - 挂在 `dsh` 官方 `webServer.register({ kind: 'prefix', path: '/agent-studio/webhooks', auth: 'anonymous' })`（不修改 `dsh` 核心，守住 `N4`）；
   - **前置硬上限**：仅接受 `POST` + `application/json`，原始请求体硬上限 `256 KiB`（超出立返 `413`），读取超时 `10s`；
   - **先验签、后解析 JSON**（凭据全部经 `CredentialRef` `AGENT_STUDIO_*` 从中央 `ctx.credentials` 实时解析，未配置或签名失败统一返回 `401`，不暴露规则是否存在）：
     - **`github`**：校验 `X-Hub-Signature-256: sha256=<hex>`（`HMAC-SHA256(secret, rawBody)` + `crypto.timingSafeEqual`），提取 `X-GitHub-Delivery` 与 `X-GitHub-Event`；
     - **`gitlab`**：对 `X-Gitlab-Token` 与 `secret` 做定长 SHA-256 摘要后 `crypto.timingSafeEqual`，提取 `X-Gitlab-Event-UUID` 与 `X-Gitlab-Event`；
     - **`generic_signed`**（自有系统 / CI 回调）：强制同时校验 `X-Agent-Studio-Timestamp`（与当前时间偏差 `<= 300s` 防重放）、`X-Agent-Studio-Delivery` 与 `X-Agent-Studio-Signature: sha256=<HMAC-SHA256(secret, ts + '.' + rawBody)>`。
   - **幂等防重放**：以 `UNIQUE(rule_id, trigger_key)`（`trigger_key = delivery:<id>`）原子插入 `autopilot_runs`；重复投递立返 `202`（`deduplicated: true`），绝不重复派发；
   - **触发过滤与可信发送者白名单（`M6-D2`）**：
     - 对 `github` / `gitlab` Webhook，规则支持显式配置 `allowed_events`（如 `['issues.labeled']`）、`required_labels`（如 `['agent-ready']`）与 `allowed_senders`（小写登录名精确白名单）；
     - **默认安全策略**：`github` / `gitlab` Webhook 若 `allowed_senders` 为空，仅允许**入收件箱待人工确认（`awaiting_human`）**而不自动启动沙箱，防止公开/内部仓库任意成员贴标签即可驱使沙箱消耗算力；`generic_signed` 因签名密钥仅由 owner 掌控，默认允许直接按预算触发；
   - **不可信载荷隔离（复用 M4 [forge-sanitize.mjs](../packages/agent-studio-extensions/forge/forge-sanitize.mjs)）**：
     - Webhook 载荷中抽取的标题、正文、评论、标签等外部文本，全部执行字节截断（总计 `<= 16 KiB`）、剥离 ANSI / BiDi / HTML 注释、二次密文脱敏，并封装于随机 16-hex Nonce 的 `<untrusted_webhook_payload nonce="...">...</untrusted_webhook_payload>` 数据信封中。

### 2.4 Cron 调度、并发限制、日预算与熔断（`I16`）

- **零依赖 Cron 解析器**：内置纯 Node 5 字段标准 Cron 表达式解析（`min hour dom month dow`，支持 `*`、`*/n`、`a-b`、`a,b`，默认 `UTC`，可选 `IANA` 时区校验，禁止高频 `< 5 分钟` 间隔以防资源滥用）。
- **防重启风暴（Skip Misfire）**：中央停机恢复后，如 `next_run_at < now`，不补跑历史积压窗口，直接将 `next_run_at` 推进至下一个未来刻度，并记一条 `autopilot.misfire_skipped` 审计事件。
- **四重有界护栏**：
  1. **单规则并发上限**：`max_concurrent_runs`（默认 `1`，上限 `3`）；
  2. **全局并发上限**：所有 Autopilot 同时活跃运行数默认上限 `5`（可配置上限 `10`）；
  3. **单规则日预算**：`daily_run_cap`（UTC 自然日内触发次数，默认 `10`，上限 `50`）与 `min_interval_sec` 冷却（默认 `60s`）；
  4. **连续失败自动熔断**：同一规则连续 `3` 次因基础架构故障（主机离线、镜像拉取失败、网关不可达）失败后自动转 `paused`（`error_code = autopilot-circuit-open`）并经 M1 SSE 通知人。

---

## 3. 数据模型、状态机与接口契约

### 3.1 新增对象与 SQLite Schema 17（向前兼容迁移）

在 [store.mjs](../packages/dsh-agent-studio/store.mjs) 升级至 `CURRENT_SCHEMA_VERSION = 17`（全量增量建表，零破坏既有表）：

1. **`autopilot_rules`**（持久化对象 `AutopilotRule`）：
   - 主键 `rule_id`、`principal_id`、`name`（同所有者未删除唯一）
   - 触发：`trigger_kind`（`cron` / `webhook` / `manual`）、`schedule_expr`、`timezone`、`webhook_provider`（`github` / `gitlab` / `generic_signed`）、`webhook_secret_ref`（`CredentialRef`）、`filter_json`
   - 目标与模板：`target_host_id`、`target_repo_root`、`target_env_id`、`template_kind`（`single_sandbox` / `coder_verifier` / `verifier_only`）、`template_json`（Coder/Verifier 的 `backend`/`model`/`prompt`/`base_ref`/`max_verify_rounds`/`retain_verifier_on_fail`）
   - 守卫与运行态：`approval_timeout_sec`、`approval_on_timeout`、`max_concurrent_runs`、`daily_run_cap`、`min_interval_sec`、`state`（`AutopilotRuleState`: `enabled` / `paused` / `removed`）、`consecutive_failures`、`next_run_at`、`last_run_at`、`error_code`、`created_at`、`updated_at`
2. **`autopilot_runs`**（持久化执行记录 `AutopilotRun`，保留 30 天随既有审计清理任务回收）：
   - 主键 `ap_run_id`、`rule_id`、`principal_id`、`trigger_kind`、`trigger_key`（`UNIQUE(rule_id, trigger_key)` 幂等键）
   - 关联：`coder_env_id`、`coder_run_id`、`verifier_env_id`、`verifier_run_id`、`verify_round`、`max_verify_rounds`
   - 结果：`state`（`AutopilotRunState`: `queued` / `coding` / `verifying` / `awaiting_human` / `completed` / `failed` / `cancelled`）、`verdict`（`pass` / `fail` / `needs_human`）、`summary`、`error_code`、`started_at`、`finished_at`、`created_at`

### 3.2 控制面接口、总控工具与 UI

- **`owner_rpc`（`packages/dsh-agent-studio/cli/autopilot-rpc.mjs`）**：
  - `autopilot.create` / `autopilot.update` / `autopilot.list` / `autopilot.get` / `autopilot.pause` / `autopilot.resume` / `autopilot.remove`
  - `autopilot.trigger`（手动试跑或放行 `awaiting_human` 挂起载荷）
  - `autopilot.runs` / `autopilot.cancel_run`
  - `verifier.run`（快捷接口：对任意已有 `Environment` 一键发起单次独立 `:ro` Verifier 审查，无需先建 Autopilot 规则！）
- **层 2 总控工具（延续 `forbidden-in-workspace-session` 守卫）**：
  - `studio_autopilot_list`、`studio_autopilot_trigger`、`studio_verifier_run`
- **`owner_events` SSE**：新增 `topic: 'autopilot'`，快照 `summary` 增量新增 `autopilots: { enabled, running, awaiting_human }`（保持 `schema_version: 1` 向后兼容）。
- **面板 UI**：
  - 在工作区卡片操作区增加 **“只读验证（Verify :ro）”** 一键按钮（选择 Verifier 后端/模型与审查焦点，直接跑物理 `:ro` 审查并展示结构化报告）；
  - 在 `Runs` 面板增加 **Autopilot 规则与运行子视图**（新建/启停/手动试跑 Cron 与 Webhook 规则、复制 Webhook URL、查看 Coder → Verifier 两阶段状态与 Verifier 结论卡片）。

---

## 4. 拟议 `kernel.yaml` 变更清单（留待独立内核 PR 由人审定）

> 本提案 PR **不修改** [kernel.yaml](../kernel.yaml)。以下为 M6 实施前提交人审的内核增量：

| 维度 | 拟议内核增量 |
| --- | --- |
| **K2 对象/值类型** | 新增持久化对象 `AutopilotRule`、`AutopilotRun`；值类型 `AutopilotTriggerKind`（`cron` / `webhook` / `manual`）、`AutopilotTemplateKind`（`single_sandbox` / `coder_verifier` / `verifier_only`）；状态机 `AutopilotRuleState`（`enabled` / `paused` / `removed`）与 `AutopilotRunState`（`queued` / `coding` / `verifying` / `awaiting_human` / `completed` / `failed` / `cancelled`） |
| **K3 模块** | 新增树枝模块 `automation`（`packages/dsh-agent-studio/automation/`，白名单依赖 `store, router, profiles, providers, data_plane, forge, daemon`）；扩展 `daemon`（`sandbox.create` 只读挂载 `workspace_read_only` + `verify_source_env_id`） |
| **K4 动作** | 新增 `manageAutopilotRule`、`triggerAutopilot`、`runReadOnlyVerifier`；扩展 `removeHost` / `removeEnvironment` 在目标主机或环境移除时自动暂停依赖它的活跃 `AutopilotRule` |
| **K5 / K6 规则与角色** | 新增角色 `automation`（受单所有者 `store.principal` 约束，仅可经验签/定时触发 `triggerAutopilot` 并全量审计）；修订 `I5` 明确签名验证的 `automation` 入口边界；新增 **`I15`**（物理 `:ro` Verifier 挂载 + 仅只读跨环境验源 + 审批超时仅允许 `deny`/`interrupt` 永不 `auto_allow`）与 **`I16`**（Webhook 先验签后解析 + 幂等防重放 + 不可信载荷 Nonce 信封 + 并发/日预算/熔断上限） |
| **K8 失败语义** | 新增 **`F13`**（Webhook 验签/时间戳拒绝 `401`、超出日预算或并发上限 `autopilot-quota-exceeded`、审批超时自动拒止 `autopilot-approval-timeout`、连续故障熔断 `autopilot-circuit-open`、Verifier 结论不可解析降级 `needs_human`） |
| **K9 对外契约** | `daemon_rpc` 增量字段（`sandbox.create` 只读选项）、`owner_rpc`（`autopilot.*`、`verifier.run`）、`owner_events`（`topic: 'autopilot'`）、新增独立 HTTP 契约 `autopilot_webhook`（`POST /agent-studio/webhooks/:rule_id`）、`sqlite_schema` 升级至 **Schema 17** |
| **K11 生命周期** | `autopilot_runs` 默认保留 30 天定期清理；Verifier 临时沙箱完成后自动销毁（`retain_verifier_on_fail` 除外） |
| **K13 验收例子** | 新增 **`E26`**（Cron skip-misfire + GitHub/GitLab/Generic 签名校验、重放去重、不可信载荷 Nonce 封装与日预算阻断）与 **`E27`**（真实 Go Daemon `:ro` Verifier 挂载验证容器内写 `/workspace` 返回 `EROFS`、跨环境 `:rw` 被 `unsafe-sandbox-root` 拒绝、Coder→Verifier 流水线与审批超时自动 `deny`） |

---

## 5. 分阶段交付计划

| 阶段 | 交付内容 | 独立验收门槛 |
| --- | --- | --- |
| **M6.1（Go Daemon `:ro` Verifier 底座）** | `daemon/internal/sandbox/{docker,root_guard}.go` 与 `proto` 支持 `workspace_read_only` + `verify_source_env_id` 只读跨环境验源、`daemon-rpc.v1.json` 与 `daemon-client.mjs` 透传 | Go `-race` 单元测试（验证 `:ro` 参数、`verify_source_env_id` 在 `:rw` 下拒绝、符号链接拒绝）+ 双架构静态构建全绿 |
| **M6.2（内核 Schema 17 + Autopilot & Verifier 引擎 + RPC/UI）** | 人工应用 M6 内核补丁（Schema 17、`automation` 模块、`I15`/`I16`/`F13`/`E26`–`E27`）；落地 `packages/dsh-agent-studio/automation/`（Cron 调度、Webhook 验签、Coder→Verifier 编排、审批超时看门狗）、`autopilot.*` / `verifier.run` RPC、总控工具、SSE 与面板 UI | `kernel_model.py validate` + `check_alignment.py` 0 违规 + `scripts/dev/m6-autopilot-verifier.test.mjs`（`E26`–`E27`）全绿 + 全量离线 CI 绿 |

---

## 6. 待拍板决策清单（M6-D1 – M6-D4）

以下 4 项均给出推荐默认值；如无异议即按默认方案进入实施：

| 编号 | 决策主题 | 推荐方案（默认） | 备选方案 |
| --- | --- | --- | --- |
| **M6-D1** | 入站 Webhook 在 `I5`/`K6` 中的授权模型 | **新增绑定唯一 `owner` 的系统角色 `automation`**：仅限访问 `POST /agent-studio/webhooks/:rule_id`，强制验签 + 重放去重 + 全量审计，绝不开放通用 `owner_rpc` | 不做入站 Webhook，仅保留 Cron + 轮询 |
| **M6-D2** | GitHub / GitLab Webhook 未配 `allowed_senders` 时的默认行为 | **仅写入收件箱（`awaiting_human`）等待人工一键放行**，防止仓库任意外部成员贴标签驱动沙箱；`generic_signed` 因密钥归 owner 独享允许直触 | 默认放行所有仓库协作者事件 |
| **M6-D3** | 无人值守审批超时默认动作 | **默认 `deny`（超时 `300s` 后幂等自动拒绝该工具调用并通知收件箱）**，可选按规则切 `interrupt`；**Schema 硬禁 `auto_allow`** | 超时一律直接 `interrupt` 杀停整条 Run |
| **M6-D4** | 独立只读 Verifier 入口形态 | **同时提供“Autopilot `coder_verifier` 模板”与“对任意工作区一键 `verifier.run`（无需配规则）”**，让日常手动开发也能随时一键拉 `:ro` 交叉审查 | 仅作为 Autopilot 规则内部阶段提供 |
