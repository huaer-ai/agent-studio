package ai.agentstudio.android.ui.assistant

import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MarkdownParser
import ai.agentstudio.android.util.MdBlock
import ai.agentstudio.android.util.StreamChatMessage
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun RichMessageBubble(msg: StreamChatMessage) {
    val isUser = msg.role == "user"
    val isTool = msg.role == "tool"
    val align = if (isUser) Alignment.End else Alignment.Start
    val container = when {
        isUser -> MaterialTheme.colorScheme.primaryContainer
        isTool -> if (msg.toolIsError) StudioColors.Danger.copy(alpha = 0.14f) else MaterialTheme.colorScheme.surfaceContainerHigh
        else -> MaterialTheme.colorScheme.surfaceContainer
    }

    Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = align) {
        Surface(
            color = container,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.widthIn(max = 336.dp),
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
                        Text(
                            text = "附图 ${msg.images.size} 张：${msg.images.joinToString(", ") { it.name }}",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                    if (msg.text.isNotBlank()) {
                        MarkdownBody(text = msg.text)
                    }
                    if (msg.interrupted) {
                        Text("已中止", style = MaterialTheme.typography.labelSmall, color = StudioColors.Warn)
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
    Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = Alignment.Start) {
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainer,
            shape = RoundedCornerShape(14.dp),
            modifier = Modifier.widthIn(max = 336.dp),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 1.8.dp)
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
            if (expanded) {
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
        if (expanded && output.isNotBlank()) {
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

@Composable
private fun MarkdownBody(text: String) {
    val dark = isSystemInDarkTheme()
    val clipboard = LocalClipboardManager.current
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
                                    color = Color(0xFF60A5FA),
                                    modifier = Modifier.clickable {
                                        clipboard.setText(AnnotatedString(block.code))
                                        copied = true
                                    },
                                )
                            }
                            Box(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState())) {
                                Text(
                                    text = block.code,
                                    color = Color(0xFFE2E8F0),
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = 11.sp,
                                    lineHeight = 16.sp,
                                )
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
