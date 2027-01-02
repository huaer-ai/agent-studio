package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.BiometricGate
import ai.agentstudio.android.util.MobileWorkflowOps
import ai.agentstudio.android.util.PlaybookDto
import ai.agentstudio.android.util.WorkflowDetailDto
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Layer 2 Playbook Launcher & Live Multi-Stage Workflow Inspector (Q15 / Q17 / I24).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WorkflowCenterScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    initialWorkflowId: String? = null,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()

    var selectedTab by remember { mutableIntStateOf(0) } // 0 = Runs, 1 = Playbooks
    var statusFilter by remember { mutableStateOf("all") }
    var workflows by remember(profile.id) { mutableStateOf<List<WorkflowDetailDto>>(emptyList()) }
    var playbooks by remember(profile.id) { mutableStateOf<List<PlaybookDto>>(emptyList()) }
    var workspaces by remember(profile.id) { mutableStateOf<List<WorkspaceDto>>(emptyList()) }
    var activeWorkflow by remember(profile.id) { mutableStateOf<WorkflowDetailDto?>(null) }
    var loadAllJob by remember(profile.id) { mutableStateOf<Job?>(null) }
    var loadAllSeq by remember(profile.id) { mutableIntStateOf(0) }
    var loadDetailJob by remember(profile.id) { mutableStateOf<Job?>(null) }
    var loadDetailSeq by remember(profile.id) { mutableIntStateOf(0) }
    fun closeDetail() {
        loadDetailJob?.cancel()
        loadDetailSeq += 1
        activeWorkflow = null
    }
    BackHandler(enabled = activeWorkflow != null) { closeDetail() }
    var launchTarget by remember { mutableStateOf<PlaybookDto?>(null) }
    var replayRunId by remember { mutableStateOf<String?>(null) }
    var pendingDriftResumeId by remember { mutableStateOf<String?>(null) }
    var pendingCancelId by remember { mutableStateOf<String?>(null) }
    var showArtifacts by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var actionBusy by remember { mutableStateOf(false) }
    var noticeMsg by remember { mutableStateOf<String?>(null) }
    var errMsg by remember { mutableStateOf<String?>(null) }

    fun reloadAll(silent: Boolean = false) {
        loadAllJob?.cancel()
        val seq = ++loadAllSeq
        loadAllJob = scope.launch {
            if (!silent) {
                loading = true
                errMsg = null
            }
            try {
                coroutineScope {
                    val wfDef = async { MobileWorkflowOps.listWorkflows(repository.rpc, profile, limit = 50) }
                    val pbDef = async { runCatching { MobileWorkflowOps.listPlaybooks(repository.rpc, profile) }.getOrDefault(emptyList()) }
                    val wsDef = async { runCatching { repository.loadWorkspaces(profile).workspaces }.getOrDefault(emptyList()) }
                    val loadedWf = wfDef.await()
                    val loadedPb = pbDef.await()
                    val loadedWs = wsDef.await()
                    if (seq == loadAllSeq) {
                        workflows = loadedWf
                        if (loadedPb.isNotEmpty() || playbooks.isEmpty()) playbooks = loadedPb
                        workspaces = loadedWs
                    }
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Throwable) {
                if (seq == loadAllSeq) errMsg = e.message ?: "加载编排列表失败"
            } finally {
                if (seq == loadAllSeq) loading = false
            }
        }
    }

    fun reloadDetail(wfId: String, silent: Boolean = false) {
        loadDetailJob?.cancel()
        val seq = ++loadDetailSeq
        loadDetailJob = scope.launch {
            if (!silent) {
                loading = true
                errMsg = null
            }
            try {
                runCatching { MobileWorkflowOps.getWorkflow(repository.rpc, profile, wfId) }
                    .onSuccess { detail ->
                        if (seq == loadDetailSeq && (!silent || activeWorkflow?.workflowRunId == detail.workflowRunId)) {
                            activeWorkflow = detail
                        }
                        workflows = workflows.map { if (it.workflowRunId == detail.workflowRunId) detail else it }
                    }
                    .onFailure { err ->
                        if (err is CancellationException) throw err
                        if (seq == loadDetailSeq) errMsg = err.message ?: "读取编排详情失败"
                    }
            } finally {
                if (seq == loadDetailSeq) loading = false
            }
        }
    }

    LaunchedEffect(profile.id, profile.origin) {
        reloadAll()
        if (!initialWorkflowId.isNullOrBlank()) {
            reloadDetail(initialWorkflowId)
        }
    }

    // Live 4-second poll while viewing an active workflow (keyed on profile + origin, rethrows CancellationException).
    val watchingId = activeWorkflow?.takeIf { it.isActive }?.workflowRunId
    LaunchedEffect(watchingId, profile.id, profile.origin) {
        if (watchingId == null) return@LaunchedEffect
        while (true) {
            delay(4_000L)
            runCatching { MobileWorkflowOps.getWorkflow(repository.rpc, profile, watchingId) }
                .onSuccess { updated ->
                    if (activeWorkflow?.workflowRunId == updated.workflowRunId) {
                        activeWorkflow = updated
                    }
                    workflows = workflows.map { if (it.workflowRunId == updated.workflowRunId) updated else it }
                }
                .onFailure { err -> if (err is CancellationException) throw err }
        }
    }

    fun performResume(wfId: String, allowHeadDrift: Boolean) {
        if (actionBusy) return
        val runResume = {
            if (!actionBusy) {
                actionBusy = true
                errMsg = null
                noticeMsg = null
                scope.launch {
                    try {
                        runCatching { MobileWorkflowOps.resumeWorkflow(repository.rpc, profile, wfId, allowHeadDrift) }
                            .onSuccess { updated ->
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                activeWorkflow = updated
                                noticeMsg = "已恢复编排执行"
                                reloadAll(silent = true)
                            }
                            .onFailure { err ->
                                if (err is CancellationException) throw err
                                if (!allowHeadDrift && MobileWorkflowOps.isHeadDriftError(err)) {
                                    pendingDriftResumeId = wfId
                                } else {
                                    errMsg = err.message ?: "恢复编排失败"
                                }
                            }
                    } finally {
                        actionBusy = false
                    }
                }
            }
        }
        if (profile.requireBiometricForApprovals) {
            BiometricGate.confirmOrFailClosed(
                context = context,
                title = if (allowHeadDrift) "允许 HEAD 偏移并继续编排" else "确认恢复编排执行",
                subtitle = "人工门禁放行 · $wfId",
                onSuccess = { runResume() },
                onError = { errMsg = it },
            )
        } else {
            runResume()
        }
    }

    val wsNameById = remember(workspaces) { workspaces.associate { it.workspaceId to it.name } }
    val filteredWorkflows = remember(workflows, statusFilter) {
        when (statusFilter) {
            "active" -> workflows.filter { it.isActive }
            "sleeping" -> workflows.filter { it.isSleepingHuman }
            "done" -> workflows.filter { it.isTerminal }
            else -> workflows
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    val detail = activeWorkflow
                    Text(
                        text = if (detail != null) "编排详情 · ${detail.playbookId}" else "编排中心 · Playbook",
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                },
                navigationIcon = {
                    IconButton(onClick = { if (activeWorkflow != null) closeDetail() else onBack() }) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    IconButton(
                        enabled = !loading,
                        onClick = {
                            activeWorkflow?.let { reloadDetail(it.workflowRunId) } ?: reloadAll()
                        },
                    ) {
                        Icon(Icons.Default.Refresh, contentDescription = "刷新")
                    }
                },
            )
        },
    ) { innerPadding ->
        Column(Modifier.fillMaxSize().padding(innerPadding)) {
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            noticeMsg?.let {
                Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }
            errMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }

            val detail = activeWorkflow
            if (detail != null) {
                WorkflowDetailBody(
                    workflow = detail,
                    workspaceName = detail.environmentId?.let { wsNameById[it] ?: it },
                    showArtifacts = showArtifacts,
                    onToggleArtifacts = { showArtifacts = !showArtifacts },
                    actionBusy = actionBusy,
                    onResume = { performResume(detail.workflowRunId, allowHeadDrift = false) },
                    onRequestCancel = { pendingCancelId = detail.workflowRunId },
                    onOpenRunLog = { rid -> replayRunId = rid },
                )
            } else {
                PrimaryTabRow(selectedTabIndex = selectedTab) {
                    Tab(selected = selectedTab == 0, onClick = { selectedTab = 0 }, text = { Text("运行记录 (${workflows.size})") })
                    Tab(selected = selectedTab == 1, onClick = { selectedTab = 1 }, text = { Text("Playbook (${playbooks.size})") })
                }

                if (selectedTab == 0) {
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 14.dp, vertical = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        listOf("all" to "全部", "active" to "运行中", "sleeping" to "待人工确认", "done" to "已结束").forEach { (id, label) ->
                            FilterChip(selected = statusFilter == id, onClick = { statusFilter = id }, label = { Text(label) })
                        }
                    }
                    LazyColumn(
                        modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        if (!loading && filteredWorkflows.isEmpty()) {
                            item {
                                Text(
                                    "暂无符合条件的编排运行，可切换到「Playbook」标签一键发起多阶段编排。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(vertical = 20.dp),
                                )
                            }
                        }
                        items(filteredWorkflows, key = { it.workflowRunId }) { wf ->
                            WorkflowSummaryCard(
                                wf = wf,
                                workspaceName = wf.environmentId?.let { wsNameById[it] },
                                onClick = {
                                    showArtifacts = false
                                    activeWorkflow = wf
                                    reloadDetail(wf.workflowRunId, silent = true)
                                },
                            )
                        }
                        item { Spacer(Modifier.height(20.dp)) }
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        if (!loading && playbooks.isEmpty()) {
                            item {
                                Text("未查询到已注册的 Playbook 模板。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                        items(playbooks, key = { it.playbookId }) { pb ->
                            PlaybookTemplateCard(playbook = pb, onLaunch = { launchTarget = pb })
                        }
                        item { Spacer(Modifier.height(20.dp)) }
                    }
                }
            }
        }
    }

    launchTarget?.let { pb ->
        WorkflowLaunchDialog(
            profile = profile,
            repository = repository,
            playbook = pb,
            workspaces = workspaces,
            onLaunched = { created ->
                launchTarget = null
                selectedTab = 0
                showArtifacts = false
                activeWorkflow = created
                noticeMsg = "已启动编排 ${created.workflowRunId.take(10)}"
                reloadAll(silent = true)
            },
            onDismiss = { launchTarget = null },
        )
    }

    pendingDriftResumeId?.let { wfId ->
        AlertDialog(
            onDismissRequest = { pendingDriftResumeId = null },
            title = { Text("检测到工作区 Git HEAD 偏移") },
            text = {
                Text("过夜挂起期间工作区提交或分支已发生变化（checkpoint-head-drift）。是否仍强制允许偏移并继续后续阶段？")
            },
            confirmButton = {
                Button(
                    onClick = {
                        pendingDriftResumeId = null
                        performResume(wfId, allowHeadDrift = true)
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = StudioColors.Warn),
                ) { Text("允许偏移并继续") }
            },
            dismissButton = { TextButton(onClick = { pendingDriftResumeId = null }) { Text("取消") } },
        )
    }

    pendingCancelId?.let { wfId ->
        AlertDialog(
            onDismissRequest = { pendingCancelId = null },
            title = { Text("取消编排运行") },
            text = { Text("将中断当前阶段正在运行的 Agent 并取消该编排实例，确认继续？") },
            confirmButton = {
                Button(
                    enabled = !actionBusy,
                    onClick = {
                        if (actionBusy) return@Button
                        pendingCancelId = null
                        actionBusy = true
                        scope.launch {
                            try {
                                runCatching { MobileWorkflowOps.cancelWorkflow(repository.rpc, profile, wfId) }
                                    .onSuccess { updated ->
                                        activeWorkflow = updated
                                        noticeMsg = "已取消编排"
                                        reloadAll(silent = true)
                                    }
                                    .onFailure { err ->
                                        if (err is CancellationException) throw err
                                        errMsg = err.message ?: "取消编排失败"
                                    }
                            } finally {
                                actionBusy = false
                            }
                        }
                    },
                    colors = ButtonDefaults.buttonColors(containerColor = StudioColors.Danger),
                ) { Text("确认取消") }
            },
            dismissButton = { TextButton(onClick = { pendingCancelId = null }) { Text("保留") } },
        )
    }

    replayRunId?.let { rid ->
        WorkflowRunReplayDialog(profile = profile, repository = repository, runId = rid, onDismiss = { replayRunId = null })
    }
}
