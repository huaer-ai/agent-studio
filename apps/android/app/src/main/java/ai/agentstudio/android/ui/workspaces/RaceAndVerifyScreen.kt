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
import androidx.fragment.app.FragmentActivity
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RaceAndVerifyScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspace: WorkspaceDto,
    onBack: () -> Unit,
) {
    val context = LocalContext.current
    val activity = context as? FragmentActivity
    val scope = rememberCoroutineScope()

    var activeTab by remember { mutableStateOf("race") }
    var races by remember { mutableStateOf<List<ParallelRaceDto>>(emptyList()) }
    var loading by remember { mutableStateOf(false) }
    var busyAction by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    var showStartRace by remember { mutableStateOf(false) }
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

    fun reloadRaces() {
        loading = true
        errorMsg = null
        scope.launch {
            runCatching { MobileMoatOps.listRaces(repository.rpc, profile, workspace.workspaceId) }
                .onSuccess { races = it }
                .onFailure { errorMsg = it.message ?: "加载并行竞速列表失败" }
            loading = false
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
        if (profile.requireBiometricForApprovals && activity != null) {
            BiometricGate.confirm(
                activity = activity,
                title = "确认采纳竞速方案",
                subtitle = "${cand.label.ifBlank { cand.backend }} -> ${workspace.name}",
                onSuccess = { executeAdopt() },
                onError = { errorMsg = it },
            )
        } else {
            executeAdopt()
        }
    }

    LaunchedEffect(profile.id, profile.origin, workspace.workspaceId) { reloadRaces() }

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
                            busy = busyAction != null,
                            onInspectDiff = { cand -> openCandidateDiff(race.raceId, cand) },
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
                                    listOf("codex", "claude-code", "opencode", "agy", "dsh").forEach { b ->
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
}

@Composable
private fun RaceCard(
    race: ParallelRaceDto,
    busy: Boolean,
    onInspectDiff: (RaceCandidateDto) -> Unit,
    onAdopt: (RaceCandidateDto) -> Unit,
    onCleanup: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(race.prompt.take(72), style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.weight(1f))
                Text(
                    race.status,
                    style = MaterialTheme.typography.labelSmall,
                    color = when (race.status) {
                        "adopted" -> StudioColors.Ok
                        "running" -> StudioColors.Accent
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
            }
            for (c in race.candidates) {
                val isWinner = race.adoptedCandidateId == c.id
                Surface(
                    color = if (isWinner) StudioColors.Ok.copy(alpha = 0.12f) else MaterialTheme.colorScheme.surfaceContainerLow,
                    shape = MaterialTheme.shapes.small,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                            Text(
                                "${c.label.ifBlank { c.backend }}${if (isWinner) " [已采纳]" else ""}",
                                style = MaterialTheme.typography.labelLarge,
                                fontWeight = FontWeight.SemiBold,
                            )
                            Text(c.state, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                        val diffMeta = c.diffSummary?.let { "${it.changedFiles} 文件 (+${it.insertions}/-${it.deletions})" } ?: "等待变更"
                        val costMeta = c.usageSummary?.costUsd?.takeIf { it > 0 }?.let { " · $${"%.3f".format(it)}" } ?: ""
                        Text("$diffMeta$costMeta", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
                        c.spawnError?.takeIf { it.isNotBlank() }?.let {
                            Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
                        }
                        if (c.wsReady && !c.removed) {
                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                OutlinedButton(enabled = !busy, onClick = { onInspectDiff(c) }) { Text("查看 Diff") }
                                if (race.adoptedCandidateId == null) {
                                    FilledTonalButton(enabled = !busy, onClick = { onAdopt(c) }) { Text("采纳") }
                                }
                            }
                        }
                    }
                }
            }
            if (race.cleanedAt.isNullOrBlank()) {
                Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                    TextButton(enabled = !busy, onClick = onCleanup) { Text("清理临时 Worktree") }
                }
            }
        }
    }
}

@Composable
private fun VerifierVerdictCard(vr: VerifierResultDto) {
    val tone = when (vr.verdict) {
        "pass" -> StudioColors.Ok
        "fail" -> StudioColors.Danger
        else -> StudioColors.Warn
    }
    Card(
        colors = CardDefaults.cardColors(containerColor = tone.copy(alpha = 0.12f)),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                Text("结论：${vr.verdict.uppercase()}", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.Bold, color = tone)
                Text(
                    "exit=${vr.exitCode}${if (vr.costUsd > 0) " · $${"%.3f".format(vr.costUsd)}" else ""}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                )
            }
            Text(vr.summary, style = MaterialTheme.typography.bodySmall)
            if (vr.findings.isNotEmpty()) {
                Text("发现项 (${vr.findings.size})", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                for (f in vr.findings) {
                    Text("• $f", style = MaterialTheme.typography.bodySmall)
                }
            }
            if (vr.commandsRun.isNotEmpty()) {
                Text("已执行命令", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                for (cmd in vr.commandsRun.take(8)) {
                    Text("$ $cmd", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
                }
            }
        }
    }
}
