package ai.agentstudio.android.ui.inbox

import ai.agentstudio.android.data.AgentRunDto
import ai.agentstudio.android.data.CheckpointDto
import ai.agentstudio.android.data.TriageItemDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.InboxAutopilotDto
import ai.agentstudio.android.util.InboxPrAttentionDto
import ai.agentstudio.android.util.InboxUnreadRunDto
import ai.agentstudio.android.util.InboxWaitingTaskDto
import ai.agentstudio.android.util.MobileWireOps
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun ApprovalCard(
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
internal fun CheckpointCard(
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
internal fun TriageCard(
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
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                val priColor = when (item.priority) {
                    "urgent" -> StudioColors.Danger
                    "normal" -> StudioColors.Warn
                    else -> MaterialTheme.colorScheme.onSurfaceVariant
                }
                Text(item.priority.uppercase(), style = MaterialTheme.typography.labelSmall, color = priColor, fontWeight = FontWeight.Bold)
                Text(item.title, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Medium)
            }
            if (!item.summary.isNullOrBlank()) {
                Text(MobileWireOps.redactSecrets(item.summary, 280), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilledTonalButton(onClick = onPromote, enabled = !busy) { Text("转交助手处理") }
                TextButton(onClick = onDismiss, enabled = !busy) { Text("忽略") }
            }
        }
    }
}

@Composable
internal fun FailingPrInboxCard(
    pr: InboxPrAttentionDto,
    busy: Boolean,
    onTriggerFix: () -> Unit,
) {
    val isFailing = pr.ciState == "failing" || pr.ciState == "failed"
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(
                    "PR #${pr.prNumber} · ${pr.repo.ifBlank { pr.workspaceName }}",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    if (isFailing) "CI 失败" else pr.state,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (isFailing) StudioColors.Danger else StudioColors.Warn,
                    fontWeight = FontWeight.Bold,
                )
            }
            if (pr.branch.isNotBlank()) {
                Text("分支 ${pr.branch} · ${pr.workspaceName}", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (isFailing && pr.bindingId.isNotBlank()) {
                FilledTonalButton(onClick = onTriggerFix, enabled = !busy) { Text("一键触发 CI 修复") }
            }
        }
    }
}

@Composable
internal fun WaitingTaskInboxCard(
    task: InboxWaitingTaskDto,
    onOpenSession: (sessionId: String, title: String) -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(task.title.ifBlank { task.taskId }, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f), maxLines = 2, overflow = TextOverflow.Ellipsis)
                Text(if (task.status == "blocked") "阻塞" else "待你处理", style = MaterialTheme.typography.labelSmall, color = StudioColors.Warn, fontWeight = FontWeight.SemiBold)
            }
            if (task.nextStep.isNotBlank()) {
                Text(MobileWireOps.redactSecrets(task.nextStep, 200), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            val sid = task.sessionId?.takeIf { it.isNotBlank() }
            if (sid != null) {
                TextButton(onClick = { onOpenSession(sid, task.title) }, contentPadding = PaddingValues(horizontal = 4.dp)) {
                    Text("进入关联会话 →")
                }
            }
        }
    }
}

@Composable
internal fun UnreadRunInboxCard(
    run: InboxUnreadRunDto,
    busy: Boolean,
    onMarkRead: () -> Unit,
    onOpenSession: (sessionId: String, title: String) -> Unit,
) {
    val failed = run.state == "failed" || run.state == "interrupted"
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(5.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(
                    run.label.ifBlank { "${run.backend} · ${run.workspaceName}" },
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    if (failed) "失败" else "已完成",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (failed) StudioColors.Danger else StudioColors.Ok,
                    fontWeight = FontWeight.SemiBold,
                )
            }
            if (!run.error.isNullOrBlank()) {
                Text(MobileWireOps.redactSecrets(run.error, 180), style = MaterialTheme.typography.bodySmall, color = StudioColors.Danger, maxLines = 2, overflow = TextOverflow.Ellipsis)
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                val sid = run.sessionId?.takeIf { it.isNotBlank() }
                if (sid != null) {
                    FilledTonalButton(onClick = { onOpenSession(sid, run.label.ifBlank { run.workspaceName }) }, enabled = !busy) { Text("查看结果") }
                }
                TextButton(onClick = onMarkRead, enabled = !busy) { Text("标为已读") }
            }
        }
    }
}

@Composable
internal fun AutopilotInboxCard(ap: InboxAutopilotDto) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(modifier = Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("Autopilot · ${ap.workspaceName.ifBlank { ap.apRunId.take(10) }}", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                Text(ap.verdict ?: ap.state, style = MaterialTheme.typography.labelSmall, color = if (ap.state == "failed") StudioColors.Danger else StudioColors.Warn)
            }
            if (ap.summary.isNotBlank()) {
                Text(MobileWireOps.redactSecrets(ap.summary, 220), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 3, overflow = TextOverflow.Ellipsis)
            }
        }
    }
}
