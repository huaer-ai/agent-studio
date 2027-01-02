package ai.agentstudio.android.ui.assistant

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.speech.RecognizerIntent
import androidx.core.content.ContextCompat
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.*
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import ai.agentstudio.android.data.ChatImageUpload
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ChatStreamClient
import ai.agentstudio.android.util.ChatStreamEvent
import ai.agentstudio.android.util.ImageEncoder
import ai.agentstudio.android.util.LocalSnapshotCache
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
    snapshotCache: LocalSnapshotCache? = null,
    onBack: () -> Unit,
    onOpenSession: (sessionId: String, title: String) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val listState = rememberLazyListState()

    var title by remember(sessionId) { mutableStateOf(initialTitle) }
    var messages by remember(sessionId) { mutableStateOf<List<StreamChatMessage>>(emptyList()) }
    var hasMore by remember(sessionId) { mutableStateOf(false) }
    var nextBeforeSeq by remember(sessionId) { mutableStateOf<Int?>(null) }
    var loadingOlder by remember(sessionId) { mutableStateOf(false) }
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
    var draftText by remember(profile.id, sessionId) {
        mutableStateOf(snapshotCache?.loadDraft(profile.id, sessionId).orEmpty())
    }
    var attachments by remember { mutableStateOf<List<ChatImageUpload>>(emptyList()) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var cameraUri by remember { mutableStateOf<Uri?>(null) }
    var forceFollowBottom by remember(sessionId) { mutableStateOf(true) }

    val hasLiveBubble = streamingLive && (liveText.isNotBlank() || liveReasoning.isNotBlank() || liveToolCalls.isNotEmpty())
    val totalItems = messages.size + (if (hasLiveBubble) 1 else 0) + (if (hasMore) 1 else 0)

    val isNearBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            val count = info.totalItemsCount
            if (count <= 1) true
            else (info.visibleItemsInfo.lastOrNull()?.index ?: 0) >= count - 2
        }
    }

    LaunchedEffect(profile.id, sessionId, draftText) {
        delay(250L)
        snapshotCache?.saveDraft(profile.id, sessionId, draftText)
    }

    LaunchedEffect(infoBanner) {
        if (infoBanner != null) {
            delay(3500L)
            infoBanner = null
        }
    }

    fun mapHistory(raw: List<ai.agentstudio.android.data.ChatMessageDto>): List<StreamChatMessage> = raw.map { m ->
        StreamChatMessage(
            seq = m.seq, role = m.role, text = m.text, images = m.images,
            toolCalls = m.toolCalls, toolName = m.toolName, toolIsError = m.toolIsError,
            interrupted = m.interrupted, timestampMs = m.timestampMs,
        )
    }

    fun loadHistoryFallback() {
        scope.launch {
            loading = true
            runCatching { repository.loadChatHistory(profile, sessionId) }
                .onSuccess { page ->
                    if (page.title.isNotBlank()) title = page.title
                    running = page.running
                    hasMore = page.hasMore
                    nextBeforeSeq = page.nextBeforeSeq
                    messages = mapHistory(page.messages)
                    errorMsg = null
                }
                .onFailure { errorMsg = it.message ?: "读取对话历史失败" }
            loading = false
        }
    }

    fun loadOlderMessages() {
        val before = nextBeforeSeq ?: messages.firstOrNull { it.seq > 0 }?.seq ?: return
        if (loadingOlder) return
        loadingOlder = true
        scope.launch {
            runCatching { repository.loadChatHistory(profile, sessionId, beforeSeq = before) }
                .onSuccess { page ->
                    val older = mapHistory(page.messages)
                    val existingSeqs = messages.mapNotNull { it.seq.takeIf { s -> s > 0 } }.toHashSet()
                    val deduped = older.filter { it.seq <= 0 || it.seq !in existingSeqs }
                    messages = deduped + messages
                    hasMore = page.hasMore
                    nextBeforeSeq = page.nextBeforeSeq
                }
                .onFailure { errorMsg = it.message ?: "加载更早消息失败" }
            loadingOlder = false
        }
    }

    // Dedicated session SSE stream — NOT tied to unrelated global `refreshSignal` ticks (eliminates reconnect storms).
    LaunchedEffect(profile.id, profile.origin, sessionId) {
        var usePollingFallback = false
        var backoffMs = 1500L
        while (!usePollingFallback) {
            var gotFrame = false
            ChatStreamClient.streamSession(repository.rpc, profile, sessionId).collect { ev ->
                when (ev) {
                    is ChatStreamEvent.Snapshot -> {
                        gotFrame = true; streamConnected = true; backoffMs = 1500L; errorMsg = null
                        messages = ev.data.messages
                        hasMore = ev.data.hasMore
                        nextBeforeSeq = ev.data.nextBeforeSeq ?: ev.data.messages.firstOrNull { it.seq > 0 }?.seq
                        running = ev.data.running
                        val active = ev.data.activeStream
                        if (active != null) {
                            streamingLive = true; liveText = active.text; liveReasoning = active.reasoning; liveToolCalls = active.toolCalls
                        } else {
                            streamingLive = false; liveText = ""; liveReasoning = ""; liveToolCalls = emptyList()
                        }
                    }
                    is ChatStreamEvent.Delta -> {
                        gotFrame = true; streamConnected = true; running = ev.data.running
                        when (ev.data.kind) {
                            "start" -> { streamingLive = true; liveText = ""; liveReasoning = ""; liveToolCalls = emptyList() }
                            "text" -> { streamingLive = true; liveText += ev.data.text }
                            "reasoning" -> { streamingLive = true; liveReasoning += ev.data.text }
                            "tool_call" -> {
                                streamingLive = true
                                if (ev.data.toolName.isNotBlank() && ev.data.toolName !in liveToolCalls) {
                                    liveToolCalls = liveToolCalls + ev.data.toolName
                                }
                            }
                            "end" -> { streamingLive = false; liveText = ""; liveReasoning = ""; liveToolCalls = emptyList() }
                        }
                    }
                    is ChatStreamEvent.Message -> {
                        gotFrame = true; streamConnected = true
                        val incoming = ev.data
                        val idx = messages.indexOfFirst { it.seq == incoming.seq && incoming.seq > 0 }
                        messages = if (idx >= 0) messages.toMutableList().apply { set(idx, incoming) } else messages + incoming
                        if (incoming.role == "assistant") {
                            streamingLive = false; liveText = ""; liveReasoning = ""; liveToolCalls = emptyList()
                        }
                    }
                    is ChatStreamEvent.StreamError -> {
                        if (ev.code == "stream-unsupported") usePollingFallback = true
                        else errorMsg = ev.message
                    }
                    is ChatStreamEvent.Disconnected -> {
                        streamConnected = false
                        if (ev.httpCode == 404 || ev.httpCode == 503) usePollingFallback = true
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

    LaunchedEffect(totalItems) {
        if (totalItems > 0 && (isNearBottom || forceFollowBottom)) {
            runCatching { listState.animateScrollToItem(totalItems - 1) }
            forceFollowBottom = false
        }
    }

    LaunchedEffect(liveText.length, liveReasoning.length) {
        if (hasLiveBubble && totalItems > 0 && isNearBottom) {
            runCatching { listState.scrollToItem(totalItems - 1, scrollOffset = Int.MAX_VALUE) }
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

    fun launchCameraNow() {
        runCatching {
            val dir = File(context.cacheDir, "captures").apply { mkdirs() }
            val file = File(dir, "capture_${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            cameraUri = uri
            cameraLauncher.launch(uri)
        }.onFailure { errorMsg = "无法启动相机：${it.message}" }
    }

    val cameraPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) launchCameraNow() else errorMsg = "需要相机权限才能拍照附图"
    }

    fun launchCamera() {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            launchCameraNow()
        } else {
            cameraPermLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    fun launchVoiceInput() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PROMPT, "说出要发给助手的指令…")
        }
        runCatching { voiceLauncher.launch(intent) }
            .onFailure { errorMsg = "当前设备未安装系统语音识别服务" }
    }

    fun sendPromptText(promptText: String, imgs: List<ChatImageUpload>) {
        val clean = promptText.trim()
        if (clean.isEmpty() && imgs.isEmpty()) return
        sending = true
        errorMsg = null
        forceFollowBottom = true
        scope.launch {
            runCatching { repository.sendChatPrompt(profile, sessionId, clean, imgs, mode = sendMode) }
                .onSuccess {
                    draftText = ""
                    snapshotCache?.saveDraft(profile.id, sessionId, "")
                    attachments = emptyList()
                    running = true
                    if (!streamConnected) loadHistoryFallback()
                }
                .onFailure { errorMsg = it.message ?: "发送失败" }
            sending = false
        }
    }

    fun stopTurn() {
        scope.launch {
            runCatching { repository.cancelChatTurn(profile, sessionId) }
            running = false
            streamingLive = false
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
                            haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                            stopTurn()
                        }) {
                            Icon(Icons.Default.Stop, contentDescription = "停止", tint = StudioColors.Danger)
                        }
                    }
                },
            )
        },
    ) { padding ->
        Column(
            Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding).imePadding(),
        ) {
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            infoBanner?.let {
                Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }
            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp))
            }

            Box(Modifier.weight(1f).fillMaxWidth()) {
                if (messages.isEmpty() && !hasLiveBubble && !loading) {
                    EmptyChatStarterView(title = title, onPickPrompt = { starter -> sendPromptText(starter, emptyList()) })
                } else {
                    LazyColumn(
                        state = listState,
                        modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                        contentPadding = PaddingValues(top = 10.dp, bottom = 18.dp),
                    ) {
                        if (hasMore) {
                            item(key = "load-older-messages") {
                                Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
                                    TextButton(enabled = !loadingOlder, onClick = { loadOlderMessages() }) {
                                        Text(if (loadingOlder) "正在加载更早消息…" else "加载更早消息")
                                    }
                                }
                            }
                        }
                        itemsIndexed(messages, key = { idx, it -> "${it.seq}_${it.role}_$idx" }) { _, msg ->
                            RichMessageBubble(msg)
                        }
                        if (hasLiveBubble) {
                            item(key = "live-streaming-draft") {
                                StreamingDraftBubble(text = liveText, reasoning = liveReasoning, toolCalls = liveToolCalls)
                            }
                        }
                    }
                }

                androidx.compose.animation.AnimatedVisibility(
                    visible = !isNearBottom && totalItems > 0,
                    enter = fadeIn() + slideInVertically { it / 2 },
                    exit = fadeOut() + slideOutVertically { it / 2 },
                    modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 10.dp),
                ) {
                    ElevatedButton(
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            scope.launch { if (totalItems > 0) runCatching { listState.animateScrollToItem(totalItems - 1) } }
                        },
                        shape = RoundedCornerShape(20.dp),
                        contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Default.ArrowDownward, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.size(4.dp))
                        Text(if (hasLiveBubble) "正在输出 · 回到底部" else "回到底部", style = MaterialTheme.typography.labelMedium)
                    }
                }
            }

            ChatComposerBar(
                draftText = draftText,
                onDraftChange = { draftText = it },
                attachments = attachments,
                onRemoveAttachment = { idx -> attachments = attachments.filterIndexed { i, _ -> i != idx } },
                running = running,
                sending = sending,
                sendMode = sendMode,
                onSendModeChange = { sendMode = it },
                onVoiceClick = { launchVoiceInput() },
                onPhotoClick = { photoLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                onCameraClick = { launchCamera() },
                onSendClick = { sendPromptText(draftText, attachments) },
                onStopClick = { stopTurn() },
            )
        }
    }

    if (showModelDialog) {
        ModelSwitcherDialog(
            profile = profile, repository = repository, sessionId = sessionId,
            onDismiss = { showModelDialog = false },
            onSwitched = { msg -> showModelDialog = false; infoBanner = msg },
            onForkToNewSession = { res ->
                showModelDialog = false
                if (res.sessionId.isNotBlank()) onOpenSession(res.sessionId, res.title)
            },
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
