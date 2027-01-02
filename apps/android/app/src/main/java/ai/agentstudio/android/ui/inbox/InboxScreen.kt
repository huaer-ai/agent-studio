package ai.agentstudio.android.ui.inbox

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import ai.agentstudio.android.data.AgentRunDto
import ai.agentstudio.android.data.CheckpointDto
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.InboxSnapshot
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.StudioRpcException
import ai.agentstudio.android.data.TriageItemDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.BiometricGate
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.MobileWireOps
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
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
    onOpenChat: (sessionId: String, title: String) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()

    val cachedPair = remember(profile.id, snapshotCache) { snapshotCache?.loadInbox(profile.id) }
    var snapshot by remember(profile.id) { mutableStateOf(cachedPair?.first ?: InboxSnapshot()) }
    var syncedAtMs by remember(profile.id) { mutableStateOf(cachedPair?.second ?: 0L) }
    var loading by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var noticeMsg by remember { mutableStateOf<String?>(null) }
    var busyKey by remember { mutableStateOf<String?>(null) }
    var driftConfirmCp by remember { mutableStateOf<Pair<CheckpointDto, String>?>(null) }
    var cancelConfirmCp by remember { mutableStateOf<CheckpointDto?>(null) }
    var reloadJob by remember { mutableStateOf<Job?>(null) }

    LaunchedEffect(profile.id, cachedPair) {
        cachedPair?.first?.let { cached ->
            onBadgeCountChanged(cached.pendingApprovalRuns.size + cached.checkpoints.size + cached.triageItems.count { t -> t.priority == "urgent" })
        }
    }

    fun reload(clearError: Boolean = true) {
        reloadJob?.cancel()
        loading = true
        if (clearError) errorMsg = null
        reloadJob = scope.launch {
            runCatching { repository.loadInbox(profile) }
                .onSuccess {
                    snapshot = it
                    syncedAtMs = System.currentTimeMillis()
                    snapshotCache?.saveInbox(profile.id, it)
                    onBadgeCountChanged(it.pendingApprovalRuns.size + it.checkpoints.size + it.triageItems.count { t -> t.priority == "urgent" })
                }
                .onFailure {
                    if (it is CancellationException) throw it
                    errorMsg = it.message ?: "刷新收件箱失败（当前显示本地缓存）"
                }
            loading = false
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
                    .onSuccess { reload() }
                    .onFailure { errorMsg = it.message ?: "审批提交失败" }
                busyKey = null
            }
        }
        if (normalized == "allow" && profile.requireBiometricForApprovals) {
            BiometricGate.confirmOrFailClosed(
                context = context,
                title = "确认批准高危操作",
                subtitle = run.pendingApproval?.tool ?: run.backend,
                onSuccess = { execute() },
                onError = { errorMsg = it },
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
                .onSuccess { reload() }
                .onFailure { err ->
                    val code = (err as? StudioRpcException)?.code
                    if (!allowDrift && code in DRIFT_ERROR_CODES) {
                        driftConfirmCp = cp to (err.message ?: "工作区 HEAD 或分支已发生变化")
                    } else {
                        errorMsg = err.message ?: "恢复检查点失败"
                    }
                }
            busyKey = null
        }
    }

    PullToRefreshBox(
        isRefreshing = loading,
        onRefresh = { reload() },
        modifier = Modifier.fillMaxSize(),
    ) {
        LazyColumn(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            item {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column {
                        Text("收件箱与审批", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                        val freshness = LocalSnapshotCache.formatFreshness(syncedAtMs)
                        if (freshness.isNotBlank()) {
                            Text(freshness, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    TextButton(onClick = { reload() }, enabled = !loading) { Text("刷新") }
                }
                noticeMsg?.let { Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall) }
                errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }

            if (snapshot.pendingApprovalRuns.isNotEmpty()) {
                item {
                    Text(
                        "待你审批 (${snapshot.pendingApprovalRuns.size})",
                        style = MaterialTheme.typography.labelLarge,
                        color = StudioColors.Danger,
                    )
                }
                items(snapshot.pendingApprovalRuns, key = { it.runId }) { run ->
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
                item {
                    Text(
                        "过夜等待复核 (${snapshot.checkpoints.size})",
                        style = MaterialTheme.typography.labelLarge,
                        color = StudioColors.Warn,
                    )
                }
                items(snapshot.checkpoints, key = { it.checkpointId }) { cp ->
                    CheckpointCard(
                        checkpoint = cp,
                        busy = busyKey == cp.checkpointId,
                        onResume = { resumeCheckpoint(cp, allowDrift = false) },
                        onCancel = { cancelConfirmCp = cp },
                    )
                }
            }

            if (snapshot.triageItems.isNotEmpty()) {
                item {
                    Text(
                        "助手分诊建议 (${snapshot.triageItems.size})",
                        style = MaterialTheme.typography.labelLarge,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                items(snapshot.triageItems, key = { it.triageId }) { item ->
                    TriageCard(
                        item = item,
                        busy = busyKey == "tri:${item.triageId}",
                        onDismiss = {
                            if (busyKey != null) return@TriageCard
                            busyKey = "tri:${item.triageId}"
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            scope.launch {
                                runCatching { repository.resolveTriage(profile, item.triageId, "dismissed") }
                                    .onSuccess { reload() }
                                    .onFailure { errorMsg = it.message ?: "忽略分诊失败" }
                                busyKey = null
                            }
                        },
                        onPromote = {
                            if (busyKey != null) return@TriageCard
                            busyKey = "tri:${item.triageId}"
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            noticeMsg = null
                            errorMsg = null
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

            if (!loading && errorMsg == null && snapshot.pendingApprovalRuns.isEmpty() && snapshot.checkpoints.isEmpty() && snapshot.triageItems.isEmpty()) {
                item {
                    Card(
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(vertical = 24.dp),
                    ) {
                        Column(modifier = Modifier.padding(20.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("收件箱已清空", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                            Text(
                                "当前没有待审批的命令、过夜检查点或未处理的分诊事件。",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }

            item { Spacer(Modifier.height(20.dp)) }
        }
    }

    val pendingDrift = driftConfirmCp
    if (pendingDrift != null) {
        AlertDialog(
            onDismissRequest = { driftConfirmCp = null },
            title = { Text("检测到代码或分支漂移") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(pendingDrift.second, style = MaterialTheme.typography.bodySmall)
                    Text(
                        "请确认当前分支状态符合预期，再强制恢复过夜检查点「${pendingDrift.first.title}」。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            },
            confirmButton = {
                Button(onClick = {
                    val cp = pendingDrift.first
                    driftConfirmCp = null
                    resumeCheckpoint(cp, allowDrift = true)
                }) { Text("确认漂移并恢复") }
            },
            dismissButton = {
                TextButton(onClick = { driftConfirmCp = null }) { Text("取消") }
            },
        )
    }

    val pendingCancel = cancelConfirmCp
    if (pendingCancel != null) {
        AlertDialog(
            onDismissRequest = { cancelConfirmCp = null },
            title = { Text("确认取消过夜检查点？") },
            text = { Text("将终止等待中的「${pendingCancel.title}」，操作不可撤销。", style = MaterialTheme.typography.bodySmall) },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = StudioColors.Danger),
                    onClick = {
                        val cp = pendingCancel
                        cancelConfirmCp = null
                        busyKey = cp.checkpointId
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

@Composable
private fun ApprovalCard(
    run: AgentRunDto,
    busy: Boolean,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
    onInterrupt: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(
                text = run.pendingApproval?.tool?.ifBlank { null } ?: "${run.backend} · 等待审批",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
            )
            val detail = run.pendingApproval?.command?.ifBlank { null }
                ?: run.pendingApproval?.summary?.ifBlank { null }
                ?: run.label?.ifBlank { null }
                ?: "Run ${run.runId}"
            Text(
                text = MobileWireOps.redactSecrets(detail, 360),
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = onApprove, enabled = !busy) { Text("批准") }
                OutlinedButton(
                    onClick = onDeny,
                    enabled = !busy,
                    colors = ButtonDefaults.outlinedButtonColors(contentColor = StudioColors.Danger),
                ) { Text("拒绝") }
                TextButton(onClick = onInterrupt, enabled = !busy) { Text("中断运行") }
            }
        }
    }
}

@Composable
private fun CheckpointCard(
    checkpoint: CheckpointDto,
    busy: Boolean,
    onResume: () -> Unit,
    onCancel: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Text(checkpoint.title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
            if (!checkpoint.summary.isNullOrBlank()) {
                Text(checkpoint.summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (!checkpoint.expectedHeadSha.isNullOrBlank()) {
                Text("HEAD ${checkpoint.expectedHeadSha.take(10)}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Button(onClick = onResume, enabled = !busy) { Text("复核并恢复") }
                TextButton(onClick = onCancel, enabled = !busy) { Text("取消检查点") }
            }
        }
    }
}

@Composable
private fun TriageCard(
    item: TriageItemDto,
    busy: Boolean = false,
    onDismiss: () -> Unit,
    onPromote: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    item.priority.uppercase(),
                    style = MaterialTheme.typography.labelSmall,
                    color = if (item.priority == "urgent") StudioColors.Danger else StudioColors.Accent,
                    fontWeight = FontWeight.Bold,
                )
                Text(item.title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Medium)
            }
            if (item.summary.isNotBlank()) {
                Text(item.summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                TextButton(enabled = !busy, onClick = onPromote) { Text("标记采纳") }
                TextButton(enabled = !busy, onClick = onDismiss) { Text("忽略") }
            }
        }
    }
}
