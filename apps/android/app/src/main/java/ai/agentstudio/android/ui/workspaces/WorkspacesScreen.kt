package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.AgentRunDto
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.RunReplayEntry
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.data.WorkspacesSnapshot
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.MobileGitOps
import ai.agentstudio.android.util.MobileWireOps
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WorkspacesScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    refreshSignal: Int,
    snapshotCache: LocalSnapshotCache? = null,
    onOpenDiff: (WorkspaceDto) -> Unit,
    onOpenFiles: (WorkspaceDto) -> Unit = {},
    onOpenPr: (WorkspaceDto) -> Unit = {},
    onOpenRaceVerify: (WorkspaceDto) -> Unit = {},
    onOpenTerminal: (WorkspaceDto) -> Unit,
    onOpenPreview: (WorkspaceDto) -> Unit,
    onOpenWorkflows: (initialWorkflowId: String?) -> Unit = {},
    onOpenChat: (sessionId: String, title: String) -> Unit = { _, _ -> },
) {
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val cachedPair = remember(profile.id, snapshotCache) { snapshotCache?.loadWorkspaces(profile.id) }
    var snapshot by remember(profile.id) { mutableStateOf(cachedPair?.first ?: WorkspacesSnapshot()) }
    var loading by remember { mutableStateOf(false) }
    var reloadJob by remember { mutableStateOf<Job?>(null) }
    var creatingChatFor by remember { mutableStateOf<String?>(null) }
    var reconnectingWsId by remember { mutableStateOf<String?>(null) }
    var stoppingRunId by remember(profile.id) { mutableStateOf<String?>(null) }
    var replayTarget by remember { mutableStateOf<AgentRunDto?>(null) }
    var noticeMsg by remember { mutableStateOf<String?>(null) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    fun reload() {
        reloadJob?.cancel()
        loading = true
        errorMsg = null
        reloadJob = scope.launch {
            runCatching { repository.loadWorkspaces(profile) }
                .onSuccess {
                    snapshot = it
                    snapshotCache?.saveWorkspaces(profile.id, it)
                }
                .onFailure {
                    if (it is CancellationException) throw it
                    errorMsg = it.message ?: "加载工作区失败（显示本地缓存）"
                }
            loading = false
        }
    }

    LaunchedEffect(profile.id, profile.origin, refreshSignal) { reload() }

    val hostNameById = remember(snapshot.hosts) { snapshot.hosts.associate { it.hostId to it.name } }

    Column(Modifier.fillMaxSize()) {
        PullToRefreshBox(
            isRefreshing = loading,
            onRefresh = { reload() },
            modifier = Modifier.fillMaxSize(),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
            item {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(top = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    val onlineHosts = snapshot.hosts.count {
                        it.state == "ready" && it.errorCode.isNullOrBlank() && (it.transport != "daemon" || it.daemonOnline)
                    }
                    Column {
                        Text("工作区与运行", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                        Text(
                            "$onlineHosts/${snapshot.hosts.size} 主机就绪 · ${snapshot.workspaces.size} 工作区 · ${snapshot.runs.count { it.state == "running" }} 运行中",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        TextButton(onClick = { onOpenWorkflows(null) }) { Text("编排") }
                        TextButton(onClick = { reload() }, enabled = !loading) { Text("刷新") }
                    }
                }
                noticeMsg?.let { Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall) }
                errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }

            if (!loading && snapshot.workspaces.isEmpty()) {
                item {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("尚未接入工作区", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                            Text(
                                "请在桌面端 Agent Studio「环境与主机」中添加执行主机或绑定 Git 仓库工作区，下拉即可自动同步到手机。",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            items(snapshot.workspaces, key = { it.workspaceId }) { ws ->
                val connected = ws.connection?.state == "connected"
                val hostLabel = hostNameById[ws.hostId] ?: ws.hostId
                Card(
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(ws.name, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                            Text(
                                text = if (ws.kind == "sandbox") "强隔离沙箱" else "主机目录",
                                style = MaterialTheme.typography.labelSmall,
                                color = if (ws.kind == "sandbox") StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                        Text(
                            "$hostLabel:${ws.remoteRoot}",
                            style = MaterialTheme.typography.bodySmall,
                            fontFamily = FontFamily.Monospace,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Text(
                            text = if (connected) "已连接" else "未连接 (${ws.connection?.code ?: ws.state})",
                            style = MaterialTheme.typography.labelSmall,
                            color = if (connected) StudioColors.Ok else StudioColors.Warn,
                        )
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (!connected) {
                                FilledTonalButton(
                                    enabled = reconnectingWsId == null,
                                    onClick = {
                                        reconnectingWsId = ws.workspaceId
                                        errorMsg = null
                                        noticeMsg = null
                                        scope.launch {
                                            runCatching { repository.reconnectWorkspace(profile, ws.workspaceId) }
                                                .onSuccess {
                                                    noticeMsg = "已触发 ${ws.name} 重连"
                                                    reload()
                                                }
                                                .onFailure { errorMsg = it.message ?: "重连工作区失败" }
                                            reconnectingWsId = null
                                        }
                                    },
                                ) { Text(if (reconnectingWsId == ws.workspaceId) "重连中…" else "重连") }
                            }
                            FilledTonalButton(
                                enabled = connected && creatingChatFor == null,
                                onClick = {
                                    creatingChatFor = ws.workspaceId
                                    errorMsg = null
                                    scope.launch {
                                        runCatching {
                                            MobileGitOps.createManagedSession(repository.rpc, profile, ws.workspaceId, "${ws.name} 移动会话")
                                        }.onSuccess { created ->
                                            if (created.sessionId.isNotBlank()) {
                                                onOpenChat(created.sessionId, created.title.ifBlank { ws.name })
                                            } else {
                                                errorMsg = "服务器未返回新会话 ID"
                                            }
                                        }.onFailure { errorMsg = it.message ?: "新建会话失败" }
                                        creatingChatFor = null
                                    }
                                },
                            ) { Text(if (creatingChatFor == ws.workspaceId) "创建中…" else "新建会话") }
                            OutlinedButton(onClick = { onOpenFiles(ws) }, enabled = connected) { Text("文件") }
                            OutlinedButton(onClick = { onOpenDiff(ws) }, enabled = connected) { Text("Diff") }
                            OutlinedButton(onClick = { onOpenPr(ws) }, enabled = connected) { Text("PR·CI") }
                            OutlinedButton(onClick = { onOpenRaceVerify(ws) }, enabled = connected) { Text("竞速·校验") }
                            OutlinedButton(onClick = { onOpenTerminal(ws) }, enabled = connected) { Text("终端") }
                            OutlinedButton(onClick = { onOpenPreview(ws) }, enabled = connected) { Text("预览") }
                        }
                    }
                }
            }

            if (snapshot.runs.isNotEmpty()) {
                item {
                    Text(
                        "Agent 运行流 (${snapshot.runs.size})",
                        style = MaterialTheme.typography.titleSmall,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(top = 6.dp),
                    )
                }
                items(snapshot.runs.take(15), key = { it.runId }) { run ->
                    val runSessionId = run.sessionId?.takeIf { it.isNotBlank() }
                    val runTitle = run.label?.ifBlank { null } ?: "${run.backend} · ${run.model.ifBlank { run.runId.take(8) }}"
                    val stateColor = when {
                        !run.pendingApprovalId.isNullOrBlank() && run.state == "running" -> StudioColors.Warn
                        run.state == "running" -> StudioColors.Accent
                        run.state == "failed" || run.state == "error" -> StudioColors.Danger
                        run.state == "completed" || run.state == "exited" -> StudioColors.Ok
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    }
                    val stateText = when {
                        !run.pendingApprovalId.isNullOrBlank() && run.state == "running" -> "待审批"
                        run.state == "running" -> "运行中"
                        run.state == "failed" || run.state == "error" -> "失败"
                        run.state == "completed" || run.state == "exited" -> "已结束"
                        else -> run.state
                    }
                    Card(
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            if (runSessionId != null) onOpenChat(runSessionId, runTitle) else replayTarget = run
                        },
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(runTitle, fontWeight = FontWeight.Medium, maxLines = 1)
                                Text(
                                    "$stateText · ${run.backend}${run.usageSummary?.costUsd?.takeIf { it > 0 }?.let { " · $${"%.3f".format(it)}" } ?: ""}",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = stateColor,
                                )
                                run.error?.takeIf { it.isNotBlank() }?.let { rawErr ->
                                    Text(
                                        MobileWireOps.redactSecrets(rawErr, 110),
                                        style = MaterialTheme.typography.labelSmall,
                                        color = StudioColors.Danger,
                                        maxLines = 2,
                                    )
                                }
                            }
                            TextButton(onClick = { replayTarget = run }) { Text("日志") }
                            if (runSessionId != null) {
                                TextButton(onClick = { onOpenChat(runSessionId, runTitle) }) { Text("对话") }
                            }
                            if (run.state == "running") {
                                val stopping = stoppingRunId == run.runId
                                TextButton(
                                    enabled = stoppingRunId == null,
                                    onClick = {
                                        if (stoppingRunId != null) return@TextButton
                                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                        stoppingRunId = run.runId
                                        scope.launch {
                                            runCatching { repository.interruptRun(profile, run.runId) }
                                                .onSuccess { reload() }
                                                .onFailure { errorMsg = it.message ?: "停止运行失败" }
                                            stoppingRunId = null
                                        }
                                    },
                                    colors = ButtonDefaults.textButtonColors(contentColor = StudioColors.Danger),
                                ) { Text(if (stopping) "停止中…" else "停止") }
                            }
                        }
                    }
                }
            }

            if (snapshot.workflows.isNotEmpty()) {
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            "异步编排 Workflow (${snapshot.workflows.size})",
                            style = MaterialTheme.typography.titleSmall,
                            fontWeight = FontWeight.SemiBold,
                        )
                        TextButton(onClick = { onOpenWorkflows(null) }) { Text("编排中心") }
                    }
                }
                items(snapshot.workflows.take(10), key = { it.workflowRunId }) { wf ->
                    Card(
                        onClick = { onOpenWorkflows(wf.workflowRunId) },
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(wf.goal.ifBlank { wf.playbookId }, fontWeight = FontWeight.Medium, maxLines = 2)
                            Text(
                                "${wf.playbookId} · ${wf.status}${wf.currentStage?.let { " · $it" } ?: ""}",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            item { Spacer(Modifier.height(20.dp)) }
        }
        }
    }

    replayTarget?.let { targetRun ->
        RunReplayDialog(
            profile = profile,
            repository = repository,
            run = targetRun,
            onDismiss = { replayTarget = null },
        )
    }
}

@Composable
private fun RunReplayDialog(
    profile: ConsoleProfile,
    repository: StudioRepository,
    run: AgentRunDto,
    onDismiss: () -> Unit,
) {
    var entries by remember(run.runId) { mutableStateOf<List<RunReplayEntry>>(emptyList()) }
    var loading by remember(run.runId) { mutableStateOf(true) }
    var err by remember(run.runId) { mutableStateOf<String?>(null) }
    LaunchedEffect(run.runId) {
        loading = true
        err = null
        runCatching { repository.loadRunReplay(profile, run.runId) }
            .onSuccess { entries = it }
            .onFailure { err = it.message ?: "读取运行日志失败" }
        loading = false
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(run.label?.ifBlank { null } ?: "${run.backend} · ${run.runId.take(8)}") },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().heightIn(min = 120.dp, max = 380.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text("${run.state} · ${run.backend}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
                if (!loading && err == null && entries.isEmpty()) {
                    Text("该运行暂无可回放事件日志。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                } else if (entries.isNotEmpty()) {
                    LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        items(entries, key = { "${it.seq}-${it.kind}" }) { e ->
                            Text(
                                "[${e.kind}] ${e.text}",
                                style = MaterialTheme.typography.bodySmall,
                                fontFamily = FontFamily.Monospace,
                            )
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("关闭") } },
    )
}
