package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ParallelRaceDto
import ai.agentstudio.android.util.RaceCandidateDto
import ai.agentstudio.android.util.RaceDiffResultDto
import ai.agentstudio.android.util.VerifierResultDto
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private val RACE_BACKENDS = listOf(
    "codex" to "Codex",
    "claude-code" to "Claude Code",
    "opencode" to "OpenCode",
    "agy" to "AGY",
)

@Composable
fun StartRaceDialog(
    onStart: (prompt: String, backends: List<String>) -> Unit,
    onDismiss: () -> Unit,
) {
    var prompt by remember { mutableStateOf("") }
    var selected by remember { mutableStateOf(listOf("codex", "claude-code")) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("发起多模型并行竞速 (Parallel Race)") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text(
                    "将在独立 Git Worktree 沙箱中并行运行 2–4 个模型，互不覆盖；完成后可对比 Diff 并一键采纳最佳方案（自动创建可回滚 Checkpoint）。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Text("选择参赛后端（已选 ${selected.size}/4）", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for ((id, label) in RACE_BACKENDS) {
                        val isSelected = id in selected
                        FilterChip(
                            selected = isSelected,
                            onClick = {
                                selected = when {
                                    isSelected -> selected - id
                                    selected.size < 4 -> selected + id
                                    else -> selected
                                }
                            },
                            label = { Text(label) },
                        )
                    }
                }
                OutlinedTextField(
                    value = prompt,
                    onValueChange = { prompt = it },
                    label = { Text("输入同一份任务需求") },
                    minLines = 3,
                    maxLines = 6,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        },
        confirmButton = {
            Button(
                enabled = selected.size in 2..4 && prompt.isNotBlank(),
                onClick = { onStart(prompt.trim(), selected) },
            ) { Text("开始竞速 (${selected.size})") }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("取消") }
        },
    )
}

@Composable
fun CandidateDiffPreviewDialog(
    candidate: RaceCandidateDto,
    diffResult: RaceDiffResultDto?,
    loading: Boolean,
    error: String?,
    canAdopt: Boolean,
    onAdopt: () -> Unit,
    onDismiss: () -> Unit,
) {
    val dark = isSystemInDarkTheme()
    val lines = remember(diffResult?.diff) {
        diffResult?.diff?.lines()?.take(400).orEmpty()
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("候选方案 Diff · ${candidate.label.ifBlank { candidate.backend }}") },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().heightIn(min = 160.dp, max = 420.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "分支 ${candidate.branch} · 状态 ${candidate.state}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

                if (!loading && error == null) {
                    if (lines.isEmpty()) {
                        Text("该候选工作树当前无代码变更。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    } else {
                        LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f)) {
                            items(lines) { line ->
                                val bg = when {
                                    line.startsWith("+") && !line.startsWith("+++") ->
                                        if (dark) Color(0xFF143822) else Color(0xFFE6F8EC)
                                    line.startsWith("-") && !line.startsWith("---") ->
                                        if (dark) Color(0xFF3E1818) else Color(0xFFFDECEC)
                                    line.startsWith("@@") ->
                                        if (dark) Color(0xFF1B2B44) else Color(0xFFE8F0FE)
                                    else -> Color.Transparent
                                }
                                Text(
                                    text = line,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    lineHeight = 15.sp,
                                    modifier = Modifier.fillMaxWidth().background(bg).padding(horizontal = 4.dp, vertical = 1.dp),
                                )
                            }
                        }
                        if (diffResult?.truncated == true) {
                            Text("（Diff 已截断展示前 64 KB）", style = MaterialTheme.typography.labelSmall, color = StudioColors.Warn)
                        }
                    }
                }
            }
        },
        confirmButton = {
            if (canAdopt) {
                Button(onClick = onAdopt) { Text("采纳此方案") }
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss) { Text("关闭") }
        },
    )
}

@Composable
fun ConfirmRaceCleanupDialog(
    racePrompt: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("确认清理临时工作树？") },
        text = { Text("将移除本次竞速「${racePrompt.take(48)}」创建的临时 Git Worktree，未采纳的候选改动将被清理。") },
        confirmButton = {
            Button(
                colors = ButtonDefaults.buttonColors(containerColor = StudioColors.Danger),
                onClick = onConfirm,
            ) { Text("清理") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
internal fun RaceCard(
    race: ParallelRaceDto,
    isSandbox: Boolean,
    busy: Boolean,
    onOpenCompare: () -> Unit = {},
    onInspectDiff: (RaceCandidateDto) -> Unit,
    onVerifyCandidate: (RaceCandidateDto) -> Unit,
    onVerifyAll: () -> Unit,
    onEmitDecisionCard: () -> Unit,
    onAdopt: (RaceCandidateDto) -> Unit,
    onCleanup: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(race.prompt.take(72), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                Text(
                    race.status,
                    style = MaterialTheme.typography.labelSmall,
                    color = when (race.status) {
                        "adopted" -> StudioColors.Ok
                        "running" -> StudioColors.Accent
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
            }
            for (c in race.candidates) {
                val isWinner = race.adoptedCandidateId == c.id
                val isRecommended = race.recommendedCandidateId == c.id && race.adoptedCandidateId == null
                Surface(
                    color = if (isWinner || isRecommended) StudioColors.Ok.copy(alpha = 0.12f) else MaterialTheme.colorScheme.surfaceContainerLow,
                    shape = MaterialTheme.shapes.small,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(
                                buildString {
                                    if (isRecommended) append("★ ")
                                    append(c.label.ifBlank { c.backend })
                                    if (isWinner) append(" [已采纳]") else if (isRecommended) append(" [推荐]")
                                },
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(c.state, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        val diffMeta = c.diffSummary?.let { "${it.changedFiles} 文件 (+${it.addedLines}/-${it.deletions})" } ?: "等待变更"
                        val costMeta = c.usageSummary?.costUsd?.takeIf { it > 0 }?.let { " · $${"%.3f".format(it)}" } ?: ""
                        Text("$diffMeta$costMeta", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
                        c.verifierResult?.let { vr ->
                            val tone = when (vr.verdict) {
                                "pass" -> StudioColors.Ok
                                "fail" -> StudioColors.Danger
                                else -> StudioColors.Warn
                            }
                            Text(
                                ":ro ${vr.verdict.uppercase()} · ${vr.summary}",
                                style = MaterialTheme.typography.labelSmall,
                                color = tone,
                                fontWeight = FontWeight.Medium,
                                maxLines = 2,
                            )
                            for (f in vr.findings.take(2)) {
                                Text("• $f", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2)
                            }
                        }
                        c.spawnError?.takeIf { it.isNotBlank() }?.let {
                            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                        }
                        if (c.wsReady && !c.removed) {
                            Row(
                                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                OutlinedButton(enabled = !busy, onClick = { onInspectDiff(c) }) { Text("查看 Diff") }
                                if (isSandbox) {
                                    OutlinedButton(enabled = !busy, onClick = { onVerifyCandidate(c) }) { Text(":ro 校验") }
                                }
                                if (race.adoptedCandidateId == null) {
                                    FilledTonalButton(enabled = !busy, onClick = { onAdopt(c) }) { Text("采纳") }
                                }
                            }
                        }
                    }
                }
            }
            val hasReady = race.candidates.any { it.wsReady && !it.removed }
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (race.candidates.size >= 2) {
                    FilledTonalButton(enabled = !busy, onClick = onOpenCompare) { Text("对比矩阵") }
                }
                if (hasReady && isSandbox) {
                    FilledTonalButton(enabled = !busy, onClick = onVerifyAll) { Text("全部 :ro 校验") }
                }
                if (hasReady) {
                    OutlinedButton(enabled = !busy, onClick = onEmitDecisionCard) { Text("晨间决策卡") }
                }
                if (race.cleanedAt.isNullOrBlank()) {
                    TextButton(enabled = !busy, onClick = onCleanup) { Text("清理临时 Worktree") }
                }
            }
        }
    }
}

@Composable
internal fun VerifierVerdictCard(vr: VerifierResultDto) {
    val tone = when (vr.verdict) {
        "pass" -> StudioColors.Ok
        "fail" -> StudioColors.Danger
        else -> StudioColors.Warn
    }
    Card(
        colors = CardDefaults.cardColors(containerColor = tone.copy(alpha = 0.12f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("结论：${vr.verdict.uppercase()}", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold, color = tone)
                Text(
                    "exit=${vr.exitCode}${if (vr.costUsd > 0) " · $${"%.3f".format(vr.costUsd)}" else ""}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                )
            }
            Text(vr.summary, style = MaterialTheme.typography.bodySmall)
            if (vr.findings.isNotEmpty()) {
                Text("发现项 (${vr.findings.size})", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                for (f in vr.findings) {
                    Text("• $f", style = MaterialTheme.typography.bodySmall)
                }
            }
            if (vr.commandsRun.isNotEmpty()) {
                Text("已执行命令", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                for (cmd in vr.commandsRun.take(8)) {
                    Text("$ $cmd", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
                }
            }
        }
    }
}
