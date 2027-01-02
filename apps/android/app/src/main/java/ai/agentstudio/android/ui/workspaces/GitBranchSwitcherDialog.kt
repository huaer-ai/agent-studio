package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.GitBranchItemDto
import ai.agentstudio.android.util.MobileInboxParityOps
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.launch

/**
 * Mobile Git Branch Switcher & New Branch Creator (`git.branches` + `git.switch`, Wave AA2-C).
 */
@Composable
fun GitBranchSwitcherDialog(
    rpc: StudioRpcClient,
    profile: ConsoleProfile,
    workspaceId: String,
    currentBranch: String,
    onSwitched: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var branches by remember(workspaceId) { mutableStateOf<List<GitBranchItemDto>>(emptyList()) }
    var filter by remember(workspaceId) { mutableStateOf("") }
    var newBranchName by remember(workspaceId) { mutableStateOf("") }
    var loading by remember(workspaceId) { mutableStateOf(true) }
    var switching by remember(workspaceId) { mutableStateOf(false) }
    var errMsg by remember(workspaceId) { mutableStateOf<String?>(null) }

    LaunchedEffect(profile.id, workspaceId) {
        loading = true
        errMsg = null
        try {
            runCatching { MobileInboxParityOps.listBranches(rpc, profile, workspaceId) }
                .onSuccess { branches = it }
                .onFailure { err ->
                    if (err is CancellationException) throw err
                    errMsg = err.message ?: "读取分支列表失败"
                }
        } finally {
            loading = false
        }
    }

    fun performSwitch(target: String, create: Boolean = false, track: Boolean = false) {
        if (switching) return
        switching = true
        errMsg = null
        scope.launch {
            try {
                runCatching {
                    MobileInboxParityOps.switchBranch(rpc, profile, workspaceId, target, create = create, track = track)
                }.onSuccess {
                    onSwitched(target)
                }.onFailure { err ->
                    if (err is CancellationException) throw err
                    errMsg = err.message ?: "切换分支失败"
                }
            } finally {
                switching = false
            }
        }
    }

    val shown = remember(branches, filter) {
        val q = filter.trim().lowercase()
        if (q.isEmpty()) branches else branches.filter { it.name.lowercase().contains(q) }
    }

    AlertDialog(
        onDismissRequest = { if (!switching) onDismiss() },
        title = {
            Column {
                Text("切换 / 新建分支", style = MaterialTheme.typography.titleMedium)
                if (currentBranch.isNotBlank()) {
                    Text("当前：$currentBranch", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = StudioColors.Accent)
                }
            }
        },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = newBranchName,
                        onValueChange = { newBranchName = it },
                        placeholder = { Text("新分支名，如 feat/mobile-fix") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    FilledTonalButton(
                        enabled = !switching && newBranchName.trim().isNotEmpty(),
                        onClick = { performSwitch(newBranchName.trim(), create = true) },
                    ) { Text("新建") }
                }

                OutlinedTextField(
                    value = filter,
                    onValueChange = { filter = it },
                    placeholder = { Text("过滤本地 / 远端分支 (${branches.size})…") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )

                if (loading || switching) LinearProgressIndicator(Modifier.fillMaxWidth())
                errMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

                LazyColumn(
                    modifier = Modifier.fillMaxWidth().weight(1f, fill = false).heightIn(max = 240.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    items(shown, key = { it.ref.ifBlank { "${it.remote}:${it.name}" } }) { b ->
                        Surface(
                            color = if (b.current) StudioColors.Accent.copy(alpha = 0.14f) else MaterialTheme.colorScheme.surfaceContainerLow,
                            shape = RoundedCornerShape(8.dp),
                            modifier = Modifier.fillMaxWidth().clickable(enabled = !switching && !b.current) {
                                performSwitch(b.name, create = false, track = b.remote)
                            },
                        ) {
                            Column(Modifier.padding(horizontal = 10.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                    Text(
                                        text = b.name,
                                        style = MaterialTheme.typography.bodySmall,
                                        fontFamily = FontFamily.Monospace,
                                        fontWeight = if (b.current) FontWeight.Bold else FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Text(
                                        text = when {
                                            b.current -> "当前"
                                            b.remote -> "远端"
                                            else -> b.commit.take(7)
                                        },
                                        style = MaterialTheme.typography.labelSmall,
                                        color = if (b.current) StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                if (b.subject.isNotBlank()) {
                                    Text(b.subject, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    }
                    if (!loading && shown.isEmpty()) {
                        item { Text("没有匹配的分支。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(enabled = !switching, onClick = onDismiss) { Text("关闭") }
        },
    )
}
