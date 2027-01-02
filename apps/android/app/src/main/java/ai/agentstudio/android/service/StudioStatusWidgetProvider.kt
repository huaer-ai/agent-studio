package ai.agentstudio.android.service

import ai.agentstudio.android.MainActivity
import ai.agentstudio.android.R
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.widget.RemoteViews

/**
 * Native Android Home Screen AppWidget showing live sanitized Agent Studio status (I22 / I23 / AA2-0).
 * Only handles `APPWIDGET_UPDATE`; manual refresh clicks route to non-exported `WidgetRefreshReceiver`.
 */
class StudioStatusWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        val snap = WidgetStatusStore.load(context)
        val views = buildRemoteViews(context, snap)
        for (id in appWidgetIds) {
            appWidgetManager.updateAppWidget(id, views)
        }
    }

    companion object {
        private const val REQ_INBOX = 4101
        private const val REQ_WORKSPACES = 4102
        private const val REQ_CHECKPOINTS = 4103
        private const val REQ_MUSE = 4104
        private const val REQ_REFRESH = 4105

        fun requestUpdate(context: Context) {
            renderTransient(context, WidgetStatusStore.load(context))
        }

        internal fun renderTransient(context: Context, snapshot: WidgetStatusSnapshot) {
            runCatching {
                val appCtx = context.applicationContext
                val mgr = AppWidgetManager.getInstance(appCtx) ?: return
                val ids = mgr.getAppWidgetIds(ComponentName(appCtx, StudioStatusWidgetProvider::class.java))
                if (ids.isEmpty()) return
                val views = buildRemoteViews(appCtx, WidgetStatusStore.sanitizeWidgetSnapshot(snapshot))
                for (id in ids) {
                    mgr.updateAppWidget(id, views)
                }
            }
        }

        private fun buildRemoteViews(context: Context, snap: WidgetStatusSnapshot): RemoteViews {
            val views = RemoteViews(context.packageName, R.layout.widget_studio_status)
            val title = snap.consoleName.ifBlank { "Agent Studio" }
            views.setTextViewText(R.id.widget_console_name, title)
            views.setTextViewText(R.id.widget_sse_status, WidgetStatusStore.formatSseBadge(snap.sseState))
            views.setTextViewText(R.id.widget_count_approvals, snap.pendingApprovals.toString())
            views.setTextViewText(R.id.widget_count_runs, snap.activeRuns.toString())
            views.setTextViewText(
                R.id.widget_count_checkpoints,
                (snap.sleepingCheckpoints + snap.urgentTriage).toString(),
            )
            val rel = WidgetStatusStore.formatRelativeTime(snap.updatedAtMs)
            val footer = when {
                snap.consoleName.isBlank() -> "点击配对控制台"
                snap.headline.isNotBlank() -> "${snap.headline} · $rel"
                snap.pendingApprovals > 0 -> "有 ${snap.pendingApprovals} 项高危审批待复核 · $rel"
                snap.activeRuns > 0 -> "${snap.activeRuns} 个 Agent 运行中 · $rel"
                else -> "一切就绪 · $rel"
            }
            views.setTextViewText(R.id.widget_headline, footer)

            views.setOnClickPendingIntent(R.id.widget_metric_approvals, tabPendingIntent(context, REQ_INBOX, "inbox"))
            views.setOnClickPendingIntent(R.id.widget_metric_runs, tabPendingIntent(context, REQ_WORKSPACES, "workspaces"))
            // AA2-0 P1-6: checkpoints & urgent triage live in the Inbox tab, not Tasks.
            views.setOnClickPendingIntent(R.id.widget_metric_checkpoints, tabPendingIntent(context, REQ_CHECKPOINTS, "inbox"))
            views.setOnClickPendingIntent(R.id.widget_headline, tabPendingIntent(context, REQ_INBOX, "inbox"))
            views.setOnClickPendingIntent(R.id.widget_btn_muse, musePendingIntent(context))
            views.setOnClickPendingIntent(R.id.widget_btn_refresh, refreshPendingIntent(context))
            return views
        }

        private fun tabPendingIntent(context: Context, reqCode: Int, tab: String): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(StudioEventsService.EXTRA_TARGET_TAB, tab)
            }
            return PendingIntent.getActivity(
                context,
                reqCode,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        private fun musePendingIntent(context: Context): PendingIntent {
            val intent = Intent(context, MainActivity::class.java).apply {
                action = Intent.ACTION_VIEW
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(AppShortcutsHelper.EXTRA_SHORTCUT_ACTION, AppShortcutsHelper.SHORTCUT_ASK_MUSE)
            }
            return PendingIntent.getActivity(
                context,
                REQ_MUSE,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }

        private fun refreshPendingIntent(context: Context): PendingIntent {
            val intent = Intent(context, WidgetRefreshReceiver::class.java).apply {
                action = WidgetRefreshReceiver.ACTION_REFRESH
            }
            return PendingIntent.getBroadcast(
                context,
                REQ_REFRESH,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
        }
    }
}
