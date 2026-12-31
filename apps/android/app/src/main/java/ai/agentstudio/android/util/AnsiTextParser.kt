package ai.agentstudio.android.util

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight

/**
 * Converts terminal ANSI SGR color codes into Compose AnnotatedString spans
 * while stripping OSC titles and cursor control sequences for clean mobile display.
 */
object AnsiTextParser {
    private val OSC_RE = Regex("\u001B\\][^\\u0007\\u001B]*(?:\\u0007|\u001B\\\\)")
    private val CSI_RE = Regex("\u001B\\[([0-9;?]*)([A-Za-z])")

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

    fun toAnnotatedString(raw: String, defaultColor: Color): AnnotatedString {
        if (raw.isEmpty()) return AnnotatedString("")
        val cleanOsc = OSC_RE.replace(raw, "").replace("\r\n", "\n").replace("\r", "")
        return buildAnnotatedString {
            var cursor = 0
            var fg: Color = defaultColor
            var bold = false

            fun appendStyled(segment: String) {
                if (segment.isEmpty()) return
                val start = length
                append(segment)
                if (fg != defaultColor || bold) {
                    addStyle(
                        SpanStyle(
                            color = fg,
                            fontWeight = if (bold) FontWeight.Bold else null,
                        ),
                        start,
                        length,
                    )
                }
            }

            for (m in CSI_RE.findAll(cleanOsc)) {
                if (m.range.first > cursor) {
                    appendStyled(cleanOsc.substring(cursor, m.range.first))
                }
                val params = m.groupValues[1]
                val cmd = m.groupValues[2]
                if (cmd == "m") {
                    val codes = if (params.isEmpty()) listOf(0) else params.split(';').mapNotNull { it.toIntOrNull() }
                    for (code in codes) {
                        when {
                            code == 0 -> { fg = defaultColor; bold = false }
                            code == 1 -> bold = true
                            code == 22 -> bold = false
                            code == 39 -> fg = defaultColor
                            COLOR_MAP.containsKey(code) -> fg = COLOR_MAP.getValue(code)
                        }
                    }
                }
                cursor = m.range.last + 1
            }
            if (cursor < cleanOsc.length) {
                appendStyled(cleanOsc.substring(cursor))
            }
        }
    }
}
