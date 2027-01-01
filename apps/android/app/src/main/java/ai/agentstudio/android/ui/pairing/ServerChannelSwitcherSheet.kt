package ai.agentstudio.android.ui.pairing

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.ConsoleStore
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ChannelProbeResult
import ai.agentstudio.android.util.ConsoleChannel
import ai.agentstudio.android.util.ConsoleChannelStore
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ServerChannelSwitcherSheet(
    consoleStore: ConsoleStore,
    channelStore: ConsoleChannelStore,
    rpc: StudioRpcClient,
    onAddServer: () -> Unit,
    onSwitched: () -> Unit,
    onDismiss: () -> Unit,
) {
    val storeState by consoleStore.state.collectAsState()
    val channelMap by channelStore.configs.collectAsState()
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()

    val active = storeState.activeProfile
    val activeChannels = remember(active, channelMap) {
        if (active != null) channelStore.channelsFor(active) else emptyList()
    }
    val autoFailover = remember(active, channelMap) {
        active?.let { channelStore.isAutoFailoverEnabled(it.id) } ?: true
    }

    var probing by remember { mutableStateOf(false) }
    var serverProbes by remember { mutableStateOf<Map<String, ChannelProbeResult>>(emptyMap()) }
    var channelProbes by remember { mutableStateOf<Map<String, ChannelProbeResult>>(emptyMap()) }
    var showAddChannel by remember { mutableStateOf(false) }
    var renameTarget by remember { mutableStateOf<ConsoleProfile?>(null) }
    var newLabel by remember { mutableStateOf("") }
    var newOrigin by remember { mutableStateOf("") }
    var notice by remember { mutableStateOf<String?>(null) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(active?.id) {
        val current = active ?: return@LaunchedEffect
        if (channelStore.channelsFor(current).isNotEmpty()) {
            probing = true
            runCatching { channelStore.probeAllChannels(rpc, current) }
                .onSuccess { results -> channelProbes = results.associateBy { it.origin.lowercase() } }
            probing = false
        }
    }

    fun switchChannel(profile: ConsoleProfile, targetOrigin: String, label: String) {
        if (profile.origin.equals(targetOrigin, ignoreCase = true)) {
            onDismiss()
            return
        }
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        consoleStore.upsertConsole(
            name = profile.name,
            origin = targetOrigin,
            token = profile.token,
            requireBiometric = profile.requireBiometricForApprovals,
            existingId = profile.id,
        )
        notice = "已切换至通道：$label"
        onSwitched()
    }

    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            val headerMod = Modifier.fillMaxWidth()
            Column(headerMod) {
                Text("服务与多通道切换", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                Text(
                    "支持多台 Agent Studio 服务一键切换，每台服务可配置多条直连/HTTPS 通道",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }

            if (probing) LinearProgressIndicator(Modifier.fillMaxWidth())
            notice?.let { Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall) }
            errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

            // 1. Multi-Server Switcher
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text("已配对服务 (${storeState.profiles.size})", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                    TextButton(
                        enabled = !probing && storeState.profiles.isNotEmpty(),
                        onClick = {
                            probing = true
                            errorMsg = null
                            scope.launch {
                                val results = coroutineScope {
                                    storeState.profiles.map { p ->
                                        async {
                                            p.id to channelStore.probeChannel(rpc, p, ConsoleChannel(p.origin, p.name))
                                        }
                                    }.awaitAll()
                                }
                                serverProbes = results.toMap()
                                probing = false
                            }
                        },
                    ) { Text("测速全部服务") }
                    FilledTonalButton(onClick = onAddServer) {
                        Icon(Icons.Default.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("添加服务")
                    }
                }
            }

            for (item in storeState.profiles) {
                val isCurrent = item.id == active?.id
                val chCount = channelStore.channelsFor(item).size
                val probe = serverProbes[item.id]
                Card(
                    onClick = {
                        if (!isCurrent) {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            consoleStore.selectConsole(item.id)
                            onSwitched()
                        } else {
                            onDismiss()
                        }
                    },
                    colors = CardDefaults.cardColors(
                        containerColor = if (isCurrent) {
                            MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.45f)
                        } else {
                            MaterialTheme.colorScheme.surfaceContainerLow
                        },
                    ),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text(item.name, fontWeight = FontWeight.SemiBold)
                                Text(
                                    "${if (item.isCleartext) "HTTP" else "HTTPS"} · $chCount 通道",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = if (item.isCleartext) StudioColors.Warn else StudioColors.Ok,
                                )
                            }
                            Text(
                                item.origin,
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                maxLines = 1,
                            )
                        }
                        if (probe != null) {
                            Text(
                                text = if (probe.reachable) "${probe.latencyMs}ms" else "不可达",
                                style = MaterialTheme.typography.labelSmall,
                                fontFamily = FontFamily.Monospace,
                                color = if (probe.reachable) StudioColors.Ok else StudioColors.Danger,
                                modifier = Modifier.padding(end = 8.dp),
                            )
                        }
                        if (isCurrent) {
                            Icon(Icons.Default.CheckCircle, contentDescription = "当前服务", tint = StudioColors.Ok)
                        }
                        IconButton(onClick = { renameTarget = item }) {
                            Icon(Icons.Default.Edit, contentDescription = "重命名服务", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
            }

            // 2. Multi-Channel Routing for Active Server
            if (active != null) {
                HorizontalDivider()
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Text(
                        "「${active.name}」访问通道 (${activeChannels.size})",
                        style = MaterialTheme.typography.labelLarge,
                        fontWeight = FontWeight.SemiBold,
                    )
                    TextButton(onClick = { showAddChannel = !showAddChannel }) {
                        Text(if (showAddChannel) "收起" else "+ 添加通道")
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    FilledTonalButton(
                        enabled = !probing,
                        onClick = {
                            probing = true
                            errorMsg = null
                            notice = null
                            scope.launch {
                                val results = channelStore.probeAllChannels(rpc, active)
                                channelProbes = results.associateBy { it.origin.lowercase() }
                                val okCount = results.count { it.reachable }
                                notice = "测速完成：$okCount/${results.size} 条通道可用"
                                probing = false
                            }
                        },
                    ) {
                        Icon(Icons.Default.Speed, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.size(4.dp))
                        Text("全通道测速")
                    }
                    Button(
                        enabled = !probing && activeChannels.isNotEmpty(),
                        onClick = {
                            probing = true
                            errorMsg = null
                            notice = null
                            scope.launch {
                                val results = channelStore.probeAllChannels(rpc, active)
                                channelProbes = results.associateBy { it.origin.lowercase() }
                                val fastest = results.filter { it.reachable }.minByOrNull { it.latencyMs ?: Long.MAX_VALUE }
                                probing = false
                                if (fastest != null) {
                                    switchChannel(active, fastest.origin, "${fastest.label} (${fastest.latencyMs}ms)")
                                } else {
                                    errorMsg = "所有已配置通道当前均不可达，请检查网络"
                                }
                            }
                        },
                    ) { Text("自动选最快") }
                    OutlinedButton(
                        enabled = !probing,
                        onClick = {
                            probing = true
                            errorMsg = null
                            notice = null
                            scope.launch {
                                runCatching { channelStore.syncFromServer(rpc, active) }
                                    .onSuccess { synced -> notice = "已从服务端同步 ${synced.size} 条通道" }
                                    .onFailure { errorMsg = it.message ?: "同步通道失败" }
                                probing = false
                            }
                        },
                    ) { Text("同步通道") }
                }

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(Modifier.weight(1f)) {
                        Text("断线自动切换备用通道", style = MaterialTheme.typography.bodyMedium)
                        Text(
                            "当前通道失连时，后台自动探测并切到最快可用通道",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Switch(
                        checked = autoFailover,
                        onCheckedChange = { channelStore.setAutoFailover(active.id, it) },
                    )
                }

                if (showAddChannel) {
                    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                            OutlinedTextField(
                                value = newLabel,
                                onValueChange = { newLabel = it },
                                label = { Text("通道名称（如 公网 HTTPS / 办公内网 / FRP）") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            OutlinedTextField(
                                value = newOrigin,
                                onValueChange = { newOrigin = it; errorMsg = null },
                                label = { Text("通道地址（http:// 或 https://）") },
                                placeholder = { Text("https://studio.example.com") },
                                singleLine = true,
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                Button(
                                    enabled = newOrigin.isNotBlank(),
                                    onClick = {
                                        channelStore.addChannel(active.id, newLabel, newOrigin)
                                            .onSuccess { added ->
                                                newLabel = ""
                                                newOrigin = ""
                                                showAddChannel = false
                                                notice = "已添加通道「${added.label}」"
                                            }
                                            .onFailure { errorMsg = it.message ?: "添加通道失败" }
                                    },
                                ) { Text("保存通道") }
                                TextButton(onClick = { showAddChannel = false }) { Text("取消") }
                            }
                        }
                    }
                }

                for (ch in activeChannels) {
                    val isCurrentCh = ch.origin.equals(active.origin, ignoreCase = true)
                    val probe = channelProbes[ch.origin.lowercase()]
                    val rttText = when {
                        probe != null && probe.reachable -> "${probe.latencyMs}ms"
                        probe != null -> probe.error ?: "不可达"
                        ch.lastLatencyMs != null -> "${ch.lastLatencyMs}ms"
                        else -> ""
                    }
                    val rttColor = when {
                        probe != null && !probe.reachable -> StudioColors.Danger
                        (probe?.latencyMs ?: ch.lastLatencyMs ?: 0L) > 250L -> StudioColors.Warn
                        rttText.isNotBlank() -> StudioColors.Ok
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    }
                    Card(
                        onClick = { switchChannel(active, ch.origin, ch.label) },
                        colors = CardDefaults.cardColors(
                            containerColor = if (isCurrentCh) {
                                StudioColors.Accent.copy(alpha = 0.14f)
                            } else {
                                MaterialTheme.colorScheme.surfaceContainerLow
                            },
                        ),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(ch.label, fontWeight = FontWeight.Medium)
                                    if (isCurrentCh) {
                                        Text("当前使用", style = MaterialTheme.typography.labelSmall, color = StudioColors.Ok, fontWeight = FontWeight.SemiBold)
                                    }
                                }
                                Text(
                                    ch.origin,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    maxLines = 1,
                                )
                            }
                            if (rttText.isNotBlank()) {
                                Text(
                                    rttText,
                                    style = MaterialTheme.typography.labelSmall,
                                    fontFamily = FontFamily.Monospace,
                                    color = rttColor,
                                    modifier = Modifier.padding(end = 6.dp),
                                )
                            }
                            if (!isCurrentCh) {
                                IconButton(onClick = { channelStore.removeChannel(active.id, ch.origin) }) {
                                    Icon(Icons.Default.Delete, contentDescription = "移除通道", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                        }
                    }
                }
                HorizontalDivider()
                AppUpdateCard(profile = active, rpc = rpc)
            }
        }
    }

    val targetToRename = renameTarget
    if (targetToRename != null) {
        var draftName by remember(targetToRename.id) { mutableStateOf(targetToRename.name) }
        AlertDialog(
            onDismissRequest = { renameTarget = null },
            title = { Text("重命名服务") },
            text = {
                OutlinedTextField(
                    value = draftName,
                    onValueChange = { draftName = it },
                    label = { Text("服务显示名称") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                Button(
                    enabled = draftName.trim().isNotEmpty(),
                    onClick = {
                        consoleStore.upsertConsole(
                            name = draftName.trim().take(48),
                            origin = targetToRename.origin,
                            token = targetToRename.token,
                            requireBiometric = targetToRename.requireBiometricForApprovals,
                            existingId = targetToRename.id,
                        )
                        notice = "服务名称已更新"
                        renameTarget = null
                    },
                ) { Text("保存") }
            },
            dismissButton = { TextButton(onClick = { renameTarget = null }) { Text("取消") } },
        )
    }
}
