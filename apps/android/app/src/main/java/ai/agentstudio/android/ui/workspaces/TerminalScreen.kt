package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.AnsiTextParser
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

private data class ShortcutKey(
    val label: String,
    val bytes: String,
    val isSignal: Boolean = false,
)

private val TERM_SHORTCUTS = listOf(
    ShortcutKey("Ctrl+C", "SIGINT", isSignal = true),
    ShortcutKey("Ctrl+D", "\u0004"),
    ShortcutKey("Ctrl+L", "\u000C"),
    ShortcutKey("Tab", "\t"),
    ShortcutKey("Esc", "\u001B"),
    ShortcutKey("↑", "\u001B[A"),
    ShortcutKey("↓", "\u001B[B"),
    ShortcutKey("|", "|"),
    ShortcutKey("/", "/"),
    ShortcutKey("~", "~"),
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val clipboard = LocalClipboardManager.current
    val scrollState = rememberScrollState()
    var termId by remember(workspace.workspaceId) { mutableStateOf<String?>(null) }
    var lastSeq by remember(workspace.workspaceId) { mutableIntStateOf(0) }
    var rawOutputBuf by remember(workspace.workspaceId) { mutableStateOf("") }
    var commandInput by remember { mutableStateOf("") }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var opening by remember { mutableStateOf(false) }
    var copiedNotice by remember { mutableStateOf(false) }

    val defaultFg = Color(0xFFE5E7EB)
    val styledOutput = remember(rawOutputBuf) {
        AnsiTextParser.toAnnotatedString(rawOutputBuf, defaultFg)
    }

    fun ensureTerminal() {
        opening = true
        errorMsg = null
        scope.launch {
            runCatching {
                val existing = repository.listTerminals(profile, workspace.workspaceId).firstOrNull { it.state == "running" }
                if (existing != null) {
                    existing.termId
                } else {
                    val opened = repository.openTerminal(profile, workspace.workspaceId).jsonObject
                    val nested = opened["terminal"]?.jsonObject
                    nested?.get("term_id")?.jsonPrimitive?.content
                        ?: opened["term_id"]?.jsonPrimitive?.content
                        ?: error("未能获取终端 ID")
                }
            }.onSuccess { id ->
                termId = id
                lastSeq = 0
                rawOutputBuf = ""
            }.onFailure { errorMsg = it.message ?: "打开远程终端失败" }
            opening = false
        }
    }

    LaunchedEffect(workspace.workspaceId) { ensureTerminal() }

    LaunchedEffect(termId) {
        val id = termId ?: return@LaunchedEffect
        while (true) {
            runCatching { repository.readTerminal(profile, id, afterSeq = lastSeq) }
                .onSuccess { res ->
                    if (res.content.isNotEmpty()) {
                        rawOutputBuf = (rawOutputBuf + res.content).takeLast(40_000)
                        scrollState.animateScrollTo(scrollState.maxValue)
                    }
                    if (res.seq > lastSeq) lastSeq = res.seq
                }
            delay(850)
        }
    }

    fun sendBytes(data: String) {
        val id = termId ?: return
        scope.launch {
            runCatching { repository.writeTerminal(profile, id, data) }
                .onFailure { errorMsg = it.message ?: "写入终端失败" }
        }
    }

    fun sendLine() {
        val cmd = commandInput
        commandInput = ""
        sendBytes("$cmd\n")
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · 终端", maxLines = 1)
                        Text(
                            termId?.let { "term ${it.take(10)} · ANSI 彩色" } ?: "正在连接…",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    TextButton(
                        enabled = styledOutput.text.isNotEmpty(),
                        onClick = {
                            clipboard.setText(AnnotatedString(styledOutput.text))
                            copiedNotice = true
                        },
                    ) { Text(if (copiedNotice) "已复制" else "复制") }
                    TextButton(
                        enabled = termId != null,
                        onClick = { rawOutputBuf = "" },
                    ) { Text("清屏") }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding).imePadding()) {
            if (opening) LinearProgressIndicator(Modifier.fillMaxWidth())
            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(10.dp))
            }

            Box(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .background(Color(0xFF0D0E12))
                    .verticalScroll(scrollState)
                    .padding(12.dp),
            ) {
                if (styledOutput.isEmpty()) {
                    Text(
                        text = "等待远端终端输出…",
                        color = Color(0xFF94A3B8),
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.sp,
                        lineHeight = 17.sp,
                    )
                } else {
                    Text(
                        text = styledOutput,
                        color = defaultFg,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 12.sp,
                        lineHeight = 17.sp,
                    )
                }
            }

            // Mobile developer shortcut key strip (Ctrl+C, Ctrl+D, Tab, Esc, arrows, shell symbols)
            Surface(tonalElevation = 1.dp, modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 8.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    for (sk in TERM_SHORTCUTS) {
                        val isDanger = sk.isSignal
                        AssistChip(
                            enabled = termId != null,
                            onClick = {
                                val id = termId ?: return@AssistChip
                                if (sk.isSignal) {
                                    scope.launch { runCatching { repository.signalTerminal(profile, id, sk.bytes) } }
                                } else if (sk.label == "Ctrl+L") {
                                    rawOutputBuf = ""
                                    sendBytes(sk.bytes)
                                } else if (sk.label in setOf("|", "/", "~")) {
                                    commandInput += sk.bytes
                                } else {
                                    sendBytes(sk.bytes)
                                }
                            },
                            label = {
                                Text(
                                    sk.label,
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    color = if (isDanger) StudioColors.Danger else MaterialTheme.colorScheme.onSurface,
                                )
                            },
                        )
                    }
                }
            }

            Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth()) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(8.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    OutlinedTextField(
                        value = commandInput,
                        onValueChange = { commandInput = it },
                        placeholder = { Text("输入 Shell 命令…") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    IconButton(onClick = { sendLine() }, enabled = termId != null) {
                        Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "执行", tint = StudioColors.Accent)
                    }
                }
            }
        }
    }
}
