package ai.agentstudio.android.ui.workspaces

import android.annotation.SuppressLint
import android.net.Uri
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.PreviewSessionDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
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
 * Zero-hole Port Preview via `/agent-studio-preview/<id>`.
 * Scopes WebView navigation & synced session cookies strictly to `profile.origin`.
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

    fun reload() {
        loading = true
        errorMsg = null
        scope.launch {
            runCatching {
                repository.rpc.authenticate(profile)
                repository.listPreviews(profile, workspace.workspaceId)
            }.onSuccess { list ->
                previews = list
                if (activePreview == null || list.none { it.previewId == activePreview?.previewId }) {
                    activePreview = list.firstOrNull()
                }
            }.onFailure { errorMsg = it.message ?: "加载端口预览失败" }
            loading = false
        }
    }

    LaunchedEffect(workspace.workspaceId) { reload() }

    val consoleOriginHost = remember(profile.origin) { Uri.parse(profile.origin).host?.lowercase().orEmpty() }

    Scaffold(
        topBar = {
            TopAppBar(
                title = { Text("${workspace.name} · 端口预览", maxLines = 1) },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = { TextButton(onClick = { reload() }, enabled = !loading) { Text("刷新") } },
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
                    if (current.url.startsWith("http://") || current.url.startsWith("https://")) {
                        current.url
                    } else {
                        "${profile.origin}/${current.url.trimStart('/')}"
                    }
                }
                val cookies = remember(profile.origin, current.previewId) {
                    repository.rpc.cookieJar.cookiesForOrigin(profile.origin)
                }
                AndroidView(
                    modifier = Modifier.fillMaxSize(),
                    factory = { ctx ->
                        val cm = CookieManager.getInstance()
                        cm.setAcceptCookie(true)
                        for (c in cookies) {
                            cm.setCookie(profile.origin, "${c.name}=${c.value}; Path=${c.path}")
                        }
                        cm.flush()
                        WebView(ctx).apply {
                            settings.javaScriptEnabled = true
                            settings.domStorageEnabled = true
                            webViewClient = object : WebViewClient() {
                                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                                    val destHost = request?.url?.host?.lowercase().orEmpty()
                                    // Keep preview isolated to the paired console origin so auth cookies never leak.
                                    return destHost != consoleOriginHost
                                }
                            }
                            loadUrl(targetUrl)
                        }
                    },
                    update = { webView ->
                        if (webView.url != targetUrl) webView.loadUrl(targetUrl)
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
