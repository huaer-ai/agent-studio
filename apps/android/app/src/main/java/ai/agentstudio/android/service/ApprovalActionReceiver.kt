package ai.agentstudio.android.service

import android.app.KeyguardManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import ai.agentstudio.android.MainActivity
import ai.agentstudio.android.StudioApp
import ai.agentstudio.android.data.StudioRpcException
import ai.agentstudio.android.util.MobileWireOps
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout

/**
 * Handles one-tap Allow / Deny actions directly from Android notification shade using SHA-256 deterministic op_id (I24).
 * Refuses background Allow when biometric approval gate is enabled and enforces an 8s timeout inside goAsync() budget.
 */
class ApprovalActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val consoleId = intent.getStringExtra(EXTRA_CONSOLE_ID) ?: return
        val runId = intent.getStringExtra(EXTRA_RUN_ID) ?: return
        val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID) ?: return
        val rawDecision = intent.getStringExtra(EXTRA_DECISION) ?: return
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
        val decision = when (rawDecision.trim().lowercase()) {
            "allow", "approve" -> "allow"
            "deny" -> "deny"
            else -> return
        }

        val app = context.applicationContext as? StudioApp ?: return
        val profile = app.consoleStore.state.value.profiles.firstOrNull { it.id == consoleId } ?: return
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        val deviceLocked = keyguard?.isDeviceLocked == true
        if (deviceLocked || (decision == "allow" && profile.requireBiometricForApprovals)) {
            // Defense-in-depth (I24 / P2-1): never allow lockscreen/background bypass.
            val open = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(StudioEventsService.EXTRA_TARGET_TAB, "inbox")
            }
            runCatching { context.startActivity(open) }
            return
        }

        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            try {
                withTimeout(8_000L) {
                    MobileWireOps.decideApprovalLive(app.rpcClient, profile, runId, approvalId, decision)
                }
                if (notifId >= 0) {
                    context.getSystemService(NotificationManager::class.java)?.cancel(notifId)
                }
                app.emitEventTick("approval_decided")
            } catch (err: Throwable) {
                val http = (err as? StudioRpcException)?.httpStatus
                val nm = context.getSystemService(NotificationManager::class.java)
                if ((http == 404 || http == 409) && notifId >= 0) {
                    nm?.cancel(notifId)
                } else if (notifId >= 0) {
                    val open = Intent(context, MainActivity::class.java).apply {
                        flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                        putExtra(StudioEventsService.EXTRA_TARGET_TAB, "inbox")
                    }
                    val openPi = PendingIntent.getActivity(
                        context, notifId, open, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                    )
                    val failNotif = NotificationCompat.Builder(context, StudioApp.CHANNEL_APPROVALS)
                        .setSmallIcon(android.R.drawable.ic_dialog_alert)
                        .setContentTitle("${profile.name} · 审批提交失败")
                        .setContentText("网络波动或会话过期，点击打开收件箱重试")
                        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                        .setAutoCancel(true)
                        .setContentIntent(openPi)
                        .build()
                    nm?.notify(notifId, failNotif)
                }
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
            val normalized = MobileWireOps.normalizeApprovalDecision(decision)
            val intent = Intent(context, ApprovalActionReceiver::class.java).apply {
                action = "ai.agentstudio.android.APPROVAL_${normalized.uppercase()}"
                putExtra(EXTRA_CONSOLE_ID, consoleId)
                putExtra(EXTRA_RUN_ID, runId)
                putExtra(EXTRA_APPROVAL_ID, approvalId)
                putExtra(EXTRA_DECISION, normalized)
                putExtra(EXTRA_NOTIF_ID, notifId)
            }
            val requestCode = (notifId * 31) + if (normalized == "allow") 1 else 2
            return PendingIntent.getBroadcast(
                context,
                requestCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
