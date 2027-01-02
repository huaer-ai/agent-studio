package ai.agentstudio.android.util

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration

/**
 * Pure-Kotlin 2D VT100 / xterm screen buffer emulator for interactive PTY sessions (Wave AA2-A).
 * Supports cursor addressing (CSI H/f/A/B/C/D/G/d/E/F), line/screen erase (CSI K/J),
 * scroll regions (DECSTBM CSI r), insert/delete lines & chars (CSI L/M/P/@),
 * alternate screen buffer (CSI ?1049h/l, ?47h/l, ?1047h/l) for vim/htop/fzf/less,
 * 16/256/24-bit truecolor SGR attributes, and bounded scrollback history.
 */
class Vt100ScreenBuffer(
    cols: Int = 80,
    rows: Int = 24,
    private val maxScrollback: Int = 500,
) {
    private data class CellStyle(
        val fg: Color? = null, val bg: Color? = null,
        val bold: Boolean = false, val dim: Boolean = false,
        val underline: Boolean = false, val inverse: Boolean = false,
    )
    private data class Cell(var ch: Char = ' ', var style: CellStyle = CellStyle())

    var cols: Int = cols.coerceIn(20, 200); private set
    var rows: Int = rows.coerceIn(6, 80); private set
    var cursorRow: Int = 0; private set
    var cursorCol: Int = 0; private set
    var inAltScreen: Boolean = false; private set

    private var mainGrid: Array<Array<Cell>> = newGrid(this.rows, this.cols)
    private var altGrid: Array<Array<Cell>> = newGrid(this.rows, this.cols)
    private val scrollback = ArrayDeque<Array<Cell>>()
    private var scrollTop: Int = 0
    private var scrollBottom: Int = this.rows - 1
    private var savedMainCursor: Pair<Int, Int> = 0 to 0
    private var savedAltCursor: Pair<Int, Int> = 0 to 0
    private var curStyle = CellStyle()
    private var pendingWrap = false

    private enum class ParseMode { TEXT, ESC, ESC_CHARSET, CSI, OSC, OSC_ESC }
    private var parseMode = ParseMode.TEXT
    private val escBuf = StringBuilder()

    private fun activeGrid() = if (inAltScreen) altGrid else mainGrid
    private fun newRow(c: Int) = Array(c) { Cell() }
    private fun newGrid(r: Int, c: Int) = Array(r) { newRow(c) }

    fun reset() {
        mainGrid = newGrid(rows, cols); altGrid = newGrid(rows, cols); scrollback.clear()
        inAltScreen = false; cursorRow = 0; cursorCol = 0; scrollTop = 0; scrollBottom = rows - 1
        savedMainCursor = 0 to 0; savedAltCursor = 0 to 0; curStyle = CellStyle(); pendingWrap = false
        parseMode = ParseMode.TEXT; escBuf.clear()
    }

    fun resize(newCols: Int, newRows: Int) {
        val tc = newCols.coerceIn(20, 200); val tr = newRows.coerceIn(6, 80)
        if (tc == cols && tr == rows) return
        mainGrid = copyGrid(mainGrid, tr, tc); altGrid = copyGrid(altGrid, tr, tc)
        cols = tc; rows = tr; scrollTop = 0; scrollBottom = rows - 1
        cursorRow = cursorRow.coerceIn(0, rows - 1); cursorCol = cursorCol.coerceIn(0, cols - 1); pendingWrap = false
    }

    private fun copyGrid(old: Array<Array<Cell>>, tr: Int, tc: Int): Array<Array<Cell>> {
        val next = newGrid(tr, tc)
        for (r in 0 until minOf(old.size, tr)) {
            for (c in 0 until minOf(old[r].size, tc)) next[r][c] = old[r][c].copy()
        }
        return next
    }

    fun feed(chunk: String) {
        for (ch in chunk) {
            when (parseMode) {
                ParseMode.TEXT -> handleTextChar(ch)
                ParseMode.ESC -> handleEscChar(ch)
                ParseMode.ESC_CHARSET -> parseMode = ParseMode.TEXT
                ParseMode.CSI -> handleCsiChar(ch)
                ParseMode.OSC -> handleOscChar(ch)
                ParseMode.OSC_ESC -> parseMode = if (ch == '\\') ParseMode.TEXT else ParseMode.OSC
            }
        }
    }

    private fun handleTextChar(ch: Char) {
        when (ch) {
            '\u001B' -> { parseMode = ParseMode.ESC; escBuf.clear() }
            '\r' -> { cursorCol = 0; pendingWrap = false }
            '\n', '\u000B', '\u000C' -> { pendingWrap = false; lineFeed() }
            '\b' -> { pendingWrap = false; if (cursorCol > 0) cursorCol -= 1 }
            '\t' -> { pendingWrap = false; cursorCol = (((cursorCol / 8) + 1) * 8).coerceAtMost(cols - 1) }
            '\u0007', '\u0000' -> Unit
            else -> if (ch.code >= 0x20) putChar(ch)
        }
    }

    private fun handleEscChar(ch: Char) {
        when (ch) {
            '[' -> { parseMode = ParseMode.CSI; escBuf.clear() }
            ']' -> { parseMode = ParseMode.OSC; escBuf.clear() }
            '(', ')', '*', '+' -> parseMode = ParseMode.ESC_CHARSET
            '7' -> { saveCursor(); parseMode = ParseMode.TEXT }
            '8' -> { restoreCursor(); parseMode = ParseMode.TEXT }
            'D' -> { lineFeed(); parseMode = ParseMode.TEXT }
            'M' -> { reverseIndex(); parseMode = ParseMode.TEXT }
            'E' -> { cursorCol = 0; lineFeed(); parseMode = ParseMode.TEXT }
            'c' -> reset()
            else -> parseMode = ParseMode.TEXT
        }
    }

    private fun handleOscChar(ch: Char) {
        when (ch) {
            '\u0007' -> parseMode = ParseMode.TEXT
            '\u001B' -> parseMode = ParseMode.OSC_ESC
            else -> if (escBuf.length > 4096) parseMode = ParseMode.TEXT else escBuf.append(ch)
        }
    }

    private fun handleCsiChar(ch: Char) {
        if (ch.code in 0x40..0x7E) {
            val params = escBuf.toString(); parseMode = ParseMode.TEXT; escBuf.clear()
            dispatchCsi(params, ch)
        } else if (escBuf.length < 128) escBuf.append(ch)
        else { parseMode = ParseMode.TEXT; escBuf.clear() }
    }

    private fun putChar(ch: Char) {
        if (pendingWrap) { cursorCol = 0; lineFeed(); pendingWrap = false }
        activeGrid()[cursorRow][cursorCol] = Cell(ch, curStyle)
        if (cursorCol >= cols - 1) pendingWrap = true else cursorCol += 1
    }

    private fun lineFeed() {
        if (cursorRow == scrollBottom) scrollUpRegion(1) else if (cursorRow < rows - 1) cursorRow += 1
    }

    private fun reverseIndex() {
        if (cursorRow == scrollTop) scrollDownRegion(1) else if (cursorRow > 0) cursorRow -= 1
    }

    private fun scrollUpRegion(lines: Int) {
        val grid = activeGrid()
        repeat(lines.coerceIn(1, scrollBottom - scrollTop + 1)) {
            if (!inAltScreen && scrollTop == 0 && scrollBottom == rows - 1) {
                scrollback.addLast(grid[0])
                while (scrollback.size > maxScrollback) scrollback.removeFirst()
            }
            for (r in scrollTop until scrollBottom) grid[r] = grid[r + 1]
            grid[scrollBottom] = newRow(cols)
        }
    }

    private fun scrollDownRegion(lines: Int) {
        val grid = activeGrid()
        repeat(lines.coerceIn(1, scrollBottom - scrollTop + 1)) {
            for (r in scrollBottom downTo scrollTop + 1) grid[r] = grid[r - 1]
            grid[scrollTop] = newRow(cols)
        }
    }

    private fun saveCursor() {
        if (inAltScreen) savedAltCursor = cursorRow to cursorCol else savedMainCursor = cursorRow to cursorCol
    }

    private fun restoreCursor() {
        val (r, c) = if (inAltScreen) savedAltCursor else savedMainCursor
        cursorRow = r.coerceIn(0, rows - 1); cursorCol = c.coerceIn(0, cols - 1); pendingWrap = false
    }

    private fun dispatchCsi(rawParams: String, cmd: Char) {
        val isPrivate = rawParams.startsWith("?")
        val clean = if (isPrivate) rawParams.substring(1) else rawParams
        val nums = if (clean.isEmpty()) emptyList() else clean.split(';').map { it.toIntOrNull() ?: 0 }
        fun p(idx: Int, default: Int) = nums.getOrNull(idx)?.takeIf { it > 0 } ?: default
        fun p0(idx: Int, default: Int) = nums.getOrNull(idx) ?: default

        if (isPrivate) {
            if (cmd == 'h' || cmd == 'l') {
                val enable = cmd == 'h'
                for (mode in nums) {
                    if (mode == 1049 || mode == 1047 || mode == 47) switchAltScreen(enable, mode != 47, mode == 1049)
                }
            }
            return
        }

        pendingWrap = false
        val grid = activeGrid()
        when (cmd) {
            'H', 'f' -> { cursorRow = (p(0, 1) - 1).coerceIn(0, rows - 1); cursorCol = (p(1, 1) - 1).coerceIn(0, cols - 1) }
            'A' -> cursorRow = (cursorRow - p(0, 1)).coerceAtLeast(scrollTop)
            'B' -> cursorRow = (cursorRow + p(0, 1)).coerceAtMost(scrollBottom)
            'C' -> cursorCol = (cursorCol + p(0, 1)).coerceAtMost(cols - 1)
            'D' -> cursorCol = (cursorCol - p(0, 1)).coerceAtLeast(0)
            'E' -> { cursorRow = (cursorRow + p(0, 1)).coerceAtMost(scrollBottom); cursorCol = 0 }
            'F' -> { cursorRow = (cursorRow - p(0, 1)).coerceAtLeast(scrollTop); cursorCol = 0 }
            'G' -> cursorCol = (p(0, 1) - 1).coerceIn(0, cols - 1)
            'd' -> cursorRow = (p(0, 1) - 1).coerceIn(0, rows - 1)
            'K' -> eraseInLine(grid, p0(0, 0))
            'J' -> eraseInDisplay(grid, p0(0, 0))
            'L' -> if (cursorRow in scrollTop..scrollBottom) repeat(p(0, 1).coerceAtMost(scrollBottom - cursorRow + 1)) {
                for (r in scrollBottom downTo cursorRow + 1) grid[r] = grid[r - 1]
                grid[cursorRow] = newRow(cols)
            }
            'M' -> if (cursorRow in scrollTop..scrollBottom) repeat(p(0, 1).coerceAtMost(scrollBottom - cursorRow + 1)) {
                for (r in cursorRow until scrollBottom) grid[r] = grid[r + 1]
                grid[scrollBottom] = newRow(cols)
            }
            'P' -> {
                val n = p(0, 1).coerceAtMost(cols - cursorCol); val row = grid[cursorRow]
                for (c in cursorCol until cols - n) row[c] = row[c + n]
                for (c in cols - n until cols) row[c] = Cell()
            }
            '@' -> {
                val n = p(0, 1).coerceAtMost(cols - cursorCol); val row = grid[cursorRow]
                for (c in cols - 1 downTo cursorCol + n) row[c] = row[c - n]
                for (c in cursorCol until cursorCol + n) row[c] = Cell()
            }
            'r' -> {
                val top = (p(0, 1) - 1).coerceIn(0, rows - 1)
                scrollTop = top; scrollBottom = (p(1, rows) - 1).coerceIn(top, rows - 1); cursorRow = 0; cursorCol = 0
            }
            's' -> saveCursor()
            'u' -> restoreCursor()
            'm' -> applySgr(if (nums.isEmpty()) listOf(0) else nums)
        }
    }

    private fun switchAltScreen(enable: Boolean, clearAlt: Boolean, saveRestore: Boolean) {
        if (enable == inAltScreen) return
        if (enable) {
            if (saveRestore) savedMainCursor = cursorRow to cursorCol
            inAltScreen = true; if (clearAlt) altGrid = newGrid(rows, cols); cursorRow = 0; cursorCol = 0
        } else {
            inAltScreen = false
            if (saveRestore) { cursorRow = savedMainCursor.first.coerceIn(0, rows - 1); cursorCol = savedMainCursor.second.coerceIn(0, cols - 1) }
        }
        scrollTop = 0; scrollBottom = rows - 1; pendingWrap = false
    }

    private fun eraseInLine(grid: Array<Array<Cell>>, mode: Int) {
        val row = grid[cursorRow]
        val range = when (mode) { 0 -> cursorCol until cols; 1 -> 0..cursorCol.coerceAtMost(cols - 1); 2 -> 0 until cols; else -> return }
        for (c in range) row[c] = Cell()
    }

    private fun eraseInDisplay(grid: Array<Array<Cell>>, mode: Int) {
        when (mode) {
            0 -> { eraseInLine(grid, 0); for (r in cursorRow + 1 until rows) grid[r] = newRow(cols) }
            1 -> { for (r in 0 until cursorRow) grid[r] = newRow(cols); eraseInLine(grid, 1) }
            2, 3 -> { for (r in 0 until rows) grid[r] = newRow(cols); if (mode == 3 && !inAltScreen) scrollback.clear() }
        }
    }

    private fun applySgr(codes: List<Int>) {
        var i = 0
        while (i < codes.size) {
            val code = codes[i]
            when {
                code == 0 -> curStyle = CellStyle()
                code == 1 -> curStyle = curStyle.copy(bold = true)
                code == 2 -> curStyle = curStyle.copy(dim = true)
                code == 4 -> curStyle = curStyle.copy(underline = true)
                code == 7 -> curStyle = curStyle.copy(inverse = true)
                code == 22 -> curStyle = curStyle.copy(bold = false, dim = false)
                code == 24 -> curStyle = curStyle.copy(underline = false)
                code == 27 -> curStyle = curStyle.copy(inverse = false)
                code == 39 -> curStyle = curStyle.copy(fg = null)
                code == 49 -> curStyle = curStyle.copy(bg = null)
                code in 30..37 -> curStyle = curStyle.copy(fg = BASE_COLORS[code - 30])
                code in 90..97 -> curStyle = curStyle.copy(fg = BRIGHT_COLORS[code - 90])
                code in 40..47 -> curStyle = curStyle.copy(bg = BASE_COLORS[code - 40])
                code in 100..107 -> curStyle = curStyle.copy(bg = BRIGHT_COLORS[code - 100])
                (code == 38 || code == 48) && i + 2 < codes.size && codes[i + 1] == 5 -> {
                    color256(codes[i + 2])?.let { col -> curStyle = if (code == 38) curStyle.copy(fg = col) else curStyle.copy(bg = col) }
                    i += 2
                }
                (code == 38 || code == 48) && i + 4 < codes.size && codes[i + 1] == 2 -> {
                    val col = Color(codes[i + 2].coerceIn(0, 255), codes[i + 3].coerceIn(0, 255), codes[i + 4].coerceIn(0, 255))
                    curStyle = if (code == 38) curStyle.copy(fg = col) else curStyle.copy(bg = col)
                    i += 4
                }
            }
            i += 1
        }
    }

    private fun visibleLines(): List<Array<Cell>> {
        val grid = activeGrid()
        if (inAltScreen) return grid.toList()
        var lastNonEmpty = cursorRow
        for (r in rows - 1 downTo 0) {
            if (grid[r].any { it.ch != ' ' || it.style.bg != null }) { lastNonEmpty = maxOf(lastNonEmpty, r); break }
        }
        val out = ArrayList<Array<Cell>>(scrollback.size + lastNonEmpty + 1)
        out.addAll(scrollback)
        for (r in 0..lastNonEmpty) out.add(grid[r])
        return out
    }

    fun plainText(): String = visibleLines().joinToString("\n") { row ->
        var end = row.size
        while (end > 0 && row[end - 1].ch == ' ') end -= 1
        buildString(end) { for (c in 0 until end) append(row[c].ch) }
    }

    fun renderAnnotatedString(defaultFg: Color, defaultBg: Color = Color(0xFF0D0E12)): AnnotatedString = buildAnnotatedString {
        visibleLines().forEachIndexed { lineIdx, row ->
            if (lineIdx > 0) append('\n')
            var end = row.size
            while (end > 0 && row[end - 1].ch == ' ' && row[end - 1].style.bg == null && !row[end - 1].style.inverse) end -= 1
            var c = 0
            while (c < end) {
                val style = row[c].style; val runStart = c
                while (c < end && row[c].style == style) c += 1
                val spanStart = length
                for (k in runStart until c) append(row[k].ch)
                toSpanStyle(style, defaultFg, defaultBg)?.let { addStyle(it, spanStart, length) }
            }
        }
    }

    private fun toSpanStyle(s: CellStyle, defaultFg: Color, defaultBg: Color): SpanStyle? {
        if (s.fg == null && s.bg == null && !s.bold && !s.dim && !s.underline && !s.inverse) return null
        val fg = (if (s.inverse) (s.bg ?: defaultBg) else (s.fg ?: defaultFg)).let { if (s.dim) it.copy(alpha = 0.65f) else it }
        val bg = if (s.inverse) (s.fg ?: defaultFg) else (s.bg ?: Color.Unspecified)
        return SpanStyle(color = fg, background = bg, fontWeight = if (s.bold) FontWeight.Bold else null, textDecoration = if (s.underline) TextDecoration.Underline else null)
    }

    companion object {
        private val BASE_COLORS = arrayOf(
            Color(0xFF475569), Color(0xFFF87171), Color(0xFF4ADE80), Color(0xFFFBBF24),
            Color(0xFF60A5FA), Color(0xFFC084FC), Color(0xFF22D3EE), Color(0xFFE2E8F0),
        )
        private val BRIGHT_COLORS = arrayOf(
            Color(0xFF94A3B8), Color(0xFFFCA5A5), Color(0xFF86EFAC), Color(0xFFFDE68A),
            Color(0xFF93C5FD), Color(0xFFD8B4FE), Color(0xFF67E8F9), Color(0xFFFFFFFF),
        )
        private fun color256(n: Int): Color? = when (n) {
            in 0..7 -> BASE_COLORS[n]
            in 8..15 -> BRIGHT_COLORS[n - 8]
            in 16..231 -> { val idx = n - 16; Color((idx / 36) * 51, ((idx % 36) / 6) * 51, (idx % 6) * 51) }
            in 232..255 -> { val v = (8 + (n - 232) * 10).coerceIn(0, 255); Color(v, v, v) }
            else -> null
        }
    }
}
