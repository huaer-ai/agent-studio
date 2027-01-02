package ai.agentstudio.android.ui.inbox

import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.ApprovalAuditEventDto
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyListScope
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.*
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

private val HISTORY_FILTERS = listOf(
    "all" to "全部",
    "approved" to "已批准",
    "denied" to "已拒绝",
    "checkpoint" to "检查点",
)

fun LazyListScope.approvalHistoryItems(
    events: List<ApprovalAuditEventDto>,
    filter: String,
    loading: Boolean,
    hasMore: Boolean,
    error: String?,
    onFilterChange: (String) -> Unit,
    onLoadMore: () -> Unit,
) {
    item(key = "approval-history-filters") {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState()),
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            for ((code, label) in HISTORY_FILTERS) {
                FilterChip(
                    selected = filter == code,
                    onClick = { onFilterChange(code) },
                    label = { Text(label) },
                )
            }
        }
    }

    if (!error.isNullOrBlank()) {
        item(key = "approval-history-error") {
            Text(error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
        }
    }

    val filtered = events.filter { ev ->
        when (filter) {
            "approved" -> MobileTaskAutonomyOps.formatAuditBadge(ev).second == "ok"
            "denied" -> MobileTaskAutonomyOps.formatAuditBadge(ev).second == "denied"
            "checkpoint" -> ev.action.startsWith("checkpoint.") || ev.action == "workflow.resume"
            else -> true
        }
    }

    if (filtered.isEmpty() && !loading) {
        item(key = "approval-history-empty") {
            Card(
                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                modifier = Modifier.fillMaxWidth().padding(vertical = 18.dp),
            ) {
                Column(Modifier.padding(18.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text("暂无审批历史记录", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                    Text(
                        "批准、拒绝命令或恢复/取消过夜检查点后，完整审计轨迹会自动记录在此。",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    } else {
        items(filtered, key = { it.eventId.ifBlank { "${it.action}_${it.createdAt}" } }) { ev ->
            ApprovalHistoryCard(ev)
        }
    }

    if (hasMore) {
        item(key = "approval-history-load-more") {
            Box(Modifier.fillMaxWidth().padding(vertical = 6.dp), contentAlignment = Alignment.Center) {
                OutlinedButton(enabled = !loading, onClick = onLoadMore) {
                    Text(if (loading) "加载中…" else "加载更早记录")
                }
            }
        }
    }
}

@Composable
private fun ApprovalHistoryCard(ev: ApprovalAuditEventDto) {
    val (badgeLabel, tone) = MobileTaskAutonomyOps.formatAuditBadge(ev)
    val summary = MobileTaskAutonomyOps.formatAuditSummary(ev)
    val badgeColor = when (tone) {
        "ok" -> StudioColors.Ok
        "denied", "failed", "danger" -> StudioColors.Danger
        "warn" -> StudioColors.Warn
        "accent" -> StudioColors.Accent
        else -> MaterialTheme.colorScheme.onSurfaceVariant
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Surface(
                    color = badgeColor.copy(alpha = 0.14f),
                    shape = RoundedCornerShape(6.dp),
                ) {
                    Text(
                        text = badgeLabel,
                        style = MaterialTheme.typography.labelSmall,
                        color = badgeColor,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                    )
                }
                Text(
                    text = MobileTaskAutonomyOps.formatLocalTimestamp(ev.createdAt),
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Text(
                text = summary,
                style = MaterialTheme.typography.bodySmall,
                fontFamily = FontFamily.Monospace,
                color = MaterialTheme.colorScheme.onSurface,
            )
            if (!ev.resourceId.isNullOrBlank()) {
                Text(
                    text = "${ev.action} · ${ev.resourceId.take(28)}",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        }
    }
}
