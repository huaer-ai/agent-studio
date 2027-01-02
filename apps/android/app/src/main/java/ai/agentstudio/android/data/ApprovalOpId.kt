package ai.agentstudio.android.data

import java.nio.charset.StandardCharsets
import java.security.MessageDigest

object ApprovalOpId {
    private val SECRET_PATTERNS = listOf(
        Regex("([?&](?:token|key|secret|auth|password|api_key|access_token)=)[^&\\s]+", RegexOption.IGNORE_CASE),
        Regex("(Bearer\\s+)[A-Za-z0-9._\\-+/=]{12,}", RegexOption.IGNORE_CASE),
        Regex("(https?://)([^\\s/@:]+:[^\\s/@]+@)", RegexOption.IGNORE_CASE),
        Regex("((?:API_KEY|SECRET|TOKEN|PASSWORD|PASSWD)\\s*[=:]\\s*)[^\\s'\"]{6,}", RegexOption.IGNORE_CASE),
        Regex("\\b(sk-[A-Za-z0-9_\\-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|glpat-[A-Za-z0-9_\\-]{12,}|xox[baprs]-[A-Za-z0-9\\-]{10,}|AKIA[0-9A-Z]{16})\\b"),
        Regex("\\beyJ[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\.[A-Za-z0-9_\\-]{10,}\\b"),
    )

    /**
     * Canonical SHA-256 deterministic idempotent op_id for mobile approval decisions (I24/Q23).
     * Normalizes `approve` -> `allow` so in-app and notification taps always converge on the exact same op_id.
     */
    fun forApproval(runId: String, approvalId: String, decision: String): String {
        val normDecision = when (decision.trim().lowercase()) {
            "allow", "approve" -> "allow"
            "deny", "reject" -> "deny"
            else -> decision.trim().lowercase()
        }
        val raw = "android:${runId.trim()}:${approvalId.trim()}:$normDecision"
        val digest = MessageDigest.getInstance("SHA-256")
            .digest(raw.toByteArray(StandardCharsets.UTF_8))
            .joinToString("") { "%02x".format(it) }
            .take(40)
        return "android:$digest"
    }

    /**
     * Strip potential plaintext secrets and clamp notification length before publishing to Android OS notifications (I17/I23/Q23).
     */
    fun redactForNotification(raw: String?, maxChars: Int = 140): String {
        if (raw.isNullOrBlank() || maxChars <= 0) return ""
        var text = raw.replace(Regex("\\s+"), " ").trim()
        for (pattern in SECRET_PATTERNS) {
            text = pattern.replace(text) { m ->
                val g1 = m.groupValues.getOrNull(1).orEmpty()
                if (g1.isNotEmpty() &&
                    !m.value.startsWith("sk-") &&
                    !m.value.startsWith("gh") &&
                    !m.value.startsWith("glpat-") &&
                    !m.value.startsWith("xox") &&
                    !m.value.startsWith("AKIA")
                ) {
                    "$g1[REDACTED]"
                } else {
                    "[REDACTED]"
                }
            }
        }
        return if (text.length > maxChars) "${text.take((maxChars - 1).coerceAtLeast(1))}…" else text
    }
}
