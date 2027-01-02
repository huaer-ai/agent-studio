package ai.agentstudio.android.service

import android.app.KeyguardManager
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput
import ai.agentstudio.android.MainActivity
import ai.agentstudio.android.StudioApp
import ai.agentstudio.android.data.StudioRpcException
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.OfflineOutboxStore
import ai.agentstudio.android.util.OutboxItem
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeout

/**
 * Handles one-tap Allow / Deny actions (I24) AND `RemoteInput` inline chat replies directly
 * from the Android notification shade (Wave AA2-C). Refuses locked-screen execution.
 */
class ApprovalActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == ACTION_INLINE_REPLY) {
            handleInlineReply(context, intent)
            return
        }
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
                    app.repository.decideApproval(profile, runId, approvalId, decision)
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

    private fun handleInlineReply(context: Context, intent: Intent) {
        val consoleId = intent.getStringExtra(EXTRA_CONSOLE_ID) ?: return
        val sessionId = intent.getStringExtra(EXTRA_SESSION_ID) ?: return
        val notifId = intent.getIntExtra(EXTRA_NOTIF_ID, -1)
        val replyText = RemoteInput.getResultsFromIntent(intent)
            ?.getCharSequence(KEY_INLINE_REPLY_TEXT)
            ?.toString()
            ?.trim()
            .orEmpty()
        if (replyText.isEmpty()) return

        val app = context.applicationContext as? StudioApp ?: return
        val profile = app.consoleStore.state.value.profiles.firstOrNull { it.id == consoleId } ?: return
        val keyguard = context.getSystemService(KeyguardManager::class.java)
        if (keyguard?.isDeviceLocked == true) return

        val reqId = "notif-${MobileWireOps.sha256Hex("$sessionId:$notifId:$replyText").take(24)}"
        val pending = goAsync()
        CoroutineScope(Dispatchers.IO).launch {
            val nm = context.getSystemService(NotificationManager::class.java)
            try {
                withTimeout(8_000L) {
                    app.repository.sendChatPrompt(profile, sessionId, replyText, mode = "queue", requestId = reqId)
                }
                if (notifId >= 0) nm?.cancel(notifId)
                app.emitEventTick("inline_reply_sent")
            } catch (err: Throwable) {
                if (OfflineOutboxStore.isQueueableOfflineError(err)) {
                    app.outboxStore.enqueue(
                        OutboxItem(
                            id = reqId,
                            consoleId = profile.id,
                            kind = OfflineOutboxStore.KIND_CHAT_SEND,
                            targetId = sessionId,
                            body = replyText,
                            mode = "queue",
                        ),
                    )
                    OutboxFlushWorker.enqueueWhenConnected(context.applicationContext)
                }
                if (notifId >= 0) {
                    val statusNotif = NotificationCompat.Builder(context, StudioApp.CHANNEL_UPDATES)
                        .setSmallIcon(android.R.drawable.ic_dialog_info)
                        .setContentTitle("${profile.name} · 快捷回复已暂存")
                        .setContentText("网络波动，恢复联网后将自动送达会话")
                        .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
                        .setAutoCancel(true)
                        .build()
                    nm?.notify(notifId, statusNotif)
                }
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        const val ACTION_INLINE_REPLY = "ai.agentstudio.android.ACTION_INLINE_REPLY"
        const val KEY_INLINE_REPLY_TEXT = "key_inline_reply_text"
        private const val EXTRA_CONSOLE_ID = "console_id"
        private const val EXTRA_RUN_ID = "run_id"
        private const val EXTRA_SESSION_ID = "session_id"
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

        fun createInlineReplyPendingIntent(
            context: Context,
            consoleId: String,
            sessionId: String,
            notifId: Int,
        ): PendingIntent {
            val intent = Intent(context, ApprovalActionReceiver::class.java).apply {
                action = ACTION_INLINE_REPLY
                putExtra(EXTRA_CONSOLE_ID, consoleId)
                putExtra(EXTRA_SESSION_ID, sessionId)
                putExtra(EXTRA_NOTIF_ID, notifId)
            }
            val flags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
            } else {
                PendingIntent.FLAG_UPDATE_CURRENT
            }
            return PendingIntent.getBroadcast(context, (notifId * 31) + 7, intent, flags)
        }
    }
}
