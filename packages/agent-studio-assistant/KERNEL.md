# 系统内核：assistant

> **由 `kernel.yaml` 生成（内核元模型 v2），不要手改。** 改内核就改 `kernel.yaml`，再运行 `python3 .kernel-map/bin/kernel_model.py render --write`。
> **状态：** 已确认 · 2026-12-30 · 元素 52 · 待决问题 0 · 未经人确认 0
> **给 AI：** 紧凑版：每一行都是硬约束，用编号引用；肉体可自由实现，其余只能提议修改；代码要和锚点配对。

## 0. 维度

| 维度 | 状态 | | 维度 | 状态 |
| --- | --- | --- | --- | --- |
| K1 术语 | 已定 | | K8 失败语义 | 已定 |
| K2 实体与数据 | 已定 | | K9 对外契约 | 已定 |
| K3 边界 | 已定 | | K10 外部依赖 | 不适用：纯 Node 零外部服务/网络依赖领域引擎（N1），不直连外部网络或第三方 API，仅使用 control_plane.exports 暴露的轻量 Store/StudioError/redact 原语 |
| K4 状态与迁移 | 已定 | | K11 数据生命周期 | 已定 |
| K5 不变量 | 已定 | | K12 质量约束 | 已定 |
| K6 权限与归属 | 已定 | | K13 验收例子 | 已定 |
| K7 一致性与并发 | 已定 | |  |  |

## 1. 系统做什么

纯 Node 零 DSH 依赖（N1）业务 L1/L2 核心：L1 长期记忆、无工具只读分诊、零进程过夜检查点与跨工作区目标任务；L2 零 eval 声明式 Playbook 与确定性 op_id 分离异步编排引擎。

**刻意不做（边界）：** 禁分诊态写记忆/改任务/跨项目发指令（Q16）；禁中控加载第三方 JS/eval Playbook（Q15）；禁明文密钥落记忆/任务/黑板；禁挂起活进程等过夜审批（Q17）；零 DSH 依赖（N1）

### 核心场景（用户旅程）

- **S1 L1 · 长期记忆与跨工作区目标**（owner）：`manageAssistantMemory` → `manageAssistantTask` ⇒ 拒明文与分诊态写入，确认与删除仅 owner
- **S2 L1 · 无工具只读分诊与零进程检查点**（assistant_triage）：`ingestTriageEvent` → `parkAndResumeCheckpoint` ⇒ 数据信封隔离外源输入，唤醒校验 HEAD 防 TOCTOU
- **S3 L2 · 声明式 Playbook 与分离异步编排**（owner）：`managePlaybook` → `executeDetachedWorkflow` ⇒ 权限只减不增，重启幂等续跑，冲突参数立拒

## 2. 名词：系统是什么

### K1 术语

_（无）_

### K2 值类型

| 值类型 | 语义 | 说明 | 锚点 |
| --- | --- | --- | --- |
| `MemoryScope` | enum（global / project） | 记忆作用域 | `schema.mjs::MemoryScope` |
| `MemoryCategory` | enum（preference / decision / fact / contact / workflow_note） | 记忆类别 | `schema.mjs::MemoryCategory` |
| `TriagePriority` | enum（urgent / action / info / noise） | 分诊优先级 | `schema.mjs::TriagePriority` |
| `TaskPriority` | enum（high / normal / low） | 目标任务优先级 | `schema.mjs::TaskPriority` |
| `StageKind` | enum（agent / verify_ro / human_gate / parallel） | 编排阶段类型 | `schema.mjs::StageKind` |
| `ParallelIsolation` | enum（shared / worktree） | 并行任务隔离模式 | `schema.mjs::ParallelIsolation` |

### K2 对象

| 对象 | 属性（键加粗） | 模块 | 持久化 | 锚点 |
| --- | --- | --- | --- | --- |
| `AssistantMemory` | **id: string** [immutable] · principal_id: string [immutable] · scope: MemoryScope · category: MemoryCategory · mem_key: string · confirmed: bool | assistant_schema | 是 | `schema.mjs::studio_memory_entries` |
| `TriageItem` | **id: string** [immutable] · principal_id: string [immutable] · source_kind: string [immutable] · priority: TriagePriority · state: TriageState | assistant_schema | 是 | `schema.mjs::studio_triage_items` |
| `HumanCheckpoint` | **id: string** [immutable] · principal_id: string [immutable] · workflow_run_id: string? · expected_head_sha: string? · state: HumanCheckpointState | assistant_schema | 是 | `schema.mjs::studio_human_checkpoints` |
| `AssistantTask` | **id: string** [immutable] · principal_id: string [immutable] · title: string · priority: TaskPriority · status: TaskStatus | assistant_schema | 是 | `schema.mjs::studio_assistant_tasks` |
| `Playbook` | **id: string** [immutable] · principal_id: string [immutable] · name: string · stage_kinds: [StageKind] · parallel_isolation: ParallelIsolation · stages_count: int | assistant_schema | 是 | `schema.mjs::studio_playbooks` |
| `WorkflowRun` | **id: string** [immutable] · principal_id: string [immutable] · op_id: string [immutable] · playbook_id: string [immutable] · workflow_status: WorkflowStatus · current_stage_id: string? | assistant_schema | 是 | `schema.mjs::studio_workflow_runs` |

### K2 关系

| 关系 | 方向 | 基数 | 经由 | 删除时 | 说明 |
| --- | --- | --- | --- | --- | --- |
| `workflow_playbook` | WorkflowRun → Playbook | n:1 | playbook_id | — | 编排运行固化快照来源 Playbook |
| `checkpoint_workflow` | HumanCheckpoint → WorkflowRun | n:1 | workflow_run_id | — | 过夜检查点可关联暂停中的编排运行 |

### K3 边界

| 模块 | 层 | 负责 | 路径 | 可以依赖（白名单） |
| --- | --- | --- | --- | --- |
| `assistant_schema` | 内核 | L1/L2 状态枚举、常量与表符号（零依赖内核） | `schema.mjs` | （不依赖任何模块） |
| `sanitize` | 内核 | 跨系统复用的外源文本清洗与明文密文检测擦除 | `sanitize.mjs` | （不依赖任何模块） |
| `personal_assistant` | 树枝 | L1 长期记忆、无工具分诊、过夜检查点与跨工作区目标任务 | `l1/` | assistant_schema, sanitize |
| `workflow_shell` | 树枝 | L2 声明式 Playbook 校验与分离异步编排引擎 | `l2/` | assistant_schema, sanitize |
| `assistant_entry` | 树枝 | 对外装配导出（index.mjs） | `index.mjs` | assistant_schema, sanitize, personal_assistant, workflow_shell |

## 3. 动词：系统怎么变

### K4 状态与迁移

**`TriageState`**（`TriageItem.state`）：open（待处理）；dismissed（已忽略）；promoted（已升级处理）。初始 open；终止 dismissed, promoted。状态只能在 `l1/assistant-triage.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::TriageState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| open → dismissed | `ingestTriageEvent` | assistant_triage, owner | — |
| open → promoted | `ingestTriageEvent` | assistant_triage, owner | — |

**`HumanCheckpointState`**（`HumanCheckpoint.state`）：sleeping_awaiting_human（停泊待人工）；resumed（已唤醒）；cancelled（已取消）；expired（已过期）。初始 sleeping_awaiting_human；终止 resumed, cancelled, expired。状态只能在 `l1/assistant-checkpoints.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::HumanCheckpointState`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| sleeping_awaiting_human → resumed | `parkAndResumeCheckpoint` | owner, assistant_action | — |
| sleeping_awaiting_human → cancelled | `parkAndResumeCheckpoint` | owner, assistant_action | — |
| sleeping_awaiting_human → expired | `parkAndResumeCheckpoint` | owner, assistant_action | — |

**`TaskStatus`**（`AssistantTask.status`）：todo（待开始）；in_progress（进行中）；waiting_human（待人工）；blocked（受阻）；done（已完成）；cancelled（已取消）。初始 todo；终止 —。状态只能在 `l1/assistant-tasks.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::TaskStatus`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| todo → in_progress | `manageAssistantTask` | owner, assistant_action | — |
| todo → waiting_human | `manageAssistantTask` | owner, assistant_action | — |
| todo → blocked | `manageAssistantTask` | owner, assistant_action | — |
| todo → done | `manageAssistantTask` | owner, assistant_action | — |
| todo → cancelled | `manageAssistantTask` | owner, assistant_action | — |
| in_progress → todo | `manageAssistantTask` | owner, assistant_action | — |
| in_progress → waiting_human | `manageAssistantTask` | owner, assistant_action | — |
| in_progress → blocked | `manageAssistantTask` | owner, assistant_action | — |
| in_progress → done | `manageAssistantTask` | owner, assistant_action | — |
| in_progress → cancelled | `manageAssistantTask` | owner, assistant_action | — |
| waiting_human → todo | `manageAssistantTask` | owner, assistant_action | — |
| waiting_human → in_progress | `manageAssistantTask` | owner, assistant_action | — |
| waiting_human → blocked | `manageAssistantTask` | owner, assistant_action | — |
| waiting_human → done | `manageAssistantTask` | owner, assistant_action | — |
| waiting_human → cancelled | `manageAssistantTask` | owner, assistant_action | — |
| blocked → todo | `manageAssistantTask` | owner, assistant_action | — |
| blocked → in_progress | `manageAssistantTask` | owner, assistant_action | — |
| blocked → waiting_human | `manageAssistantTask` | owner, assistant_action | — |
| blocked → done | `manageAssistantTask` | owner, assistant_action | — |
| blocked → cancelled | `manageAssistantTask` | owner, assistant_action | — |
| done → todo | `manageAssistantTask` | owner, assistant_action | — |
| done → in_progress | `manageAssistantTask` | owner, assistant_action | — |
| cancelled → todo | `manageAssistantTask` | owner, assistant_action | — |

**`WorkflowStatus`**（`WorkflowRun.workflow_status`）：queued（排队）；running（运行中）；sleeping_awaiting_human（停泊待人工）；completed（完成）；failed（失败）；cancelled（已取消）。初始 queued；终止 completed, failed, cancelled。状态只能在 `l2/workflow-engine.mjs`, `l2/workflow-helpers.mjs` 里写入；其余迁移一律非法。锚点 `schema.mjs::WorkflowStatus`

| 迁移 | 由动作 | 谁能触发 | 前置规则 |
| --- | --- | --- | --- |
| queued → running | `executeDetachedWorkflow` | owner, assistant_action | — |
| running → sleeping_awaiting_human | `executeDetachedWorkflow` | owner, assistant_action | — |
| sleeping_awaiting_human → running | `executeDetachedWorkflow` | owner, assistant_action | — |
| running → completed | `executeDetachedWorkflow` | owner, assistant_action | — |
| running → failed | `executeDetachedWorkflow` | owner, assistant_action | — |
| queued → cancelled | `executeDetachedWorkflow` | owner, assistant_action | — |
| running → cancelled | `executeDetachedWorkflow` | owner, assistant_action | — |
| sleeping_awaiting_human → cancelled | `executeDetachedWorkflow` | owner, assistant_action | — |
| sleeping_awaiting_human → failed | `executeDetachedWorkflow` | owner, assistant_action | — |

### 动作

| 动作 | 做什么 | 作用于 | 效果 | 前置 | 调用 | 模块 | 锚点 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `manageAssistantMemory()` | 写入、提议草稿、确认、归档、压缩与删除分层记忆，拒明文密钥与分诊态写入 | AssistantMemory | 创建 AssistantMemory；改 AssistantMemory.confirmed, AssistantMemory.mem_key | — | — | personal_assistant | `l1/assistant-memory.mjs::AssistantMemoryService` |
| `manageAssistantTask()` | 创建、推进、关联环境/会话/编排与删除目标任务，禁分诊态写与明文密钥 | AssistantTask | TaskStatus: todo→in_progress；TaskStatus: todo→waiting_human；TaskStatus: todo→blocked；TaskStatus: todo→done；TaskStatus: todo→cancelled；TaskStatus: in_progress→todo；TaskStatus: in_progress→waiting_human；TaskStatus: in_progress→blocked；TaskStatus: in_progress→done；TaskStatus: in_progress→cancelled；TaskStatus: waiting_human→todo；TaskStatus: waiting_human→in_progress；TaskStatus: waiting_human→blocked；TaskStatus: waiting_human→done；TaskStatus: waiting_human→cancelled；TaskStatus: blocked→todo；TaskStatus: blocked→in_progress；TaskStatus: blocked→waiting_human；TaskStatus: blocked→done；TaskStatus: blocked→cancelled；TaskStatus: done→todo；TaskStatus: done→in_progress；TaskStatus: cancelled→todo；创建 AssistantTask；改 AssistantTask.title, AssistantTask.priority | — | — | personal_assistant | `l1/assistant-tasks.mjs::AssistantTaskService` |
| `ingestTriageEvent()` | 清洗归并外部高频事件、落库分诊建议并按 owner 指令解决或升级 | TriageItem | TriageState: open→dismissed；TriageState: open→promoted；创建 TriageItem；改 TriageItem.priority | — | — | personal_assistant | `l1/assistant-triage.mjs::AssistantTriageService` |
| `parkAndResumeCheckpoint()` | 在阶段边界零进程停泊并持久化 git_ref/expected_head_sha，唤醒强核验 HEAD 防 TOCTOU | HumanCheckpoint | HumanCheckpointState: sleeping_awaiting_human→resumed；HumanCheckpointState: sleeping_awaiting_human→cancelled；HumanCheckpointState: sleeping_awaiting_human→expired；创建 HumanCheckpoint；改 HumanCheckpoint.expected_head_sha | — | — | personal_assistant | `l1/assistant-checkpoints.mjs::parkHumanCheckpoint` |
| `managePlaybook()` | 校验零 eval 声明式编排配置包、导入导出并与 Project 策略交集裁剪 | Playbook | 创建 Playbook；改 Playbook.name, Playbook.stages_count | — | — | workflow_shell | `l2/playbook-registry.mjs::PlaybookRegistry` |
| `executeDetachedWorkflow(op_id: string)` | 以 op_id 幂等启动多阶段编排、支持重启续跑、并行 worktree 隔离与过夜停泊恢复 | Playbook, WorkflowRun | [编排]；WorkflowStatus: queued→running；WorkflowStatus: running→sleeping_awaiting_human；WorkflowStatus: sleeping_awaiting_human→running；WorkflowStatus: running→completed；WorkflowStatus: running→failed；WorkflowStatus: queued→cancelled；WorkflowStatus: running→cancelled；WorkflowStatus: sleeping_awaiting_human→cancelled；WorkflowStatus: sleeping_awaiting_human→failed；创建 WorkflowRun；改 WorkflowRun.current_stage_id | — | — | workflow_shell | `l2/workflow-engine.mjs::WorkflowEngine` |

### K5 规则

| 编号 | 类型 | 规则 | 约束 | 为什么 | 由什么强制 |
| --- | --- | --- | --- | --- | --- |
| I18 | 不变量 | 记忆与任务安全边界：分诊态禁写记忆/任务，明文密钥立拒，草稿确认、硬删除及终态任务重开（复检开放上限）仅 owner（Q21） | AssistantMemory.confirmed, AssistantTask.title | 阻断外源注入投毒长期记忆与任务表（Q16） | `l1/assistant-memory.mjs::containsPlaintextSecret`, `l1/assistant-memory.mjs::AssistantMemoryService`, `l1/assistant-tasks.mjs::AssistantTaskService` |
| I19 | 不变量 | 无工具只读分诊与零进程检查点：外源建议数据信封隔离，过夜唤醒校验 HEAD 防 TOCTOU | TriageItem.priority, HumanCheckpoint.expected_head_sha | 防止外源提示注入劫持主助手及晨醒代码漂移错跑（Q14/Q17） | `l1/assistant-triage.mjs::wrapUntrustedTriageItems`, `l1/assistant-checkpoints.mjs::parkHumanCheckpoint`, `l1/assistant-checkpoints.mjs::resumeHumanCheckpoint` |
| I20 | 不变量 | 纯声明式零 eval Playbook 与权限只减不增：禁代码键与越权字段，按 Project 策略交集裁剪 | Playbook.name | 杜绝第三方可执行代码进入中控并守住最小权限（Q15） | `l2/playbook-registry.mjs::validatePlaybookSpec`, `l2/playbook-registry.mjs::intersectPlaybookWithPolicy` |
| I21 | 不变量 | 分离异步编排幂等续跑：op_id 幂等且重放核验参数一致，阶段级确定性 op_id 跨重启续接 | WorkflowRun.op_id, WorkflowRun.current_stage_id | 消除同步重启即死与重复派发风险（Q15） | `l2/workflow-helpers.mjs::deterministicStageOpId`, `l2/workflow-engine.mjs::WorkflowEngine` |

不变量由谁守住：改了它约束的数据的动作，都可能让它不成立。

| 不变量 | 可能破坏它的动作 | 怎么守住 |
| --- | --- | --- |
| I18 | manageAssistantMemory（创建 AssistantMemory、写 AssistantMemory.confirmed；例子 E32）；manageAssistantTask（创建 AssistantTask、写 AssistantTask.title；例子 E33） | 这些动作都要调用 `containsPlaintextSecret`, `AssistantMemoryService`, `AssistantTaskService`（检查器核对） |
| I19 | ingestTriageEvent（创建 TriageItem、写 TriageItem.priority；例子 E34）；parkAndResumeCheckpoint（创建 HumanCheckpoint、写 HumanCheckpoint.expected_head_sha；例子 E35） | 这些动作都要调用 `wrapUntrustedTriageItems`, `parkHumanCheckpoint`, `resumeHumanCheckpoint`（检查器核对） |
| I20 | managePlaybook（创建 Playbook、写 Playbook.name；例子 E36） | 这些动作都要调用 `validatePlaybookSpec`, `intersectPlaybookWithPolicy`（检查器核对） |
| I21 | executeDetachedWorkflow（创建 WorkflowRun、写 WorkflowRun.current_stage_id；例子 E37, E38） | 这些动作都要调用 `deterministicStageOpId`, `WorkflowEngine`（检查器核对） |

### K6 权限与归属

| 角色 | 类型 | 是谁 | 能触发的动作 |
| --- | --- | --- | --- |
| `owner` | human | 唯一人类所有者（记忆确认、任务删除、Playbook 治理与过夜唤醒最终授权者） | manageAssistantMemory, manageAssistantTask, ingestTriageEvent, parkAndResumeCheckpoint, managePlaybook, executeDetachedWorkflow |
| `assistant_action` | system | 受人类驱动的个人助手行动角色（禁自批、禁确认草稿、禁删记忆/任务、禁改 Playbook） | manageAssistantMemory, manageAssistantTask, parkAndResumeCheckpoint, executeDetachedWorkflow |
| `assistant_triage` | system | 外部高频事件无工具只读分诊角色（仅写分诊建议，禁写记忆/任务与跨项目指令） | ingestTriageEvent |

| 对象 | 归属属性 | 租户属性 | 谁看得见 |
| --- | --- | --- | --- |
| `AssistantMemory` | principal_id | — | owner, assistant_action |
| `TriageItem` | principal_id | — | owner, assistant_action, assistant_triage |
| `HumanCheckpoint` | principal_id | — | owner, assistant_action |
| `AssistantTask` | principal_id | — | owner, assistant_action |
| `Playbook` | principal_id | — | owner, assistant_action |
| `WorkflowRun` | principal_id | — | owner, assistant_action |

### K7 一致性与并发

| 动作 | 原子 | 幂等键 | 并发控制 |
| --- | --- | --- | --- |
| `manageAssistantMemory` | 是 | none | none |
| `manageAssistantTask` | 是 | none | none |
| `ingestTriageEvent` | 是 | none | none |
| `parkAndResumeCheckpoint` | 是 | none | none |
| `managePlaybook` | 是 | none | none |
| `executeDetachedWorkflow` | 是 | op_id | none |

### K8 失败语义

| 编号 | 动作 | 原因 | 系统行为 | 对象停在 | 用户看到 | 错误类型 |
| --- | --- | --- | --- | --- | --- | --- |
| F15 | manageAssistantMemory, manageAssistantTask | rejected（违反 I18） | fail | — | memory-secret-forbidden / task-secret-rejected / triage-memory-write-forbidden / owner-only-governance | — |
| F16 | ingestTriageEvent, parkAndResumeCheckpoint | conflict（违反 I19） | fail | HumanCheckpointState.expired | checkpoint-head-drift / checkpoint-expired | — |
| F17 | managePlaybook | rejected（违反 I20） | fail | — | playbook-eval-forbidden / playbook-policy-denied | — |
| F18 | executeDetachedWorkflow | conflict（违反 I21） | fail | WorkflowStatus.failed | op-id-conflict / workflow-policy-denied | — |

## 4. 承诺：对外承诺了什么（不可逆）

### K9 对外契约

| 契约 | 形式 | 暴露 | 唯一来源 | 兼容策略 | 谁在依赖 |
| --- | --- | --- | --- | --- | --- |
| `assistant_api` | lib | manageAssistantMemory, manageAssistantTask, ingestTriageEvent, parkAndResumeCheckpoint, managePlaybook, executeDetachedWorkflow | `index.mjs` | 只增不改 | control_plane, extensions |

### K10 外部依赖

不适用：纯 Node 零外部服务/网络依赖领域引擎（N1），不直连外部网络或第三方 API，仅使用 control_plane.exports 暴露的轻量 Store/StudioError/redact 原语

### K11 数据生命周期

| 对象 | 保留 | 删除 | 迁移 | 存量体检 |
| --- | --- | --- | --- | --- |
| `AssistantMemory` | 归档或 owner 显式删除前保留 | soft | — | — |
| `TriageItem` | 解决或清理前保留 | soft | — | — |
| `HumanCheckpoint` | 唤醒、取消或过期前持久保留 | soft | — | — |
| `AssistantTask` | 完成或 owner 删除前保留 | hard | — | — |
| `Playbook` | 删除前保留，内置默认不可删 | hard | — | — |
| `WorkflowRun` | 终态持久化留档 | hard | — | — |

### K12 质量约束

| 编号 | 指标 | 阈值 | 约束谁 | 怎么测 |
| --- | --- | --- | --- | --- |
| N1 | 依赖与行数 | 0 DSH 依赖 / <=450 行 | 整个系统 | `acceptance/assistant-acceptance.test.mjs` |

## 5. 证据：怎么知道它是对的

### K13 验收例子（测试在 `acceptance/`，测试名或注释里带编号）

**主场景用例**

- **E32** [S1] 给定记忆写入与分诊态拦截，当 `manageAssistantMemory`，则拒明文/拒分诊写/草稿需 owner 确认（I18）。（验证 I18）
- **E33** [S1] 给定跨工作区目标创建与推进，当 `manageAssistantTask`，则拒分诊写/拒明文/删除仅 owner（I18）。（结束于 TaskStatus.done · 验证 I18）
- **E34** [S2] 给定外部高频事件入队，当 `ingestTriageEvent`，则去重清洗并用随机 nonce 信封包裹（I19）。（结束于 TriageState.promoted · 验证 I19）
- **E35** [S2] 给定过夜零进程检查点唤醒，当 `parkAndResumeCheckpoint`，则HEAD 漂移 fail-closed 拒恢复（I19）。（结束于 HumanCheckpointState.resumed · 验证 I19）
- **E36** [S3] 给定含代码字段的外部 Playbook，当 `managePlaybook`，则立拒 eval 并按 Project 策略交集裁剪（I20）。（验证 I20）
- **E37** [S3] 给定分离异步编排与重启续跑，当 `executeDetachedWorkflow`，则start 即返且确定性 op_id 幂等续跑（I21）。（结束于 WorkflowStatus.running · 验证 I21）
- **E38** [S3] 给定同 op_id 篡改参数重放，当 `executeDetachedWorkflow`，则冲突立拒不静默复用（I21）。（验证 I21）

## 6. 肉体（可以整块重新生成）

只要满足以上各节，下面这些模块的内部实现由 AI 决定；验收看行为，不审实现：`personal_assistant`（l1/）、`workflow_shell`（l2/）、`assistant_entry`（index.mjs）。

## 7. 与“平均项目”不同的决定

_（无）_

## 8. 决定

### 待决问题

_（无）_
