package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.PrBindingDto
import ai.agentstudio.android.util.PrFailedCheckDto
import ai.agentstudio.android.util.PrReviewThreadDto
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun PrStatusSummaryCard(binding: PrBindingDto, onOpenExternal: () -> Unit) {
    val ciColor = when (binding.ciState) {
        "passed", "passing", "success" -> StudioColors.Ok
        "failed", "failing", "failure", "error" -> StudioColors.Danger
        else -> StudioColors.Warn
    }
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    "PR #${binding.prNumber} · ${binding.repo}",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                if (binding.webUrl.isNotBlank()) {
                    TextButton(onClick = onOpenExternal) { Text("浏览器打开 ↗") }
                }
            }
            Text(
                "分支 ${binding.branch} · HEAD ${binding.lastHeadSha?.take(8) ?: "-"}",
                style = MaterialTheme.typography.labelSmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AssistChip(onClick = {}, label = { Text("状态: ${binding.state}") })
                AssistChip(
                    onClick = {},
                    label = { Text("CI: ${binding.ciState}", color = ciColor, fontWeight = FontWeight.SemiBold) },
                )
                if (binding.reviewState.isNotBlank() && binding.reviewState != "none") {
                    AssistChip(onClick = {}, label = { Text("审阅: ${binding.reviewState}") })
                }
                AssistChip(onClick = {}, label = { Text("自动轮次 ${binding.autoRoundsUsed}/${binding.effectiveMaxRounds}") })
            }
        }
    }
}

@Composable
fun FailedCheckCard(check: PrFailedCheckDto, onCopyLog: () -> Unit) {
    Card(
        colors = CardDefaults.cardColors(containerColor = StudioColors.Danger.copy(alpha = 0.08f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Column(Modifier.weight(1f)) {
                    Text(check.name, style = MaterialTheme.typography.titleSmall, fontFamily = FontFamily.Monospace, color = StudioColors.Danger)
                    Text(check.conclusion.ifBlank { "failure" }, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                TextButton(onClick = onCopyLog) { Text("复制日志") }
            }
            if (check.summary.isNotBlank()) {
                Text(check.summary, style = MaterialTheme.typography.bodySmall)
            }
            if (check.logTail.isNotBlank()) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerHighest,
                    shape = MaterialTheme.shapes.small,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        check.logTail,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 15.sp,
                        modifier = Modifier.horizontalScroll(rememberScrollState()).padding(8.dp),
                    )
                }
            }
        }
    }
}

@Composable
fun ReviewThreadCard(
    thread: PrReviewThreadDto,
    busy: Boolean,
    onReply: () -> Unit,
    onToggleResolve: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    buildString {
                        append(thread.path.ifBlank { "讨论线程" })
                        if (thread.line != null) append(":${thread.line}")
                    },
                    style = MaterialTheme.typography.labelMedium,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                Text(
                    if (thread.isResolved) "已解决" else "未解决",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (thread.isResolved) StudioColors.Ok else StudioColors.Warn,
                )
            }
            val diffHunk = thread.diffHunk
            if (!diffHunk.isNullOrBlank()) {
                Surface(color = MaterialTheme.colorScheme.surfaceContainerHighest, shape = MaterialTheme.shapes.extraSmall) {
                    Text(
                        diffHunk.lines().takeLast(6).joinToString("\n"),
                        fontFamily = FontFamily.Monospace,
                        fontSize = 10.sp,
                        lineHeight = 14.sp,
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(6.dp),
                    )
                }
            }
            for (c in thread.comments) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text("@${c.author}", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = StudioColors.Accent)
                    Text(c.body, style = MaterialTheme.typography.bodySmall)
                }
            }
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilledTonalButton(enabled = !busy, onClick = onReply) { Text("回复") }
                OutlinedButton(enabled = !busy, onClick = onToggleResolve) {
                    Text(if (thread.isResolved) "重新打开" else "标记解决")
                }
            }
        }
    }
}

@Composable
fun MergePrConfirmDialog(
    binding: PrBindingDto,
    requireBiometric: Boolean,
    onConfirm: (method: String) -> Unit,
    onDismiss: () -> Unit,
) {
    var selectedMethod by remember { mutableStateOf("squash") }
    val shaShort = binding.lastHeadSha?.take(8).orEmpty()
    val ciPassing = binding.ciState in setOf("passed", "passing", "success")

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("确认合并 PR #${binding.prNumber}") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    "${binding.repo} (${binding.branch})",
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                )
                Text(
                    "锁定 HEAD SHA: $shaShort · CI: ${binding.ciState} · 审阅: ${binding.reviewState}",
                    style = MaterialTheme.typography.labelSmall,
                    color = if (ciPassing) StudioColors.Ok else StudioColors.Warn,
                )
                if (!ciPassing) {
                    Card(colors = CardDefaults.cardColors(containerColor = StudioColors.Warn.copy(alpha = 0.14f))) {
                        Text(
                            "提示：当前 CI 状态并非全部通过，请确认后再合并。服务端将原子校验 HEAD SHA，防止合并前被他人推送覆盖。",
                            style = MaterialTheme.typography.bodySmall,
                            color = StudioColors.Warn,
                            modifier = Modifier.padding(10.dp),
                        )
                    }
                }
                Text("合并方式", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf("squash" to "Squash", "merge" to "Merge", "rebase" to "Rebase").forEach { (id, label) ->
                        FilterChip(
                            selected = selectedMethod == id,
                            onClick = { selectedMethod = id },
                            label = { Text(label) },
                        )
                    }
                }
                if (requireBiometric) {
                    Text(
                        "点击确认后将触发设备生物识别 / 锁屏密码门禁。",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        },
        confirmButton = {
            Button(onClick = { onConfirm(selectedMethod) }) {
                Text("确认合并")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        },
    )
}

@Composable
fun ReplyPrThreadDialog(
    thread: PrReviewThreadDto,
    onSend: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var body by remember { mutableStateOf("") }
    val loc = buildString {
        append(thread.path.ifBlank { "PR 讨论" })
        if (thread.line != null) append(":${thread.line}")
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("回复审阅评论") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    loc,
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                thread.comments.lastOrNull()?.let { latest ->
                    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow)) {
                        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text("@${latest.author}", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold)
                            Text(latest.body.take(240), style = MaterialTheme.typography.bodySmall)
                        }
                    }
                }
                OutlinedTextField(
                    value = body,
                    onValueChange = { body = it },
                    label = { Text("输入回复内容") },
                    minLines = 3,
                    maxLines = 6,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = {
            Button(
                enabled = body.isNotBlank(),
                onClick = { onSend(body.trim()) },
            ) { Text("发送回复") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        },
    )
}
