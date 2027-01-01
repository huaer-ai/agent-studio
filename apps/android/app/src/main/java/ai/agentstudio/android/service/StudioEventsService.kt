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
import ai.agentstudio.android.data.ApprovalOpId
import ai.agentstudio.android.data.ConsoleProfile
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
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
 * Strictly strips secrets before posting notifications (I17/I23) and wires deterministic op_id Quick Approve/Deny actions (I24).
 */
class StudioEventsService : Service() {
    private val serviceScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private var watchJob: Job? = null
    private var activeSource: EventSource? = null
    private val notifiedApprovalIds = ConcurrentHashMap.newKeySet<String>()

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

    override fun onDestroy() {
        activeSource?.cancel()
        activeSource = null
        watchJob?.cancel()
        serviceScope.cancel()
        (application as? StudioApp)?.updateSseState(SseConnectionState.IDLE)
        super.onDestroy()
    }

    private fun startWatchLoop(app: StudioApp) {
        activeSource?.cancel()
        activeSource = null
        watchJob?.cancel()
        watchJob = serviceScope.launch {
            var backoffMs = 1500L
            while (isActive) {
                val profile = app.consoleStore.state.value.activeProfile
                if (profile == null || !app.consoleStore.state.value.backgroundMonitorEnabled) {
                    stopSelf()
                    return@launch
                }
                app.updateSseState(SseConnectionState.CONNECTING)
                updateMonitorText(profile.name, "连接中…")
                val authOk = runCatching { app.rpcClient.authenticate(profile) }.isSuccess
                if (!authOk) {
                    val backup = if (app.channelStore.isAutoFailoverEnabled(profile.id)) {
                        updateMonitorText(profile.name, "主通道失连，正在探测备用通道…")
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
                    updateMonitorText(profile.name, "等待重连…")
                    delay(backoffMs)
                    backoffMs = min(backoffMs * 2, 30_000L)
                    continue
                }

                val closedSignal = kotlinx.coroutines.CompletableDeferred<Boolean>()
                val listener = object : EventSourceListener() {
                    override fun onOpen(eventSource: EventSource, response: Response) {
                        if (eventSource !== activeSource) return
                        backoffMs = 1500L
                        app.updateSseState(SseConnectionState.LIVE)
                        updateMonitorText(profile.name, "实时在线 · 等待审批与任务事件")
                        app.emitEventTick("open")
                    }

                    override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                        if (eventSource !== activeSource) return
                        handleSseEvent(app, profile, type.orEmpty(), data)
                    }

                    override fun onClosed(eventSource: EventSource) {
                        if (eventSource === activeSource) closedSignal.complete(false)
                    }

                    override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                        if (eventSource !== activeSource) return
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
                activeSource = app.rpcClient.openEventStream(profile, listener)
                val wasUnauthorized = try {
                    closedSignal.await()
                } finally {
                    activeSource?.cancel()
                    activeSource = null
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
        val obj = runCatching { app.rpcClient.json.decodeFromString<JsonObject>(rawData) }.getOrNull() ?: return
        val approvals = obj["pending_approvals"]?.let { runCatching { it.jsonArray }.getOrNull() }
        if (approvals != null) {
            val activeIds = HashSet<String>()
            for (item in approvals) {
                val aObj = runCatching { item.jsonObject }.getOrNull() ?: continue
                val approvalId = aObj["approval_id"]?.jsonPrimitive?.content.orEmpty()
                val runId = aObj["run_id"]?.jsonPrimitive?.content.orEmpty()
                if (approvalId.isEmpty() || runId.isEmpty()) continue
                activeIds.add(approvalId)
                if (notifiedApprovalIds.add(approvalId)) {
                    val title = aObj["tool"]?.jsonPrimitive?.content
                        ?: aObj["backend"]?.jsonPrimitive?.content
                        ?: "高危操作审批"
                    val summary = aObj["summary"]?.jsonPrimitive?.content
                        ?: aObj["command"]?.jsonPrimitive?.content
                        ?: "等待你确认执行"
                    postApprovalNotification(profile, runId, approvalId, title, summary)
                }
            }
            notifiedApprovalIds.retainAll(activeIds)
        }
    }

    private fun postApprovalNotification(
        profile: ConsoleProfile,
        runId: String,
        approvalId: String,
        rawTitle: String,
        rawSummary: String,
    ) {
        val safeTitle = ApprovalOpId.redactForNotification(rawTitle, 64).ifEmpty { "需要审批" }
        val safeSummary = ApprovalOpId.redactForNotification(rawSummary, 140).ifEmpty { "点击打开 Agent Studio 复核" }
        val notifId = approvalNotificationId(approvalId)

        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_TARGET_TAB, "inbox")
        }
        val openPi = PendingIntent.getActivity(
            this,
            notifId,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val approvePi = ApprovalActionReceiver.createPendingIntent(
            this,
            profile.id,
            runId,
            approvalId,
            "approve",
            notifId,
        )
        val denyPi = ApprovalActionReceiver.createPendingIntent(
            this,
            profile.id,
            runId,
            approvalId,
            "deny",
            notifId,
        )

        val notif = NotificationCompat.Builder(this, StudioApp.CHANNEL_APPROVALS)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle("${profile.name} · $safeTitle")
            .setContentText(safeSummary)
            .setStyle(NotificationCompat.BigTextStyle().bigText(safeSummary))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(openPi)
            .addAction(0, "批准", approvePi)
            .addAction(0, "拒绝", denyPi)
            .build()

        getSystemService(NotificationManager::class.java)?.notify(notifId, notif)
    }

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
        private const val NOTIF_ID_MONITOR = 1001

        fun approvalNotificationId(approvalId: String): Int =
            2000 + (approvalId.hashCode() and 0x7FFF)

        fun start(context: Context) {
            val intent = Intent(context, StudioEventsService::class.java).apply { action = ACTION_START }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun stop(context: Context) {
            val intent = Intent(context, StudioEventsService::class.java).apply { action = ACTION_STOP }
            context.startService(intent)
        }
    }
}
