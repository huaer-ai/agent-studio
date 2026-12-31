package ai.agentstudio.android.data

object ApprovalOpId {
    private val SECRET_PATTERNS = listOf(
        Regex("([?&](?:token|key|secret|auth|password)=)[^&\\s]+", RegexOption.IGNORE_CASE),
        Regex("(Bearer\\s+)[A-Za-z0-9._\\-+/=]{12,}", RegexOption.IGNORE_CASE),
        Regex("\\b(sk-[A-Za-z0-9_\\-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AKIA[0-9A-Z]{16})\\b"),
        Regex("\\beyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\b"),
    )

    /**
     * Deterministic idempotent op_id for mobile approval decisions (I24).
     * Re-submitting the exact same decision for the same approval_id is safe across retries and notification taps.
     */
    fun forApproval(runId: String, approvalId: String, decision: String): String {
        val cleanRun = sanitizeSegment(runId, 32)
        val cleanApp = sanitizeSegment(approvalId, 48)
        val cleanDec = sanitizeSegment(decision, 16)
        return "android:$cleanRun:$cleanApp:$cleanDec"
    }

    /**
     * Strip potential plaintext secrets and clamp notification length before publishing to Android OS notifications (I17/I23).
     */
    fun redactForNotification(raw: String?, maxChars: Int = 140): String {
        if (raw.isNullOrBlank()) return ""
        var text = raw.replace(Regex("\\s+"), " ").trim()
        for (pattern in SECRET_PATTERNS) {
            text = pattern.replace(text) { m ->
                if (m.groupValues.size > 1 && m.groupValues[1].isNotEmpty() && !m.value.startsWith("sk-") && !m.value.startsWith("gh") && !m.value.startsWith("AKIA")) {
                    "${m.groupValues[1]}[REDACTED]"
                } else {
                    "[REDACTED]"
                }
            }
        }
        return if (text.length > maxChars) "${text.take(maxChars - 1)}…" else text
    }

    private fun sanitizeSegment(input: String, maxLen: Int): String =
        input.replace(Regex("[^A-Za-z0-9._-]"), "_").take(maxLen).ifEmpty { "x" }
}
