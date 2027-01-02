package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.RunReplayEntry
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.MobileWorkflowOps
import ai.agentstudio.android.util.PlaybookDto
import ai.agentstudio.android.util.WorkflowDetailDto
import ai.agentstudio.android.util.WorkflowStageDto
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

@Composable
internal fun WorkflowSummaryCard(wf: WorkflowDetailDto, workspaceName: String?, onClick: () -> Unit) {
    val tone = workflowStatusTone(wf.status)
    Card(
        onClick = onClick,
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text(wf.playbookId, style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = StudioColors.Accent)
                Surface(color = tone.copy(alpha = 0.16f), shape = RoundedCornerShape(6.dp)) {
                    Text(
                        MobileWorkflowOps.formatStatusLabel(wf.status),
                        style = MaterialTheme.typography.labelSmall,
                        color = tone,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                    )
                }
            }
            Text(wf.goal.ifBlank { wf.workflowRunId }, style = MaterialTheme.typography.bodyMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
            val doneCount = wf.stages.count { it.status == "completed" }
            val meta = buildList {
                if (!workspaceName.isNullOrBlank()) add(workspaceName)
                if (wf.stages.isNotEmpty()) add("阶段 $doneCount/${wf.stages.size}")
                if (wf.spentUsd > 0) add("$${"%.3f".format(wf.spentUsd)}")
            }.joinToString(" · ")
            if (meta.isNotBlank()) {
                Text(meta, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
internal fun PlaybookTemplateCard(playbook: PlaybookDto, onLaunch: () -> Unit) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f)) {
                    Text(playbook.name.ifBlank { playbook.playbookId }, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                    Text(
                        "${playbook.playbookId}${if (playbook.builtin) " · 内置" else " · 自定义"}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                FilledTonalButton(onClick = onLaunch) { Text("发起编排") }
            }
            if (playbook.description.isNotBlank()) {
                Text(playbook.description, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Row(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                playbook.stages.forEach { st ->
                    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = RoundedCornerShape(6.dp)) {
                        Text(
                            "${st.id}:${MobileWorkflowOps.formatStageKindLabel(st.kind)}",
                            style = MaterialTheme.typography.labelSmall,
                            modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                }
            }
        }
    }
}

@Composable
internal fun WorkflowDetailBody(
    workflow: WorkflowDetailDto,
    workspaceName: String?,
    showArtifacts: Boolean,
    onToggleArtifacts: () -> Unit,
    actionBusy: Boolean,
    onResume: () -> Unit,
    onRequestCancel: () -> Unit,
    onOpenRunLog: (String) -> Unit,
) {
    val tone = workflowStatusTone(workflow.status)
    val cap = workflow.policy.effectiveMaxBudgetUsd
    val spent = workflow.spentUsd
    val visibleArtifacts = remember(workflow.artifacts) { workflow.visibleArtifacts }

    LazyColumn(
        modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp, vertical = 8.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        item {
            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer), modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                        Text(MobileWorkflowOps.formatStatusLabel(workflow.status), color = tone, fontWeight = FontWeight.SemiBold, style = MaterialTheme.typography.labelLarge)
                        Text(workflow.workflowRunId.take(14), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    Text(workflow.goal, style = MaterialTheme.typography.bodyMedium)
                    workspaceName?.let {
                        Text("工作区: $it", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    if (cap > 0) {
                        val ratio = (spent / cap).toFloat().coerceIn(0f, 1f)
                        Text("预算消耗: $${"%.3f".format(spent)} / $${"%.2f".format(cap)} USD", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        LinearProgressIndicator(progress = { ratio }, modifier = Modifier.fillMaxWidth())
                    } else if (spent > 0) {
                        Text("已消耗: $${"%.3f".format(spent)} USD", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    workflow.errorMessage?.takeIf { it.isNotBlank() }?.let { err ->
                        Text(MobileWireOps.redactSecrets(err, 220), style = MaterialTheme.typography.bodySmall, color = StudioColors.Danger)
                    }
                    if (!workflow.isTerminal) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (workflow.isSleepingHuman) {
                                Button(onClick = onResume, enabled = !actionBusy) {
                                    Text(if (actionBusy) "处理中…" else "确认放行并继续")
                                }
                            }
                            OutlinedButton(
                                onClick = onRequestCancel,
                                enabled = !actionBusy,
                                colors = ButtonDefaults.outlinedButtonColors(contentColor = StudioColors.Danger),
                            ) { Text("取消编排") }
                        }
                    }
                }
            }
        }

        item {
            Text("阶段流水线 (${workflow.stages.size})", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
        }
        items(workflow.stages, key = { it.stageExecId.ifBlank { "${it.stageIndex}:${it.stageId}" } }) { st ->
            StageTimelineCard(stage = st, onOpenRunLog = onOpenRunLog)
        }

        if (visibleArtifacts.isNotEmpty()) {
            item {
                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow), modifier = Modifier.fillMaxWidth()) {
                    Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                            Text("黑板产物 (${visibleArtifacts.size})", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                            TextButton(onClick = onToggleArtifacts) { Text(if (showArtifacts) "收起" else "展开") }
                        }
                        if (showArtifacts) {
                            visibleArtifacts.forEach { (k, v) ->
                                Text(k, style = MaterialTheme.typography.labelMedium, fontFamily = FontFamily.Monospace, color = StudioColors.Accent)
                                Text(v, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                                HorizontalDivider()
                            }
                        }
                    }
                }
            }
        }
        item { Spacer(Modifier.height(20.dp)) }
    }
}

@Composable
internal fun StageTimelineCard(stage: WorkflowStageDto, onOpenRunLog: (String) -> Unit) {
    val tone = workflowStatusTone(stage.status)
    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow), modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("${stage.stageIndex + 1}. ${stage.stageId}", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, shape = RoundedCornerShape(6.dp)) {
                        Text(MobileWorkflowOps.formatStageKindLabel(stage.kind), style = MaterialTheme.typography.labelSmall, modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp))
                    }
                    Text(MobileWorkflowOps.formatStatusLabel(stage.status), style = MaterialTheme.typography.labelSmall, color = tone, fontWeight = FontWeight.SemiBold)
                }
            }
            val meta = buildList {
                if (stage.attempt > 0) add("尝试 #${stage.attempt}")
                stage.verdict?.takeIf { it.isNotBlank() }?.let { add("结论: $it") }
                val taskCount = stage.tasks?.keys?.count { !it.startsWith("__") } ?: 0
                if (taskCount > 0) add("子任务 $taskCount 项")
            }.joinToString(" · ")
            if (meta.isNotBlank()) {
                Text(meta, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            if (stage.outputSummary.isNotBlank()) {
                Text(
                    MobileWireOps.redactMultilineSecrets(stage.outputSummary, 400),
                    style = MaterialTheme.typography.bodySmall,
                    maxLines = 6,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            stage.errorMessage?.takeIf { it.isNotBlank() }?.let { err ->
                Text(MobileWireOps.redactSecrets(err, 220), style = MaterialTheme.typography.bodySmall, color = StudioColors.Danger)
            }
            stage.remoteRunId?.takeIf { it.isNotBlank() }?.let { rid ->
                TextButton(onClick = { onOpenRunLog(rid) }, contentPadding = PaddingValues(horizontal = 4.dp)) {
                    Text("查看执行日志 (${rid.take(10)})")
                }
            }
        }
    }
}

@Composable
internal fun WorkflowRunReplayDialog(
    profile: ConsoleProfile,
    repository: StudioRepository,
    runId: String,
    onDismiss: () -> Unit,
) {
    var entries by remember(runId) { mutableStateOf<List<RunReplayEntry>>(emptyList()) }
    var loading by remember(runId) { mutableStateOf(true) }
    var err by remember(runId) { mutableStateOf<String?>(null) }
    LaunchedEffect(runId) {
        runCatching { repository.loadRunReplay(profile, runId) }
            .onSuccess { entries = it }
            .onFailure { err = it.message ?: "读取执行日志失败" }
        loading = false
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("阶段执行日志 · ${runId.take(10)}") },
        text = {
            Column(Modifier.fillMaxWidth().heightIn(min = 100.dp, max = 360.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
                if (!loading && err == null && entries.isEmpty()) {
                    Text("暂无可回放日志。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                } else {
                    LazyColumn(Modifier.fillMaxWidth().weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        itemsIndexed(entries, key = { idx, e -> "$idx-${e.seq}-${e.kind}" }) { _, e ->
                            Text("[${e.kind}] ${MobileWireOps.redactMultilineSecrets(e.text, 600)}", style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("关闭") } },
    )
}

@Composable
internal fun workflowStatusTone(status: String): Color = when (status) {
    "running", "queued" -> StudioColors.Accent
    "sleeping_awaiting_human" -> StudioColors.Warn
    "completed" -> StudioColors.Ok
    "failed" -> StudioColors.Danger
    else -> MaterialTheme.colorScheme.onSurfaceVariant
}
