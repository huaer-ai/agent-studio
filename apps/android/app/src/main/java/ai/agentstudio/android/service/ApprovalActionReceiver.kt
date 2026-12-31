package ai.agentstudio.android.service

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import ai.agentstudio.android.StudioApp
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

/**
 * Handles one-tap Approve / Deny buttons directly from Android notification shade using deterministic op_id (I24).
 */
class ApprovalActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val consoleId = intent.getStringExtra(EXTRA_CONSOLE_ID) ?: return
        val runId = intent.getStringExtra(EXTRA_RUN_ID) ?: return
        val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID) ?: return
        val decision = intent.getStringExtra(EXTRA_DECISION) ?: return
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
        if (decision != "approve" && decision != "deny") return

        val app = context.applicationContext as? StudioApp ?: return
        val profile = app.consoleStore.state.value.profiles.firstOrNull { it.id == consoleId } ?: return
        val pending = goAsync()

        CoroutineScope(Dispatchers.IO).launch {
            try {
                app.repository.decideApproval(profile, runId, approvalId, decision)
                if (notifId >= 0) {
                    context.getSystemService(NotificationManager::class.java)?.cancel(notifId)
                }
                app.emitEventTick("approval_decided")
            } catch (_: Throwable) {
                // Keep notification visible on transient failure so the owner can retry or open the app.
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        private const val EXTRA_CONSOLE_ID = "console_id"
        private const val EXTRA_RUN_ID = "run_id"
        private const val EXTRA_APPROVAL_ID = "approval_id"
        private const val EXTRA_DECISION = "decision"
        private const val EXTRA_NOTIF_ID = "notif_id"

        fun createPendingIntent(
            context: Context,
            consoleId: String,
            runId: String,
            approvalId: String,
            decision: String,
            notifId: Int,
        ): PendingIntent {
            val intent = Intent(context, ApprovalActionReceiver::class.java).apply {
                action = "ai.agentstudio.android.APPROVAL_${decision.uppercase()}"
                putExtra(EXTRA_CONSOLE_ID, consoleId)
                putExtra(EXTRA_RUN_ID, runId)
                putExtra(EXTRA_APPROVAL_ID, approvalId)
                putExtra(EXTRA_DECISION, decision)
                putExtra(EXTRA_NOTIF_ID, notifId)
            }
            val requestCode = (notifId * 31) + if (decision == "approve") 1 else 2
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
