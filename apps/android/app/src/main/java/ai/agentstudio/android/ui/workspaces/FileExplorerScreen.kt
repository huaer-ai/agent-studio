package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.FileSearchResponseDto
import ai.agentstudio.android.util.MobileFilesOps
import ai.agentstudio.android.util.WorkspaceFileEntryDto
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Description
import androidx.compose.material.icons.filled.Folder
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FileExplorerScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    onOpenChat: (sessionId: String, title: String) -> Unit,
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var currentPath by remember(workspace.workspaceId) { mutableStateOf("") }
    var entries by remember(workspace.workspaceId) { mutableStateOf<List<WorkspaceFileEntryDto>>(emptyList()) }
    var truncated by remember(workspace.workspaceId) { mutableStateOf(false) }
    var filterQuery by remember(workspace.workspaceId) { mutableStateOf("") }
    var globalSearchMode by remember(workspace.workspaceId) { mutableStateOf(false) }
    var searchResult by remember(workspace.workspaceId) { mutableStateOf<FileSearchResponseDto?>(null) }
    var searching by remember(workspace.workspaceId) { mutableStateOf(false) }
    var loading by remember(workspace.workspaceId) { mutableStateOf(false) }
    var errorMsg by remember(workspace.workspaceId) { mutableStateOf<String?>(null) }
    var openFilePath by remember(workspace.workspaceId) { mutableStateOf<String?>(null) }
    var loadJob by remember(workspace.workspaceId) { mutableStateOf<Job?>(null) }
    var loadSeq by remember(workspace.workspaceId) { mutableIntStateOf(0) }

    fun loadDir(targetPath: String) {
        loadJob?.cancel()
        val seq = ++loadSeq
        loading = true
        errorMsg = null
        loadJob = scope.launch {
            try {
                runCatching { MobileFilesOps.listFiles(repository.rpc, profile, workspace.workspaceId, targetPath) }
                    .onSuccess { res ->
                        if (seq == loadSeq) {
                            currentPath = res.path.trim('/')
                            entries = res.entries
                            truncated = res.truncated
                            if (!globalSearchMode) filterQuery = ""
                        }
                    }
                    .onFailure { err ->
                        if (err is CancellationException) throw err
                        if (seq == loadSeq) errorMsg = err.message ?: "读取远端目录失败"
                    }
            } finally {
                if (seq == loadSeq) loading = false
            }
        }
    }

    LaunchedEffect(profile.id, workspace.workspaceId) { loadDir("") }

    // Debounced workspace-wide fast search (`file.search` RPC added in Wave AA1-D).
    LaunchedEffect(profile.id, workspace.workspaceId, globalSearchMode, filterQuery) {
        if (!globalSearchMode) {
            searchResult = null
            searching = false
            return@LaunchedEffect
        }
        val q = filterQuery.trim()
        if (q.length < 2) {
            searchResult = null
            searching = false
            return@LaunchedEffect
        }
        delay(280L)
        searching = true
        errorMsg = null
        try {
            runCatching { MobileFilesOps.searchWorkspace(repository.rpc, profile, workspace.workspaceId, q) }
                .onSuccess { searchResult = it }
                .onFailure { err ->
                    if (err is CancellationException) throw err
                    errorMsg = err.message ?: "全仓搜索失败（需控制台更新至 Wave AA1+）"
                    searchResult = null
                }
        } finally {
            searching = false
        }
    }

    val segments = remember(currentPath) {
        if (currentPath.isBlank()) emptyList() else currentPath.split('/').filter { it.isNotBlank() }
    }
    BackHandler(enabled = globalSearchMode || segments.isNotEmpty()) {
        if (globalSearchMode) {
            globalSearchMode = false
            filterQuery = ""
        } else {
            loadDir(segments.dropLast(1).joinToString("/"))
        }
    }
    val shownEntries = remember(entries, filterQuery, globalSearchMode) {
        if (globalSearchMode) return@remember entries
        val q = filterQuery.trim().lowercase()
        if (q.isEmpty()) entries else entries.filter { it.name.lowercase().contains(q) }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · 文件浏览器", maxLines = 1, overflow = TextOverflow.Ellipsis)
                        Text(
                            if (globalSearchMode) "全仓检索 (文件名 + 代码内容)"
                            else if (currentPath.isBlank()) workspace.remoteRoot else "/$currentPath",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                },
                navigationIcon = {
                    IconButton(onClick = {
                        when {
                            globalSearchMode -> { globalSearchMode = false; filterQuery = "" }
                            segments.isNotEmpty() -> loadDir(segments.dropLast(1).joinToString("/"))
                            else -> onBack()
                        }
                    }) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    IconButton(enabled = !loading && !searching, onClick = { loadDir(currentPath) }) {
                        Icon(Icons.Default.Refresh, contentDescription = "刷新目录")
                    }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Row(
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                FilterChip(
                    selected = !globalSearchMode,
                    onClick = { globalSearchMode = false; errorMsg = null },
                    label = { Text("目录浏览") },
                )
                FilterChip(
                    selected = globalSearchMode,
                    onClick = { globalSearchMode = true; errorMsg = null },
                    label = { Text("全仓搜索") },
                )
            }

            if (!globalSearchMode) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState())
                        .padding(horizontal = 12.dp, vertical = 2.dp),
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    FilterChip(
                        selected = segments.isEmpty(),
                        onClick = { if (segments.isNotEmpty()) loadDir("") },
                        label = { Text("根目录") },
                    )
                    segments.forEachIndexed { idx, seg ->
                        val prefixPath = segments.take(idx + 1).joinToString("/")
                        FilterChip(
                            selected = idx == segments.lastIndex,
                            onClick = { if (idx != segments.lastIndex) loadDir(prefixPath) },
                            label = { Text(seg) },
                        )
                    }
                }
            }

            OutlinedTextField(
                value = filterQuery,
                onValueChange = { filterQuery = it },
                placeholder = {
                    Text(if (globalSearchMode) "输入 ≥2 字符搜索全仓文件名与代码内容…" else "过滤当前目录文件 (${entries.size})…")
                },
                leadingIcon = { Icon(Icons.Default.Search, contentDescription = null, modifier = Modifier.size(18.dp)) },
                trailingIcon = {
                    if (filterQuery.isNotEmpty()) {
                        IconButton(onClick = { filterQuery = "" }) {
                            Icon(Icons.Default.Close, contentDescription = "清除", modifier = Modifier.size(16.dp))
                        }
                    }
                },
                singleLine = true,
                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
            )

            if (loading || searching) LinearProgressIndicator(Modifier.fillMaxWidth())
            if (!globalSearchMode && truncated) {
                Text(
                    "当前目录条目超过上限，已截断显示前 ${entries.size} 项。",
                    style = MaterialTheme.typography.labelSmall,
                    color = StudioColors.Warn,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 2.dp),
                )
            }
            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }

            PullToRefreshBox(
                isRefreshing = loading || searching,
                onRefresh = { if (!globalSearchMode) loadDir(currentPath) },
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                LazyColumn(
                    modifier = Modifier.fillMaxSize().padding(horizontal = 12.dp, vertical = 6.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    if (globalSearchMode) {
                        val res = searchResult
                        if (filterQuery.trim().length < 2) {
                            item {
                                Text("输入至少 2 个字符即可跨整个 Git 仓库检索文件与代码行。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(14.dp))
                            }
                        } else if (res != null) {
                            if (res.files.isNotEmpty()) {
                                item { Text("匹配文件 (${res.files.size})", style = MaterialTheme.typography.labelMedium, color = StudioColors.Accent, fontWeight = FontWeight.SemiBold) }
                                items(res.files, key = { "f:$it" }) { path ->
                                    Surface(
                                        color = MaterialTheme.colorScheme.surfaceContainerLow,
                                        shape = RoundedCornerShape(10.dp),
                                        modifier = Modifier.fillMaxWidth().clickable { openFilePath = path },
                                    ) {
                                        Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 9.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                            Icon(Icons.Default.Description, contentDescription = null, tint = StudioColors.Accent, modifier = Modifier.size(18.dp))
                                            Text(path, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                        }
                                    }
                                }
                            }
                            if (res.matches.isNotEmpty()) {
                                item { Text("代码内容命中 (${res.matches.size}${if (res.truncated) "+" else ""})", style = MaterialTheme.typography.labelMedium, color = StudioColors.Ok, fontWeight = FontWeight.SemiBold) }
                                itemsIndexed(res.matches, key = { idx, m -> "m:$idx:${m.path}:${m.line}" }) { _, m ->
                                    Surface(
                                        color = MaterialTheme.colorScheme.surfaceContainerLow,
                                        shape = RoundedCornerShape(10.dp),
                                        modifier = Modifier.fillMaxWidth().clickable { openFilePath = m.path },
                                    ) {
                                        Column(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                            Text("${m.path}:${m.line}", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = StudioColors.Accent, maxLines = 1, overflow = TextOverflow.Ellipsis)
                                            Text(m.text.trim(), style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                        }
                                    }
                                }
                            }
                            if (!searching && res.files.isEmpty() && res.matches.isEmpty()) {
                                item { Text("未找到匹配「${filterQuery.trim()}」的文件或代码。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.padding(14.dp)) }
                            }
                        }
                    } else {
                        if (segments.isNotEmpty()) {
                            item(key = "..") {
                                Surface(
                                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                                    shape = RoundedCornerShape(10.dp),
                                    modifier = Modifier.fillMaxWidth().clickable { loadDir(segments.dropLast(1).joinToString("/")) },
                                ) {
                                    Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                        Icon(Icons.Default.Folder, contentDescription = null, tint = StudioColors.Warn, modifier = Modifier.size(20.dp))
                                        Text(".. (返回上一级)", style = MaterialTheme.typography.bodyMedium, fontFamily = FontFamily.Monospace)
                                    }
                                }
                            }
                        }

                        items(shownEntries, key = { "${it.type}:${it.name}" }) { entry ->
                            val fullRel = MobileFilesOps.joinRelativePath(currentPath, entry.name)
                            val clickableMod = if (entry.isOther) Modifier.fillMaxWidth() else Modifier.fillMaxWidth().clickable {
                                if (entry.isDir) loadDir(fullRel) else openFilePath = fullRel
                            }
                            Surface(
                                color = MaterialTheme.colorScheme.surfaceContainerLow,
                                shape = RoundedCornerShape(10.dp),
                                modifier = clickableMod,
                            ) {
                                Row(Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                                    Icon(
                                        imageVector = if (entry.isDir) Icons.Default.Folder else Icons.Default.Description,
                                        contentDescription = null,
                                        tint = when {
                                            entry.isDir -> StudioColors.Warn
                                            entry.isOther -> MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.55f)
                                            else -> StudioColors.Accent
                                        },
                                        modifier = Modifier.size(20.dp),
                                    )
                                    Text(
                                        text = entry.name,
                                        style = MaterialTheme.typography.bodyMedium,
                                        fontWeight = if (entry.isDir) FontWeight.SemiBold else FontWeight.Normal,
                                        fontFamily = FontFamily.Monospace,
                                        color = if (entry.isOther) MaterialTheme.colorScheme.onSurfaceVariant else MaterialTheme.colorScheme.onSurface,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (entry.isOther) {
                                        Text("特殊节点", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    } else if (!entry.isDir) {
                                        Text(MobileFilesOps.formatByteSize(entry.size), style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                }
                            }
                        }

                        if (!loading && shownEntries.isEmpty()) {
                            item {
                                Text(
                                    if (filterQuery.isNotBlank()) "没有匹配「$filterQuery」的文件。" else "该目录为空。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(16.dp),
                                )
                            }
                        }
                    }
                    item { Spacer(Modifier.height(24.dp)) }
                }
            }
        }
    }

    openFilePath?.let { relPath ->
        FileCodeViewerSheet(
            rpc = repository.rpc,
            profile = profile,
            workspace = workspace,
            filePath = relPath,
            onOpenChat = { sid, title ->
                openFilePath = null
                onOpenChat(sid, title)
            },
            onDismiss = { openFilePath = null },
        )
    }
}
