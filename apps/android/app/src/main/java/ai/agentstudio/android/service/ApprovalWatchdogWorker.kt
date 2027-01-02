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
 * 24/7 zero-GMS WorkManager approval watchdog & cold widget sync (N1 / I23 / I24 / AA2-0).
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
            // Restore persisted widget snapshot so "正在同步控制台状态…" never sticks on failure/retry (AA2-0 P1-6).
            StudioStatusWidgetProvider.requestUpdate(applicationContext)
            return Result.retry()
        }

        val snap = inboxRes.getOrNull() ?: return Result.success()
        val urgentItems = snap.triageItems.filter { it.priority == "urgent" }
        val urgentCount = urgentItems.size

        // AA2-0 P1-6: on cold process start or manual widget refresh, also fetch active run count accurately.
        val activeRunCount = if (forceRefresh || app.liveActiveRuns.value.isEmpty()) {
            runCatching {
                app.repository.loadWorkspaces(profile).runs.count { it.state == "running" }
            }.getOrDefault(app.liveActiveRuns.value.size)
        } else {
            app.liveActiveRuns.value.size
        }

        val widgetHeadline = snap.pendingApprovalRuns.firstOrNull()?.let { r ->
            "待审批: ${r.pendingApproval?.tool?.ifBlank { null } ?: r.label?.ifBlank { null } ?: r.backend}"
        } ?: snap.checkpoints.firstOrNull()?.let { cp ->
            "检查点: ${cp.title}"
        } ?: urgentItems.firstOrNull()?.let { t ->
            "紧急分诊: ${t.title}"
        } ?: ""

        app.updateLiveInboxBreakdown(
            approvals = snap.pendingApprovalRuns.size,
            checkpoints = snap.checkpoints.size,
            urgentTriage = urgentCount,
            activeRunsOverride = activeRunCount,
            headlineOverride = widgetHeadline,
        )

        val activeIds = HashSet<String>()
        for (run in snap.pendingApprovalRuns) {
            val apId = run.pendingApprovalId?.takeIf { it.isNotBlank() } ?: continue
            activeIds.add(apId)
            if (StudioNotificationHelper.notifiedApprovalIds.add(apId)) {
                val tool = run.pendingApproval?.tool?.ifBlank { null } ?: run.backend.ifBlank { "高危操作审批" }
                val summary = run.pendingApproval?.command?.ifBlank { null }
                    ?: run.pendingApproval?.summary?.ifBlank { null }
                    ?: run.label?.ifBlank { null }
                    ?: "点击打开 Agent Studio 复核"
                StudioNotificationHelper.postRedactedApprovalNotification(
                    context = applicationContext,
                    profile = profile,
                    runId = run.runId,
                    approvalId = apId,
                    rawTitle = tool,
                    rawSummary = summary,
                )
            }
        }
        StudioNotificationHelper.reconcileApprovalNotifications(applicationContext, profile.name, activeIds)

        if (snap.checkpoints.isEmpty()) {
            StudioNotificationHelper.clearCheckpointReminder(applicationContext)
        } else {
            val cpIds = snap.checkpoints.map { it.checkpointId }.toSet()
            val hasNewCp = cpIds.any { StudioNotificationHelper.notifiedCheckpointIds.add(it) }
            StudioNotificationHelper.notifiedCheckpointIds.retainAll(cpIds)
            if (hasNewCp) {
                StudioNotificationHelper.postCheckpointReminderNotification(
                    context = applicationContext,
                    consoleName = profile.name,
                    count = snap.checkpoints.size,
                    sampleTitle = snap.checkpoints.first().title,
                )
            }
        }

        for (t in urgentItems.take(3)) {
            StudioNotificationHelper.postUrgentTriageNotification(
                context = applicationContext,
                profile = profile,
                triageId = t.triageId,
                rawTitle = t.title,
                rawSummary = t.summary.orEmpty(),
            )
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
