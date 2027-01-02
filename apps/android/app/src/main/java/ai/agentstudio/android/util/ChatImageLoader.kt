package ai.agentstudio.android.util

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import ai.agentstudio.android.data.ConsoleProfile
import ai.agentstudio.android.data.StudioRpcClient
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.util.Base64

/**
 * Authenticated, RAM-only LRU image loader for `session.chat.image` history attachments.
 * Never writes decrypted chat attachments to disk and bounds decoded bitmap dimensions to avoid OOM.
 */
object ChatImageLoader {
    private const val MAX_CACHE_BYTES = 12 * 1024 * 1024 // 12 MiB
    private const val MAX_SINGLE_IMAGE_BYTES = 6 * 1024 * 1024 // 6 MiB

    private val lock = Any()
    private val cache = LinkedHashMap<String, ByteArray>(32, 0.75f, true)
    private var currentBytes = 0

    private fun cacheKey(profileId: String, sessionId: String, seq: Int, index: Int): String =
        "$profileId|$sessionId|$seq|$index"

    fun getCached(profileId: String, sessionId: String, seq: Int, index: Int): ByteArray? = synchronized(lock) {
        cache[cacheKey(profileId, sessionId, seq, index)]
    }

    fun clearCache() = synchronized(lock) {
        cache.clear()
        currentBytes = 0
    }

    fun clearConsole(profileId: String) = synchronized(lock) {
        val prefix = "$profileId|"
        val it = cache.entries.iterator()
        while (it.hasNext()) {
            val entry = it.next()
            if (entry.key.startsWith(prefix)) {
                currentBytes -= entry.value.size
                it.remove()
            }
        }
        if (currentBytes < 0) currentBytes = 0
    }

    private fun putCached(key: String, bytes: ByteArray) = synchronized(lock) {
        if (bytes.size > MAX_SINGLE_IMAGE_BYTES) return@synchronized
        val prev = cache.put(key, bytes)
        if (prev != null) currentBytes -= prev.size
        currentBytes += bytes.size
        val it = cache.entries.iterator()
        while (currentBytes > MAX_CACHE_BYTES && it.hasNext()) {
            val eldest = it.next()
            currentBytes -= eldest.value.size
            it.remove()
        }
    }

    suspend fun fetchHistoryImageBytes(
        rpc: StudioRpcClient,
        profile: ConsoleProfile,
        sessionId: String,
        seq: Int,
        index: Int,
    ): Result<ByteArray> = runCatching {
        require(seq > 0 && index >= 0) { "无效的图片定位参数" }
        val key = cacheKey(profile.id, sessionId, seq, index)
        getCached(profile.id, sessionId, seq, index)?.let { return@runCatching it }
        val el = rpc.callRaw(
            profile,
            "session.chat.image",
            buildJsonObject {
                put("session_id", sessionId)
                put("seq", seq)
                put("index", index)
            },
        )
        val obj = el as? JsonObject ?: error("历史图片响应格式无效")
        val b64 = obj["data_base64"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        require(b64.isNotEmpty()) { "图片数据为空" }
        val decoded = withContext(Dispatchers.Default) { Base64.getDecoder().decode(b64) }
        require(decoded.isNotEmpty() && decoded.size <= MAX_SINGLE_IMAGE_BYTES) { "图片大小超出限制" }
        putCached(key, decoded)
        decoded
    }

    fun decodeBoundedBitmap(bytes: ByteArray, maxDimPx: Int = 1440): Bitmap? {
        if (bytes.isEmpty()) return null
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        val w = bounds.outWidth
        val h = bounds.outHeight
        if (w <= 0 || h <= 0) return null
        var sample = 1
        while (w / sample > maxDimPx || h / sample > maxDimPx) {
            sample *= 2
        }
        val opts = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredConfig = Bitmap.Config.ARGB_8888
        }
        return runCatching { BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts) }.getOrNull()
    }
}
