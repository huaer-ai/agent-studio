package ai.agentstudio.android.ui.workspaces

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.TerminalSessionDto
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileScriptsOps
import ai.agentstudio.android.util.TerminalTransportMode
import ai.agentstudio.android.util.TerminalWsClient
import ai.agentstudio.android.util.TerminalWsEvent
import ai.agentstudio.android.util.TerminalWsHandle
import ai.agentstudio.android.util.Vt100ScreenBuffer
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    onOpenPreview: (Int?) -> Unit = {},
    onOpenChat: (sessionId: String, title: String) -> Unit = { _, _ -> },
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val scrollState = rememberScrollState()

    var terminals by remember(workspace.workspaceId) { mutableStateOf<List<TerminalSessionDto>>(emptyList()) }
    var termId by remember(workspace.workspaceId) { mutableStateOf<String?>(null) }
    var lastSeq by remember(workspace.workspaceId) { mutableIntStateOf(0) }
    val vtBuffer = remember(workspace.workspaceId) { Vt100ScreenBuffer(cols = 96, rows = 28) }
    var vtRenderTick by remember(workspace.workspaceId) { mutableIntStateOf(0) }
    var rawKeyMode by remember(workspace.workspaceId) { mutableStateOf(false) }
    var commandInput by remember { mutableStateOf("") }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var opening by remember { mutableStateOf(false) }
    var copiedNotice by remember { mutableStateOf(false) }
    var pendingAutoScroll by remember(workspace.workspaceId) { mutableStateOf(false) }
    var fontSizeSp by remember { mutableIntStateOf(12) }
    var transportMode by remember(workspace.workspaceId) { mutableStateOf(TerminalTransportMode.CONNECTING) }
    var detectedPort by remember(workspace.workspaceId) { mutableStateOf<Int?>(null) }
    var wsRetryNonce by remember(workspace.workspaceId) { mutableIntStateOf(0) }
    var wsHandle by remember(workspace.workspaceId) { mutableStateOf<TerminalWsHandle?>(null) }
    var showScriptsSheet by remember(workspace.workspaceId) { mutableStateOf(false) }
    var sendingToAgent by remember(workspace.workspaceId) { mutableStateOf(false) }
    var lastCols by remember { mutableIntStateOf(96) }
    var lastRows by remember { mutableIntStateOf(28) }

    val defaultFg = Color(0xFFE5E7EB)
    val styledOutput = remember(vtRenderTick) { vtBuffer.renderAnnotatedString(defaultFg) }
    val inAltScreen = remember(vtRenderTick) { vtBuffer.inAltScreen }
    val isNearBottom by remember {
        derivedStateOf { scrollState.maxValue <= 0 || scrollState.value >= scrollState.maxValue - 140 }
    }

    LaunchedEffect(copiedNotice) {
        if (copiedNotice) {
            delay(1500L)
            copiedNotice = false
        }
    }

    fun selectTerminal(id: String, port: Int? = null) {
        wsHandle?.close()
        wsHandle = null
        termId = id
        lastSeq = 0
        vtBuffer.reset()
        vtRenderTick += 1
        detectedPort = port
        transportMode = TerminalTransportMode.CONNECTING
        wsRetryNonce += 1
    }

    fun openNewTerminal() {
        opening = true
        errorMsg = null
        scope.launch {
            runCatching {
                val opened = repository.openTerminal(profile, workspace.workspaceId).jsonObject
                val nested = opened["terminal"]?.jsonObject
                val newId = nested?.get("term_id")?.jsonPrimitive?.content
                    ?: opened["term_id"]?.jsonPrimitive?.content
                    ?: error("未能获取终端 ID")
                val list = runCatching { repository.listTerminals(profile, workspace.workspaceId) }.getOrDefault(emptyList())
                newId to list
            }.onSuccess { (newId, list) ->
                terminals = list
                selectTerminal(newId, list.firstOrNull { it.termId == newId }?.detectedPort)
            }.onFailure { errorMsg = it.message ?: "新建远端终端失败" }
            opening = false
        }
    }

    fun ensureTerminal() {
        opening = true
        errorMsg = null
        scope.launch {
            runCatching {
                val list = repository.listTerminals(profile, workspace.workspaceId)
                val existing = list.firstOrNull { it.state == "running" }
                if (existing != null) {
                    Triple(existing.termId, list, existing.detectedPort)
                } else {
                    val opened = repository.openTerminal(profile, workspace.workspaceId).jsonObject
                    val nested = opened["terminal"]?.jsonObject
                    val id = nested?.get("term_id")?.jsonPrimitive?.content
                        ?: opened["term_id"]?.jsonPrimitive?.content
                        ?: error("未能获取终端 ID")
                    val refreshed = runCatching { repository.listTerminals(profile, workspace.workspaceId) }.getOrDefault(list)
                    Triple(id, refreshed, null)
                }
            }.onSuccess { (id, list, port) ->
                terminals = list
                selectTerminal(id, port)
            }.onFailure { errorMsg = it.message ?: "打开远程终端失败" }
            opening = false
        }
    }

    LaunchedEffect(profile.id, profile.origin, workspace.workspaceId) { ensureTerminal() }

    // Primary transport: full-duplex RFC 6455 WebSocket PTY with automatic fallback to HTTP polling.
    LaunchedEffect(profile.id, profile.origin, termId, wsRetryNonce) {
        val id = termId ?: return@LaunchedEffect
        transportMode = TerminalTransportMode.CONNECTING
        var fellBackToPolling = false
        var localHandle: TerminalWsHandle? = null
        try {
            TerminalWsClient.connect(
                rpc = repository.rpc,
                profile = profile,
                termId = id,
                afterSeq = lastSeq,
            ).collect { ev ->
                when (ev) {
                    is TerminalWsEvent.Connected -> {
                        localHandle = ev.handle
                        wsHandle = ev.handle
                        transportMode = TerminalTransportMode.WEBSOCKET
                        errorMsg = null
                        ev.handle.sendResize(lastCols, lastRows)
                    }
                    is TerminalWsEvent.Init -> {
                        if (lastSeq == 0) vtBuffer.reset()
                        if (ev.content.isNotEmpty()) {
                            if (isNearBottom) pendingAutoScroll = true
                            vtBuffer.feed(ev.content)
                            vtRenderTick += 1
                        }
                        if (ev.lastSeq > lastSeq) lastSeq = ev.lastSeq
                        if (ev.detectedPort != null) detectedPort = ev.detectedPort
                        transportMode = if (ev.running) TerminalTransportMode.WEBSOCKET else TerminalTransportMode.EXITED
                    }
                    is TerminalWsEvent.Chunk -> {
                        if (ev.data.isNotEmpty()) {
                            if (isNearBottom) pendingAutoScroll = true
                            vtBuffer.feed(ev.data)
                            vtRenderTick += 1
                        }
                        if (ev.seq > lastSeq) lastSeq = ev.seq
                        if (ev.detectedPort != null) detectedPort = ev.detectedPort
                    }
                    is TerminalWsEvent.Exited -> {
                        transportMode = TerminalTransportMode.EXITED
                        if (wsHandle === localHandle) wsHandle = null
                        localHandle = null
                    }
                    is TerminalWsEvent.Error -> errorMsg = ev.message
                    is TerminalWsEvent.Disconnected -> {
                        if (wsHandle === localHandle) wsHandle = null
                        localHandle = null
                        if (transportMode != TerminalTransportMode.EXITED) {
                            fellBackToPolling = true
                            transportMode = TerminalTransportMode.POLLING
                        }
                    }
                }
            }
        } finally {
            if (wsHandle === localHandle) wsHandle = null
        }
        if (fellBackToPolling && transportMode == TerminalTransportMode.POLLING) {
            while (transportMode == TerminalTransportMode.POLLING && termId == id) {
                runCatching { repository.readTerminal(profile, id, afterSeq = lastSeq) }
                    .onSuccess { res ->
                        if (res.reset) {
                            if (isNearBottom) pendingAutoScroll = true
                            vtBuffer.reset()
                            if (res.content.isNotEmpty()) vtBuffer.feed(res.content)
                            vtRenderTick += 1
                        } else if (res.content.isNotEmpty()) {
                            if (isNearBottom) pendingAutoScroll = true
                            vtBuffer.feed(res.content)
                            vtRenderTick += 1
                        }
                        if (res.seq > lastSeq) lastSeq = res.seq
                        if (res.closed) transportMode = TerminalTransportMode.EXITED
                    }
                    .onFailure { err -> errorMsg = err.message ?: "读取终端输出失败" }
                delay(900)
            }
        }
    }

    LaunchedEffect(scrollState.maxValue, pendingAutoScroll) {
        if (pendingAutoScroll) {
            runCatching { scrollState.scrollTo(scrollState.maxValue) }
            pendingAutoScroll = false
        }
    }

    fun sendBytes(data: String) {
        val id = termId ?: return
        if (wsHandle?.sendInput(data) == true) return
        scope.launch {
            runCatching { repository.writeTerminal(profile, id, data) }
                .onFailure { errorMsg = it.message ?: "写入终端失败" }
        }
    }

    fun sendSignal(sig: String) {
        val id = termId ?: return
        if (wsHandle?.sendSignal(sig) == true) return
        scope.launch {
            runCatching { repository.signalTerminal(profile, id, sig) }
                .onFailure { errorMsg = it.message ?: "发送信号失败" }
        }
    }

    fun sendLine() {
        if (termId == null || transportMode == TerminalTransportMode.EXITED) return
        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
        val cmd = commandInput
        commandInput = ""
        sendBytes("$cmd\n")
        scope.launch { runCatching { scrollState.animateScrollTo(scrollState.maxValue) } }
    }

    val statusColor = when (transportMode) {
        TerminalTransportMode.WEBSOCKET -> StudioColors.Ok
        TerminalTransportMode.POLLING, TerminalTransportMode.CONNECTING -> StudioColors.Warn
        TerminalTransportMode.EXITED -> MaterialTheme.colorScheme.onSurfaceVariant
    }
    val statusLabel = when (transportMode) {
        TerminalTransportMode.WEBSOCKET -> "● WS 实时"
        TerminalTransportMode.POLLING -> "○ 轮询"
        TerminalTransportMode.CONNECTING -> "… 连接中"
        TerminalTransportMode.EXITED -> "■ 已退出"
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · 终端", maxLines = 1)
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                            Text(statusLabel, style = MaterialTheme.typography.labelSmall, color = statusColor, fontWeight = FontWeight.SemiBold)
                            if (inAltScreen) {
                                Text("VT100·ALT", style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent, fontWeight = FontWeight.SemiBold)
                            }
                            termId?.let {
                                Text(it.take(10), style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回") }
                },
                actions = {
                    if (transportMode == TerminalTransportMode.POLLING && termId != null) {
                        IconButton(onClick = { wsRetryNonce += 1 }) {
                            Icon(Icons.Default.Refresh, contentDescription = "重连 WS")
                        }
                    }
                    TextButton(onClick = { fontSizeSp = (fontSizeSp - 1).coerceAtLeast(10) }) { Text("A-") }
                    TextButton(onClick = { fontSizeSp = (fontSizeSp + 1).coerceAtMost(16) }) { Text("A+") }
                    TextButton(
                        enabled = styledOutput.text.isNotEmpty(),
                        onClick = {
                            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                            cm?.setPrimaryClip(ClipData.newPlainText("terminal-output", styledOutput.text))
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            copiedNotice = true
                        },
                    ) { Text(if (copiedNotice) "已复制" else "复制") }
                    TextButton(enabled = termId != null, onClick = { vtBuffer.reset(); vtRenderTick += 1 }) { Text("清屏") }
                },
            )
        },
    ) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding).imePadding(),
        ) {
            if (opening) LinearProgressIndicator(Modifier.fillMaxWidth())

            // Multi-terminal tab strip + quick "+ 新终端" / "脚本" / "发给 Agent"
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 10.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                terminals.forEachIndexed { idx, t ->
                    FilterChip(
                        selected = t.termId == termId,
                        onClick = { if (t.termId != termId) selectTerminal(t.termId, t.detectedPort) },
                        label = { Text(t.title.ifBlank { "Shell ${idx + 1}" }) },
                    )
                }
                AssistChip(
                    enabled = !opening && terminals.count { it.state == "running" } < 4,
                    onClick = { openNewTerminal() },
                    leadingIcon = { Icon(Icons.Default.Add, contentDescription = null, modifier = Modifier.size(14.dp)) },
                    label = { Text("新终端") },
                )
                AssistChip(onClick = { showScriptsSheet = true }, label = { Text("脚本") })
                AssistChip(
                    enabled = !sendingToAgent && styledOutput.text.isNotBlank(),
                    onClick = {
                        sendingToAgent = true
                        errorMsg = null
                        scope.launch {
                            runCatching { MobileScriptsOps.sendTerminalTailToAgent(repository.rpc, profile, workspace, styledOutput.text) }
                                .onSuccess { (sid, title) -> onOpenChat(sid, title) }
                                .onFailure { errorMsg = it.message ?: "发送终端输出给 Agent 失败" }
                            sendingToAgent = false
                        }
                    },
                    label = { Text(if (sendingToAgent) "发送中…" else "问 Agent") },
                )
            }

            if (detectedPort != null) {
                Surface(color = StudioColors.Ok.copy(alpha = 0.14f), modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("检测到开发服务端口 :$detectedPort", style = MaterialTheme.typography.labelMedium, color = StudioColors.Ok, fontWeight = FontWeight.SemiBold)
                        TextButton(onClick = { onOpenPreview(detectedPort) }) { Text("打开零打洞预览 →") }
                    }
                }
            }

            if (transportMode == TerminalTransportMode.EXITED) {
                Surface(color = MaterialTheme.colorScheme.surfaceContainerHigh, modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text("终端进程已退出", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        FilledTonalButton(onClick = { openNewTerminal() }, enabled = !opening) { Text("新建 Shell") }
                    }
                }
            }

            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp))
            }

            BoxWithConstraints(
                modifier = Modifier.weight(1f).fillMaxWidth().background(Color(0xFF0D0E12)),
            ) {
                val estCols = ((maxWidth.value - 24f) / (fontSizeSp * 0.62f)).toInt().coerceIn(32, 200)
                val estRows = ((maxHeight.value - 24f) / (fontSizeSp + 5f)).toInt().coerceIn(10, 80)
                LaunchedEffect(termId, transportMode, estCols, estRows) {
                    lastCols = estCols
                    lastRows = estRows
                    vtBuffer.resize(estCols, estRows)
                    vtRenderTick += 1
                    if (transportMode == TerminalTransportMode.WEBSOCKET) {
                        wsHandle?.sendResize(estCols, estRows)
                    }
                }

                Box(modifier = Modifier.fillMaxSize().verticalScroll(scrollState).padding(12.dp)) {
                    if (styledOutput.isEmpty()) {
                        Text("等待远端 PTY 输出…", color = Color(0xFF94A3B8), fontFamily = FontFamily.Monospace, fontSize = fontSizeSp.sp, lineHeight = (fontSizeSp + 5).sp)
                    } else {
                        SelectionContainer {
                            Text(text = styledOutput, color = defaultFg, fontFamily = FontFamily.Monospace, fontSize = fontSizeSp.sp, lineHeight = (fontSizeSp + 5).sp)
                        }
                    }
                }

                androidx.compose.animation.AnimatedVisibility(
                    visible = !isNearBottom && styledOutput.isNotEmpty(),
                    enter = fadeIn() + slideInVertically { it / 2 },
                    exit = fadeOut() + slideOutVertically { it / 2 },
                    modifier = Modifier.align(Alignment.BottomEnd).padding(12.dp),
                ) {
                    SmallFloatingActionButton(
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            scope.launch { runCatching { scrollState.animateScrollTo(scrollState.maxValue) } }
                        },
                        containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                    ) {
                        Icon(Icons.Default.ArrowDownward, contentDescription = "滚到底部", modifier = Modifier.size(18.dp))
                    }
                }
            }

            TerminalInputBar(
                enabled = termId != null && transportMode != TerminalTransportMode.EXITED,
                rawKeyMode = rawKeyMode,
                onToggleRawKeyMode = { rawKeyMode = !rawKeyMode },
                commandInput = commandInput,
                onCommandChange = { commandInput = it },
                onSendLine = { sendLine() },
                onSendBytes = { sendBytes(it) },
                onSendSignal = { sendSignal(it) },
                onClearOutput = { vtBuffer.reset(); vtRenderTick += 1 },
            )
        }
    }

    if (showScriptsSheet) {
        TerminalScriptsSheet(
            rpc = repository.rpc,
            profile = profile,
            workspace = workspace,
            onOpenPreview = { port -> onOpenPreview(port) },
            onDismiss = { showScriptsSheet = false },
        )
    }
}
