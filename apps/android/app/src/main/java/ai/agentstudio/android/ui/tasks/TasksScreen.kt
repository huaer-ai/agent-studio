package ai.agentstudio.android.ui.tasks

import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkTaskDto
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import ai.agentstudio.android.util.OfflineOutboxStore
import ai.agentstudio.android.util.OutboxItem
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

data class TaskColumnMeta(
    val id: String,
    val label: String,
    val dotColor: Color,
    val statuses: Set<String>,
)

val KANBAN_COLUMNS = listOf(
    TaskColumnMeta("todo", "待办", Color(0xFF6B7280), setOf("todo")),
    TaskColumnMeta("in_progress", "进行中", StudioColors.Accent, setOf("in_progress")),
    TaskColumnMeta("waiting_human", "待你处理", StudioColors.Warn, setOf("waiting_human", "blocked")),
    TaskColumnMeta("done", "已完成", StudioColors.Ok, setOf("done", "cancelled")),
)

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun TasksScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    refreshSignal: Int,
    snapshotCache: LocalSnapshotCache? = null,
    outboxStore: OfflineOutboxStore? = null,
    onOutboxEnqueued: () -> Unit = {},
    autoOpenCreate: Boolean = false,
    onAutoOpenCreateConsumed: () -> Unit = {},
    onOpenTask: (WorkTaskDto) -> Unit,
    onOpenSession: (sessionId: String, title: String) -> Unit = { _, _ -> },
) {
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val cached = remember(profile.id, snapshotCache) { snapshotCache?.loadTasks(profile.id) }
    var tasks by remember(profile.id) { mutableStateOf(cached?.tasks ?: emptyList()) }
    var projects by remember(profile.id) { mutableStateOf(cached?.projects ?: emptyList()) }
    var workspaces by remember(profile.id) { mutableStateOf<List<WorkspaceDto>>(emptyList()) }
    var selectedProjectId by remember(profile.id) { mutableStateOf<String?>(null) }
    var selectedColId by remember(profile.id) { mutableStateOf("in_progress") }
    var autoPickedInitialCol by remember(profile.id) { mutableStateOf(false) }
    var searchQuery by remember(profile.id) { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var busyTaskId by remember(profile.id) { mutableStateOf<String?>(null) }
    var creatingTask by remember(profile.id) { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var noticeMsg by remember { mutableStateOf<String?>(null) }
    var showCreate by remember { mutableStateOf(false) }
    var dispatchTarget by remember(profile.id) { mutableStateOf<WorkTaskDto?>(null) }
    var reloadJob by remember { mutableStateOf<Job?>(null) }

    LaunchedEffect(autoOpenCreate) {
        if (autoOpenCreate) {
            showCreate = true
            onAutoOpenCreateConsumed()
        }
    }

    fun reload() {
        reloadJob?.cancel()
        loading = true
        errorMsg = null
        reloadJob = scope.launch {
            runCatching {
                coroutineScope {
                    val pDef = async { runCatching { repository.loadProjects(profile) }.getOrDefault(emptyList()) }
                    val tDef = async { repository.loadTasks(profile, includeClosed = true) }
                    val wDef = async { runCatching { repository.loadWorkspaces(profile).workspaces } }
                    val loadedProjects = pDef.await()
                    val loadedTasks = tDef.await()
                    val wRes = wDef.await()
                    projects = loadedProjects
                    tasks = loadedTasks
                    wRes.onSuccess { workspaces = it }
                    snapshotCache?.saveTasks(profile.id, loadedTasks, loadedProjects)
                    if (!autoPickedInitialCol && loadedTasks.isNotEmpty()) {
                        autoPickedInitialCol = true
                        val curCol = KANBAN_COLUMNS.firstOrNull { it.id == selectedColId }
                        if (curCol == null || loadedTasks.none { it.status in curCol.statuses }) {
                            val preferred = listOf("waiting_human", "in_progress", "todo", "done")
                            val firstNonEmpty = preferred.firstOrNull { colId ->
                                val col = KANBAN_COLUMNS.firstOrNull { it.id == colId }
                                col != null && loadedTasks.any { it.status in col.statuses }
                            }
                            if (firstNonEmpty != null) selectedColId = firstNonEmpty
                        }
                    }
                }
            }.onFailure {
                if (it is CancellationException) throw it
                errorMsg = it.message ?: "加载任务失败（显示本地缓存）"
            }
            loading = false
        }
    }

    LaunchedEffect(profile.id, profile.origin, refreshSignal) { reload() }

    val projectScoped = remember(tasks, selectedProjectId, searchQuery) {
        val q = searchQuery.trim().lowercase()
        tasks.filter { t ->
            val matchProj = when (selectedProjectId) {
                null -> true
                "__none__" -> t.projectId.isNullOrBlank()
                else -> t.projectId == selectedProjectId
            }
            val matchQuery = q.isEmpty() ||
                t.title.lowercase().contains(q) ||
                t.progressNote.orEmpty().lowercase().contains(q) ||
                t.nextStep.orEmpty().lowercase().contains(q) ||
                t.workspaceName.orEmpty().lowercase().contains(q)
            matchProj && matchQuery
        }
    }
    val activeCol = KANBAN_COLUMNS.firstOrNull { it.id == selectedColId } ?: KANBAN_COLUMNS.first()
    val shownTasks = remember(projectScoped, activeCol) {
        projectScoped.filter { it.status in activeCol.statuses }
    }

    Scaffold(
        floatingActionButton = {
            FloatingActionButton(
                onClick = {
                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                    showCreate = true
                },
            ) { Icon(Icons.Default.Add, contentDescription = "新建任务") }
        },
    ) { innerPadding ->
        Column(modifier = Modifier.fillMaxSize().padding(innerPadding)) {
            if (loading) LinearProgressIndicator(modifier = Modifier.fillMaxWidth())

            OutlinedTextField(
                value = searchQuery,
                onValueChange = { searchQuery = it },
                placeholder = { Text("搜索任务标题、工作区或进展…") },
                leadingIcon = { Icon(Icons.Default.Search, contentDescription = null, modifier = Modifier.size(18.dp)) },
                trailingIcon = {
                    if (searchQuery.isNotEmpty()) {
                        IconButton(onClick = { searchQuery = "" }) {
                            Icon(Icons.Default.Close, contentDescription = "清除搜索", modifier = Modifier.size(16.dp))
                        }
                    }
                },
                singleLine = true,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
            )

            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(selected = selectedProjectId == null, onClick = { selectedProjectId = null }, label = { Text("全部任务 (${tasks.size})") })
                FilterChip(selected = selectedProjectId == "__none__", onClick = { selectedProjectId = "__none__" }, label = { Text("无项目") })
                for (p in projects.filter { it.state != "archived" }) {
                    FilterChip(selected = selectedProjectId == p.projectId, onClick = { selectedProjectId = p.projectId }, label = { Text(p.name) })
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (col in KANBAN_COLUMNS) {
                    val count = projectScoped.count { it.status in col.statuses }
                    FilterChip(
                        selected = selectedColId == col.id,
                        onClick = { selectedColId = col.id },
                        leadingIcon = { Box(modifier = Modifier.size(8.dp).clip(CircleShape).background(col.dotColor)) },
                        label = { Text("${col.label} $count") },
                    )
                }
            }

            noticeMsg?.let {
                Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 2.dp))
            }
            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }

            PullToRefreshBox(
                isRefreshing = loading,
                onRefresh = { reload() },
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    items(shownTasks, key = { it.taskId }) { task ->
                        TaskCard(
                            task = task,
                            busy = busyTaskId == task.taskId,
                            canQuickDispatch = task.status in setOf("todo", "waiting_human", "blocked") && workspaces.any { it.connection?.state == "connected" },
                            onClick = { onOpenTask(task) },
                            onOpenSession = { sid ->
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onOpenSession(sid, task.title)
                            },
                            onQuickDispatch = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                dispatchTarget = task
                            },
                            onQuickMove = { nextStatus ->
                                if (busyTaskId != null) return@TaskCard
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                busyTaskId = task.taskId
                                scope.launch {
                                    runCatching { repository.updateTask(profile, task.taskId, status = nextStatus) }
                                        .onSuccess { reload() }
                                        .onFailure { err ->
                                            if (outboxStore != null && OfflineOutboxStore.isQueueableOfflineError(err)) {
                                                outboxStore.enqueue(OutboxItem(consoleId = profile.id, kind = OfflineOutboxStore.KIND_TASK_UPDATE, targetId = task.taskId, status = nextStatus))
                                                onOutboxEnqueued()
                                                tasks = tasks.map { if (it.taskId == task.taskId) it.copy(status = nextStatus) else it }
                                                noticeMsg = "离线已暂存状态变更，联网后自动同步"
                                            } else errorMsg = err.message ?: "更新任务状态失败"
                                        }
                                    busyTaskId = null
                                }
                            },
                        )
                    }
                    if (!loading && shownTasks.isEmpty()) {
                        item {
                            Card(
                                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text(
                                    "「${activeCol.label}」暂无任务，点击右下角 + 新建。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(18.dp),
                                )
                            }
                        }
                    }
                    item { Spacer(Modifier.height(72.dp)) }
                }
            }
        }
    }

    if (showCreate) {
        CreateTaskDialog(
            initialStatus = selectedColId.takeIf { it != "done" } ?: "todo",
            busy = creatingTask,
            onDismiss = { if (!creatingTask) showCreate = false },
            onCreate = { title, notes, status ->
                if (creatingTask) return@CreateTaskDialog
                creatingTask = true
                showCreate = false
                scope.launch {
                    runCatching {
                        repository.createTask(
                            profile = profile,
                            title = title,
                            status = status,
                            projectId = selectedProjectId?.takeIf { it != "__none__" },
                            notes = notes,
                        )
                    }.onSuccess { reload() }
                        .onFailure { err ->
                            if (outboxStore != null && OfflineOutboxStore.isQueueableOfflineError(err)) {
                                outboxStore.enqueue(
                                    OutboxItem(
                                        consoleId = profile.id, kind = OfflineOutboxStore.KIND_TASK_CREATE,
                                        title = title, body = notes, status = status,
                                        projectId = selectedProjectId?.takeIf { it != "__none__" },
                                    ),
                                )
                                onOutboxEnqueued()
                                noticeMsg = "离线已暂存新任务「$title」，联网后自动创建"
                            } else errorMsg = err.message ?: "创建任务失败"
                        }
                    creatingTask = false
                }
            },
        )
    }

    dispatchTarget?.let { target ->
        AssignAgentDialog(
            workspaces = workspaces,
            initialWorkspaceId = target.environmentId,
            initialBackend = null,
            initialAutoReview = true,
            onDismiss = { dispatchTarget = null },
            onConfirm = { wsId, backend, prompt, autoGate ->
                dispatchTarget = null
                busyTaskId = target.taskId
                noticeMsg = null; errorMsg = null
                scope.launch {
                    runCatching {
                        MobileTaskAutonomyOps.dispatchTaskAgent(repository.rpc, profile, target.taskId, wsId, backend, extraPrompt = prompt, autoReviewGate = autoGate)
                    }.onSuccess { res ->
                        noticeMsg = "已派发 ${res.assignee?.label ?: backend} 执行「${target.title.take(18)}」"
                        selectedColId = "in_progress"
                        reload()
                    }.onFailure { errorMsg = it.message ?: "派发 Agent 失败" }
                    busyTaskId = null
                }
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun TaskCard(
    task: WorkTaskDto,
    busy: Boolean = false,
    canQuickDispatch: Boolean = false,
    onClick: () -> Unit,
    onOpenSession: (String) -> Unit,
    onQuickDispatch: () -> Unit,
    onQuickMove: (String) -> Unit,
) {
    Card(
        onClick = onClick,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("T-${task.taskId.take(6).uppercase()}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (task.liveRunState == "running") {
                        Text("● 运行中", style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent, fontWeight = FontWeight.SemiBold)
                    }
                    if (task.priority == "high") {
                        Text("高优先", style = MaterialTheme.typography.labelSmall, color = StudioColors.Warn, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
            Text(task.title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
            if (!task.progressNote.isNullOrBlank() || !task.nextStep.isNullOrBlank()) {
                Text(
                    task.progressNote ?: task.nextStep.orEmpty(),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 2,
                )
            }
            val hasTags = !task.assigneeLabel.isNullOrBlank() || task.subtaskTotal > 0 || task.commentCount > 0 ||
                !task.workspaceName.isNullOrBlank() || !task.livePrCi.isNullOrBlank()
            if (hasTags) {
                FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    if (!task.assigneeLabel.isNullOrBlank()) Text("🤖 ${task.assigneeLabel}", style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent)
                    if (task.subtaskTotal > 0) Text("☑ ${task.subtaskDone}/${task.subtaskTotal}", style = MaterialTheme.typography.labelSmall, color = if (task.subtaskDone == task.subtaskTotal) StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant)
                    if (task.commentCount > 0) Text("💬 ${task.commentCount}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (!task.workspaceName.isNullOrBlank()) Text(task.workspaceName, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    if (!task.livePrCi.isNullOrBlank()) {
                        val ciColor = when (task.livePrCi) { "passed", "passing", "success" -> StudioColors.Ok; "failed", "failing" -> StudioColors.Danger; else -> StudioColors.Accent }
                        Text("PR · ${task.livePrCi}", style = MaterialTheme.typography.labelSmall, color = ciColor)
                    }
                }
            }
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(4.dp), verticalAlignment = Alignment.CenterVertically) {
                val boundSid = task.sessionId?.takeIf { it.isNotBlank() }
                if (boundSid != null) {
                    TextButton(onClick = { onOpenSession(boundSid) }, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)) {
                        Text("进入对话", color = StudioColors.Ok)
                    }
                }
                if (canQuickDispatch) {
                    TextButton(onClick = onQuickDispatch, enabled = !busy, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)) {
                        Text("派发 Agent", color = StudioColors.Accent)
                    }
                }
                Spacer(Modifier.weight(1f))
                val nextStatus = when (task.status) { "todo" -> "in_progress"; "in_progress" -> "done"; "waiting_human", "blocked" -> "in_progress"; else -> "todo" }
                val nextLabel = when (nextStatus) { "in_progress" -> "开始"; "done" -> "完成"; else -> "重开" }
                TextButton(onClick = { onQuickMove(nextStatus) }, enabled = !busy, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)) {
                    Text(if (busy) "…" else nextLabel)
                }
            }
        }
    }
}

@Composable
private fun CreateTaskDialog(
    initialStatus: String,
    busy: Boolean = false,
    onDismiss: () -> Unit,
    onCreate: (title: String, notes: String, status: String) -> Unit,
) {
    var title by remember { mutableStateOf("") }
    var notes by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("新建任务") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedTextField(value = title, onValueChange = { title = it }, label = { Text("任务标题") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(value = notes, onValueChange = { notes = it }, label = { Text("说明 / 目标（可选）") }, minLines = 2, modifier = Modifier.fillMaxWidth())
            }
        },
        confirmButton = {
            Button(onClick = { onCreate(title.trim(), notes.trim(), initialStatus) }, enabled = !busy && title.trim().isNotEmpty()) { Text("创建") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}
