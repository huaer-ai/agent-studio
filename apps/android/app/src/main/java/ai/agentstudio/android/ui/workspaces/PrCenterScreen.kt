package ai.agentstudio.android.ui.workspaces

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.BiometricGate
import ai.agentstudio.android.util.MobilePrOps
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.PrBindingDto
import ai.agentstudio.android.util.PrCiLogsDto
import ai.agentstudio.android.util.PrReviewThreadDto
import ai.agentstudio.android.util.PrThreadsResultDto
import androidx.compose.foundation.horizontalScroll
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun PrCenterScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    onOpenDiff: (String?) -> Unit,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var binding by remember { mutableStateOf<PrBindingDto?>(null) }
    var ciLogs by remember { mutableStateOf<PrCiLogsDto?>(null) }
    var threadsResult by remember { mutableStateOf<PrThreadsResultDto?>(null) }
    var activeSubTab by remember { mutableStateOf("ci") }
    var includeResolved by remember { mutableStateOf(false) }
    var bindInput by remember { mutableStateOf("") }
    var loading by remember { mutableStateOf(false) }
    var busyAction by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    var showCreatePr by remember { mutableStateOf(false) }
    var showGuide by remember { mutableStateOf(false) }
    var showMergeConfirm by remember { mutableStateOf(false) }
    var replyTarget by remember { mutableStateOf<PrReviewThreadDto?>(null) }
    var detailsError by remember { mutableStateOf<String?>(null) }
    var reloadJob by remember { mutableStateOf<Job?>(null) }
    var detailsJob by remember { mutableStateOf<Job?>(null) }

    fun loadDetailsFor(b: PrBindingDto, showResolved: Boolean) {
        detailsJob?.cancel()
        detailsError = null
        detailsJob = scope.launch {
            coroutineScope {
                val ciDef = async { runCatching { MobilePrOps.loadCiLogs(repository.rpc, profile, b.bindingId) } }
                val thDef = async { runCatching { MobilePrOps.loadReviewThreads(repository.rpc, profile, b.bindingId, showResolved) } }
                val ciRes = ciDef.await()
                val thRes = thDef.await()
                if (binding?.bindingId != b.bindingId) return@coroutineScope
                ciRes.onSuccess { ciLogs = it }.onFailure { if (it !is CancellationException) detailsError = it.message ?: "拉取 CI 状态失败" }
                thRes.onSuccess { threadsResult = it }.onFailure { if (it !is CancellationException && detailsError == null) detailsError = it.message ?: "拉取审阅讨论失败" }
            }
        }
    }

    fun reload() {
        reloadJob?.cancel()
        detailsJob?.cancel()
        loading = true
        errorMsg = null
        reloadJob = scope.launch {
            runCatching { MobilePrOps.listPrBindings(repository.rpc, profile, workspace.workspaceId) }
                .onSuccess { list ->
                    val active = list.firstOrNull()
                    binding = active
                    if (active != null) loadDetailsFor(active, includeResolved) else { ciLogs = null; threadsResult = null }
                }
                .onFailure {
                    if (it is CancellationException) throw it
                    errorMsg = it.message ?: "加载 PR 状态失败"
                }
            loading = false
        }
    }

    fun runPrAction(key: String, successMsg: String, block: suspend () -> Unit) {
        if (busyAction != null) return
        busyAction = key
        errorMsg = null
        notice = null
        scope.launch {
            runCatching { block() }
                .onSuccess {
                    notice = successMsg
                    reload()
                }
                .onFailure { errorMsg = it.message ?: "操作失败" }
            busyAction = null
        }
    }

    LaunchedEffect(profile.id, profile.origin, workspace.workspaceId) { reload() }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · PR & CI", maxLines = 1)
                        val sub = binding?.let { "#${it.prNumber} · ${it.branch}" } ?: "未绑定 PR"
                        Text(sub, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = {
                    TextButton(onClick = { onOpenDiff(null) }) { Text("Diff") }
                    TextButton(onClick = { reload() }, enabled = !loading) { Text("刷新") }
                },
            )
        },
    ) { padding ->
        PullToRefreshBox(
            isRefreshing = loading,
            onRefresh = { reload() },
            modifier = Modifier.fillMaxSize().padding(padding),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                if (busyAction != null) item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
                notice?.let { msg ->
                    item {
                        Card(colors = CardDefaults.cardColors(containerColor = StudioColors.Ok.copy(alpha = 0.14f))) {
                            Text(msg, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(10.dp))
                        }
                    }
                }
                errorMsg?.let { err ->
                    item {
                        Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
                            Text(err, color = MaterialTheme.colorScheme.onErrorContainer, style = MaterialTheme.typography.bodySmall, modifier = Modifier.padding(10.dp))
                        }
                    }
                }
                detailsError?.let { dErr ->
                    item {
                        Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.errorContainer)) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 10.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(dErr, color = MaterialTheme.colorScheme.onErrorContainer, style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                                TextButton(onClick = { binding?.let { loadDetailsFor(it, includeResolved) } }) { Text("重试") }
                            }
                        }
                    }
                }

                val current = binding
                if (current == null) {
                    item {
                        Card(
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
                            modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                        ) {
                            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Text("绑定或创建 Pull Request", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                                Text(
                                    "绑定当前分支的 GitHub PR / GitLab MR，即可在手机上实时查看 CI 失败日志、回复审阅评论、触发自动修 CI 或安全合并。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                OutlinedTextField(
                                    value = bindInput,
                                    onValueChange = { bindInput = it },
                                    label = { Text("PR 链接、#编号（留空自动匹配当前分支）") },
                                    singleLine = true,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    Button(
                                        enabled = busyAction == null,
                                        onClick = {
                                            runPrAction("bind", "已绑定 PR") {
                                                MobilePrOps.bindPr(repository.rpc, profile, workspace.workspaceId, bindInput)
                                                bindInput = ""
                                            }
                                        },
                                    ) { Text("绑定 PR") }
                                    FilledTonalButton(enabled = busyAction == null, onClick = { showCreatePr = true }) { Text("创建 PR") }
                                    OutlinedButton(onClick = { showGuide = true }) { Text("审阅导览") }
                                }
                            }
                        }
                    }
                } else {
                    item {
                        PrStatusSummaryCard(
                            binding = current,
                            onOpenExternal = {
                                if (MobileWireOps.isSafeHttpUrl(current.webUrl)) {
                                    runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(current.webUrl))) }
                                }
                            },
                        )
                    }

                    item {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Button(
                                enabled = busyAction == null,
                                onClick = {
                                    runPrAction("fix", "已触发 Agent 自动修复 CI/审阅") {
                                        MobilePrOps.controlPr(repository.rpc, profile, current.bindingId, "pr.trigger_fix")
                                    }
                                },
                            ) { Text("自动修 CI") }
                            FilledTonalButton(
                                enabled = busyAction == null,
                                onClick = {
                                    runPrAction("sync", "已同步最新 PR/CI 状态") {
                                        MobilePrOps.controlPr(repository.rpc, profile, current.bindingId, "pr.sync_now")
                                    }
                                },
                            ) { Text("同步 CI") }
                            OutlinedButton(onClick = { showGuide = true }) { Text("审阅导览") }
                            OutlinedButton(
                                enabled = busyAction == null,
                                onClick = {
                                    val cmd = if (current.state == "paused") "pr.resume" else "pr.pause"
                                    val msg = if (current.state == "paused") "已恢复 PR 自动反应" else "已暂停 PR 自动反应"
                                    runPrAction("pause", msg) {
                                        MobilePrOps.controlPr(repository.rpc, profile, current.bindingId, cmd)
                                    }
                                },
                            ) { Text(if (current.state == "paused") "恢复监控" else "暂停监控") }
                            if (!current.lastHeadSha.isNullOrBlank()) {
                                FilledTonalButton(
                                    enabled = busyAction == null,
                                    onClick = { showMergeConfirm = true },
                                    colors = ButtonDefaults.filledTonalButtonColors(containerColor = StudioColors.Ok.copy(alpha = 0.2f)),
                                ) { Text("合并 PR") }
                            }
                        }
                    }

                    item {
                        val failedCount = ciLogs?.failedChecks?.size ?: 0
                        val unresolvedCount = threadsResult?.unresolvedCount ?: 0
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            FilterChip(selected = activeSubTab == "ci", onClick = { activeSubTab = "ci" }, label = { Text("CI 日志 ($failedCount)") })
                            FilterChip(selected = activeSubTab == "threads", onClick = { activeSubTab = "threads" }, label = { Text("审阅讨论 ($unresolvedCount 未解决)") })
                            Spacer(Modifier.weight(1f))
                            if (activeSubTab == "threads") {
                                FilterChip(
                                    selected = includeResolved,
                                    onClick = {
                                        val next = !includeResolved
                                        includeResolved = next
                                        loadDetailsFor(current, next)
                                    },
                                    label = { Text("含已解决") },
                                )
                            }
                        }
                    }

                    if (activeSubTab == "ci") {
                        val checks = ciLogs?.failedChecks.orEmpty()
                        if (checks.isEmpty()) {
                            item {
                                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow)) {
                                    Text(
                                        when {
                                            ciLogs == null && detailsError != null -> "拉取 CI 状态失败，请点击上方重试。"
                                            ciLogs == null -> "正在拉取最新 CI 状态…"
                                            else -> "当前 HEAD 无失败的 CI 检查项 (CI: ${ciLogs?.ciState ?: current.ciState})。"
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.padding(14.dp),
                                    )
                                }
                            }
                        } else {
                            items(checks, key = { it.sourceId.ifBlank { it.name } }) { chk ->
                                FailedCheckCard(
                                    check = chk,
                                    onCopyLog = {
                                        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                                        cm?.setPrimaryClip(ClipData.newPlainText(chk.name, chk.logTail.ifBlank { chk.summary }))
                                        notice = "已复制 ${chk.name} 日志"
                                    },
                                )
                            }
                        }
                    } else {
                        val thRes = threadsResult
                        val threads = thRes?.threads.orEmpty()
                        if (thRes?.needsToken == true) {
                            item {
                                Card(colors = CardDefaults.cardColors(containerColor = StudioColors.Warn.copy(alpha = 0.14f))) {
                                    Text(
                                        "需要配置 AGENT_STUDIO_GIT_TOKEN 后才能拉取和回复行内审阅讨论。",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = StudioColors.Warn,
                                        modifier = Modifier.padding(12.dp),
                                    )
                                }
                            }
                        } else if (threads.isEmpty()) {
                            item {
                                Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow)) {
                                    Text(
                                        when {
                                            thRes == null && detailsError != null -> "拉取行内审阅讨论失败，请点击上方重试。"
                                            thRes == null -> "正在拉取行内审阅讨论…"
                                            else -> "当前没有未解决的行内审阅讨论。"
                                        },
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        modifier = Modifier.padding(14.dp),
                                    )
                                }
                            }
                        } else {
                            items(threads, key = { it.id }) { thread ->
                                ReviewThreadCard(
                                    thread = thread,
                                    busy = busyAction != null,
                                    onReply = { replyTarget = thread },
                                    onToggleResolve = {
                                        val targetResolved = !thread.isResolved
                                        runPrAction("resolve", if (targetResolved) "已标记讨论解决" else "已重新打开讨论") {
                                            MobilePrOps.resolveReviewThread(repository.rpc, profile, current.bindingId, thread.id, targetResolved)
                                        }
                                    },
                                )
                            }
                        }
                    }
                }
                item { Spacer(Modifier.height(24.dp)) }
            }
        }
    }

    if (showCreatePr) {
        CreatePrDialog(
            rpc = repository.rpc, profile = profile, workspaceId = workspace.workspaceId,
            branch = binding?.branch.orEmpty(), onDismiss = { showCreatePr = false },
            onCreated = { created ->
                showCreatePr = false
                if (created.created && !created.needsToken && created.number > 0) {
                    notice = "已创建并绑定 PR #${created.number}"
                } else {
                    notice = "分支已推送；配置 AGENT_STUDIO_GIT_TOKEN 可自动建 PR，或前往对比页手动提交。"
                    if (MobileWireOps.isSafeHttpUrl(created.compareUrl)) {
                        runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(created.compareUrl))) }
                    }
                }
                reload()
            },
        )
    }
    if (showGuide) {
        PrReviewGuideDialog(
            rpc = repository.rpc, profile = profile, workspaceId = workspace.workspaceId,
            onSelectFilePath = { path -> showGuide = false; onOpenDiff(path) },
            onDismiss = { showGuide = false },
        )
    }
    val mergeBinding = binding
    val mergeHeadSha = mergeBinding?.lastHeadSha
    if (showMergeConfirm && mergeBinding != null && !mergeHeadSha.isNullOrBlank()) {
        MergePrConfirmDialog(
            binding = mergeBinding, requireBiometric = profile.requireBiometricForApprovals,
            onDismiss = { showMergeConfirm = false },
            onConfirm = { method ->
                showMergeConfirm = false
                val execMerge = {
                    runPrAction("merge", "PR #${mergeBinding.prNumber} 合并完成 ($method)") {
                        val res = MobilePrOps.mergePr(repository.rpc, profile, mergeBinding.bindingId, mergeHeadSha, method)
                        // UX-P0-4: Never report green "合并完成" when Forge returns merged=false.
                        if (!res.merged) throw IllegalStateException(res.message.ifBlank { "PR 合并未完成（可能存在必检未通过或冲突）" })
                    }
                }
                if (profile.requireBiometricForApprovals) {
                    BiometricGate.confirmOrFailClosed(
                        context, "确认合并 PR #${mergeBinding.prNumber}", "${mergeBinding.repo} · $method",
                        onSuccess = { execMerge() }, onError = { errorMsg = it },
                    )
                } else execMerge()
            },
        )
    }
    val activeReplyThread = replyTarget
    val activeBindingForReply = binding
    if (activeReplyThread != null && activeBindingForReply != null) {
        ReplyPrThreadDialog(
            thread = activeReplyThread, onDismiss = { replyTarget = null },
            onSend = { text ->
                replyTarget = null
                runPrAction("reply", "已回复审阅讨论") {
                    MobilePrOps.replyReviewThread(repository.rpc, profile, activeBindingForReply.bindingId, activeReplyThread.id, text)
                }
            },
        )
    }
}
