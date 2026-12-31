package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.MobilePrOps
import ai.agentstudio.android.util.UsageAnalyticsDto
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@Composable
fun BudgetAnalyticsDialog(
    rpc: StudioRpcClient,
    profile: ConsoleProfile,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var days by remember { mutableIntStateOf(14) }
    var data by remember { mutableStateOf<UsageAnalyticsDto?>(null) }
    var loading by remember { mutableStateOf(true) }
    var saving by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }
    var notice by remember { mutableStateOf<String?>(null) }

    var editingBudget by remember { mutableStateOf(false) }
    var dailyCapInput by remember { mutableStateOf("") }
    var monthlyCapInput by remember { mutableStateOf("") }
    var hardDailyInput by remember { mutableStateOf("") }
    var hardMonthlyInput by remember { mutableStateOf("") }
    var enforceHard by remember { mutableStateOf(false) }

    fun load(targetDays: Int) {
        loading = true
        errorMsg = null
        scope.launch {
            runCatching { MobilePrOps.loadUsageAnalytics(rpc, profile, targetDays) }
                .onSuccess { res ->
                    data = res
                    dailyCapInput = formatEditableUsd(res.budget.dailyUsd)
                    monthlyCapInput = formatEditableUsd(res.budget.monthlyUsd)
                    hardDailyInput = formatEditableUsd(res.budget.hardDailyUsd)
                    hardMonthlyInput = formatEditableUsd(res.budget.hardMonthlyUsd)
                    enforceHard = res.budget.enforceHardLimit
                }
                .onFailure { errorMsg = it.message ?: "加载全栈账本失败" }
            loading = false
        }
    }

    LaunchedEffect(profile.id, days) { load(days) }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("全栈成本与预算熔断") },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    listOf(7, 14, 30).forEach { d ->
                        FilterChip(
                            selected = days == d,
                            onClick = { days = d },
                            label = { Text("${d}天") },
                        )
                    }
                }
                if (loading || saving) LinearProgressIndicator(Modifier.fillMaxWidth())
                notice?.let { Text(it, color = StudioColors.Ok, style = MaterialTheme.typography.bodySmall) }
                errorMsg?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

                data?.let { report ->
                    val s = report.summary
                    val b = report.budget
                    val statusColor = when {
                        b.circuitTripped || b.status == "over" -> StudioColors.Danger
                        b.status == "warn" -> StudioColors.Warn
                        else -> StudioColors.Ok
                    }
                    val statusText = when {
                        b.circuitTripped -> "已触发硬熔断 (${b.circuitPeriod ?: "budget"})"
                        b.status == "over" -> "超出软预算"
                        b.status == "warn" -> "接近预警线"
                        b.status == "ok" -> "预算健康"
                        else -> "未配置软限额"
                    }

                    Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainer)) {
                        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
                                Text("今日 $${"%.3f".format(s.todayCostUsd)}", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                                Text("本月 $${"%.3f".format(s.monthCostUsd)}", style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold, color = StudioColors.Accent)
                            }
                            Text(
                                "${report.days}天合计 $${"%.3f".format(s.totalCostUsd)} · ${formatTokens(s.totalTokens)} tokens · ${s.totalRuns} 次运行 (${s.successRatePct}% 成功)",
                                style = MaterialTheme.typography.bodySmall,
                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            Text("预算状态：$statusText", style = MaterialTheme.typography.labelMedium, color = statusColor, fontWeight = FontWeight.SemiBold)
                            if (b.dailyUsd > 0.0) {
                                BudgetProgressRow("日预算", s.todayCostUsd, b.dailyUsd, b.dailyPct)
                            }
                            if (b.monthlyUsd > 0.0) {
                                BudgetProgressRow("月预算", s.monthCostUsd, b.monthlyUsd, b.monthlyPct)
                            }
                            TextButton(
                                onClick = { editingBudget = !editingBudget },
                                contentPadding = PaddingValues(0.dp),
                            ) {
                                Text(if (editingBudget) "收起预算编辑" else "调整预算与硬熔断上限")
                            }
                            if (editingBudget) {
                                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        OutlinedTextField(
                                            value = dailyCapInput,
                                            onValueChange = { dailyCapInput = it },
                                            label = { Text("日软限 $") },
                                            singleLine = true,
                                            modifier = Modifier.weight(1f),
                                        )
                                        OutlinedTextField(
                                            value = monthlyCapInput,
                                            onValueChange = { monthlyCapInput = it },
                                            label = { Text("月软限 $") },
                                            singleLine = true,
                                            modifier = Modifier.weight(1f),
                                        )
                                    }
                                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                                        OutlinedTextField(
                                            value = hardDailyInput,
                                            onValueChange = { hardDailyInput = it },
                                            label = { Text("日硬熔断 $") },
                                            singleLine = true,
                                            modifier = Modifier.weight(1f),
                                        )
                                        OutlinedTextField(
                                            value = hardMonthlyInput,
                                            onValueChange = { hardMonthlyInput = it },
                                            label = { Text("月硬熔断 $") },
                                            singleLine = true,
                                            modifier = Modifier.weight(1f),
                                        )
                                    }
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text("启用硬熔断拦截", style = MaterialTheme.typography.bodySmall)
                                        Switch(checked = enforceHard, onCheckedChange = { enforceHard = it })
                                    }
                                    Button(
                                        enabled = !saving,
                                        onClick = {
                                            saving = true
                                            errorMsg = null
                                            notice = null
                                            scope.launch {
                                                runCatching {
                                                    MobilePrOps.saveUsageBudget(
                                                        rpc = rpc,
                                                        profile = profile,
                                                        dailyUsd = dailyCapInput.toDoubleOrNull() ?: 0.0,
                                                        monthlyUsd = monthlyCapInput.toDoubleOrNull() ?: 0.0,
                                                        hardDailyUsd = hardDailyInput.toDoubleOrNull() ?: 0.0,
                                                        hardMonthlyUsd = hardMonthlyInput.toDoubleOrNull() ?: 0.0,
                                                        enforceHardLimit = enforceHard,
                                                    )
                                                }.onSuccess {
                                                    notice = "预算上限已更新"
                                                    editingBudget = false
                                                    load(days)
                                                }.onFailure { errorMsg = it.message ?: "保存预算失败" }
                                                saving = false
                                            }
                                        },
                                    ) { Text("保存预算配置") }
                                }
                            }
                        }
                    }

                    val activeDays = report.daily.takeLast(7)
                    val maxDayCost = activeDays.maxOfOrNull { it.costUsd }?.takeIf { it > 0.0 } ?: 1.0
                    if (activeDays.isNotEmpty()) {
                        Text("近 7 日花费趋势", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                            for (pt in activeDays) {
                                val ratio = (pt.costUsd / maxDayCost).toFloat().coerceIn(0f, 1f)
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(pt.date.takeLast(5), fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, modifier = Modifier.width(42.dp))
                                    Box(
                                        Modifier.weight(1f).height(8.dp).clip(RoundedCornerShape(4.dp))
                                            .background(MaterialTheme.colorScheme.surfaceContainerHighest),
                                    ) {
                                        Box(
                                            Modifier.fillMaxHeight().fillMaxWidth(if (pt.costUsd > 0) ratio.coerceAtLeast(0.05f) else 0f)
                                                .background(StudioColors.Accent),
                                        )
                                    }
                                    Text("$${"%.2f".format(pt.costUsd)}", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall)
                                }
                            }
                        }
                    }

                    if (report.byModel.isNotEmpty()) {
                        Text("按模型 / 后端分布", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                        for (m in report.byModel.take(6)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Column(Modifier.weight(1f)) {
                                    Text("${m.backend} · ${m.model}", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, maxLines = 1)
                                    Text("${m.runs} 次 · ${formatTokens(m.tokens)} tok", style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                }
                                Text("$${"%.3f".format(m.costUsd)}", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelMedium)
                            }
                        }
                    }

                    if (report.byWorkspace.isNotEmpty()) {
                        Text("按工作区分布", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                        for (w in report.byWorkspace.take(5)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(w.name, style = MaterialTheme.typography.bodySmall, maxLines = 1, modifier = Modifier.weight(1f))
                                Text("${w.runs} 次 · $${"%.3f".format(w.costUsd)}", fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall)
                            }
                        }
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = onDismiss) { Text("关闭") } },
    )
}

@Composable
private fun BudgetProgressRow(label: String, used: Double, limit: Double, pct: Int) {
    val barColor = when {
        pct >= 100 -> StudioColors.Danger
        pct >= 80 -> StudioColors.Warn
        else -> StudioColors.Ok
    }
    Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween) {
            Text("$label ($pct%)", style = MaterialTheme.typography.labelSmall)
            Text("$${"%.2f".format(used)} / $${"%.2f".format(limit)}", style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
        }
        LinearProgressIndicator(
            progress = { (pct / 100f).coerceIn(0f, 1f) },
            color = barColor,
            modifier = Modifier.fillMaxWidth(),
        )
    }
}

private fun formatTokens(n: Long): String = when {
    n >= 1_000_000L -> "${"%.1f".format(n / 1_000_000.0)}M"
    n >= 1_000L -> "${"%.1f".format(n / 1_000.0)}k"
    else -> n.toString()
}

private fun formatEditableUsd(v: Double): String = if (v > 0.0) "%.2f".format(v) else ""
