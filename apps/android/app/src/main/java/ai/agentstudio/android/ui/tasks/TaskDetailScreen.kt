package ai.agentstudio.android.ui.tasks

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkTaskDto
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import ai.agentstudio.android.util.OfflineOutboxStore
import ai.agentstudio.android.util.OutboxItem
import ai.agentstudio.android.util.TaskDetailBundleDto
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun TaskDetailScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    initialTask: WorkTaskDto,
    refreshSignal: Int = 0,
    outboxStore: OfflineOutboxStore? = null,
    onOutboxEnqueued: () -> Unit = {},
    onOpenSession: (sessionId: String, title: String) -> Unit,
    onOpenDiff: (WorkspaceDto) -> Unit = {},
    onOpenPr: (WorkspaceDto) -> Unit = {},
    onDeleted: () -> Unit,
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var task by remember(initialTask.taskId) { mutableStateOf(initialTask) }
    var detail by remember(initialTask.taskId) { mutableStateOf<TaskDetailBundleDto?>(null) }
    var workspaces by remember(profile.id) { mutableStateOf<List<WorkspaceDto>>(emptyList()) }
    var loadingDetail by remember(initialTask.taskId) { mutableStateOf(false) }
    var detailError by remember(initialTask.taskId) { mutableStateOf<String?>(null) }
    var progressDraft by remember(initialTask.taskId) { mutableStateOf("") }
    var busy by remember(initialTask.taskId) { mutableStateOf(false) }
    var confirmDelete by remember(initialTask.taskId) { mutableStateOf(false) }
    var statusMsg by remember(initialTask.taskId) { mutableStateOf<String?>(null) }
    var statusIsError by remember(initialTask.taskId) { mutableStateOf(false) }
    var reloadJob by remember(initialTask.taskId) { mutableStateOf<Job?>(null) }
    var reloadSeq by remember(initialTask.taskId) { mutableStateOf(0) }

    fun setStatus(msg: String?, isErr: Boolean = false) {
        statusMsg = msg
        statusIsError = isErr
    }

    fun reloadDetail(silent: Boolean = false) {
        reloadJob?.cancel()
        val seq = ++reloadSeq
        if (!silent) {
            loadingDetail = true
            detailError = null
        }
        reloadJob = scope.launch {
            try {
                runCatching {
                    coroutineScope {
                        val dDef = async { runCatching { MobileTaskAutonomyOps.loadTaskDetail(repository.rpc, profile, task.taskId) } }
                        val wDef = async { runCatching { repository.loadWorkspaces(profile).workspaces } }
                        val dRes = dDef.await()
                        val wRes = wDef.await()
                        dRes.onSuccess { loaded ->
                            detail = loaded
                            detailError = null
                            if (loaded.task.taskId.isNotBlank()) task = loaded.task
                        }.onFailure { err ->
                            if (err is CancellationException) throw err
                            if (!silent) detailError = err.message ?: "加载任务详情失败"
                        }
                        wRes.onSuccess { workspaces = it }
                    }
                }.onFailure { if (it is CancellationException) throw it }
            } finally {
                if (seq == reloadSeq) loadingDetail = false
            }
        }
    }

    LaunchedEffect(profile.id, task.taskId, refreshSignal) { reloadDetail() }

    val hasLiveRunning = task.liveRunState == "running" || detail?.runs?.any { it.state == "running" } == true
    LaunchedEffect(profile.id, task.taskId, hasLiveRunning) {
        if (!hasLiveRunning) return@LaunchedEffect
        while (true) {
            delay(4_000L)
            reloadDetail(silent = true)
        }
    }

    fun updateField(status: String? = null, priority: String? = null, note: String? = null) {
        if (busy) return
        busy = true
        setStatus(null)
        scope.launch {
            runCatching {
                repository.updateTask(
                    profile = profile,
                    taskId = task.taskId,
                    status = status,
                    priority = priority,
                    progressNote = note,
                )
            }.onSuccess {
                task = task.copy(
                    status = status ?: task.status,
                    priority = priority ?: task.priority,
                    progressNote = note ?: task.progressNote,
                )
                if (note != null) progressDraft = ""
                setStatus("已保存", isErr = false)
            }.onFailure { err ->
                if (outboxStore != null && OfflineOutboxStore.isQueueableOfflineError(err)) {
                    outboxStore.enqueue(OutboxItem(consoleId = profile.id, kind = OfflineOutboxStore.KIND_TASK_UPDATE, targetId = task.taskId, status = status, priority = priority, body = note.orEmpty()))
                    onOutboxEnqueued()
                    task = task.copy(status = status ?: task.status, priority = priority ?: task.priority, progressNote = note ?: task.progressNote)
                    if (note != null) progressDraft = ""
                    setStatus("离线已暂存修改，联网后自动同步", isErr = false)
                } else setStatus(err.message ?: "更新失败", isErr = true)
            }
            busy = false
        }
    }

    val boundWorkspace = remember(workspaces, task.environmentId, detail?.assignee?.workspaceId) {
        val targetId = task.environmentId?.ifBlank { null } ?: detail?.assignee?.workspaceId?.ifBlank { null }
        if (targetId != null) workspaces.firstOrNull { it.workspaceId == targetId } else null
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("T-${task.taskId.take(6).uppercase()}") },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    IconButton(enabled = !loadingDetail && !busy, onClick = { reloadDetail() }) {
                        Icon(Icons.Default.Refresh, contentDescription = "刷新任务详情")
                    }
                    if (!confirmDelete) {
                        TextButton(
                            enabled = !busy,
                            onClick = { confirmDelete = true },
                            colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.onSurfaceVariant),
                        ) { Text("移除") }
                    } else {
                        TextButton(
                            enabled = !busy,
                            onClick = {
                                if (busy) return@TextButton
                                busy = true
                                scope.launch {
                                    runCatching { repository.removeTask(profile, task.taskId) }
                                        .onSuccess { onDeleted() }
                                        .onFailure { setStatus(it.message ?: "移除失败", isErr = true); busy = false; confirmDelete = false }
                                }
                            },
                            colors = ButtonDefaults.textButtonColors(contentColor = StudioColors.Danger),
                        ) { Text("确认移除") }
                    }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .imePadding()
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            if (loadingDetail) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            if (detailError != null) {
                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer), modifier = Modifier.fillMaxWidth()) {
                    Text(detailError!!, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onErrorContainer, modifier = Modifier.padding(10.dp))
                }
            }
            Text(task.title, style = MaterialTheme.typography.titleLarge, fontWeight = FontWeight.SemiBold)

            if (!task.notes.isNullOrBlank()) {
                Card(
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(task.notes!!, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(14.dp))
                }
            }

            if (!task.sessionId.isNullOrBlank()) {
                Button(
                    onClick = { onOpenSession(task.sessionId!!, task.title) },
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("进入关联会话对话") }
            }

            val prBindingId = task.prBindingId?.takeIf { it.isNotBlank() }
            val ciFailing = task.livePrCi in setOf("failed", "failing", "error")
            if (boundWorkspace != null || prBindingId != null) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    if (boundWorkspace != null) {
                        OutlinedButton(onClick = { onOpenDiff(boundWorkspace) }) { Text("查看 Diff") }
                        OutlinedButton(onClick = { onOpenPr(boundWorkspace) }) {
                            Text(if (!task.livePrCi.isNullOrBlank()) "PR · ${task.livePrCi}" else "PR 中心")
                        }
                    }
                    if (prBindingId != null && ciFailing) {
                        FilledTonalButton(
                            enabled = !busy,
                            onClick = {
                                if (busy) return@FilledTonalButton
                                busy = true; setStatus(null)
                                scope.launch {
                                    runCatching { MobileTaskAutonomyOps.triggerPrFix(repository.rpc, profile, prBindingId) }
                                        .onSuccess { setStatus("已触发 CI 自动修复", isErr = false); reloadDetail(silent = true) }
                                        .onFailure { setStatus(it.message ?: "触发 CI 修复失败", isErr = true) }
                                    busy = false
                                }
                            },
                        ) { Text("一键修 CI") }
                    }
                }
            }

            Text("状态", style = MaterialTheme.typography.labelLarge)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                val allowedStatuses = when (task.status) {
                    "done" -> setOf("done", "todo", "in_progress")
                    "cancelled" -> setOf("cancelled", "todo")
                    else -> setOf("todo", "in_progress", "waiting_human", "blocked", "done", "cancelled")
                }
                val statuses = listOf(
                    "todo" to "待办",
                    "in_progress" to "进行中",
                    "waiting_human" to "待你处理",
                    "blocked" to "已阻塞",
                    "done" to "已完成",
                    "cancelled" to "已取消",
                )
                for ((code, label) in statuses) {
                    val canSelect = !busy && (code in allowedStatuses)
                    FilterChip(
                        selected = task.status == code,
                        enabled = canSelect,
                        onClick = { if (code != task.status && canSelect) updateField(status = code) },
                        label = { Text(label) },
                    )
                }
            }

            Text("优先级", style = MaterialTheme.typography.labelLarge)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                for ((code, label) in listOf("high" to "高优先", "normal" to "普通", "low" to "低优先")) {
                    FilterChip(
                        selected = task.priority == code,
                        enabled = !busy,
                        onClick = { if (code != task.priority) updateField(priority = code) },
                        label = { Text(label) },
                    )
                }
            }

            if (!task.progressNote.isNullOrBlank()) {
                Text("最新进展", style = MaterialTheme.typography.labelLarge)
                Card(
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(task.progressNote!!, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(12.dp))
                }
            }

            OutlinedTextField(
                value = progressDraft,
                onValueChange = { progressDraft = it },
                label = { Text("追加进展备注") },
                minLines = 2,
                modifier = Modifier.fillMaxWidth(),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton(
                    onClick = {
                        val merged = listOfNotNull(task.progressNote?.takeIf { it.isNotBlank() }, progressDraft.trim())
                            .joinToString(" · ")
                        updateField(note = merged.takeLast(1100))
                    },
                    enabled = !busy && progressDraft.isNotBlank(),
                ) { Text("保存进展") }
                if (statusMsg != null) {
                    Text(
                        statusMsg!!,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (statusIsError) MaterialTheme.colorScheme.error else StudioColors.Accent,
                    )
                }
            }

            TaskAutonomyDispatchCard(
                assignee = detail?.assignee,
                autoReviewGate = detail?.autoReviewGate ?: true,
                workspaces = workspaces,
                busy = busy,
                onDispatch = { wsId, backend, prompt, autoGate ->
                    if (busy) return@TaskAutonomyDispatchCard
                    busy = true; setStatus(null)
                    scope.launch {
                        runCatching {
                            MobileTaskAutonomyOps.dispatchTaskAgent(repository.rpc, profile, task.taskId, wsId, backend, extraPrompt = prompt, autoReviewGate = autoGate)
                        }.onSuccess { res ->
                            if (res.task.taskId.isNotBlank()) task = res.task
                            setStatus("已派发 ${res.assignee?.label ?: backend} 自动执行", isErr = false)
                            reloadDetail(silent = true)
                        }.onFailure { setStatus(it.message ?: "派发 Agent 失败", isErr = true) }
                        busy = false
                    }
                },
            )

            TaskSubtasksCard(
                subtasks = detail?.subtasks ?: emptyList(),
                busy = busy,
                onAdd = { title, clearDraft ->
                    if (busy) return@TaskSubtasksCard
                    busy = true; setStatus(null)
                    scope.launch {
                        runCatching { MobileTaskAutonomyOps.mutateSubtask(repository.rpc, profile, task.taskId, "add", title = title) }
                            .onSuccess { list ->
                                detail = (detail ?: TaskDetailBundleDto(task = task)).copy(subtasks = list)
                                clearDraft()
                            }
                            .onFailure { setStatus(it.message ?: "添加子任务失败", isErr = true) }
                        busy = false
                    }
                },
                onToggle = { st ->
                    if (busy) return@TaskSubtasksCard
                    busy = true; setStatus(null)
                    scope.launch {
                        runCatching { MobileTaskAutonomyOps.mutateSubtask(repository.rpc, profile, task.taskId, "toggle", subtaskId = st.id, done = !st.done) }
                            .onSuccess { list -> detail = (detail ?: TaskDetailBundleDto(task = task)).copy(subtasks = list) }
                            .onFailure { setStatus(it.message ?: "更新子任务失败", isErr = true) }
                        busy = false
                    }
                },
                onRemove = { st ->
                    if (busy) return@TaskSubtasksCard
                    busy = true; setStatus(null)
                    scope.launch {
                        runCatching { MobileTaskAutonomyOps.mutateSubtask(repository.rpc, profile, task.taskId, "remove", subtaskId = st.id) }
                            .onSuccess { list -> detail = (detail ?: TaskDetailBundleDto(task = task)).copy(subtasks = list) }
                            .onFailure { setStatus(it.message ?: "删除子任务失败", isErr = true) }
                        busy = false
                    }
                },
            )

            TaskCommentsCard(
                comments = detail?.comments ?: emptyList(),
                busy = busy,
                onAddComment = { body, clearDraft ->
                    if (busy) return@TaskCommentsCard
                    busy = true; setStatus(null)
                    scope.launch {
                        runCatching { MobileTaskAutonomyOps.addTaskComment(repository.rpc, profile, task.taskId, body) }
                            .onSuccess { list ->
                                detail = (detail ?: TaskDetailBundleDto(task = task)).copy(comments = list)
                                clearDraft()
                            }
                            .onFailure { err ->
                                if (outboxStore != null && OfflineOutboxStore.isQueueableOfflineError(err)) {
                                    outboxStore.enqueue(OutboxItem(consoleId = profile.id, kind = OfflineOutboxStore.KIND_TASK_COMMENT, targetId = task.taskId, body = body))
                                    onOutboxEnqueued()
                                    clearDraft()
                                    setStatus("离线已暂存评论，联网后自动提交", isErr = false)
                                } else setStatus(err.message ?: "发表评论失败", isErr = true)
                            }
                        busy = false
                    }
                },
            )

            detail?.let { d ->
                TaskRunsAndArtifactsCard(
                    runs = d.runs,
                    artifacts = d.artifacts,
                    totalCostUsd = d.totalCostUsd,
                    onOpenSession = onOpenSession,
                )
            }

            Spacer(Modifier.height(16.dp))
        }
    }
}
