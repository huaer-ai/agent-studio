package ai.agentstudio.android.util

import android.content.Context
import android.content.Intent
import androidx.core.content.FileProvider
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import ai.agentstudio.android.data.StudioRpcException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.security.MessageDigest
import java.util.concurrent.TimeUnit

data class ServerApkRelease(
    val available: Boolean = false,
    val versionCode: Int = 0,
    val versionName: String = "",
    val filename: String = "agent-studio-android.apk",
    val sizeBytes: Long = 0L,
    val sha256: String = "",
    val updatedAt: String = "",
    val downloadPath: String = "/agent-studio/android.apk",
)

/**
 * Self-hosted Android APK update checker & SHA-256 verified downloader (Wave T).
 * Downloads exclusively from the user's own authenticated control plane (zero third-party relays).
 */
object AppUpdater {
    private val json = Json { ignoreUnknownKeys = true }
    private const val MAX_APK_BYTES = 100L * 1024L * 1024L

    fun isNewerRelease(currentVersionCode: Int, release: ServerApkRelease): Boolean =
        release.available && release.versionCode > currentVersionCode

    fun parseReleaseJson(raw: String): ServerApkRelease {
        val obj = runCatching { json.decodeFromString(JsonObject.serializer(), raw) }.getOrNull()
            ?: return ServerApkRelease()
        val rawPath = obj["download_path"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        val safePath = if (rawPath.startsWith("/") && !rawPath.startsWith("//") && !rawPath.contains("..")) {
            rawPath
        } else {
            "/agent-studio/android.apk"
        }
        return ServerApkRelease(
            available = obj["available"]?.jsonPrimitive?.booleanOrNull == true,
            versionCode = obj["version_code"]?.jsonPrimitive?.intOrNull ?: 0,
            versionName = obj["version_name"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            filename = obj["filename"]?.jsonPrimitive?.contentOrNull?.ifBlank { null } ?: "agent-studio-android.apk",
            sizeBytes = obj["size_bytes"]?.jsonPrimitive?.longOrNull ?: 0L,
            sha256 = obj["sha256"]?.jsonPrimitive?.contentOrNull?.trim()?.lowercase().orEmpty(),
            updatedAt = obj["updated_at"]?.jsonPrimitive?.contentOrNull.orEmpty(),
            downloadPath = safePath,
        )
    }

    suspend fun checkRelease(rpc: StudioRpcClient, profile: ConsoleProfile): ServerApkRelease = withContext(Dispatchers.IO) {
        if (!rpc.cookieJar.hasCookiesFor(profile.origin)) {
            rpc.authenticate(profile)
        }
        val client = MobileWireOps.sharedHttpBase.newBuilder()
            .cookieJar(rpc.cookieJar)
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .build()

        suspend fun fetchOnce(): Pair<Int, String> {
            val req = Request.Builder()
                .url("${profile.origin}/agent-studio/android-release.json")
                .get()
                .build()
            client.newCall(req).execute().use { resp ->
                return resp.code to (resp.body?.string().orEmpty())
            }
        }

        var (code, body) = fetchOnce()
        if (code == 401 || code == 403) {
            rpc.cookieJar.clearHost(profile.origin)
            rpc.authenticate(profile)
            val retried = fetchOnce()
            code = retried.first
            body = retried.second
        }
        if (code == 404) return@withContext ServerApkRelease(available = false)
        if (code !in 200..299) {
            throw StudioRpcException("http-$code", "检查更新失败 (HTTP $code)", code)
        }
        parseReleaseJson(body)
    }

    suspend fun downloadVerifiedApk(
        context: Context,
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        release: ServerApkRelease,
        onProgress: (Int) -> Unit = {},
    ): File = withContext(Dispatchers.IO) {
        require(release.available) { "服务器尚未托管 APK" }
        require(release.sha256.length == 64 && release.sha256.all { it in '0'..'9' || it in 'a'..'f' }) {
            "服务器 APK 校验摘要缺失或格式非法"
        }
        require(release.sizeBytes in 5L..MAX_APK_BYTES) { "APK 文件大小异常" }

        if (!rpc.cookieJar.hasCookiesFor(profile.origin)) {
            rpc.authenticate(profile)
        }
        val client = MobileWireOps.sharedHttpBase.newBuilder()
            .cookieJar(rpc.cookieJar)
            .connectTimeout(15, TimeUnit.SECONDS)
            .readTimeout(120, TimeUnit.SECONDS)
            .build()

        val updatesDir = File(context.cacheDir, "updates").apply { mkdirs() }
        val tmpFile = File(updatesDir, "agent-studio-update.apk.tmp")
        val finalFile = File(updatesDir, "agent-studio-update.apk")
        tmpFile.delete()

        val req = Request.Builder()
            .url("${profile.origin}${release.downloadPath}")
            .get()
            .build()
        try {
            client.newCall(req).execute().use { resp ->
                if (!resp.isSuccessful) {
                    throw StudioRpcException("http-${resp.code}", "下载 APK 失败 (HTTP ${resp.code})", resp.code)
                }
                val body = resp.body ?: throw StudioRpcException("empty-body", "APK 响应为空", resp.code)
                val expectedBytes = resp.header("Content-Length")?.toLongOrNull() ?: release.sizeBytes
                val digest = MessageDigest.getInstance("SHA-256")
                val buf = ByteArray(16 * 1024)
                var total = 0L
                val magic = ByteArray(4)
                var magicRead = 0
                FileOutputStream(tmpFile).use { out ->
                    body.byteStream().use { input ->
                        while (true) {
                            val n = input.read(buf)
                            if (n <= 0) break
                            if (magicRead < 4) {
                                val take = minOf(4 - magicRead, n)
                                System.arraycopy(buf, 0, magic, magicRead, take)
                                magicRead += take
                            }
                            total += n
                            if (total > MAX_APK_BYTES) throw IllegalStateException("APK 超出 100MB 安全上限")
                            digest.update(buf, 0, n)
                            out.write(buf, 0, n)
                            if (expectedBytes > 0) {
                                onProgress(((total * 100) / expectedBytes).toInt().coerceIn(0, 99))
                            }
                        }
                    }
                }
                val isZip = magicRead == 4 &&
                    magic[0] == 0x50.toByte() && magic[1] == 0x4B.toByte() &&
                    magic[2] == 0x03.toByte() && magic[3] == 0x04.toByte()
                require(isZip) { "下载文件不是有效的 Android APK 包" }
                val actualSha = digest.digest().joinToString("") { "%02x".format(it) }
                require(actualSha == release.sha256) { "APK SHA-256 校验不匹配，已中止安装" }
            }
            if (finalFile.exists()) finalFile.delete()
            check(tmpFile.renameTo(finalFile)) { "保存 APK 更新包失败" }
            onProgress(100)
            finalFile
        } catch (err: Throwable) {
            tmpFile.delete()
            throw err
        }
    }

    fun launchInstaller(context: Context, apkFile: File) {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", apkFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(intent)
    }
}
