package ai.agentstudio.android.service

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.workDataOf

/**
 * Non-exported broadcast receiver exclusively for Home Screen Widget manual refresh clicks (AA2-0 P1-6).
 * Prevents third-party apps from triggering broadcast DoS against exported `AppWidgetProvider`,
 * and avoids leaving the widget stuck on "正在同步控制台状态…" when the device is offline.
 */
class WidgetRefreshReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != ACTION_REFRESH) return
        val appCtx = context.applicationContext
        val current = WidgetStatusStore.load(appCtx)
        if (!hasActiveNetwork(appCtx)) {
            StudioStatusWidgetProvider.renderTransient(appCtx, current.copy(headline = "当前无网络，联网后自动刷新"))
            return
        }
        StudioStatusWidgetProvider.renderTransient(appCtx, current.copy(headline = "正在同步控制台状态…"))
        val enqueued = runCatching {
            val req = OneTimeWorkRequestBuilder<ApprovalWatchdogWorker>()
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .setInputData(workDataOf(ApprovalWatchdogWorker.KEY_FORCE_REFRESH to true))
                .build()
            WorkManager.getInstance(appCtx)
                .enqueueUniqueWork(UNIQUE_REFRESH_WORK, ExistingWorkPolicy.REPLACE, req)
            true
        }.getOrDefault(false)
        if (!enqueued) {
            StudioStatusWidgetProvider.requestUpdate(appCtx)
        }
    }

    private fun hasActiveNetwork(context: Context): Boolean = runCatching {
        val cm = context.getSystemService(ConnectivityManager::class.java) ?: return@runCatching true
        val net = cm.activeNetwork ?: return@runCatching false
        val caps = cm.getNetworkCapabilities(net) ?: return@runCatching false
        caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }.getOrDefault(true)

    companion object {
        const val ACTION_REFRESH = "ai.agentstudio.android.internal.WIDGET_REFRESH"
        private const val UNIQUE_REFRESH_WORK = "agent_studio_widget_refresh_v1"
    }
}
