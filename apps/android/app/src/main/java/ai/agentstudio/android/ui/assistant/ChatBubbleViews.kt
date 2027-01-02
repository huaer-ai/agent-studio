package ai.agentstudio.android.ui.assistant

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.CodeSyntaxHighlighter
import ai.agentstudio.android.util.MarkdownParser
import ai.agentstudio.android.util.MdBlock
import ai.agentstudio.android.util.StreamChatMessage
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.VolumeUp
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

private fun copyPlainText(context: Context, label: String, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText(label, text))
}

@Composable
fun RichMessageBubble(
    msg: StreamChatMessage,
    profile: ConsoleProfile? = null,
    rpc: StudioRpcClient? = null,
    sessionId: String = "",
    speakingKey: String? = null,
    onToggleSpeak: ((key: String, text: String) -> Unit)? = null,
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val isUser = msg.role == "user"
    val isTool = msg.role == "tool"
    val align = if (isUser) Alignment.End else Alignment.Start
    val container = when {
        isUser -> MaterialTheme.colorScheme.primaryContainer
        isTool -> if (msg.toolIsError) StudioColors.Danger.copy(alpha = 0.14f) else MaterialTheme.colorScheme.surfaceContainerHigh
        else -> MaterialTheme.colorScheme.surfaceContainer
    }
    val bubbleShape = RoundedCornerShape(
        topStart = 16.dp,
        topEnd = 16.dp,
        bottomStart = if (isUser) 16.dp else 4.dp,
        bottomEnd = if (isUser) 4.dp else 16.dp,
    )
    var copiedReply by remember(msg.seq, msg.text) { mutableStateOf(false) }
    LaunchedEffect(copiedReply) {
        if (copiedReply) {
            delay(1500L)
            copiedReply = false
        }
    }

    Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = align) {
        Surface(
            color = container,
            shape = bubbleShape,
            modifier = Modifier.widthIn(max = 340.dp).animateContentSize(),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (isTool) {
                    CollapsibleToolCard(
                        toolName = msg.toolName ?: "tool",
                        isError = msg.toolIsError,
                        output = msg.text,
                    )
                } else {
                    if (msg.reasoning.isNotBlank()) {
                        CollapsibleReasoningCard(reasoning = msg.reasoning, defaultExpanded = false)
                    }
                    if (msg.toolCalls.isNotEmpty()) {
                        Text(
                            text = "调用工具：${msg.toolCalls.joinToString(", ")}",
                            style = MaterialTheme.typography.labelSmall,
                            color = StudioColors.Accent,
                        )
                    }
                    if (msg.images.isNotEmpty()) {
                        if (profile != null && rpc != null && msg.seq > 0) {
                            HistoryImageStrip(profile, rpc, sessionId, msg.seq, msg.images)
                        } else {
                            Text("附图 ${msg.images.size} 张：${msg.images.joinToString(", ") { it.name }}", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                    if (msg.text.isNotBlank()) {
                        SelectionContainer {
                            MarkdownBody(text = msg.text)
                        }
                    }
                    if (msg.interrupted || (!isUser && msg.text.isNotBlank())) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            if (msg.interrupted) {
                                Text("已中止", style = MaterialTheme.typography.labelSmall, color = StudioColors.Warn)
                            } else {
                                Spacer(Modifier.width(1.dp))
                            }
                            if (!isUser && msg.text.isNotBlank()) {
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
                                    if (onToggleSpeak != null) {
                                        val ttsKey = "msg_${sessionId}_${msg.seq}_${msg.timestampMs}"
                                        val isSpeaking = speakingKey == ttsKey
                                        Row(
                                            modifier = Modifier.clip(RoundedCornerShape(6.dp))
                                                .clickable { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); onToggleSpeak(ttsKey, msg.text) }
                                                .padding(horizontal = 6.dp, vertical = 2.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                                        ) {
                                            Icon(if (isSpeaking) Icons.Default.Stop else Icons.AutoMirrored.Filled.VolumeUp, contentDescription = "朗读回复", tint = if (isSpeaking) StudioColors.Accent else MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(12.dp))
                                            Text(if (isSpeaking) "停止" else "朗读", style = MaterialTheme.typography.labelSmall, color = if (isSpeaking) StudioColors.Accent else MaterialTheme.colorScheme.onSurfaceVariant)
                                        }
                                    }
                                    Row(
                                        modifier = Modifier.clip(RoundedCornerShape(6.dp))
                                            .clickable { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); copyPlainText(context, "agent-reply", msg.text); copiedReply = true }
                                            .padding(horizontal = 6.dp, vertical = 2.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(3.dp),
                                    ) {
                                        Icon(if (copiedReply) Icons.Default.Check else Icons.Default.ContentCopy, contentDescription = "复制回复", tint = if (copiedReply) StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.size(12.dp))
                                        Text(if (copiedReply) "已复制" else "复制", style = MaterialTheme.typography.labelSmall, color = if (copiedReply) StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun StreamingDraftBubble(
    text: String,
    reasoning: String,
    toolCalls: List<String>,
) {
    val pulse = rememberInfiniteTransition(label = "stream-pulse")
    val dotAlpha by pulse.animateFloat(
        initialValue = 0.3f,
        targetValue = 1.0f,
        animationSpec = infiniteRepeatable(tween(700), RepeatMode.Reverse),
        label = "stream-dot",
    )

    Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = Alignment.Start) {
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainer,
            shape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp, bottomStart = 4.dp, bottomEnd = 16.dp),
            modifier = Modifier.widthIn(max = 340.dp),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Box(
                        Modifier
                            .size(8.dp)
                            .alpha(dotAlpha)
                            .clip(CircleShape)
                            .background(StudioColors.Accent),
                    )
                    Text(
                        "实时流式输出中…",
                        style = MaterialTheme.typography.labelSmall,
                        color = StudioColors.Accent,
                        fontWeight = FontWeight.Medium,
                    )
                }
                if (reasoning.isNotBlank()) {
                    CollapsibleReasoningCard(reasoning = reasoning, defaultExpanded = true)
                }
                if (toolCalls.isNotEmpty()) {
                    Text(
                        "执行工具：${toolCalls.joinToString(", ")}",
                        style = MaterialTheme.typography.labelSmall,
                        color = StudioColors.Accent,
                    )
                }
                if (text.isNotBlank()) {
                    MarkdownBody(text = text)
                }
            }
        }
    }
}

@Composable
private fun CollapsibleReasoningCard(reasoning: String, defaultExpanded: Boolean) {
    var expanded by remember(defaultExpanded) { mutableStateOf(defaultExpanded) }
    Surface(
        color = MaterialTheme.colorScheme.surfaceContainerHighest.copy(alpha = 0.6f),
        shape = RoundedCornerShape(8.dp),
        modifier = Modifier.fillMaxWidth().clickable { expanded = !expanded },
    ) {
        Column(Modifier.padding(horizontal = 10.dp, vertical = 6.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("思考过程", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.Medium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(if (expanded) "收起" else "展开", style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent)
            }
            AnimatedVisibility(
                visible = expanded,
                enter = expandVertically() + fadeIn(),
                exit = shrinkVertically() + fadeOut(),
            ) {
                Text(
                    text = reasoning.take(1800),
                    style = MaterialTheme.typography.bodySmall,
                    fontStyle = FontStyle.Italic,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun CollapsibleToolCard(toolName: String, isError: Boolean, output: String) {
    var expanded by remember { mutableStateOf(isError || output.length <= 160) }
    Column(
        modifier = Modifier.fillMaxWidth().clickable { expanded = !expanded },
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(
                text = if (isError) "工具报错 · $toolName" else "工具结果 · $toolName",
                style = MaterialTheme.typography.labelSmall,
                fontWeight = FontWeight.SemiBold,
                color = if (isError) StudioColors.Danger else StudioColors.Ok,
            )
            Text(if (expanded) "收起" else "展开", style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent)
        }
        AnimatedVisibility(
            visible = expanded && output.isNotBlank(),
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            SelectionContainer {
                Text(
                    text = output.take(1200),
                    fontFamily = FontFamily.Monospace,
                    fontSize = 11.sp,
                    lineHeight = 16.sp,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}

@Composable
private fun MarkdownBody(text: String) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val dark = isSystemInDarkTheme()
    val blocks = remember(text) { MarkdownParser.parseBlocks(text) }
    val inlineBg = if (dark) Color(0xFF1F2937) else Color(0xFFE2E8F0)
    val inlineFg = if (dark) Color(0xFF93C5FD) else Color(0xFF1D4ED8)

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        for (block in blocks) {
            when (block) {
                is MdBlock.Heading -> {
                    Text(
                        text = block.text,
                        style = if (block.level <= 2) MaterialTheme.typography.titleSmall else MaterialTheme.typography.bodyMedium,
                        fontWeight = FontWeight.Bold,
                    )
                }
                is MdBlock.Quote -> {
                    Row(Modifier.fillMaxWidth()) {
                        Box(Modifier.width(3.dp).heightIn(min = 18.dp).background(StudioColors.Accent))
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = MarkdownParser.formatInline(block.text, inlineBg, inlineFg),
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                is MdBlock.Bullet -> {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text("•", fontWeight = FontWeight.Bold, color = StudioColors.Accent)
                        Text(
                            text = MarkdownParser.formatInline(block.text, inlineBg, inlineFg),
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                is MdBlock.CodeBlock -> {
                    var copied by remember(block.code) { mutableStateOf(false) }
                    LaunchedEffect(copied) {
                        if (copied) {
                            delay(1500L)
                            copied = false
                        }
                    }
                    Surface(
                        color = Color(0xFF0D1117),
                        shape = RoundedCornerShape(8.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = block.language.ifBlank { "code" },
                                    fontSize = 10.sp,
                                    fontFamily = FontFamily.Monospace,
                                    color = Color(0xFF94A3B8),
                                )
                                Text(
                                    text = if (copied) "已复制" else "复制",
                                    fontSize = 11.sp,
                                    color = if (copied) StudioColors.Ok else Color(0xFF60A5FA),
                                    modifier = Modifier.clickable {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        copyPlainText(context, "code-block", block.code)
                                        copied = true
                                    },
                                )
                            }
                            val highlighted = remember(block.code, block.language) { CodeSyntaxHighlighter.highlight(block.code, block.language, dark = true) }
                            Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                                Text(text = highlighted, color = Color(0xFFE2E8F0), fontFamily = FontFamily.Monospace, fontSize = 11.sp, lineHeight = 16.sp)
                            }
                        }
                    }
                }
                is MdBlock.TaskItem -> {
                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(
                            text = if (block.checked) "☑" else "☐",
                            color = if (block.checked) StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant,
                            fontWeight = FontWeight.Bold,
                        )
                        Text(
                            text = MarkdownParser.formatInline(block.text, inlineBg, inlineFg),
                            style = MaterialTheme.typography.bodyMedium,
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
                is MdBlock.Divider -> {
                    HorizontalDivider(modifier = Modifier.padding(vertical = 2.dp))
                }
                is MdBlock.Table -> {
                    val colCount = maxOf(block.headers.size, block.rows.maxOfOrNull { it.size } ?: 0)
                    val colWidths = remember(block.headers, block.rows) {
                        List(colCount) { col ->
                            val headerLen = block.headers.getOrNull(col)?.length ?: 0
                            val maxRowLen = block.rows.maxOfOrNull { it.getOrNull(col)?.length ?: 0 } ?: 0
                            (maxOf(headerLen, maxRowLen).coerceIn(4, 24) * 8 + 18).dp
                        }
                    }
                    Surface(
                        color = MaterialTheme.colorScheme.surfaceContainerLowest,
                        shape = RoundedCornerShape(8.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.horizontalScroll(rememberScrollState()).padding(8.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                for (c in 0 until colCount) {
                                    Text(
                                        text = block.headers.getOrNull(c).orEmpty(),
                                        style = MaterialTheme.typography.labelSmall,
                                        fontWeight = FontWeight.Bold,
                                        modifier = Modifier.width(colWidths[c]),
                                    )
                                }
                            }
                            HorizontalDivider()
                            for (row in block.rows) {
                                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                    for (c in 0 until colCount) {
                                        Text(
                                            text = row.getOrNull(c).orEmpty(),
                                            style = MaterialTheme.typography.bodySmall,
                                            modifier = Modifier.width(colWidths[c]),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }
                is MdBlock.Paragraph -> {
                    Text(
                        text = MarkdownParser.formatInline(block.text, inlineBg, inlineFg),
                        style = MaterialTheme.typography.bodyMedium,
                    )
                }
            }
        }
    }
}
