package ai.agentstudio.android.ui.assistant

import ai.agentstudio.android.data.AssistantSnapshot
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSummaryDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.MobileMoatOps
import ai.agentstudio.android.util.VoiceTtsController
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.Chat
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AssistantScreen(
    profile: ConsoleProfile,
    repository: StudioRepository,
    refreshSignal: Int,
    snapshotCache: LocalSnapshotCache? = null,
    onOpenChat: (sessionId: String, title: String) -> Unit,
) {
    val context = LocalContext.current; val haptic = LocalHapticFeedback.current; val scope = rememberCoroutineScope()
    val tts = remember(context) { VoiceTtsController(context) }
    val speakingKey by tts.speakingKey.collectAsState()
    DisposableEffect(tts) { onDispose { tts.shutdown() } }
    val cachedPair = remember(profile.id, snapshotCache) { snapshotCache?.loadAssistant(profile.id) }
    var snapshot by remember(profile.id) { mutableStateOf(cachedPair?.first ?: AssistantSnapshot()) }
    var searchQuery by remember(profile.id) { mutableStateOf("") }
    var searchResults by remember(profile.id) { mutableStateOf<List<SessionSummaryDto>?>(null) }
    var pane by remember { mutableStateOf("sessions") }
    var loading by remember { mutableStateOf(false) }
    var actionBusy by remember(profile.id) { mutableStateOf(false) }
    var noticeText by remember { mutableStateOf<String?>(null) }
    var errText by remember { mutableStateOf<String?>(null) }
    var modal by remember { mutableStateOf<String?>(null) }
    var pendingDeleteSched by remember { mutableStateOf<Pair<String, String>?>(null) }
    var pendingDeleteMem by remember { mutableStateOf<Pair<String, String>?>(null) }
    var refreshJob by remember { mutableStateOf<Job?>(null) }
    var searchJob by remember { mutableStateOf<Job?>(null) }

    fun refresh(clearError: Boolean = true) {
        refreshJob?.cancel()
        loading = true
        if (clearError) errText = null
        refreshJob = scope.launch {
            runCatching { repository.loadAssistant(profile) }
                .onSuccess {
                    snapshot = it
                    snapshotCache?.saveAssistant(profile.id, it)
                }
                .onFailure {
                    if (it is CancellationException) throw it
                    errText = it.message ?: "助手数据加载失败（显示本地缓存）"
                }
            loading = false
        }
    }

    fun runSearch(q: String) {
        searchQuery = q
        searchJob?.cancel()
        if (q.isBlank()) {
            searchResults = null
            return
        }
        searchJob = scope.launch {
            delay(280L)
            runCatching { MobileMoatOps.searchSessions(repository.rpc, profile, q) }
                .onSuccess { searchResults = it }
                .onFailure {
                    if (it is CancellationException) throw it
                    errText = it.message ?: "跨主机搜索会话失败"
                }
        }
    }

    LaunchedEffect(profile.id, profile.origin, refreshSignal) { refresh() }

    // UX-P0-2: Canonical backend/desktop keys use underscores (`assistant_name`, `assistant_soul`); read legacy dot keys as fallback.
    val displayName = remember(snapshot.memories) {
        snapshot.memories.firstOrNull { it.key == "assistant_name" || it.key == "assistant.name" }?.value?.ifBlank { null } ?: "Studio 助手"
    }
    val soulBody = remember(snapshot.memories) {
        snapshot.memories.firstOrNull { it.key == "assistant_soul" || it.key == "assistant.soul" }?.value.orEmpty()
    }
    val notes = remember(snapshot.memories) {
        snapshot.memories.filterNot {
            it.key == "assistant_name" || it.key == "assistant_soul" || it.key == "assistant.name" || it.key == "assistant.soul"
        }
    }
    val visibleSessions = searchResults ?: snapshot.recentSessions

    PullToRefreshBox(
        isRefreshing = loading,
        onRefresh = { refresh() },
        modifier = Modifier.fillMaxSize(),
    ) {
        LazyColumn(
            modifier = Modifier.fillMaxSize().padding(horizontal = 14.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            item {
                Column(
                    modifier = Modifier.fillMaxWidth().padding(top = 14.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Box(
                        modifier = Modifier.size(64.dp).clip(CircleShape)
                            .background(Brush.linearGradient(listOf(Color(0xFF4F46E5), Color(0xFF2563EB)))),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Default.AutoAwesome, contentDescription = null, tint = Color.White, modifier = Modifier.size(28.dp))
                    }
                    Text(displayName, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        Button(onClick = {
                            val sid = snapshot.homeSessionId ?: snapshot.recentSessions.firstOrNull { it.isSuperAgent }?.sessionId
                            if (!sid.isNullOrBlank()) onOpenChat(sid, displayName)
                            else errText = "尚未初始化常驻助手会话，请先刷新"
                        }) {
                            Icon(Icons.Default.Chat, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.size(6.dp))
                            Text("开始对话 · 语音/图片")
                        }
                        OutlinedButton(onClick = { refresh() }, enabled = !loading) { Text("刷新") }
                        val speakingBrief = speakingKey == "assistant-briefing"
                        FilledTonalButton(onClick = {
                            val patrolTxt = if (snapshot.patrol?.enabled == true) "自动巡检已开启，每 ${snapshot.patrol?.intervalMinutes ?: 15} 分钟执行。" else "自动巡检当前未开启。"
                            val sessCount = snapshot.recentSessions.size
                            val schedCount = snapshot.schedules.count { it.enabled }
                            val briefing = "$displayName 为你播报。$patrolTxt 当前共有 $sessCount 条最近会话，$schedCount 个已启用的定时任务，以及 ${notes.size} 条长期记忆。"
                            tts.toggleSpeak("assistant-briefing", briefing)
                        }) { Text(if (speakingBrief) "停止播报" else "语音播报") }
                    }
                }
            }

            item {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(selected = pane == "sessions", onClick = { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); pane = "sessions" }, label = { Text("会话") })
                    FilterChip(selected = pane == "schedules", onClick = { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); pane = "schedules" }, label = { Text("定时 (${snapshot.schedules.size})") })
                    FilterChip(selected = pane == "vault", onClick = { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); pane = "vault" }, label = { Text("SOUL & 记忆") })
                }
                noticeText?.let { Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall) }
                errText?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }

            when (pane) {
                "sessions" -> {
                    item {
                        Card(
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column(Modifier.weight(1f)) {
                                        Text("定时自动巡检", fontWeight = FontWeight.Medium)
                                        Text(
                                            "每 ${snapshot.patrol?.intervalMinutes ?: 15} 分钟汇总跨工作区任务与 PR",
                                            style = MaterialTheme.typography.bodySmall,
                                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                                        )
                                    }
                                    Switch(
                                        checked = snapshot.patrol?.enabled == true,
                                        enabled = !actionBusy,
                                        onCheckedChange = { on ->
                                            if (actionBusy) return@Switch
                                            actionBusy = true
                                            scope.launch {
                                                runCatching { repository.togglePatrol(profile, on, snapshot.patrol?.intervalMinutes ?: 15) }
                                                    .onSuccess { refresh() }
                                                    .onFailure { errText = it.message ?: "切换巡检失败" }
                                                actionBusy = false
                                            }
                                        },
                                    )
                                }
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    OutlinedTextField(
                                        value = searchQuery,
                                        onValueChange = { runSearch(it) },
                                        placeholder = { Text("跨主机搜索会话 / 分支 / 模型…") },
                                        singleLine = true,
                                        modifier = Modifier.weight(1f),
                                    )
                                    FilledTonalButton(
                                        enabled = !actionBusy,
                                        onClick = {
                                            if (actionBusy) return@FilledTonalButton
                                            actionBusy = true
                                            noticeText = null
                                            errText = null
                                            scope.launch {
                                                runCatching { MobileMoatOps.pushMorningDigest(repository.rpc, profile) }
                                                    .onSuccess { noticeText = "已推送今日简报到通知通道" }
                                                    .onFailure { errText = it.message ?: "推送简报失败" }
                                                actionBusy = false
                                            }
                                        },
                                    ) { Text("推简报") }
                                }
                            }
                        }
                    }

                    items(visibleSessions, key = { it.sessionId }) { s ->
                        Card(
                            onClick = { onOpenChat(s.sessionId, s.title.ifBlank { s.workspaceName ?: s.sessionId }) },
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Text(s.title.ifBlank { "会话 ${s.sessionId.take(8)}" }, fontWeight = FontWeight.Medium)
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    s.workspaceName?.takeIf { it.isNotBlank() }?.let {
                                        Text(it, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                    if (s.isSuperAgent) Text("Super Agent", style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent)
                                    if (s.pendingApproval) Text("待审批", style = MaterialTheme.typography.labelSmall, color = StudioColors.Danger)
                                }
                            }
                        }
                    }
                }

                "schedules" -> {
                    item {
                        OutlinedButton(onClick = { modal = "schedule" }, modifier = Modifier.fillMaxWidth()) {
                            Icon(Icons.Default.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.size(6.dp))
                            Text("新建定时任务")
                        }
                    }
                    items(snapshot.schedules, key = { it.id }) { sc ->
                        Card(
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(modifier = Modifier.fillMaxWidth().padding(14.dp), verticalAlignment = Alignment.CenterVertically) {
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                    Text(sc.title, fontWeight = FontWeight.SemiBold)
                                    Text(
                                        sc.scheduleLabel ?: sc.prompt.take(64),
                                        style = MaterialTheme.typography.bodySmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
                                Switch(
                                    checked = sc.enabled,
                                    enabled = !actionBusy,
                                    onCheckedChange = { on ->
                                        if (actionBusy) return@Switch
                                        actionBusy = true
                                        scope.launch {
                                            runCatching { repository.toggleSchedule(profile, sc.id, on) }
                                                .onSuccess { refresh() }
                                                .onFailure { errText = it.message ?: "切换定时状态失败" }
                                            actionBusy = false
                                        }
                                    },
                                )
                                IconButton(enabled = !actionBusy, onClick = { pendingDeleteSched = sc.id to sc.title }) {
                                    Icon(Icons.Default.Delete, contentDescription = "删除定时任务", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                        }
                    }
                }

                "vault" -> {
                    item {
                        Card(
                            onClick = { modal = "soul" },
                            colors = CardDefaults.cardColors(containerColor = Color(0xFF991B1B)),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                Text("SOUL · 人格与工作准则", color = Color.White, fontWeight = FontWeight.Bold)
                                Text(
                                    soulBody.ifBlank { "未设置，点击编辑助手人格与沟通风格。" },
                                    color = Color.White.copy(alpha = 0.88f),
                                    style = MaterialTheme.typography.bodySmall,
                                    maxLines = 4,
                                )
                            }
                        }
                    }
                    item {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text("长期记忆 (${notes.size})", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                            TextButton(onClick = { modal = "memory" }) { Text("+ 新增记忆") }
                        }
                    }
                    items(notes, key = { it.memoryId }) { m ->
                        Card(
                            colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth().padding(12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                    Text("${m.category} · ${m.key}", style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent)
                                    Text(m.value, style = MaterialTheme.typography.bodySmall)
                                }
                                IconButton(enabled = !actionBusy, onClick = { pendingDeleteMem = m.memoryId to m.key }) {
                                    Icon(Icons.Default.Delete, contentDescription = "删除记忆", tint = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                            }
                        }
                    }
                }
            }
            item { Spacer(Modifier.height(20.dp)) }
        }
    }

    if (modal == "schedule") {
        AssistantScheduleDialog(
            onDismiss = { modal = null },
            onCreate = { title, prompt, interval ->
                if (actionBusy) return@AssistantScheduleDialog
                actionBusy = true
                modal = null
                scope.launch {
                    runCatching { repository.createSchedule(profile, title, prompt, interval) }
                        .onSuccess { refresh() }
                        .onFailure { errText = it.message ?: "创建定时任务失败" }
                    actionBusy = false
                }
            },
        )
    }

    if (modal == "soul") {
        AssistantSoulDialog(
            displayName = displayName,
            soulBody = soulBody,
            onDismiss = { modal = null },
            onSave = { newName, newSoul ->
                if (actionBusy) return@AssistantSoulDialog
                actionBusy = true
                modal = null
                scope.launch {
                    runCatching {
                        if (newName.isNotEmpty() && newName != displayName) {
                            repository.saveSoulOrMemory(profile, "assistant_name", newName, "preference")
                        }
                        repository.saveSoulOrMemory(profile, "assistant_soul", newSoul, "preference")
                    }.onSuccess {
                        noticeText = "已同步助手身份与 SOUL"
                        refresh()
                    }.onFailure { errText = it.message ?: "保存 SOUL 失败" }
                    actionBusy = false
                }
            },
        )
    }

    if (modal == "memory") {
        AssistantMemoryDialog(
            onDismiss = { modal = null },
            onSave = { k, v ->
                if (actionBusy) return@AssistantMemoryDialog
                actionBusy = true
                modal = null
                scope.launch {
                    runCatching { repository.saveSoulOrMemory(profile, k, v, "fact") }
                        .onSuccess { refresh() }
                        .onFailure { errText = it.message ?: "保存记忆失败" }
                    actionBusy = false
                }
            },
        )
    }

    pendingDeleteSched?.let { delSched ->
        AssistantDestructiveConfirmDialog(
            title = "确认删除定时任务？",
            message = "将永久删除定时任务「${delSched.second}」。",
            confirmLabel = "删除",
            onDismiss = { pendingDeleteSched = null },
            onConfirm = {
                if (actionBusy) return@AssistantDestructiveConfirmDialog
                actionBusy = true
                pendingDeleteSched = null
                scope.launch {
                    runCatching { MobileMoatOps.deleteSchedule(repository.rpc, profile, delSched.first) }
                        .onSuccess { noticeText = "已删除定时任务「${delSched.second}」"; refresh() }
                        .onFailure { errText = it.message ?: "删除定时任务失败" }
                    actionBusy = false
                }
            },
        )
    }

    pendingDeleteMem?.let { delMem ->
        AssistantDestructiveConfirmDialog(
            title = "确认移除长期记忆？",
            message = "将移除记忆条目「${delMem.second}」。",
            confirmLabel = "移除",
            onDismiss = { pendingDeleteMem = null },
            onConfirm = {
                if (actionBusy) return@AssistantDestructiveConfirmDialog
                actionBusy = true
                pendingDeleteMem = null
                scope.launch {
                    runCatching { MobileMoatOps.removeMemory(repository.rpc, profile, delMem.first) }
                        .onSuccess { noticeText = "已移除记忆「${delMem.second}」"; refresh() }
                        .onFailure { errText = it.message ?: "删除记忆失败" }
                    actionBusy = false
                }
            },
        )
    }
}
