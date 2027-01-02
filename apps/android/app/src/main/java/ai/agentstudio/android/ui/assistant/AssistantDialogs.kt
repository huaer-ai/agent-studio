package ai.agentstudio.android.ui.assistant

import ai.agentstudio.android.ui.theme.StudioColors
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

@Composable
internal fun AssistantScheduleDialog(
    onDismiss: () -> Unit,
    onCreate: (title: String, prompt: String, intervalMinutes: Int) -> Unit,
) {
    var title by remember { mutableStateOf("") }
    var prompt by remember { mutableStateOf("") }
    var mins by remember { mutableStateOf("60") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("新建定时任务") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(value = title, onValueChange = { title = it }, label = { Text("名称") }, singleLine = true)
                OutlinedTextField(value = prompt, onValueChange = { prompt = it }, label = { Text("执行指令") }, minLines = 2)
                OutlinedTextField(value = mins, onValueChange = { mins = it.filter(Char::isDigit) }, label = { Text("间隔（分钟）") }, singleLine = true)
            }
        },
        confirmButton = {
            Button(
                onClick = { onCreate(title.trim(), prompt.trim(), mins.toIntOrNull()?.coerceIn(5, 10080) ?: 60) },
                enabled = title.isNotBlank() && prompt.isNotBlank(),
            ) { Text("创建") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
internal fun AssistantSoulDialog(
    displayName: String,
    soulBody: String,
    onDismiss: () -> Unit,
    onSave: (newName: String, newSoul: String) -> Unit,
) {
    var nameDraft by remember(displayName) { mutableStateOf(displayName) }
    var draft by remember(soulBody) { mutableStateOf(soulBody) }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("编辑助手名称与 SOUL 准则") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(value = nameDraft, onValueChange = { nameDraft = it }, label = { Text("助手名称") }, singleLine = true, modifier = Modifier.fillMaxWidth())
                OutlinedTextField(value = draft, onValueChange = { draft = it }, label = { Text("SOUL 人格与工作准则") }, minLines = 4, modifier = Modifier.fillMaxWidth())
            }
        },
        confirmButton = {
            Button(
                onClick = { onSave(nameDraft.trim(), draft.trim()) },
                enabled = draft.trim().isNotEmpty(),
            ) { Text("保存") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
internal fun AssistantMemoryDialog(
    onDismiss: () -> Unit,
    onSave: (key: String, value: String) -> Unit,
) {
    var k by remember { mutableStateOf("") }
    var v by remember { mutableStateOf("") }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("新增长期记忆") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(value = k, onValueChange = { k = it }, label = { Text("键名") }, singleLine = true)
                OutlinedTextField(value = v, onValueChange = { v = it }, label = { Text("内容（禁填明文密钥）") }, minLines = 2)
            }
        },
        confirmButton = {
            Button(
                onClick = { onSave(k.trim(), v.trim()) },
                enabled = k.isNotBlank() && v.isNotBlank(),
            ) { Text("保存") }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}

@Composable
internal fun AssistantDestructiveConfirmDialog(
    title: String,
    message: String,
    confirmLabel: String,
    onDismiss: () -> Unit,
    onConfirm: () -> Unit,
) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(message) },
        confirmButton = {
            Button(
                colors = ButtonDefaults.buttonColors(containerColor = StudioColors.Danger),
                onClick = onConfirm,
            ) { Text(confirmLabel) }
        },
        dismissButton = { TextButton(onClick = onDismiss) { Text("取消") } },
    )
}
