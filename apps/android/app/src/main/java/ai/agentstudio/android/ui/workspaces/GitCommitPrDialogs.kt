package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.CreatedPrInfo
import ai.agentstudio.android.util.MobileGitOps
import ai.agentstudio.android.util.MobileWireOps
import androidx.compose.foundation.layout.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch

@Composable
fun GitCommitDialog(
    rpc: StudioRpcClient,
    profile: ConsoleProfile,
    workspaceId: String,
    stagedCount: Int,
    onDismiss: () -> Unit,
    onCommitted: (String) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var message by remember { mutableStateOf("") }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("提交变更 ($stagedCount 个已暂存)") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    enabled = !busy,
                    onClick = {
                        busy = true
                        err = null
                        scope.launch {
                            runCatching { MobileGitOps.suggestCommit(rpc, profile, workspaceId) }
                                .onSuccess { s ->
                                    if (s.message.isNotBlank()) message = s.message
                                    else err = "未能生成建议提交信息，请先暂存变更"
                                }
                                .onFailure { err = it.message ?: "生成提交信息失败" }
                            busy = false
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(if (busy) "处理中…" else "AI 生成提交信息")
                }
                OutlinedTextField(
                    value = message,
                    onValueChange = { message = it },
                    label = { Text("提交说明 (Commit Message)") },
                    minLines = 3,
                    maxLines = 6,
                    modifier = Modifier.fillMaxWidth(),
                )
                err?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
            }
        },
        confirmButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                OutlinedButton(
                    enabled = !busy && message.isNotBlank(),
                    onClick = {
                        busy = true
                        err = null
                        scope.launch {
                            runCatching { MobileGitOps.commit(rpc, profile, workspaceId, message.trim()) }
                                .onSuccess { onCommitted("已提交到本地分支") }
                                .onFailure { err = it.message ?: "提交失败"; busy = false }
                        }
                    },
                ) { Text("仅提交") }
                Button(
                    enabled = !busy && message.isNotBlank(),
                    onClick = {
                        busy = true
                        err = null
                        scope.launch {
                            runCatching {
                                MobileGitOps.commit(rpc, profile, workspaceId, message.trim())
                                MobileGitOps.push(rpc, profile, workspaceId, setUpstream = true)
                            }
                                .onSuccess { onCommitted("已提交并推送到远端") }
                                .onFailure { err = it.message ?: "提交/推送失败"; busy = false }
                        }
                    },
                ) { Text("提交并推送") }
            }
        },
        dismissButton = {
            TextButton(enabled = !busy, onClick = onDismiss) { Text("取消") }
        },
    )
}

@Composable
fun CreatePrDialog(
    rpc: StudioRpcClient,
    profile: ConsoleProfile,
    workspaceId: String,
    branch: String,
    onDismiss: () -> Unit,
    onCreated: (CreatedPrInfo) -> Unit,
) {
    val scope = rememberCoroutineScope()
    var title by remember { mutableStateOf("") }
    var body by remember { mutableStateOf("") }
    var draft by remember { mutableStateOf(false) }
    var metaHint by remember { mutableStateOf("当前分支：$branch") }
    var busy by remember { mutableStateOf(false) }
    var err by remember { mutableStateOf<String?>(null) }

    fun loadDraft() {
        busy = true
        err = null
        scope.launch {
            runCatching { MobileGitOps.draftPr(rpc, profile, workspaceId) }
                .onSuccess { d ->
                    title = d.title
                    body = d.body
                    metaHint = "${d.repo.ifBlank { "origin" }} · ${d.branch} -> ${d.base}"
                }
                .onFailure { err = it.message ?: "草拟 PR 失败" }
            busy = false
        }
    }

    LaunchedEffect(workspaceId) { loadDraft() }

    AlertDialog(
        onDismissRequest = { if (!busy) onDismiss() },
        title = { Text("一键创建 Pull Request") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(metaHint, style = MaterialTheme.typography.labelSmall, color = StudioColors.Accent)
                OutlinedTextField(
                    value = title,
                    onValueChange = { title = it },
                    label = { Text("PR 标题") },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = body,
                    onValueChange = { body = it },
                    label = { Text("PR 描述") },
                    minLines = 3,
                    maxLines = 6,
                    modifier = Modifier.fillMaxWidth(),
                )
                Row(verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = draft, onCheckedChange = { draft = it })
                    Text("创建为草稿 PR (Draft)", style = MaterialTheme.typography.bodySmall)
                }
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
                        runCatching { MobileGitOps.createPr(rpc, profile, workspaceId, title.trim(), body.trim(), draft = draft) }
                            .onSuccess { pr -> onCreated(pr) }
                            .onFailure { err = it.message ?: "创建 PR 失败"; busy = false }
                    }
                },
            ) { Text(if (busy) "创建中…" else "推送并创建 PR") }
        },
        dismissButton = {
            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                TextButton(enabled = !busy, onClick = { loadDraft() }) { Text("AI 重拟") }
                TextButton(enabled = !busy, onClick = onDismiss) { Text("取消") }
            }
        },
    )
}

@Composable
fun PushConfirmDialog(
    workspaceName: String,
    branch: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("确认推送到远端？") },
        text = { Text("将把「$workspaceName」当前分支 ${branch.ifBlank { "(HEAD)" }} 的本地提交推送至远端仓库。") },
        confirmButton = { Button(onClick = onConfirm) { Text("确认推送") } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
fun CreatedPrBanner(
    pr: CreatedPrInfo,
    onOpenUrl: (String) -> Unit,
) {
    val isCreated = pr.created && !pr.needsToken && pr.number > 0
    val linkUrl = if (isCreated) pr.url else pr.compareUrl.ifBlank { pr.url }
    Card(
        colors = CardDefaults.cardColors(containerColor = (if (isCreated) StudioColors.Ok else StudioColors.Warn).copy(alpha = 0.14f)),
        modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 4.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Column(Modifier.weight(1f)) {
                Text(
                    if (isCreated) "已创建 PR #${pr.number}" else "分支已推送（需配置 AGENT_STUDIO_GIT_TOKEN 自动建 PR）",
                    fontWeight = FontWeight.SemiBold,
                    color = if (isCreated) StudioColors.Ok else StudioColors.Warn,
                )
                if (linkUrl.isNotBlank()) Text(linkUrl, style = MaterialTheme.typography.labelSmall, fontFamily = FontFamily.Monospace)
            }
            if (MobileWireOps.isSafeHttpUrl(linkUrl)) {
                TextButton(onClick = { onOpenUrl(linkUrl) }) { Text(if (isCreated) "打开" else "打开对比页创建") }
            }
        }
    }
}
