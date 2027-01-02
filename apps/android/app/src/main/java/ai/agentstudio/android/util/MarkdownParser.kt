package ai.agentstudio.android.util

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle

sealed class MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock()
    data class CodeBlock(val language: String, val code: String) : MdBlock()
    data class Bullet(val text: String) : MdBlock()
    data class TaskItem(val checked: Boolean, val text: String) : MdBlock()
    data class Quote(val text: String) : MdBlock()
    data class Table(val headers: List<String>, val rows: List<List<String>>) : MdBlock()
    data object Divider : MdBlock()
    data class Paragraph(val text: String) : MdBlock()
}

/**
 * Lightweight native Markdown block & inline parser for mobile chat bubbles.
 * Pre-compiles regexes once and supports headings, fenced code, tables, task lists,
 * bullets, quotes, horizontal rules, links, strikethrough, bold, italic, and inline code.
 */
object MarkdownParser {
    private val HEADING_RE = Regex("^(#{1,6})\\s+(.+)$")
    private val TASK_RE = Regex("^(?:[-*+])\\s+\\[([ xX])]\\s+(.+)$")
    private val BULLET_RE = Regex("^(?:[-*+]|\\d+\\.)\\s+(.+)$")
    private val HR_RE = Regex("^(?:---+|\\*\\*\\*+|___+)\\s*$")
    private val TABLE_SEP_RE = Regex("^\\|?(?:\\s*:?-+:?\\s*\\|)+\\s*:?-+:?\\s*\\|?$")
    private val INLINE_TOKEN_RE = Regex(
        "(`[^`\\n]+`|\\[[^\\]\\n]+]\\([^)\\s]+\\)|https?://[^\\s<>()]+|~~[^~\\n]+~~|\\*\\*[^*\\n]+\\*\\*|\\*[^*\\n]+\\*)",
    )
    private val LINK_RE = Regex("^\\[([^\\]]+)]\\(([^)\\s]+)\\)$")

    private fun parseTableCells(line: String): List<String> =
        line.trim().removePrefix("|").removeSuffix("|").split('|').map { it.trim() }

    fun parseBlocks(raw: String): List<MdBlock> {
        if (raw.isBlank()) return emptyList()
        val lines = raw.replace("\r\n", "\n").split('\n')
        val out = ArrayList<MdBlock>()
        val para = StringBuilder()

        fun flushPara() {
            val text = para.toString().trim()
            if (text.isNotEmpty()) out.add(MdBlock.Paragraph(text))
            para.clear()
        }

        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            val trimmed = line.trimStart()

            if (trimmed.startsWith("```")) {
                flushPara()
                val lang = trimmed.removePrefix("```").trim().take(24)
                val codeLines = ArrayList<String>()
                i += 1
                while (i < lines.size && !lines[i].trimStart().startsWith("```")) {
                    codeLines.add(lines[i])
                    i += 1
                }
                if (i < lines.size) i += 1
                out.add(MdBlock.CodeBlock(lang, codeLines.joinToString("\n")))
                continue
            }

            if (trimmed.isEmpty()) {
                flushPara()
                i += 1
                continue
            }

            if (HR_RE.matches(trimmed)) {
                flushPara()
                out.add(MdBlock.Divider)
                i += 1
                continue
            }

            if (trimmed.contains('|') && i + 1 < lines.size && TABLE_SEP_RE.matches(lines[i + 1].trim())) {
                flushPara()
                val headers = parseTableCells(trimmed)
                val rows = ArrayList<List<String>>()
                i += 2
                while (i < lines.size && lines[i].trim().contains('|') && lines[i].trim().isNotEmpty()) {
                    rows.add(parseTableCells(lines[i]))
                    i += 1
                }
                out.add(MdBlock.Table(headers, rows))
                continue
            }

            val headingMatch = HEADING_RE.find(trimmed)
            if (headingMatch != null) {
                flushPara()
                out.add(MdBlock.Heading(headingMatch.groupValues[1].length, headingMatch.groupValues[2].trim()))
                i += 1
                continue
            }

            if (trimmed.startsWith("> ")) {
                flushPara()
                out.add(MdBlock.Quote(trimmed.removePrefix("> ").trim()))
                i += 1
                continue
            }

            val taskMatch = TASK_RE.find(trimmed)
            if (taskMatch != null) {
                flushPara()
                out.add(MdBlock.TaskItem(taskMatch.groupValues[1].equals("x", ignoreCase = true), taskMatch.groupValues[2].trim()))
                i += 1
                continue
            }

            val bulletMatch = BULLET_RE.find(trimmed)
            if (bulletMatch != null) {
                flushPara()
                out.add(MdBlock.Bullet(bulletMatch.groupValues[1].trim()))
                i += 1
                continue
            }

            if (para.isNotEmpty()) para.append('\n')
            para.append(line)
            i += 1
        }
        flushPara()
        return out
    }

    fun formatInline(text: String, codeBg: Color, codeFg: Color): AnnotatedString = buildAnnotatedString {
        var cursor = 0
        for (match in INLINE_TOKEN_RE.findAll(text)) {
            if (match.range.first > cursor) {
                append(text.substring(cursor, match.range.first))
            }
            val token = match.value
            val linkMatch = LINK_RE.matchEntire(token)
            val linkStyles = TextLinkStyles(style = SpanStyle(color = codeFg, textDecoration = TextDecoration.Underline))
            when {
                linkMatch != null -> {
                    val label = linkMatch.groupValues[1]
                    val rawUrl = linkMatch.groupValues[2]
                    if (MobileWireOps.isSafeHttpUrl(rawUrl)) {
                        withLink(LinkAnnotation.Url(url = rawUrl, styles = linkStyles)) {
                            append(label)
                        }
                    } else {
                        append(label)
                    }
                }
                token.startsWith("http://", ignoreCase = true) || token.startsWith("https://", ignoreCase = true) -> {
                    val trimmedUrl = token.trimEnd('.', ',', ';', ':', '!', '?')
                    val suffix = token.substring(trimmedUrl.length)
                    if (MobileWireOps.isSafeHttpUrl(trimmedUrl)) {
                        withLink(LinkAnnotation.Url(url = trimmedUrl, styles = linkStyles)) {
                            append(trimmedUrl)
                        }
                    } else {
                        append(trimmedUrl)
                    }
                    if (suffix.isNotEmpty()) append(suffix)
                }
                token.startsWith("`") && token.endsWith("`") && token.length >= 2 -> {
                    withStyle(SpanStyle(fontFamily = FontFamily.Monospace, background = codeBg, color = codeFg)) {
                        append(" ${token.substring(1, token.length - 1)} ")
                    }
                }
                token.startsWith("~~") && token.endsWith("~~") && token.length >= 4 -> {
                    withStyle(SpanStyle(textDecoration = TextDecoration.LineThrough)) {
                        append(token.substring(2, token.length - 2))
                    }
                }
                token.startsWith("**") && token.endsWith("**") && token.length >= 4 -> {
                    withStyle(SpanStyle(fontWeight = FontWeight.SemiBold)) {
                        append(token.substring(2, token.length - 2))
                    }
                }
                token.startsWith("*") && token.endsWith("*") && token.length >= 2 -> {
                    withStyle(SpanStyle(fontStyle = FontStyle.Italic)) {
                        append(token.substring(1, token.length - 1))
                    }
                }
                else -> append(token)
            }
            cursor = match.range.last + 1
        }
        if (cursor < text.length) {
            append(text.substring(cursor))
        }
    }
}
