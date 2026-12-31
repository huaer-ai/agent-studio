package ai.agentstudio.android.util

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle

sealed class MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock()
    data class CodeBlock(val language: String, val code: String) : MdBlock()
    data class Bullet(val text: String) : MdBlock()
    data class Quote(val text: String) : MdBlock()
    data class Paragraph(val text: String) : MdBlock()
}

/**
 * Lightweight native Markdown block & inline parser for mobile chat bubbles.
 * Supports fenced code blocks, headings, bullets, blockquotes, bold, italic, and inline code.
 */
object MarkdownParser {
    private val INLINE_TOKEN_RE = Regex("(`[^`\\n]+`|\\*\\*[^*\\n]+\\*\\*|\\*[^*\\n]+\\*)")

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

            val headingMatch = Regex("^(#{1,4})\\s+(.+)$").find(trimmed)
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

            val bulletMatch = Regex("^(?:[-*+]|\\d+\\.)\\s+(.+)$").find(trimmed)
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
            when {
                token.startsWith("`") && token.endsWith("`") && token.length >= 2 -> {
                    withStyle(
                        SpanStyle(
                            fontFamily = FontFamily.Monospace,
                            background = codeBg,
                            color = codeFg,
                        ),
                    ) {
                        append(" ${token.substring(1, token.length - 1)} ")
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
