package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.util.LiveRunSummary
import ai.agentstudio.android.ui.theme.StudioColors
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp

/**
 * Ambient docked fleet activity strip rendered above the bottom NavigationBar
 * whenever at least one remote Agent run is actively executing (driven by live SSE frames).
 */
@Composable
fun LiveFleetStrip(
    activeRuns: List<LiveRunSummary>,
    onOpenInbox: () -> Unit,
    onOpenChat: (sessionId: String, title: String) -> Unit,
    onOpenWorkspaces: () -> Unit,
) {
    AnimatedVisibility(
        visible = activeRuns.isNotEmpty(),
        enter = fadeIn() + expandVertically(),
        exit = fadeOut() + shrinkVertically(),
    ) {
        val waitingRun = activeRuns.firstOrNull { !it.pendingApprovalId.isNullOrBlank() }
        val primary = waitingRun ?: activeRuns.firstOrNull() ?: return@AnimatedVisibility
        val transition = rememberInfiniteTransition(label = "live-fleet-pulse")
        val pulseAlpha by transition.animateFloat(
            initialValue = 0.35f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(animation = tween(900), repeatMode = RepeatMode.Reverse),
            label = "pulse-alpha",
        )
        val dotColor = if (waitingRun != null) StudioColors.Warn else StudioColors.Ok

        Surface(
            color = MaterialTheme.colorScheme.surfaceContainerHigh,
            tonalElevation = 2.dp,
            modifier = Modifier
                .fillMaxWidth()
                .clickable {
                    when {
                        waitingRun != null -> onOpenInbox()
                        !primary.sessionId.isNullOrBlank() -> onOpenChat(primary.sessionId, primary.label.ifBlank { primary.backend })
                        else -> onOpenWorkspaces()
                    }
                },
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 14.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(8.dp)
                        .alpha(pulseAlpha)
                        .clip(CircleShape)
                        .background(dotColor),
                )
                Text(
                    text = if (activeRuns.size > 1) "${activeRuns.size} 个 Agent 运行中" else "Agent 运行中",
                    style = MaterialTheme.typography.labelSmall,
                    fontWeight = FontWeight.SemiBold,
                    color = dotColor,
                )
                Text(
                    text = "${primary.backend}${if (primary.label.isNotBlank()) " · ${primary.label}" else ""}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Surface(
                    color = (if (waitingRun != null) StudioColors.Warn else StudioColors.Accent).copy(alpha = 0.16f),
                    shape = RoundedCornerShape(6.dp),
                ) {
                    Text(
                        text = if (waitingRun != null) "待审批 →" else "查看 →",
                        style = MaterialTheme.typography.labelSmall,
                        fontWeight = FontWeight.SemiBold,
                        color = if (waitingRun != null) StudioColors.Warn else StudioColors.Accent,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp),
                    )
                }
            }
        }
    }
}
