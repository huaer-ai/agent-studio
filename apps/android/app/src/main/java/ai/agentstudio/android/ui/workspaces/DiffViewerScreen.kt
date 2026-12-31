package ai.agentstudio.android.ui.workspaces

import android.content.Intent
import android.net.Uri
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.GitStatusFileDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.CreatedPrInfo
import ai.agentstudio.android.util.MobileGitOps
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DiffViewerScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    onOpenPr: (() -> Unit)? = null,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val dark = isSystemInDarkTheme()
    var branch by remember { mutableStateOf("") }
    var files by remember { mutableStateOf<List<GitStatusFileDto>>(emptyList()) }
    var selectedFile by remember { mutableStateOf<GitStatusFileDto?>(null) }
    var diffLines by remember { mutableStateOf<List<String>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var statusNotice by remember { mutableStateOf<String?>(null) }
    var createdPr by remember { mutableStateOf<CreatedPrInfo?>(null) }
    var showCommitDialog by remember { mutableStateOf(false) }
    var showPrDialog by remember { mutableStateOf(false) }
    var showGuideDialog by remember { mutableStateOf(false) }

    fun loadFileDiff(file: GitStatusFileDto) {
        selectedFile = file
        loading = true
        errorMsg = null
        scope.launch {
            runCatching {
                repository.loadGitDiff(
                    profile = profile,
                    workspaceId = workspace.workspaceId,
                    filePath = file.path,
                    staged = file.staged,
                    untracked = file.untracked,
                )
            }.onSuccess { res ->
                diffLines = res.unifiedDiff.lines()
            }.onFailure { errorMsg = it.message ?: "读取 Diff 失败" }
            loading = false
        }
    }

    fun reloadStatus() {
        loading = true
        errorMsg = null
        scope.launch {
            runCatching { repository.loadGitStatus(profile, workspace.workspaceId) }
                .onSuccess { st ->
                    branch = st.branch
                    files = st.allFiles
                    val prev = selectedFile
                    val next = st.allFiles.firstOrNull { it.path == prev?.path && it.staged == prev?.staged }
                        ?: st.allFiles.firstOrNull()
                    if (next != null) loadFileDiff(next) else {
                        selectedFile = null
                        diffLines = emptyList()
                    }
                }
                .onFailure { errorMsg = it.message ?: "读取 Git 状态失败" }
            loading = false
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

    LaunchedEffect(workspace.workspaceId) { reloadStatus() }

    val stagedFiles = remember(files) { files.filter { it.staged } }
    val unstagedFiles = remember(files) { files.filter { !it.staged } }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · Git & PR", maxLines = 1)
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
                    if (onOpenPr != null) {
                        TextButton(onClick = onOpenPr) { Text("PR 中心") }
                    }
                    TextButton(onClick = { reloadStatus() }, enabled = !loading) { Text("刷新") }
                },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())

            // One-tap Git & PR action bar (parity + surpass T3 Code mobile Git loop)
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
                Button(
                    enabled = !loading && stagedFiles.isNotEmpty(),
                    onClick = { showCommitDialog = true },
                ) { Text("提交 (${stagedFiles.size})") }
                OutlinedButton(
                    enabled = !loading,
                    onClick = {
                        runGitAction("已推送分支 $branch") {
                            MobileGitOps.push(repository.rpc, profile, workspace.workspaceId, setUpstream = true)
                        }
                    },
                ) { Text("推送") }
                OutlinedButton(
                    enabled = !loading,
                    onClick = {
                        runGitAction("已拉取远端更新") {
                            MobileGitOps.pull(repository.rpc, profile, workspace.workspaceId)
                        }
                    },
                ) { Text("拉取") }
                FilledTonalButton(
                    enabled = !loading,
                    onClick = { showPrDialog = true },
                ) { Text("创建 PR") }
                OutlinedButton(
                    enabled = !loading,
                    onClick = { showGuideDialog = true },
                ) { Text("审阅导览") }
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
                            if (pr.url.isNotBlank()) {
                                Text(pr.url, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
                            }
                        }
                        if (pr.url.isNotBlank()) {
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
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            f.path,
                            style = MaterialTheme.typography.labelSmall,
                            fontFamily = FontFamily.Monospace,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.weight(1f),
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
            } else if (!loading) {
                Text(
                    "工作区当前无未提交变更，可直接推送或创建 PR。",
                    style = MaterialTheme.typography.bodyMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(20.dp),
                )
            }

            LazyColumn(
                modifier = Modifier.fillMaxSize().horizontalScroll(rememberScrollState()).padding(horizontal = 8.dp),
            ) {
                items(diffLines) { line ->
                    val bg = when {
                        line.startsWith("+") && !line.startsWith("+++") -> if (dark) StudioColors.DiffAddBgDark else StudioColors.DiffAddBgLight
                        line.startsWith("-") && !line.startsWith("---") -> if (dark) StudioColors.DiffDelBgDark else StudioColors.DiffDelBgLight
                        else -> Color.Transparent
                    }
                    val fg = when {
                        line.startsWith("@@") -> StudioColors.Accent
                        line.startsWith("+") && !line.startsWith("+++") -> StudioColors.Ok
                        line.startsWith("-") && !line.startsWith("---") -> StudioColors.Danger
                        else -> MaterialTheme.colorScheme.onSurface
                    }
                    Text(
                        text = line.ifEmpty { " " },
                        color = fg,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = if (line.startsWith("@@")) FontWeight.SemiBold else FontWeight.Normal,
                        modifier = Modifier.fillMaxWidth().background(bg).padding(horizontal = 6.dp, vertical = 1.dp),
                    )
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
            onCommitted = { msg ->
                showCommitDialog = false
                statusNotice = msg
                reloadStatus()
            },
        )
    }

    if (showPrDialog) {
        CreatePrDialog(
            rpc = repository.rpc,
            profile = profile,
            workspaceId = workspace.workspaceId,
            branch = branch,
            onDismiss = { showPrDialog = false },
            onCreated = { pr ->
                showPrDialog = false
                createdPr = pr
                statusNotice = "PR #${pr.number} 创建成功"
            },
        )
    }

    if (showGuideDialog) {
        PrReviewGuideDialog(
            rpc = repository.rpc,
            profile = profile,
            workspaceId = workspace.workspaceId,
            onSelectFilePath = { path ->
                val matched = files.firstOrNull { it.path == path }
                    ?: GitStatusFileDto(path = path, status = "M", staged = false, untracked = false)
                loadFileDiff(matched)
            },
            onDismiss = { showGuideDialog = false },
        )
    }
}
