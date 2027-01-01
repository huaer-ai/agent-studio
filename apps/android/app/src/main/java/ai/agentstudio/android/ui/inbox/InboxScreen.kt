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
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.fragment.app.FragmentActivity
import ai.agentstudio.android.data.AgentRunDto
import ai.agentstudio.android.data.CheckpointDto
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.InboxSnapshot
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.TriageItemDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.BiometricGate
import ai.agentstudio.android.util.LocalSnapshotCache
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun InboxScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    refreshSignal: Int,
    snapshotCache: LocalSnapshotCache? = null,
    onBadgeCountChanged: (Int) -> Unit,
) {
    val context = LocalContext.current
    val activity = context as? FragmentActivity
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()

    val cachedPair = remember(profile.id, snapshotCache) { snapshotCache?.loadInbox(profile.id) }
    var snapshot by remember(profile.id) { mutableStateOf(cachedPair?.first ?: InboxSnapshot()) }
    var syncedAtMs by remember(profile.id) { mutableStateOf(cachedPair?.second ?: 0L) }
    var loading by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var busyKey by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(profile.id, cachedPair) {
        cachedPair?.first?.let { cached ->
            onBadgeCountChanged(cached.pendingApprovalRuns.size + cached.checkpoints.size + cached.triageItems.count { t -> t.priority == "urgent" })
        }
    }

    fun reload() {
        loading = true
        errorMsg = null
        scope.launch {
            runCatching { repository.loadInbox(profile) }
                .onSuccess {
                    snapshot = it
                    syncedAtMs = System.currentTimeMillis()
                    snapshotCache?.saveInbox(profile.id, it)
                    onBadgeCountChanged(it.pendingApprovalRuns.size + it.checkpoints.size + it.triageItems.count { t -> t.priority == "urgent" })
                }
                .onFailure { errorMsg = it.message ?: "刷新收件箱失败" }
            loading = false
        }
    }

    LaunchedEffect(profile.id, refreshSignal) { reload() }

    fun runApproval(run: AgentRunDto, decision: String) {
        val approvalId = run.pendingApprovalId ?: return
        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
        val execute = {
            busyKey = "$approvalId:$decision"
            scope.launch {
                runCatching { repository.decideApproval(profile, run.runId, approvalId, decision) }
                    .onFailure { errorMsg = it.message ?: "审批提交失败" }
                busyKey = null
                reload()
            }
        }
        if (decision == "approve" && profile.requireBiometricForApprovals && activity != null) {
            BiometricGate.confirm(
                activity = activity,
                title = "确认批准高危操作",
                subtitle = run.pendingApproval?.tool ?: run.backend,
                onSuccess = { execute() },
                onError = { errorMsg = it },
            )
        } else {
            execute()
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
                if (errorMsg != null) {
                    Text(errorMsg!!, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                }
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
                    ApprovalCard(
                        run = run,
                        busy = busyKey?.startsWith(run.pendingApprovalId ?: "") == true,
                        onApprove = { runApproval(run, "approve") },
                        onDeny = { runApproval(run, "deny") },
                        onInterrupt = {
                            scope.launch {
                                runCatching { repository.interruptRun(profile, run.runId) }
                                reload()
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
                        onResume = {
                            busyKey = cp.checkpointId
                            scope.launch {
                                runCatching { repository.actCheckpoint(profile, cp.checkpointId, true) }
                                    .onFailure { errorMsg = it.message }
                                busyKey = null
                                reload()
                            }
                        },
                        onCancel = {
                            busyKey = cp.checkpointId
                            scope.launch {
                                runCatching { repository.actCheckpoint(profile, cp.checkpointId, false) }
                                    .onFailure { errorMsg = it.message }
                                busyKey = null
                                reload()
                            }
                        },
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
                        onDismiss = {
                            scope.launch {
                                runCatching { repository.resolveTriage(profile, item.triageId, "dismissed") }
                                reload()
                            }
                        },
                        onArchive = {
                            scope.launch {
                                runCatching { repository.resolveTriage(profile, item.triageId, "archived") }
                                reload()
                            }
                        },
                    )
                }
            }

            if (!loading && snapshot.pendingApprovalRuns.isEmpty() && snapshot.checkpoints.isEmpty() && snapshot.triageItems.isEmpty()) {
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
                text = run.pendingApproval?.tool ?: "${run.backend} · 等待审批",
                style = MaterialTheme.typography.titleSmall,
                fontWeight = FontWeight.SemiBold,
            )
            val detail = run.pendingApproval?.summary
                ?: run.pendingApproval?.command
                ?: run.label
                ?: "Run ${run.runId}"
            Text(detail, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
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
    onDismiss: () -> Unit,
    onArchive: () -> Unit,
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
                TextButton(onClick = onArchive) { Text("已阅归档") }
                TextButton(onClick = onDismiss) { Text("忽略") }
            }
        }
    }
}
