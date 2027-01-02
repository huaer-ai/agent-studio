package ai.agentstudio.android

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import ai.agentstudio.android.data.ConsoleStore
import ai.agentstudio.android.data.StudioRepository
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.service.AppShortcutsHelper
import ai.agentstudio.android.service.ApprovalWatchdogWorker
import ai.agentstudio.android.service.OutboxFlushWorker
import ai.agentstudio.android.service.StudioStatusWidgetProvider
import ai.agentstudio.android.service.WidgetStatusStore
import ai.agentstudio.android.util.ConsoleChannelStore
import ai.agentstudio.android.util.LiveRunSummary
import ai.agentstudio.android.util.LocalSnapshotCache
import ai.agentstudio.android.util.OfflineOutboxStore
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow

enum class SseConnectionState {
    IDLE,
    CONNECTING,
    LIVE,
    RECONNECTING,
    UNAUTHORIZED,
}

class StudioApp : Application() {
    lateinit var consoleStore: ConsoleStore
        private set
    lateinit var channelStore: ConsoleChannelStore
        private set
    lateinit var snapshotCache: LocalSnapshotCache
        private set
    lateinit var outboxStore: OfflineOutboxStore
        private set
    lateinit var rpcClient: StudioRpcClient
        private set
    lateinit var repository: StudioRepository
        private set

    private val _sseState = MutableStateFlow(SseConnectionState.IDLE)
    val sseState: StateFlow<SseConnectionState> = _sseState.asStateFlow()

    private val _eventTicks = MutableSharedFlow<String>(extraBufferCapacity = 32)
    val eventTicks: SharedFlow<String> = _eventTicks.asSharedFlow()

    private val _liveInboxBadge = MutableStateFlow(0)
    val liveInboxBadge: StateFlow<Int> = _liveInboxBadge.asStateFlow()

    private val _liveActiveRuns = MutableStateFlow<List<LiveRunSummary>>(emptyList())
    val liveActiveRuns: StateFlow<List<LiveRunSummary>> = _liveActiveRuns.asStateFlow()

    @Volatile
    private var livePendingApprovals: Int = 0
    @Volatile
    private var liveSleepingCheckpoints: Int = 0
    @Volatile
    private var liveUrgentTriage: Int = 0

    override fun onCreate() {
        super.onCreate()
        consoleStore = ConsoleStore(this)
        channelStore = ConsoleChannelStore(this)
        snapshotCache = LocalSnapshotCache(this)
        outboxStore = OfflineOutboxStore(this)
        rpcClient = StudioRpcClient()
        repository = StudioRepository(rpcClient)
        ensureNotificationChannels()
        AppShortcutsHelper.registerDynamicShortcuts(this)
        val storeState = consoleStore.state.value
        if (storeState.backgroundMonitorEnabled && storeState.activeProfile != null) {
            ApprovalWatchdogWorker.schedule(this)
        }
        if (outboxStore.items.value.isNotEmpty()) {
            OutboxFlushWorker.enqueueWhenConnected(this)
        }
    }

    fun updateSseState(next: SseConnectionState) {
        _sseState.value = next
        // Only update state badge — never bump synced timestamp on disconnect/reconnect transitions (AA2-0 P1-6).
        syncWidgetSnapshot(bumpTimestamp = false)
    }

    fun emitEventTick(topic: String) {
        _eventTicks.tryEmit(topic)
    }

    fun updateLiveInboxBadge(count: Int) {
        _liveInboxBadge.value = count.coerceAtLeast(0)
        if (count <= 0) {
            livePendingApprovals = 0
            liveSleepingCheckpoints = 0
            liveUrgentTriage = 0
        }
        syncWidgetSnapshot(bumpTimestamp = false)
    }

    fun updateLiveInboxBreakdown(
        approvals: Int,
        checkpoints: Int,
        urgentTriage: Int,
        activeRunsOverride: Int? = null,
        headlineOverride: String? = null,
    ) {
        livePendingApprovals = approvals.coerceAtLeast(0)
        liveSleepingCheckpoints = checkpoints.coerceAtLeast(0)
        liveUrgentTriage = urgentTriage.coerceAtLeast(0)
        _liveInboxBadge.value = livePendingApprovals + liveSleepingCheckpoints + liveUrgentTriage
        syncWidgetSnapshot(
            bumpTimestamp = true,
            activeRunsOverride = activeRunsOverride,
            headlineOverride = headlineOverride,
        )
    }

    fun updateLiveActiveRuns(runs: List<LiveRunSummary>) {
        _liveActiveRuns.value = runs
        syncWidgetSnapshot(bumpTimestamp = true)
    }

    fun syncWidgetSnapshot(
        bumpTimestamp: Boolean = false,
        activeRunsOverride: Int? = null,
        headlineOverride: String? = null,
    ) {
        runCatching {
            val active = if (::consoleStore.isInitialized) consoleStore.state.value.activeProfile else null
            if (active == null) {
                WidgetStatusStore.clear(this)
            } else {
                val runs = _liveActiveRuns.value
                val runCount = activeRunsOverride ?: runs.size
                val pendingFromRuns = runs.count { !it.pendingApprovalId.isNullOrBlank() }
                val effectiveApprovals = maxOf(livePendingApprovals, pendingFromRuns)
                val computedHeadline = headlineOverride ?: (
                    runs.firstOrNull { !it.pendingApprovalId.isNullOrBlank() }
                        ?.let { "待审批: ${it.label.ifBlank { it.backend }}" }
                        ?: runs.firstOrNull()?.let { "运行中: ${it.label.ifBlank { it.backend }}" }
                        ?: ""
                    )
                val clearedAll = effectiveApprovals == 0 && liveSleepingCheckpoints == 0 && liveUrgentTriage == 0 && runCount == 0
                WidgetStatusStore.update(this) { cur ->
                    cur.copy(
                        consoleName = active.name,
                        sseState = _sseState.value.name,
                        pendingApprovals = effectiveApprovals,
                        activeRuns = runCount,
                        sleepingCheckpoints = liveSleepingCheckpoints,
                        urgentTriage = liveUrgentTriage,
                        headline = when {
                            computedHeadline.isNotBlank() -> computedHeadline
                            clearedAll -> ""
                            else -> cur.headline
                        },
                        updatedAtMs = if (bumpTimestamp) System.currentTimeMillis() else cur.updatedAtMs,
                    )
                }
            }
            StudioStatusWidgetProvider.requestUpdate(this)
        }
    }

    private fun ensureNotificationChannels() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = getSystemService(NotificationManager::class.java) ?: return

        val monitorChannel = NotificationChannel(
            CHANNEL_MONITOR,
            "控制台实时连接",
            NotificationManager.IMPORTANCE_LOW,
        ).apply {
            description = "保持 Agent Studio SSE 事件流在线以便及时接收审批与任务提醒"
            setShowBadge(false)
        }

        val approvalChannel = NotificationChannel(
            CHANNEL_APPROVALS,
            "高危审批与人工决策",
            NotificationManager.IMPORTANCE_HIGH,
        ).apply {
            description = "Agent 等待确认的命令审批与过夜检查点提醒"
            enableVibration(true)
        }

        val updatesChannel = NotificationChannel(
            CHANNEL_UPDATES,
            "任务完成与紧急分诊",
            NotificationManager.IMPORTANCE_DEFAULT,
        ).apply {
            description = "远端 Agent 运行完成/失败通知（支持通知栏快捷回复）与紧急分诊提醒"
        }

        nm.createNotificationChannel(monitorChannel)
        nm.createNotificationChannel(approvalChannel)
        nm.createNotificationChannel(updatesChannel)
    }

    companion object {
        const val CHANNEL_MONITOR = "studio_sse_monitor"
        const val CHANNEL_APPROVALS = "studio_approvals"
        const val CHANNEL_UPDATES = "studio_updates"
    }
}
