package ai.agentstudio.android.ui.workspaces

import android.content.Intent
import android.net.Uri
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.GitStatusFileDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.CreatedPrInfo
import ai.agentstudio.android.util.DiffHunkParser
import ai.agentstudio.android.util.MobileGitOps
import ai.agentstudio.android.util.MobileWireOps
import androidx.compose.animation.*
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DiffViewerScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    initialFilePath: String? = null,
    onOpenPr: (() -> Unit)? = null,
    onOpenChat: ((sessionId: String, title: String) -> Unit)? = null,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val dark = isSystemInDarkTheme()
    var branch by remember { mutableStateOf("") }
    var files by remember { mutableStateOf<List<GitStatusFileDto>>(emptyList()) }
    var selectedFile by remember { mutableStateOf<GitStatusFileDto?>(null) }
    var rawDiff by remember { mutableStateOf("") }
    var selectedLineKeys by remember { mutableStateOf<Set<String>>(emptySet()) }
    var loading by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var statusNotice by remember { mutableStateOf<String?>(null) }
    var createdPr by remember { mutableStateOf<CreatedPrInfo?>(null) }

    var showCommitDialog by remember { mutableStateOf(false) }
    var showPrDialog by remember { mutableStateOf(false) }
    var showGuideDialog by remember { mutableStateOf(false) }
    var showCommitsHistory by remember { mutableStateOf(false) }
    var showAnnotateDialog by remember { mutableStateOf(false) }
    var showPushConfirm by remember { mutableStateOf(false) }
    var revertHunkIndex by remember { mutableStateOf<Int?>(null) }

    val parsedHunks = remember(rawDiff) { DiffHunkParser.parse(rawDiff) }
    val allParsedLines = remember(parsedHunks) { parsedHunks.flatMap { it.lines } }
    val selectedLines = remember(allParsedLines, selectedLineKeys) {
        allParsedLines.filter { it.key in selectedLineKeys }
    }

    fun loadFileDiff(file: GitStatusFileDto) {
        selectedFile = file
        selectedLineKeys = emptySet()
        loading = true
        errorMsg = null
        scope.launch {
            runCatching {
                MobileWireOps.loadGitDiffLive(
                    rpc = repository.rpc,
                    profile = profile,
                    workspaceId = workspace.workspaceId,
                    filePath = file.path,
                    staged = file.staged,
                    untracked = file.untracked,
                )
            }.onSuccess { res ->
                rawDiff = res.unifiedDiff
            }.onFailure { errorMsg = it.message ?: "读取 Diff 失败" }
            loading = false
        }
    }

    fun reloadStatus() {
        loading = true
        errorMsg = null
        selectedLineKeys = emptySet()
        scope.launch {
            runCatching { MobileWireOps.loadGitStatusLive(repository.rpc, profile, workspace.workspaceId) }
                .onSuccess { st ->
                    branch = st.branch
                    files = st.allFiles
                    val prev = selectedFile
                    val next = st.allFiles.firstOrNull { it.path == prev?.path && it.staged == prev?.staged }
                        ?: initialFilePath?.let { want -> st.allFiles.firstOrNull { it.path == want } }
                        ?: st.allFiles.firstOrNull()
                    if (next != null) {
                        loadFileDiff(next)
                    } else {
                        selectedFile = null
                        rawDiff = ""
                        loading = false
                    }
                }
                .onFailure { errorMsg = it.message ?: "读取 Git 状态失败"; loading = false }
        }
    }

    fun runGitAction(notice: String, block: suspend () -> Unit) {
        loading = true
        errorMsg = null
        statusNotice = null
        scope.launch {
            runCatching { block() }
                .onSuccess {
                    statusNotice = notice
                    reloadStatus()
                }
                .onFailure {
                    errorMsg = it.message ?: "Git 操作失败"
                    loading = false
                }
        }
    }

    LaunchedEffect(profile.id, profile.origin, workspace.workspaceId, initialFilePath) { reloadStatus() }
    LaunchedEffect(statusNotice) {
        if (statusNotice != null) {
            delay(3500L)
            statusNotice = null
        }
    }

    val stagedFiles = remember(files) { files.filter { it.staged } }
    val unstagedFiles = remember(files) { files.filter { !it.staged } }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · Git & Diff", maxLines = 1)
                        if (branch.isNotBlank()) {
                            Text(
                                "分支 $branch · ${stagedFiles.size} 已暂存 / ${unstagedFiles.size} 未暂存",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    if (onOpenPr != null) TextButton(onClick = onOpenPr) { Text("PR 中心") }
                    TextButton(onClick = { reloadStatus() }, enabled = !loading) { Text("刷新") }
                },
            )
        },
        bottomBar = {
            AnimatedVisibility(
                visible = selectedLines.isNotEmpty() && selectedFile != null,
                enter = slideInVertically { it } + fadeIn(),
                exit = slideOutVertically { it } + fadeOut(),
            ) {
                Surface(tonalElevation = 4.dp, shadowElevation = 4.dp) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .navigationBarsPadding()
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            "已选 ${selectedLines.size} 行 (${DiffHunkParser.formatLineRange(selectedLines)})",
                            style = MaterialTheme.typography.labelMedium,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(onClick = { selectedLineKeys = emptySet() }) { Text("清空") }
                        Button(onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            showAnnotateDialog = true
                        }) { Text("发给 Agent") }
                    }
                }
            }
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (unstagedFiles.isNotEmpty()) {
                    FilledTonalButton(
                        enabled = !loading,
                        onClick = {
                            runGitAction("已暂存全部 ${unstagedFiles.size} 个文件") {
                                MobileGitOps.stagePaths(repository.rpc, profile, workspace.workspaceId, unstagedFiles.map { it.path }.distinct())
                            }
                        },
                    ) { Text("全部暂存") }
                }
                Button(enabled = !loading && stagedFiles.isNotEmpty(), onClick = { showCommitDialog = true }) {
                    Text("提交 (${stagedFiles.size})")
                }
                OutlinedButton(enabled = !loading, onClick = { showPushConfirm = true }) { Text("推送") }
                OutlinedButton(
                    enabled = !loading,
                    onClick = {
                        runGitAction("已拉取远端更新") {
                            MobileGitOps.pull(repository.rpc, profile, workspace.workspaceId)
                        }
                    },
                ) { Text("拉取") }
                FilledTonalButton(enabled = !loading, onClick = { showPrDialog = true }) { Text("创建 PR") }
                OutlinedButton(enabled = !loading, onClick = { showGuideDialog = true }) { Text("审阅导览") }
                OutlinedButton(enabled = !loading, onClick = { showCommitsHistory = true }) { Text("提交历史") }
            }

            statusNotice?.let {
                Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }
            createdPr?.let { pr ->
                Card(
                    colors = CardDefaults.cardColors(containerColor = StudioColors.Ok.copy(alpha = 0.14f)),
                    modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(Modifier.weight(1f)) {
                            Text("已创建 PR #${pr.number}", fontWeight = FontWeight.SemiBold, color = StudioColors.Ok)
                            if (pr.url.isNotBlank()) Text(pr.url, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
                        }
                        if (MobileWireOps.isSafeHttpUrl(pr.url)) {
                            TextButton(onClick = {
                                runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(pr.url))) }
                            }) { Text("打开") }
                        }
                    }
                }
            }
            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp))
            }

            if (files.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 4.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (f in files) {
                        val badge = if (f.staged) "[S] " else if (f.untracked) "[?] " else ""
                        FilterChip(
                            selected = selectedFile?.path == f.path && selectedFile?.staged == f.staged,
                            onClick = { loadFileDiff(f) },
                            label = { Text("$badge${f.path.substringAfterLast('/')}") },
                        )
                    }
                }
                selectedFile?.let { f ->
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            "${f.path} · 点选代码行可批注发给 Agent",
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.weight(1f),
                            maxLines = 1,
                        )
                        TextButton(
                            enabled = !loading,
                            onClick = {
                                if (f.staged) {
                                    runGitAction("已取消暂存 ${f.path.substringAfterLast('/')}") {
                                        MobileGitOps.unstagePaths(repository.rpc, profile, workspace.workspaceId, listOf(f.path))
                                    }
                                } else {
                                    runGitAction("已暂存 ${f.path.substringAfterLast('/')}") {
                                        MobileGitOps.stagePaths(repository.rpc, profile, workspace.workspaceId, listOf(f.path))
                                    }
                                }
                            },
                        ) { Text(if (f.staged) "取消暂存" else "暂存此文件") }
                    }
                }
            }

            PullToRefreshBox(
                isRefreshing = loading,
                onRefresh = { reloadStatus() },
                modifier = Modifier.weight(1f).fillMaxWidth(),
            ) {
                val curFile = selectedFile
                if (files.isEmpty() && !loading) {
                    Box(Modifier.fillMaxSize().padding(20.dp)) {
                        Text("工作区当前无未提交变更，可直接查看提交历史、推送或创建 PR。", style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                } else if (parsedHunks.isNotEmpty() && curFile != null) {
                    LazyColumn(
                        modifier = Modifier.fillMaxSize().padding(horizontal = 10.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        items(parsedHunks, key = { it.index }) { hunk ->
                            DiffHunkCard(
                                hunk = hunk,
                                staged = curFile.staged,
                                canApplyHunk = !curFile.untracked && !loading,
                                dark = dark,
                                selectedLineKeys = selectedLineKeys,
                                onToggleLine = { key ->
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    selectedLineKeys = if (key in selectedLineKeys) selectedLineKeys - key else selectedLineKeys + key
                                },
                                onStageOrUnstage = {
                                    haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                    val act = if (curFile.staged) "unstage" else "stage"
                                    val msg = if (curFile.staged) "已撤回 Hunk #${hunk.index + 1}" else "已暂存 Hunk #${hunk.index + 1}"
                                    val casHash = DiffHunkParser.computeHunkCasHash(rawDiff, hunk.index)
                                    runGitAction(msg) {
                                        MobileGitOps.applyHunk(repository.rpc, profile, workspace.workspaceId, curFile.path, hunk.index, act, expectedDiffHash = casHash)
                                    }
                                },
                                onRequestRevert = {
                                    haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                    revertHunkIndex = hunk.index
                                },
                            )
                        }
                        item { Spacer(Modifier.height(16.dp)) }
                    }
                } else {
                    val flatLines = remember(rawDiff) { rawDiff.lines() }
                    LazyColumn(modifier = Modifier.fillMaxSize().horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp)) {
                        items(flatLines) { line ->
                            Text(
                                text = line.ifEmpty { " " },
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 6.dp, vertical = 1.dp),
                            )
                        }
                    }
                }
            }
        }
    }

    if (showCommitDialog) {
        GitCommitDialog(
            rpc = repository.rpc,
            profile = profile,
            workspaceId = workspace.workspaceId,
            stagedCount = stagedFiles.size,
            onDismiss = { showCommitDialog = false },
            onCommitted = { msg -> showCommitDialog = false; statusNotice = msg; reloadStatus() },
        )
    }
    if (showPrDialog) {
        CreatePrDialog(
            rpc = repository.rpc,
            profile = profile,
            workspaceId = workspace.workspaceId,
            branch = branch,
            onDismiss = { showPrDialog = false },
            onCreated = { pr -> showPrDialog = false; createdPr = pr; statusNotice = "PR #${pr.number} 创建成功" },
        )
    }
    if (showGuideDialog) {
        PrReviewGuideDialog(
            rpc = repository.rpc,
            profile = profile,
            workspaceId = workspace.workspaceId,
            onSelectFilePath = { path ->
                val matched = files.firstOrNull { it.path == path } ?: GitStatusFileDto(path = path, status = "M", staged = false, untracked = false)
                loadFileDiff(matched)
            },
            onDismiss = { showGuideDialog = false },
        )
    }
    if (showCommitsHistory) {
        CommitHistoryDialog(profile = profile, repository = repository, workspaceId = workspace.workspaceId, onDismiss = { showCommitsHistory = false })
    }
    val activeFileForAnnotate = selectedFile
    if (showAnnotateDialog && activeFileForAnnotate != null && selectedLines.isNotEmpty()) {
        DiffLineAnnotateDialog(
            profile = profile,
            repository = repository,
            workspaceId = workspace.workspaceId,
            workspaceName = workspace.name,
            branch = branch,
            filePath = activeFileForAnnotate.path,
            selectedLines = selectedLines,
            onDismiss = { showAnnotateDialog = false },
            onSent = { sid, title ->
                showAnnotateDialog = false
                selectedLineKeys = emptySet()
                if (onOpenChat != null && sid.isNotBlank()) onOpenChat(sid, title) else statusNotice = "代码批注已发送至会话"
            },
        )
    }
    if (showPushConfirm) {
        PushConfirmDialog(
            workspaceName = workspace.name,
            branch = branch,
            onDismiss = { showPushConfirm = false },
            onConfirm = {
                showPushConfirm = false
                runGitAction("已推送到远端") {
                    MobileGitOps.push(repository.rpc, profile, workspace.workspaceId, setUpstream = true)
                }
            },
        )
    }
    val pendingRevertIdx = revertHunkIndex
    val activeFileForRevert = selectedFile
    if (pendingRevertIdx != null && activeFileForRevert != null) {
        RevertHunkConfirmDialog(
            filePath = activeFileForRevert.path,
            hunkIndex = pendingRevertIdx,
            onDismiss = { revertHunkIndex = null },
            onConfirm = {
                revertHunkIndex = null
                val casHash = DiffHunkParser.computeHunkCasHash(rawDiff, pendingRevertIdx)
                runGitAction("已回退 Hunk #${pendingRevertIdx + 1}") {
                    MobileGitOps.applyHunk(repository.rpc, profile, workspace.workspaceId, activeFileForRevert.path, pendingRevertIdx, "revert", confirm = true, expectedDiffHash = casHash)
                }
            },
        )
    }
}
