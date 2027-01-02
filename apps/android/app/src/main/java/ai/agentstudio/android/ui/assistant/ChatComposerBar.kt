package ai.agentstudio.android.ui.assistant

import android.graphics.BitmapFactory
import android.util.Base64
import ai.agentstudio.android.data.ChatImageUpload
import ai.agentstudio.android.ui.theme.StudioColors
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.CameraAlt
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Image
import androidx.compose.material.icons.filled.Mic
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

private fun decodeAttachmentThumbnail(base64: String): ImageBitmap? = runCatching {
    val bytes = Base64.decode(base64, Base64.DEFAULT)
    if (bytes.isEmpty()) return@runCatching null
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    var sample = 1
    while ((bounds.outWidth / sample) > 200 || (bounds.outHeight / sample) > 200) {
        sample *= 2
    }
    val opts = BitmapFactory.Options().apply { inSampleSize = sample }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)?.asImageBitmap()
}.getOrNull()

private val QUICK_STARTER_PROMPTS = listOf(
    "总结当前仓库结构与最近提交" to "请先梳理当前工作区的仓库结构与最近 5 次提交的关键改动。",
    "检查未提交代码并跑测试" to "请检查当前 git diff 未提交改动，运行核心测试并汇报结果。",
    "梳理高优待办与阻塞项" to "请汇总当前待处理的高优任务、待审批项与潜在阻塞风险。",
)

@Composable
fun EmptyChatStarterView(
    title: String,
    onPickPrompt: (String) -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 10.dp, vertical = 28.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Surface(
            color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.55f),
            shape = CircleShape,
            modifier = Modifier.size(52.dp),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    Icons.Default.AutoAwesome,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.size(24.dp),
                )
            }
        }
        Text(
            text = title.ifBlank { "准备就绪" },
            style = MaterialTheme.typography.titleMedium,
            fontWeight = FontWeight.SemiBold,
        )
        Text(
            text = "支持实时流式响应、语音听写、拍照/相册图文与排队引导，点下方快捷指令即可开始。",
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        Column(
            modifier = Modifier.fillMaxWidth().padding(top = 6.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for ((label, prompt) in QUICK_STARTER_PROMPTS) {
                Card(
                    onClick = {
                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                        onPickPrompt(prompt)
                    },
                    colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 11.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(label, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.Medium)
                        Text("→", style = MaterialTheme.typography.labelLarge, color = StudioColors.Accent)
                    }
                }
            }
        }
    }
}

@Composable
fun ChatComposerBar(
    draftText: String,
    onDraftChange: (String) -> Unit,
    attachments: List<ChatImageUpload>,
    onRemoveAttachment: (Int) -> Unit,
    running: Boolean,
    sending: Boolean,
    sendMode: String,
    onSendModeChange: (String) -> Unit,
    onVoiceClick: () -> Unit,
    onPhotoClick: () -> Unit,
    onCameraClick: () -> Unit,
    onSendClick: () -> Unit,
    onStopClick: () -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    val hasPayload = draftText.isNotBlank() || attachments.isNotEmpty()
    val showThumbStop = running && !hasPayload && !sending

    Column(modifier = Modifier.fillMaxWidth()) {
        AnimatedVisibility(
            visible = attachments.isNotEmpty(),
            enter = expandVertically() + fadeIn(),
            exit = shrinkVertically() + fadeOut(),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState())
                    .padding(horizontal = 12.dp, vertical = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                attachments.forEachIndexed { idx, img ->
                    val thumb = remember(img.dataBase64) { decodeAttachmentThumbnail(img.dataBase64) }
                    if (thumb != null) {
                        Box(
                            modifier = Modifier
                                .size(64.dp)
                                .clip(RoundedCornerShape(10.dp)),
                        ) {
                            Image(
                                bitmap = thumb,
                                contentDescription = img.name,
                                contentScale = ContentScale.Crop,
                                modifier = Modifier.fillMaxSize(),
                            )
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .padding(3.dp)
                                    .size(20.dp)
                                    .clip(CircleShape)
                                    .background(Color.Black.copy(alpha = 0.65f))
                                    .clickable {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        onRemoveAttachment(idx)
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(Icons.Default.Close, contentDescription = "移除", tint = Color.White, modifier = Modifier.size(13.dp))
                            }
                        }
                    } else {
                        InputChip(
                            selected = true,
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onRemoveAttachment(idx)
                            },
                            label = { Text(img.name.take(18)) },
                            trailingIcon = {
                                Icon(Icons.Default.Close, contentDescription = "移除", modifier = Modifier.size(16.dp))
                            },
                        )
                    }
                }
            }
        }

        Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth()) {
            Column(Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 6.dp)) {
                AnimatedVisibility(
                    visible = running,
                    enter = expandVertically() + fadeIn(),
                    exit = shrinkVertically() + fadeOut(),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth().padding(horizontal = 4.dp, vertical = 2.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            "发送方式：",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        FilterChip(
                            selected = sendMode == "queue",
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onSendModeChange("queue")
                            },
                            label = { Text("排队 (Queue)") },
                        )
                        FilterChip(
                            selected = sendMode == "steer",
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onSendModeChange("steer")
                            },
                            label = { Text("插队引导 (Steer)") },
                        )
                    }
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.Bottom,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    IconButton(
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onVoiceClick()
                        },
                        enabled = !sending,
                    ) {
                        Icon(Icons.Default.Mic, contentDescription = "语音输入")
                    }
                    IconButton(
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onPhotoClick()
                        },
                        enabled = !sending && attachments.size < 4,
                    ) {
                        Icon(Icons.Default.Image, contentDescription = "选择图片")
                    }
                    IconButton(
                        onClick = {
                            haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                            onCameraClick()
                        },
                        enabled = !sending && attachments.size < 4,
                    ) {
                        Icon(Icons.Default.CameraAlt, contentDescription = "拍照")
                    }
                    OutlinedTextField(
                        value = draftText,
                        onValueChange = onDraftChange,
                        placeholder = { Text(if (running) "排队或插队补充指令…" else "输入指令或语音/传图…") },
                        shape = RoundedCornerShape(20.dp),
                        maxLines = 4,
                        modifier = Modifier.weight(1f),
                    )
                    if (showThumbStop) {
                        FilledIconButton(
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.LongPress)
                                onStopClick()
                            },
                            colors = IconButtonDefaults.filledIconButtonColors(
                                containerColor = StudioColors.Danger,
                                contentColor = MaterialTheme.colorScheme.onError,
                            ),
                            modifier = Modifier.padding(bottom = 4.dp),
                        ) {
                            Icon(Icons.Default.Stop, contentDescription = "停止生成")
                        }
                    } else {
                        FilledIconButton(
                            onClick = {
                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                onSendClick()
                            },
                            enabled = !sending && hasPayload,
                            colors = IconButtonDefaults.filledIconButtonColors(
                                containerColor = StudioColors.Accent,
                                contentColor = MaterialTheme.colorScheme.onPrimary,
                            ),
                            modifier = Modifier.padding(bottom = 4.dp),
                        ) {
                            Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "发送")
                        }
                    }
                }
            }
        }
    }
}
