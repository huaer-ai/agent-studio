package ai.agentstudio.android.ui.workspaces

import android.annotation.SuppressLint
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.compose.BackHandler
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.PreviewSessionDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileWireOps
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.io.ByteArrayInputStream
import java.net.URI

private fun isValidSandboxPreviewPort(port: Int?): Boolean =
    port != null && port in 1024..65535 && port != 18080

/** Normalize Mode 5B relative or mismatched-origin preview URLs onto the active console origin. */
internal fun resolvePreviewTargetUrl(rawUrl: String, consoleOrigin: String): String {
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) return ""
    val baseOrigin = consoleOrigin.trimEnd('/')
    if (!trimmed.startsWith("http://", ignoreCase = true) && !trimmed.startsWith("https://", ignoreCase = true)) {
        return "$baseOrigin/${trimmed.trimStart('/')}"
    }
    val uri = runCatching { URI(trimmed) }.getOrNull() ?: return trimmed
    val rawPath = uri.rawPath.orEmpty()
    if (rawPath.startsWith("/__agent-studio-preview/") || rawPath.startsWith("/agent-studio-preview/")) {
        val querySuffix = uri.rawQuery?.let { "?$it" }.orEmpty()
        val fragSuffix = uri.rawFragment?.let { "#$it" }.orEmpty()
        return "$baseOrigin$rawPath$querySuffix$fragSuffix"
    }
    return trimmed
}

/** Reject path-traversal attempts (`..`, `%2e`, `%2f`, `\`) and enforce origin + Mode 5B prefix confinement. */
internal fun isAllowedPreviewRequest(rawUrl: String?, allowedTargetOrigin: String?, requiredPathPrefix: String?): Boolean {
    val urlStr = rawUrl?.trim().orEmpty()
    if (urlStr.isEmpty()) return false
    val destOrigin = MobileWireOps.canonicalOrigin(urlStr) ?: return false
    if (destOrigin != allowedTargetOrigin) return false
    val prefix = requiredPathPrefix ?: return true
    val lower = urlStr.lowercase()
    if (lower.contains("..") || lower.contains("%2e") || lower.contains("%2f") || lower.contains("\\") || lower.contains("%5c")) {
        return false
    }
    val destPath = runCatching { URI(urlStr).normalize().rawPath }.getOrNull().orEmpty()
    val prefixNoSlash = prefix.trimEnd('/')
    return destPath == prefixNoSlash || destPath.startsWith(prefix)
}

/**
 * Zero-hole Port Preview via `/__agent-studio-preview/<id>` / `/agent-studio-preview/<id>` (Mode 5B)
 * or isolated preview domain (Mode 5A).
 * - SEC-P0-3: Enforces strict `scheme + host + port` AND preview path-prefix confinement in BOTH
 *   `shouldOverrideUrlLoading` and `shouldInterceptRequest`, disables `domStorageEnabled` in Mode 5B,
 *   keys `AndroidView` per `(previewId, targetUrl)`, and clears `CookieManager` on switch/dispose (I22).
 */
@OptIn(ExperimentalMaterial3Api::class)
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun PreviewWebScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    initialPort: Int? = null,
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var previews by remember { mutableStateOf<List<PreviewSessionDto>>(emptyList()) }
    var activePreview by remember { mutableStateOf<PreviewSessionDto?>(null) }
    var handoffUrls by remember { mutableStateOf<Map<String, String>>(emptyMap()) }
    var closingId by remember { mutableStateOf<String?>(null) }
    var portInput by remember(initialPort) { mutableStateOf((initialPort ?: 3000).toString()) }
    var loading by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var canWebGoBack by remember { mutableStateOf(false) }
    var autoOpenedInitialPort by remember(workspace.workspaceId, initialPort) { mutableStateOf(false) }

    BackHandler(enabled = canWebGoBack) {
        val wv = webViewRef
        if (wv != null && wv.canGoBack()) wv.goBack() else canWebGoBack = false
    }

    fun clearWebCookies() {
        runCatching {
            val cm = CookieManager.getInstance()
            cm.removeAllCookies(null)
            cm.flush()
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            runCatching {
                webViewRef?.stopLoading()
                webViewRef?.destroy()
                webViewRef = null
            }
            clearWebCookies()
        }
    }

    fun reload(selectPort: Int? = null, clearError: Boolean = true) {
        loading = true
        if (clearError) errorMsg = null
        scope.launch {
            runCatching {
                repository.rpc.authenticate(profile)
                repository.listPreviews(profile, workspace.workspaceId)
            }.onSuccess { list ->
                previews = list
                val picked = selectPort?.let { p -> list.lastOrNull { it.targetPort == p } }
                    ?: list.firstOrNull { it.previewId == activePreview?.previewId }
                    ?: list.firstOrNull()
                activePreview = picked
            }.onFailure { errorMsg = it.message ?: "加载端口预览失败" }
            loading = false
        }
    }

    fun openPort(port: Int) {
        if (!isValidSandboxPreviewPort(port)) {
            errorMsg = "端口必须在 1024–65535 之间且不能为 18080"
            return
        }
        loading = true
        errorMsg = null
        scope.launch {
            runCatching { repository.openPreview(profile, workspace.workspaceId, port) }
                .onSuccess { el ->
                    val obj = el as? JsonObject
                    val pid = obj?.get("preview_id")?.jsonPrimitive?.contentOrNull.orEmpty()
                    val handoff = obj?.get("handoff_url")?.jsonPrimitive?.contentOrNull.orEmpty()
                    if (pid.isNotBlank() && handoff.isNotBlank()) {
                        handoffUrls = handoffUrls + (pid to handoff)
                    }
                    reload(selectPort = port, clearError = true)
                }
                .onFailure {
                    errorMsg = it.message ?: "打开预览失败"
                    loading = false
                }
        }
    }

    LaunchedEffect(profile.id, profile.origin, workspace.workspaceId, initialPort) {
        if (isValidSandboxPreviewPort(initialPort) && !autoOpenedInitialPort) {
            autoOpenedInitialPort = true
            openPort(initialPort!!)
        } else {
            reload()
        }
    }

    val consoleCanonicalOrigin = remember(profile.origin) { MobileWireOps.canonicalOrigin(profile.origin) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("${workspace.name} · 端口预览", maxLines = 1) },
                navigationIcon = {
                    IconButton(onClick = onBack) { Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回") }
                },
                actions = {
                    if (webViewRef != null) {
                        TextButton(onClick = { webViewRef?.reload() }) { Text("重载页") }
                    }
                    TextButton(onClick = { reload() }, enabled = !loading) { Text("刷新") }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())

            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = portInput,
                    onValueChange = { portInput = it.filter(Char::isDigit).take(5) },
                    label = { Text("沙箱端口") },
                    singleLine = true,
                    modifier = Modifier.weight(1f),
                )
                Button(
                    enabled = !loading && isValidSandboxPreviewPort(portInput.toIntOrNull()),
                    onClick = { portInput.toIntOrNull()?.let { openPort(it) } },
                ) { Text("打开隧道") }
            }

            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 12.dp))
            }

            if (previews.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (p in previews) {
                        InputChip(
                            selected = activePreview?.previewId == p.previewId,
                            onClick = { activePreview = p },
                            label = { Text(":${p.targetPort}") },
                            trailingIcon = {
                                IconButton(
                                    enabled = closingId == null && !loading,
                                    onClick = {
                                        if (closingId != null) return@IconButton
                                        closingId = p.previewId
                                        scope.launch {
                                            runCatching { repository.closePreview(profile, p.previewId) }
                                                .onSuccess {
                                                    handoffUrls = handoffUrls - p.previewId
                                                    reload()
                                                }
                                                .onFailure { errorMsg = it.message ?: "关闭预览失败" }
                                            closingId = null
                                        }
                                    },
                                    modifier = Modifier.size(18.dp),
                                ) { Icon(Icons.Default.Close, contentDescription = "关闭", modifier = Modifier.size(14.dp)) }
                            },
                        )
                    }
                }
            }

            val current = activePreview
            if (current != null && current.url.isNotBlank()) {
                val baseTargetUrl = remember(current.url, profile.origin) {
                    resolvePreviewTargetUrl(current.url, profile.origin)
                }
                val initialLoadUrl = remember(current.previewId, baseTargetUrl, handoffUrls) {
                    val handoff = handoffUrls[current.previewId]
                    if (!handoff.isNullOrBlank()) resolvePreviewTargetUrl(handoff, profile.origin) else baseTargetUrl
                }
                val allowedTargetOrigin = remember(baseTargetUrl) { MobileWireOps.canonicalOrigin(baseTargetUrl) }
                val sameAsConsole = allowedTargetOrigin != null && allowedTargetOrigin == consoleCanonicalOrigin
                // SEC-P0-3: In Mode 5B (same origin as console), strictly lock requests to this preview's path prefix!
                val requiredPathPrefix = remember(baseTargetUrl, sameAsConsole, current.previewId) {
                    if (!sameAsConsole) {
                        null
                    } else {
                        val rawPath = runCatching { URI(baseTargetUrl).rawPath }.getOrNull().orEmpty()
                        when {
                            rawPath.startsWith("/__agent-studio-preview/") -> "/__agent-studio-preview/${current.previewId}/"
                            rawPath.startsWith("/agent-studio-preview/") -> "/agent-studio-preview/${current.previewId}/"
                            else -> "/__agent-studio-preview/${current.previewId}/"
                        }
                    }
                }
                val cookies = remember(profile.origin, current.previewId, sameAsConsole) {
                    if (sameAsConsole) repository.rpc.cookieJar.cookiesForOrigin(profile.origin) else emptyList()
                }

                key(current.previewId, baseTargetUrl) {
                    AndroidView(
                        modifier = Modifier.fillMaxSize(),
                        onRelease = { wv ->
                            runCatching {
                                wv.stopLoading()
                                wv.destroy()
                            }
                            if (webViewRef === wv) webViewRef = null
                        },
                        factory = { ctx ->
                            val wv = WebView(ctx).apply {
                                settings.javaScriptEnabled = true
                                // Disable shared origin DOM storage in Mode 5B so preview JS cannot touch console storage.
                                settings.domStorageEnabled = !sameAsConsole
                                settings.allowFileAccess = false
                                settings.allowContentAccess = false
                                webViewClient = object : WebViewClient() {
                                    override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean =
                                        !isAllowedPreviewRequest(request?.url?.toString(), allowedTargetOrigin, requiredPathPrefix)

                                    override fun shouldInterceptRequest(
                                        view: WebView?,
                                        request: WebResourceRequest?,
                                    ): WebResourceResponse? {
                                        val reqUrl = request?.url?.toString()
                                        if (!isAllowedPreviewRequest(reqUrl, allowedTargetOrigin, requiredPathPrefix)) {
                                            return WebResourceResponse(
                                                "text/plain",
                                                "utf-8",
                                                403,
                                                "Forbidden",
                                                emptyMap(),
                                                ByteArrayInputStream(ByteArray(0)),
                                            )
                                        }
                                        return super.shouldInterceptRequest(view, request)
                                    }

                                    override fun onPageFinished(view: WebView?, url: String?) {
                                        canWebGoBack = view?.canGoBack() == true
                                    }
                                }
                            }
                            webViewRef = wv
                            // Chain removeAllCookies callback before setCookie/flush/loadUrl so Mode 5B cookies are never wiped mid-load.
                            val cm = CookieManager.getInstance()
                            cm.setAcceptCookie(true)
                            cm.removeAllCookies {
                                if (sameAsConsole) {
                                    val secureFlag = if (profile.origin.startsWith("https://", ignoreCase = true)) "; Secure" else ""
                                    val scopedPath = requiredPathPrefix ?: "/"
                                    for (c in cookies) {
                                        cm.setCookie(profile.origin, "${c.name}=${c.value}; Path=$scopedPath; HttpOnly$secureFlag")
                                    }
                                }
                                cm.flush()
                                wv.post {
                                    if (webViewRef === wv) {
                                        wv.loadUrl(initialLoadUrl)
                                    }
                                }
                            }
                            wv
                        },
                    )
                }
            } else if (!loading) {
                Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                    Text(
                        "输入沙箱内监听端口（如 3000 / 5173 / 8080）点击「打开隧道」即可零打洞预览。",
                        style = MaterialTheme.typography.bodySmall,
                        color = StudioColors.Accent,
                        modifier = Modifier.padding(24.dp),
                    )
                }
            }
        }
    }
}
