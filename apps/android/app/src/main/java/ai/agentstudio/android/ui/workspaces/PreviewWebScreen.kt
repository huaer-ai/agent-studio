package ai.agentstudio.android.ui.workspaces

import android.annotation.SuppressLint
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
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

/**
 * Zero-hole Port Preview via `/agent-studio-preview/<id>` (Mode 5B) or isolated preview domain (Mode 5A).
 * - Enforces strict `scheme + host + port` origin isolation (I22).
 * - Injects control-plane cookies ONLY when the preview URL shares the exact console origin,
 *   and destroys WebView + clears WebView CookieManager on dispose.
 */
@OptIn(ExperimentalMaterial3Api::class)
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun PreviewWebScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var previews by remember { mutableStateOf<List<PreviewSessionDto>>(emptyList()) }
    var activePreview by remember { mutableStateOf<PreviewSessionDto?>(null) }
    var portInput by remember { mutableStateOf("3000") }
    var loading by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var webViewRef by remember { mutableStateOf<WebView?>(null) }
    var canWebGoBack by remember { mutableStateOf(false) }
    var lastLoadedUrl by remember { mutableStateOf<String?>(null) }

    BackHandler(enabled = canWebGoBack) {
        val wv = webViewRef
        if (wv != null && wv.canGoBack()) {
            wv.goBack()
        } else {
            canWebGoBack = false
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            runCatching {
                webViewRef?.stopLoading()
                webViewRef?.destroy()
                webViewRef = null
            }
            runCatching {
                val cm = CookieManager.getInstance()
                cm.removeAllCookies(null)
                cm.flush()
            }
        }
    }

    fun reload() {
        loading = true
        errorMsg = null
        scope.launch {
            runCatching {
                repository.rpc.authenticate(profile)
                MobileWireOps.listPreviewsLive(repository.rpc, profile, workspace.workspaceId)
            }.onSuccess { list ->
                previews = list
                if (activePreview == null || list.none { it.previewId == activePreview?.previewId }) {
                    activePreview = list.firstOrNull()
                }
            }.onFailure { errorMsg = it.message ?: "加载端口预览失败" }
            loading = false
        }
    }

    LaunchedEffect(profile.id, profile.origin, workspace.workspaceId) { reload() }

    val consoleCanonicalOrigin = remember(profile.origin) { MobileWireOps.canonicalOrigin(profile.origin) }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("${workspace.name} · 端口预览", maxLines = 1) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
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
                    enabled = !loading && (portInput.toIntOrNull() in 1..65535),
                    onClick = {
                        val port = portInput.toIntOrNull() ?: return@Button
                        loading = true
                        scope.launch {
                            runCatching { repository.openPreview(profile, workspace.workspaceId, port) }
                                .onFailure { errorMsg = it.message ?: "打开预览失败" }
                            reload()
                        }
                    },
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
                                    onClick = {
                                        scope.launch {
                                            runCatching { repository.closePreview(profile, p.previewId) }
                                            reload()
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
                val targetUrl = remember(current.url, profile.origin) {
                    if (current.url.startsWith("http://", ignoreCase = true) || current.url.startsWith("https://", ignoreCase = true)) {
                        current.url
                    } else {
                        "${profile.origin}/${current.url.trimStart('/')}"
                    }
                }
                val allowedTargetOrigin = remember(targetUrl) { MobileWireOps.canonicalOrigin(targetUrl) }
                val sameAsConsole = allowedTargetOrigin != null && allowedTargetOrigin == consoleCanonicalOrigin
                val cookies = remember(profile.origin, current.previewId, sameAsConsole) {
                    if (sameAsConsole) repository.rpc.cookieJar.cookiesForOrigin(profile.origin) else emptyList()
                }
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        val cm = CookieManager.getInstance()
                        cm.removeAllCookies(null)
                        cm.setAcceptCookie(true)
                        if (sameAsConsole) {
                            for (c in cookies) {
                                val secureFlag = if (profile.origin.startsWith("https://", ignoreCase = true)) "; Secure" else ""
                                cm.setCookie(profile.origin, "${c.name}=${c.value}; Path=${c.path}; HttpOnly$secureFlag")
                            }
                        }
                        cm.flush()
                        WebView(ctx).apply {
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            settings.allowFileAccess = false
                            settings.allowContentAccess = false
                            webViewClient = object : WebViewClient() {
                                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                                    val destOrigin = MobileWireOps.canonicalOrigin(request?.url?.toString())
                                    // Strict scheme+host+port origin lock (I22): only stay within the active preview's exact origin.
                                    return destOrigin == null || destOrigin != allowedTargetOrigin
                                }

                                override fun onPageFinished(view: WebView?, url: String?) {
                                    canWebGoBack = view?.canGoBack() == true
                                }
                            }
                            lastLoadedUrl = targetUrl
                            loadUrl(targetUrl)
                            webViewRef = this
                        }
                    },
                    update = { webView ->
                        webViewRef = webView
                        if (lastLoadedUrl != targetUrl) {
                            lastLoadedUrl = targetUrl
                            webView.loadUrl(targetUrl)
                        }
                    },
                )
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
