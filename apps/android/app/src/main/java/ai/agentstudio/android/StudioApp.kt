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
import ai.agentstudio.android.util.ConsoleChannelStore
import ai.agentstudio.android.util.LiveRunSummary
import ai.agentstudio.android.util.LocalSnapshotCache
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

    override fun onCreate() {
        super.onCreate()
        consoleStore = ConsoleStore(this)
        channelStore = ConsoleChannelStore(this)
        snapshotCache = LocalSnapshotCache(this)
        rpcClient = StudioRpcClient()
        repository = StudioRepository(rpcClient)
        ensureNotificationChannels()
        AppShortcutsHelper.registerDynamicShortcuts(this)
        val storeState = consoleStore.state.value
        if (storeState.backgroundMonitorEnabled && storeState.activeProfile != null) {
            ApprovalWatchdogWorker.schedule(this)
        }
    }

    fun updateSseState(next: SseConnectionState) {
        _sseState.value = next
    }

    fun emitEventTick(topic: String) {
        _eventTicks.tryEmit(topic)
    }

    fun updateLiveInboxBadge(count: Int) {
        _liveInboxBadge.value = count.coerceAtLeast(0)
    }

    fun updateLiveActiveRuns(runs: List<LiveRunSummary>) {
        _liveActiveRuns.value = runs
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

        nm.createNotificationChannel(monitorChannel)
        nm.createNotificationChannel(approvalChannel)
    }

    companion object {
        const val CHANNEL_MONITOR = "studio_sse_monitor"
        const val CHANNEL_APPROVALS = "studio_approvals"
    }
}
