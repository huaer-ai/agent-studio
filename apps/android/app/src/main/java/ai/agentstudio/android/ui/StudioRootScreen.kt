package ai.agentstudio.android.ui

import ai.agentstudio.android.SseConnectionState
import ai.agentstudio.android.StudioApp
import ai.agentstudio.android.data.AssistantHomeResponse
import ai.agentstudio.android.data.WorkTaskDto
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.service.AppShortcutsHelper
import ai.agentstudio.android.service.ApprovalWatchdogWorker
import ai.agentstudio.android.service.OutboxFlushWorker
import ai.agentstudio.android.service.StudioEventsService
import ai.agentstudio.android.ui.assistant.AssistantScreen
import ai.agentstudio.android.ui.assistant.QuickJumpSheet
import ai.agentstudio.android.ui.assistant.SessionChatScreen
import ai.agentstudio.android.ui.assistant.ShareIntakeSheet
import ai.agentstudio.android.ui.inbox.InboxScreen
import ai.agentstudio.android.ui.pairing.ChannelWarningBanner
import ai.agentstudio.android.ui.pairing.ConsoleHeaderPill
import ai.agentstudio.android.ui.pairing.PairingScreen
import ai.agentstudio.android.ui.pairing.QrScannerScreen
import ai.agentstudio.android.ui.pairing.ServerChannelSwitcherSheet
import ai.agentstudio.android.ui.tasks.TaskDetailScreen
import ai.agentstudio.android.ui.tasks.TasksScreen
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.ui.workspaces.BudgetAnalyticsDialog
import ai.agentstudio.android.ui.workspaces.DiffViewerScreen
import ai.agentstudio.android.ui.workspaces.FileExplorerScreen
import ai.agentstudio.android.ui.workspaces.LiveFleetStrip
import ai.agentstudio.android.ui.workspaces.PrCenterScreen
import ai.agentstudio.android.ui.workspaces.PreviewWebScreen
import ai.agentstudio.android.ui.workspaces.RaceAndVerifyScreen
import ai.agentstudio.android.ui.workspaces.TerminalScreen
import ai.agentstudio.android.ui.workspaces.WorkflowCenterScreen
import ai.agentstudio.android.ui.workspaces.WorkspacesScreen
import ai.agentstudio.android.util.ChatImageLoader
import ai.agentstudio.android.util.SharedIntakePayload
import androidx.activity.compose.BackHandler
import androidx.compose.animation.*
import androidx.compose.animation.core.tween
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.Modifier
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

private sealed interface OverlayRoute {
    data object None : OverlayRoute
    data class Pairing(val prefillUrl: String? = null) : OverlayRoute
    data object QrScanner : OverlayRoute
    data class TaskDetail(val task: WorkTaskDto) : OverlayRoute
    data class Chat(val sessionId: String, val title: String) : OverlayRoute
    data class Diff(val workspace: WorkspaceDto, val initialFilePath: String? = null) : OverlayRoute
    data class FileExplorer(val workspace: WorkspaceDto) : OverlayRoute
    data class PrCenter(val workspace: WorkspaceDto) : OverlayRoute
    data class RaceVerify(val workspace: WorkspaceDto) : OverlayRoute
    data class Terminal(val workspace: WorkspaceDto) : OverlayRoute
    data class Preview(val workspace: WorkspaceDto, val initialPort: Int? = null) : OverlayRoute
    data class WorkflowCenter(val initialWorkflowId: String? = null) : OverlayRoute

    fun transitionKey(): String = when (this) {
        None -> "none"
        is Pairing -> "pairing:${prefillUrl.orEmpty()}"
        QrScanner -> "qr"
        is TaskDetail -> "task:${task.taskId}"
        is Chat -> "chat:$sessionId"
        is Diff -> "diff:${workspace.workspaceId}:${initialFilePath.orEmpty()}"
        is FileExplorer -> "files:${workspace.workspaceId}"
        is PrCenter -> "pr:${workspace.workspaceId}"
        is RaceVerify -> "race:${workspace.workspaceId}"
        is Terminal -> "term:${workspace.workspaceId}"
        is Preview -> "preview:${workspace.workspaceId}:${initialPort ?: 0}"
        is WorkflowCenter -> "wf:${initialWorkflowId.orEmpty()}"
    }
}

enum class MainTab(val id: String, val label: String) {
    INBOX("inbox", "收件箱"),
    TASKS("tasks", "任务"),
    ASSISTANT("assistant", "助手"),
    WORKSPACES("workspaces", "工作区"),
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun StudioRootScreen(
    app: StudioApp,
    initialDeepLink: String?,
    initialTargetTab: String?,
    initialShare: SharedIntakePayload? = null,
    initialShortcutAction: String? = null,
    onDeepLinkConsumed: () -> Unit,
    onTargetTabConsumed: () -> Unit = {},
    onShareConsumed: () -> Unit = {},
    onShortcutActionConsumed: () -> Unit = {},
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val scope = rememberCoroutineScope()
    val storeState by app.consoleStore.state.collectAsState()
    val channelConfigs by app.channelStore.configs.collectAsState()
    val sseState by app.sseState.collectAsState()
    val liveInboxBadge by app.liveInboxBadge.collectAsState()
    val liveActiveRuns by app.liveActiveRuns.collectAsState()
    val activeProfile = storeState.activeProfile

    var currentTab by rememberSaveable {
        mutableStateOf(MainTab.entries.firstOrNull { it.id == initialTargetTab } ?: MainTab.INBOX)
    }
    val overlayStack = remember { mutableStateListOf<OverlayRoute>() }
    var showBudgetDialog by remember { mutableStateOf(false) }
    var showSwitcherSheet by remember { mutableStateOf(false) }
    var showQuickJump by remember { mutableStateOf(false) }
    var autoCreateTask by remember { mutableStateOf(false) }
    var activeSharePayload by remember { mutableStateOf<SharedIntakePayload?>(null) }
    var refreshSignal by remember { mutableIntStateOf(0) }
    var inboxBadge by remember { mutableIntStateOf(0) }
    val effectiveInboxBadge = if (sseState == SseConnectionState.LIVE) liveInboxBadge else maxOf(inboxBadge, liveInboxBadge)

    fun pushOverlay(route: OverlayRoute) {
        if (overlayStack.lastOrNull() == route) return
        if (overlayStack.size >= 12) overlayStack.removeAt(0)
        overlayStack.add(route)
    }
    fun popOverlay() {
        if (overlayStack.isNotEmpty()) {
            val popped = overlayStack.removeAt(overlayStack.lastIndex)
            if (popped is OverlayRoute.TaskDetail) refreshSignal += 1
        }
    }
    fun clearOverlays() { overlayStack.clear() }
    fun openMuseHomeChat() {
        val profile = activeProfile ?: return
        scope.launch {
            val sid = runCatching {
                app.rpcClient.call(profile, "assistant.home.open", deserializer = AssistantHomeResponse.serializer()).sessionId
            }.getOrNull()?.takeIf { it.isNotBlank() }
            if (sid != null) pushOverlay(OverlayRoute.Chat(sid, "Muse 个人助手"))
            else { currentTab = MainTab.ASSISTANT; clearOverlays() }
        }
    }

    val topOverlay = overlayStack.lastOrNull() ?: OverlayRoute.None

    LaunchedEffect(initialTargetTab) {
        if (!initialTargetTab.isNullOrBlank()) {
            MainTab.entries.firstOrNull { it.id == initialTargetTab }?.let { currentTab = it; clearOverlays() }
            onTargetTabConsumed()
        }
    }
    LaunchedEffect(initialShare) {
        if (initialShare != null) {
            activeSharePayload = initialShare
            onShareConsumed()
        }
    }
    LaunchedEffect(initialShortcutAction, activeProfile?.id) {
        if (!initialShortcutAction.isNullOrBlank() && activeProfile != null) {
            when (initialShortcutAction) {
                AppShortcutsHelper.SHORTCUT_ASK_MUSE -> openMuseHomeChat()
                AppShortcutsHelper.SHORTCUT_NEW_TASK -> { clearOverlays(); currentTab = MainTab.TASKS; autoCreateTask = true }
                AppShortcutsHelper.SHORTCUT_QUICK_JUMP -> showQuickJump = true
            }
            onShortcutActionConsumed()
        }
    }
    LaunchedEffect(activeProfile?.id) {
        inboxBadge = 0
        app.updateLiveInboxBadge(0)
        app.updateLiveActiveRuns(emptyList())
        if (topOverlay !is OverlayRoute.Pairing && topOverlay !is OverlayRoute.QrScanner) clearOverlays()
    }
    LaunchedEffect(initialDeepLink) {
        if (!initialDeepLink.isNullOrBlank()) {
            clearOverlays()
            pushOverlay(OverlayRoute.Pairing(prefillUrl = initialDeepLink))
            onDeepLinkConsumed()
        }
    }
    LaunchedEffect(activeProfile?.id, activeProfile?.origin, storeState.backgroundMonitorEnabled) {
        if (activeProfile != null && storeState.backgroundMonitorEnabled) {
            StudioEventsService.start(context)
            ApprovalWatchdogWorker.schedule(context)
        } else {
            StudioEventsService.stop(context)
            ApprovalWatchdogWorker.cancel(context)
        }
        if (activeProfile != null) {
            refreshSignal += 1
            runCatching { app.channelStore.syncFromServer(app.rpcClient, activeProfile) }
        }
    }
    LaunchedEffect(app) { app.eventTicks.collectLatest { refreshSignal += 1 } }

    val effectiveOverlay = if (activeProfile == null && topOverlay == OverlayRoute.None) OverlayRoute.Pairing() else topOverlay
    val canHandleBack = when {
        effectiveOverlay is OverlayRoute.QrScanner -> true
        effectiveOverlay is OverlayRoute.Pairing -> activeProfile != null
        effectiveOverlay != OverlayRoute.None -> true
        else -> currentTab != MainTab.INBOX
    }
    BackHandler(enabled = canHandleBack) {
        if (effectiveOverlay == OverlayRoute.None) currentTab = MainTab.INBOX else popOverlay()
    }

    AnimatedContent(
        targetState = effectiveOverlay,
        contentKey = { it.transitionKey() },
        transitionSpec = {
            when {
                initialState == OverlayRoute.None && targetState != OverlayRoute.None ->
                    (slideInHorizontally(tween(180)) { it / 10 } + fadeIn(tween(170))) togetherWith fadeOut(tween(130))
                initialState != OverlayRoute.None && targetState == OverlayRoute.None ->
                    fadeIn(tween(150)) togetherWith (slideOutHorizontally(tween(180)) { it / 10 } + fadeOut(tween(150)))
                else -> fadeIn(tween(160)) togetherWith fadeOut(tween(130))
            }
        },
        label = "root-overlay",
    ) { route ->
        when (route) {
            is OverlayRoute.QrScanner -> QrScannerScreen(
                onScanned = { raw ->
                    popOverlay()
                    if (overlayStack.lastOrNull() is OverlayRoute.Pairing) overlayStack[overlayStack.lastIndex] = OverlayRoute.Pairing(prefillUrl = raw)
                    else pushOverlay(OverlayRoute.Pairing(prefillUrl = raw))
                },
                onClose = { popOverlay() },
            )
            is OverlayRoute.Pairing -> PairingScreen(
                consoleStore = app.consoleStore, channelStore = app.channelStore, repository = app.repository,
                prefillPairingUrl = route.prefillUrl, canGoBack = activeProfile != null,
                onOpenScanner = { pushOverlay(OverlayRoute.QrScanner) },
                onConnected = { clearOverlays(); refreshSignal += 1 },
                onBack = { popOverlay() },
                onBackgroundToggle = { enabled ->
                    if (enabled && app.consoleStore.state.value.activeProfile != null) {
                        StudioEventsService.start(context); ApprovalWatchdogWorker.schedule(context)
                    } else {
                        StudioEventsService.stop(context); ApprovalWatchdogWorker.cancel(context)
                    }
                },
                onConsoleRemoved = { removedId ->
                    app.snapshotCache.clearConsole(removedId); app.outboxStore.clearConsole(removedId); ChatImageLoader.clearConsole(removedId); app.syncWidgetSnapshot()
                },
            )
            is OverlayRoute.TaskDetail -> activeProfile?.let { profile ->
                TaskDetailScreen(
                    profile = profile, repository = app.repository, initialTask = route.task, refreshSignal = refreshSignal,
                    outboxStore = app.outboxStore, onOutboxEnqueued = { OutboxFlushWorker.enqueueWhenConnected(context) },
                    onOpenSession = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) },
                    onOpenDiff = { ws -> pushOverlay(OverlayRoute.Diff(ws)) }, onOpenPr = { ws -> pushOverlay(OverlayRoute.PrCenter(ws)) },
                    onDeleted = { popOverlay() }, onBack = { popOverlay() },
                )
            }
            is OverlayRoute.Chat -> activeProfile?.let { profile ->
                SessionChatScreen(
                    profile, app.repository, route.sessionId, route.title, snapshotCache = app.snapshotCache,
                    outboxStore = app.outboxStore, onOutboxEnqueued = { OutboxFlushWorker.enqueueWhenConnected(context) },
                    onBack = { popOverlay() }, onOpenSession = { nextSid, nextTitle -> pushOverlay(OverlayRoute.Chat(nextSid, nextTitle)) },
                )
            }
            is OverlayRoute.Diff -> activeProfile?.let { profile ->
                DiffViewerScreen(
                    profile, app.repository, route.workspace, initialFilePath = route.initialFilePath,
                    onOpenPr = { pushOverlay(OverlayRoute.PrCenter(route.workspace)) },
                    onOpenChat = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) }, onBack = { popOverlay() },
                )
            }
            is OverlayRoute.FileExplorer -> activeProfile?.let { profile ->
                FileExplorerScreen(
                    profile, app.repository, route.workspace,
                    onOpenChat = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) }, onBack = { popOverlay() },
                )
            }
            is OverlayRoute.WorkflowCenter -> activeProfile?.let { profile ->
                WorkflowCenterScreen(profile, app.repository, initialWorkflowId = route.initialWorkflowId, onBack = { popOverlay() })
            }
            is OverlayRoute.PrCenter -> activeProfile?.let { profile ->
                PrCenterScreen(profile, app.repository, route.workspace, onOpenDiff = { path -> pushOverlay(OverlayRoute.Diff(route.workspace, path)) }, onBack = { popOverlay() })
            }
            is OverlayRoute.RaceVerify -> activeProfile?.let { profile ->
                RaceAndVerifyScreen(profile, app.repository, route.workspace, refreshSignal = refreshSignal, onBack = { popOverlay() })
            }
            is OverlayRoute.Terminal -> activeProfile?.let { profile ->
                TerminalScreen(
                    profile, app.repository, route.workspace,
                    onOpenPreview = { port -> pushOverlay(OverlayRoute.Preview(route.workspace, port)) },
                    onOpenChat = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) }, onBack = { popOverlay() },
                )
            }
            is OverlayRoute.Preview -> activeProfile?.let { profile ->
                PreviewWebScreen(profile, app.repository, route.workspace, initialPort = route.initialPort, onBack = { popOverlay() })
            }
            OverlayRoute.None -> {
                val profile = activeProfile ?: return@AnimatedContent
                val activeChannelLabel = remember(profile, channelConfigs) { app.channelStore.labelForActiveOrigin(profile) }
                val channelCount = remember(profile, channelConfigs) { app.channelStore.channelsFor(profile).size }
                Scaffold(
                    topBar = {
                        TopAppBar(
                            title = {
                                val (dotColor, statusText) = when (sseState) {
                                    SseConnectionState.LIVE -> StudioColors.Ok to "在线"
                                    SseConnectionState.CONNECTING -> StudioColors.Warn to "连接中"
                                    SseConnectionState.RECONNECTING -> StudioColors.Warn to "重连中"
                                    SseConnectionState.UNAUTHORIZED -> StudioColors.Danger to "需重新配对"
                                    SseConnectionState.IDLE -> MaterialTheme.colorScheme.outline to "按需刷新"
                                }
                                ConsoleHeaderPill(
                                    profile = profile, profileCount = storeState.profiles.size, activeChannelLabel = activeChannelLabel,
                                    statusDotColor = dotColor, statusLabel = statusText,
                                    onClick = { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); showSwitcherSheet = true },
                                )
                            },
                            actions = {
                                IconButton(onClick = { haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove); showQuickJump = true }) {
                                    Icon(Icons.Default.Search, contentDescription = "全局快速跳转")
                                }
                                TextButton(onClick = { showBudgetDialog = true }) { Text("费用") }
                                IconButton(onClick = { pushOverlay(OverlayRoute.Pairing()) }) {
                                    Icon(Icons.Default.Settings, contentDescription = "控制台与连接设置")
                                }
                            },
                        )
                    },
                    bottomBar = {
                        Column {
                            LiveFleetStrip(
                                activeRuns = liveActiveRuns,
                                onOpenInbox = { currentTab = MainTab.INBOX; clearOverlays() },
                                onOpenChat = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) },
                                onOpenWorkspaces = { currentTab = MainTab.WORKSPACES; clearOverlays() },
                            )
                            NavigationBar {
                                MainTab.entries.forEach { tab ->
                                    NavigationBarItem(
                                        selected = currentTab == tab,
                                        onClick = {
                                            if (currentTab != tab) {
                                                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                                currentTab = tab
                                            }
                                        },
                                        label = { Text(tab.label) },
                                        icon = {
                                            val iconVec = when (tab) {
                                                MainTab.INBOX -> Icons.Default.Inbox
                                                MainTab.TASKS -> Icons.Default.CheckBox
                                                MainTab.ASSISTANT -> Icons.Default.AutoAwesome
                                                MainTab.WORKSPACES -> Icons.Default.Computer
                                            }
                                            if (tab == MainTab.INBOX && effectiveInboxBadge > 0) {
                                                BadgedBox(badge = { Badge { Text(if (effectiveInboxBadge > 9) "9+" else "$effectiveInboxBadge") } }) {
                                                    Icon(iconVec, contentDescription = tab.label)
                                                }
                                            } else {
                                                Icon(iconVec, contentDescription = tab.label)
                                            }
                                        },
                                    )
                                }
                            }
                        }
                    },
                ) { innerPadding ->
                    Column(Modifier.fillMaxSize().padding(innerPadding)) {
                        if (sseState == SseConnectionState.RECONNECTING && channelCount > 1) {
                            ChannelWarningBanner(channelCount = channelCount, onSwitchClick = { showSwitcherSheet = true })
                        }
                        Box(Modifier.weight(1f).fillMaxWidth()) {
                            Crossfade(targetState = currentTab, animationSpec = tween(150), label = "main-tab") { tab ->
                                when (tab) {
                                    MainTab.INBOX -> InboxScreen(
                                        profile = profile, repository = app.repository, refreshSignal = refreshSignal, snapshotCache = app.snapshotCache,
                                        onBadgeCountChanged = { inboxBadge = it },
                                        onBreakdownChanged = { a, c, u -> app.updateLiveInboxBreakdown(a, c, u) },
                                        onOpenChat = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) },
                                    )
                                    MainTab.TASKS -> TasksScreen(
                                        profile = profile, repository = app.repository, refreshSignal = refreshSignal, snapshotCache = app.snapshotCache,
                                        outboxStore = app.outboxStore, onOutboxEnqueued = { OutboxFlushWorker.enqueueWhenConnected(context) },
                                        autoOpenCreate = autoCreateTask, onAutoOpenCreateConsumed = { autoCreateTask = false },
                                        onOpenTask = { task -> pushOverlay(OverlayRoute.TaskDetail(task)) }, onOpenSession = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) },
                                    )
                                    MainTab.ASSISTANT -> AssistantScreen(
                                        profile = profile, repository = app.repository, refreshSignal = refreshSignal, snapshotCache = app.snapshotCache,
                                        onOpenChat = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) },
                                    )
                                    MainTab.WORKSPACES -> WorkspacesScreen(
                                        profile = profile, repository = app.repository, refreshSignal = refreshSignal, snapshotCache = app.snapshotCache,
                                        onOpenDiff = { ws -> pushOverlay(OverlayRoute.Diff(ws)) },
                                        onOpenFiles = { ws -> pushOverlay(OverlayRoute.FileExplorer(ws)) },
                                        onOpenPr = { ws -> pushOverlay(OverlayRoute.PrCenter(ws)) },
                                        onOpenRaceVerify = { ws -> pushOverlay(OverlayRoute.RaceVerify(ws)) },
                                        onOpenTerminal = { ws -> pushOverlay(OverlayRoute.Terminal(ws)) },
                                        onOpenPreview = { ws -> pushOverlay(OverlayRoute.Preview(ws)) },
                                        onOpenWorkflows = { wfId -> pushOverlay(OverlayRoute.WorkflowCenter(wfId)) },
                                        onOpenChat = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if (showSwitcherSheet) {
        ServerChannelSwitcherSheet(
            consoleStore = app.consoleStore, channelStore = app.channelStore, rpc = app.rpcClient,
            onAddServer = { showSwitcherSheet = false; pushOverlay(OverlayRoute.Pairing()) },
            onSwitched = { showSwitcherSheet = false; refreshSignal += 1 },
            onDismiss = { showSwitcherSheet = false },
        )
    }
    if (showBudgetDialog && activeProfile != null) {
        BudgetAnalyticsDialog(rpc = app.repository.rpc, profile = activeProfile, onDismiss = { showBudgetDialog = false })
    }
    if (showQuickJump && activeProfile != null) {
        QuickJumpSheet(
            profile = activeProfile, repository = app.repository, snapshotCache = app.snapshotCache, liveActiveRuns = liveActiveRuns,
            onOpenTask = { t -> pushOverlay(OverlayRoute.TaskDetail(t)) },
            onOpenSession = { sid, title -> pushOverlay(OverlayRoute.Chat(sid, title)) },
            onOpenWorkspaceFiles = { ws -> pushOverlay(OverlayRoute.FileExplorer(ws)) },
            onOpenWorkspaceDiff = { ws -> pushOverlay(OverlayRoute.Diff(ws)) },
            onOpenWorkspaceTerminal = { ws -> pushOverlay(OverlayRoute.Terminal(ws)) },
            onOpenWorkspaceRace = { ws -> pushOverlay(OverlayRoute.RaceVerify(ws)) },
            onOpenWorkflows = { pushOverlay(OverlayRoute.WorkflowCenter()) },
            onOpenMuseHome = { openMuseHomeChat() },
            onCreateTask = { clearOverlays(); currentTab = MainTab.TASKS; autoCreateTask = true },
            onOpenInbox = { clearOverlays(); currentTab = MainTab.INBOX },
            onDismiss = { showQuickJump = false },
        )
    }
    val share = activeSharePayload
    if (share != null && activeProfile != null) {
        ShareIntakeSheet(
            payload = share, profile = activeProfile, repository = app.repository,
            onOpenSession = { sid, title -> activeSharePayload = null; pushOverlay(OverlayRoute.Chat(sid, title)) },
            onTaskCreated = { activeSharePayload = null; clearOverlays(); currentTab = MainTab.TASKS; refreshSignal += 1 },
            onDismiss = { activeSharePayload = null },
        )
    }
}
