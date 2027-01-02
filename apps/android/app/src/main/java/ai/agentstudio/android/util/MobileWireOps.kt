package ai.agentstudio.android.util

import ai.agentstudio.android.data.ApprovalOpId
import ai.agentstudio.android.data.StudioRepository
import okhttp3.OkHttpClient
import java.net.URI
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

/**
 * Shared OkHttp connection pool & canonical transport/URL/redaction helpers (Q23).
 * Approval op_id generation and secret scrubbing delegate directly to the kernel `ApprovalOpId`
 * single source of truth so in-app, notification, and cache paths never diverge (I23, I24).
 */
object MobileWireOps {
    val sharedHttpBase: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(25, TimeUnit.SECONDS)
            .writeTimeout(20, TimeUnit.SECONDS)
            .build()
    }

    private val PEM_BLOCK_RE = Regex(
        "-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)",
        RegexOption.IGNORE_CASE,
    )

    private val EXTRA_SECRET_PATTERNS = listOf(
        Regex("((?:Bearer|Basic|Token)\\s+)[A-Za-z0-9._\\-+/=]{8,}", RegexOption.IGNORE_CASE),
        Regex("\\b((?:OPENAI|ANTHROPIC|GEMINI|DEEPSEEK|GITHUB|GITLAB|AWS|SLACK|PRIVATE|ACCESS|AUTH)[A-Z0-9_]*=)[^\\s'\";]+"),
        Regex("\\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|secret|password|passwd)\\s*[:=]\\s*)[^\\s'\";,]{6,}", RegexOption.IGNORE_CASE),
        Regex("\\b(?:sk|pk|rk)[-_][A-Za-z0-9_\\-]{10,}\\b"),
        Regex("\\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|glpat-[A-Za-z0-9_\\-]{10,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9\\-]{10,}|AIza[0-9A-Za-z_\\-]{20,})\\b"),
        Regex("\\beyJ[A-Za-z0-9_\\-]{8,}\\.[A-Za-z0-9_\\-]{8,}\\.[A-Za-z0-9_\\-]{8,}\\b"),
        Regex("https?://[^/\\s:@]+:[^/\\s@]+@", RegexOption.IGNORE_CASE),
    )

    fun sha256Hex(input: String): String {
        val digest = MessageDigest.getInstance("SHA-256").digest(input.toByteArray(Charsets.UTF_8))
        return digest.joinToString("") { "%02x".format(it) }
    }

    /** Canonical SHA-256 deterministic idempotent op_id — delegates to kernel `ApprovalOpId` (I24/Q23). */
    fun deterministicApprovalOpId(runId: String, approvalId: String, decision: String): String =
        ApprovalOpId.forApproval(runId, approvalId, normalizeApprovalDecision(decision))

    /** Server `agent.control` strictly accepts `"allow"` or `"deny"`. */
    fun normalizeApprovalDecision(raw: String): String = StudioRepository.normalizeApprovalDecision(raw)

    private fun applyExtraRedaction(input: String): String {
        var text = PEM_BLOCK_RE.replace(input, "[REDACTED]")
        for (pat in EXTRA_SECRET_PATTERNS) {
            text = pat.replace(text) { m ->
                val prefix = m.groupValues.getOrNull(1).orEmpty()
                if (prefix.isNotEmpty() && m.value.startsWith(prefix)) "$prefix[REDACTED]" else "[REDACTED]"
            }
        }
        return text
    }

    /** Single-line secret redactor for notifications, badges, and compact summaries (I23/Q23). */
    fun redactSecrets(raw: String?, maxChars: Int = 240): String {
        if (raw.isNullOrBlank() || maxChars <= 0) return ""
        val text = applyExtraRedaction(ApprovalOpId.redactForNotification(raw, Int.MAX_VALUE))
        return if (text.length > maxChars) {
            if (maxChars == 1) "…" else "${text.take(maxChars - 1)}…"
        } else {
            text
        }
    }

    /** Multiline-preserving secret redactor for terminal logs, stack traces, and code excerpts (I23). */
    fun redactMultilineSecrets(raw: String?, maxChars: Int = 2400): String {
        if (raw.isNullOrBlank() || maxChars <= 0) return ""
        val normalized = raw.replace("\r\n", "\n").trim()
        val text = applyExtraRedaction(normalized)
        return if (text.length > maxChars) {
            if (maxChars == 1) "…" else "${text.take(maxChars - 1)}…"
        } else {
            text
        }
    }

    fun isSafeHttpUrl(rawUrl: String?): Boolean {
        val trimmed = rawUrl?.trim().orEmpty()
        if (trimmed.isEmpty()) return false
        val uri = runCatching { URI(trimmed) }.getOrNull() ?: return false
        val scheme = uri.scheme?.lowercase().orEmpty()
        return (scheme == "http" || scheme == "https") && !uri.host.isNullOrBlank()
    }

    fun canonicalOrigin(rawUrl: String?): String? {
        val uri = runCatching { URI(rawUrl?.trim().orEmpty()) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase().orEmpty()
        val host = uri.host?.lowercase().orEmpty()
        if ((scheme != "http" && scheme != "https") || host.isEmpty()) return null
        val effectivePort = if (uri.port != -1) uri.port else if (scheme == "https") 443 else 80
        return "$scheme://$host:$effectivePort"
    }
}
