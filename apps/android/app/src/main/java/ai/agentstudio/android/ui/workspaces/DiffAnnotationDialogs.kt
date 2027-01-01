package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.SessionSummaryDto
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.DiffHunkParser
import ai.agentstudio.android.util.DiffLineKind
import ai.agentstudio.android.util.GitCommitDetailDto
import ai.agentstudio.android.util.GitCommitSummaryDto
import ai.agentstudio.android.util.MobileGitOps
import ai.agentstudio.android.util.ParsedDiffHunk
import ai.agentstudio.android.util.ParsedDiffLine
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.launch

@Composable
fun DiffLineAnnotateDialog(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspaceId: String,
    workspaceName: String,
    branch: String,
    filePath: String,
    selectedLines: List<ParsedDiffLine>,
    onSent: (sessionId: String, title: String) -> Unit,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    var instruction by remember { mutableStateOf("") }
    var sessions by remember { mutableStateOf<List<SessionSummaryDto>>(emptyList()) }
    var targetSessionId by remember { mutableStateOf<String?>(null) }
    var loadingSessions by remember { mutableStateOf(true) }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }

    val lineRange = remember(selectedLines) { DiffHunkParser.formatLineRange(selectedLines) }

    LaunchedEffect(workspaceId) {
        loadingSessions = true
        runCatching { MobileGitOps.listWorkspaceSessions(repository.rpc, profile, workspaceId) }
            .onSuccess { list ->
                sessions = list
                targetSessionId = list.firstOrNull()?.sessionId
            }
        loadingSessions = false
    }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("行级代码批注 → 发给 Agent") },
        text = {
            Column(
                modifier = Modifier.verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(
                    "$filePath${if (lineRange.isNotEmpty()) ":$lineRange" else ""} · 已选 ${selectedLines.size} 行",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = StudioColors.Accent,
                )
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerHighest,
                    shape = MaterialTheme.shapes.small,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(
                        selectedLines.take(8).joinToString("\n") { it.raw },
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        lineHeight = 15.sp,
                        modifier = Modifier.horizontalScroll(rememberScrollState()).padding(8.dp),
                    )
                }

                Text("目标会话", style = MaterialTheme.typography.labelMedium, fontWeight = FontWeight.SemiBold)
                if (loadingSessions) {
                    LinearProgressIndicator(Modifier.fillMaxWidth())
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        FilterChip(
                            selected = targetSessionId == null,
                            onClick = { targetSessionId = null },
                            label = { Text("+ 新建工作区会话") },
                        )
                        for (s in sessions.take(6)) {
                            FilterChip(
                                selected = targetSessionId == s.sessionId,
                                onClick = { targetSessionId = s.sessionId },
                                label = { Text(s.title.ifBlank { s.sessionId.take(8) }.take(20)) },
                            )
                        }
                    }
                }

                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    listOf(
                        "解释这段改动的设计与影响",
                        "审查潜在边界 Bug 与安全风险",
                        "重构这段代码并补充单元测试",
                    ).forEach { preset ->
                        AssistChip(onClick = { instruction = preset }, label = { Text(preset) })
                    }
                }

                OutlinedTextField(
                    value = instruction,
                    onValueChange = { instruction = it; err = null },
                    label = { Text("输入你的修改或审阅指令") },
                    minLines = 2,
                    maxLines = 5,
                    modifier = Modifier.fillMaxWidth(),
                )
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }
        },
        confirmButton = {
            Button(
                enabled = !busy && instruction.isNotBlank(),
                onClick = {
                    busy = true
                    err = null
                    scope.launch {
                        runCatching {
                            val chosen = sessions.firstOrNull { it.sessionId == targetSessionId }
                            val (sid, title) = if (chosen != null) {
                                chosen.sessionId to chosen.title.ifBlank { workspaceName }
                            } else {
                                val created = MobileGitOps.createManagedSession(
                                    repository.rpc,
                                    profile,
                                    workspaceId,
                                    "$workspaceName · 代码批注",
                                )
                                created.sessionId to created.title.ifBlank { workspaceName }
                            }
                            val prompt = DiffHunkParser.buildAgentAnnotationPrompt(filePath, branch, selectedLines, instruction)
                            repository.sendChatPrompt(profile = profile, sessionId = sid, text = prompt, mode = "queue")
                            sid to title
                        }.onSuccess { (sid, title) ->
                            onSent(sid, title)
                        }.onFailure {
                            err = it.message ?: "发送代码批注失败"
                            busy = false
                        }
                    }
                },
            ) { Text(if (busy) "发送中…" else "发送给 Agent") }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text("取消") }
        },
    )
}

@Composable
fun RevertHunkConfirmDialog(
    filePath: String,
    hunkIndex: Int,
    onConfirm: () -> Unit,
    onDismiss: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("确认回退 Hunk #${hunkIndex + 1}？") },
        text = {
            Text(
                "将丢弃 $filePath 中此改动块的未暂存修改（git apply -R），该操作不可撤销。",
                style = MaterialTheme.typography.bodySmall,
            )
        },
        confirmButton = {
            Button(
                onClick = onConfirm,
                colors = ButtonDefaults.buttonColors(containerColor = StudioColors.Danger),
            ) { Text("确认回退") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
fun CommitHistoryDialog(
    profile: ConsoleProfile,
    repository: StudioRepository,
    workspaceId: String,
    onDismiss: () -> Unit,
) {
    val scope = rememberCoroutineScope()
    val dark = isSystemInDarkTheme()
    var commits by remember { mutableStateOf<List<GitCommitSummaryDto>>(emptyList()) }
    var selectedDetail by remember { mutableStateOf<GitCommitDetailDto?>(null) }
    var loading by remember { mutableStateOf(true) }
    var err by remember { mutableStateOf<String?>(null) }

    LaunchedEffect(workspaceId) {
        loading = true
        err = null
        runCatching { MobileGitOps.listCommits(repository.rpc, profile, workspaceId, limit = 25) }
            .onSuccess { commits = it }
            .onFailure { err = it.message ?: "读取提交历史失败" }
        loading = false
    }

    AlertDialog(
        onDismissRequest = onDismiss,
        title = {
            val cur = selectedDetail
            Text(if (cur != null) "提交 ${cur.shortHash}" else "提交历史 (${commits.size})")
        },
        text = {
            Column(
                modifier = Modifier.fillMaxWidth().heightIn(min = 200.dp, max = 440.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (loading) LinearProgressIndicator(Modifier.fillMaxWidth())
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }

                val detail = selectedDetail
                if (detail != null) {
                    TextButton(onClick = { selectedDetail = null }, contentPadding = PaddingValues(0.dp)) {
                        Text("← 返回提交列表")
                    }
                    Text(detail.subject, style = MaterialTheme.typography.titleSmall, fontWeight = FontWeight.SemiBold)
                    Text(
                        "${detail.author} · ${detail.date.take(19)} · ${detail.files.size} 文件",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    val patchLines = remember(detail.diff) { detail.diff.lines().take(350) }
                    LazyColumn(modifier = Modifier.fillMaxWidth().weight(1f)) {
                        items(patchLines) { line ->
                            val bg = when {
                                line.startsWith("+") && !line.startsWith("+++") ->
                                    if (dark) StudioColors.DiffAddBgDark else StudioColors.DiffAddBgLight
                                line.startsWith("-") && !line.startsWith("---") ->
                                    if (dark) StudioColors.DiffDelBgDark else StudioColors.DiffDelBgLight
                                else -> Color.Transparent
                            }
                            Text(
                                text = line.ifEmpty { " " },
                                fontFamily = FontFamily.Monospace,
                                fontSize = 11.sp,
                                lineHeight = 15.sp,
                                modifier = Modifier.fillMaxWidth().background(bg).padding(horizontal = 4.dp, vertical = 1.dp),
                            )
                        }
                    }
                } else {
                    LazyColumn(
                        modifier = Modifier.fillMaxWidth().weight(1f),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        items(commits, key = { it.hash }) { c ->
                            Card(
                                onClick = {
                                    loading = true
                                    err = null
                                    scope.launch {
                                        runCatching { MobileGitOps.showCommit(repository.rpc, profile, workspaceId, c.hash) }
                                            .onSuccess { selectedDetail = it }
                                            .onFailure { err = it.message ?: "读取提交详情失败" }
                                        loading = false
                                    }
                                },
                                colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Column(Modifier.padding(10.dp), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, verticalAlignment = Alignment.CenterVertically) {
                                        Text(c.shortHash, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent)
                                        Text(c.relativeTime, style = MaterialTheme.typography.labelSmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                                    }
                                    Text(c.subject, style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.Medium, maxLines = 2)
                                    Text(
                                        "${c.author} · ${c.filesChanged} 文件 (+${c.insertions}/-${c.deletions})",
                                        style = MaterialTheme.typography.labelSmall,
                                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    )
                                }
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
fun DiffHunkCard(
    hunk: ParsedDiffHunk,
    staged: Boolean,
    canApplyHunk: Boolean,
    dark: Boolean,
    selectedLineKeys: Set<String>,
    onToggleLine: (String) -> Unit,
    onStageOrUnstage: () -> Unit,
    onRequestRevert: () -> Unit,
) {
    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                modifier = Modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surfaceContainer).padding(horizontal = 10.dp, vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    "Hunk #${hunk.index + 1}${if (hunk.context.isNotBlank()) " · ${hunk.context}" else ""}",
                    style = MaterialTheme.typography.labelSmall,
                    fontFamily = FontFamily.Monospace,
                    color = StudioColors.Accent,
                    maxLines = 1,
                    modifier = Modifier.weight(1f),
                )
                if (canApplyHunk) {
                    TextButton(onClick = onStageOrUnstage, contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp)) {
                        Text(if (staged) "撤回此块" else "暂存此块", style = MaterialTheme.typography.labelSmall)
                    }
                    if (!staged) {
                        TextButton(
                            onClick = onRequestRevert,
                            contentPadding = PaddingValues(horizontal = 6.dp, vertical = 0.dp),
                            colors = ButtonDefaults.textButtonColors(contentColor = StudioColors.Danger),
                        ) { Text("回退", style = MaterialTheme.typography.labelSmall) }
                    }
                }
            }
            Column(Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(vertical = 4.dp)) {
                for (line in hunk.lines) {
                    val isSel = line.key in selectedLineKeys
                    val bg = when {
                        isSel -> StudioColors.Accent.copy(alpha = 0.24f)
                        line.kind == DiffLineKind.ADD -> if (dark) StudioColors.DiffAddBgDark else StudioColors.DiffAddBgLight
                        line.kind == DiffLineKind.DEL -> if (dark) StudioColors.DiffDelBgDark else StudioColors.DiffDelBgLight
                        else -> Color.Transparent
                    }
                    val fg = when (line.kind) {
                        DiffLineKind.ADD -> StudioColors.Ok
                        DiffLineKind.DEL -> StudioColors.Danger
                        else -> MaterialTheme.colorScheme.onSurface
                    }
                    val gutter = "${line.oldLine?.toString()?.padStart(4) ?: "    "} ${line.newLine?.toString()?.padStart(4) ?: "    "}"
                    Row(
                        modifier = Modifier.fillMaxWidth().background(bg).clickable { onToggleLine(line.key) }.padding(horizontal = 6.dp, vertical = 1.dp),
                    ) {
                        Text(
                            gutter,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 10.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(end = 8.dp),
                        )
                        Text(
                            line.raw.ifEmpty { " " },
                            fontFamily = FontFamily.Monospace,
                            fontSize = 12.sp,
                            lineHeight = 16.sp,
                            color = fg,
                        )
                    }
                }
            }
        }
    }
}
