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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.core.content.FileProvider
import ai.agentstudio.android.data.ChatImageUpload
import ai.agentstudio.android.data.ChatMessageDto
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ImageEncoder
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
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var title by remember(sessionId) { mutableStateOf(initialTitle) }
    var messages by remember(sessionId) { mutableStateOf<List<ChatMessageDto>>(emptyList()) }
    var running by remember { mutableStateOf(false) }
    var loading by remember { mutableStateOf(false) }
    var sending by remember { mutableStateOf(false) }
    var draftText by remember { mutableStateOf("") }
    var attachments by remember { mutableStateOf<List<ChatImageUpload>>(emptyList()) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var cameraUri by remember { mutableStateOf<Uri?>(null) }

    fun loadHistory() {
        scope.launch {
            loading = true
            runCatching { repository.loadChatHistory(profile, sessionId) }
                .onSuccess { page ->
                    if (page.title.isNotBlank()) title = page.title
                    running = page.running
                    messages = page.messages
                    errorMsg = null
                }
                .onFailure { errorMsg = it.message ?: "读取对话历史失败" }
            loading = false
        }
    }

    LaunchedEffect(sessionId, refreshSignal) { loadHistory() }

    LaunchedEffect(running) {
        while (running) {
            delay(2500)
            loadHistory()
        }
    }

    val voiceLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.StartActivityForResult(),
    ) { res ->
        if (res.resultCode == Activity.RESULT_OK) {
            val spoken = res.data?.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)?.firstOrNull().orEmpty()
            if (spoken.isNotBlank()) {
                draftText = if (draftText.isBlank()) spoken else "$draftText $spoken"
            }
        }
    }

    val photoLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia(4),
    ) { uris ->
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

    val cameraLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.TakePicture(),
    ) { ok ->
        val uri = cameraUri
        if (!ok || uri == null) return@rememberLauncherForActivityResult
        scope.launch {
            ImageEncoder.encodeUri(context, uri, "camera_${System.currentTimeMillis()}.jpg")
                .onSuccess { attachments = (attachments + it).take(4) }
                .onFailure { errorMsg = it.message }
        }
    }

    fun launchCamera() {
        runCatching {
            val dir = File(context.cacheDir, "captures").apply { mkdirs() }
            val file = File(dir, "cap_${System.currentTimeMillis()}.jpg")
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            cameraUri = uri
            cameraLauncher.launch(uri)
        }.onFailure { errorMsg = "无法打开相机: ${it.message}" }
    }

    fun launchVoice() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_PROMPT, "说出要发给助手的指令")
        }
        runCatching { voiceLauncher.launch(intent) }
            .onFailure { errorMsg = "当前设备未安装系统语音识别服务" }
    }

    fun sendNow() {
        val clean = draftText.trim()
        if (clean.isEmpty() && attachments.isEmpty()) return
        sending = true
        errorMsg = null
        val imgs = attachments
        scope.launch {
            runCatching {
                repository.sendChatPrompt(profile, sessionId, clean, imgs, mode = "queue")
            }.onSuccess {
                draftText = ""
                attachments = emptyList()
                running = true
                delay(400)
                loadHistory()
            }.onFailure { errorMsg = it.message ?: "发送失败" }
            sending = false
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text(title.ifBlank { "对话" }, maxLines = 1)
                        Text(
                            if (running) "执行中…" else sessionId.take(12),
                            style = MaterialTheme.typography.labelSmall,
                            color = if (running) StudioColors.Accent else MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    if (running) {
                        IconButton(onClick = {
                            scope.launch {
                                runCatching { repository.cancelChatTurn(profile, sessionId) }
                                loadHistory()
                            }
                        }) {
                            Icon(Icons.Default.Stop, contentDescription = "中断", tint = StudioColors.Danger)
                        }
                    }
                    TextButton(onClick = { loadHistory() }, enabled = !loading) { Text("刷新") }
                },
            )
        },
    ) { padding ->
        Column(
            modifier = Modifier
                .fillMaxSize()
                .padding(padding)
                .imePadding(),
        ) {
            if (loading || running) LinearProgressIndicator(Modifier.fillMaxWidth())

            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }

            LazyColumn(
                modifier = Modifier.weight(1f).fillMaxWidth().padding(horizontal = 12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
                contentPadding = PaddingValues(vertical = 10.dp),
            ) {
                items(messages, key = { "${it.seq}_${it.role}" }) { msg ->
                    ChatBubble(msg)
                }
                if (!loading && messages.isEmpty()) {
                    item {
                        Text(
                            "暂无消息，可通过下方文字、语音或拍照直接发给助手。",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(18.dp),
                        )
                    }
                }
            }

            if (attachments.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    attachments.forEachIndexed { index, img ->
                        InputChip(
                            selected = true,
                            onClick = { attachments = attachments.filterIndexed { i, _ -> i != index } },
                            label = { Text(img.name.take(18)) },
                            trailingIcon = { Icon(Icons.Default.Close, contentDescription = "移除", modifier = Modifier.size(14.dp)) },
                        )
                    }
                }
            }

            Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    IconButton(onClick = { launchVoice() }, enabled = !sending) {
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
                        placeholder = { Text("输入指令或语音转文字…") },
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

@Composable
private fun ChatBubble(msg: ChatMessageDto) {
    val isUser = msg.role == "user"
    val isTool = msg.role == "tool"
    val align = if (isUser) Alignment.End else Alignment.Start
    val container = when {
        isUser -> MaterialTheme.colorScheme.primaryContainer
        isTool -> MaterialTheme.colorScheme.surfaceContainerLowest
        else -> MaterialTheme.colorScheme.surfaceContainer
    }
    Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = align) {
        Surface(
            color = container,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.widthIn(max = 330.dp),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                if (isTool) {
                    Text(
                        "${msg.toolName ?: "tool"}${if (msg.toolIsError) " · 错误" else ""}",
                        style = MaterialTheme.typography.labelSmall,
                        color = if (msg.toolIsError) StudioColors.Danger else StudioColors.Accent,
                        fontWeight = FontWeight.SemiBold,
                    )
                }
                if (msg.images.isNotEmpty()) {
                    Text(
                        msg.images.joinToString(" · ") { "[图片: ${it.name}]" },
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (msg.toolCalls.isNotEmpty()) {
                    Text(
                        "调用工具: ${msg.toolCalls.joinToString(", ")}",
                        style = MaterialTheme.typography.labelSmall,
                        color = StudioColors.Accent,
                    )
                }
                if (msg.text.isNotBlank()) {
                    Text(
                        text = msg.text,
                        style = if (isTool) MaterialTheme.typography.bodySmall else MaterialTheme.typography.bodyMedium,
                        fontFamily = if (isTool) FontFamily.Monospace else FontFamily.Default,
                    )
                }
            }
        }
    }
}
