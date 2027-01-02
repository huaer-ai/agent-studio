package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileScriptsOps
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.ScriptRunDto
import ai.agentstudio.android.util.WorkspaceScriptDto
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalScriptsSheet(
    rpc: StudioRpcClient,
    profile: ConsoleProfile,
    workspace: WorkspaceDto,
    onOpenPreview: (Int) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var scripts by remember(workspace.workspaceId) { mutableStateOf<List<WorkspaceScriptDto>>(emptyList()) }
    var runs by remember(workspace.workspaceId) { mutableStateOf<List<ScriptRunDto>>(emptyList()) }
    var loading by remember(workspace.workspaceId) { mutableStateOf(false) }
    var busyKey by remember(workspace.workspaceId) { mutableStateOf<String?>(null) }
    var errorMsg by remember(workspace.workspaceId) { mutableStateOf<String?>(null) }

    fun reload() {
        loading = true
        errorMsg = null
        scope.launch {
            runCatching { MobileScriptsOps.listScripts(rpc, profile, workspace.workspaceId) }
                .onSuccess { res ->
                    scripts = res.scripts
                    runs = res.runs
                }
                .onFailure { errorMsg = it.message ?: "加载工作区脚本失败" }
            loading = false
        }
    }

    LaunchedEffect(profile.id, workspace.workspaceId) { reload() }

    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .padding(horizontal = 16.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("${workspace.name} · 快捷脚本", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                TextButton(enabled = !loading, onClick = { reload() }) { Text("刷新") }
            }
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

            LazyColumn(
                modifier = Modifier.fillMaxWidth().weight(1f, fill = false),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                val activeRuns = runs.filter { it.state == "running" }
                if (activeRuns.isNotEmpty()) {
                    item {
                        Text("运行中 (${activeRuns.size})", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = StudioColors.Ok)
                    }
                    items(activeRuns, key = { "run:${it.runId}" }) { r ->
                        Surface(
                            color = StudioColors.Ok.copy(alpha = 0.10f),
                            shape = RoundedCornerShape(10.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                    Column(Modifier.weight(1f)) {
                                        Text(r.name.ifBlank { r.command }, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        Text(r.command, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                    }
                                    val port = r.detectedPort ?: r.previewPort
                                    if (port != null && port > 0) {
                                        TextButton(onClick = { onDismiss(); onOpenPreview(port) }) { Text(":$port 预览") }
                                    }
                                    IconButton(
                                        enabled = busyKey == null,
                                        onClick = {
                                            busyKey = r.runId
                                            scope.launch {
                                                runCatching { MobileScriptsOps.stopScript(rpc, profile, r.runId) }
                                                    .onSuccess { reload() }
                                                    .onFailure { errorMsg = it.message ?: "停止脚本失败" }
                                                busyKey = null
                                            }
                                        },
                                    ) { Icon(Icons.Default.Stop, contentDescription = "停止脚本", tint = StudioColors.Danger) }
                                }
                                if (r.previewOutput.isNotBlank()) {
                                    Text(
                                        MobileWireOps.redactMultilineSecrets(r.previewOutput.takeLast(240), 240),
                                        style = MaterialTheme.typography.labelSmall,
                                        fontFamily = FontFamily.Monospace,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        maxLines = 3,
                                    )
                                }
                            }
                        }
                    }
                }

                if (scripts.isEmpty() && !loading) {
                    item {
                        Text(
                            "未检测到 package.json / Makefile / Cargo.toml / pyproject.toml 脚本，可在桌面端保存自定义脚本。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(vertical = 12.dp),
                        )
                    }
                } else {
                    item {
                        Text("可用脚本 (${scripts.size})", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    items(scripts, key = { "sc:${it.id}:${it.name}" }) { sc ->
                        Surface(
                            color = MaterialTheme.colorScheme.surfaceContainerLow,
                            shape = RoundedCornerShape(10.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text(
                                        text = sc.name.ifBlank { sc.id } + if (sc.source.isNotBlank()) " · ${sc.source}" else "",
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(sc.command, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                }
                                FilledTonalIconButton(
                                    enabled = busyKey == null,
                                    onClick = {
                                        busyKey = sc.id.ifBlank { sc.name }
                                        scope.launch {
                                            runCatching { MobileScriptsOps.runScript(rpc, profile, workspace.workspaceId, sc) }
                                                .onSuccess { reload() }
                                                .onFailure { errorMsg = it.message ?: "启动脚本失败" }
                                            busyKey = null
                                        }
                                    },
                                ) { Icon(Icons.Default.PlayArrow, contentDescription = "运行脚本") }
                            }
                        }
                    }
                }
                item { Spacer(Modifier.height(16.dp)) }
            }
        }
    }
}
