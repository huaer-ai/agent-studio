package ai.agentstudio.android.ui.assistant

import ai.agentstudio.android.data.ChatImageUpload
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.FormatListBulleted
import androidx.compose.material.icons.filled.ArrowDownward
import androidx.compose.material.icons.filled.CallSplit
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/**
 * Optimistic user message bubble state for instant send feedback & inline retry (Wave V2 / P1-8).
 */
data class PendingChatMessage(
    val localId: String,
    val text: String,
    val images: List<ChatImageUpload> = emptyList(),
    val mode: String = "queue",
    val sent: Boolean = false,
    val failed: Boolean = false,
    val errorMessage: String? = null,
)

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun SessionChatTopBar(
    title: String,
    sessionId: String,
    running: Boolean,
    streamConnected: Boolean,
    onBack: () -> Unit,
    onOpenModels: () -> Unit,
    onOpenQueue: () -> Unit,
    onOpenFork: () -> Unit,
    voiceAutoSend: Boolean = false,
    onToggleVoiceAutoSend: () -> Unit = {},
    onStop: () -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    var menuExpanded by remember { mutableStateOf(false) }

    TopAppBar(
        title = {
            Column {
                Text(
                    text = title.ifBlank { "对话 ${sessionId.take(8)}" },
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val statusLabel = when {
                    running && streamConnected -> "实时流式响应中"
                    running -> "Agent 正在响应…"
                    streamConnected -> "SSE 实时直连"
                    else -> "已就绪"
                }
                Text(
                    text = statusLabel,
                    style = MaterialTheme.typography.labelSmall,
                    color = if (running || streamConnected) StudioColors.Ok else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        },
        navigationIcon = {
            IconButton(onClick = onBack) {
                Icon(Icons.AutoMirrored.Filled.ArrowBack, contentDescription = "返回")
            }
        },
        actions = {
            if (running) {
                IconButton(
                    onClick = {
                        haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                        onStop()
                    },
                ) {
                    Icon(Icons.Default.Stop, contentDescription = "停止", tint = StudioColors.Danger)
                }
            }
            Box {
                IconButton(onClick = { menuExpanded = true }) {
                    Icon(Icons.Default.MoreVert, contentDescription = "更多操作")
                }
                DropdownMenu(expanded = menuExpanded, onDismissRequest = { menuExpanded = false }) {
                    DropdownMenuItem(
                        text = { Text("切换模型") },
                        leadingIcon = { Icon(Icons.Default.Tune, contentDescription = null, modifier = Modifier.size(18.dp)) },
                        onClick = { menuExpanded = false; onOpenModels() },
                    )
                    DropdownMenuItem(
                        text = { Text("提示词队列") },
                        leadingIcon = { Icon(Icons.AutoMirrored.Filled.FormatListBulleted, contentDescription = null, modifier = Modifier.size(18.dp)) },
                        onClick = { menuExpanded = false; onOpenQueue() },
                    )
                    DropdownMenuItem(
                        text = { Text("分叉会话") },
                        leadingIcon = { Icon(Icons.Default.CallSplit, contentDescription = null, modifier = Modifier.size(18.dp)) },
                        onClick = { menuExpanded = false; onOpenFork() },
                    )
                    DropdownMenuItem(
                        text = { Text(if (voiceAutoSend) "语音自动发送：开" else "语音自动发送：关") },
                        leadingIcon = { Icon(Icons.Default.Mic, contentDescription = null, modifier = Modifier.size(18.dp)) },
                        onClick = { menuExpanded = false; onToggleVoiceAutoSend() },
                    )
                }
            }
        },
    )
}

@Composable
fun OptimisticUserBubble(
    pending: PendingChatMessage,
    retrying: Boolean,
    onRetry: () -> Unit,
    onDiscard: () -> Unit,
) {
    val bubbleColor = if (pending.failed) {
        StudioColors.Danger.copy(alpha = 0.16f)
    } else {
        MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.82f)
    }
    val bubbleShape = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp, bottomStart = 16.dp, bottomEnd = 4.dp)

    Column(modifier = Modifier.fillMaxWidth(), horizontalAlignment = Alignment.End) {
        Surface(
            color = bubbleColor,
            shape = bubbleShape,
            modifier = Modifier.widthIn(max = 340.dp),
        ) {
            Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                if (pending.images.isNotEmpty()) {
                    Text(
                        text = "附图 ${pending.images.size} 张：${pending.images.joinToString(", ") { it.name }}",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                if (pending.text.isNotBlank()) {
                    Text(text = pending.text, style = MaterialTheme.typography.bodyMedium)
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    when {
                        pending.failed -> {
                            Text(
                                text = pending.errorMessage?.take(80) ?: "发送失败",
                                style = MaterialTheme.typography.labelSmall,
                                color = StudioColors.Danger,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                            TextButton(
                                enabled = !retrying,
                                onClick = onRetry,
                                contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                            ) {
                                Icon(Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(14.dp))
                                Spacer(Modifier.width(3.dp))
                                Text("重试", style = MaterialTheme.typography.labelSmall)
                            }
                            TextButton(
                                enabled = !retrying,
                                onClick = onDiscard,
                                contentPadding = PaddingValues(horizontal = 6.dp, vertical = 2.dp),
                            ) {
                                Text("放弃", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        }
                        pending.sent -> {
                            Text(
                                text = if (pending.mode == "steer") "已插队送达" else "已送达",
                                style = MaterialTheme.typography.labelSmall,
                                color = StudioColors.Ok,
                            )
                        }
                        else -> {
                            CircularProgressIndicator(modifier = Modifier.size(12.dp), strokeWidth = 1.6.dp)
                            Text(
                                text = if (pending.mode == "steer") "插队发送中…" else "发送中…",
                                style = MaterialTheme.typography.labelSmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun BoxScope.ChatScrollToBottomPill(
    visible: Boolean,
    hasLiveBubble: Boolean,
    onClick: () -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    AnimatedVisibility(
        visible = visible,
        enter = fadeIn() + slideInVertically { it / 2 },
        exit = fadeOut() + slideOutVertically { it / 2 },
        modifier = Modifier.align(Alignment.BottomCenter).padding(bottom = 10.dp),
    ) {
        ElevatedButton(
            onClick = {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                onClick()
            },
            shape = RoundedCornerShape(20.dp),
            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 6.dp),
        ) {
            Icon(Icons.Default.ArrowDownward, contentDescription = null, modifier = Modifier.size(15.dp))
            Spacer(Modifier.size(4.dp))
            Text(if (hasLiveBubble) "正在输出 · 回到底部" else "回到底部", style = MaterialTheme.typography.labelMedium)
        }
    }
}

@Composable
fun SessionChatDialogsHost(
    profile: ConsoleProfile,
    repository: StudioRepository,
    sessionId: String,
    title: String,
    showModelDialog: Boolean,
    showQueueDialog: Boolean,
    showForkDialog: Boolean,
    onDismissAll: () -> Unit,
    onModelSwitched: (String) -> Unit,
    onSteered: () -> Unit,
    onOpenSession: (sessionId: String, title: String) -> Unit,
) {
    if (showModelDialog) {
        ModelSwitcherDialog(
            profile = profile,
            repository = repository,
            sessionId = sessionId,
            onDismiss = onDismissAll,
            onSwitched = { msg -> onDismissAll(); onModelSwitched(msg) },
            onForkToNewSession = { res ->
                onDismissAll()
                if (res.sessionId.isNotBlank()) onOpenSession(res.sessionId, res.title)
            },
        )
    }
    if (showQueueDialog) {
        PromptQueueDialog(
            profile = profile,
            repository = repository,
            sessionId = sessionId,
            onDismiss = onDismissAll,
            onSteered = onSteered,
        )
    }
    if (showForkDialog) {
        SessionForkDialog(
            profile = profile,
            repository = repository,
            sessionId = sessionId,
            currentTitle = title,
            onDismiss = onDismissAll,
            onForked = { res ->
                onDismissAll()
                if (res.sessionId.isNotBlank()) onOpenSession(res.sessionId, res.title)
            },
        )
    }
}

@Composable
fun OfflineOutboxStatusBanner(count: Int, onFlushNow: () -> Unit) {
    if (count <= 0) return
    Surface(color = StudioColors.Accent.copy(alpha = 0.14f), modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text("离线队列中有 $count 条待发送指令，恢复联网后自动送达", style = MaterialTheme.typography.labelMedium, color = StudioColors.Accent, modifier = Modifier.weight(1f))
            TextButton(onClick = onFlushNow, contentPadding = PaddingValues(horizontal = 8.dp)) { Text("立即同步") }
        }
    }
}
