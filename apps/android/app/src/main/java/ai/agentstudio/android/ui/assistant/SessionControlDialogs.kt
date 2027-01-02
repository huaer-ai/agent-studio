package ai.agentstudio.android.ui.assistant

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.AvailableModelsDto
import ai.agentstudio.android.util.ForkedSessionResult
import ai.agentstudio.android.util.MobileSessionOps
import ai.agentstudio.android.util.QueuedPromptDto
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@Composable
fun ModelSwitcherDialog(
    profile: ConsoleProfile,
    repository: StudioRepository,
    sessionId: String,
    onDismiss: () -> Unit,
    onSwitched: (String) -> Unit,
    onForkToNewSession: ((ForkedSessionResult) -> Unit)? = null,
) {
    val scope = rememberCoroutineScope()
    var catalog by remember { mutableStateOf<AvailableModelsDto?>(null) }
    var selectedBackend by remember { mutableStateOf("") }
    var selectedModel by remember { mutableStateOf("") }
    var selectedEffort by remember { mutableStateOf("") }
    var forkRequiredInfo by remember { mutableStateOf<String?>(null) }
    var busy by remember { mutableStateOf(true) }
    var err by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(sessionId) {
        busy = true
        err = null
        runCatching { MobileSessionOps.loadAvailableModels(repository.rpc, profile, sessionId) }
            .onSuccess { dto ->
                catalog = dto
                selectedBackend = dto.current.backend.ifBlank { dto.backends.firstOrNull()?.id.orEmpty() }
                val activeBackendObj = dto.backends.firstOrNull { it.id == selectedBackend }
                selectedModel = dto.current.model.ifBlank { activeBackendObj?.defaultModel.orEmpty() }
                selectedEffort = dto.current.reasoningEffort
            }
            .onFailure { err = it.message ?: "读取可用模型失败" }
        busy = false
    }

    val activeBackendObj = catalog?.backends?.firstOrNull { it.id == selectedBackend }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("切换会话后端与模型") },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (busy && catalog == null) LinearProgressIndicator(Modifier.fillMaxWidth())
                catalog?.let { dto ->
                    Text("后端（Provider）", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for (b in dto.backends) {
                            FilterChip(
                                selected = selectedBackend == b.id,
                                onClick = {
                                    selectedBackend = b.id
                                    selectedModel = b.defaultModel
                                },
                                label = { Text(b.label) },
                            )
                        }
                    }

                    Text("模型", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                    OutlinedTextField(
                        value = selectedModel,
                        onValueChange = { selectedModel = it },
                        singleLine = true,
                        modifier = Modifier.fillMaxWidth(),
                        placeholder = { Text("选择下方或手动输入模型 ID") },
                    )
                    if (activeBackendObj != null && activeBackendObj.models.isNotEmpty()) {
                        Row(
                            modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            for (m in activeBackendObj.models.take(10)) {
                                AssistChip(
                                    onClick = { selectedModel = m },
                                    label = { Text(m, fontFamily = FontFamily.Monospace) },
                                )
                            }
                        }
                    }

                    Text("推理深度（可选）", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (eff in listOf("", "low", "medium", "high")) {
                            FilterChip(
                                selected = selectedEffort == eff,
                                onClick = { selectedEffort = eff },
                                label = { Text(eff.ifBlank { "默认" }) },
                            )
                        }
                    }
                }
                forkRequiredInfo?.let { info ->
                    Card(colors = CardDefaults.cardColors(containerColor = StudioColors.Warn.copy(alpha = 0.14f))) {
                        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(info, style = MaterialTheme.typography.bodySmall, color = StudioColors.Warn)
                            if (onForkToNewSession != null) {
                                FilledTonalButton(
                                    enabled = !busy,
                                    onClick = {
                                        busy = true
                                        err = null
                                        scope.launch {
                                            runCatching {
                                                MobileSessionOps.forkSession(
                                                    repository.rpc, profile, sessionId,
                                                    title = "Fork · $selectedBackend",
                                                    backend = selectedBackend,
                                                    model = selectedModel.trim(),
                                                    reasoningEffort = selectedEffort.ifBlank { null },
                                                )
                                            }
                                                .onSuccess { res -> onForkToNewSession(res) }
                                                .onFailure { err = it.message ?: "分叉并切换失败"; busy = false }
                                        }
                                    },
                                ) { Text("以此模型分叉新会话") }
                            }
                        }
                    }
                }
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }
        },
        confirmButton = {
            Button(
                enabled = !busy && selectedBackend.isNotBlank() && selectedModel.isNotBlank(),
                onClick = {
                    busy = true
                    err = null
                    forkRequiredInfo = null
                    scope.launch {
                        runCatching {
                            MobileSessionOps.switchModel(
                                repository.rpc, profile, sessionId,
                                backend = selectedBackend,
                                model = selectedModel.trim(),
                                reasoningEffort = selectedEffort.ifBlank { null },
                            )
                        }
                            .onSuccess { res ->
                                when (res.mode) {
                                    "fork_required" -> {
                                        forkRequiredInfo = "当前会话已运行在 ${res.previousBackend.ifBlank { "另一后端" }}，跨后端切换为 $selectedBackend 需要分叉新会话承接上下文。"
                                        busy = false
                                    }
                                    "next_turn" -> onSwitched("已设为下一轮生效：${res.backend} / ${res.model}")
                                    "superseded", "unknown" -> {
                                        err = res.reason.ifBlank { "模型切换未立即生效 (${res.mode})，请确认会话状态后重试。" }
                                        busy = false
                                    }
                                    else -> onSwitched("已切换为 ${res.backend} / ${res.model}")
                                }
                            }
                            .onFailure { err = it.message ?: "切换模型失败"; busy = false }
                    }
                },
            ) { Text("应用切换") }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text("取消") }
        },
    )
}

@Composable
fun SessionForkDialog(
    profile: ConsoleProfile,
    repository: StudioRepository,
    sessionId: String,
    currentTitle: String,
    onDismiss: () -> Unit,
    onForked: (ForkedSessionResult) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var title by remember { mutableStateOf("Fork · ${currentTitle.ifBlank { sessionId.take(8) }}") }
    var note by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("分叉当前会话 (Fork)") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(
                    "将在同一工作区创建新会话并自动承接最近对话上下文，不影响原会话进度。",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    label = { Text("新会话标题") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = note,
                    onValueChange = { note = it },
                    label = { Text("分叉目标或补充指令（可选）") },
                    minLines = 2,
                    maxLines = 4,
                    modifier = Modifier.fillMaxWidth(),
                )
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }
        },
        confirmButton = {
            Button(
                enabled = !busy && title.isNotBlank(),
                onClick = {
                    busy = true
                    err = null
                    scope.launch {
                        runCatching { MobileSessionOps.forkSession(repository.rpc, profile, sessionId, title, note) }
                            .onSuccess { res -> onForked(res) }
                            .onFailure { err = it.message ?: "分叉会话失败"; busy = false }
                    }
                },
            ) { Text(if (busy) "分叉中…" else "创建并跳转") }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text("取消") }
        },
    )
}

@Composable
fun PromptQueueDialog(
    profile: ConsoleProfile,
    repository: StudioRepository,
    sessionId: String,
    onDismiss: () -> Unit,
    onSteered: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var items by remember { mutableStateOf<List<QueuedPromptDto>>(emptyList()) }
    var draft by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(true) }
    var err by remember { mutableStateOf<String?>(null) }

    fun reload() {
        busy = true
        err = null
        scope.launch {
            runCatching { MobileSessionOps.loadPromptQueue(repository.rpc, profile, sessionId) }
                .onSuccess { items = it }
                .onFailure { err = it.message ?: "加载排队列表失败" }
            busy = false
        }
    }

    LaunchedEffect(sessionId) { reload() }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("会话指令队列 (${items.size})") },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (busy) LinearProgressIndicator(Modifier.fillMaxWidth())
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    OutlinedTextField(
                        value = draft,
                        onValueChange = { draft = it },
                        placeholder = { Text("加入下一条排队指令…") },
                        singleLine = true,
                        modifier = Modifier.weight(1f),
                    )
                    FilledTonalButton(
                        enabled = !busy && draft.isNotBlank(),
                        onClick = {
                            val t = draft.trim()
                            draft = ""
                            busy = true
                            scope.launch {
                                runCatching {
                                    MobileSessionOps.mutatePromptQueue(repository.rpc, profile, sessionId, action = "add", text = t, mode = "queue")
                                }.onSuccess { items = it }.onFailure { err = it.message }
                                busy = false
                            }
                        },
                    ) { Text("加入") }
                }
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

                if (items.isEmpty() && !busy) {
                    Text("当前无排队指令。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                items.forEachIndexed { idx, item ->
                    Card(
                        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text("#${idx + 1} · ${item.text}", style = MaterialTheme.typography.bodySmall)
                            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                if (idx > 0) {
                                    TextButton(enabled = !busy, onClick = {
                                        busy = true
                                        scope.launch {
                                            runCatching {
                                                MobileSessionOps.mutatePromptQueue(repository.rpc, profile, sessionId, action = "move", itemId = item.id, direction = "up")
                                            }.onSuccess { items = it }.onFailure { err = it.message }
                                            busy = false
                                        }
                                    }) { Text("上移") }
                                }
                                TextButton(
                                    enabled = !busy,
                                    onClick = {
                                        busy = true
                                        scope.launch {
                                            runCatching {
                                                repository.sendChatPrompt(profile, sessionId, item.text, mode = "steer")
                                                MobileSessionOps.mutatePromptQueue(repository.rpc, profile, sessionId, action = "remove", itemId = item.id)
                                            }.onSuccess {
                                                items = it
                                                onSteered()
                                            }.onFailure { err = it.message }
                                            busy = false
                                        }
                                    },
                                ) { Text("插队发送", color = StudioColors.Accent) }
                                TextButton(
                                    enabled = !busy,
                                    onClick = {
                                        busy = true
                                        scope.launch {
                                            runCatching {
                                                MobileSessionOps.mutatePromptQueue(repository.rpc, profile, sessionId, action = "remove", itemId = item.id)
                                            }.onSuccess { items = it }.onFailure { err = it.message }
                                            busy = false
                                        }
                                    },
                                ) { Text("删除", color = StudioColors.Danger) }
                            }
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(onClick = onDismiss) { Text("完成") }
        },
    )
}
