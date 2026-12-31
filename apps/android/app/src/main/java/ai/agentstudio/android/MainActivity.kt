package ai.agentstudio.android

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.mutableStateOf
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity
import ai.agentstudio.android.service.StudioEventsService
import ai.agentstudio.android.ui.StudioRootScreen
import ai.agentstudio.android.ui.theme.StudioTheme

/**
 * Single-activity Compose host extending FragmentActivity for AndroidX BiometricPrompt support.
 */
class MainActivity : FragmentActivity() {
    private val pendingDeepLink = mutableStateOf<String?>(null)
    private val pendingTargetTab = mutableStateOf<String?>(null)

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { /* Service starts regardless; permission controls notification visibility on Android 13+. */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        consumeIntent(intent)
        requestNotificationPermissionIfNeeded()

        val app = application as StudioApp
        setContent {
            StudioTheme {
                StudioRootScreen(
                    app = app,
                    initialDeepLink = pendingDeepLink.value,
                    initialTargetTab = pendingTargetTab.value,
                    onDeepLinkConsumed = { pendingDeepLink.value = null },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        consumeIntent(intent)
    }

    private fun consumeIntent(intent: Intent?) {
        val data = intent?.dataString
        if (!data.isNullOrBlank() && data.startsWith("agentstudio://", ignoreCase = true)) {
            pendingDeepLink.value = data
        }
        val tab = intent?.getStringExtra(StudioEventsService.EXTRA_TARGET_TAB)
        if (!tab.isNullOrBlank()) {
            pendingTargetTab.value = tab
        }
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }
    }
}
