package ai.agentstudio.android.data

import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets

data class ParsedPairing(
    val origin: String,
    val token: String,
    val suggestedName: String,
    val isCleartext: Boolean,
)

object PairingParser {
    private val PRIVATE_HOST_RE = Regex(
        "^(localhost|127\\.|10\\.|192\\.168\\.|172\\.(1[6-9]|2\\d|3[0-1])\\.|100\\.(6[4-9]|[7-9]\\d|1[0-1]\\d|12[0-7])\\.|\\[::1\\])",
        RegexOption.IGNORE_CASE,
    )

    fun parseInput(rawInput: String, fallbackToken: String = "", fallbackName: String = ""): Result<ParsedPairing> {
        val trimmed = rawInput.trim()
        if (trimmed.isEmpty()) {
            return Result.failure(IllegalArgumentException("请输入登录链接或服务器地址"))
        }

        val unwrapped = unwrapDeepLink(trimmed)
        val candidateUrl = if (unwrapped.originRaw.contains("://")) {
            unwrapped.originRaw
        } else {
            val scheme = if (PRIVATE_HOST_RE.containsMatchIn(unwrapped.originRaw)) "http" else "https"
            "$scheme://${unwrapped.originRaw}"
        }

        val uri = runCatching { URI(candidateUrl) }.getOrElse {
            return Result.failure(IllegalArgumentException("地址格式无效: ${it.message}"))
        }
        val scheme = uri.scheme?.lowercase() ?: ""
        if (scheme != "http" && scheme != "https") {
            return Result.failure(IllegalArgumentException("仅支持 http 或 https 控制台地址"))
        }
        if (!uri.userInfo.isNullOrEmpty()) {
            return Result.failure(IllegalArgumentException("禁止在地址中内嵌用户名或密码"))
        }
        val host = uri.host?.trim().orEmpty()
        if (host.isEmpty()) {
            return Result.failure(IllegalArgumentException("缺少有效主机名或 IP"))
        }
        val portPart = if (uri.port != -1) ":${uri.port}" else ""
        val origin = "$scheme://$host$portPart"

        val queryParams = parseQuery(uri.rawQuery)
        val token = (unwrapped.tokenFromLink ?: queryParams["token"] ?: fallbackToken).trim()
        if (token.isEmpty()) {
            return Result.failure(IllegalArgumentException("缺少访问令牌（请粘贴完整 login.url 或填写 token）"))
        }
        if (token.any { it.isWhitespace() } || token.length > 512) {
            return Result.failure(IllegalArgumentException("访问令牌格式无效"))
        }

        val name = (unwrapped.nameFromLink ?: fallbackName).trim().ifEmpty { host }
        return Result.success(
            ParsedPairing(
                origin = origin,
                token = token,
                suggestedName = name.take(48),
                isCleartext = scheme == "http",
            ),
        )
    }

    fun redactUrl(raw: String): String =
        raw.replace(Regex("([?&]token=)[^&\\s]+", RegexOption.IGNORE_CASE), "$1REDACTED")

    private data class Unwrapped(
        val originRaw: String,
        val tokenFromLink: String?,
        val nameFromLink: String?,
    )

    private fun unwrapDeepLink(input: String): Unwrapped {
        if (!input.startsWith("agentstudio://", ignoreCase = true)) {
            return Unwrapped(input, null, null)
        }
        val uri = runCatching { URI(input) }.getOrNull() ?: return Unwrapped(input, null, null)
        val q = parseQuery(uri.rawQuery)
        val nestedUrl = q["url"]
        val origin = q["origin"]
        val target = when {
            !nestedUrl.isNullOrBlank() -> nestedUrl
            !origin.isNullOrBlank() -> origin
            else -> input
        }
        return Unwrapped(
            originRaw = target,
            tokenFromLink = q["token"],
            nameFromLink = q["name"],
        )
    }

    private fun parseQuery(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val result = LinkedHashMap<String, String>()
        for (pair in rawQuery.split('&')) {
            if (pair.isEmpty()) continue
            val idx = pair.indexOf('=')
            val key = decode(if (idx >= 0) pair.substring(0, idx) else pair)
            val value = if (idx >= 0) decode(pair.substring(idx + 1)) else ""
            if (key.isNotEmpty()) result[key] = value
        }
        return result
    }

    private fun decode(part: String): String =
        runCatching { URLDecoder.decode(part, StandardCharsets.UTF_8.name()) }.getOrDefault(part)
}
