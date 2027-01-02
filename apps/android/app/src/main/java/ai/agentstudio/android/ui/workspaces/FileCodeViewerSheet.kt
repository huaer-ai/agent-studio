package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.CodeSyntaxHighlighter
import ai.agentstudio.android.util.FileChunkDto
import ai.agentstudio.android.util.MobileFilesOps
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FileCodeViewerSheet(
    rpc: StudioRpcClient,
    profile: ConsoleProfile,
    workspace: WorkspaceDto,
    filePath: String,
    onOpenChat: (sessionId: String, title: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val dark = isSystemInDarkTheme()
    val scope = rememberCoroutineScope()
    val lang = remember(filePath) { CodeSyntaxHighlighter.langForFilename(filePath) }

    var fullText by remember(filePath) { mutableStateOf("") }
    var lastChunk by remember(filePath) { mutableStateOf<FileChunkDto?>(null) }
    var loading by remember(filePath) { mutableStateOf(true) }
    var loadingMore by remember(filePath) { mutableStateOf(false) }
    var errorMsg by remember(filePath) { mutableStateOf<String?>(null) }
    var wrapLines by remember { mutableStateOf(false) }

    // Tap line A -> select L_A; tap line B -> select range L_min..L_max
    var selStart by remember(filePath) { mutableStateOf<Int?>(null) }
    var selEnd by remember(filePath) { mutableStateOf<Int?>(null) }
    var showAskDialog by remember(filePath) { mutableStateOf(false) }
    var sendingAsk by remember(filePath) { mutableStateOf(false) }

    LaunchedEffect(profile.id, workspace.workspaceId, filePath) {
        loading = true
        errorMsg = null
        fullText = ""
        lastChunk = null
        runCatching { MobileFilesOps.downloadTextChunk(rpc, profile, workspace.workspaceId, filePath, offset = 0L) }
            .onSuccess { chunk ->
                lastChunk = chunk
                fullText = chunk.text
            }
            .onFailure { errorMsg = it.message ?: "读取文件内容失败" }
        loading = false
    }

    val lines = remember(fullText) { if (fullText.isEmpty()) emptyList() else fullText.replace("\r\n", "\n").split('\n') }
    val rangeStart = remember(selStart, selEnd) {
        if (selStart == null) null else minOf(selStart!!, selEnd ?: selStart!!)
    }
    val rangeEnd = remember(selStart, selEnd) {
        if (selStart == null) null else maxOf(selStart!!, selEnd ?: selStart!!)
    }

    fun onTapLine(lineNo: Int) {
        when {
            selStart == null -> { selStart = lineNo; selEnd = lineNo }
            selStart == lineNo && selEnd == lineNo -> { selStart = null; selEnd = null }
            selStart == selEnd -> { selEnd = lineNo }
            else -> { selStart = lineNo; selEnd = lineNo }
        }
    }

    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 660.dp)
                .padding(horizontal = 14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Column(Modifier.weight(1f)) {
                    Text(filePath.substringAfterLast('/'), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    Text(
                        buildString {
                            append(filePath)
                            lastChunk?.let { append(" · ${MobileFilesOps.formatByteSize(it.size)}") }
                            if (lang != "text") append(" · $lang")
                        },
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                TextButton(onClick = { wrapLines = !wrapLines }) { Text(if (wrapLines) "不换行" else "自动换行") }
            }

            if (rangeStart != null) {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    val label = if (rangeEnd != null && rangeEnd > rangeStart) "已选 L$rangeStart–L$rangeEnd（点任意行重选）" else "已选 L$rangeStart（再点另一行选区间）"
                    Text(label, style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent, fontWeight = FontWeight.SemiBold)
                    TextButton(onClick = { selStart = null; selEnd = null }) { Text("清除选区") }
                }
            } else if (!loading && lastChunk?.isBinary != true && lines.isNotEmpty()) {
                Text("提示：点击行号或代码行可选中单行或区间并直接问 Agent。", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }

            if (loading || loadingMore) LinearProgressIndicator(Modifier.fillMaxWidth())
            errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

            Surface(
                color = if (dark) Color(0xFF0E1016) else Color(0xFFF8FAFC),
                shape = RoundedCornerShape(10.dp),
                modifier = Modifier.fillMaxWidth().weight(1f, fill = true).heightIn(min = 200.dp),
            ) {
                when {
                    lastChunk?.isBinary == true -> Box(Modifier.fillMaxSize().padding(18.dp), contentAlignment = Alignment.Center) {
                        Text("检测到二进制文件（${MobileFilesOps.formatByteSize(lastChunk?.size ?: 0L)}），跳过纯文本预览。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    !loading && lines.isEmpty() -> Box(Modifier.fillMaxSize().padding(18.dp), contentAlignment = Alignment.Center) {
                        Text("文件为空。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                    else -> {
                        val hScroll = rememberScrollState()
                        LazyColumn(modifier = Modifier.fillMaxSize().padding(vertical = 6.dp)) {
                            itemsIndexed(lines, key = { idx, _ -> idx }) { idx, rawLine ->
                                val lineNo = idx + 1
                                val inSel = rangeStart != null && rangeEnd != null && lineNo in rangeStart..rangeEnd
                                val highlighted = remember(rawLine, lang, dark) {
                                    CodeSyntaxHighlighter.highlight(rawLine, lang, dark)
                                }
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .background(if (inSel) StudioColors.Accent.copy(alpha = 0.22f) else Color.Transparent)
                                        .clickable { onTapLine(lineNo) }
                                        .padding(horizontal = 8.dp, vertical = 1.dp),
                                ) {
                                    Text(
                                        text = lineNo.toString().padStart(4, ' '),
                                        fontFamily = FontFamily.Monospace,
                                        fontSize = 11.sp,
                                        lineHeight = 16.sp,
                                        color = if (inSel) StudioColors.Accent else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.65f),
                                        modifier = Modifier.width(38.dp),
                                    )
                                    Text(
                                        text = highlighted.ifEmpty { androidx.compose.ui.text.AnnotatedString(" ") },
                                        fontFamily = FontFamily.Monospace,
                                        fontSize = 11.5.sp,
                                        lineHeight = 16.sp,
                                        softWrap = wrapLines,
                                        modifier = if (wrapLines) Modifier.weight(1f) else Modifier.horizontalScroll(hScroll),
                                    )
                                }
                            }
                            if (lastChunk?.eof == false) {
                                item(key = "load-more-chunk") {
                                    Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) {
                                        OutlinedButton(
                                            enabled = !loadingMore,
                                            onClick = {
                                                val nextOffset = (lastChunk?.offset ?: 0L) + (lastChunk?.length ?: 0)
                                                loadingMore = true
                                                scope.launch {
                                                    runCatching { MobileFilesOps.downloadTextChunk(rpc, profile, workspace.workspaceId, filePath, offset = nextOffset) }
                                                        .onSuccess { more ->
                                                            lastChunk = more
                                                            if (!more.isBinary) fullText += more.text
                                                        }
                                                        .onFailure { errorMsg = it.message ?: "加载后续内容失败" }
                                                    loadingMore = false
                                                }
                                            },
                                        ) { Text(if (loadingMore) "加载中…" else "加载更多 (128 KB)") }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onDismiss) { Text("关闭") }
                Button(
                    enabled = !loading && lastChunk?.isBinary != true && !sendingAsk,
                    onClick = { showAskDialog = true },
                ) {
                    val rangeTag = when {
                        rangeStart != null && rangeEnd != null && rangeEnd > rangeStart -> " L$rangeStart–L$rangeEnd"
                        rangeStart != null -> " L$rangeStart"
                        else -> "此文件"
                    }
                    Text("问 Agent · $rangeTag")
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }

    if (showAskDialog) {
        var question by remember { mutableStateOf("") }
        val excerpt = remember(lines, rangeStart, rangeEnd) {
            if (rangeStart != null && rangeEnd != null) {
                val from = (rangeStart - 1).coerceIn(0, lines.size)
                val to = rangeEnd.coerceIn(from, lines.size)
                lines.subList(from, to)
            } else {
                lines.take(60)
            }
        }
        AlertDialog(
            onDismissRequest = { if (!sendingAsk) showAskDialog = false },
            title = { Text("发送代码给 Agent") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        listOf("解释这段代码逻辑", "排查潜在 Bug 与边界条件", "补充单元测试", "提出重构建议").forEach { preset ->
                            AssistChip(onClick = { question = preset }, label = { Text(preset) })
                        }
                    }
                    OutlinedTextField(
                        value = question,
                        onValueChange = { question = it },
                        label = { Text("你的问题或修改要求") },
                        minLines = 2,
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                Button(
                    enabled = !sendingAsk && question.isNotBlank(),
                    onClick = {
                        sendingAsk = true
                        scope.launch {
                            runCatching {
                                MobileFilesOps.sendFileQuestionToAgent(
                                    rpc = rpc,
                                    profile = profile,
                                    workspace = workspace,
                                    filePath = filePath,
                                    startLine = rangeStart,
                                    endLine = rangeEnd,
                                    selectedLines = excerpt,
                                    question = question,
                                )
                            }.onSuccess { (sid, title) ->
                                showAskDialog = false
                                onOpenChat(sid, title)
                            }.onFailure { err ->
                                errorMsg = err.message ?: "发送给 Agent 失败"
                                showAskDialog = false
                            }
                            sendingAsk = false
                        }
                    },
                ) { Text(if (sendingAsk) "发送中…" else "发送") }
            },
            dismissButton = { TextButton(enabled = !sendingAsk, onClick = { showAskDialog = false }) { Text("取消") } },
        )
    }
}
