package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import androidx.compose.foundation.background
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive

private val ANSI_RE = Regex("\\u001B\\[[;?0-9]*[ -/]*[@-~]")

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val scrollState = rememberScrollState()
    var termId by remember(workspace.workspaceId) { mutableStateOf<String?>(null) }
    var lastSeq by remember(workspace.workspaceId) { mutableIntStateOf(0) }
    var outputBuf by remember(workspace.workspaceId) { mutableStateOf("") }
    var commandInput by remember { mutableStateOf("") }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var opening by remember { mutableStateOf(false) }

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
                outputBuf = ""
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
                        val clean = ANSI_RE.replace(res.content, "")
                        outputBuf = (outputBuf + clean).takeLast(32_000)
                        scrollState.animateScrollTo(scrollState.maxValue)
                    }
                    if (res.seq > lastSeq) lastSeq = res.seq
                }
            delay(1000)
        }
    }

    fun sendLine() {
        val id = termId ?: return
        val cmd = commandInput
        commandInput = ""
        scope.launch {
            runCatching { repository.writeTerminal(profile, id, "$cmd\n") }
                .onFailure { errorMsg = it.message ?: "写入终端失败" }
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · 终端", maxLines = 1)
                        Text(
                            termId?.let { "term ${it.take(10)}" } ?: "正在连接…",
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
                        enabled = termId != null,
                        onClick = {
                            val id = termId ?: return@TextButton
                            scope.launch { runCatching { repository.signalTerminal(profile, id, "SIGINT") } }
                        },
                        colors = ButtonDefaults.textButtonColors(contentColor = StudioColors.Danger),
                    ) { Text("Ctrl+C") }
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
                Text(
                    text = outputBuf.ifEmpty { "等待远端终端输出…" },
                    color = Color(0xFFE5E7EB),
                    fontFamily = FontFamily.Monospace,
                    fontSize = 12.sp,
                    lineHeight = 17.sp,
                )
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
