package ai.agentstudio.android.ui.tasks

import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.TaskArtifactDto
import ai.agentstudio.android.util.TaskAssigneeDto
import ai.agentstudio.android.util.TaskCommentDto
import ai.agentstudio.android.util.TaskRunSummaryDto
import ai.agentstudio.android.util.TaskSubtaskDto
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Send
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import java.util.Locale

private val AGENT_BACKENDS = listOf(
    "codex" to "Codex",
    "claude-code" to "Claude Code",
    "opencode" to "OpenCode",
    "agy" to "Antigravity",
)

@Composable
fun TaskAutonomyDispatchCard(
    assignee: TaskAssigneeDto?,
    autoReviewGate: Boolean,
    workspaces: List<WorkspaceDto>,
    busy: Boolean,
    onDispatch: (workspaceId: String, backend: String, extraPrompt: String, autoReview: Boolean) -> Unit,
) {
    var showDialog by remember { mutableStateOf(false) }

    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text("Agent 自主派发", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                    Text(
                        text = assignee?.label?.ifBlank { null } ?: "尚未指派执行 Agent",
                        style = MaterialTheme.typography.bodySmall,
                        color = if (assignee != null) StudioColors.Accent else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Button(
                    enabled = !busy && workspaces.isNotEmpty(),
                    onClick = { showDialog = true },
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                ) {
                    Icon(Icons.Default.PlayArrow, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(4.dp))
                    Text(if (assignee == null) "指派执行" else "重新派发")
                }
            }
            Text(
                text = if (autoReviewGate) "完结自动流转至「待你处理」并回写执行动态" else "完结仅回写动态，不自动切换待审状态",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (workspaces.isEmpty()) {
                Text(
                    "暂无可用工作区，请先在工作区页连接目标环境。",
                    style = MaterialTheme.typography.labelSmall,
                    color = StudioColors.Warn,
                )
            }
        }
    }

    if (showDialog) {
        AssignAgentDialog(
            workspaces = workspaces,
            initialWorkspaceId = assignee?.workspaceId,
            initialBackend = assignee?.backend,
            initialAutoReview = autoReviewGate,
            onDismiss = { showDialog = false },
            onConfirm = { wsId, backend, prompt, autoGate ->
                showDialog = false
                onDispatch(wsId, backend, prompt, autoGate)
            },
        )
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
internal fun AssignAgentDialog(
    workspaces: List<WorkspaceDto>,
    initialWorkspaceId: String?,
    initialBackend: String?,
    initialAutoReview: Boolean,
    onDismiss: () -> Unit,
    onConfirm: (workspaceId: String, backend: String, extraPrompt: String, autoReview: Boolean) -> Unit,
) {
    val onlineWorkspaces = remember(workspaces) { workspaces.filter { it.connection?.state == "connected" } }
    val defaultWs = remember(workspaces, initialWorkspaceId) {
        onlineWorkspaces.firstOrNull { it.workspaceId == initialWorkspaceId }?.workspaceId
            ?: onlineWorkspaces.firstOrNull()?.workspaceId.orEmpty()
    }
    var selectedWsId by remember { mutableStateOf(defaultWs) }
    var selectedBackend by remember {
        mutableStateOf(initialBackend?.takeIf { b -> AGENT_BACKENDS.any { it.first == b } } ?: "codex")
    }
    var extraPrompt by remember { mutableStateOf("") }
    var autoReview by remember { mutableStateOf(initialAutoReview) }
    val selectedOnline = onlineWorkspaces.any { it.workspaceId == selectedWsId }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("指派 Agent 自动执行") },
        text = {
            Column(
                modifier = Modifier.heightIn(max = 420.dp).verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text("目标工作区", style = MaterialTheme.typography.labelMedium)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for (ws in workspaces) {
                        val online = ws.connection?.state == "connected"
                        FilterChip(
                            selected = selectedWsId == ws.workspaceId,
                            enabled = online,
                            onClick = { if (online) selectedWsId = ws.workspaceId },
                            label = { Text(if (online) ws.name else "${ws.name} (离线)") },
                        )
                    }
                }
                if (onlineWorkspaces.isEmpty()) {
                    Text("当前没有在线工作区，请先连接至少一个工作区。", style = MaterialTheme.typography.bodySmall, color = StudioColors.Warn)
                }
                Text("执行后端", style = MaterialTheme.typography.labelMedium)
                FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                    for ((code, label) in AGENT_BACKENDS) {
                        FilterChip(
                            selected = selectedBackend == code,
                            onClick = { selectedBackend = code },
                            label = { Text(label) },
                        )
                    }
                }
                OutlinedTextField(
                    value = extraPrompt,
                    onValueChange = { extraPrompt = it },
                    label = { Text("补充指令（可选）") },
                    minLines = 2,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text("完成后自动转「待你处理」", style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                    Switch(checked = autoReview, onCheckedChange = { autoReview = it })
                }
            }
        },
        confirmButton = {
            Button(
                enabled = selectedOnline && selectedWsId.isNotBlank(),
                onClick = { onConfirm(selectedWsId, selectedBackend, extraPrompt.trim(), autoReview) },
            ) { Text("立即派发") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
fun TaskSubtasksCard(
    subtasks: List<TaskSubtaskDto>,
    busy: Boolean,
    onAdd: (title: String, onSuccess: () -> Unit) -> Unit,
    onToggle: (TaskSubtaskDto) -> Unit,
    onRemove: (TaskSubtaskDto) -> Unit,
) {
    var draft by remember { mutableStateOf("") }
    val doneCount = subtasks.count { it.done }

    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("子任务清单", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                if (subtasks.isNotEmpty()) {
                    Text(
                        "$doneCount / ${subtasks.size}",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (doneCount == subtasks.size) StudioColors.Ok else StudioColors.Accent,
                    )
                }
            }
            if (subtasks.isNotEmpty()) {
                LinearProgressIndicator(
                    progress = { doneCount.toFloat() / subtasks.size.coerceAtLeast(1) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            for (st in subtasks) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Checkbox(checked = st.done, enabled = !busy, onCheckedChange = { onToggle(st) })
                    Text(
                        text = st.title,
                        style = MaterialTheme.typography.bodySmall,
                        color = if (st.done) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(enabled = !busy, onClick = { onRemove(st) }, modifier = Modifier.size(32.dp)) {
                        Icon(Icons.Default.Delete, contentDescription = "删除子任务", modifier = Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    placeholder = { Text("添加子任务步骤…") },
                    singleLine = true,
                    modifier = Modifier.weight(1f),
                )
                IconButton(
                    enabled = !busy && draft.trim().isNotEmpty(),
                    onClick = { onAdd(draft.trim()) { draft = "" } },
                ) {
                    Icon(Icons.Default.Add, contentDescription = "添加子任务")
                }
            }
        }
    }
}

@Composable
fun TaskCommentsCard(
    comments: List<TaskCommentDto>,
    busy: Boolean,
    onAddComment: (body: String, onSuccess: () -> Unit) -> Unit,
) {
    var draft by remember { mutableStateOf("") }

    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text("评论与动态 (${comments.size})", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
            if (comments.isEmpty()) {
                Text("暂无评论，可在下方补充上下文或派发 Agent 自动回报结果。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            } else {
                for (c in comments.takeLast(30)) {
                    val badgeColor = when (c.authorKind) {
                        "agent" -> StudioColors.Accent
                        "system" -> StudioColors.Warn
                        else -> StudioColors.Ok
                    }
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceContainer,
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(c.authorLabel.ifBlank { c.authorKind }, style = MaterialTheme.typography.labelSmall, color = badgeColor, fontWeight = FontWeight.SemiBold)
                                Text(MobileTaskAutonomyOps.formatLocalTimestamp(c.createdAt), style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                            Text(MobileWireOps.redactSecrets(c.body, 800), style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = draft,
                    onValueChange = { draft = it },
                    placeholder = { Text("发表评论或补充要求…") },
                    maxLines = 3,
                    modifier = Modifier.weight(1f),
                )
                IconButton(
                    enabled = !busy && draft.trim().isNotEmpty(),
                    onClick = { onAddComment(draft.trim()) { draft = "" } },
                ) {
                    Icon(Icons.Default.Send, contentDescription = "发送评论")
                }
            }
        }
    }
}

@Composable
fun TaskRunsAndArtifactsCard(
    runs: List<TaskRunSummaryDto>,
    artifacts: List<TaskArtifactDto>,
    totalCostUsd: Double,
    onOpenSession: (sessionId: String, title: String) -> Unit,
) {
    if (runs.isEmpty() && artifacts.isEmpty() && totalCostUsd <= 0.0) return

    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("执行记录与产物 (${runs.size})", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                if (totalCostUsd > 0.0) {
                    Text(
                        text = String.format(Locale.US, "$%.4f", totalCostUsd),
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = StudioColors.Accent,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
            }

            for (art in artifacts) {
                var expanded by remember(art.id) { mutableStateOf(false) }
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainer,
                    shape = RoundedCornerShape(8.dp),
                    modifier = Modifier.fillMaxWidth().clickable { expanded = !expanded },
                ) {
                    Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text("产物 · ${art.label.ifBlank { art.id }}", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.Medium)
                            Text(if (expanded) "收起" else "展开", style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent)
                        }
                        AnimatedVisibility(visible = expanded) {
                            Text(
                                text = MobileWireOps.redactSecrets(art.text, 1600),
                                style = MaterialTheme.typography.bodySmall,
                                fontFamily = FontFamily.Monospace,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            for (run in runs.take(8)) {
                val stateColor = when (run.state) {
                    "running" -> StudioColors.Accent
                    "completed", "succeeded", "exited" -> StudioColors.Ok
                    "failed", "error" -> StudioColors.Danger
                    else -> StudioColors.Warn
                }
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainer,
                    shape = RoundedCornerShape(8.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                            Text(
                                text = "${run.backend}${if (run.model.isNotBlank()) " · ${run.model}" else ""}",
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(run.state, style = MaterialTheme.typography.labelSmall, color = stateColor, fontWeight = FontWeight.SemiBold)
                        }
                        val snippet = run.error?.ifBlank { null } ?: run.lastText?.ifBlank { null }
                        if (!snippet.isNullOrBlank()) {
                            Text(
                                text = MobileWireOps.redactSecrets(snippet, 220),
                                style = MaterialTheme.typography.bodySmall,
                                color = if (!run.error.isNullOrBlank()) StudioColors.Danger else MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 3,
                            )
                        }
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                            val costLabel = if (run.costUsd > 0.0) String.format(Locale.US, "$%.4f", run.costUsd) else run.runId.take(10)
                            Text(costLabel, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            val sid = run.sessionId?.takeIf { it.isNotBlank() }
                            if (sid != null) {
                                TextButton(onClick = { onOpenSession(sid, run.label ?: run.backend) }, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)) {
                                    Text("查看对话")
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}
