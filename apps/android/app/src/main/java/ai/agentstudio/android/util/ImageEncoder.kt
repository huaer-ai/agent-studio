package ai.agentstudio.android.util

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.ExifInterface
import android.net.Uri
import android.util.Base64
import ai.agentstudio.android.data.ChatImageUpload
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import kotlin.math.max

/**
 * Downscales, EXIF-rotates, and JPEG-encodes user-selected photos or camera captures to <= 1600px & <= 2 MiB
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

                val orientation = runCatching {
                    resolver.openInputStream(uri)?.use {
                        ExifInterface(it).getAttributeInt(
                            ExifInterface.TAG_ORIENTATION,
                            ExifInterface.ORIENTATION_NORMAL,
                        )
                    } ?: ExifInterface.ORIENTATION_NORMAL
                }.getOrDefault(ExifInterface.ORIENTATION_NORMAL)

                val maxSide = max(bounds.outWidth, bounds.outHeight)
                var sampleSize = 1
                while (maxSide / sampleSize > MAX_DIMENSION * 2) {
                    sampleSize *= 2
                }

                val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
                val decoded = resolver.openInputStream(uri)?.use { BitmapFactory.decodeStream(it, null, decodeOpts) }
                    ?: error("图片解码失败")

                val oriented = applyExifOrientation(decoded, orientation)
                if (oriented !== decoded) decoded.recycle()

                val scaled = scaleDownIfNeeded(oriented, MAX_DIMENSION)
                if (scaled !== oriented) oriented.recycle()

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

    private fun applyExifOrientation(bitmap: Bitmap, orientation: Int): Bitmap {
        val m = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> m.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> m.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> m.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.postScale(1f, -1f)
            else -> return bitmap
        }
        return runCatching {
            Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, m, true)
        }.getOrDefault(bitmap)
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
