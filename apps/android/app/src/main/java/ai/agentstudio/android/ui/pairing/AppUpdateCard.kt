package ai.agentstudio.android.ui.pairing

import ai.agentstudio.android.BuildConfig
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.ui.theme.StudioColors
import ai.agentstudio.android.util.AppUpdater
import ai.agentstudio.android.util.InstallLaunchOutcome
import ai.agentstudio.android.util.ServerApkRelease
import androidx.compose.foundation.layout.*
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
import java.io.File

@Composable
fun AppUpdateCard(
    profile: ConsoleProfile,
    rpc: StudioRpcClient,
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    var checking by remember { mutableStateOf(false) }
    var downloading by remember { mutableStateOf(false) }
    var progress by remember { mutableIntStateOf(0) }
    var release by remember(profile.id, profile.origin) { mutableStateOf<ServerApkRelease?>(null) }
    var verifiedApkFile by remember(profile.id, profile.origin) { mutableStateOf<File?>(null) }
    var needsInstallPerm by remember { mutableStateOf(false) }
    var statusText by remember(profile.id, profile.origin) { mutableStateOf<String?>(null) }
    var errorText by remember(profile.id, profile.origin) { mutableStateOf<String?>(null) }

    fun triggerInstall(apkFile: File) {
        errorText = null
        runCatching { AppUpdater.launchInstaller(context, apkFile) }
            .onSuccess { outcome ->
                when (outcome) {
                    InstallLaunchOutcome.LAUNCHED -> {
                        needsInstallPerm = false
                        statusText = "SHA-256 与签名证书校验通过，已拉起系统安装器"
                    }
                    InstallLaunchOutcome.NEEDS_UNKNOWN_SOURCES_PERMISSION -> {
                        needsInstallPerm = true
                        statusText = "安装包已就绪，请先在系统设置允许“安装未知应用”，返回后点击直接安装"
                    }
                }
            }
            .onFailure { errorText = it.message ?: "无法拉起系统安装器" }
    }

    Card(
        colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.surfaceContainerLow),
        modifier = Modifier.fillMaxWidth(),
    ) {
        Column(Modifier.padding(12.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.SpaceBetween,
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    Icon(
                        Icons.Default.SystemUpdate,
                        contentDescription = null,
                        tint = StudioColors.Accent,
                        modifier = Modifier.size(18.dp),
                    )
                    Column {
                        Text("客户端版本与自托管更新", style = MaterialTheme.typography.labelLarge, fontWeight = FontWeight.SemiBold)
                        Text(
                            "当前 v${BuildConfig.VERSION_NAME} (build ${BuildConfig.VERSION_CODE})",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                    }
                }
                TextButton(
                    enabled = !checking && !downloading,
                    onClick = {
                        checking = true
                        errorText = null
                        statusText = null
                        scope.launch {
                            runCatching { AppUpdater.checkRelease(rpc, profile) }
                                .onSuccess { info ->
                                    release = info
                                    statusText = when {
                                        !info.available -> "服务器尚未托管 APK（可运行 scripts/sync-android-apk.sh 同步）"
                                        AppUpdater.isNewerRelease(BuildConfig.VERSION_CODE, info) ->
                                            "发现新版本 v${info.versionName} (build ${info.versionCode} · ${"%.2f".format(info.sizeBytes / 1048576.0)} MB)"
                                        else -> "已是最新（服务器 v${info.versionName} · build ${info.versionCode}）"
                                    }
                                }
                                .onFailure { errorText = it.message ?: "检查更新失败" }
                            checking = false
                        }
                    },
                ) { Text(if (checking) "检查中…" else "检查更新") }
            }

            if (downloading) {
                LinearProgressIndicator(
                    progress = { (progress / 100f).coerceIn(0f, 1f) },
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            statusText?.let {
                Text(
                    it,
                    style = MaterialTheme.typography.bodySmall,
                    color = if (release?.let { r -> AppUpdater.isNewerRelease(BuildConfig.VERSION_CODE, r) } == true) {
                        StudioColors.Ok
                    } else {
                        MaterialTheme.colorScheme.onSurfaceVariant
                    },
                )
            }
            errorText?.let {
                Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
            }

            val avail = release
            val cachedApk = verifiedApkFile?.takeIf { it.exists() }
            if (avail != null && avail.available) {
                val isNewer = AppUpdater.isNewerRelease(BuildConfig.VERSION_CODE, avail)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (needsInstallPerm) {
                        OutlinedButton(onClick = { AppUpdater.openUnknownSourcesSettings(context) }) {
                            Text("前往开启安装权限")
                        }
                    }
                    if (cachedApk != null && !downloading) {
                        Button(onClick = { triggerInstall(cachedApk) }) {
                            Text("安装已校验包")
                        }
                    } else {
                        Button(
                            enabled = !downloading,
                            onClick = {
                                downloading = true
                                progress = 0
                                errorText = null
                                scope.launch {
                                    runCatching {
                                        AppUpdater.downloadVerifiedApk(context, rpc, profile, avail) { pct -> progress = pct }
                                    }.onSuccess { file ->
                                        verifiedApkFile = file
                                        triggerInstall(file)
                                    }.onFailure {
                                        errorText = it.message ?: "下载或签名校验失败"
                                    }
                                    downloading = false
                                }
                            },
                        ) {
                            Text(
                                if (downloading) "下载校验中 $progress%"
                                else if (isNewer) "下载并更新（SHA-256 + 证书校验）"
                                else "重新下载当前托管版",
                            )
                        }
                    }
                }
            }
        }
    }
}
