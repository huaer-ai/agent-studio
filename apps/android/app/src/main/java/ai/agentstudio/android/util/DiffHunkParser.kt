package ai.agentstudio.android.util

enum class DiffLineKind {
    ADD,
    DEL,
    CTX,
    META,
}

data class ParsedDiffLine(
    val key: String,
    val raw: String,
    val kind: DiffLineKind,
    val oldLine: Int?,
    val newLine: Int?,
)

data class ParsedDiffHunk(
    val index: Int,
    val header: String,
    val context: String,
    val oldStart: Int,
    val newStart: Int,
    val lines: List<ParsedDiffLine>,
)

/**
 * Parses a single-file unified diff into interactive Hunk cards with exact old/new line numbers
 * matching server-side `git.hunk.apply` hunk indexing (0-based) and optional SHA-256 CAS digest.
 */
object DiffHunkParser {
    private val HUNK_HEADER_RE = Regex("^@@ -(\\d+)(?:,(\\d+))? \\+(\\d+)(?:,(\\d+))? @@(.*)$")

    fun parse(unifiedDiff: String): List<ParsedDiffHunk> {
        val rawLines = unifiedDiff.replace("\r\n", "\n").split('\n')
        val hunks = mutableListOf<ParsedDiffHunk>()
        var currentIndex = -1
        var currentHeader = ""
        var currentContext = ""
        var currentOldStart = 0
        var currentNewStart = 0
        var oldCursor = 0
        var newCursor = 0
        var currentLines = mutableListOf<ParsedDiffLine>()

        fun flush() {
            if (currentIndex >= 0) {
                hunks += ParsedDiffHunk(
                    index = currentIndex,
                    header = currentHeader,
                    context = currentContext,
                    oldStart = currentOldStart,
                    newStart = currentNewStart,
                    lines = currentLines.toList(),
                )
            }
        }

        for ((lineIdx, line) in rawLines.withIndex()) {
            if (line.startsWith("diff --git ")) {
                flush()
                currentIndex = -1
                continue
            }
            val match = HUNK_HEADER_RE.matchEntire(line)
            if (match != null) {
                flush()
                currentIndex = hunks.size
                currentHeader = line
                currentOldStart = match.groupValues[1].toIntOrNull() ?: 1
                currentNewStart = match.groupValues[3].toIntOrNull() ?: 1
                currentContext = match.groupValues[5].trim()
                oldCursor = currentOldStart
                newCursor = currentNewStart
                currentLines = mutableListOf()
                continue
            }
            if (currentIndex < 0) continue
            val key = "h$currentIndex:$lineIdx"
            when {
                // Inside a hunk body, '+' / '-' are ALWAYS content edits (even `+++x` or `---x`).
                line.startsWith("+") -> {
                    currentLines += ParsedDiffLine(key, line, DiffLineKind.ADD, oldLine = null, newLine = newCursor)
                    newCursor += 1
                }
                line.startsWith("-") -> {
                    currentLines += ParsedDiffLine(key, line, DiffLineKind.DEL, oldLine = oldCursor, newLine = null)
                    oldCursor += 1
                }
                line.startsWith("\\") -> {
                    currentLines += ParsedDiffLine(key, line, DiffLineKind.META, oldLine = null, newLine = null)
                }
                line.isEmpty() && lineIdx == rawLines.lastIndex -> Unit
                else -> {
                    currentLines += ParsedDiffLine(key, line, DiffLineKind.CTX, oldLine = oldCursor, newLine = newCursor)
                    oldCursor += 1
                    newCursor += 1
                }
            }
        }
        flush()
        return hunks
    }

    /** Computes the SHA-256 CAS prefix matching server `hunk-ops.mjs` `expected_diff_hash`. */
    fun computeHunkCasHash(unifiedDiff: String, hunkIndex: Int): String? {
        val raw = unifiedDiff.replace("\r\n", "\n")
        if (raw.isBlank() || hunkIndex < 0) return null
        val lines = raw.split('\n').toMutableList()
        if (lines.isNotEmpty() && lines.last().isEmpty()) lines.removeAt(lines.lastIndex)
        val header = ArrayList<String>()
        val hunks = ArrayList<MutableList<String>>()
        var cur: MutableList<String>? = null
        for (line in lines) {
            if (HUNK_HEADER_RE.matches(line)) {
                cur = mutableListOf(line)
                hunks.add(cur)
            } else if (cur == null) {
                header.add(line)
            } else {
                cur.add(line)
            }
        }
        if (hunkIndex >= hunks.size) return null
        val hasMarkers = header.any { it.startsWith("--- ") } && header.any { it.startsWith("+++ ") }
        if (!hasMarkers) return null
        val filtered = header.filterNot { it.startsWith("new file mode ") || it.startsWith("deleted file mode ") }
        val patch = "${filtered.joinToString("\n")}\n${hunks[hunkIndex].joinToString("\n")}\n"
        return MobileWireOps.sha256Hex(patch).take(24)
    }

    fun formatLineRange(lines: List<ParsedDiffLine>): String {
        val nums = lines.mapNotNull { it.newLine ?: it.oldLine }
        if (nums.isEmpty()) return ""
        val min = nums.min()
        val max = nums.max()
        return if (min == max) "L$min" else "L$min-L$max"
    }

    fun buildAgentAnnotationPrompt(
        filePath: String,
        branch: String,
        selectedLines: List<ParsedDiffLine>,
        instruction: String,
    ): String {
        val range = formatLineRange(selectedLines)
        val loc = if (range.isNotEmpty()) "$filePath:$range" else filePath
        val snippet = selectedLines.take(60).joinToString("\n") { it.raw }
        return buildString {
            appendLine("请针对以下 Diff 片段处理我的批注：")
            appendLine("- 文件：`$loc`${if (branch.isNotBlank()) "（分支 `$branch`）" else ""}")
            appendLine("- 要求：${instruction.trim()}")
            appendLine()
            appendLine("```diff")
            appendLine(snippet)
            append("```")
        }
    }
}
