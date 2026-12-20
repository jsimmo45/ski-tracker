package io.github.jsimmo45.skitracker

import android.Manifest
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.media.ExifInterface
import android.net.Uri
import android.os.Build
import android.provider.MediaStore
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File

/**
 * The phone's photos, for showing a day's photos on its map.
 *
 * The page asks for the photos taken between two times and places each one
 * on the track by its time, so a photo needs no location of its own. The
 * pictures themselves reach the page as small JPEGs served from
 * https://appassets.androidplatform.net/photo/<id>/thumb (or /view, larger),
 * see [MainActivity]; they never leave the phone.
 *
 * Access follows Android's rules: on Android 14 the user can allow all
 * photos or only ones they pick ("partial"); on Android 13 it is all or
 * nothing (READ_MEDIA_IMAGES); before that, READ_EXTERNAL_STORAGE.
 */
object Photos {

    private const val TAG = "SkiTracker"

    /** Long edge of a thumbnail, in pixels: a 104 dp tile on a dense screen. */
    const val THUMB_PX = 320

    /** Long edge of the full-screen view, in pixels. */
    const val VIEW_PX = 1600

    /** At most this many photos for one day. */
    private const val MAX_PHOTOS = 400

    /** The permissions to ask for on this version of Android. */
    fun permissions(): Array<String> = when {
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> arrayOf(
            Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED
        )
        Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(Manifest.permission.READ_MEDIA_IMAGES)
        else -> arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE)
    }

    /** "all", "partial" (Android 14: only photos the user picked) or "none". */
    fun access(context: Context): String {
        fun has(p: String) = context.checkSelfPermission(p) == PackageManager.PERMISSION_GRANTED
        return when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && has(Manifest.permission.READ_MEDIA_IMAGES) -> "all"
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
                has(Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED) -> "partial"
            Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU && has(Manifest.permission.READ_EXTERNAL_STORAGE) -> "all"
            else -> "none"
        }
    }

    /**
     * Photos taken between two times, oldest first, as a JSON array of
     * {id, t (ms since 1970), w, h}. A photo without a "date taken" (a
     * screenshot, say) counts by when its file was last changed.
     */
    fun between(context: Context, fromMs: Long, toMs: Long): JSONArray {
        val out = JSONArray()
        val projection = arrayOf(
            MediaStore.Images.Media._ID, "datetaken", MediaStore.Images.Media.DATE_MODIFIED,
            MediaStore.Images.Media.WIDTH, MediaStore.Images.Media.HEIGHT
        )
        val selection = "(datetaken >= ? AND datetaken <= ?) OR " +
            "((datetaken IS NULL OR datetaken = 0) AND ${MediaStore.Images.Media.DATE_MODIFIED} >= ? AND ${MediaStore.Images.Media.DATE_MODIFIED} <= ?)"
        val args = arrayOf(fromMs.toString(), toMs.toString(), (fromMs / 1000).toString(), (toMs / 1000).toString())
        context.contentResolver.query(
            MediaStore.Images.Media.EXTERNAL_CONTENT_URI, projection, selection, args, "datetaken ASC"
        )?.use { c ->
            val iId = c.getColumnIndexOrThrow(MediaStore.Images.Media._ID)
            val iTaken = c.getColumnIndexOrThrow("datetaken")
            val iMod = c.getColumnIndexOrThrow(MediaStore.Images.Media.DATE_MODIFIED)
            val iW = c.getColumnIndexOrThrow(MediaStore.Images.Media.WIDTH)
            val iH = c.getColumnIndexOrThrow(MediaStore.Images.Media.HEIGHT)
            while (c.moveToNext() && out.length() < MAX_PHOTOS) {
                val taken = if (c.isNull(iTaken)) 0L else c.getLong(iTaken)
                val t = if (taken > 0) taken else c.getLong(iMod) * 1000
                out.put(
                    JSONObject().put("id", c.getLong(iId)).put("t", t)
                        .put("w", c.getInt(iW)).put("h", c.getInt(iH))
                )
            }
        }
        return out
    }

    fun uriOf(id: Long): Uri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, id)

    /**
     * A photo as a JPEG no larger than [maxPx] on its long edge, turned the
     * right way up. Thumbnails are kept in the app's cache so a map full of
     * them does not decode every photo each time.
     *
     * @throws SecurityException if the app may not read the photo
     * @throws java.io.IOException if it cannot be read or decoded
     */
    fun jpeg(context: Context, id: Long, maxPx: Int): ByteArray {
        val cache = if (maxPx <= THUMB_PX) File(File(context.cacheDir, "thumbs").apply { mkdirs() }, "$id-$maxPx.jpg") else null
        if (cache != null && cache.exists() && cache.length() > 0) return cache.readBytes()
        val bitmap = decode(context, uriOf(id), maxPx)
        val bytes = ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG, if (cache != null) 80 else 86, it) }.toByteArray()
        bitmap.recycle()
        try {
            cache?.writeBytes(bytes)
        } catch (e: Exception) {
            Log.w(TAG, "Could not cache a thumbnail", e)
        }
        return bytes
    }

    /** Decode at a reduced size (a power of two, then scaled) and apply the EXIF orientation. */
    private fun decode(context: Context, uri: Uri, maxPx: Int): Bitmap {
        val cr = context.contentResolver
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        // With inJustDecodeBounds the decoder returns null by design; only the
        // sizes it writes into `bounds` matter, so check the stream itself.
        val stream = cr.openInputStream(uri) ?: throw java.io.IOException("No such photo")
        stream.use { BitmapFactory.decodeStream(it, null, bounds) }
        val longEdge = maxOf(bounds.outWidth, bounds.outHeight)
        if (longEdge <= 0) throw java.io.IOException("Not a readable image")
        var sample = 1
        while (longEdge / (sample * 2) >= maxPx) sample *= 2
        val decoded = cr.openInputStream(uri)?.use {
            BitmapFactory.decodeStream(it, null, BitmapFactory.Options().apply { inSampleSize = sample })
        } ?: throw java.io.IOException("Could not decode the photo")
        val orientation = try {
            cr.openInputStream(uri)?.use { ExifInterface(it).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL) }
                ?: ExifInterface.ORIENTATION_NORMAL
        } catch (e: Exception) {
            ExifInterface.ORIENTATION_NORMAL
        }
        val m = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_ROTATE_180 -> m.postRotate(180f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> { m.postRotate(90f); m.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_ROTATE_90 -> m.postRotate(90f)
            ExifInterface.ORIENTATION_TRANSVERSE -> { m.postRotate(-90f); m.postScale(-1f, 1f) }
            ExifInterface.ORIENTATION_ROTATE_270 -> m.postRotate(270f)
        }
        val scale = maxPx.toFloat() / maxOf(decoded.width, decoded.height)
        if (scale < 1f) m.postScale(scale, scale)
        if (m.isIdentity) return decoded
        val out = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, m, true)
        if (out !== decoded) decoded.recycle()
        return out
    }

    /**
     * Test hook: add a photo "taken now" to the phone's gallery, so the
     * emulator test can check that it shows up on the day being recorded.
     * Only reachable from builds with test hooks.
     */
    fun addTestPhoto(context: Context): Uri? {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return null
        val now = System.currentTimeMillis()
        val values = ContentValues().apply {
            put(MediaStore.Images.Media.DISPLAY_NAME, "skitracker-test-$now.jpg")
            put(MediaStore.Images.Media.MIME_TYPE, "image/jpeg")
            put(MediaStore.Images.Media.RELATIVE_PATH, "Pictures/SkiTrackerTest")
            put("datetaken", now)
            put(MediaStore.Images.Media.IS_PENDING, 1)
        }
        val cr = context.contentResolver
        val uri = cr.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values) ?: return null
        val bmp = Bitmap.createBitmap(640, 480, Bitmap.Config.ARGB_8888)
        Canvas(bmp).apply {
            drawColor(Color.rgb(31, 98, 224))
            drawCircle(320f, 240f, 120f, Paint().apply { color = Color.WHITE; isAntiAlias = true })
        }
        cr.openOutputStream(uri)?.use { bmp.compress(Bitmap.CompressFormat.JPEG, 85, it) }
        bmp.recycle()
        cr.update(uri, ContentValues().apply { put(MediaStore.Images.Media.IS_PENDING, 0) }, null, null)
        Log.i(TAG, "Added a test photo $uri")
        return uri
    }
}
