package ai.agentstudio.android.ui.pairing

import android.webkit.CookieManager
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.CheckCircle
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.QrCodeScanner
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.ConsoleStore
import ai.agentstudio.android.data.PairingParser
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ConsoleChannel
import ai.agentstudio.android.util.ConsoleChannelStore
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PairingScreen(
    consoleStore: ConsoleStore,
    channelStore: ConsoleChannelStore,
    repository: StudioRepository,
    prefillPairingUrl: String?,
    canGoBack: Boolean,
    onOpenScanner: () -> Unit,
    onConnected: () -> Unit,
    onBack: () -> Unit,
    onBackgroundToggle: (Boolean) -> Unit,
    onConsoleRemoved: (String) -> Unit = {},
) {
    val storeState by consoleStore.state.collectAsState()
    val scope = rememberCoroutineScope()

    var rawUrl by remember(prefillPairingUrl) { mutableStateOf(prefillPairingUrl.orEmpty()) }
    var manualToken by remember { mutableStateOf("") }
    var consoleName by remember { mutableStateOf("") }
    var backupOrigin by remember { mutableStateOf("") }
    var requireBiometric by remember { mutableStateOf(true) }
    var connecting by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    fun submitPairing() {
        val parsed = PairingParser.parseInput(rawUrl, manualToken, consoleName).getOrElse {
            errorMsg = it.message ?: "输入无效"
            return
        }
        val altChannels = ConsoleChannelStore.parseAltChannelsFromPairingInput(rawUrl).toMutableList()
        if (backupOrigin.isNotBlank()) {
            val cleanBackup = ConsoleChannelStore.normalizeOrigin(backupOrigin).getOrElse {
                errorMsg = it.message ?: "备用通道地址无效"
                return
            }
            altChannels += ConsoleChannel(
                origin = cleanBackup,
                label = ConsoleChannelStore.defaultLabelFor(cleanBackup),
            )
        }
        connecting = true
        errorMsg = null
        scope.launch {
            val candidate = ConsoleProfile(
                name = parsed.suggestedName,
                origin = parsed.origin,
                token = parsed.token,
                isCleartext = parsed.isCleartext,
                requireBiometricForApprovals = requireBiometric,
            )
            runCatching { repository.verifyConnection(candidate) }
                .onSuccess {
                    val saved = consoleStore.upsertConsole(
                        name = candidate.name,
                        origin = candidate.origin,
                        token = candidate.token,
                        requireBiometric = requireBiometric,
                    )
                    channelStore.mergeChannels(saved.id, saved.origin, altChannels)
                    runCatching { channelStore.syncFromServer(repository.rpc, saved) }
                    connecting = false
                    onConnected()
                }
                .onFailure { err ->
                    connecting = false
                    errorMsg = err.message ?: "连接失败，请检查网络与令牌"
                }
        }
    }

    var pendingRemove by remember { mutableStateOf<ai.agentstudio.android.data.ConsoleProfile?>(null) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("连接 Agent Studio 控制台") },
                navigationIcon = {
                    if (canGoBack) {
                        IconButton(onClick = onBack) {
                            Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                        }
                    }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .verticalScroll(rememberScrollState())
                .padding(16.dp),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                text = "原生瘦客户端：本地不运行沙箱或存储上游真密钥，所有凭据经 Android Keystore 硬件加密保存。配对码入口：桌面端「工作台 → 通知/审批 → 显示配对二维码」。",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )

            OutlinedButton(
                onClick = onOpenScanner,
                modifier = Modifier.fillMaxWidth(),
            ) {
                Icon(Icons.Default.QrCodeScanner, contentDescription = null, modifier = Modifier.size(18.dp))
                Spacer(Modifier.size(8.dp))
                Text("扫码配对（支持 login.url 或 agentstudio://pair）")
            }

            OutlinedTextField(
                value = rawUrl,
                onValueChange = { rawUrl = it; errorMsg = null },
                label = { Text("控制台地址或完整 login.url") },
                placeholder = { Text("http://10.147.18.30:3091/?token=...") },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )

            OutlinedTextField(
                value = manualToken,
                onValueChange = { manualToken = it; errorMsg = null },
                label = { Text("访问令牌（如果上方已含 ?token= 可留空）") },
                visualTransformation = PasswordVisualTransformation(),
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )

            OutlinedTextField(
                value = consoleName,
                onValueChange = { consoleName = it },
                label = { Text("服务备注名称（可选，用于多服务切换）") },
                placeholder = { Text("例如：家庭主机 / 公司集群") },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )

            OutlinedTextField(
                value = backupOrigin,
                onValueChange = { backupOrigin = it; errorMsg = null },
                label = { Text("备用访问通道（可选，如公网 HTTPS 反代或内网地址）") },
                placeholder = { Text("https://studio.example.com") },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )

            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text("高危审批启用生物识别确认", style = MaterialTheme.typography.bodyMedium)
                    Text(
                        "批准工具调用前验证指纹 / 面容 / 设备锁屏密码",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                Switch(checked = requireBiometric, onCheckedChange = { requireBiometric = it })
            }

            if (rawUrl.trim().startsWith("http://", ignoreCase = true) ||
                rawUrl.contains("origin=http%3A", ignoreCase = true) ||
                rawUrl.contains("origin=http://", ignoreCase = true)
            ) {
                Card(
                    colors = CardDefaults.cardColors(containerColor = StudioColors.Warn.copy(alpha = 0.14f)),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        "注意：当前为明文 HTTP 直连地址，请仅在可信局域网或加密内网使用；公网接入请配置 HTTPS 反向代理通道。",
                        style = MaterialTheme.typography.bodySmall,
                        color = StudioColors.Warn,
                        modifier = Modifier.padding(10.dp),
                    )
                }
            }

            if (errorMsg != null) {
                Text(errorMsg!!, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
            }

            Button(
                onClick = { submitPairing() },
                enabled = !connecting && rawUrl.isNotBlank(),
                modifier = Modifier.fillMaxWidth(),
            ) {
                if (connecting) {
                    CircularProgressIndicator(modifier = Modifier.size(18.dp), strokeWidth = 2.dp)
                    Spacer(Modifier.size(8.dp))
                    Text("正在校验连接…")
                } else {
                    Text("校验并连接")
                }
            }

            if (storeState.profiles.isNotEmpty()) {
                Spacer(Modifier.height(6.dp))
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text("后台 SSE 保活与通知栏审批", style = MaterialTheme.typography.bodyMedium)
                        Text(
                            "保持前台服务连接 /agent-studio-events 以便锁屏即时收到审批",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    Switch(
                        checked = storeState.backgroundMonitorEnabled,
                        onCheckedChange = {
                            consoleStore.setBackgroundMonitorEnabled(it)
                            onBackgroundToggle(it)
                        },
                    )
                }

                Text(
                    "已保存的控制台 (${storeState.profiles.size})",
                    style = MaterialTheme.typography.titleSmall,
                    fontWeight = FontWeight.SemiBold,
                )
                for (item in storeState.profiles) {
                    val isActive = item.id == storeState.activeProfile?.id
                    Card(
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                        modifier = Modifier.fillMaxWidth(),
                        onClick = {
                            consoleStore.selectConsole(item.id)
                            onConnected()
                        },
                    ) {
                        Column(modifier = Modifier.fillMaxWidth().padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
                                Column(modifier = Modifier.weight(1f)) {
                                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        Text(item.name, fontWeight = FontWeight.SemiBold)
                                        Text(
                                            text = if (item.isCleartext) "HTTP 直连" else "HTTPS",
                                            style = MaterialTheme.typography.labelSmall,
                                            color = if (item.isCleartext) StudioColors.Warn else StudioColors.Ok,
                                        )
                                    }
                                    Text(
                                        item.origin,
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                if (isActive) {
                                    Icon(Icons.Default.CheckCircle, contentDescription = "当前", tint = StudioColors.Ok)
                                }
                                IconButton(onClick = { pendingRemove = item }) {
                                    Icon(Icons.Default.Delete, contentDescription = "移除")
                                }
                            }
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(
                                    "生物识别审批门禁",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                Switch(
                                    checked = item.requireBiometricForApprovals,
                                    onCheckedChange = { enabled -> consoleStore.setBiometricRequired(item.id, enabled) },
                                )
                            }
                        }
                    }
                }
                storeState.activeProfile?.let { active ->
                    HorizontalDivider()
                    NotificationSettingsCard()
                    HorizontalDivider()
                    AppUpdateCard(profile = active, rpc = repository.rpc)
                }
            }
        }
    }

    val toDelete = pendingRemove
    if (toDelete != null) {
        AlertDialog(
            onDismissRequest = { pendingRemove = null },
            title = { Text("确认移除控制台？") },
            text = { Text("将清除本地加密保存的「${toDelete.name}」凭据、备用通道与缓存快照，操作不可撤销。") },
            confirmButton = {
                Button(
                    colors = ButtonDefaults.buttonColors(containerColor = StudioColors.Danger),
                    onClick = {
                        pendingRemove = null
                        consoleStore.removeConsole(toDelete.id)
                        channelStore.removeConsole(toDelete.id)
                        repository.rpc.cookieJar.clearHost(toDelete.origin)
                        runCatching { CookieManager.getInstance().removeAllCookies(null) }
                        onConsoleRemoved(toDelete.id)
                    },
                ) { Text("确认移除") }
            },
            dismissButton = { TextButton(onClick = { pendingRemove = null }) { Text("取消") } },
        )
    }
}
