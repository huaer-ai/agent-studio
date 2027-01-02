package ai.agentstudio.android.ui.assistant

import android.net.Uri
import ai.agentstudio.android.data.AssistantHomeResponse
import ai.agentstudio.android.data.ChatImageUpload
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSummaryDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ImageEncoder
import ai.agentstudio.android.util.MobileMoatOps
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import ai.agentstudio.android.util.SharedIntakePayload
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import java.util.UUID

private val SHARE_BACKENDS = listOf(
    "codex" to "Codex",
    "claude-code" to "Claude Code",
    "opencode" to "OpenCode",
    "agy" to "Antigravity",
)

@OptIn(ExperimentalMaterial3Api::class, ExperimentalLayoutApi::class)
@Composable
fun ShareIntakeSheet(
    payload: SharedIntakePayload,
    profile: ConsoleProfile,
    repository: StudioRepository,
    onOpenSession: (sessionId: String, title: String) -> Unit,
    onTaskCreated: () -> Unit,
    onDismiss: () -> Unit,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val defaultText = remember(payload) {
        listOf(payload.subject, payload.text).filter { it.isNotBlank() }.joinToString("\n")
    }
    val defaultTitle = remember(payload) {
        payload.subject.ifBlank {
            payload.text.lineSequence().firstOrNull { it.isNotBlank() }?.take(80) ?: "来自分享的跟进任务"
        }
    }

    var targetMode by remember { mutableStateOf("muse") }
    var promptText by remember(payload) { mutableStateOf(defaultText) }
    var taskTitle by remember(payload) { mutableStateOf(defaultTitle) }
    var autoDispatch by remember { mutableStateOf(false) }
    var selectedSessionId by remember { mutableStateOf<String?>(null) }
    var selectedWsId by remember { mutableStateOf("") }
    var selectedBackend by remember { mutableStateOf("codex") }

    var sessions by remember { mutableStateOf<List<SessionSummaryDto>>(emptyList()) }
    var workspaces by remember { mutableStateOf<List<WorkspaceDto>>(emptyList()) }
    var busy by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var createdTaskId by remember(payload) { mutableStateOf<String?>(null) }

    LaunchedEffect(profile.id) {
        runCatching {
            coroutineScope {
                val sDef = async { runCatching { MobileMoatOps.searchSessions(repository.rpc, profile, "") }.getOrDefault(emptyList()) }
                val wDef = async { runCatching { repository.loadWorkspaces(profile).workspaces }.getOrDefault(emptyList()) }
                sessions = sDef.await().take(12)
                workspaces = wDef.await()
                if (selectedSessionId == null) selectedSessionId = sessions.firstOrNull()?.sessionId
                if (selectedWsId.isBlank()) {
                    selectedWsId = workspaces.firstOrNull { it.connection?.state == "connected" }?.workspaceId.orEmpty()
                }
            }
        }
    }

    suspend fun encodeSharedImages(): List<ChatImageUpload> {
        val out = ArrayList<ChatImageUpload>()
        val failed = ArrayList<String>()
        for ((idx, rawUri) in payload.imageUris.take(4).withIndex()) {
            val uri = runCatching { Uri.parse(rawUri) }.getOrNull() ?: continue
            ImageEncoder.encodeUri(context, uri, nameHint = "shared_${idx + 1}.jpg")
                .onSuccess { out += it }
                .onFailure { failed += (it.message ?: "图片 ${idx + 1} 编码失败") }
        }
        if (failed.isNotEmpty() && out.isEmpty()) error(failed.first())
        return out
    }

    fun submit() {
        if (busy) return
        busy = true
        errorMsg = null
        scope.launch {
            runCatching {
                when (targetMode) {
                    "muse" -> {
                        val home = repository.rpc.call(profile, "assistant.home.open", deserializer = AssistantHomeResponse.serializer())
                        val sid = home.sessionId?.takeIf { it.isNotBlank() } ?: error("无法打开 Muse 个人助手会话")
                        val imgs = encodeSharedImages()
                        val textToSend = promptText.trim().ifBlank { if (imgs.isNotEmpty()) "请分析我分享的这张图片。" else "" }
                        require(textToSend.isNotBlank() || imgs.isNotEmpty()) { "请输入指令或附加图片" }
                        repository.sendChatPrompt(profile, sid, textToSend, imgs, mode = "queue", requestId = "share-${UUID.randomUUID()}")
                        onOpenSession(sid, "Muse 个人助手")
                    }
                    "session" -> {
                        val target = sessions.firstOrNull { it.sessionId == selectedSessionId } ?: error("请选择目标会话")
                        val imgs = encodeSharedImages()
                        val textToSend = promptText.trim().ifBlank { if (imgs.isNotEmpty()) "请结合我分享的截图处理。" else "" }
                        require(textToSend.isNotBlank() || imgs.isNotEmpty()) { "请输入指令或附加图片" }
                        repository.sendChatPrompt(profile, target.sessionId, textToSend, imgs, mode = "queue", requestId = "share-${UUID.randomUUID()}")
                        onOpenSession(target.sessionId, target.title.ifBlank { "会话" })
                    }
                    else -> {
                        val title = taskTitle.trim()
                        require(title.isNotEmpty()) { "请输入任务标题" }
                        val notes = buildString {
                            if (promptText.isNotBlank()) append(promptText.trim())
                            if (payload.imageUris.isNotEmpty()) {
                                if (isNotEmpty()) append("\n")
                                append("（原分享含 ${payload.imageUris.size} 张截图，如需图文分析请发给 Muse 助手）")
                            }
                        }
                        val tid = createdTaskId ?: MobileTaskAutonomyOps.createTaskReturningId(
                            rpc = repository.rpc,
                            profile = profile,
                            title = title,
                            status = "todo",
                            notes = notes.ifBlank { null },
                        ).also { if (!it.isNullOrBlank()) createdTaskId = it }
                        if (autoDispatch && !tid.isNullOrBlank() && selectedWsId.isNotBlank()) {
                            MobileTaskAutonomyOps.dispatchTaskAgent(
                                rpc = repository.rpc,
                                profile = profile,
                                taskId = tid,
                                workspaceId = selectedWsId,
                                backend = selectedBackend,
                                autoReviewGate = true,
                            )
                        }
                        onTaskCreated()
                    }
                }
            }.onFailure { err ->
                errorMsg = err.message ?: "发送分享内容失败"
                busy = false
            }
        }
    }

    ModalBottomSheet(onDismissRequest = { if (!busy) onDismiss() }) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 560.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text("发送到 Agent Studio", style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold)
            if (payload.imageUris.isNotEmpty()) {
                Surface(color = StudioColors.Accent.copy(alpha = 0.14f), shape = MaterialTheme.shapes.small) {
                    Text(
                        "已附带 ${payload.imageUris.size} 张分享图片（发给 Muse / 会话时自动压缩上传）",
                        style = MaterialTheme.typography.labelSmall,
                        color = StudioColors.Accent,
                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp),
                    )
                }
            }

            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(selected = targetMode == "muse", onClick = { targetMode = "muse" }, label = { Text("发给 Muse 助手") })
                FilterChip(selected = targetMode == "session", onClick = { targetMode = "session" }, label = { Text("发给已有会话") })
                FilterChip(selected = targetMode == "task", onClick = { targetMode = "task" }, label = { Text("创建任务") })
            }

            if (targetMode == "session") {
                if (sessions.isEmpty()) {
                    Text("暂无可选历史会话，可改为发给 Muse 助手。", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                } else {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (s in sessions.take(8)) {
                            FilterChip(
                                selected = selectedSessionId == s.sessionId,
                                onClick = { selectedSessionId = s.sessionId },
                                label = { Text(s.title.ifBlank { s.sessionId.take(10) }.take(22)) },
                            )
                        }
                    }
                }
            }

            if (targetMode == "task") {
                OutlinedTextField(
                    value = taskTitle,
                    onValueChange = { taskTitle = it },
                    label = { Text("任务标题") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            OutlinedTextField(
                value = promptText,
                onValueChange = { promptText = it },
                label = { Text(if (targetMode == "task") "任务描述 / 上下文" else "附带指令（可编辑）") },
                minLines = 3,
                maxLines = 6,
                modifier = Modifier.fillMaxWidth(),
            )

            if (targetMode == "task") {
                val onlineWs = workspaces.filter { it.connection?.state == "connected" }
                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                    Text("创建后立即派发 Agent 自动执行", style = MaterialTheme.typography.bodySmall, modifier = Modifier.weight(1f))
                    Switch(checked = autoDispatch, enabled = onlineWs.isNotEmpty(), onCheckedChange = { autoDispatch = it })
                }
                if (autoDispatch && onlineWs.isNotEmpty()) {
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for (ws in onlineWs) {
                            FilterChip(selected = selectedWsId == ws.workspaceId, onClick = { selectedWsId = ws.workspaceId }, label = { Text(ws.name) })
                        }
                    }
                    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        for ((code, label) in SHARE_BACKENDS) {
                            FilterChip(selected = selectedBackend == code, onClick = { selectedBackend = code }, label = { Text(label) })
                        }
                    }
                }
            }

            errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.End) {
                TextButton(enabled = !busy, onClick = onDismiss) { Text("取消") }
                Spacer(Modifier.width(8.dp))
                Button(enabled = !busy, onClick = { submit() }) {
                    Text(if (busy) "发送中…" else if (targetMode == "task") "创建任务" else "立即发送")
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}
