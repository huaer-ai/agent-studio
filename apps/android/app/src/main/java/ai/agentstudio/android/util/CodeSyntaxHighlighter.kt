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
 * Zero-dependency, single-pass O(N) iterative multi-language syntax highlighter for mobile code blocks.
 * Never uses recursive regexes (guaranteed zero StackOverflowError on arbitrarily escaped strings),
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

    private val JSON_KEYWORDS = setOf("true", "false", "null")
    private val HASH_COMMENT_LANGS = setOf("py", "python", "sh", "bash", "zsh", "shell", "yaml", "yml", "toml", "rb", "ruby", "dockerfile")
    private val PLAINTEXT_LANGS = setOf("text", "txt", "plain", "plaintext", "md", "markdown", "log", "output")

    fun normalizeLang(language: String): String =
        language.trim().lowercase().substringBefore(' ').substringBefore(':').ifBlank { "text" }

    fun langForFilename(fileName: String): String {
        val base = fileName.substringAfterLast('/').lowercase()
        if (base == "dockerfile" || base.startsWith("dockerfile.")) return "dockerfile"
        if (base == "makefile") return "sh"
        return when (base.substringAfterLast('.', "")) {
            "kt", "kts" -> "kotlin"
            "java" -> "java"
            "ts", "tsx", "mts", "cts" -> "ts"
            "js", "jsx", "mjs", "cjs" -> "js"
            "py" -> "python"
            "go" -> "go"
            "rs" -> "rust"
            "json" -> "json"
            "jsonc" -> "jsonc"
            "yml", "yaml" -> "yaml"
            "toml" -> "toml"
            "sh", "bash", "zsh" -> "sh"
            "rb" -> "ruby"
            "diff", "patch" -> "diff"
            "xml", "html", "css", "scss", "sql", "c", "h", "cpp", "hpp", "swift", "dart" -> "code"
            else -> "text"
        }
    }

    fun tokenize(code: String, language: String): List<SyntaxSpan> {
        if (code.isEmpty()) return emptyList()
        val lang = normalizeLang(language)
        if (lang in PLAINTEXT_LANGS) return emptyList()
        val slice = if (code.length > MAX_HIGHLIGHT_CHARS) {
            val endIdx = if (Character.isHighSurrogate(code[MAX_HIGHLIGHT_CHARS - 1])) MAX_HIGHLIGHT_CHARS - 1 else MAX_HIGHLIGHT_CHARS
            code.substring(0, endIdx)
        } else code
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

    private fun scanQuoted(text: String, start: Int, quote: Char): Int {
        var i = start + 1
        val n = text.length
        val allowMultiline = quote == '`'
        while (i < n) {
            val c = text[i]
            if (c == '\\') {
                i += 2
            } else if (c == quote) {
                return i + 1
            } else if (!allowMultiline && c == '\n') {
                // Single-line quotes (and Rust lifetimes like `'static` / `'a`) never bleed past newline.
                return if (quote == '\'') start + 1 else i
            } else {
                i += 1
            }
        }
        return if (quote == '\'') start + 1 else n
    }

    private fun scanLineComment(text: String, start: Int): Int {
        val nl = text.indexOf('\n', start)
        return if (nl == -1) text.length else nl
    }

    private fun scanBlockComment(text: String, start: Int): Int {
        val close = text.indexOf("*/", start + 2)
        return if (close == -1) text.length else close + 2
    }

    private fun scanNumber(text: String, start: Int, allowExp: Boolean): Int {
        var i = start
        val n = text.length
        if (i < n && text[i] == '-') i += 1
        if (i + 1 < n && text[i] == '0' && (text[i + 1] == 'x' || text[i + 1] == 'X')) {
            i += 2
            while (i < n && (text[i].isDigit() || text[i] in 'a'..'f' || text[i] in 'A'..'F' || text[i] == '_')) i += 1
            return i
        }
        while (i < n && text[i].isDigit()) i += 1
        if (i + 1 < n && text[i] == '.' && text[i + 1].isDigit()) {
            i += 2
            while (i < n && text[i].isDigit()) i += 1
        }
        if (allowExp && i < n && (text[i] == 'e' || text[i] == 'E')) {
            var j = i + 1
            if (j < n && (text[j] == '+' || text[j] == '-')) j += 1
            if (j < n && text[j].isDigit()) {
                i = j + 1
                while (i < n && text[i].isDigit()) i += 1
            }
        }
        return i
    }

    private fun isIdentStart(c: Char): Boolean = c == '_' || c in 'a'..'z' || c in 'A'..'Z'
    private fun isIdentPart(c: Char): Boolean = isIdentStart(c) || c in '0'..'9'

    private fun tokenizeJson(text: String): List<SyntaxSpan> {
        val out = ArrayList<SyntaxSpan>()
        val n = text.length
        var i = 0
        while (i < n) {
            val c = text[i]
            when {
                c == '/' && i + 1 < n && text[i + 1] == '/' -> {
                    val end = scanLineComment(text, i)
                    out += SyntaxSpan(i, end, "comment")
                    i = end
                }
                c == '/' && i + 1 < n && text[i + 1] == '*' -> {
                    val end = scanBlockComment(text, i)
                    out += SyntaxSpan(i, end, "comment")
                    i = end
                }
                c == '"' -> {
                    val end = scanQuoted(text, i, '"')
                    var k = end
                    while (k < n && text[k].isWhitespace()) k += 1
                    val kind = if (k < n && text[k] == ':') "key" else "string"
                    out += SyntaxSpan(i, end, kind)
                    i = end
                }
                c.isDigit() || (c == '-' && i + 1 < n && text[i + 1].isDigit()) -> {
                    val end = scanNumber(text, i, allowExp = true)
                    out += SyntaxSpan(i, end, "number")
                    i = end
                }
                isIdentStart(c) -> {
                    var end = i + 1
                    while (end < n && isIdentPart(text[end])) end += 1
                    if (text.substring(i, end) in JSON_KEYWORDS) out += SyntaxSpan(i, end, "keyword")
                    i = end
                }
                else -> i += 1
            }
        }
        return out
    }

    private fun tokenizeGeneral(text: String, hashComments: Boolean): List<SyntaxSpan> {
        val out = ArrayList<SyntaxSpan>()
        val n = text.length
        var i = 0
        while (i < n) {
            val c = text[i]
            when {
                hashComments && c == '#' -> {
                    val end = scanLineComment(text, i)
                    out += SyntaxSpan(i, end, "comment")
                    i = end
                }
                !hashComments && c == '/' && i + 1 < n && text[i + 1] == '/' -> {
                    val end = scanLineComment(text, i)
                    out += SyntaxSpan(i, end, "comment")
                    i = end
                }
                !hashComments && c == '/' && i + 1 < n && text[i + 1] == '*' -> {
                    val end = scanBlockComment(text, i)
                    out += SyntaxSpan(i, end, "comment")
                    i = end
                }
                c == '"' || c == '\'' || c == '`' -> {
                    val end = scanQuoted(text, i, c)
                    if (end > i + 1) out += SyntaxSpan(i, end, "string")
                    i = end
                }
                c == '@' && i + 1 < n && isIdentStart(text[i + 1]) -> {
                    var end = i + 2
                    while (end < n && isIdentPart(text[end])) end += 1
                    out += SyntaxSpan(i, end, "annotation")
                    i = end
                }
                c.isDigit() -> {
                    val end = scanNumber(text, i, allowExp = false)
                    out += SyntaxSpan(i, end, "number")
                    i = end
                }
                isIdentStart(c) -> {
                    var end = i + 1
                    while (end < n && isIdentPart(text[end])) end += 1
                    val word = text.substring(i, end)
                    when {
                        word in COMMON_KEYWORDS -> out += SyntaxSpan(i, end, "keyword")
                        word.length >= 2 && word[0].isUpperCase() && word.any { it.isLowerCase() } ->
                            out += SyntaxSpan(i, end, "type")
                    }
                    i = end
                }
                else -> i += 1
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
