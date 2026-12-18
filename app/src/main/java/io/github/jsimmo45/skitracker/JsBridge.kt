package io.github.jsimmo45.skitracker

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.hardware.Sensor
import android.hardware.SensorManager
import android.location.LocationManager
import android.os.Build
import android.os.PowerManager
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import org.json.JSONObject
import java.util.TimeZone

/**
 * The object the web page sees as `window.Android`.
 *
 * Every method here is called by the page's JavaScript, on a WebView worker
 * thread rather than the main thread. They are deliberately simple: take
 * strings, return strings (JSON where there is structure), and never throw
 * across the boundary, because an exception here surfaces in the page as an
 * opaque error. Anything that needs the user (a permission prompt, a file
 * picker) is handed to [MainActivity] on the main thread, and the result is
 * reported back to the page later through `window.onNativeEvent`.
 */
class JsBridge(private val activity: MainActivity, private val store: TrackStore) {

    /** Recording status and the things that can prevent recording, as JSON. */
    @JavascriptInterface
    fun getState(): String = guarded("{}") {
        val context: Context = activity
        val locations = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val power = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        val sensors = context.getSystemService(Context.SENSOR_SERVICE) as SensorManager
        val fix = TrackingService.lastFix
        val recording = TrackingService.isRecording
        JSONObject()
            .put("recording", recording)
            .put("trackId", TrackingService.trackId ?: JSONObject.NULL)
            .put("startedMs", TrackingService.startedMs)
            .put("fixCount", if (recording) TrackingService.fixCount else 0)
            .put(
                "last",
                if (fix == null || !recording) JSONObject.NULL else JSONObject()
                    .put("t", fix.t)
                    .put("lat", fix.lat)
                    .put("lon", fix.lon)
                    .put("alt", fix.alt ?: JSONObject.NULL)
                    .put("spd", fix.spd ?: JSONObject.NULL)
                    .put("hacc", fix.hacc ?: JSONObject.NULL)
            )
            .put("lastFixAgeMs", if (fix == null || !recording) -1L else SystemClock.elapsedRealtime() - TrackingService.lastFixElapsedMs)
            .put("gpsEnabled", locations.isProviderEnabled(LocationManager.GPS_PROVIDER))
            .put("hasLocationPermission", granted(Manifest.permission.ACCESS_FINE_LOCATION))
            .put(
                "hasNotificationPermission",
                Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU || granted(Manifest.permission.POST_NOTIFICATIONS)
            )
            .put("ignoringBatteryOptimizations", power.isIgnoringBatteryOptimizations(context.packageName))
            .put("hasBarometer", sensors.getDefaultSensor(Sensor.TYPE_PRESSURE) != null)
            .put("tzOffsetMin", TimeZone.getDefault().getOffset(System.currentTimeMillis()) / 60000)
            .toString()
    }

    @JavascriptInterface
    fun startRecording() {
        activity.runOnUiThread { activity.requestStartRecording() }
    }

    @JavascriptInterface
    fun stopRecording() {
        activity.runOnUiThread { TrackingService.stop(activity) }
    }

    /** Metadata for all stored days, as a JSON array. */
    @JavascriptInterface
    fun listTracks(): String = guarded("[]") { store.list().toString() }

    /** A day's whole fix log. */
    @JavascriptInterface
    fun readTrack(id: String): String = guarded("") { store.readCsv(id) }

    /** The fixes written after byte offset [from]; see [TrackStore.readTail]. */
    @JavascriptInterface
    fun readTrackTail(id: String, from: String): String = guarded("{\"text\":\"\",\"next\":0}") {
        store.readTail(id, from.toLongOrNull() ?: 0L).toString()
    }

    @JavascriptInterface
    fun writeMeta(id: String, json: String) {
        guarded(Unit) { store.writeMeta(id, json) }
    }

    /** Store an imported day; returns its id, or "" if it is already present. */
    @JavascriptInterface
    fun createTrack(metaJson: String, csv: String): String = guarded("") { store.create(metaJson, csv) }

    @JavascriptInterface
    fun deleteTrack(id: String) {
        guarded(Unit) {
            // The day being recorded cannot be deleted from under the recorder.
            if (TrackingService.isRecording && TrackingService.trackId == id) return@guarded
            store.delete(id)
        }
    }

    /** Ask where to save a file, then write it there. The result arrives as a "saved" event. */
    @JavascriptInterface
    fun saveFile(name: String, mime: String, base64: String) {
        val bytes = guarded<ByteArray?>(null) { Base64.decode(base64, Base64.DEFAULT) } ?: return
        activity.runOnUiThread { activity.requestSaveFile(name, mime, bytes) }
    }

    /** Open a system settings screen or permission prompt; see [MainActivity.openSettings]. */
    @JavascriptInterface
    fun openSettings(what: String) {
        activity.runOnUiThread { activity.openSettings(what) }
    }

    /** App version and device, as JSON. */
    @JavascriptInterface
    fun appInfo(): String = guarded("{}") {
        val info = activity.packageManager.getPackageInfo(activity.packageName, 0)
        JSONObject()
            .put("version", info.versionName ?: "")
            .put("device", Build.MANUFACTURER + " " + Build.MODEL)
            .put("sdk", Build.VERSION.SDK_INT)
            .toString()
    }

    private fun granted(permission: String): Boolean =
        activity.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED

    /** Run [block]; on any failure log it and return [fallback] instead of throwing into the page. */
    private inline fun <T> guarded(fallback: T, block: () -> T): T {
        return try {
            block()
        } catch (e: Exception) {
            Log.w(TAG, "Bridge call failed", e)
            fallback
        }
    }

    companion object {
        private const val TAG = "SkiTracker"
    }
}
