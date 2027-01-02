package ai.agentstudio.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color as AndroidColor
import android.os.Build
import android.os.Bundle
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import ai.agentstudio.android.service.AppShortcutsHelper
import ai.agentstudio.android.service.StudioEventsService
import ai.agentstudio.android.ui.StudioRootScreen
import ai.agentstudio.android.ui.theme.StudioTheme
import ai.agentstudio.android.util.SharedIntakePayload

/**
 * Single-activity Compose host extending FragmentActivity for AndroidX BiometricPrompt support.
 */
class MainActivity : FragmentActivity() {
    private val pendingDeepLink = mutableStateOf<String?>(null)
    private val pendingTargetTab = mutableStateOf<String?>(null)
    private val pendingShare = mutableStateOf<SharedIntakePayload?>(null)
    private val pendingShortcutAction = mutableStateOf<String?>(null)

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* Service starts regardless; permission controls notification visibility on Android 13+. */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        if (savedInstanceState == null) {
            consumeIntent(intent)
        }

        val app = application as StudioApp
        setContent {
            val storeState by app.consoleStore.state.collectAsState()
            LaunchedEffect(storeState.activeProfile?.id) {
                // Defer POST_NOTIFICATIONS permission prompt until after a console is paired (P1-9).
                if (storeState.activeProfile != null) {
                    requestNotificationPermissionIfNeeded()
                }
            }
            val darkTheme = isSystemInDarkTheme()
            SideEffect {
                enableEdgeToEdge(
                    statusBarStyle = SystemBarStyle.auto(
                        AndroidColor.TRANSPARENT,
                        AndroidColor.TRANSPARENT,
                    ) { darkTheme },
                    navigationBarStyle = SystemBarStyle.auto(
                        LIGHT_NAV_SCRIM,
                        DARK_NAV_SCRIM,
                    ) { darkTheme },
                )
            }
            StudioTheme(darkTheme = darkTheme) {
                StudioRootScreen(
                    app = app,
                    initialDeepLink = pendingDeepLink.value,
                    initialTargetTab = pendingTargetTab.value,
                    initialShare = pendingShare.value,
                    initialShortcutAction = pendingShortcutAction.value,
                    onDeepLinkConsumed = { pendingDeepLink.value = null },
                    onTargetTabConsumed = { pendingTargetTab.value = null },
                    onShareConsumed = { pendingShare.value = null },
                    onShortcutActionConsumed = { pendingShortcutAction.value = null },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeIntent(intent)
    }

    private fun consumeIntent(intent: Intent?) {
        var consumed = false
        val data = intent?.dataString
        if (!data.isNullOrBlank() && data.startsWith("agentstudio://", ignoreCase = true)) {
            pendingDeepLink.value = data
            consumed = true
        }
        val tab = intent?.getStringExtra(StudioEventsService.EXTRA_TARGET_TAB)
        if (!tab.isNullOrBlank()) {
            pendingTargetTab.value = tab
            consumed = true
        }
        val shortcut = intent?.getStringExtra(AppShortcutsHelper.EXTRA_SHORTCUT_ACTION)
        if (!shortcut.isNullOrBlank()) {
            pendingShortcutAction.value = shortcut
            consumed = true
        }
        val shared = AppShortcutsHelper.extractSharedIntake(intent)
        if (shared != null) {
            pendingShare.value = shared
            consumed = true
        }
        if (consumed) setIntent(Intent())
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }

    companion object {
        private val LIGHT_NAV_SCRIM = AndroidColor.argb(0xE6, 0xFF, 0xFF, 0xFF)
        private val DARK_NAV_SCRIM = AndroidColor.argb(0x80, 0x15, 0x15, 0x17)
    }
}
