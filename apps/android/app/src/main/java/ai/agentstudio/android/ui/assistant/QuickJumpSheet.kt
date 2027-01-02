package ai.agentstudio.android.ui.assistant

import ai.agentstudio.android.util.LiveRunSummary
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSummaryDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkTaskDto
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.MobileMoatOps
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun QuickJumpSheet(
    profile: ConsoleProfile,
    repository: StudioRepository,
    snapshotCache: LocalSnapshotCache,
    liveActiveRuns: List<LiveRunSummary>,
    onOpenTask: (WorkTaskDto) -> Unit,
    onOpenSession: (sessionId: String, title: String) -> Unit,
    onOpenWorkspaceFiles: (WorkspaceDto) -> Unit = {},
    onOpenWorkspaceDiff: (WorkspaceDto) -> Unit,
    onOpenWorkspaceTerminal: (WorkspaceDto) -> Unit,
    onOpenWorkspaceRace: (WorkspaceDto) -> Unit,
    onOpenWorkflows: () -> Unit = {},
    onOpenMuseHome: () -> Unit,
    onCreateTask: () -> Unit,
    onOpenInbox: () -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var query by remember { mutableStateOf("") }
    var tasks by remember(profile.id) { mutableStateOf(snapshotCache.loadTasks(profile.id)?.tasks ?: emptyList()) }
    var sessions by remember(profile.id) { mutableStateOf(snapshotCache.loadAssistant(profile.id)?.first?.recentSessions ?: emptyList()) }
    var workspaces by remember(profile.id) { mutableStateOf(snapshotCache.loadWorkspaces(profile.id)?.first?.workspaces ?: emptyList()) }
    var notice by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(profile.id) {
        runCatching {
            coroutineScope {
                val tDef = async { runCatching { repository.loadTasks(profile, includeClosed = false) }.getOrNull() }
                val sDef = async { runCatching { MobileMoatOps.searchSessions(repository.rpc, profile, "") }.getOrNull() }
                val wDef = async { runCatching { repository.loadWorkspaces(profile).workspaces }.getOrNull() }
                tDef.await()?.let { tasks = it }
                sDef.await()?.let { sessions = it }
                wDef.await()?.let { workspaces = it }
            }
        }
    }

    val q = query.trim().lowercase()
    val filteredRuns = remember(liveActiveRuns, q) {
        liveActiveRuns.filter { q.isEmpty() || it.label.lowercase().contains(q) || it.backend.lowercase().contains(q) }.take(4)
    }
    val filteredTasks = remember(tasks, q) {
        tasks.filter {
            q.isEmpty() || it.title.lowercase().contains(q) || it.workspaceName.orEmpty().lowercase().contains(q) ||
                it.assigneeLabel.orEmpty().lowercase().contains(q)
        }.take(6)
    }
    val filteredSessions = remember(sessions, q) {
        sessions.filter {
            q.isEmpty() || it.title.lowercase().contains(q) || it.workspaceName.orEmpty().lowercase().contains(q) ||
                it.sessionId.lowercase().contains(q)
        }.take(6)
    }
    val filteredWorkspaces = remember(workspaces, q) {
        workspaces.filter {
            q.isEmpty() || it.name.lowercase().contains(q) || it.remoteRoot.lowercase().contains(q) || it.kind.lowercase().contains(q)
        }.take(6)
    }

    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 580.dp)
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            OutlinedTextField(
                value = query,
                onValueChange = { query = it },
                placeholder = { Text("快速跳转：任务、会话、工作区或快捷操作…") },
                leadingIcon = { Icon(Icons.Default.Search, contentDescription = null, modifier = Modifier.size(18.dp)) },
                trailingIcon = {
                    if (query.isNotEmpty()) {
                        IconButton(onClick = { query = "" }) { Icon(Icons.Default.Close, contentDescription = "清除", modifier = Modifier.size(16.dp)) }
                    }
                },
                singleLine = true,
                modifier = Modifier.fillMaxWidth(),
            )
            notice?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = StudioColors.Ok) }

            LazyColumn(
                modifier = Modifier.fillMaxWidth().weight(1f, fill = false),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (q.isEmpty()) {
                    item { SectionLabel("快捷操作") }
                    item {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            AssistChip(onClick = { onDismiss(); onOpenMuseHome() }, label = { Text("问 Muse") })
                            AssistChip(onClick = { onDismiss(); onCreateTask() }, label = { Text("新建任务") })
                            AssistChip(onClick = { onDismiss(); onOpenInbox() }, label = { Text("审批箱") })
                            AssistChip(onClick = { onDismiss(); onOpenWorkflows() }, label = { Text("编排中心") })
                            AssistChip(
                                onClick = {
                                    scope.launch {
                                        runCatching { MobileMoatOps.pushMorningDigest(repository.rpc, profile) }
                                            .onSuccess { notice = "已触发脱敏晨报推送" }
                                            .onFailure { notice = it.message ?: "推送失败" }
                                    }
                                },
                                label = { Text("推晨报") },
                            )
                        }
                    }
                }

                if (filteredRuns.isNotEmpty()) {
                    item { SectionLabel("运行中的 Agent (${filteredRuns.size})") }
                    items(filteredRuns, key = { "run:${it.runId}" }) { run ->
                        JumpRow(
                            badge = if (!run.pendingApprovalId.isNullOrBlank()) "待审批" else "运行中",
                            badgeColor = if (!run.pendingApprovalId.isNullOrBlank()) StudioColors.Warn else StudioColors.Ok,
                            title = run.label.ifBlank { run.backend },
                            subtitle = "${run.backend} · ${run.runId.take(10)}",
                            onClick = {
                                onDismiss()
                                if (!run.pendingApprovalId.isNullOrBlank()) onOpenInbox()
                                else if (!run.sessionId.isNullOrBlank()) onOpenSession(run.sessionId, run.label.ifBlank { run.backend })
                            },
                        )
                    }
                }

                if (filteredTasks.isNotEmpty()) {
                    item { SectionLabel("任务 (${filteredTasks.size})") }
                    items(filteredTasks, key = { "task:${it.taskId}" }) { t ->
                        JumpRow(
                            badge = t.status,
                            badgeColor = if (t.status == "waiting_human") StudioColors.Warn else StudioColors.Accent,
                            title = t.title,
                            subtitle = listOfNotNull(t.workspaceName, t.assigneeLabel?.let { "🤖 $it" }).joinToString(" · "),
                            onClick = { onDismiss(); onOpenTask(t) },
                        )
                    }
                }

                if (filteredSessions.isNotEmpty()) {
                    item { SectionLabel("会话 (${filteredSessions.size})") }
                    items(filteredSessions, key = { "sess:${it.sessionId}" }) { s ->
                        JumpRow(
                            badge = if (s.isSuperAgent) "Muse" else "会话",
                            badgeColor = if (s.isSuperAgent) StudioColors.Ok else StudioColors.Accent,
                            title = s.title.ifBlank { s.sessionId.take(12) },
                            subtitle = s.workspaceName ?: s.projectName.orEmpty(),
                            onClick = { onDismiss(); onOpenSession(s.sessionId, s.title.ifBlank { "会话" }) },
                        )
                    }
                }

                if (filteredWorkspaces.isNotEmpty()) {
                    item { SectionLabel("工作区 (${filteredWorkspaces.size})") }
                    items(filteredWorkspaces, key = { "ws:${it.workspaceId}" }) { ws ->
                        val online = ws.connection?.state == "connected"
                        Surface(
                            color = MaterialTheme.colorScheme.surfaceContainerLow,
                            shape = RoundedCornerShape(10.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Text(ws.name, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f))
                                    Text("${if (ws.kind == "sandbox") "沙箱" else "主机"} · ${if (online) "在线" else "离线"}", style = MaterialTheme.typography.labelSmall, color = if (online) StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                ) {
                                    TextButton(onClick = { onDismiss(); onOpenWorkspaceFiles(ws) }, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp)) { Text("文件") }
                                    TextButton(onClick = { onDismiss(); onOpenWorkspaceDiff(ws) }, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp)) { Text("Diff") }
                                    TextButton(onClick = { onDismiss(); onOpenWorkspaceTerminal(ws) }, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp)) { Text("终端") }
                                    TextButton(onClick = { onDismiss(); onOpenWorkspaceRace(ws) }, contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp)) { Text("竞速") }
                                }
                            }
                        }
                    }
                }

                if (filteredRuns.isEmpty() && filteredTasks.isEmpty() && filteredSessions.isEmpty() && filteredWorkspaces.isEmpty()) {
                    item {
                        Text(
                            "没有匹配「$query」的任务、会话或工作区。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(vertical = 18.dp),
                        )
                    }
                }
                item { Spacer(Modifier.height(20.dp)) }
            }
        }
    }
}

@Composable
private fun SectionLabel(text: String) {
    Text(text, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(top = 4.dp))
}

@Composable
private fun JumpRow(
    badge: String,
    badgeColor: androidx.compose.ui.graphics.Color,
    title: String,
    subtitle: String,
    onClick: () -> Unit,
) {
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerLow,
        shape = RoundedCornerShape(10.dp),
        modifier = Modifier.fillMaxWidth().clickable(onClick = onClick),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 9.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Surface(color = badgeColor.copy(alpha = 0.16f), shape = RoundedCornerShape(6.dp)) {
                Text(badge, style = MaterialTheme.typography.labelSmall, color = badgeColor, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
            }
            Column(Modifier.weight(1f)) {
                Text(title, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                if (subtitle.isNotBlank()) {
                    Text(subtitle, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
            }
        }
    }
}
