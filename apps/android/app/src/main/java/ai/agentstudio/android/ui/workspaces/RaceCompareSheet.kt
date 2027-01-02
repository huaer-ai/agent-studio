package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobileMoatOps
import ai.agentstudio.android.util.ParallelRaceDto
import ai.agentstudio.android.util.RaceCandidateDto
import ai.agentstudio.android.util.RaceDiffResultDto
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.util.Locale

private data class RaceDiffFileSection(
    val path: String,
    val lines: List<String>,
)

private fun splitUnifiedDiffByFile(raw: String): List<RaceDiffFileSection> {
    if (raw.isBlank()) return emptyList()
    val sections = ArrayList<RaceDiffFileSection>()
    var currentPath = "变更内容"
    var currentLines = ArrayList<String>()
    for (line in raw.replace("\r\n", "\n").split('\n')) {
        if (line.startsWith("diff --git ")) {
            if (currentLines.isNotEmpty()) sections += RaceDiffFileSection(currentPath, currentLines)
            val bPath = line.substringAfter(" b/", "").trim()
            currentPath = bPath.ifBlank { "变更文件" }
            currentLines = ArrayList()
            currentLines.add(line)
        } else {
            currentLines.add(line)
        }
    }
    if (currentLines.isNotEmpty()) sections += RaceDiffFileSection(currentPath, currentLines)
    return sections
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RaceCompareSheet(
    rpc: StudioRpcClient,
    profile: ConsoleProfile,
    workspaceId: String,
    race: ParallelRaceDto,
    busy: Boolean,
    onAdopt: (RaceCandidateDto) -> Unit,
    onDismiss: () -> Unit,
) {
    val dark = isSystemInDarkTheme()
    val readyCandidates = remember(race) {
        race.candidates.filter { it.wsReady && !it.removed }.ifEmpty { race.candidates }
    }
    var selectedCandId by remember(race.raceId) {
        mutableStateOf(
            race.recommendedCandidateId
                ?: race.adoptedCandidateId
                ?: readyCandidates.firstOrNull()?.id.orEmpty(),
        )
    }
    val diffCache = remember(race.raceId) { mutableStateMapOf<String, RaceDiffResultDto>() }
    var loadingDiff by remember(race.raceId) { mutableStateOf(false) }
    var diffError by remember(race.raceId) { mutableStateOf<String?>(null) }
    var diffReloadNonce by remember(race.raceId) { mutableIntStateOf(0) }
    var selectedFilePath by remember(race.raceId, selectedCandId) { mutableStateOf<String?>(null) }

    val activeCand = race.candidates.firstOrNull { it.id == selectedCandId } ?: readyCandidates.firstOrNull()

    LaunchedEffect(race.raceId, activeCand?.id, diffReloadNonce) {
        loadingDiff = false
        diffError = null
        val cand = activeCand ?: return@LaunchedEffect
        if (!cand.wsReady || cand.removed) return@LaunchedEffect
        if (diffCache.containsKey(cand.id) && diffReloadNonce == 0) return@LaunchedEffect
        loadingDiff = true
        try {
            runCatching { MobileMoatOps.loadCandidateDiff(rpc, profile, workspaceId, race.raceId, cand.id) }
                .onSuccess { diffCache[cand.id] = it }
                .onFailure { diffError = it.message ?: "加载候选 Diff 失败" }
        } finally {
            loadingDiff = false
        }
    }

    val activeDiff = activeCand?.let { diffCache[it.id] }
    val fileSections = remember(activeDiff?.diff) { splitUnifiedDiffByFile(activeDiff?.diff.orEmpty()) }
    val visibleLines = remember(fileSections, selectedFilePath) {
        val target = if (selectedFilePath == null) fileSections else fileSections.filter { it.path == selectedFilePath }
        target.flatMap { it.lines }.take(500)
    }

    ModalBottomSheet(onDismissRequest = onDismiss) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 640.dp)
                .padding(horizontal = 14.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                Text("多模型竞速对比矩阵", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                if (activeCand != null && activeCand.wsReady && !activeCand.removed) {
                    TextButton(enabled = !loadingDiff, onClick = { diffCache.remove(activeCand.id); diffReloadNonce += 1 }) { Text("刷新 Diff") }
                }
            }
            Text(race.prompt.take(90), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant, maxLines = 2)

            // Compact Scorecard Matrix across all candidates
            Row(
                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                for (c in race.candidates) {
                    val isRec = race.recommendedCandidateId == c.id
                    val isAdopted = race.adoptedCandidateId == c.id
                    val isSel = activeCand?.id == c.id
                    val verdict = c.verifierResult?.verdict
                    val verdictColor = when (verdict) {
                        "pass" -> StudioColors.Ok
                        "fail" -> StudioColors.Danger
                        "needs_human" -> StudioColors.Warn
                        else -> MaterialTheme.colorScheme.onSurfaceVariant
                    }
                    Surface(
                        onClick = { selectedCandId = c.id },
                        color = if (isSel) StudioColors.Accent.copy(alpha = 0.16f) else MaterialTheme.colorScheme.surfaceContainerLow,
                        shape = RoundedCornerShape(10.dp),
                        modifier = Modifier.width(156.dp),
                    ) {
                        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                            Text(
                                text = buildString {
                                    if (isRec) append("★ ")
                                    append(c.label.ifBlank { c.backend })
                                    if (isAdopted) append(" ✓")
                                },
                                style = MaterialTheme.typography.labelMedium,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                            )
                            val dm = c.diffSummary?.let { "${it.changedFiles} 文件 +${it.addedLines}/-${it.deletions}" } ?: c.state
                            Text(dm, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
                            val cost = c.usageSummary?.costUsd?.takeIf { it > 0 }?.let { String.format(Locale.US, "$%.3f", it) } ?: "—"
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text(cost, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                Text(verdict?.uppercase() ?: "未验", style = MaterialTheme.typography.labelSmall, color = verdictColor, fontWeight = FontWeight.SemiBold)
                            }
                        }
                    }
                }
            }

            if (fileSections.size > 1) {
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    FilterChip(selected = selectedFilePath == null, onClick = { selectedFilePath = null }, label = { Text("全部文件 (${fileSections.size})") })
                    for (sec in fileSections) {
                        val shortName = sec.path.substringAfterLast('/')
                        FilterChip(selected = selectedFilePath == sec.path, onClick = { selectedFilePath = sec.path }, label = { Text(shortName) })
                    }
                }
            }

            if (loadingDiff) LinearProgressIndicator(Modifier.fillMaxWidth())
            diffError?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

            Surface(
                color = if (dark) Color(0xFF0E1016) else Color(0xFFF8FAFC),
                shape = RoundedCornerShape(10.dp),
                modifier = Modifier.fillMaxWidth().weight(1f, fill = true).heightIn(min = 180.dp),
            ) {
                if (!loadingDiff && visibleLines.isEmpty()) {
                    val emptyMsg = when {
                        activeCand == null -> "暂无候选方案。"
                        activeCand.removed -> "该候选临时工作树已清理。"
                        !activeCand.spawnError.isNullOrBlank() -> "启动失败：${activeCand.spawnError}"
                        !activeCand.wsReady -> "候选仍在准备中（状态：${activeCand.state}）。"
                        else -> "该候选工作树暂无 Diff 输出。"
                    }
                    Box(Modifier.fillMaxSize().padding(16.dp), contentAlignment = Alignment.Center) {
                        Text(emptyMsg, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    }
                } else {
                    LazyColumn(modifier = Modifier.fillMaxSize().padding(vertical = 4.dp)) {
                        items(visibleLines) { line ->
                            val bg = when {
                                line.startsWith("diff --git ") -> if (dark) Color(0xFF1F2937) else Color(0xFFE2E8F0)
                                line.startsWith("+") && !line.startsWith("+++") -> if (dark) Color(0xFF143822) else Color(0xFFE6F8EC)
                                line.startsWith("-") && !line.startsWith("---") -> if (dark) Color(0xFF3E1818) else Color(0xFFFDECEC)
                                line.startsWith("@@") -> if (dark) Color(0xFF1B2B44) else Color(0xFFE8F0FE)
                                else -> Color.Transparent
                            }
                            Text(
                                text = line,
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.sp,
                                lineHeight = 15.sp,
                                fontWeight = if (line.startsWith("diff --git ")) FontWeight.SemiBold else FontWeight.Normal,
                                modifier = Modifier.fillMaxWidth().background(bg).padding(horizontal = 8.dp, vertical = 1.dp),
                            )
                        }
                    }
                }
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                TextButton(onClick = onDismiss) { Text("关闭") }
                if (activeCand != null && activeCand.wsReady && !activeCand.removed && race.adoptedCandidateId == null) {
                    Button(enabled = !busy, onClick = { onAdopt(activeCand) }) {
                        Text("采纳 ${activeCand.label.ifBlank { activeCand.backend }}")
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}
