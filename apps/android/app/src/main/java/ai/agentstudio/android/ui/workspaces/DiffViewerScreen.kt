package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.GitStatusFileDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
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
    onBack: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val dark = isSystemInDarkTheme()
    var branch by remember { mutableStateOf("") }
    var files by remember { mutableStateOf<List<GitStatusFileDto>>(emptyList()) }
    var selectedFile by remember { mutableStateOf<GitStatusFileDto?>(null) }
    var diffLines by remember { mutableStateOf<List<String>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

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
                    val first = st.allFiles.firstOrNull()
                    if (first != null) loadFileDiff(first) else diffLines = emptyList()
                }
                .onFailure { errorMsg = it.message ?: "读取 Git 状态失败" }
            loading = false
        }
    }

    LaunchedEffect(workspace.workspaceId) { reloadStatus() }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · Git Diff", maxLines = 1)
                        if (branch.isNotBlank()) {
                            Text("分支 $branch · ${files.size} 变更文件", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = { TextButton(onClick = { reloadStatus() }, enabled = !loading) { Text("刷新") } },
            )
        },
    ) { padding ->
        Column(Modifier.fillMaxSize().padding(padding)) {
            if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
            errorMsg?.let {
                Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(12.dp))
            }

            if (files.isNotEmpty()) {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp, vertical = 6.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    for (f in files) {
                        FilterChip(
                            selected = selectedFile?.path == f.path && selectedFile?.staged == f.staged,
                            onClick = { loadFileDiff(f) },
                            label = { Text(f.path.substringAfterLast('/')) },
                        )
                    }
                }
                selectedFile?.let { f ->
                    Text(
                        f.path,
                        style = MaterialTheme.typography.labelSmall,
                        fontFamily = FontFamily.Monospace,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp),
                    )
                }
            } else if (!loading) {
                Text(
                    "工作区当前无未提交变更。",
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
}
