package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileWorkflowOps
import ai.agentstudio.android.util.PlaybookDto
import ai.agentstudio.android.util.WorkflowDetailDto
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import java.util.UUID

/**
 * Dialog to launch a Layer 2 declarative Playbook against a chosen workspace (Q15).
 */
@Composable
fun WorkflowLaunchDialog(
    profile: ConsoleProfile,
    repository: StudioRepository,
    playbook: PlaybookDto,
    workspaces: List<WorkspaceDto>,
    onLaunched: (WorkflowDetailDto) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val requiresWorkspace = remember(playbook.stages) { playbook.stages.any { it.kind != "human_gate" } }
    val connectedWorkspaces = remember(workspaces) { workspaces.filter { it.connection?.state == "connected" } }
    // AA2-0 P1-8: never pre-select an offline workspace; allow null when !requiresWorkspace.
    var selectedWsId by remember(playbook.playbookId, workspaces) {
        mutableStateOf(connectedWorkspaces.firstOrNull()?.workspaceId)
    }
    var goal by remember(playbook.playbookId) { mutableStateOf("") }
    // Stable idempotency key per dialog launch attempt so retries do not duplicate runs.
    var opId by remember(playbook.playbookId) { mutableStateOf("android:wfr:${UUID.randomUUID()}") }
    var submitting by remember { mutableStateOf(false) }
    var errMsg by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = { if (!submitting) onDismiss() },
        title = {
            Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text("发起编排 · ${playbook.name.ifBlank { playbook.playbookId }}", style = MaterialTheme.typography.titleMedium)
                Text(
                    playbook.playbookId,
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        text = {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 420.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (playbook.description.isNotBlank()) {
                    Text(
                        playbook.description,
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                // Stage pipeline chips preview
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    playbook.stages.forEachIndexed { idx, st ->
                        if (idx > 0) {
                            Text("→", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        Surface(
                            color = when (st.kind) {
                                "verify_ro" -> StudioColors.Ok.copy(alpha = 0.14f)
                                "human_gate" -> StudioColors.Warn.copy(alpha = 0.16f)
                                else -> StudioColors.Accent.copy(alpha = 0.14f)
                            },
                            shape = RoundedCornerShape(6.dp),
                        ) {
                            Text(
                                "${st.name.ifBlank { st.id }} (${MobileWorkflowOps.formatStageKindLabel(st.kind)})",
                                style = MaterialTheme.typography.labelSmall,
                                modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp),
                            )
                        }
                    }
                }

                // Budget & verifier constraints summary
                val capLabel = if (playbook.constraints.maxBudgetUsd > 0) {
                    "预算上限 $${"%.2f".format(playbook.constraints.maxBudgetUsd)}"
                } else {
                    "沿用项目预算"
                }
                val roLabel = if (playbook.constraints.requireRoVerifier) "强制 :ro 校验" else "可选校验"
                Text(
                    "$capLabel · $roLabel · 零 eval 声明式",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                // Workspace selector
                Text(
                    if (requiresWorkspace) "目标工作区（必选）" else "目标工作区（可选）",
                    style = MaterialTheme.typography.labelMedium,
                    fontWeight = FontWeight.SemiBold,
                )
                if (workspaces.isEmpty()) {
                    Text(
                        if (requiresWorkspace) "当前没有可用工作区，请先在桌面端接入工作区。" else "无工作区（仅人工门禁可无工作区运行）",
                        style = MaterialTheme.typography.bodySmall,
                        color = if (requiresWorkspace) StudioColors.Warn else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        if (!requiresWorkspace) {
                            FilterChip(
                                selected = selectedWsId == null,
                                onClick = {
                                    selectedWsId = null
                                    opId = "android:wfr:${UUID.randomUUID()}"
                                },
                                label = { Text("不绑定工作区") },
                            )
                        }
                        workspaces.forEach { ws ->
                            val online = ws.connection?.state == "connected"
                            FilterChip(
                                selected = selectedWsId == ws.workspaceId,
                                onClick = {
                                    selectedWsId = ws.workspaceId
                                    opId = "android:wfr:${UUID.randomUUID()}"
                                },
                                enabled = online,
                                label = {
                                    Text(if (online) ws.name else "${ws.name} (离线)")
                                },
                            )
                        }
                    }
                }

                OutlinedTextField(
                    value = goal,
                    onValueChange = {
                        goal = it
                        opId = "android:wfr:${UUID.randomUUID()}"
                    },
                    label = { Text("编排目标 (Goal)") },
                    placeholder = { Text("描述要实现的功能、测试要求与验收标准…") },
                    minLines = 3,
                    maxLines = 6,
                    modifier = Modifier.fillMaxWidth(),
                )

                errMsg?.let {
                    Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                }
            }
        },
        confirmButton = {
            val selectedOnline = workspaces.firstOrNull { it.workspaceId == selectedWsId }?.connection?.state == "connected"
            val canSubmit = !submitting && goal.isNotBlank() && (!requiresWorkspace || selectedOnline)
            Button(
                enabled = canSubmit,
                onClick = {
                    submitting = true
                    errMsg = null
                    scope.launch {
                        runCatching {
                            MobileWorkflowOps.startWorkflow(
                                rpc = repository.rpc,
                                profile = profile,
                                playbookId = playbook.playbookId,
                                goal = goal,
                                environmentId = selectedWsId,
                                opId = opId,
                            )
                        }.onSuccess { res ->
                            submitting = false
                            onLaunched(res.workflow)
                        }.onFailure { err ->
                            submitting = false
                            errMsg = err.message ?: "启动编排失败"
                        }
                    }
                },
            ) {
                Text(if (submitting) "启动中…" else "启动编排")
            }
        },
        dismissButton = {
            TextButton(onClick = onDismiss, enabled = !submitting) { Text("取消") }
        },
    )
}
