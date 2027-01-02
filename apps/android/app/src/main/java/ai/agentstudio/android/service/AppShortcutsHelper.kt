package ai.agentstudio.android.service

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.core.content.IntentCompat
import androidx.core.content.pm.ShortcutInfoCompat
import androidx.core.content.pm.ShortcutManagerCompat
import androidx.core.graphics.drawable.IconCompat
import ai.agentstudio.android.MainActivity
import ai.agentstudio.android.R
import ai.agentstudio.android.util.SharedIntakePayload

/**
 * Dynamic Android launcher shortcuts (package-ID safe across `.lite`, `.debug`, and release builds)
 * plus OS Share-Sheet (`ACTION_SEND` / `ACTION_SEND_MULTIPLE`) intent extraction.
 */
object AppShortcutsHelper {
    const val EXTRA_SHORTCUT_ACTION = "ai.agentstudio.android.EXTRA_SHORTCUT_ACTION"
    const val SHORTCUT_ASK_MUSE = "ask_muse"
    const val SHORTCUT_NEW_TASK = "new_task"
    const val SHORTCUT_INBOX = "inbox"
    const val SHORTCUT_QUICK_JUMP = "quick_jump"

    fun extractSharedIntake(intent: Intent?): SharedIntakePayload? {
        if (intent == null) return null
        val action = intent.action ?: return null
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return null
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
        val uris = buildList {
            if (action == Intent.ACTION_SEND) {
                val single = IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                if (single != null) add(single.toString())
            } else {
                val multi = IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                multi?.take(4)?.forEach { u -> add(u.toString()) }
            }
        }
        if (text.isEmpty() && subject.isEmpty() && uris.isEmpty()) return null
        return SharedIntakePayload(text = text, subject = subject, imageUris = uris)
    }

    fun registerDynamicShortcuts(context: Context) {
        runCatching {
            val icon = IconCompat.createWithResource(context, R.mipmap.ic_launcher)
            val shortcuts = listOf(
                ShortcutInfoCompat.Builder(context, "sc_ask_muse")
                    .setShortLabel("问 Muse")
                    .setLongLabel("打开 Muse 个人助手对话")
                    .setIcon(icon)
                    .setIntent(
                        Intent(context, MainActivity::class.java)
                            .setAction(Intent.ACTION_VIEW)
                            .putExtra(EXTRA_SHORTCUT_ACTION, SHORTCUT_ASK_MUSE),
                    )
                    .build(),
                ShortcutInfoCompat.Builder(context, "sc_new_task")
                    .setShortLabel("新建任务")
                    .setLongLabel("新建任务并派发 Agent")
                    .setIcon(icon)
                    .setIntent(
                        Intent(context, MainActivity::class.java)
                            .setAction(Intent.ACTION_VIEW)
                            .putExtra(EXTRA_SHORTCUT_ACTION, SHORTCUT_NEW_TASK),
                    )
                    .build(),
                ShortcutInfoCompat.Builder(context, "sc_inbox")
                    .setShortLabel("待审批")
                    .setLongLabel("打开待审批收件箱")
                    .setIcon(icon)
                    .setIntent(
                        Intent(context, MainActivity::class.java)
                            .setAction(Intent.ACTION_VIEW)
                            .putExtra(StudioEventsService.EXTRA_TARGET_TAB, SHORTCUT_INBOX),
                    )
                    .build(),
                ShortcutInfoCompat.Builder(context, "sc_quick_jump")
                    .setShortLabel("快速跳转")
                    .setLongLabel("全局搜索任务、会话与工作区")
                    .setIcon(icon)
                    .setIntent(
                        Intent(context, MainActivity::class.java)
                            .setAction(Intent.ACTION_VIEW)
                            .putExtra(EXTRA_SHORTCUT_ACTION, SHORTCUT_QUICK_JUMP),
                    )
                    .build(),
            )
            ShortcutManagerCompat.setDynamicShortcuts(context, shortcuts)
        }
    }
}
