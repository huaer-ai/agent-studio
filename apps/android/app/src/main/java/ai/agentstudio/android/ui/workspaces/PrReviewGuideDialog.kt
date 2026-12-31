package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileSessionOps
import ai.agentstudio.android.util.ReviewGuideDto
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

@Composable
fun PrReviewGuideDialog(
    rpc: StudioRpcClient,
    profile: ConsoleProfile,
    workspaceId: String,
    onSelectFilePath: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    var guide by remember { mutableStateOf<ReviewGuideDto?>(null) }
    var loading by remember { mutableStateOf(true) }
    var err by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(workspaceId) {
        loading = true
        err = null
        runCatching { MobileSessionOps.loadReviewGuide(rpc, profile, workspaceId) }
            .onSuccess { guide = it }
            .onFailure { err = it.message ?: "生成审阅导览失败" }
        loading = false
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("PR 审阅导览 (Review Guide)") },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

                guide?.let { g ->
                    val riskColor = when (g.riskLevel) {
                        "high" -> StudioColors.Danger
                        "medium" -> StudioColors.Warn
                        else -> StudioColors.Ok
                    }
                    val riskLabel = when (g.riskLevel) {
                        "high" -> "高风险"
                        "medium" -> "中风险"
                        else -> "低风险"
                    }
                    Text(
                        "$riskLabel · 预计 ${g.estimatedMinutes} 分钟 · ${g.totalFiles} 文件 (+${g.totalInsertions}/-${g.totalDeletions})",
                        style = MaterialTheme.typography.labelMedium,
                        fontWeight = FontWeight.SemiBold,
                        color = riskColor,
                    )
                    if (g.checklist.isNotEmpty()) {
                        Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)) {
                            Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                Text("审阅清单", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                                for (item in g.checklist) {
                                    Text("• $item", style = MaterialTheme.typography.bodySmall)
                                }
                            }
                        }
                    }

                    if (g.chapters.isEmpty()) {
                        Text("当前无待审变更。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }

                    for (ch in g.chapters) {
                        val chColor = when (ch.risk) {
                            "high" -> StudioColors.Danger
                            "medium" -> StudioColors.Warn
                            else -> StudioColors.Ok
                        }
                        Card(
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(
                                    "${ch.order}. ${ch.title} (${ch.fileCount})",
                                    style = MaterialTheme.typography.titleSmall,
                                    fontWeight = FontWeight.SemiBold,
                                    color = chColor,
                                )
                                Text(ch.summary, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                for (f in ch.files.take(12)) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                onSelectFilePath(f.path)
                                                onDismiss()
                                            }
                                            .padding(vertical = 3.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text(
                                            f.path,
                                            style = MaterialTheme.typography.bodySmall,
                                            fontFamily = FontFamily.Monospace,
                                            color = StudioColors.Accent,
                                            modifier = Modifier.weight(1f),
                                        )
                                        Text(
                                            "+${f.insertions}/-${f.deletions}",
                                            style = MaterialTheme.typography.labelSmall,
                                            fontFamily = FontFamily.Monospace,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("关闭") }
        },
    )
}
