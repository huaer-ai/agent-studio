package ai.agentstudio.android.ui.assistant

import ai.agentstudio.android.data.ChatImageMetaDto
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ChatImageLoader
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.BrokenImage
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.CloudDone
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

@Composable
fun HistoryImageStrip(
    profile: ConsoleProfile,
    rpc: StudioRpcClient,
    sessionId: String,
    seq: Int,
    images: List<ChatImageMetaDto>,
) {
    var lightboxItem by remember(sessionId, seq) { mutableStateOf<Pair<String, ByteArray>?>(null) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .horizontalScroll(rememberScrollState()),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        images.forEachIndexed { pos, meta ->
            val resolvedIndex = if (meta.index >= 0) meta.index else pos
            HistoryImageTile(
                profile = profile,
                rpc = rpc,
                sessionId = sessionId,
                seq = seq,
                index = resolvedIndex,
                meta = meta,
                onOpenLightbox = { bytes -> lightboxItem = meta.name to bytes },
            )
        }
    }

    val active = lightboxItem
    if (active != null) {
        ImageLightboxDialog(
            bytes = active.second,
            title = active.first,
            onDismiss = { lightboxItem = null },
        )
    }
}

@Composable
private fun HistoryImageTile(
    profile: ConsoleProfile,
    rpc: StudioRpcClient,
    sessionId: String,
    seq: Int,
    index: Int,
    meta: ChatImageMetaDto,
    onOpenLightbox: (ByteArray) -> Unit,
) {
    var rawBytes by remember(profile.id, sessionId, seq, index) {
        mutableStateOf(ChatImageLoader.getCached(profile.id, sessionId, seq, index))
    }
    var thumb by remember(profile.id, sessionId, seq, index) { mutableStateOf<ImageBitmap?>(null) }
    var failed by remember(profile.id, sessionId, seq, index) { mutableStateOf(false) }

    LaunchedEffect(profile.id, sessionId, seq, index) {
        failed = false
        val bytes = rawBytes ?: ChatImageLoader.fetchHistoryImageBytes(rpc, profile, sessionId, seq, index).getOrNull()
        if (bytes == null) {
            failed = true
            return@LaunchedEffect
        }
        rawBytes = bytes
        val bmp = withContext(Dispatchers.Default) {
            ChatImageLoader.decodeBoundedBitmap(bytes, maxDimPx = 420)?.asImageBitmap()
        }
        if (bmp != null) thumb = bmp else failed = true
    }

    if (thumb != null && rawBytes != null) {
        Image(
            bitmap = thumb!!,
            contentDescription = meta.name,
            contentScale = ContentScale.Crop,
            modifier = Modifier
                .size(88.dp)
                .clip(RoundedCornerShape(10.dp))
                .clickable { onOpenLightbox(rawBytes!!) },
        )
    } else if (failed) {
        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerHighest.copy(alpha = 0.7f),
            shape = RoundedCornerShape(8.dp),
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(Icons.Default.BrokenImage, contentDescription = null, modifier = Modifier.size(14.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(
                    text = meta.name.ifBlank { "图片 #${index + 1}" },
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    } else {
        Box(
            modifier = Modifier
                .size(88.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(MaterialTheme.colorScheme.surfaceContainerHighest.copy(alpha = 0.6f)),
            contentAlignment = Alignment.Center,
        ) {
            CircularProgressIndicator(strokeWidth = 2.dp, modifier = Modifier.size(20.dp))
        }
    }
}

@Composable
fun ImageLightboxDialog(
    bytes: ByteArray,
    title: String,
    onDismiss: () -> Unit,
) {
    var fullBitmap by remember(bytes) { mutableStateOf<ImageBitmap?>(null) }
    var decodeFailed by remember(bytes) { mutableStateOf(false) }
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }

    LaunchedEffect(bytes) {
        decodeFailed = false
        val decoded = withContext(Dispatchers.Default) {
            ChatImageLoader.decodeBoundedBitmap(bytes, maxDimPx = 2048)?.asImageBitmap()
        }
        fullBitmap = decoded
        if (decoded == null) decodeFailed = true
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        BoxWithConstraints(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.94f)),
        ) {
            val maxPanX = (constraints.maxWidth * (scale - 1f) / 2f).coerceAtLeast(0f)
            val maxPanY = (constraints.maxHeight * (scale - 1f) / 2f).coerceAtLeast(0f)
            val bmp = fullBitmap
            if (bmp != null) {
                Image(
                    bitmap = bmp,
                    contentDescription = title,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier
                        .fillMaxSize()
                        .pointerInput(bytes) {
                            detectTapGestures(
                                onDoubleTap = {
                                    if (scale > 1.2f) {
                                        scale = 1f; offset = Offset.Zero
                                    } else {
                                        scale = 2.5f
                                    }
                                },
                            )
                        }
                        .pointerInput(bytes) {
                            detectTransformGestures { _, pan, zoom, _ ->
                                val nextScale = (scale * zoom).coerceIn(1f, 5f)
                                scale = nextScale
                                offset = if (nextScale <= 1.01f) {
                                    Offset.Zero
                                } else {
                                    val bx = (constraints.maxWidth * (nextScale - 1f) / 2f).coerceAtLeast(0f)
                                    val by = (constraints.maxHeight * (nextScale - 1f) / 2f).coerceAtLeast(0f)
                                    Offset(
                                        (offset.x + pan.x).coerceIn(-bx, bx),
                                        (offset.y + pan.y).coerceIn(-by, by),
                                    )
                                }
                            }
                        }
                        .graphicsLayer(
                            scaleX = scale,
                            scaleY = scale,
                            translationX = offset.x.coerceIn(-maxPanX, maxPanX),
                            translationY = offset.y.coerceIn(-maxPanY, maxPanY),
                        ),
                )
            } else if (decodeFailed) {
                Column(
                    modifier = Modifier.align(Alignment.Center).padding(24.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(Icons.Default.BrokenImage, contentDescription = null, tint = Color.White, modifier = Modifier.size(36.dp))
                    Text("无法解码该图片", color = Color.White, style = MaterialTheme.typography.bodyMedium)
                }
            } else {
                CircularProgressIndicator(color = Color.White, modifier = Modifier.align(Alignment.Center))
            }

            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .align(Alignment.TopCenter)
                    .background(Color.Black.copy(alpha = 0.55f))
                    .statusBarsPadding()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = title.ifBlank { "图片预览" },
                    color = Color.White,
                    style = MaterialTheme.typography.titleSmall,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (scale > 1.05f) {
                    TextButton(onClick = { scale = 1f; offset = Offset.Zero }) {
                        Text("重置 ${"%.1f".format(scale)}x", color = Color(0xFF93C5FD))
                    }
                }
                IconButton(onClick = onDismiss) {
                    Icon(Icons.Default.Close, contentDescription = "关闭预览", tint = Color.White)
                }
            }
        }
    }
}

@Composable
fun OfflineReconnectRetryBanner(
    failedCount: Int,
    busy: Boolean,
    onRetryAll: () -> Unit,
) {
    Surface(
        color = StudioColors.Ok.copy(alpha = 0.14f),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                modifier = Modifier.weight(1f),
            ) {
                Icon(Icons.Default.CloudDone, contentDescription = null, tint = StudioColors.Ok, modifier = Modifier.size(16.dp))
                Text(
                    text = "流式连接已恢复 · 有 $failedCount 条待重发消息",
                    style = MaterialTheme.typography.labelMedium,
                    color = StudioColors.Ok,
                    fontWeight = FontWeight.Medium,
                )
            }
            TextButton(enabled = !busy, onClick = onRetryAll) {
                Text(if (busy) "重发中…" else "一键重发")
            }
        }
    }
}
