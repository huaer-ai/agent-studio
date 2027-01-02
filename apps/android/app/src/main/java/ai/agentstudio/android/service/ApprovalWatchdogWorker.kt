package ai.agentstudio.android.service

import ai.agentstudio.android.SseConnectionState
import ai.agentstudio.android.StudioApp
import ai.agentstudio.android.data.StudioRpcException
import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import java.util.concurrent.TimeUnit

/**
 * 24/7 zero-GMS WorkManager approval watchdog (N1 / I23 / I24).
 * Complements `StudioEventsService` foreground SSE by periodically recovering missed
 * pending approvals & sleeping checkpoints after Android 15 6h dataSync FGS timeout
 * or OEM aggressive background process kills.
 */
class ApprovalWatchdogWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val app = applicationContext as? StudioApp ?: return Result.success()
        val state = app.consoleStore.state.value
        val profile = state.activeProfile
        val forceRefresh = inputData.getBoolean(KEY_FORCE_REFRESH, false)
        if (!forceRefresh && (!state.backgroundMonitorEnabled || profile == null)) {
            return Result.success()
        }
        if (profile == null) {
            WidgetStatusStore.clear(applicationContext)
            StudioStatusWidgetProvider.requestUpdate(applicationContext)
            return Result.success()
        }
        // When live SSE foreground service is actively connected, skip redundant polling to preserve battery.
        if (!forceRefresh && app.sseState.value == SseConnectionState.LIVE) {
            return Result.success()
        }

        val inboxRes = runCatching { app.repository.loadInbox(profile) }
        val err = inboxRes.exceptionOrNull()
        if (err != null) {
            val status = (err as? StudioRpcException)?.httpStatus
            if (status == 401 || status == 403) {
                app.rpcClient.cookieJar.clearHost(profile.origin)
                app.updateSseState(SseConnectionState.UNAUTHORIZED)
                return Result.success()
            }
            return Result.retry()
        }

        val snap = inboxRes.getOrNull() ?: return Result.success()
        val urgentCount = snap.triageItems.count { it.priority == "urgent" }
        val badgeCount = snap.pendingApprovalRuns.size + snap.checkpoints.size + urgentCount
        app.updateLiveInboxBadge(badgeCount)

        val widgetHeadline = snap.pendingApprovalRuns.firstOrNull()?.let { r ->
            "待审批: ${r.pendingApproval?.tool?.ifBlank { null } ?: r.label?.ifBlank { null } ?: r.backend}"
        } ?: snap.checkpoints.firstOrNull()?.let { cp ->
            "检查点: ${cp.title}"
        } ?: snap.triageItems.firstOrNull { it.priority == "urgent" }?.let { t ->
            "紧急分诊: ${t.title}"
        } ?: ""
        WidgetStatusStore.save(
            applicationContext,
            WidgetStatusSnapshot(
                consoleName = profile.name,
                sseState = app.sseState.value.name,
                pendingApprovals = snap.pendingApprovalRuns.size,
                activeRuns = app.liveActiveRuns.value.size,
                sleepingCheckpoints = snap.checkpoints.size,
                urgentTriage = urgentCount,
                headline = widgetHeadline,
                updatedAtMs = System.currentTimeMillis(),
            ),
        )
        StudioStatusWidgetProvider.requestUpdate(applicationContext)

        val activeIds = HashSet<String>()
        for (run in snap.pendingApprovalRuns) {
            val apId = run.pendingApprovalId?.takeIf { it.isNotBlank() } ?: continue
            activeIds.add(apId)
            if (StudioEventsService.notifiedApprovalIds.add(apId)) {
                val tool = run.pendingApproval?.tool?.ifBlank { null } ?: run.backend.ifBlank { "高危操作审批" }
                val summary = run.pendingApproval?.command?.ifBlank { null }
                    ?: run.pendingApproval?.summary?.ifBlank { null }
                    ?: run.label?.ifBlank { null }
                    ?: "点击打开 Agent Studio 复核"
                StudioEventsService.postRedactedApprovalNotification(
                    context = applicationContext,
                    profile = profile,
                    runId = run.runId,
                    approvalId = apId,
                    rawTitle = tool,
                    rawSummary = summary,
                )
            }
        }
        StudioEventsService.reconcileApprovalNotifications(applicationContext, profile.name, activeIds)

        if (snap.checkpoints.isEmpty()) {
            StudioEventsService.clearCheckpointReminder(applicationContext)
        } else {
            val cpIds = snap.checkpoints.map { it.checkpointId }.toSet()
            val hasNewCp = cpIds.any { StudioEventsService.notifiedCheckpointIds.add(it) }
            StudioEventsService.notifiedCheckpointIds.retainAll(cpIds)
            if (hasNewCp) {
                StudioEventsService.postCheckpointReminderNotification(
                    context = applicationContext,
                    consoleName = profile.name,
                    count = snap.checkpoints.size,
                    sampleTitle = snap.checkpoints.first().title,
                )
            }
        }

        return Result.success()
    }

    companion object {
        const val KEY_FORCE_REFRESH = "force_refresh"
        private const val UNIQUE_WORK_NAME = "agent_studio_approval_watchdog_v1"

        fun schedule(context: Context) {
            runCatching {
                val constraints = Constraints.Builder()
                    .setRequiredNetworkType(NetworkType.CONNECTED)
                    .build()
                val req = PeriodicWorkRequestBuilder<ApprovalWatchdogWorker>(15, TimeUnit.MINUTES)
                    .setConstraints(constraints)
                    .build()
                WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
                    UNIQUE_WORK_NAME,
                    ExistingPeriodicWorkPolicy.KEEP,
                    req,
                )
            }
        }

        fun cancel(context: Context) {
            runCatching {
                WorkManager.getInstance(context.applicationContext).cancelUniqueWork(UNIQUE_WORK_NAME)
            }
        }
    }
}
