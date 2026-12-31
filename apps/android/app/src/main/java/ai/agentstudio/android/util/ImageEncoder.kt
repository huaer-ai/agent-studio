package ai.agentstudio.android.util

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import ai.agentstudio.android.data.ChatImageUpload
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import kotlin.math.max

/**
 * Downscales and JPEG-encodes user-selected photos or camera captures to <= 1600px & <= 2 MiB
 * before uploading via `session.chat.send`.
 */
object ImageEncoder {
    private const val MAX_DIMENSION = 1600
    private const val MAX_RAW_BYTES = 2 * 1024 * 1024

    suspend fun encodeUri(context: Context, uri: Uri, nameHint: String = "photo.jpg"): Result<ChatImageUpload> =
        withContext(Dispatchers.IO) {
            runCatching {
                val resolver = context.contentResolver
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, bounds) }
                    ?: error("无法读取所选图片")

                val maxSide = max(bounds.outWidth, bounds.outHeight)
                var sampleSize = 1
                while (maxSide / sampleSize > MAX_DIMENSION * 2) {
                    sampleSize *= 2
                }

                val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
                val decoded = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, decodeOpts) }
                    ?: error("图片解码失败")

                val scaled = scaleDownIfNeeded(decoded, MAX_DIMENSION)
                if (scaled !== decoded) decoded.recycle()

                val bytes = compressUnderLimit(scaled, MAX_RAW_BYTES)
                scaled.recycle()

                val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
                ChatImageUpload(
                    mediaType = "image/jpeg",
                    dataBase64 = b64,
                    name = nameHint.take(80),
                )
            }
        }

    private fun scaleDownIfNeeded(bitmap: Bitmap, maxDim: Int): Bitmap {
        val w = bitmap.width
        val h = bitmap.height
        val longest = max(w, h)
        if (longest <= maxDim) return bitmap
        val ratio = maxDim.toFloat() / longest.toFloat()
        return Bitmap.createScaledBitmap(
            bitmap,
            (w * ratio).toInt().coerceAtLeast(1),
            (h * ratio).toInt().coerceAtLeast(1),
            true,
        )
    }

    private fun compressUnderLimit(bitmap: Bitmap, maxBytes: Int): ByteArray {
        var quality = 86
        var output: ByteArray
        do {
            val stream = ByteArrayOutputStream()
            bitmap.compress(Bitmap.CompressFormat.JPEG, quality, stream)
            output = stream.toByteArray()
            quality -= 12
        } while (output.size > maxBytes && quality >= 35)
        if (output.size > maxBytes) error("图片压缩后仍超过 2 MB 上限")
        return output
    }
}
