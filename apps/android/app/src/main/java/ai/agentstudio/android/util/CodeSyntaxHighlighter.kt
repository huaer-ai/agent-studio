package ai.agentstudio.android.util

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight

data class SyntaxSpan(
    val start: Int,
    val end: Int,
    val kind: String,
)

/**
 * Lightweight, zero-dependency multi-language syntax highlighter for mobile chat code blocks.
 * Uses unrolled non-backtracking string regexes (zero StackOverflowError on multi-KB strings),
 * skips plaintext blocks, supports JSONC comments, and caps highlighting at 12,000 chars for 60fps.
 */
object CodeSyntaxHighlighter {
    private const val MAX_HIGHLIGHT_CHARS = 12_000

    private val COMMON_KEYWORDS = setOf(
        "if", "else", "for", "while", "do", "switch", "case", "when", "match",
        "return", "break", "continue", "try", "catch", "finally", "throw", "throws",
        "import", "export", "from", "as", "package", "module", "default",
        "class", "interface", "struct", "enum", "object", "trait", "impl", "type",
        "fun", "fn", "def", "function", "async", "await", "suspend", "yield",
        "val", "var", "let", "const", "mut", "pub", "public", "private", "protected",
        "internal", "static", "final", "override", "open", "abstract", "sealed", "data",
        "new", "this", "super", "self", "true", "false", "null", "nil", "None", "True", "False",
        "in", "is", "not", "and", "or", "with", "defer", "go", "chan", "select", "func", "range",
        "elif", "lambda", "pass", "raise", "except", "global", "nonlocal", "extends",
        "implements", "typeof", "instanceof", "void", "echo", "fi", "then", "done", "esac",
    )

    // Unrolled string patterns prevent java.util.regex alternation recursion StackOverflowError.
    private const val STR_PATTERN =
        """"[^"\\]*(?:\\.[^"\\]*)*"|'[^'\\]*(?:\\.[^'\\]*)*'|`[^`\\]*(?:\\.[^`\\]*)*`"""

    private val GENERAL_TOKEN_RE = Regex(
        """(//[^\n]*|/\*[^*]*(?:\*(?!/)[^*]*)*\*/)|($STR_PATTERN)|(@[A-Za-z_][A-Za-z0-9_]*)|(\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)""",
    )

    private val HASH_TOKEN_RE = Regex(
        """(#[^\n]*)|($STR_PATTERN)|(@[A-Za-z_][A-Za-z0-9_]*)|(\b0x[0-9a-fA-F_]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_][A-Za-z0-9_]*\b)""",
    )

    private val JSON_TOKEN_RE = Regex(
        """(//[^\n]*|/\*[^*]*(?:\*(?!/)[^*]*)*\*/)|("[^"\\]*(?:\\.[^"\\]*)*")(\s*:)?|(\b(?:true|false|null)\b)|(-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)""",
    )

    private val HASH_COMMENT_LANGS = setOf("py", "python", "sh", "bash", "zsh", "shell", "yaml", "yml", "toml", "rb", "ruby", "dockerfile")
    private val PLAINTEXT_LANGS = setOf("text", "txt", "plain", "plaintext", "md", "markdown", "log", "output")

    fun normalizeLang(language: String): String =
        language.trim().lowercase().substringBefore(' ').substringBefore(':').ifBlank { "text" }

    fun tokenize(code: String, language: String): List<SyntaxSpan> {
        if (code.isEmpty()) return emptyList()
        val lang = normalizeLang(language)
        if (lang in PLAINTEXT_LANGS) return emptyList()
        val slice = if (code.length > MAX_HIGHLIGHT_CHARS) code.substring(0, MAX_HIGHLIGHT_CHARS) else code
        return when (lang) {
            "diff", "patch" -> tokenizeDiff(slice)
            "json", "jsonc" -> tokenizeJson(slice)
            else -> tokenizeGeneral(slice, hashComments = lang in HASH_COMMENT_LANGS)
        }
    }

    fun highlight(code: String, language: String, dark: Boolean = true): AnnotatedString {
        if (code.isEmpty()) return AnnotatedString("")
        val spans = tokenize(code, language)
        if (spans.isEmpty()) return AnnotatedString(code)
        return buildAnnotatedString {
            append(code)
            for (span in spans) {
                if (span.start < 0 || span.end <= span.start || span.end > code.length) continue
                val style = styleFor(span.kind, dark) ?: continue
                addStyle(style, span.start, span.end)
            }
        }
    }

    private fun tokenizeDiff(text: String): List<SyntaxSpan> {
        val out = ArrayList<SyntaxSpan>()
        var idx = 0
        while (idx < text.length) {
            val nl = text.indexOf('\n', idx)
            val end = if (nl == -1) text.length else nl
            val line = text.substring(idx, end)
            val kind = when {
                line.startsWith("@@") -> "diff_hunk"
                line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff --git") -> "comment"
                line.startsWith("+") -> "diff_add"
                line.startsWith("-") -> "diff_del"
                else -> null
            }
            if (kind != null && end > idx) out += SyntaxSpan(idx, end, kind)
            if (nl == -1) break
            idx = nl + 1
        }
        return out
    }

    private fun tokenizeJson(text: String): List<SyntaxSpan> {
        val out = ArrayList<SyntaxSpan>()
        for (m in JSON_TOKEN_RE.findAll(text)) {
            val commentGroup = m.groups[1]
            val strGroup = m.groups[2]
            val colonGroup = m.groups[3]
            val boolGroup = m.groups[4]
            val numGroup = m.groups[5]
            when {
                commentGroup != null -> out += SyntaxSpan(commentGroup.range.first, commentGroup.range.last + 1, "comment")
                strGroup != null && colonGroup != null -> out += SyntaxSpan(strGroup.range.first, strGroup.range.last + 1, "key")
                strGroup != null -> out += SyntaxSpan(strGroup.range.first, strGroup.range.last + 1, "string")
                boolGroup != null -> out += SyntaxSpan(boolGroup.range.first, boolGroup.range.last + 1, "keyword")
                numGroup != null -> out += SyntaxSpan(numGroup.range.first, numGroup.range.last + 1, "number")
            }
        }
        return out
    }

    private fun tokenizeGeneral(text: String, hashComments: Boolean): List<SyntaxSpan> {
        val out = ArrayList<SyntaxSpan>()
        val re = if (hashComments) HASH_TOKEN_RE else GENERAL_TOKEN_RE
        for (m in re.findAll(text)) {
            val start = m.range.first
            val end = m.range.last + 1
            when {
                m.groups[1] != null -> out += SyntaxSpan(start, end, "comment")
                m.groups[2] != null -> out += SyntaxSpan(start, end, "string")
                m.groups[3] != null -> out += SyntaxSpan(start, end, "annotation")
                m.groups[4] != null -> out += SyntaxSpan(start, end, "number")
                m.groups[5] != null -> {
                    val word = m.value
                    when {
                        word in COMMON_KEYWORDS -> out += SyntaxSpan(start, end, "keyword")
                        word.length >= 2 && word[0].isUpperCase() && word.any { it.isLowerCase() } ->
                            out += SyntaxSpan(start, end, "type")
                    }
                }
            }
        }
        return out
    }

    private fun styleFor(kind: String, dark: Boolean): SpanStyle? = when (kind) {
        "keyword" -> SpanStyle(color = if (dark) Color(0xFFFF7B72) else Color(0xFFCF222E), fontWeight = FontWeight.Medium)
        "string" -> SpanStyle(color = if (dark) Color(0xFFA5D6FF) else Color(0xFF0A3069))
        "comment" -> SpanStyle(color = if (dark) Color(0xFF8B949E) else Color(0xFF6E7781))
        "number" -> SpanStyle(color = if (dark) Color(0xFF79C0FF) else Color(0xFF0550AE))
        "type" -> SpanStyle(color = if (dark) Color(0xFFFFA657) else Color(0xFF953800))
        "annotation" -> SpanStyle(color = if (dark) Color(0xFFD2A8FF) else Color(0xFF8250DF))
        "key" -> SpanStyle(color = if (dark) Color(0xFF7EE787) else Color(0xFF116329))
        "diff_add" -> SpanStyle(color = if (dark) Color(0xFF7EE787) else Color(0xFF116329))
        "diff_del" -> SpanStyle(color = if (dark) Color(0xFFFFA198) else Color(0xFFCF222E))
        "diff_hunk" -> SpanStyle(color = if (dark) Color(0xFF79C0FF) else Color(0xFF0550AE), fontWeight = FontWeight.SemiBold)
        else -> null
    }
}
