package ai.agentstudio.android.ui

import ai.agentstudio.android.SseConnectionState
import ai.agentstudio.android.StudioApp
import ai.agentstudio.android.data.WorkTaskDto
import ai.agentstudio.android.data.WorkspaceDto
import ai.agentstudio.android.service.StudioEventsService
import ai.agentstudio.android.ui.assistant.AssistantScreen
import ai.agentstudio.android.ui.assistant.SessionChatScreen
import ai.agentstudio.android.ui.inbox.InboxScreen
import ai.agentstudio.android.ui.pairing.PairingScreen
import ai.agentstudio.android.ui.pairing.QrScannerScreen
import ai.agentstudio.android.ui.pairing.ServerChannelSwitcherSheet
import ai.agentstudio.android.ui.tasks.TaskDetailScreen
import ai.agentstudio.android.ui.tasks.TasksScreen
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.ui.workspaces.BudgetAnalyticsDialog
import ai.agentstudio.android.ui.workspaces.DiffViewerScreen
import ai.agentstudio.android.ui.workspaces.PrCenterScreen
import ai.agentstudio.android.ui.workspaces.PreviewWebScreen
import ai.agentstudio.android.ui.workspaces.RaceAndVerifyScreen
import ai.agentstudio.android.ui.workspaces.TerminalScreen
import ai.agentstudio.android.ui.workspaces.WorkspacesScreen
import androidx.activity.compose.BackHandler
import androidx.compose.animation.*
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.flow.collectLatest

private sealed interface OverlayRoute {
    data object None : OverlayRoute
    data class Pairing(val prefillUrl: String? = null) : OverlayRoute
    data object QrScanner : OverlayRoute
    data class TaskDetail(val task: WorkTaskDto) : OverlayRoute
    data class Chat(val sessionId: String, val title: String) : OverlayRoute
    data class Diff(val workspace: WorkspaceDto) : OverlayRoute
    data class PrCenter(val workspace: WorkspaceDto) : OverlayRoute
    data class RaceVerify(val workspace: WorkspaceDto) : OverlayRoute
    data class Terminal(val workspace: WorkspaceDto) : OverlayRoute
    data class Preview(val workspace: WorkspaceDto) : OverlayRoute

    fun transitionKey(): String = when (this) {
        None -> "none"
        is Pairing -> "pairing:${prefillUrl.orEmpty()}"
        QrScanner -> "qr"
        is TaskDetail -> "task:${task.taskId}"
        is Chat -> "chat:$sessionId"
        is Diff -> "diff:${workspace.workspaceId}"
        is PrCenter -> "pr:${workspace.workspaceId}"
        is RaceVerify -> "race:${workspace.workspaceId}"
        is Terminal -> "term:${workspace.workspaceId}"
        is Preview -> "preview:${workspace.workspaceId}"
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
    onDeepLinkConsumed: () -> Unit,
    onTargetTabConsumed: () -> Unit = {},
) {
    val context = LocalContext.current
    val haptic = LocalHapticFeedback.current
    val storeState by app.consoleStore.state.collectAsState()
    val channelConfigs by app.channelStore.configs.collectAsState()
    val sseState by app.sseState.collectAsState()
    val activeProfile = storeState.activeProfile

    var currentTab by remember {
        mutableStateOf(MainTab.entries.firstOrNull { it.id == initialTargetTab } ?: MainTab.INBOX)
    }
    var overlay by remember { mutableStateOf<OverlayRoute>(OverlayRoute.None) }
    var showBudgetDialog by remember { mutableStateOf(false) }
    var showSwitcherSheet by remember { mutableStateOf(false) }
    var refreshSignal by remember { mutableIntStateOf(0) }
    var inboxBadge by remember { mutableIntStateOf(0) }

    LaunchedEffect(initialTargetTab) {
        if (!initialTargetTab.isNullOrBlank()) {
            MainTab.entries.firstOrNull { it.id == initialTargetTab }?.let {
                currentTab = it
                overlay = OverlayRoute.None
            }
            onTargetTabConsumed()
        }
    }

    LaunchedEffect(activeProfile?.id) {
        // Never leave stale workspace/chat overlays open when switching consoles.
        if (overlay !is OverlayRoute.Pairing && overlay !is OverlayRoute.QrScanner) {
            overlay = OverlayRoute.None
        }
    }

    LaunchedEffect(initialDeepLink) {
        if (!initialDeepLink.isNullOrBlank()) {
            overlay = OverlayRoute.Pairing(prefillUrl = initialDeepLink)
            onDeepLinkConsumed()
        }
    }

    LaunchedEffect(activeProfile?.id, activeProfile?.origin, storeState.backgroundMonitorEnabled) {
        if (activeProfile != null && storeState.backgroundMonitorEnabled) {
            StudioEventsService.start(context)
        } else {
            StudioEventsService.stop(context)
        }
        if (activeProfile != null) {
            refreshSignal += 1
            runCatching { app.channelStore.syncFromServer(app.rpcClient, activeProfile) }
        }
    }

    LaunchedEffect(app) {
        app.eventTicks.collectLatest { refreshSignal += 1 }
    }

    val effectiveOverlay = if (activeProfile == null && overlay == OverlayRoute.None) {
        OverlayRoute.Pairing()
    } else {
        overlay
    }

    // Native Android system Back gesture: pop overlays cleanly, return to Inbox before exiting app.
    val canHandleBack = when {
        effectiveOverlay is OverlayRoute.QrScanner -> true
        effectiveOverlay is OverlayRoute.Pairing -> activeProfile != null
        effectiveOverlay != OverlayRoute.None -> true
        else -> currentTab != MainTab.INBOX
    }
    BackHandler(enabled = canHandleBack) {
        when (effectiveOverlay) {
            is OverlayRoute.QrScanner -> overlay = OverlayRoute.Pairing()
            is OverlayRoute.TaskDetail -> {
                overlay = OverlayRoute.None
                refreshSignal += 1
            }
            OverlayRoute.None -> currentTab = MainTab.INBOX
            else -> overlay = OverlayRoute.None
        }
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
                onScanned = { raw -> overlay = OverlayRoute.Pairing(prefillUrl = raw) },
                onClose = { overlay = OverlayRoute.Pairing() },
            )
            is OverlayRoute.Pairing -> PairingScreen(
                consoleStore = app.consoleStore,
                channelStore = app.channelStore,
                repository = app.repository,
                prefillPairingUrl = route.prefillUrl,
                canGoBack = activeProfile != null,
                onOpenScanner = { overlay = OverlayRoute.QrScanner },
                onConnected = {
                    overlay = OverlayRoute.None
                    refreshSignal += 1
                },
                onBack = { overlay = OverlayRoute.None },
                onBackgroundToggle = { enabled ->
                    if (enabled && app.consoleStore.state.value.activeProfile != null) {
                        StudioEventsService.start(context)
                    } else {
                        StudioEventsService.stop(context)
                    }
                },
                onConsoleRemoved = { removedId -> app.snapshotCache.clearConsole(removedId) },
            )
            is OverlayRoute.TaskDetail -> activeProfile?.let { profile ->
                TaskDetailScreen(
                    profile, app.repository, route.task,
                    onOpenSession = { sid, title -> overlay = OverlayRoute.Chat(sid, title) },
                    onDeleted = { overlay = OverlayRoute.None; refreshSignal += 1 },
                    onBack = { overlay = OverlayRoute.None; refreshSignal += 1 },
                )
            }
            is OverlayRoute.Chat -> activeProfile?.let { profile ->
                SessionChatScreen(
                    profile, app.repository, route.sessionId, route.title,
                    snapshotCache = app.snapshotCache,
                    onBack = { overlay = OverlayRoute.None },
                    onOpenSession = { nextSid, nextTitle -> overlay = OverlayRoute.Chat(nextSid, nextTitle) },
                )
            }
            is OverlayRoute.Diff -> activeProfile?.let { profile ->
                DiffViewerScreen(
                    profile, app.repository, route.workspace,
                    onOpenPr = { overlay = OverlayRoute.PrCenter(route.workspace) },
                    onOpenChat = { sid, title -> overlay = OverlayRoute.Chat(sid, title) },
                    onBack = { overlay = OverlayRoute.None },
                )
            }
            is OverlayRoute.PrCenter -> activeProfile?.let { profile ->
                PrCenterScreen(
                    profile, app.repository, route.workspace,
                    onOpenDiff = { overlay = OverlayRoute.Diff(route.workspace) },
                    onBack = { overlay = OverlayRoute.None },
                )
            }
            is OverlayRoute.RaceVerify -> activeProfile?.let { profile ->
                RaceAndVerifyScreen(profile, app.repository, route.workspace, onBack = { overlay = OverlayRoute.None })
            }
            is OverlayRoute.Terminal -> activeProfile?.let { profile ->
                TerminalScreen(
                    profile, app.repository, route.workspace,
                    onOpenPreview = { overlay = OverlayRoute.Preview(route.workspace) },
                    onBack = { overlay = OverlayRoute.None },
                )
            }
            is OverlayRoute.Preview -> activeProfile?.let { profile ->
                PreviewWebScreen(profile, app.repository, route.workspace, onBack = { overlay = OverlayRoute.None })
            }
            OverlayRoute.None -> {
                val profile = activeProfile ?: return@AnimatedContent
                val activeChannelLabel = remember(profile, channelConfigs) {
                    app.channelStore.labelForActiveOrigin(profile)
                }
                val channelCount = remember(profile, channelConfigs) {
                    app.channelStore.channelsFor(profile).size
                }

                Scaffold(
                    topBar = {
                        TopAppBar(
                            title = {
                                Surface(
                                    onClick = {
                                        haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                                        showSwitcherSheet = true
                                    },
                                    shape = RoundedCornerShape(12.dp),
                                    color = MaterialTheme.colorScheme.surfaceContainerLow,
                                ) {
                                    Row(
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        val dotColor = when (sseState) {
                                            SseConnectionState.LIVE -> StudioColors.Ok
                                            SseConnectionState.UNAUTHORIZED -> StudioColors.Danger
                                            SseConnectionState.CONNECTING, SseConnectionState.RECONNECTING -> StudioColors.Warn
                                            SseConnectionState.IDLE -> MaterialTheme.colorScheme.outline
                                        }
                                        Box(Modifier.size(8.dp).clip(CircleShape).background(dotColor))
                                        Column {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                                            ) {
                                                Text(
                                                    profile.name,
                                                    style = MaterialTheme.typography.titleSmall,
                                                    fontWeight = FontWeight.SemiBold,
                                                    maxLines = 1,
                                                )
                                                Icon(
                                                    Icons.Default.KeyboardArrowDown,
                                                    contentDescription = "切换服务或通道",
                                                    modifier = Modifier.size(17.dp),
                                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                                )
                                            }
                                            Text(
                                                buildString {
                                                    append(activeChannelLabel)
                                                    if (storeState.profiles.size > 1) append(" · ${storeState.profiles.size}服务")
                                                    append(" · ")
                                                    append(
                                                        when (sseState) {
                                                            SseConnectionState.LIVE -> "在线"
                                                            SseConnectionState.CONNECTING -> "连接中"
                                                            SseConnectionState.RECONNECTING -> "重连中"
                                                            SseConnectionState.UNAUTHORIZED -> "需重新配对"
                                                            SseConnectionState.IDLE -> "按需刷新"
                                                        },
                                                    )
                                                },
                                                style = MaterialTheme.typography.labelSmall,
                                                color = MaterialTheme.colorScheme.onSurfaceVariant,
                                                maxLines = 1,
                                            )
                                        }
                                    }
                                }
                            },
                            actions = {
                                TextButton(onClick = { showBudgetDialog = true }) { Text("费用") }
                                IconButton(onClick = { overlay = OverlayRoute.Pairing() }) {
                                    Icon(Icons.Default.Settings, contentDescription = "控制台与连接设置")
                                }
                            },
                        )
                    },
                    bottomBar = {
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
                                        if (tab == MainTab.INBOX && inboxBadge > 0) {
                                            BadgedBox(badge = { Badge { Text(if (inboxBadge > 9) "9+" else "$inboxBadge") } }) {
                                                Icon(iconVec, contentDescription = tab.label)
                                            }
                                        } else {
                                            Icon(iconVec, contentDescription = tab.label)
                                        }
                                    },
                                )
                            }
                        }
                    },
                ) { innerPadding ->
                    Column(Modifier.fillMaxSize().padding(innerPadding)) {
                        if (sseState == SseConnectionState.RECONNECTING && channelCount > 1) {
                            Surface(
                                color = StudioColors.Warn.copy(alpha = 0.14f),
                                modifier = Modifier.fillMaxWidth().clickable { showSwitcherSheet = true },
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth().padding(horizontal = 14.dp, vertical = 6.dp),
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text("当前通道连接波动（共 $channelCount 条通道）", style = MaterialTheme.typography.labelSmall, color = StudioColors.Warn)
                                    Text("切换通道 →", style = MaterialTheme.typography.labelSmall, fontWeight = FontWeight.SemiBold, color = StudioColors.Warn)
                                }
                            }
                        }
                        Box(Modifier.weight(1f).fillMaxWidth()) {
                            Crossfade(targetState = currentTab, animationSpec = tween(150), label = "main-tab") { tab ->
                                when (tab) {
                                    MainTab.INBOX -> InboxScreen(
                                        profile = profile,
                                        repository = app.repository,
                                        refreshSignal = refreshSignal,
                                        snapshotCache = app.snapshotCache,
                                        onBadgeCountChanged = { inboxBadge = it },
                                    )
                                    MainTab.TASKS -> TasksScreen(
                                        profile = profile,
                                        repository = app.repository,
                                        refreshSignal = refreshSignal,
                                        snapshotCache = app.snapshotCache,
                                        onOpenTask = { task -> overlay = OverlayRoute.TaskDetail(task) },
                                        onOpenSession = { sid, title -> overlay = OverlayRoute.Chat(sid, title) },
                                    )
                                    MainTab.ASSISTANT -> AssistantScreen(
                                        profile = profile,
                                        repository = app.repository,
                                        refreshSignal = refreshSignal,
                                        snapshotCache = app.snapshotCache,
                                        onOpenChat = { sid, title -> overlay = OverlayRoute.Chat(sid, title) },
                                    )
                                    MainTab.WORKSPACES -> WorkspacesScreen(
                                        profile = profile,
                                        repository = app.repository,
                                        refreshSignal = refreshSignal,
                                        snapshotCache = app.snapshotCache,
                                        onOpenDiff = { ws -> overlay = OverlayRoute.Diff(ws) },
                                        onOpenPr = { ws -> overlay = OverlayRoute.PrCenter(ws) },
                                        onOpenRaceVerify = { ws -> overlay = OverlayRoute.RaceVerify(ws) },
                                        onOpenTerminal = { ws -> overlay = OverlayRoute.Terminal(ws) },
                                        onOpenPreview = { ws -> overlay = OverlayRoute.Preview(ws) },
                                        onOpenChat = { sid, title -> overlay = OverlayRoute.Chat(sid, title) },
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
            consoleStore = app.consoleStore,
            channelStore = app.channelStore,
            rpc = app.rpcClient,
            onAddServer = {
                showSwitcherSheet = false
                overlay = OverlayRoute.Pairing()
            },
            onSwitched = {
                showSwitcherSheet = false
                refreshSignal += 1
            },
            onDismiss = { showSwitcherSheet = false },
        )
    }

    if (showBudgetDialog && activeProfile != null) {
        BudgetAnalyticsDialog(
            rpc = app.repository.rpc,
            profile = activeProfile,
            onDismiss = { showBudgetDialog = false },
        )
    }
}
