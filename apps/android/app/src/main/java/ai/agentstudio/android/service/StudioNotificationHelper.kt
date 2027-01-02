package ai.agentstudio.android.service

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.RemoteInput
import ai.agentstudio.android.MainActivity
import ai.agentstudio.android.StudioApp
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.util.MobileWireOps
import ai.agentstudio.android.util.NotificationPrefsStore
import java.util.concurrent.ConcurrentHashMap

/**
 * Centralized redacted notification builders for approvals, checkpoints, run completions/failures
 * (with `RemoteInput` inline chat reply), and urgent triage alerts (I17 / I23 / I24 / Wave AA2-C).
 */
internal object StudioNotificationHelper {
    private const val GROUP_APPROVALS = "ai.agentstudio.android.GROUP_APPROVALS"
    private const val GROUP_UPDATES = "ai.agentstudio.android.GROUP_UPDATES"
    const val NOTIF_ID_MONITOR = 1001
    private const val NOTIF_ID_APPROVAL_SUMMARY = 1999
    private const val NOTIF_ID_CHECKPOINT_REMINDER = 1998

    val notifiedApprovalIds: MutableSet<String> = ConcurrentHashMap.newKeySet()
    val notifiedCheckpointIds: MutableSet<String> = ConcurrentHashMap.newKeySet()
    val notifiedUpdateIds: MutableSet<String> = ConcurrentHashMap.newKeySet()

    fun approvalNotificationId(approvalId: String): Int =
        2000 + (MobileWireOps.sha256Hex(approvalId).take(7).toInt(16) and 0x7FFFF)

    fun updateNotificationId(key: String): Int =
        600_000 + (MobileWireOps.sha256Hex(key).take(6).toInt(16) and 0x3FFFF)

    fun reconcileApprovalNotifications(context: Context, consoleName: String, activeIds: Set<String>) {
        val nm = context.getSystemService(NotificationManager::class.java)
        val stale = notifiedApprovalIds.filter { it !in activeIds }
        for (goneId in stale) {
            notifiedApprovalIds.remove(goneId)
            nm?.cancel(approvalNotificationId(goneId))
        }
        if (activeIds.size <= 1) {
            nm?.cancel(NOTIF_ID_APPROVAL_SUMMARY)
        } else {
            postApprovalSummaryNotification(context, consoleName, activeIds.size)
        }
    }

    fun clearCheckpointReminder(context: Context) {
        notifiedCheckpointIds.clear()
        context.getSystemService(NotificationManager::class.java)?.cancel(NOTIF_ID_CHECKPOINT_REMINDER)
    }

    fun postRedactedApprovalNotification(
        context: Context,
        profile: ConsoleProfile,
        runId: String,
        approvalId: String,
        rawTitle: String,
        rawSummary: String,
    ) {
        val safeTitle = MobileWireOps.redactSecrets(rawTitle, 64).ifEmpty { "需要审批" }
        val safeSummary = MobileWireOps.redactSecrets(rawSummary, 140).ifEmpty { "点击打开 Agent Studio 复核" }
        val notifId = approvalNotificationId(approvalId)
        val openPi = openTabPendingIntent(context, notifId, "inbox")
        val denyPi = ApprovalActionReceiver.createPendingIntent(context, profile.id, runId, approvalId, "deny", notifId)
        val builder = NotificationCompat.Builder(context, StudioApp.CHANNEL_APPROVALS)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle("${profile.name} · $safeTitle")
            .setContentText(safeSummary)
            .setStyle(NotificationCompat.BigTextStyle().bigText(safeSummary))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setGroup(GROUP_APPROVALS)
            .setAutoCancel(true)
            .setContentIntent(openPi)
        if (profile.requireBiometricForApprovals || Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
            builder.addAction(
                NotificationCompat.Action.Builder(0, if (profile.requireBiometricForApprovals) "验证并批准" else "打开并批准", openPi)
                    .setAuthenticationRequired(true).build(),
            )
        } else {
            val allowPi = ApprovalActionReceiver.createPendingIntent(context, profile.id, runId, approvalId, "allow", notifId)
            builder.addAction(NotificationCompat.Action.Builder(0, "批准", allowPi).setAuthenticationRequired(true).build())
        }
        builder.addAction(NotificationCompat.Action.Builder(0, "拒绝", denyPi).setAuthenticationRequired(true).build())
        context.getSystemService(NotificationManager::class.java)?.notify(notifId, builder.build())
    }

    fun postApprovalSummaryNotification(context: Context, consoleName: String, count: Int) {
        val openPi = openTabPendingIntent(context, NOTIF_ID_APPROVAL_SUMMARY, "inbox")
        val summaryNotif = NotificationCompat.Builder(context, StudioApp.CHANNEL_APPROVALS)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle("$consoleName · $count 项待审批")
            .setContentText("展开或点击打开收件箱逐项复核")
            .setGroup(GROUP_APPROVALS)
            .setGroupSummary(true)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .build()
        context.getSystemService(NotificationManager::class.java)?.notify(NOTIF_ID_APPROVAL_SUMMARY, summaryNotif)
    }

    fun postCheckpointReminderNotification(context: Context, consoleName: String, count: Int, sampleTitle: String) {
        if (NotificationPrefsStore.isQuietNow(context)) return
        val safeTitle = MobileWireOps.redactSecrets(sampleTitle, 80).ifEmpty { "等待人工复核" }
        val openPi = openTabPendingIntent(context, NOTIF_ID_CHECKPOINT_REMINDER, "inbox")
        val notif = NotificationCompat.Builder(context, StudioApp.CHANNEL_APPROVALS)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("$consoleName · $count 个过夜检查点待复核")
            .setContentText(safeTitle)
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .build()
        context.getSystemService(NotificationManager::class.java)?.notify(NOTIF_ID_CHECKPOINT_REMINDER, notif)
    }

    /**
     * Post a redacted run-finished or run-failed notification with optional `RemoteInput` inline reply
     * so the user can queue a follow-up prompt straight from the Android notification shade (Wave AA2-C).
     */
    fun postRunTerminalNotification(
        context: Context,
        profile: ConsoleProfile,
        runId: String,
        sessionId: String?,
        rawLabel: String,
        failed: Boolean,
    ) {
        val prefs = NotificationPrefsStore.load(context)
        if (!prefs.notifyRunComplete || NotificationPrefsStore.isQuietNow(context)) return
        val dedupeKey = "run:$runId"
        if (!notifiedUpdateIds.add(dedupeKey)) return
        trimDedupeSet()

        val safeLabel = MobileWireOps.redactSecrets(rawLabel, 96).ifEmpty { "远端 Agent 任务" }
        val notifId = updateNotificationId(dedupeKey)
        val openPi = openTabPendingIntent(context, notifId, "inbox")
        val builder = NotificationCompat.Builder(context, StudioApp.CHANNEL_UPDATES)
            .setSmallIcon(if (failed) android.R.drawable.ic_dialog_alert else android.R.drawable.stat_sys_download_done)
            .setContentTitle("${profile.name} · ${if (failed) "Agent 执行失败" else "Agent 任务已完成"}")
            .setContentText(safeLabel)
            .setStyle(NotificationCompat.BigTextStyle().bigText(safeLabel))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setGroup(GROUP_UPDATES)
            .setAutoCancel(true)
            .setContentIntent(openPi)

        if (!sessionId.isNullOrBlank()) {
            val remoteInput = RemoteInput.Builder(ApprovalActionReceiver.KEY_INLINE_REPLY_TEXT)
                .setLabel("发送后续指令给 Agent…")
                .build()
            val replyPi = ApprovalActionReceiver.createInlineReplyPendingIntent(
                context = context,
                consoleId = profile.id,
                sessionId = sessionId,
                notifId = notifId,
            )
            builder.addAction(
                NotificationCompat.Action.Builder(0, "快捷回复", replyPi)
                    .addRemoteInput(remoteInput)
                    .setAuthenticationRequired(true)
                    .setAllowGeneratedReplies(false)
                    .build(),
            )
        }
        context.getSystemService(NotificationManager::class.java)?.notify(notifId, builder.build())
    }

    fun postUrgentTriageNotification(
        context: Context,
        profile: ConsoleProfile,
        triageId: String,
        rawTitle: String,
        rawSummary: String,
    ) {
        val prefs = NotificationPrefsStore.load(context)
        if (!prefs.notifyUrgentTriage || NotificationPrefsStore.isQuietNow(context)) return
        val dedupeKey = "triage:$triageId"
        if (!notifiedUpdateIds.add(dedupeKey)) return
        trimDedupeSet()

        val safeTitle = MobileWireOps.redactSecrets(rawTitle, 72).ifEmpty { "紧急分诊提醒" }
        val safeSummary = MobileWireOps.redactSecrets(rawSummary, 140).ifEmpty { "点击打开收件箱查看详情" }
        val notifId = updateNotificationId(dedupeKey)
        val openPi = openTabPendingIntent(context, notifId, "inbox")
        val notif = NotificationCompat.Builder(context, StudioApp.CHANNEL_UPDATES)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("${profile.name} · 紧急分诊 · $safeTitle")
            .setContentText(safeSummary)
            .setStyle(NotificationCompat.BigTextStyle().bigText(safeSummary))
            .setPriority(NotificationCompat.PRIORITY_DEFAULT)
            .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
            .setGroup(GROUP_UPDATES)
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .build()
        context.getSystemService(NotificationManager::class.java)?.notify(notifId, notif)
    }

    private fun openTabPendingIntent(context: Context, requestCode: Int, tab: String): PendingIntent {
        val openIntent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(StudioEventsService.EXTRA_TARGET_TAB, tab)
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }

    private fun trimDedupeSet() {
        if (notifiedUpdateIds.size > 200) {
            val iter = notifiedUpdateIds.iterator()
            var drop = 80
            while (iter.hasNext() && drop > 0) {
                iter.next()
                iter.remove()
                drop -= 1
            }
        }
    }
}
