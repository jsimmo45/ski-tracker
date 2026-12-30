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
        // recording, trackId, startedMs, fixCount, last, lastFixAgeMs: from
        // the recorder, which runs in its own process (see RecorderState).
        RecorderState.read(context)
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

    /** Extra data kept with a day (see [TrackStore.readAux]); "" if there is none. */
    @JavascriptInterface
    fun readAux(id: String, name: String): String = guarded("") { store.readAux(id, name) }

    /** Keep extra data with a day, replacing any earlier copy. */
    @JavascriptInterface
    fun writeAux(id: String, name: String, text: String) {
        guarded(Unit) { store.writeAux(id, name, text) }
    }

    /** Store an imported day; returns its id, or "" if it is already present. */
    @JavascriptInterface
    fun createTrack(metaJson: String, csv: String): String = guarded("") { store.create(metaJson, csv) }

    @JavascriptInterface
    fun deleteTrack(id: String) {
        guarded(Unit) {
            // The day being recorded cannot be deleted from under the recorder.
            if (RecorderState.recordingTrack(activity) == id) return@guarded
            store.delete(id)
        }
    }

    /** Ask where to save a file, then write it there. The result arrives as a "saved" event. */
    @JavascriptInterface
    fun saveFile(name: String, mime: String, base64: String) {
        val bytes = guarded<ByteArray?>(null) { Base64.decode(base64, Base64.DEFAULT) } ?: return
        activity.runOnUiThread { activity.requestSaveFile(name, mime, bytes) }
    }

    private val cache = PageCache(activity)

    /** Something the page stored with [writeCache] (a downloaded trail map), or "" if there is none. */
    @JavascriptInterface
    fun readCache(name: String): String = guarded("") { cache.read(name) }

    /** Keep something the page can download again; see [PageCache]. An empty text removes it. */
    @JavascriptInterface
    fun writeCache(name: String, text: String) {
        guarded(Unit) { cache.write(name, text) }
    }

    /** Save every day to one file the user chooses a place for; the result comes back as a "backup" event. */
    @JavascriptInterface
    fun backupAll() {
        activity.runOnUiThread { activity.requestBackup() }
    }

    /** Add the days from a backup file the user picks; the result comes back as a "restore" event. */
    @JavascriptInterface
    fun restoreBackup() {
        activity.runOnUiThread { activity.requestRestore() }
    }

    /** Open a system settings screen or permission prompt; see [MainActivity.openSettings]. */
    @JavascriptInterface
    fun openSettings(what: String) {
        activity.runOnUiThread { activity.openSettings(what) }
    }

    /**
     * Hand a file to the phone's share sheet (the menu that slides up when
     * you tap Share in most apps), with [text] as the message to go with it.
     */
    @JavascriptInterface
    fun shareFile(name: String, mime: String, base64: String, text: String) {
        guarded(Unit) {
            val bytes = Base64.decode(base64, Base64.DEFAULT)
            activity.runOnUiThread { activity.shareFile(name, mime, bytes, text) }
        }
    }

    /** Whether the app may read the phone's photos: "all", "partial" (only ones the user picked) or "none". */
    @JavascriptInterface
    fun photoAccess(): String = guarded("none") { Photos.access(activity) }

    /** Ask the user to let the app read photos; the answer comes back as a "photos" event. */
    @JavascriptInterface
    fun requestPhotoAccess() {
        activity.runOnUiThread { activity.requestPhotoAccess() }
    }

    /** Photos taken between two times (ms since 1970, as strings), as JSON; see [Photos.between]. */
    @JavascriptInterface
    fun photosBetween(fromMs: String, toMs: String): String = guarded("[]") {
        Photos.between(activity, fromMs.toLong(), toMs.toLong()).toString()
    }

    /** Open one photo in the phone's gallery app. */
    @JavascriptInterface
    fun openPhoto(id: String) {
        guarded(Unit) {
            val n = id.toLong()
            activity.runOnUiThread { activity.openPhoto(n) }
        }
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

    // ------------------------------------------------------------------ weather and friends

    /**
     * The phone's most recent position from any source, for the weather
     * when nothing is being recorded, as JSON {lat, lon, alt, t, acc}, or
     * "" when there is none or no permission. Never turns the GPS on.
     */
    @JavascriptInterface
    fun lastLocation(): String = guarded("") {
        if (!granted(Manifest.permission.ACCESS_FINE_LOCATION) && !granted(Manifest.permission.ACCESS_COARSE_LOCATION)) return@guarded ""
        val lm = activity.getSystemService(Context.LOCATION_SERVICE) as LocationManager
        val best = lm.getProviders(true).mapNotNull {
            try { lm.getLastKnownLocation(it) } catch (e: SecurityException) { null }
        }.maxByOrNull { it.elapsedRealtimeNanos } ?: return@guarded ""
        val alt: Double? = if (!best.hasAltitude()) null
            else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) (TrackingService.MslAltitude.of(activity, best) ?: best.altitude)
            else best.altitude
        val ageMs = (SystemClock.elapsedRealtimeNanos() - best.elapsedRealtimeNanos) / 1_000_000
        JSONObject()
            .put("lat", best.latitude)
            .put("lon", best.longitude)
            .put("alt", if (alt != null && alt.isFinite()) alt else JSONObject.NULL)
            .put("t", (System.currentTimeMillis() - ageMs) / 1000.0)
            .put("acc", if (best.hasAccuracy()) best.accuracy.toDouble() else JSONObject.NULL)
            .toString()
    }

    /** Open the phone's share sheet with plain text (an invite code, say). */
    @JavascriptInterface
    fun shareText(text: String) {
        activity.runOnUiThread { activity.shareText(text.take(2000)) }
    }

    /** Whether this build has a Friends database, the user's name and their groups, as JSON. */
    @JavascriptInterface
    fun friendsInfo(): String = guarded("{\"configured\":false}") {
        val state = Friends.readState(activity)
        JSONObject()
            .put("configured", Friends.configured(activity))
            .put("dbUrl", Friends.dbUrl(activity))
            .put("name", state.optString("name", ""))
            .put("groups", state.optJSONArray("groups") ?: org.json.JSONArray())
            .toString()
    }

    /** Save the user's name, groups and sharing choices (the recorder picks them up within a minute). */
    @JavascriptInterface
    fun friendsSave(json: String) {
        guarded(Unit) { Friends.writeState(activity, JSONObject(json)) }
    }

    /**
     * Get a database sign-in token, signing in the first time. Answers
     * later with a "friends-token" event carrying [id], so the page is not
     * held up while the phone talks to the sign-in service.
     */
    @JavascriptInterface
    fun friendsToken(id: String) {
        network.execute {
            val event = JSONObject().put("type", "friends-token").put("id", id)
            try {
                if (!Friends.configured(activity)) throw IllegalStateException("This copy of the app has no Friends server set up.")
                val a = Friends.auth(activity, true) ?: throw IllegalStateException("Could not sign in")
                event.put("ok", true).put("token", a.token).put("uid", a.uid).put("exp", a.expiresAt)
            } catch (e: Exception) {
                Log.w(TAG, "Friends sign-in failed: ${e.message}")
                event.put("ok", false).put("error", when (e) {
                    is Friends.ServiceError -> e.explain()
                    is java.io.IOException -> "Could not reach the server. Check your connection."
                    else -> e.message ?: "Could not sign in"
                })
            }
            activity.runOnUiThread { activity.postEvent(event) }
        }
    }

    /** One thread for the bridge's network calls, so the page's thread never waits on them. */
    private val network = java.util.concurrent.Executors.newSingleThreadExecutor { r -> Thread(r, "ski-tracker-bridge-net").apply { isDaemon = true } }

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
