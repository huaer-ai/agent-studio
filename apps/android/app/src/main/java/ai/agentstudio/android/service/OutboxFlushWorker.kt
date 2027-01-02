package ai.agentstudio.android.service

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import ai.agentstudio.android.StudioApp
import ai.agentstudio.android.data.StudioRpcException
import ai.agentstudio.android.util.MobileTaskAutonomyOps
import ai.agentstudio.android.util.OfflineOutboxStore
import java.util.concurrent.TimeUnit

/**
 * WorkManager worker that automatically drains `OfflineOutboxStore` once connectivity returns (Wave AA2-B).
 * Uses idempotent `request_id = item.id` for chat sends so retries never duplicate user turns.
 */
class OutboxFlushWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val app = applicationContext as? StudioApp ?: return Result.success()
        val profilesById = app.consoleStore.state.value.profiles.associateBy { it.id }
        val pending = app.outboxStore.items.value
        if (pending.isEmpty()) return Result.success()

        var needsRetry = false
        var deliveredAny = false
        for (item in pending) {
            val profile = profilesById[item.consoleId]
            if (profile == null) {
                app.outboxStore.remove(item.id)
                continue
            }
            val res = runCatching {
                when (item.kind) {
                    OfflineOutboxStore.KIND_CHAT_SEND -> {
                        app.repository.sendChatPrompt(
                            profile = profile,
                            sessionId = item.targetId,
                            text = item.body,
                            mode = item.mode.ifBlank { "queue" },
                            requestId = item.id,
                        )
                    }
                    OfflineOutboxStore.KIND_TASK_CREATE -> {
                        app.repository.createTask(
                            profile = profile,
                            title = item.title,
                            status = item.status ?: "todo",
                            projectId = item.projectId,
                            notes = item.body.takeIf { it.isNotBlank() },
                        )
                    }
                    OfflineOutboxStore.KIND_TASK_UPDATE -> {
                        app.repository.updateTask(
                            profile = profile,
                            taskId = item.targetId,
                            status = item.status,
                            priority = item.priority,
                            progressNote = item.body.takeIf { it.isNotBlank() },
                        )
                    }
                    OfflineOutboxStore.KIND_TASK_COMMENT -> {
                        MobileTaskAutonomyOps.addTaskComment(
                            rpc = app.repository.rpc,
                            profile = profile,
                            taskId = item.targetId,
                            body = item.body,
                        )
                    }
                }
            }
            if (res.isSuccess) {
                app.outboxStore.remove(item.id)
                deliveredAny = true
            } else {
                val err = res.exceptionOrNull()
                val http = (err as? StudioRpcException)?.httpStatus ?: 0
                if (http == 401 || http == 403) {
                    app.outboxStore.markAttempt(item.id, "会话已过期，请重新连接控制台")
                    break
                } else if (http in 400..499 && http != 408) {
                    // Permanent validation / not-found rejection: drop after recording once so queue never blocks.
                    app.outboxStore.remove(item.id)
                } else {
                    app.outboxStore.markAttempt(item.id, err?.message ?: "网络波动，稍后自动重试")
                    if (item.attempts >= MAX_ATTEMPTS) {
                        app.outboxStore.remove(item.id)
                    } else {
                        needsRetry = true
                        break
                    }
                }
            }
        }
        if (deliveredAny) {
            app.emitEventTick("outbox_flushed")
        }
        return if (needsRetry) Result.retry() else Result.success()
    }

    companion object {
        private const val UNIQUE_NAME = "agent_studio_outbox_flush_v1"
        private const val MAX_ATTEMPTS = 8

        fun enqueueWhenConnected(context: Context) {
            runCatching {
                val req = OneTimeWorkRequestBuilder<OutboxFlushWorker>()
                    .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                    .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
                    .build()
                WorkManager.getInstance(context.applicationContext)
                    .enqueueUniqueWork(UNIQUE_NAME, ExistingWorkPolicy.REPLACE, req)
            }
        }
    }
}
