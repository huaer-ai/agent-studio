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
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.AutoAwesome
import androidx.compose.material.icons.filled.CheckBox
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Inbox
import androidx.compose.material.icons.filled.KeyboardArrowDown
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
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
) {
    val context = LocalContext.current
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
        MainTab.entries.firstOrNull { it.id == initialTargetTab }?.let { currentTab = it }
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
        app.eventTicks.collectLatest {
            refreshSignal += 1
        }
    }

    val effectiveOverlay = if (activeProfile == null && overlay == OverlayRoute.None) {
        OverlayRoute.Pairing()
    } else {
        overlay
    }

    when (val route = effectiveOverlay) {
        is OverlayRoute.QrScanner -> {
            QrScannerScreen(
                onScanned = { raw -> overlay = OverlayRoute.Pairing(prefillUrl = raw) },
                onClose = { overlay = OverlayRoute.Pairing() },
            )
            return
        }

        is OverlayRoute.Pairing -> {
            PairingScreen(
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
            )
            return
        }

        is OverlayRoute.TaskDetail -> {
            val profile = activeProfile ?: return
            TaskDetailScreen(
                profile = profile,
                repository = app.repository,
                initialTask = route.task,
                onOpenSession = { sid, title -> overlay = OverlayRoute.Chat(sid, title) },
                onDeleted = {
                    overlay = OverlayRoute.None
                    refreshSignal += 1
                },
                onBack = {
                    overlay = OverlayRoute.None
                    refreshSignal += 1
                },
            )
            return
        }

        is OverlayRoute.Chat -> {
            val profile = activeProfile ?: return
            SessionChatScreen(
                profile = profile,
                repository = app.repository,
                sessionId = route.sessionId,
                initialTitle = route.title,
                refreshSignal = refreshSignal,
                onBack = { overlay = OverlayRoute.None },
                onOpenSession = { nextSid, nextTitle -> overlay = OverlayRoute.Chat(nextSid, nextTitle) },
            )
            return
        }

        is OverlayRoute.Diff -> {
            val profile = activeProfile ?: return
            DiffViewerScreen(
                profile = profile,
                repository = app.repository,
                workspace = route.workspace,
                onOpenPr = { overlay = OverlayRoute.PrCenter(route.workspace) },
                onOpenChat = { sid, title -> overlay = OverlayRoute.Chat(sid, title) },
                onBack = { overlay = OverlayRoute.None },
            )
            return
        }

        is OverlayRoute.PrCenter -> {
            val profile = activeProfile ?: return
            PrCenterScreen(
                profile = profile,
                repository = app.repository,
                workspace = route.workspace,
                onOpenDiff = { overlay = OverlayRoute.Diff(route.workspace) },
                onBack = { overlay = OverlayRoute.None },
            )
            return
        }

        is OverlayRoute.RaceVerify -> {
            val profile = activeProfile ?: return
            RaceAndVerifyScreen(
                profile = profile,
                repository = app.repository,
                workspace = route.workspace,
                onBack = { overlay = OverlayRoute.None },
            )
            return
        }

        is OverlayRoute.Terminal -> {
            val profile = activeProfile ?: return
            TerminalScreen(
                profile = profile,
                repository = app.repository,
                workspace = route.workspace,
                onBack = { overlay = OverlayRoute.None },
            )
            return
        }

        is OverlayRoute.Preview -> {
            val profile = activeProfile ?: return
            PreviewWebScreen(
                profile = profile,
                repository = app.repository,
                workspace = route.workspace,
                onBack = { overlay = OverlayRoute.None },
            )
            return
        }

        OverlayRoute.None -> Unit
    }

    val profile = activeProfile ?: return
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
                    Row(
                        modifier = Modifier
                            .clickable { showSwitcherSheet = true }
                            .padding(vertical = 4.dp),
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
                            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(profile.name, style = MaterialTheme.typography.titleMedium, fontWeight = FontWeight.SemiBold, maxLines = 1)
                                Icon(
                                    Icons.Default.KeyboardArrowDown,
                                    contentDescription = "切换服务或通道",
                                    modifier = Modifier.size(18.dp),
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
                        onClick = { currentTab = tab },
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
                when (currentTab) {
                    MainTab.INBOX -> InboxScreen(
                        profile = profile,
                        repository = app.repository,
                        refreshSignal = refreshSignal,
                        onBadgeCountChanged = { inboxBadge = it },
                    )
                    MainTab.TASKS -> TasksScreen(
                        profile = profile,
                        repository = app.repository,
                        refreshSignal = refreshSignal,
                        onOpenTask = { task -> overlay = OverlayRoute.TaskDetail(task) },
                    )
                    MainTab.ASSISTANT -> AssistantScreen(
                        profile = profile,
                        repository = app.repository,
                        refreshSignal = refreshSignal,
                        onOpenChat = { sid, title -> overlay = OverlayRoute.Chat(sid, title) },
                    )
                    MainTab.WORKSPACES -> WorkspacesScreen(
                        profile = profile,
                        repository = app.repository,
                        refreshSignal = refreshSignal,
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

    if (showBudgetDialog) {
        BudgetAnalyticsDialog(
            rpc = app.repository.rpc,
            profile = profile,
            onDismiss = { showBudgetDialog = false },
        )
    }
}
