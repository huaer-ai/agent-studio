package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.BiometricGate
import ai.agentstudio.android.util.MobileMoatOps
import ai.agentstudio.android.util.ParallelRaceDto
import ai.agentstudio.android.util.RaceCandidateDto
import ai.agentstudio.android.util.RaceDiffResultDto
import ai.agentstudio.android.util.VerifierResultDto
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RaceAndVerifyScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    refreshSignal: Int = 0,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var activeTab by remember { mutableStateOf("race") }
    var races by remember { mutableStateOf<List<ParallelRaceDto>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var busyAction by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    var showStartRace by remember { mutableStateOf(false) }
    var compareRaceId by remember { mutableStateOf<String?>(null) }
    var pendingCleanupRace by remember { mutableStateOf<ParallelRaceDto?>(null) }
    var previewRaceId by remember { mutableStateOf<String?>(null) }
    var previewCand by remember { mutableStateOf<RaceCandidateDto?>(null) }
    var previewDiff by remember { mutableStateOf<RaceDiffResultDto?>(null) }
    var previewLoading by remember { mutableStateOf(false) }
    var previewErr by remember { mutableStateOf<String?>(null) }

    var verifierBackend by remember { mutableStateOf("codex") }
    var verifierPrompt by remember { mutableStateOf("运行测试套件并审计关键边界条件与安全回归") }
    var verifierRunning by remember { mutableStateOf(false) }
    var verifierResult by remember { mutableStateOf<VerifierResultDto?>(null) }

    fun reloadRaces(silent: Boolean = false) {
        if (!silent) {
            loading = true
            errorMsg = null
        }
        scope.launch {
            runCatching { MobileMoatOps.listRaces(repository.rpc, profile, workspace.workspaceId) }
                .onSuccess { races = it }
                .onFailure { if (!silent) errorMsg = it.message ?: "加载并行竞速列表失败" }
            if (!silent) loading = false
        }
    }

    fun openCandidateDiff(raceId: String, cand: RaceCandidateDto) {
        previewRaceId = raceId
        previewCand = cand
        previewDiff = null
        previewErr = null
        previewLoading = true
        scope.launch {
            runCatching { MobileMoatOps.loadCandidateDiff(repository.rpc, profile, workspace.workspaceId, raceId, cand.id) }
                .onSuccess { previewDiff = it }
                .onFailure { previewErr = it.message ?: "加载 Diff 失败" }
            previewLoading = false
        }
    }

    fun adoptWinner(raceId: String, cand: RaceCandidateDto) {
        val executeAdopt = {
            busyAction = "adopt:${cand.id}"
            errorMsg = null
            notice = null
            scope.launch {
                runCatching {
                    MobileMoatOps.adoptCandidate(repository.rpc, profile, workspace.workspaceId, raceId, cand.id, cleanupLosers = true)
                }.onSuccess { res ->
                    previewCand = null
                    notice = "已采纳 ${cand.label.ifBlank { cand.backend }}（应用 ${res.appliedFiles.size} 个文件，已自动建回滚点）"
                    reloadRaces()
                }.onFailure { errorMsg = it.message ?: "采纳方案失败" }
                busyAction = null
            }
        }
        if (profile.requireBiometricForApprovals) {
            BiometricGate.confirmOrFailClosed(
                context = context,
                title = "确认采纳竞速方案",
                subtitle = "${cand.label.ifBlank { cand.backend }} -> ${workspace.name}",
                onSuccess = { executeAdopt() },
                onError = { errorMsg = it },
            )
        } else {
            executeAdopt()
        }
    }

    LaunchedEffect(profile.id, profile.origin, workspace.workspaceId, refreshSignal) { reloadRaces() }

    val hasRunningRace = races.any { it.status == "running" }
    LaunchedEffect(profile.id, workspace.workspaceId, hasRunningRace) {
        if (!hasRunningRace) return@LaunchedEffect
        while (true) {
            delay(3_500L)
            reloadRaces(silent = true)
        }
    }

    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Column {
                        Text("${workspace.name} · 竞速 & 校验", maxLines = 1)
                        Text(
                            if (workspace.kind == "sandbox") "强隔离沙箱 · 支持 :ro 独立验证" else "主机目录 · 多 Worktree 竞速",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                },
                navigationIcon = {
                    IconButton(onClick = onBack) {
                        Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
                    }
                },
                actions = { TextButton(onClick = { reloadRaces() }, enabled = !loading) { Text("刷新") } },
            )
        },
    ) { padding ->
        PullToRefreshBox(
            isRefreshing = loading,
            onRefresh = { reloadRaces() },
            modifier = Modifier.fillMaxSize().padding(padding),
        ) {
            LazyColumn(
                modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                item {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(top = 8.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        FilterChip(
                            selected = activeTab == "race",
                            onClick = { activeTab = "race" },
                            label = { Text("多模型竞速 (${races.size})") },
                        )
                        FilterChip(
                            selected = activeTab == "verifier",
                            onClick = { activeTab = "verifier" },
                            label = { Text(":ro 独立校验") },
                        )
                    }
                }
                if (busyAction != null || verifierRunning) {
                    item { LinearProgressIndicator(Modifier.fillMaxWidth()) }
                }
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

                if (activeTab == "race") {
                    item {
                        Button(
                            enabled = busyAction == null,
                            onClick = { showStartRace = true },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text("+ 发起 2–4 模型并行竞速") }
                    }
                    if (!loading && races.isEmpty()) {
                        item {
                            Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow)) {
                                Text(
                                    "尚未发起并行竞速。点击上方按钮，让多个模型在各自隔离 Worktree 中独立实现同一需求，再对比 Diff 择优采纳。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.padding(14.dp),
                                )
                            }
                        }
                    }
                    items(races, key = { it.raceId }) { race ->
                        RaceCard(
                            race = race,
                            isSandbox = workspace.kind == "sandbox",
                            busy = busyAction != null,
                            onOpenCompare = { compareRaceId = race.raceId },
                            onInspectDiff = { cand -> openCandidateDiff(race.raceId, cand) },
                            onVerifyCandidate = { cand ->
                                busyAction = "verify:${cand.id}"
                                errorMsg = null
                                notice = null
                                scope.launch {
                                    runCatching {
                                        MobileMoatOps.verifyRace(repository.rpc, profile, workspace.workspaceId, race.raceId, candidateId = cand.id, backend = verifierBackend)
                                    }.onSuccess {
                                        notice = "已完成 ${cand.label.ifBlank { cand.backend }} 的 :ro 独立校验并更新决策卡"
                                        reloadRaces()
                                    }.onFailure { errorMsg = it.message ?: ":ro 校验失败" }
                                    busyAction = null
                                }
                            },
                            onVerifyAll = {
                                busyAction = "verify-all:${race.raceId}"
                                errorMsg = null
                                notice = null
                                scope.launch {
                                    runCatching {
                                        MobileMoatOps.verifyRace(repository.rpc, profile, workspace.workspaceId, race.raceId, candidateId = null, backend = verifierBackend)
                                    }.onSuccess { res ->
                                        notice = "已完成 ${res.results.size} 路候选 :ro 校验并推送晨间决策卡到收件箱"
                                        reloadRaces()
                                    }.onFailure { errorMsg = it.message ?: "批量 :ro 校验失败" }
                                    busyAction = null
                                }
                            },
                            onEmitDecisionCard = {
                                busyAction = "card:${race.raceId}"
                                errorMsg = null
                                notice = null
                                scope.launch {
                                    runCatching {
                                        MobileMoatOps.emitRaceDecisionCard(repository.rpc, profile, workspace.workspaceId, race.raceId)
                                    }.onSuccess { card ->
                                        notice = card.summary.ifBlank { "已生成晨间决策卡并送入收件箱" }
                                        reloadRaces()
                                    }.onFailure { errorMsg = it.message ?: "生成决策卡失败" }
                                    busyAction = null
                                }
                            },
                            onAdopt = { cand -> adoptWinner(race.raceId, cand) },
                            onCleanup = { pendingCleanupRace = race },
                        )
                    }
                } else {
                    item {
                        Card(
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                val isSandbox = workspace.kind == "sandbox"
                                Text("一次性只读容器校验 (:ro Verifier)", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                                Text(
                                    "启动临时无外网 + 只读挂载容器，独立审计代码且物理无法篡改工作区。",
                                    style = MaterialTheme.typography.bodySmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                )
                                if (!isSandbox) {
                                    Text(
                                        "仅强隔离沙箱工作区支持 :ro 只读容器校验（当前工作区为主机目录，可在桌面端或改用沙箱工作区执行）。",
                                        style = MaterialTheme.typography.bodySmall,
                                        color = StudioColors.Warn,
                                    )
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    listOf("codex", "claude-code", "opencode", "agy").forEach { b ->
                                        FilterChip(selected = verifierBackend == b, onClick = { verifierBackend = b }, label = { Text(b) })
                                    }
                                }
                                Row(
                                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    listOf(
                                        "运行测试并检查回归",
                                        "安全边界与密钥泄漏审计",
                                        "代码质量与边界条件审查",
                                    ).forEach { preset ->
                                        AssistChip(onClick = { verifierPrompt = preset }, label = { Text(preset) })
                                    }
                                }
                                OutlinedTextField(
                                    value = verifierPrompt,
                                    onValueChange = { verifierPrompt = it },
                                    label = { Text("校验目标与检查项") },
                                    minLines = 2,
                                    maxLines = 5,
                                    modifier = Modifier.fillMaxWidth(),
                                )
                                Button(
                                    enabled = isSandbox && !verifierRunning && verifierPrompt.isNotBlank(),
                                    onClick = {
                                        verifierRunning = true
                                        errorMsg = null
                                        notice = null
                                        scope.launch {
                                            runCatching {
                                                MobileMoatOps.runReadOnlyVerifier(
                                                    rpc = repository.rpc,
                                                    profile = profile,
                                                    workspaceId = workspace.workspaceId,
                                                    backend = verifierBackend,
                                                    prompt = verifierPrompt,
                                                )
                                            }.onSuccess { res ->
                                                verifierResult = res
                                                notice = ":ro 校验完成 · 结论 ${res.verdict}"
                                            }.onFailure { errorMsg = it.message ?: ":ro 校验执行失败" }
                                            verifierRunning = false
                                        }
                                    },
                                    modifier = Modifier.fillMaxWidth(),
                                ) { Text(if (verifierRunning) "只读容器审计中（最长 180s）…" else "启动 :ro 只读校验") }
                            }
                        }
                    }

                    verifierResult?.let { vr ->
                        item { VerifierVerdictCard(vr) }
                    }
                }
                item { Spacer(Modifier.height(24.dp)) }
            }
        }
    }

    if (showStartRace) {
        StartRaceDialog(
            onDismiss = { showStartRace = false },
            onStart = { prompt, backends ->
                showStartRace = false
                busyAction = "start"
                errorMsg = null
                notice = null
                scope.launch {
                    runCatching { MobileMoatOps.startRace(repository.rpc, profile, workspace.workspaceId, prompt, backends) }
                        .onSuccess {
                            notice = "已发起 ${backends.size} 路并行竞速 (${backends.joinToString(" vs ")})"
                            reloadRaces()
                        }
                        .onFailure { errorMsg = it.message ?: "发起竞速失败" }
                    busyAction = null
                }
            },
        )
    }

    pendingCleanupRace?.let { target ->
        ConfirmRaceCleanupDialog(
            racePrompt = target.prompt,
            onDismiss = { pendingCleanupRace = null },
            onConfirm = {
                pendingCleanupRace = null
                busyAction = "clean:${target.raceId}"
                scope.launch {
                    runCatching { MobileMoatOps.cleanupRace(repository.rpc, profile, workspace.workspaceId, target.raceId) }
                        .onSuccess {
                            notice = "已清理竞速临时工作树"
                            reloadRaces()
                        }
                        .onFailure { errorMsg = it.message ?: "清理失败" }
                    busyAction = null
                }
            },
        )
    }

    val activeCand = previewCand
    val activeRaceId = previewRaceId
    if (activeCand != null && activeRaceId != null) {
        CandidateDiffPreviewDialog(
            candidate = activeCand,
            diffResult = previewDiff,
            loading = previewLoading,
            error = previewErr,
            canAdopt = activeCand.wsReady && !activeCand.removed && busyAction == null,
            onAdopt = { adoptWinner(activeRaceId, activeCand) },
            onDismiss = { previewCand = null },
        )
    }

    val compareRace = compareRaceId?.let { id -> races.firstOrNull { it.raceId == id } }
    if (compareRace != null) {
        RaceCompareSheet(
            rpc = repository.rpc,
            profile = profile,
            workspaceId = workspace.workspaceId,
            race = compareRace,
            busy = busyAction != null,
            onAdopt = { cand ->
                compareRaceId = null
                adoptWinner(compareRace.raceId, cand)
            },
            onDismiss = { compareRaceId = null },
        )
    }
}
