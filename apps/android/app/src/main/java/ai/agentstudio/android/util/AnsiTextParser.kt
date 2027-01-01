package ai.agentstudio.android.util

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration

/**
 * Converts terminal ANSI SGR color codes (16-color, 256-color, and 24-bit truecolor) into Compose
 * AnnotatedString spans while respecting clear-screen (`CSI 2J`/`3J`) and carriage-return progress lines (`\r`).
 */
object AnsiTextParser {
    private val OSC_RE = Regex("\u001B\\][^\\u0007\\u001B]*(?:\\u0007|\u001B\\\\)")
    private val CSI_RE = Regex("\u001B\\[([0-9;?]*)([A-Za-z])")
    private val CLEAR_SCREEN_RE = Regex("\u001B\\[[23]J")

    private val COLOR_MAP = mapOf(
        30 to Color(0xFF475569),
        31 to Color(0xFFF87171),
        32 to Color(0xFF4ADE80),
        33 to Color(0xFFFBBF24),
        34 to Color(0xFF60A5FA),
        35 to Color(0xFFC084FC),
        36 to Color(0xFF22D3EE),
        37 to Color(0xFFE2E8F0),
        90 to Color(0xFF94A3B8),
        91 to Color(0xFFFCA5A5),
        92 to Color(0xFF86EFAC),
        93 to Color(0xFFFDE68A),
        94 to Color(0xFF93C5FD),
        95 to Color(0xFFD8B4FE),
        96 to Color(0xFF67E8F9),
        97 to Color(0xFFFFFFFF),
    )

    private fun color256(n: Int): Color? = when {
        n in 0..7 -> COLOR_MAP[30 + n]
        n in 8..15 -> COLOR_MAP[90 + (n - 8)]
        n in 16..231 -> {
            val idx = n - 16
            val r = (idx / 36) * 51
            val g = ((idx % 36) / 6) * 51
            val b = (idx % 6) * 51
            Color(r, g, b)
        }
        n in 232..255 -> {
            val v = (8 + (n - 232) * 10).coerceIn(0, 255)
            Color(v, v, v)
        }
        else -> null
    }

    fun toAnnotatedString(raw: String, defaultColor: Color): AnnotatedString {
        if (raw.isEmpty()) return AnnotatedString("")
        val afterClear = CLEAR_SCREEN_RE.findAll(raw).lastOrNull()?.let { raw.substring(it.range.last + 1) } ?: raw
        val clean = OSC_RE.replace(afterClear, "").replace("\r\n", "\n")

        val lines = mutableListOf(mutableListOf<Pair<String, SpanStyle?>>())
        var fg: Color = defaultColor
        var bold = false
        var underline = false

        fun currentStyle(): SpanStyle? =
            if (fg != defaultColor || bold || underline) {
                SpanStyle(
                    color = fg,
                    fontWeight = if (bold) FontWeight.Bold else null,
                    textDecoration = if (underline) TextDecoration.Underline else null,
                )
            } else {
                null
            }

        fun emitText(segment: String) {
            if (segment.isEmpty()) return
            val style = currentStyle()
            var start = 0
            for (idx in segment.indices) {
                when (segment[idx]) {
                    '\n' -> {
                        if (idx > start) lines.last().add(segment.substring(start, idx) to style)
                        lines.add(mutableListOf())
                        start = idx + 1
                    }
                    '\r' -> {
                        // Carriage return overwrites current line while preserving active SGR color/style state.
                        lines.last().clear()
                        start = idx + 1
                    }
                }
            }
            if (start < segment.length) {
                lines.last().add(segment.substring(start) to style)
            }
        }

        var cursor = 0
        for (m in CSI_RE.findAll(clean)) {
            if (m.range.first > cursor) {
                emitText(clean.substring(cursor, m.range.first))
            }
            val params = m.groupValues[1]
            val cmd = m.groupValues[2]
            if (cmd == "m") {
                val codes = if (params.isEmpty()) listOf(0) else params.split(';').mapNotNull { it.toIntOrNull() }
                var i = 0
                while (i < codes.size) {
                    val code = codes[i]
                    when {
                        code == 0 -> { fg = defaultColor; bold = false; underline = false }
                        code == 1 -> bold = true
                        code == 4 -> underline = true
                        code == 22 -> bold = false
                        code == 24 -> underline = false
                        code == 39 -> fg = defaultColor
                        (code == 38 || code == 48) && i + 2 < codes.size && codes[i + 1] == 5 -> {
                            if (code == 38) color256(codes[i + 2])?.let { fg = it }
                            i += 2
                        }
                        (code == 38 || code == 48) && i + 4 < codes.size && codes[i + 1] == 2 -> {
                            if (code == 38) {
                                fg = Color(
                                    codes[i + 2].coerceIn(0, 255),
                                    codes[i + 3].coerceIn(0, 255),
                                    codes[i + 4].coerceIn(0, 255),
                                )
                            }
                            i += 4
                        }
                        COLOR_MAP.containsKey(code) -> fg = COLOR_MAP.getValue(code)
                    }
                    i += 1
                }
            }
            cursor = m.range.last + 1
        }
        if (cursor < clean.length) {
            emitText(clean.substring(cursor))
        }

        return buildAnnotatedString {
            lines.forEachIndexed { lineIdx, spans ->
                if (lineIdx > 0) append('\n')
                for ((text, style) in spans) {
                    val s = length
                    append(text)
                    if (style != null) addStyle(style, s, length)
                }
            }
        }
    }
}
