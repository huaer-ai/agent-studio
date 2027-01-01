package ai.agentstudio.android.ui.workspaces

import ai.agentstudio.android.ui.theme.StudioColors
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.Send
import androidx.compose.material3.AssistChip
import androidx.compose.material3.FilledIconButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

private data class TermShortcutKey(
    val label: String,
    val bytes: String,
    val isSignal: Boolean = false,
)

private val TERM_SHORTCUTS = listOf(
    TermShortcutKey("Ctrl+C", "SIGINT", isSignal = true),
    TermShortcutKey("Ctrl+D", "\u0004"),
    TermShortcutKey("Ctrl+L", "\u000C"),
    TermShortcutKey("Tab", "\t"),
    TermShortcutKey("Esc", "\u001B"),
    TermShortcutKey("↑", "\u001B[A"),
    TermShortcutKey("↓", "\u001B[B"),
    TermShortcutKey("←", "\u001B[D"),
    TermShortcutKey("→", "\u001B[C"),
    TermShortcutKey("|", "|"),
    TermShortcutKey("/", "/"),
    TermShortcutKey("~", "~"),
)

@Composable
fun TerminalInputBar(
    enabled: Boolean,
    commandInput: String,
    onCommandChange: (String) -> Unit,
    onSendLine: () -> Unit,
    onSendBytes: (String) -> Unit,
    onSendSignal: (String) -> Unit,
    onClearOutput: () -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    Surface(tonalElevation = 1.dp, modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 8.dp, vertical = 4.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            for (sk in TERM_SHORTCUTS) {
                val isDanger = sk.isSignal
                AssistChip(
                    enabled = enabled,
                    onClick = {
                        haptic.performHapticFeedback(
                            if (isDanger) HapticFeedbackType.LongPress else HapticFeedbackType.TextHandleMove,
                        )
                        when {
                            sk.isSignal -> onSendSignal(sk.bytes)
                            sk.label == "Ctrl+L" -> {
                                onClearOutput()
                                onSendBytes(sk.bytes)
                            }
                            sk.label in setOf("|", "/", "~") -> onCommandChange(commandInput + sk.bytes)
                            else -> onSendBytes(sk.bytes)
                        }
                    },
                    label = {
                        Text(
                            sk.label,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            color = if (isDanger) StudioColors.Danger else MaterialTheme.colorScheme.onSurface,
                        )
                    },
                )
            }
        }
    }

    Surface(tonalElevation = 2.dp, modifier = Modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            OutlinedTextField(
                value = commandInput,
                onValueChange = onCommandChange,
                placeholder = { Text("输入 Shell 命令…") },
                singleLine = true,
                shape = RoundedCornerShape(16.dp),
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                keyboardActions = KeyboardActions(onSend = { onSendLine() }),
                modifier = Modifier.weight(1f),
            )
            FilledIconButton(
                onClick = onSendLine,
                enabled = enabled,
                colors = IconButtonDefaults.filledIconButtonColors(
                    containerColor = StudioColors.Accent,
                    contentColor = MaterialTheme.colorScheme.onPrimary,
                ),
            ) {
                Icon(Icons.AutoMirrored.Filled.Send, contentDescription = "执行")
            }
        }
    }
}
