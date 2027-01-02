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
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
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
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.OfflineOutboxStore
import ai.agentstudio.android.util.OutboxItem
import ai.agentstudio.android.util.StreamChatMessage
import ai.agentstudio.android.util.VoiceTtsController
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.io.File
import java.util.UUID

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionChatScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    sessionId: String,
    initialTitle: String,
    snapshotCache: LocalSnapshotCache? = null,
    outboxStore: OfflineOutboxStore? = null,
    onOutboxEnqueued: () -> Unit = {},
    onBack: () -> Unit,
    onOpenSession: (sessionId: String, title: String) -> Unit = { _, _ -> },
) {
    val context = LocalContext.current; val scope = rememberCoroutineScope(); val listState = rememberLazyListState()
    val tts = remember(context) { VoiceTtsController(context) }
    val speakingKey by tts.speakingKey.collectAsState()
    DisposableEffect(tts) { onDispose { tts.shutdown() } }
    val outboxAll by (outboxStore?.items ?: remember { kotlinx.coroutines.flow.MutableStateFlow(emptyList<OutboxItem>()) }).collectAsState()
    val sessionOutboxCount = remember(outboxAll, profile.id, sessionId) {
        outboxAll.count { it.consoleId == profile.id && it.kind == OfflineOutboxStore.KIND_CHAT_SEND && it.targetId == sessionId }
    }
    var voiceAutoSend by remember(sessionId) { mutableStateOf(false) }

    var title by remember(sessionId) { mutableStateOf(initialTitle) }
    var messages by remember(sessionId) { mutableStateOf<List<StreamChatMessage>>(emptyList()) }
    var hasMore by remember(sessionId) { mutableStateOf(false) }; var nextBeforeSeq by remember(sessionId) { mutableStateOf<Int?>(null) }
    var loadingOlder by remember(sessionId) { mutableStateOf(false) }; var running by remember(sessionId) { mutableStateOf(false) }
    var streamingLive by remember(sessionId) { mutableStateOf(false) }; var liveText by remember(sessionId) { mutableStateOf("") }
    var liveReasoning by remember(sessionId) { mutableStateOf("") }; var liveToolCalls by remember(sessionId) { mutableStateOf<List<String>>(emptyList()) }
    var streamConnected by remember(sessionId) { mutableStateOf(false) }; var sendMode by remember { mutableStateOf("queue") }
    var showModelDialog by remember(sessionId) { mutableStateOf(false) }; var showQueueDialog by remember(sessionId) { mutableStateOf(false) }
    var showForkDialog by remember(sessionId) { mutableStateOf(false) }; var infoBanner by remember(sessionId) { mutableStateOf<String?>(null) }
    var loading by remember(sessionId) { mutableStateOf(false) }; var sending by remember(sessionId) { mutableStateOf(false) }
    var pollingMode by remember(sessionId) { mutableStateOf(false) }
    var draftText by remember(profile.id, sessionId) { mutableStateOf(snapshotCache?.loadDraft(profile.id, sessionId).orEmpty()) }
    var attachments by remember(sessionId) { mutableStateOf<List<ChatImageUpload>>(emptyList()) }
    var pendingMessages by remember(sessionId) { mutableStateOf<List<PendingChatMessage>>(emptyList()) }
    var errorMsg by remember(sessionId) { mutableStateOf<String?>(null) }; var cameraUriStr by rememberSaveable { mutableStateOf<String?>(null) }
    var cameraFilePath by rememberSaveable { mutableStateOf<String?>(null) }
    var forceFollowBottom by remember(sessionId) { mutableStateOf(true) }

    val hasLiveBubble = streamingLive && (liveText.isNotBlank() || liveReasoning.isNotBlank() || liveToolCalls.isNotEmpty())
    val totalItems = messages.size + pendingMessages.size + (if (hasLiveBubble) 1 else 0) + (if (hasMore) 1 else 0)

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

    fun mapHistory(raw: List<ai.agentstudio.android.data.ChatMessageDto>) = raw.map { m ->
        StreamChatMessage(m.seq, m.role, m.text, m.reasoning, m.images, m.toolCalls, m.toolName, m.toolIsError, m.interrupted, m.timestampMs)
    }

    fun isEchoedInRecent(item: PendingChatMessage): Boolean = messages.takeLast(3).any { m ->
        m.role == "user" && ((item.text.isNotEmpty() && m.text.trim() == item.text) ||
            (item.text.isEmpty() && item.images.isNotEmpty() && m.text.trim().isEmpty() && m.images.isNotEmpty()))
    }

    fun loadHistoryFallback(silent: Boolean = false) {
        scope.launch {
            if (!silent) loading = true
            runCatching { repository.loadChatHistory(profile, sessionId) }
                .onSuccess { page ->
                    if (page.title.isNotBlank()) title = page.title
                    running = page.running
                    val incoming = mapHistory(page.messages)
                    val firstInSeq = incoming.firstOrNull { it.seq > 0 }?.seq
                    val preservedOlder = if (firstInSeq != null) messages.filter { it.seq in 1 until firstInSeq } else emptyList()
                    if (preservedOlder.isNotEmpty()) {
                        messages = preservedOlder + incoming
                    } else {
                        hasMore = page.hasMore
                        nextBeforeSeq = page.nextBeforeSeq
                        messages = incoming
                    }
                    pendingMessages = pendingMessages.filterNot { it.sent }
                    errorMsg = null
                }
                .onFailure { if (!silent) errorMsg = it.message ?: "读取对话历史失败" }
            if (!silent) loading = false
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
                        val firstSnapSeq = ev.data.messages.firstOrNull { it.seq > 0 }?.seq
                        val preservedOlder = if (firstSnapSeq != null) messages.filter { it.seq in 1 until firstSnapSeq } else emptyList()
                        if (preservedOlder.isNotEmpty()) {
                            messages = preservedOlder + ev.data.messages
                        } else {
                            messages = ev.data.messages
                            hasMore = ev.data.hasMore
                            nextBeforeSeq = ev.data.nextBeforeSeq ?: ev.data.messages.firstOrNull { it.seq > 0 }?.seq
                        }
                        pendingMessages = pendingMessages.filterNot { it.sent }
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
                        if (incoming.role == "user") {
                            val echoed = incoming.text.trim()
                            val hitIdx = pendingMessages.indexOfFirst { p ->
                                (echoed.isNotEmpty() && p.text == echoed) ||
                                    (echoed.isEmpty() && incoming.images.isNotEmpty() && p.text.isEmpty() && p.images.isNotEmpty())
                            }
                            pendingMessages = pendingMessages.filterIndexed { i, _ -> i != hitIdx }
                        }
                        if (incoming.role == "assistant") {
                            pendingMessages = pendingMessages.filterNot { it.sent }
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
            if (!gotFrame) loadHistoryFallback(silent = messages.isNotEmpty())
            delay(backoffMs)
            backoffMs = (backoffMs * 2).coerceAtMost(12_000L)
        }
        if (usePollingFallback) {
            pollingMode = true
            loadHistoryFallback(silent = messages.isNotEmpty())
            while (true) {
                delay(if (running) 2200L else 6000L)
                loadHistoryFallback(silent = true)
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

    fun submitPending(item: PendingChatMessage) {
        sending = true; errorMsg = null; forceFollowBottom = true
        pendingMessages = pendingMessages.map { if (it.localId == item.localId) it.copy(failed = false, errorMessage = null) else it }
        scope.launch {
            runCatching { repository.sendChatPrompt(profile, sessionId, item.text, item.images, mode = item.mode, requestId = item.localId) }
                .onSuccess {
                    pendingMessages = if (isEchoedInRecent(item)) pendingMessages.filterNot { it.localId == item.localId }
                    else pendingMessages.map { if (it.localId == item.localId) it.copy(sent = true, failed = false, errorMessage = null) else it }
                    running = true
                    if (!streamConnected) loadHistoryFallback(silent = true)
                }
                .onFailure { err ->
                    if (outboxStore != null && item.images.isEmpty() && OfflineOutboxStore.isQueueableOfflineError(err)) {
                        outboxStore.enqueue(OutboxItem(id = item.localId, consoleId = profile.id, kind = OfflineOutboxStore.KIND_CHAT_SEND, targetId = sessionId, body = item.text, mode = item.mode))
                        pendingMessages = pendingMessages.filterNot { it.localId == item.localId }; onOutboxEnqueued()
                        infoBanner = "网络离线，已加入持久化发件箱，恢复联网自动送达"
                    } else {
                        val msg = err.message ?: "发送失败"; errorMsg = msg
                        pendingMessages = pendingMessages.map { if (it.localId == item.localId) it.copy(failed = true, errorMessage = msg) else it }
                    }
                }
            sending = false
        }
    }

    fun sendPromptText(promptText: String, imgs: List<ChatImageUpload>) {
        if (sending) return
        val clean = promptText.trim()
        if (clean.isEmpty() && imgs.isEmpty()) return
        val entry = PendingChatMessage("opt-${UUID.randomUUID()}", clean, imgs, sendMode)
        draftText = ""; snapshotCache?.saveDraft(profile.id, sessionId, ""); attachments = emptyList()
        pendingMessages = pendingMessages + entry
        submitPending(entry)
    }

    val voiceLauncher = rememberLauncherForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        if (res.resultCode == Activity.RESULT_OK) {
            val spoken = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull().orEmpty().trim()
            if (spoken.isNotBlank()) {
                val merged = if (draftText.isBlank()) spoken else "$draftText $spoken"
                if (voiceAutoSend) sendPromptText(merged, attachments) else draftText = merged
            }
        }
    }

    val photoLauncher = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(4)) { uris ->
        if (uris.isEmpty()) return@rememberLauncherForActivityResult
        scope.launch {
            val added = mutableListOf<ChatImageUpload>()
            for ((idx, uri) in uris.take((4 - attachments.size).coerceAtLeast(0)).withIndex()) {
                ImageEncoder.encodeUri(context, uri, "gallery_${System.currentTimeMillis()}_$idx.jpg")
                    .onSuccess { added += it }.onFailure { errorMsg = it.message }
            }
            if (added.isNotEmpty()) attachments = (attachments + added).take(4)
        }
    }

    val cameraLauncher = rememberLauncherForActivityResult(ActivityResultContracts.TakePicture()) { ok ->
        val uri = cameraUriStr?.let { runCatching { Uri.parse(it) }.getOrNull() }
        val tmpPath = cameraFilePath; cameraUriStr = null; cameraFilePath = null
        if (!ok || uri == null) { tmpPath?.let { runCatching { File(it).delete() } }; return@rememberLauncherForActivityResult }
        scope.launch {
            try {
                ImageEncoder.encodeUri(context, uri, "camera_${System.currentTimeMillis()}.jpg")
                    .onSuccess { img -> attachments = (attachments + img).take(4) }.onFailure { errorMsg = it.message }
            } finally { tmpPath?.let { runCatching { File(it).delete() } } }
        }
    }

    fun launchCameraNow() {
        runCatching {
            val file = File(File(context.cacheDir, "captures").apply { mkdirs() }, "capture_${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            cameraFilePath = file.absolutePath; cameraUriStr = uri.toString(); cameraLauncher.launch(uri)
        }.onFailure { errorMsg = "无法启动相机：${it.message}" }
    }

    val cameraPermLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        if (granted) launchCameraNow() else errorMsg = "需要相机权限才能拍照附图"
    }
    fun launchCamera() {
        if (ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) launchCameraNow()
        else cameraPermLauncher.launch(Manifest.permission.CAMERA)
    }
    fun launchVoiceInput() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PROMPT, "说出要发给助手的指令…")
        }
        runCatching { voiceLauncher.launch(intent) }.onFailure { errorMsg = "当前设备未安装系统语音识别服务" }
    }

    fun stopTurn() {
        scope.launch { runCatching { repository.cancelChatTurn(profile, sessionId) }; running = false; streamingLive = false }
    }

    fun retryAllFailed() {
        if (sending) return
        val failed = pendingMessages.filter { it.failed }
        if (failed.isEmpty()) return
        sending = true; errorMsg = null
        scope.launch {
            for (item in failed) {
                pendingMessages = pendingMessages.map { if (it.localId == item.localId) it.copy(failed = false, errorMessage = null) else it }
                val res = runCatching { repository.sendChatPrompt(profile, sessionId, item.text, item.images, mode = item.mode, requestId = item.localId) }
                if (res.isSuccess) {
                    pendingMessages = if (isEchoedInRecent(item)) pendingMessages.filterNot { it.localId == item.localId }
                    else pendingMessages.map { if (it.localId == item.localId) it.copy(sent = true, failed = false) else it }
                    running = true
                } else {
                    val msg = res.exceptionOrNull()?.message ?: "重发失败"; errorMsg = msg
                    pendingMessages = pendingMessages.map { if (it.localId == item.localId) it.copy(failed = true, errorMessage = msg) else it }
                    break
                }
            }
            sending = false
        }
    }

    Scaffold(
        topBar = {
            SessionChatTopBar(
                title = title, sessionId = sessionId, running = running, streamConnected = streamConnected,
                onBack = onBack, onOpenModels = { showModelDialog = true }, onOpenQueue = { showQueueDialog = true },
                onOpenFork = { showForkDialog = true }, voiceAutoSend = voiceAutoSend,
                onToggleVoiceAutoSend = { voiceAutoSend = !voiceAutoSend; infoBanner = if (voiceAutoSend) "已开启语音识别后自动发送" else "已关闭语音自动发送" },
                onStop = { stopTurn() },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).consumeWindowInsets(padding).imePadding()) {
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            OfflineOutboxStatusBanner(count = sessionOutboxCount, onFlushNow = { onOutboxEnqueued(); infoBanner = "正在尝试同步离线发件箱…" })
            val failedCount = pendingMessages.count { it.failed }
            if ((streamConnected || pollingMode) && failedCount > 0) {
                OfflineReconnectRetryBanner(failedCount = failedCount, busy = sending, onRetryAll = { retryAllFailed() })
            }
            infoBanner?.let {
                Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }
            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp))
            }

            Box(Modifier.weight(1f).fillMaxWidth()) {
                if (messages.isEmpty() && pendingMessages.isEmpty() && !hasLiveBubble && !loading) {
                    EmptyChatStarterView(title = title, onPickPrompt = { starter -> sendPromptText(starter, emptyList()) })
                } else {
                    LazyColumn(
                        state = listState, modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp), contentPadding = PaddingValues(top = 10.dp, bottom = 18.dp),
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
                        itemsIndexed(messages, key = { idx, it ->
                            if (it.seq > 0) "s_${it.seq}_${it.role}" else "t_${idx}_${it.role}_${it.timestampMs}"
                        }) { _, msg ->
                            RichMessageBubble(
                                msg, profile = profile, rpc = repository.rpc, sessionId = sessionId,
                                speakingKey = speakingKey, onToggleSpeak = { key, txt -> tts.toggleSpeak(key, txt) },
                            )
                        }
                        items(pendingMessages, key = { it.localId }) { pending ->
                            OptimisticUserBubble(
                                pending = pending, retrying = sending, onRetry = { submitPending(pending) },
                                onDiscard = { pendingMessages = pendingMessages.filterNot { it.localId == pending.localId } },
                            )
                        }
                        if (hasLiveBubble) {
                            item(key = "live-streaming-draft") {
                                StreamingDraftBubble(text = liveText, reasoning = liveReasoning, toolCalls = liveToolCalls)
                            }
                        }
                    }
                }

                ChatScrollToBottomPill(
                    visible = !isNearBottom && totalItems > 0, hasLiveBubble = hasLiveBubble,
                    onClick = { scope.launch { if (totalItems > 0) runCatching { listState.animateScrollToItem(totalItems - 1) } } },
                )
            }

            ChatComposerBar(
                draftText = draftText, onDraftChange = { draftText = it }, attachments = attachments,
                onRemoveAttachment = { idx -> attachments = attachments.filterIndexed { i, _ -> i != idx } },
                running = running, sending = sending, sendMode = sendMode, onSendModeChange = { sendMode = it },
                onVoiceClick = { launchVoiceInput() },
                onPhotoClick = { photoLauncher.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly)) },
                onCameraClick = { launchCamera() }, onSendClick = { sendPromptText(draftText, attachments) }, onStopClick = { stopTurn() },
            )
        }
    }

    SessionChatDialogsHost(
        profile = profile, repository = repository, sessionId = sessionId, title = title,
        showModelDialog = showModelDialog, showQueueDialog = showQueueDialog, showForkDialog = showForkDialog,
        onDismissAll = { showModelDialog = false; showQueueDialog = false; showForkDialog = false },
        onModelSwitched = { msg -> infoBanner = msg },
        onSteered = { running = true; infoBanner = "已插队发送排队指令" },
        onOpenSession = onOpenSession,
    )
}
