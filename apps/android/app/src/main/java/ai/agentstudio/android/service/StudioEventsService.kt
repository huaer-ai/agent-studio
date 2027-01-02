package ai.agentstudio.android.service

import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import ai.agentstudio.android.MainActivity
import ai.agentstudio.android.SseConnectionState
import ai.agentstudio.android.StudioApp
import ai.agentstudio.android.util.LiveRunSummary
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcException
import ai.agentstudio.android.util.MobileWireOps
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import java.util.concurrent.ConcurrentHashMap
import kotlin.math.min

/**
 * Foreground service keeping `/agent-studio-events` SSE stream connected for timely Android approval notifications.
 * - Strictly strips secrets before posting notifications (I17/I23) and enforces lockscreen biometric protection (I24).
 * - Cancels stale notifications once resolved elsewhere and implements Android 15 `onTimeout` cleanly.
 */
class StudioEventsService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var watchJob: Job? = null
    @Volatile
    private var activeSource: EventSource? = null
    @Volatile
    private var activeAttempt: Any? = null
    @Volatile
    private var backoffMs: Long = 1500L

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopSelf()
            return START_NOT_STICKY
        }
        val app = application as StudioApp
        val profile = app.consoleStore.state.value.activeProfile
        if (profile == null) {
            stopSelf()
            return START_NOT_STICKY
        }

        val monitorNotif = buildMonitorNotification(profile.name, "正在连接事件流…")
        ServiceCompat.startForeground(
            this,
            NOTIF_ID_MONITOR,
            monitorNotif,
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
            } else {
                0
            },
        )
        startWatchLoop(app)
        return START_STICKY
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        // Android 15 (API 35) 6h dataSync quota safeguard: hand off seamlessly to 24/7 WorkManager watchdog.
        activeAttempt = null
        activeSource?.cancel()
        activeSource = null
        ApprovalWatchdogWorker.schedule(applicationContext)
        stopSelf(startId)
    }

    override fun onDestroy() {
        activeAttempt = null
        activeSource?.cancel()
        activeSource = null
        watchJob?.cancel()
        serviceScope.cancel()
        (application as? StudioApp)?.updateSseState(SseConnectionState.IDLE)
        super.onDestroy()
    }

    private fun startWatchLoop(app: StudioApp) {
        activeAttempt = null
        activeSource?.cancel()
        activeSource = null
        watchJob?.cancel()
        watchJob = serviceScope.launch {
            backoffMs = 1500L
            while (isActive) {
                val profile = app.consoleStore.state.value.activeProfile
                if (profile == null || !app.consoleStore.state.value.backgroundMonitorEnabled) {
                    stopSelf()
                    return@launch
                }
                app.updateSseState(SseConnectionState.CONNECTING)
                updateMonitorText(profile.name, "连接中…")
                val authErr = runCatching { app.rpcClient.authenticate(profile) }.exceptionOrNull()
                if (authErr != null) {
                    val isUnauth = (authErr as? StudioRpcException)?.httpStatus in setOf(401, 403)
                    if (isUnauth) {
                        app.rpcClient.cookieJar.clearHost(profile.origin)
                        app.updateSseState(SseConnectionState.UNAUTHORIZED)
                        updateMonitorText(profile.name, "令牌失效，请重新配对控制台")
                        delay(30_000L)
                        continue
                    }
                    val backup = if (app.channelStore.isAutoFailoverEnabled(profile.id)) {
                        updateMonitorText(profile.name, "主通道失连，正在探测安全备用通道…")
                        runCatching {
                            app.channelStore.findFastestReachableChannel(
                                app.rpcClient,
                                profile,
                                excludeOrigin = profile.origin,
                            )
                        }.getOrNull()
                    } else {
                        null
                    }
                    if (backup != null) {
                        app.consoleStore.upsertConsole(
                            name = profile.name,
                            origin = backup.origin,
                            token = profile.token,
                            requireBiometric = profile.requireBiometricForApprovals,
                            existingId = profile.id,
                        )
                        app.emitEventTick("channel-failover")
                        backoffMs = 1500L
                        continue
                    }
                    app.updateSseState(SseConnectionState.RECONNECTING)
                    updateMonitorText(profile.name, "连接失败，等待自动重连…")
                    delay(backoffMs)
                    backoffMs = min(backoffMs * 2, 30_000L)
                    continue
                }

                val closedSignal = kotlinx.coroutines.CompletableDeferred<Boolean>()
                val attempt = Any()
                activeAttempt = attempt
                val listener = object : EventSourceListener() {
                    override fun onOpen(eventSource: EventSource, response: Response) {
                        if (activeAttempt !== attempt) return
                        backoffMs = 1500L
                        app.updateSseState(SseConnectionState.LIVE)
                        updateMonitorText(profile.name, "实时在线 · 等待审批与任务事件")
                        app.emitEventTick("open")
                    }

                    override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                        if (activeAttempt !== attempt) return
                        handleSseEvent(app, profile, type.orEmpty(), data)
                    }

                    override fun onClosed(eventSource: EventSource) {
                        if (activeAttempt === attempt) closedSignal.complete(false)
                    }

                    override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                        if (activeAttempt !== attempt) return
                        val unauth = response?.code == 401 || response?.code == 403
                        if (unauth) {
                            app.rpcClient.cookieJar.clearHost(profile.origin)
                            app.updateSseState(SseConnectionState.UNAUTHORIZED)
                        } else {
                            app.updateSseState(SseConnectionState.RECONNECTING)
                        }
                        closedSignal.complete(unauth)
                    }
                }
                activeSource?.cancel()
                val opened = app.rpcClient.openEventStream(profile, listener)
                activeSource = opened
                val wasUnauthorized = try {
                    closedSignal.await()
                } finally {
                    if (activeAttempt === attempt) activeAttempt = null
                    opened.cancel()
                    if (activeSource === opened) activeSource = null
                }
                if (!isActive) break
                updateMonitorText(profile.name, if (wasUnauthorized) "会话过期，重新握手…" else "连接中断，自动重连…")
                delay(backoffMs)
                backoffMs = min(backoffMs * 2, 30_000L)
            }
        }
    }

    private fun handleSseEvent(app: StudioApp, profile: ConsoleProfile, type: String, rawData: String) {
        app.emitEventTick(type.ifEmpty { "event" })
        val obj = runCatching { app.rpcClient.json.decodeFromString(JsonObject.serializer(), rawData) }.getOrNull() ?: return
        val summaryObj = obj["summary"]?.let { runCatching { it.jsonObject }.getOrNull() }
        if (summaryObj != null) {
            val pendingApprovals = summaryObj["runs"]?.let { runCatching { it.jsonObject }.getOrNull() }
                ?.get("pending_approvals")?.jsonPrimitive?.intOrNull ?: 0
            val assistantObj = summaryObj["assistant"]?.let { runCatching { it.jsonObject }.getOrNull() }
            val sleepingCps = assistantObj?.get("sleeping_checkpoints")?.jsonPrimitive?.intOrNull ?: 0
            val urgentTriage = assistantObj?.get("urgent_triage")?.jsonPrimitive?.intOrNull ?: 0
            app.updateLiveInboxBadge(pendingApprovals + sleepingCps + urgentTriage)
            if (sleepingCps <= 0) clearCheckpointReminder(this)
        }
        val activeRunsArr = obj["active_runs"]?.let { runCatching { it.jsonArray }.getOrNull() }
        if (activeRunsArr != null) {
            val parsedRuns = activeRunsArr.mapNotNull { item ->
                val rObj = runCatching { item.jsonObject }.getOrNull() ?: return@mapNotNull null
                val rid = rObj["run_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (rid.isBlank()) return@mapNotNull null
                LiveRunSummary(
                    runId = rid,
                    sessionId = rObj["session_id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null },
                    workspaceId = rObj["environment_id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null },
                    backend = rObj["backend"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                    label = rObj["label"]?.jsonPrimitive?.contentOrNull.orEmpty(),
                    state = rObj["state"]?.jsonPrimitive?.contentOrNull ?: "running",
                    pendingApprovalId = rObj["pending_approval_id"]?.jsonPrimitive?.contentOrNull?.ifBlank { null },
                )
            }
            app.updateLiveActiveRuns(parsedRuns)
        }
        val approvals = obj["pending_approvals"]?.let { runCatching { it.jsonArray }.getOrNull() }
        if (approvals != null) {
            val activeIds = HashSet<String>()
            for (item in approvals) {
                val aObj = runCatching { item.jsonObject }.getOrNull() ?: continue
                val approvalId = aObj["approval_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val runId = aObj["run_id"]?.jsonPrimitive?.contentOrNull.orEmpty()
                if (approvalId.isEmpty() || runId.isEmpty()) continue
                activeIds.add(approvalId)
                if (notifiedApprovalIds.add(approvalId)) {
                    val tool = aObj["tool_name"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                        ?: aObj["tool"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                        ?: aObj["backend"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                        ?: "高危操作审批"
                    val wsName = aObj["workspace_name"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                    val summary = aObj["summary"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                        ?: aObj["command"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                        ?: aObj["label"]?.jsonPrimitive?.contentOrNull?.ifBlank { null }
                        ?: wsName?.let { "工作区 $it 等待确认" }
                        ?: "点击打开 Agent Studio 复核"
                    postApprovalNotification(profile, runId, approvalId, tool, summary)
                }
            }
            reconcileApprovalNotifications(this, profile.name, activeIds)
        }
    }

    private fun postApprovalNotification(
        profile: ConsoleProfile,
        runId: String,
        approvalId: String,
        rawTitle: String,
        rawSummary: String,
    ) = postRedactedApprovalNotification(this, profile, runId, approvalId, rawTitle, rawSummary)

    private fun postApprovalSummary(consoleName: String, count: Int) =
        postApprovalSummaryNotification(this, consoleName, count)

    private fun updateMonitorText(consoleName: String, status: String) {
        getSystemService(NotificationManager::class.java)
            ?.notify(NOTIF_ID_MONITOR, buildMonitorNotification(consoleName, status))
    }

    private fun buildMonitorNotification(consoleName: String, status: String): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pi = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        return NotificationCompat.Builder(this, StudioApp.CHANNEL_MONITOR)
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentTitle("Agent Studio · $consoleName")
            .setContentText(status)
            .setOngoing(true)
            .setSilent(true)
            .setContentIntent(pi)
            .build()
    }

    companion object {
        const val ACTION_START = "ai.agentstudio.android.action.START_EVENTS"
        const val ACTION_STOP = "ai.agentstudio.android.action.STOP_EVENTS"
        const val EXTRA_TARGET_TAB = "target_tab"
        private const val GROUP_APPROVALS = "ai.agentstudio.android.GROUP_APPROVALS"
        private const val NOTIF_ID_MONITOR = 1001
        private const val NOTIF_ID_APPROVAL_SUMMARY = 1999
        private const val NOTIF_ID_CHECKPOINT_REMINDER = 1998

        // Shared deduplication sets between live SSE service and 24/7 WorkManager watchdog (P1-12).
        internal val notifiedApprovalIds: MutableSet<String> = ConcurrentHashMap.newKeySet()
        internal val notifiedCheckpointIds: MutableSet<String> = ConcurrentHashMap.newKeySet()

        fun approvalNotificationId(approvalId: String): Int =
            2000 + (MobileWireOps.sha256Hex(approvalId).take(7).toInt(16) and 0x7FFFF)

        internal fun reconcileApprovalNotifications(context: Context, consoleName: String, activeIds: Set<String>) {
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

        internal fun clearCheckpointReminder(context: Context) {
            notifiedCheckpointIds.clear()
            context.getSystemService(NotificationManager::class.java)?.cancel(NOTIF_ID_CHECKPOINT_REMINDER)
        }

        internal fun postRedactedApprovalNotification(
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
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TARGET_TAB, "inbox")
            }
            val openPi = PendingIntent.getActivity(context, notifId, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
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

        internal fun postApprovalSummaryNotification(context: Context, consoleName: String, count: Int) {
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TARGET_TAB, "inbox")
            }
            val openPi = PendingIntent.getActivity(context, NOTIF_ID_APPROVAL_SUMMARY, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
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

        internal fun postCheckpointReminderNotification(context: Context, consoleName: String, count: Int, sampleTitle: String) {
            val safeTitle = MobileWireOps.redactSecrets(sampleTitle, 80).ifEmpty { "等待人工复核" }
            val openIntent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_TARGET_TAB, "inbox")
            }
            val openPi = PendingIntent.getActivity(context, NOTIF_ID_CHECKPOINT_REMINDER, openIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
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

        fun start(context: Context) {
            val intent = Intent(context, StudioEventsService::class.java).apply { action = ACTION_START }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            runCatching { context.stopService(Intent(context, StudioEventsService::class.java)) }
        }
    }
}
