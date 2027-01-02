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
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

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

    var rawBytes by remember(filePath) { mutableStateOf(ByteArray(0)) }
    var fullText by remember(filePath) { mutableStateOf("") }
    var lastChunk by remember(filePath) { mutableStateOf<FileChunkDto?>(null) }
    var isBinaryFile by remember(filePath) { mutableStateOf(false) }
    var loading by remember(filePath) { mutableStateOf(true) }
    var loadingMore by remember(filePath) { mutableStateOf(false) }
    var errorMsg by remember(filePath) { mutableStateOf<String?>(null) }
    var noticeMsg by remember(filePath) { mutableStateOf<String?>(null) }
    var wrapLines by remember { mutableStateOf(false) }
    var editMode by remember(filePath) { mutableStateOf(false) }
    var editDraft by remember(filePath) { mutableStateOf("") }
    var saving by remember(filePath) { mutableStateOf(false) }
    var reloadNonce by remember(filePath) { mutableIntStateOf(0) }

    var selStart by remember(filePath) { mutableStateOf<Int?>(null) }
    var selEnd by remember(filePath) { mutableStateOf<Int?>(null) }
    var showAskDialog by remember(filePath) { mutableStateOf(false) }
    var sendingAsk by remember(filePath) { mutableStateOf(false) }

    LaunchedEffect(profile.id, workspace.workspaceId, filePath, reloadNonce) {
        loading = true
        errorMsg = null
        rawBytes = ByteArray(0)
        fullText = ""
        lastChunk = null
        isBinaryFile = false
        try {
            runCatching { MobileFilesOps.downloadTextChunk(rpc, profile, workspace.workspaceId, filePath, offset = 0L) }
                .onSuccess { chunk ->
                    lastChunk = chunk
                    rawBytes = chunk.rawBytes
                    isBinaryFile = chunk.isBinary
                    fullText = chunk.text
                }
                .onFailure { err ->
                    if (err is CancellationException) throw err
                    errorMsg = err.message ?: "读取文件内容失败"
                }
        } finally {
            loading = false
        }
    }

    val lines = remember(fullText) { if (fullText.isEmpty()) emptyList() else fullText.replace("\r\n", "\n").split('\n') }
    val rangeStart = remember(selStart, selEnd) { if (selStart == null) null else minOf(selStart!!, selEnd ?: selStart!!) }
    val rangeEnd = remember(selStart, selEnd) { if (selStart == null) null else maxOf(selStart!!, selEnd ?: selStart!!) }
    val canQuickEdit = !loading && !isBinaryFile && lastChunk?.eof == true && (lastChunk?.size ?: 0L) <= MobileFilesOps.MAX_QUICK_EDIT_BYTES

    fun onTapLine(lineNo: Int) {
        when {
            selStart == null -> { selStart = lineNo; selEnd = lineNo }
            selStart == lineNo && selEnd == lineNo -> { selStart = null; selEnd = null }
            selStart == selEnd -> { selEnd = lineNo }
            else -> { selStart = lineNo; selEnd = lineNo }
        }
    }

    ModalBottomSheet(onDismissRequest = { if (!saving) onDismiss() }) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 680.dp)
                .padding(horizontal = 14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(modifier = Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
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
                if (canQuickEdit) {
                    TextButton(
                        enabled = !saving,
                        onClick = {
                            if (!editMode) {
                                editDraft = fullText
                                editMode = true
                                errorMsg = null
                                noticeMsg = null
                            } else {
                                editMode = false
                            }
                        },
                    ) { Text(if (editMode) "预览" else "编辑") }
                }
                if (!editMode) {
                    TextButton(onClick = { wrapLines = !wrapLines }) { Text(if (wrapLines) "不换行" else "换行") }
                }
            }

            if (!editMode && rangeStart != null) {
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    val label = if (rangeEnd != null && rangeEnd > rangeStart) "已选 L$rangeStart–L$rangeEnd（点任意行重选）" else "已选 L$rangeStart（再点另一行选区间）"
                    Text(label, style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent, fontWeight = FontWeight.SemiBold)
                    TextButton(onClick = { selStart = null; selEnd = null }) { Text("清除选区") }
                }
            } else if (!editMode && !loading && !isBinaryFile && lines.isNotEmpty()) {
                Text("提示：点击行号或代码行可选中区间问 Agent；≤256KB 文本支持右上角快速 CAS 编辑。", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }

            if (loading || loadingMore || saving) LinearProgressIndicator(Modifier.fillMaxWidth())
            noticeMsg?.let { Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall) }
            errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

            if (editMode) {
                OutlinedTextField(
                    value = editDraft,
                    onValueChange = { editDraft = it },
                    textStyle = TextStyle(fontFamily = FontFamily.Monospace, fontSize = 12.sp, lineHeight = 17.sp),
                    modifier = Modifier.fillMaxWidth().weight(1f, fill = true).heightIn(min = 240.dp),
                )
            } else {
                Surface(
                    color = if (dark) Color(0xFF0E1016) else Color(0xFFF8FAFC),
                    shape = RoundedCornerShape(10.dp),
                    modifier = Modifier.fillMaxWidth().weight(1f, fill = true).heightIn(min = 200.dp),
                ) {
                    when {
                        isBinaryFile && fullText.isEmpty() -> Box(Modifier.fillMaxSize().padding(18.dp), contentAlignment = Alignment.Center) {
                            Text("检测到二进制文件（${MobileFilesOps.formatByteSize(lastChunk?.size ?: 0L)}），跳过纯文本预览。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        !loading && lines.isEmpty() -> Box(Modifier.fillMaxSize().padding(18.dp), contentAlignment = Alignment.Center) {
                            Text("文件为空。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        else -> {
                            LazyColumn(modifier = Modifier.fillMaxSize().padding(vertical = 6.dp)) {
                                itemsIndexed(lines, key = { idx, _ -> idx }) { idx, rawLine ->
                                    val lineNo = idx + 1
                                    val inSel = rangeStart != null && rangeEnd != null && lineNo in rangeStart..rangeEnd
                                    val highlighted = remember(rawLine, lang, dark) { CodeSyntaxHighlighter.highlight(rawLine, lang, dark) }
                                    // Per-row scroll state prevents recycled LazyColumn rows from fighting one shared offset (AA2-0 P1-7).
                                    val rowScroll = rememberScrollState()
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
                                            text = highlighted.ifEmpty { AnnotatedString(" ") },
                                            fontFamily = FontFamily.Monospace,
                                            fontSize = 11.5.sp,
                                            lineHeight = 16.sp,
                                            softWrap = wrapLines,
                                            modifier = if (wrapLines) Modifier.weight(1f) else Modifier.weight(1f).horizontalScroll(rowScroll),
                                        )
                                    }
                                }
                                if (lastChunk?.eof == false) {
                                    item(key = "load-more-chunk") {
                                        Box(Modifier.fillMaxWidth().padding(8.dp), contentAlignment = Alignment.Center) {
                                            OutlinedButton(
                                                enabled = !loadingMore,
                                                onClick = {
                                                    val cur = lastChunk ?: return@OutlinedButton
                                                    val nextOffset = cur.offset + cur.length
                                                    loadingMore = true
                                                    errorMsg = null
                                                    scope.launch {
                                                        try {
                                                            runCatching {
                                                                MobileFilesOps.downloadTextChunk(
                                                                    rpc, profile, workspace.workspaceId, filePath,
                                                                    offset = nextOffset, version = cur.version,
                                                                )
                                                            }.onSuccess { more ->
                                                                if (more.isBinary) {
                                                                    // Preserve already-loaded text instead of blanking the viewer (AA2-0 P1-7).
                                                                    errorMsg = "后续分片包含二进制字节，已保留前序文本"
                                                                    lastChunk = cur.copy(eof = true)
                                                                } else {
                                                                    // Accumulate raw bytes & decode UTF-8 across chunk boundary (AA2-0 P1-7).
                                                                    val combined = withContext(Dispatchers.Default) {
                                                                        rawBytes + more.rawBytes
                                                                    }
                                                                    val (decoded, bin) = withContext(Dispatchers.Default) {
                                                                        MobileFilesOps.decodeUtf8Bytes(combined)
                                                                    }
                                                                    rawBytes = combined
                                                                    if (!bin) fullText = decoded
                                                                    lastChunk = more
                                                                }
                                                            }.onFailure { err ->
                                                                if (err is CancellationException) throw err
                                                                errorMsg = err.message ?: "加载后续内容失败"
                                                            }
                                                        } finally {
                                                            loadingMore = false
                                                        }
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
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                TextButton(enabled = !saving, onClick = onDismiss) { Text("关闭") }
                if (editMode) {
                    Button(
                        enabled = !saving && editDraft != fullText,
                        onClick = {
                            saving = true
                            errorMsg = null
                            noticeMsg = null
                            scope.launch {
                                try {
                                    runCatching {
                                        MobileFilesOps.saveFileCas(
                                            rpc = rpc,
                                            profile = profile,
                                            workspaceId = workspace.workspaceId,
                                            path = filePath,
                                            content = editDraft,
                                            expectedVersion = lastChunk?.version,
                                        )
                                    }.onSuccess { bytesWritten ->
                                        editMode = false
                                        noticeMsg = "CAS 保存成功 (${MobileFilesOps.formatByteSize(bytesWritten)})"
                                        reloadNonce += 1
                                    }.onFailure { err ->
                                        if (err is CancellationException) throw err
                                        errorMsg = err.message ?: "保存文件失败"
                                    }
                                } finally {
                                    saving = false
                                }
                            }
                        },
                    ) { Text(if (saving) "保存中…" else "CAS 保存") }
                } else {
                    Button(
                        enabled = !loading && !isBinaryFile && !sendingAsk,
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
                            try {
                                runCatching {
                                    MobileFilesOps.sendFileQuestionToAgent(
                                        rpc = rpc, profile = profile, workspace = workspace,
                                        filePath = filePath, startLine = rangeStart, endLine = rangeEnd,
                                        selectedLines = excerpt, question = question,
                                    )
                                }.onSuccess { (sid, title) ->
                                    showAskDialog = false
                                    onOpenChat(sid, title)
                                }.onFailure { err ->
                                    if (err is CancellationException) throw err
                                    errorMsg = err.message ?: "发送给 Agent 失败"
                                    showAskDialog = false
                                }
                            } finally {
                                sendingAsk = false
                            }
                        }
                    },
                ) { Text(if (sendingAsk) "发送中…" else "发送") }
            },
            dismissButton = { TextButton(enabled = !sendingAsk, onClick = { showAskDialog = false }) { Text("取消") } },
        )
    }
}
