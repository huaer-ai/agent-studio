package ai.agentstudio.android.ui.pairing

import android.content.Intent
import android.os.PowerManager
import android.provider.Settings
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.NotificationPrefsStore
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

/**
 * Quiet-hours notification preferences & OEM battery-optimization guidance card (Wave AA2-C).
 * Zero GMS: uses standard Android `PowerManager` + `Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS`.
 */
@Composable
internal fun NotificationSettingsCard() {
    val context = LocalContext.current
    var cfg by remember { mutableStateOf(NotificationPrefsStore.load(context)) }
    val ignoringBattery = remember {
        runCatching {
            context.getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(context.packageName) == true
        }.getOrDefault(false)
    }

    fun updateCfg(next: ai.agentstudio.android.util.QuietHoursConfig) {
        cfg = next
        NotificationPrefsStore.save(context, next)
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(14.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("通知偏好与防杀保活", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)

            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Column(Modifier.weight(1f)) {
                    Text("夜间免打扰 (${"%02d".format(cfg.startHour)}:00–${"%02d".format(cfg.endHour)}:00)", style = MaterialTheme.typography.bodyMedium)
                    Text("静默任务完成与分诊提醒（高危审批始终保持送达）", style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                Switch(checked = cfg.enabled, onCheckedChange = { updateCfg(cfg.copy(enabled = it)) })
            }

            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Column(Modifier.weight(1f)) {
                    Text("Agent 完成 / 失败通知（支持通知栏快捷回复）", style = MaterialTheme.typography.bodyMedium)
                }
                Switch(checked = cfg.notifyRunComplete, onCheckedChange = { updateCfg(cfg.copy(notifyRunComplete = it)) })
            }

            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Column(Modifier.weight(1f)) {
                    Text("紧急分诊提醒", style = MaterialTheme.typography.bodyMedium)
                }
                Switch(checked = cfg.notifyUrgentTriage, onCheckedChange = { updateCfg(cfg.copy(notifyUrgentTriage = it)) })
            }

            HorizontalDivider()

            Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween) {
                Column(Modifier.weight(1f)) {
                    Text("系统电池优化白名单", style = MaterialTheme.typography.bodyMedium)
                    Text(
                        if (ignoringBattery) "已加入电池白名单，后台 SSE 保活更稳定"
                        else "国产系统可能杀后台 SSE 服务，建议设为「无限制」",
                        style = MaterialTheme.typography.bodySmall,
                        color = if (ignoringBattery) StudioColors.Ok else StudioColors.Warn,
                    )
                }
                OutlinedButton(
                    onClick = {
                        runCatching {
                            context.startActivity(
                                Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).apply {
                                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                },
                            )
                        }
                    },
                ) { Text(if (ignoringBattery) "检查" else "去设置") }
            }
        }
    }
}
