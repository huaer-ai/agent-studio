package ai.agentstudio.android.ui.inbox

import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.agentstudio.android.data.*
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ApprovalAuditEventDto
import ai.agentstudio.android.util.BiometricGate
import ai.agentstudio.android.util.InboxParitySummaryDto
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.MobileInboxParityOps
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import ai.agentstudio.android.util.MobileWireOps
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

private val DRIFT_ERROR_CODES = setOf(
    "checkpoint-head-drift",
    "checkpoint-branch-drift",
    "checkpoint-head-unverified",
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun InboxScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    refreshSignal: Int,
    snapshotCache: LocalSnapshotCache? = null,
    onBadgeCountChanged: (Int) -> Unit,
    onBreakdownChanged: ((approvals: Int, checkpoints: Int, urgentTriage: Int) -> Unit)? = null,
    onOpenChat: (sessionId: String, title: String) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()

    val cachedPair = remember(profile.id, snapshotCache) { snapshotCache?.loadInbox(profile.id) }
    var snapshot by remember(profile.id) { mutableStateOf(cachedPair?.first ?: InboxSnapshot()) }
    var parity by remember(profile.id) { mutableStateOf(InboxParitySummaryDto()) }
    var syncedAtMs by remember(profile.id) { mutableStateOf(cachedPair?.second ?: 0L) }
    var loading by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var noticeMsg by remember { mutableStateOf<String?>(null) }
    var busyKey by remember { mutableStateOf<String?>(null) }
    var driftConfirmCp by remember { mutableStateOf<Pair<CheckpointDto, String>?>(null) }
    var cancelConfirmCp by remember { mutableStateOf<CheckpointDto?>(null) }
    var reloadJob by remember { mutableStateOf<Job?>(null) }
    var activeTab by remember(profile.id) { mutableStateOf("pending") }
    var historyEvents by remember(profile.id) { mutableStateOf<List<ApprovalAuditEventDto>>(emptyList()) }
    var historyHasMore by remember(profile.id) { mutableStateOf(false) }
    var historyCursor by remember(profile.id) { mutableStateOf<String?>(null) }
    var historyLoading by remember(profile.id) { mutableStateOf(false) }
    var historyError by remember(profile.id) { mutableStateOf<String?>(null) }
    var historyFilter by remember(profile.id) { mutableStateOf("all") }
    var historyDirty by remember(profile.id) { mutableStateOf(false) }
    var historyJob by remember(profile.id) { mutableStateOf<Job?>(null) }

    fun emitCounts(snap: InboxSnapshot) {
        val approvals = snap.pendingApprovalRuns.size
        val cps = snap.checkpoints.size
        val urgent = snap.triageItems.count { it.priority == "urgent" }
        onBadgeCountChanged(approvals + cps + urgent)
        onBreakdownChanged?.invoke(approvals, cps, urgent)
    }

    fun loadHistory(append: Boolean = false) {
        if (append && historyLoading) return
        historyJob?.cancel()
        historyLoading = true; historyError = null
        historyJob = scope.launch {
            runCatching { MobileTaskAutonomyOps.loadApprovalHistory(repository.rpc, profile, limit = 40, beforeCreatedAt = if (append) historyCursor else null) }
                .onSuccess { page ->
                    historyEvents = if (append) {
                        val seen = historyEvents.map { it.eventId }.toHashSet()
                        historyEvents + page.events.filter { it.eventId.isBlank() || it.eventId !in seen }
                    } else page.events
                    historyHasMore = page.hasMore; historyCursor = page.nextBeforeCreatedAt; historyDirty = false
                }
                .onFailure { if (it is CancellationException) throw it; historyError = it.message ?: "加载审批历史失败" }
            historyLoading = false
        }
    }

    LaunchedEffect(profile.id, activeTab, historyDirty) {
        if (activeTab == "history" && (historyEvents.isEmpty() || historyDirty)) loadHistory(append = false)
    }
    LaunchedEffect(profile.id, cachedPair) {
        cachedPair?.first?.let { emitCounts(it) }
    }

    fun reload(clearError: Boolean = true) {
        reloadJob?.cancel()
        loading = true
        if (clearError) errorMsg = null
        reloadJob = scope.launch {
            try {
                runCatching {
                    coroutineScope {
                        val baseDef = async { repository.loadInbox(profile) }
                        val parityDef = async { MobileInboxParityOps.loadParitySummary(repository.rpc, profile) }
                        baseDef.await() to parityDef.await()
                    }
                }.onSuccess { (snap, extra) ->
                    snapshot = snap
                    parity = extra
                    syncedAtMs = System.currentTimeMillis()
                    snapshotCache?.saveInbox(profile.id, snap)
                    emitCounts(snap)
                }.onFailure {
                    if (it is CancellationException) throw it
                    errorMsg = it.message ?: "刷新收件箱失败（当前显示本地缓存）"
                }
            } finally {
                loading = false
            }
        }
    }

    LaunchedEffect(profile.id, profile.origin, refreshSignal) { reload() }

    fun runApproval(run: AgentRunDto, decision: String) {
        val approvalId = run.pendingApprovalId ?: return
        val normalized = MobileWireOps.normalizeApprovalDecision(decision)
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        val execute = {
            busyKey = "$approvalId:$normalized"
            errorMsg = null
            scope.launch {
                runCatching { repository.decideApproval(profile, run.runId, approvalId, normalized) }
                    .onSuccess { historyDirty = true; reload() }
                    .onFailure { errorMsg = it.message ?: "审批提交失败" }
                busyKey = null
            }
        }
        if (normalized == "allow" && profile.requireBiometricForApprovals) {
            BiometricGate.confirmOrFailClosed(
                context = context, title = "确认批准高危操作",
                subtitle = run.pendingApproval?.tool ?: run.backend,
                onSuccess = { execute() }, onError = { errorMsg = it },
            )
        } else {
            execute()
        }
    }

    fun resumeCheckpoint(cp: CheckpointDto, allowDrift: Boolean) {
        busyKey = cp.checkpointId
        errorMsg = null
        scope.launch {
            runCatching { repository.actCheckpoint(profile, cp.checkpointId, resume = true, allowHeadDrift = allowDrift) }
                .onSuccess { historyDirty = true; reload() }
                .onFailure { err ->
                    val code = (err as? StudioRpcException)?.code
                    if (!allowDrift && code in DRIFT_ERROR_CODES) driftConfirmCp = cp to (err.message ?: "工作区 HEAD 或分支已发生变化")
                    else errorMsg = err.message ?: "恢复检查点失败"
                }
            busyKey = null
        }
    }

    val pendingTotal = snapshot.pendingApprovalRuns.size + snapshot.checkpoints.size + snapshot.triageItems.size + parity.extraCount

    PullToRefreshBox(
        isRefreshing = if (activeTab == "history") historyLoading else loading,
        onRefresh = { if (activeTab == "history") loadHistory(append = false) else reload() },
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
                    Column {
                        Text("收件箱与审批", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                        val freshness = LocalSnapshotCache.formatFreshness(syncedAtMs)
                        if (freshness.isNotBlank()) Text(freshness, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    TextButton(onClick = { if (activeTab == "history") loadHistory(false) else reload() }, enabled = !(if (activeTab == "history") historyLoading else loading)) { Text("刷新") }
                }
                Row(modifier = Modifier.padding(top = 6.dp), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = activeTab == "pending", onClick = { activeTab = "pending" }, label = { Text("待处理 ($pendingTotal)") })
                    FilterChip(selected = activeTab == "history", onClick = { activeTab = "history" }, label = { Text("审批历史") })
                }
                noticeMsg?.let { Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall) }
                errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }

            if (activeTab == "history") {
                approvalHistoryItems(
                    events = historyEvents, filter = historyFilter, loading = historyLoading,
                    hasMore = historyHasMore, error = historyError,
                    onFilterChange = { historyFilter = it }, onLoadMore = { loadHistory(append = true) },
                )
            } else {
                if (snapshot.pendingApprovalRuns.isNotEmpty()) {
                    item { Text("待你审批 (${snapshot.pendingApprovalRuns.size})", style = MaterialTheme.typography.labelLarge, color = StudioColors.Danger) }
                    items(snapshot.pendingApprovalRuns, key = { "ap:${it.runId}" }) { run ->
                        val apId = run.pendingApprovalId
                        ApprovalCard(
                            run = run,
                            busy = busyKey != null && ((!apId.isNullOrEmpty() && busyKey?.startsWith(apId) == true) || busyKey == "int:${run.runId}"),
                            onApprove = { if (busyKey == null) runApproval(run, "allow") },
                            onDeny = { if (busyKey == null) runApproval(run, "deny") },
                            onInterrupt = {
                                if (busyKey != null) return@ApprovalCard
                                busyKey = "int:${run.runId}"
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                scope.launch {
                                    runCatching { repository.interruptRun(profile, run.runId) }
                                        .onSuccess { reload() }
                                        .onFailure { errorMsg = it.message ?: "中断运行失败" }
                                    busyKey = null
                                }
                            },
                        )
                    }
                }

                if (snapshot.checkpoints.isNotEmpty()) {
                    item { Text("过夜等待复核 (${snapshot.checkpoints.size})", style = MaterialTheme.typography.labelLarge, color = StudioColors.Warn) }
                    items(snapshot.checkpoints, key = { "cp:${it.checkpointId}" }) { cp ->
                        CheckpointCard(checkpoint = cp, busy = busyKey == cp.checkpointId, onResume = { resumeCheckpoint(cp, allowDrift = false) }, onCancel = { cancelConfirmCp = cp })
                    }
                }

                if (parity.prs.isNotEmpty()) {
                    item { Text("异常 PR / CI (${parity.prs.size})", style = MaterialTheme.typography.labelLarge, color = StudioColors.Danger) }
                    items(parity.prs, key = { "pr:${it.bindingId.ifBlank { "${it.repo}#${it.prNumber}" }}" }) { pr ->
                        FailingPrInboxCard(
                            pr = pr,
                            busy = busyKey == "pr:${pr.bindingId}",
                            onTriggerFix = {
                                if (busyKey != null || pr.bindingId.isBlank()) return@FailingPrInboxCard
                                busyKey = "pr:${pr.bindingId}"; noticeMsg = null; errorMsg = null
                                scope.launch {
                                    runCatching { MobileTaskAutonomyOps.triggerPrFix(repository.rpc, profile, pr.bindingId) }
                                        .onSuccess { noticeMsg = "已触发 PR #${pr.prNumber} CI 自动修复"; reload() }
                                        .onFailure { errorMsg = it.message ?: "触发 CI 修复失败" }
                                    busyKey = null
                                }
                            },
                        )
                    }
                }

                if (parity.tasks.isNotEmpty()) {
                    item { Text("待你处理的任务 (${parity.tasks.size})", style = MaterialTheme.typography.labelLarge, color = StudioColors.Warn) }
                    items(parity.tasks, key = { "wt:${it.taskId}" }) { wt ->
                        WaitingTaskInboxCard(task = wt, onOpenSession = onOpenChat)
                    }
                }

                if (parity.autopilot.isNotEmpty()) {
                    item { Text("Autopilot 异常 / 待复核 (${parity.autopilot.size})", style = MaterialTheme.typography.labelLarge, color = StudioColors.Warn) }
                    items(parity.autopilot, key = { "auto:${it.apRunId}" }) { ap -> AutopilotInboxCard(ap = ap) }
                }

                if (snapshot.triageItems.isNotEmpty()) {
                    item { Text("助手分诊建议 (${snapshot.triageItems.size})", style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    items(snapshot.triageItems, key = { "tri:${it.triageId}" }) { item ->
                        TriageCard(
                            item = item,
                            busy = busyKey == "tri:${item.triageId}",
                            onDismiss = {
                                if (busyKey != null) return@TriageCard
                                busyKey = "tri:${item.triageId}"
                                scope.launch {
                                    runCatching { repository.resolveTriage(profile, item.triageId, "dismissed") }
                                        .onSuccess { reload() }
                                        .onFailure { errorMsg = it.message ?: "忽略分诊失败" }
                                    busyKey = null
                                }
                            },
                            onPromote = {
                                if (busyKey != null) return@TriageCard
                                busyKey = "tri:${item.triageId}"; noticeMsg = null; errorMsg = null
                                scope.launch {
                                    runCatching { repository.promoteTriage(profile, item.triageId, "assistant") }
                                        .onSuccess { res ->
                                            reload()
                                            when {
                                                !res.sessionId.isNullOrBlank() -> onOpenChat(res.sessionId, item.title.ifBlank { "助手分诊处理" })
                                                res.needsAssistantSession -> noticeMsg = "已转交分诊，请在桌面或助手页打开常驻助手会话继续处理"
                                                else -> noticeMsg = res.message.ifBlank { "已转交个人助手跟进" }
                                            }
                                        }
                                        .onFailure { errorMsg = it.message ?: "转交助手失败" }
                                    busyKey = null
                                }
                            },
                        )
                    }
                }

                if (parity.unread.isNotEmpty()) {
                    item { Text("未读完成运行 (${parity.unread.size}${if (parity.unreadTotal > parity.unread.size) "/${parity.unreadTotal}" else ""})", style = MaterialTheme.typography.labelLarge, color = StudioColors.Accent) }
                    items(parity.unread, key = { "ur:${it.runId}" }) { ur ->
                        UnreadRunInboxCard(
                            run = ur,
                            busy = busyKey == "ur:${ur.runId}",
                            onMarkRead = {
                                if (busyKey != null) return@UnreadRunInboxCard
                                busyKey = "ur:${ur.runId}"
                                scope.launch {
                                    runCatching { MobileInboxParityOps.markRunRead(repository.rpc, profile, ur.runId) }
                                        .onSuccess { reload() }
                                        .onFailure { errorMsg = it.message ?: "标为已读失败" }
                                    busyKey = null
                                }
                            },
                            onOpenSession = onOpenChat,
                        )
                    }
                }

                if (!loading && errorMsg == null && pendingTotal == 0) {
                    item {
                        Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow), modifier = Modifier.fillMaxWidth().padding(vertical = 24.dp)) {
                            Column(modifier = Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text("收件箱已清空", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                                Text("当前没有待审批命令、过夜检查点、异常 PR、待办任务、分诊或未读运行。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                }
            }
            item { Spacer(Modifier.height(20.dp)) }
        }
    }

    driftConfirmCp?.let { pendingDrift ->
        AlertDialog(
            onDismissRequest = { driftConfirmCp = null },
            title = { Text("检测到代码或分支漂移") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(pendingDrift.second, style = MaterialTheme.typography.bodySmall)
                    Text("请确认当前分支状态符合预期，再强制恢复过夜检查点「${pendingDrift.first.title}」。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
            },
            confirmButton = {
                Button(onClick = { val cp = pendingDrift.first; driftConfirmCp = null; resumeCheckpoint(cp, allowDrift = true) }) { Text("确认漂移并恢复") }
            },
            dismissButton = { TextButton(onClick = { driftConfirmCp = null }) { Text("取消") } },
        )
    }

    cancelConfirmCp?.let { pendingCancel ->
        AlertDialog(
            onDismissRequest = { cancelConfirmCp = null },
            title = { Text("确认取消过夜检查点？") },
            text = { Text("将终止等待中的「${pendingCancel.title}」，操作不可撤销。", style = MaterialTheme.typography.bodySmall) },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = StudioColors.Danger),
                    onClick = {
                        val cp = pendingCancel; cancelConfirmCp = null; busyKey = cp.checkpointId
                        scope.launch {
                            runCatching { repository.actCheckpoint(profile, cp.checkpointId, resume = false) }
                                .onSuccess { reload() }
                                .onFailure { errorMsg = it.message ?: "取消检查点失败" }
                            busyKey = null
                        }
                    },
                ) { Text("确认取消") }
            },
            dismissButton = { TextButton(onClick = { cancelConfirmCp = null }) { Text("保留") } },
        )
    }
}
