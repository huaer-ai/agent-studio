package ai.agentstudio.android.ui.assistant

import ai.agentstudio.android.data.AssistantSnapshot
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSummaryDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.MobileMoatOps
import ai.agentstudio.android.util.MobileWireOps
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
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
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
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val cachedPair = remember(profile.id, snapshotCache) { snapshotCache?.loadAssistant(profile.id) }
    var snapshot by remember(profile.id) { mutableStateOf(cachedPair?.first ?: AssistantSnapshot()) }
    var searchQuery by remember { mutableStateOf("") }
    var searchResults by remember { mutableStateOf<List<SessionSummaryDto>?>(null) }
    var pane by remember { mutableStateOf("sessions") }
    var loading by remember { mutableStateOf(false) }
    var noticeText by remember { mutableStateOf<String?>(null) }
    var errText by remember { mutableStateOf<String?>(null) }
    var modal by remember { mutableStateOf<String?>(null) }
    var refreshJob by remember { mutableStateOf<Job?>(null) }
    var searchJob by remember { mutableStateOf<Job?>(null) }

    fun refresh() {
        refreshJob?.cancel()
        loading = true
        errText = null
        refreshJob = scope.launch {
            runCatching { MobileWireOps.loadAssistantLive(repository.rpc, profile) }
                .onSuccess {
                    snapshot = it
                    snapshotCache?.saveAssistant(profile.id, it)
                }
                .onFailure { errText = it.message ?: "助手数据加载失败" }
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
                .onFailure { errText = it.message ?: "跨主机搜索会话失败" }
        }
    }

    LaunchedEffect(profile.id, profile.origin, refreshSignal) { refresh() }

    val displayName = remember(snapshot.memories) {
        snapshot.memories.firstOrNull { it.key == "assistant.name" }?.value?.ifBlank { null } ?: "Studio 助手"
    }
    val soulBody = remember(snapshot.memories) {
        snapshot.memories.firstOrNull { it.key == "assistant.soul" }?.value.orEmpty()
    }
    val notes = remember(snapshot.memories) {
        snapshot.memories.filterNot { it.key == "assistant.name" || it.key == "assistant.soul" }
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
                    }
                }
            }

            item {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    FilterChip(
                        selected = pane == "sessions",
                        onClick = { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); pane = "sessions" },
                        label = { Text("会话") },
                    )
                    FilterChip(
                        selected = pane == "schedules",
                        onClick = { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); pane = "schedules" },
                        label = { Text("定时 (${snapshot.schedules.size})") },
                    )
                    FilterChip(
                        selected = pane == "vault",
                        onClick = { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); pane = "vault" },
                        label = { Text("SOUL & 记忆") },
                    )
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
                                        onCheckedChange = { on ->
                                            scope.launch {
                                                runCatching { repository.togglePatrol(profile, on, snapshot.patrol?.intervalMinutes ?: 15) }
                                                refresh()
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
                                        onClick = {
                                            noticeText = null
                                            errText = null
                                            scope.launch {
                                                runCatching { MobileMoatOps.pushMorningDigest(repository.rpc, profile) }
                                                    .onSuccess { noticeText = "已推送今日简报到通知通道" }
                                                    .onFailure { errText = it.message ?: "推送简报失败" }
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
                                    onCheckedChange = { on ->
                                        scope.launch {
                                            runCatching { MobileWireOps.toggleScheduleLive(repository.rpc, profile, sc.id, on) }
                                                .onFailure { errText = it.message ?: "切换定时状态失败" }
                                            refresh()
                                        }
                                    },
                                )
                                IconButton(
                                    onClick = {
                                        scope.launch {
                                            runCatching { MobileMoatOps.deleteSchedule(repository.rpc, profile, sc.id) }
                                                .onSuccess { noticeText = "已删除定时任务「${sc.title}」" }
                                                .onFailure { errText = it.message ?: "删除定时任务失败" }
                                            refresh()
                                        }
                                    },
                                ) {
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
                                IconButton(
                                    onClick = {
                                        scope.launch {
                                            runCatching { MobileMoatOps.removeMemory(repository.rpc, profile, m.memoryId) }
                                                .onSuccess { noticeText = "已移除记忆「${m.key}」" }
                                                .onFailure { errText = it.message ?: "删除记忆失败" }
                                            refresh()
                                        }
                                    },
                                ) {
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
        var title by remember { mutableStateOf("") }
        var prompt by remember { mutableStateOf("") }
        var mins by remember { mutableStateOf("60") }
        AlertDialog(
            onDismissRequest = { modal = null },
            title = { Text("新建定时任务") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(value = title, onValueChange = { title = it }, label = { Text("名称") }, singleLine = true)
                    OutlinedTextField(value = prompt, onValueChange = { prompt = it }, label = { Text("执行指令") }, minLines = 2)
                    OutlinedTextField(value = mins, onValueChange = { mins = it.filter(Char::isDigit) }, label = { Text("间隔（分钟）") }, singleLine = true)
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        modal = null
                        val interval = mins.toIntOrNull()?.coerceIn(5, 10080) ?: 60
                        scope.launch {
                            runCatching { MobileWireOps.createScheduleLive(repository.rpc, profile, title.trim(), prompt.trim(), interval) }
                                .onFailure { errText = it.message ?: "创建定时任务失败" }
                            refresh()
                        }
                    },
                    enabled = title.isNotBlank() && prompt.isNotBlank(),
                ) { Text("创建") }
            },
            dismissButton = { TextButton(onClick = { modal = null }) { Text("取消") } },
        )
    }

    if (modal == "soul") {
        var draft by remember(soulBody) { mutableStateOf(soulBody) }
        AlertDialog(
            onDismissRequest = { modal = null },
            title = { Text("编辑 SOUL 人格准则") },
            text = { OutlinedTextField(value = draft, onValueChange = { draft = it }, minLines = 4, modifier = Modifier.fillMaxWidth()) },
            confirmButton = {
                Button(
                    onClick = {
                        modal = null
                        scope.launch {
                            runCatching { repository.saveSoulOrMemory(profile, "assistant.soul", draft.trim(), "preference") }.onFailure { errText = it.message }
                            refresh()
                        }
                    },
                    enabled = draft.trim().isNotEmpty(),
                ) { Text("保存") }
            },
            dismissButton = { TextButton(onClick = { modal = null }) { Text("取消") } },
        )
    }

    if (modal == "memory") {
        var k by remember { mutableStateOf("") }
        var v by remember { mutableStateOf("") }
        AlertDialog(
            onDismissRequest = { modal = null },
            title = { Text("新增长期记忆") },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedTextField(value = k, onValueChange = { k = it }, label = { Text("键名") }, singleLine = true)
                    OutlinedTextField(value = v, onValueChange = { v = it }, label = { Text("内容（禁填明文密钥）") }, minLines = 2)
                }
            },
            confirmButton = {
                Button(
                    onClick = {
                        modal = null
                        scope.launch {
                            runCatching { repository.saveSoulOrMemory(profile, k.trim(), v.trim(), "fact") }.onFailure { errText = it.message }
                            refresh()
                        }
                    },
                    enabled = k.isNotBlank() && v.isNotBlank(),
                ) { Text("保存") }
            },
            dismissButton = { TextButton(onClick = { modal = null }) { Text("取消") } },
        )
    }
}
