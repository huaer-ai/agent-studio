package ai.agentstudio.android.ui.assistant

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.speech.RecognizerIntent
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import ai.agentstudio.android.data.ChatImageUpload
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ChatStreamClient
import ai.agentstudio.android.util.ChatStreamEvent
import ai.agentstudio.android.util.ImageEncoder
import ai.agentstudio.android.util.StreamChatMessage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.File

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionChatScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    sessionId: String,
    initialTitle: String,
    refreshSignal: Int,
    onBack: () -> Unit,
    onOpenSession: (sessionId: String, title: String) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()

    var title by remember(sessionId) { mutableStateOf(initialTitle) }
    var messages by remember(sessionId) { mutableStateOf<List<StreamChatMessage>>(emptyList()) }
    var running by remember(sessionId) { mutableStateOf(false) }
    var streamingLive by remember(sessionId) { mutableStateOf(false) }
    var liveText by remember(sessionId) { mutableStateOf("") }
    var liveReasoning by remember(sessionId) { mutableStateOf("") }
    var liveToolCalls by remember(sessionId) { mutableStateOf<List<String>>(emptyList()) }
    var streamConnected by remember(sessionId) { mutableStateOf(false) }
    var sendMode by remember { mutableStateOf("queue") }
    var showModelDialog by remember { mutableStateOf(false) }
    var showQueueDialog by remember { mutableStateOf(false) }
    var showForkDialog by remember { mutableStateOf(false) }
    var infoBanner by remember(sessionId) { mutableStateOf<String?>(null) }

    var loading by remember { mutableStateOf(false) }
    var sending by remember { mutableStateOf(false) }
    var draftText by remember { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<ChatImageUpload>>(emptyList()) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var cameraUri by remember { mutableStateOf<Uri?>(null) }

    fun loadHistoryFallback() {
        scope.launch {
            loading = true
            runCatching { repository.loadChatHistory(profile, sessionId) }
                .onSuccess { page ->
                    if (page.title.isNotBlank()) title = page.title
                    running = page.running
                    messages = page.messages.map { m ->
                        StreamChatMessage(
                            seq = m.seq,
                            role = m.role,
                            text = m.text,
                            images = m.images,
                            toolCalls = m.toolCalls,
                            toolName = m.toolName,
                            toolIsError = m.toolIsError,
                            interrupted = m.interrupted,
                            timestampMs = m.timestampMs,
                        )
                    }
                    errorMsg = null
                }
                .onFailure { errorMsg = it.message ?: "读取对话历史失败" }
            loading = false
        }
    }

    // Primary real-time SSE token stream (`/agent-studio-chat-stream`) with automatic reconnect & fallback
    LaunchedEffect(profile.id, sessionId, refreshSignal) {
        var usePollingFallback = false
        var backoffMs = 1500L
        while (!usePollingFallback) {
            var gotFrame = false
            ChatStreamClient.streamSession(repository.rpc, profile, sessionId).collect { ev ->
                when (ev) {
                    is ChatStreamEvent.Snapshot -> {
                        gotFrame = true
                        streamConnected = true
                        backoffMs = 1500L
                        errorMsg = null
                        messages = ev.data.messages
                        running = ev.data.running
                        val active = ev.data.activeStream
                        if (active != null) {
                            streamingLive = true
                            liveText = active.text
                            liveReasoning = active.reasoning
                            liveToolCalls = active.toolCalls
                        } else {
                            streamingLive = false
                            liveText = ""
                            liveReasoning = ""
                            liveToolCalls = emptyList()
                        }
                    }
                    is ChatStreamEvent.Delta -> {
                        gotFrame = true
                        streamConnected = true
                        running = ev.data.running
                        when (ev.data.kind) {
                            "start" -> {
                                streamingLive = true
                                liveText = ""
                                liveReasoning = ""
                                liveToolCalls = emptyList()
                            }
                            "text" -> {
                                streamingLive = true
                                liveText += ev.data.text
                            }
                            "reasoning" -> {
                                streamingLive = true
                                liveReasoning += ev.data.text
                            }
                            "tool_call" -> {
                                streamingLive = true
                                if (ev.data.toolName.isNotBlank() && ev.data.toolName !in liveToolCalls) {
                                    liveToolCalls = liveToolCalls + ev.data.toolName
                                }
                            }
                            "end" -> {
                                streamingLive = false
                                liveText = ""
                                liveReasoning = ""
                                liveToolCalls = emptyList()
                            }
                        }
                    }
                    is ChatStreamEvent.Message -> {
                        gotFrame = true
                        streamConnected = true
                        val incoming = ev.data
                        val idx = messages.indexOfFirst { it.seq == incoming.seq && incoming.seq > 0 }
                        messages = if (idx >= 0) {
                            messages.toMutableList().apply { set(idx, incoming) }
                        } else {
                            messages + incoming
                        }
                        if (incoming.role == "assistant") {
                            streamingLive = false
                            liveText = ""
                            liveReasoning = ""
                            liveToolCalls = emptyList()
                        }
                    }
                    is ChatStreamEvent.Disconnected -> {
                        streamConnected = false
                        if (ev.httpCode == 404 || ev.httpCode == 503) {
                            usePollingFallback = true
                        }
                    }
                }
            }
            if (usePollingFallback) break
            if (!gotFrame) loadHistoryFallback()
            delay(backoffMs)
            backoffMs = (backoffMs * 2).coerceAtMost(12_000L)
        }
        if (usePollingFallback) {
            loadHistoryFallback()
            while (true) {
                delay(if (running) 2200L else 6000L)
                loadHistoryFallback()
            }
        }
    }

    LaunchedEffect(messages.size, liveText.length) {
        val total = messages.size + if (streamingLive) 1 else 0
        if (total > 0) {
            runCatching { listState.animateScrollToItem(total - 1) }
        }
    }

    val voiceLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        if (res.resultCode == Activity.RESULT_OK) {
            val spoken = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull().orEmpty()
            if (spoken.isNotBlank()) draftText = if (draftText.isBlank()) spoken else "$draftText $spoken"
        }
    }

    val photoLauncher = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(4)) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val added = mutableListOf<ChatImageUpload>()
            for ((idx, uri) in uris.take(4 - attachments.size).withIndex()) {
                ImageEncoder.encodeUri(context, uri, "gallery_${System.currentTimeMillis()}_$idx.jpg")
                    .onSuccess { added += it }
                    .onFailure { errorMsg = it.message }
            }
            if (added.isNotEmpty()) attachments = (attachments + added).take(4)
        }
    }

    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = cameraUri
        if (!ok || uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            ImageEncoder.encodeUri(context, uri, "camera_${System.currentTimeMillis()}.jpg")
                .onSuccess { img -> attachments = (attachments + img).take(4) }
                .onFailure { errorMsg = it.message }
        }
    }

    fun launchCamera() {
        runCatching {
            val dir = File(context.cacheDir, "camera").apply { mkdirs() }
            val file = File(dir, "capture_${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            cameraUri = uri
            cameraLauncher.launch(uri)
        }.onFailure { errorMsg = "无法启动相机：${it.message}" }
    }

    fun launchVoiceInput() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PROMPT, "说出要发给助手的指令…")
        }
        runCatching { voiceLauncher.launch(intent) }
            .onFailure { errorMsg = "当前设备未安装系统语音识别服务" }
    }

    fun sendNow() {
        val text = draftText.trim()
        val imgs = attachments
        if (text.isEmpty() && imgs.isEmpty()) return
        sending = true
        errorMsg = null
        scope.launch {
            runCatching { repository.sendChatPrompt(profile, sessionId, text, imgs, mode = sendMode) }
                .onSuccess {
                    draftText = ""
                    attachments = emptyList()
                    running = true
                    if (!streamConnected) loadHistoryFallback()
                }
                .onFailure { errorMsg = it.message ?: "发送失败" }
            sending = false
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(title.ifBlank { "对话 ${sessionId.take(8)}" }, maxLines = 1)
                        val statusLabel = when {
                            running && streamConnected -> "实时流式响应中"
                            running -> "Agent 正在响应…"
                            streamConnected -> "SSE 实时直连"
                            else -> "已就绪"
                        }
                        Text(
                            statusLabel,
                            style = MaterialTheme.typography.labelSmall,
                            color = if (running || streamConnected) StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    TextButton(onClick = { showModelDialog = true }) { Text("模型") }
                    TextButton(onClick = { showQueueDialog = true }) { Text("队列") }
                    TextButton(onClick = { showForkDialog = true }) { Text("分叉") }
                    if (running) {
                        IconButton(onClick = {
                            scope.launch {
                                runCatching { repository.cancelChatTurn(profile, sessionId) }
                                running = false
                                streamingLive = false
                            }
                        }) {
                            Icon(Icons.Default.Stop, contentDescription = "停止", tint = StudioColors.Danger)
                        }
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding()) {
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            infoBanner?.let {
                Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }
            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp))
            }

            LazyColumn(
                state = listState,
                modifier = Modifier.weight(1f).fillMaxWidth().padding(horizontal = 12.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
                contentPadding = PaddingValues(vertical = 10.dp),
            ) {
                items(messages, key = { "${it.seq}_${it.role}" }) { msg ->
                    RichMessageBubble(msg)
                }
                if (streamingLive && (liveText.isNotBlank() || liveReasoning.isNotBlank() || liveToolCalls.isNotEmpty())) {
                    item(key = "live-streaming-draft") {
                        StreamingDraftBubble(
                            text = liveText,
                            reasoning = liveReasoning,
                            toolCalls = liveToolCalls,
                        )
                    }
                }
            }

            if (attachments.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    attachments.forEachIndexed { idx, img ->
                        InputChip(
                            selected = true,
                            onClick = { attachments = attachments.filterIndexed { i, _ -> i != idx } },
                            label = { Text(img.name.take(18)) },
                            trailingIcon = { Icon(Icons.Default.Close, contentDescription = "移除", modifier = Modifier.size(16.dp)) },
                        )
                    }
                }
            }

            Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth()) {
                Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp)) {
                    if (running) {
                        Row(
                            modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("发送方式：", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            FilterChip(
                                selected = sendMode == "queue",
                                onClick = { sendMode = "queue" },
                                label = { Text("排队 (Queue)") },
                            )
                            FilterChip(
                                selected = sendMode == "steer",
                                onClick = { sendMode = "steer" },
                                label = { Text("插队引导 (Steer)") },
                            )
                        }
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        IconButton(onClick = { launchVoiceInput() }, enabled = !sending) {
                            Icon(Icons.Default.Mic, contentDescription = "语音输入")
                        }
                        IconButton(
                            onClick = { photoLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                            enabled = !sending && attachments.size < 4,
                        ) {
                            Icon(Icons.Default.Image, contentDescription = "选择图片")
                        }
                        IconButton(onClick = { launchCamera() }, enabled = !sending && attachments.size < 4) {
                            Icon(Icons.Default.CameraAlt, contentDescription = "拍照")
                        }
                        OutlinedTextField(
                            value = draftText,
                            onValueChange = { draftText = it },
                            placeholder = { Text("输入指令或语音/传图…") },
                            maxLines = 4,
                            modifier = Modifier.weight(1f),
                        )
                        IconButton(
                            onClick = { sendNow() },
                            enabled = !sending && (draftText.isNotBlank() || attachments.isNotEmpty()),
                        ) {
                            Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "发送", tint = StudioColors.Accent)
                        }
                    }
                }
            }
        }
    }

    if (showModelDialog) {
        ModelSwitcherDialog(
            profile = profile, repository = repository, sessionId = sessionId,
            onDismiss = { showModelDialog = false },
            onSwitched = { msg -> showModelDialog = false; infoBanner = msg },
        )
    }
    if (showQueueDialog) {
        PromptQueueDialog(
            profile = profile, repository = repository, sessionId = sessionId,
            onDismiss = { showQueueDialog = false },
            onSteered = { running = true; infoBanner = "已插队发送排队指令" },
        )
    }
    if (showForkDialog) {
        SessionForkDialog(
            profile = profile, repository = repository, sessionId = sessionId, currentTitle = title,
            onDismiss = { showForkDialog = false },
            onForked = { res ->
                showForkDialog = false
                if (res.sessionId.isNotBlank()) onOpenSession(res.sessionId, res.title)
            },
        )
    }
}
