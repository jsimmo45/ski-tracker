package io.github.jsimmo45.skitracker

import android.Manifest
import android.annotation.SuppressLint
import android.annotation.TargetApi
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.location.Location
import android.location.LocationListener
import android.location.LocationManager
import android.location.altitude.AltitudeConverter
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.BufferedWriter
import java.io.FileWriter
import java.util.Locale
import java.util.TimeZone

/**
 * Records GPS fixes to disk while the phone is in a pocket with the screen off.
 *
 * This is a foreground service of type "location": Android keeps it running
 * and keeps delivering fixes for as long as its notification is showing,
 * which is the supported way for an app to track location in the background.
 * A web page cannot do this, which is why the recorder is native code even
 * though the rest of the app is a WebView.
 *
 * The service does as little as possible. It asks the GPS for a fix every
 * second, pairs each fix with the latest barometer reading, and appends one
 * line to the day's log (see [TrackStore]). Finding runs and lifts and all
 * the statistics happen later, in the page, from that log. Keeping the raw
 * fixes means an improved analysis can be re-applied to old days.
 *
 * A partial wake lock is held while recording so the processor stays awake
 * to receive fixes and barometer samples.
 *
 * The service runs in a process of its own (":recorder" in the manifest), so
 * a crash in the screen, which runs a WebView and a map renderer, cannot end
 * a recording. It tells the screen what it is doing through [RecorderState].
 *
 * Pressing Start again later on the same day carries on with that day's log
 * (after lunch, say) instead of starting a second day.
 */
class TrackingService : Service(), LocationListener, SensorEventListener {

    private lateinit var store: TrackStore
    private var thread: HandlerThread? = null
    private var writer: BufferedWriter? = null
    private var wakeLock: PowerManager.WakeLock? = null

    /** Smoothed barometric pressure in hPa, and when it was last updated. */
    private var pressureHpa = Float.NaN
    private var pressureAtMs = 0L

    /** Recording state. Written on the recorder thread (and on the main thread before it starts and after it ends). */
    @Volatile private var isRecording = false
    private var trackId: String? = null
    private var startedMs = 0L
    private var fixCount = 0
    private var lastFix: JSONObject? = null
    private var lastFixElapsedMs = 0L
    private var lastStateWriteMs = 0L
    private var handler: Handler? = null
    /** Sends the position to friends and turns their messages into notifications; null when not recording. */
    private var friends: FriendsLink? = null

    /** Rewrites [RecorderState] when no fix has done so recently, so the screen knows the recorder is alive. */
    private val heartbeat = object : Runnable {
        override fun run() {
            if (!isRecording) return
            if (SystemClock.elapsedRealtime() - lastStateWriteMs >= RecorderState.BEAT_MS) publishState()
            handler?.postDelayed(this, RecorderState.BEAT_MS)
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        store = TrackStore(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            stopRecording()
            return START_NOT_STICKY
        }
        if (isRecording) return START_STICKY

        val prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        var id = prefs.getString(KEY_TRACK, null)
        var started = prefs.getLong(KEY_STARTED, 0L)
        if (intent == null && id == null) {
            // Restarted by the system with nothing to resume.
            stopSelf()
            return START_NOT_STICKY
        }
        if (id == null) {
            started = System.currentTimeMillis()
            // Same day as an earlier recording: keep adding to that day.
            id = try {
                store.recordedDayOf(started)
            } catch (e: Exception) {
                Log.w(TAG, "Could not look for today's recording", e)
                null
            } ?: ("rec-" + started / 1000)
            prefs.edit().putString(KEY_TRACK, id).putLong(KEY_STARTED, started).apply()
        }

        // startForeground must follow startForegroundService within a few
        // seconds, so it comes before anything that could fail or block.
        try {
            val notification = buildNotification(started)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (e: Exception) {
            // Android refuses a location foreground service without the
            // permission, or when started from the background.
            Log.w(TAG, "Could not enter the foreground", e)
            prefs.edit().clear().apply()
            publishStopped()
            stopSelf()
            return START_NOT_STICKY
        }

        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            Log.w(TAG, "No location permission; not recording")
            prefs.edit().clear().apply()
            publishStopped()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return START_NOT_STICKY
        }

        beginRecording(id, started)
        return START_STICKY
    }

    /** Open the day's log and start listening to the GPS and the barometer. */
    @SuppressLint("MissingPermission", "WakelockTimeout")
    private fun beginRecording(id: String, started: Long) {
        try {
            // Carrying on with a day whose log has already been compressed
            // (rare: it has to have sat untouched for a day first).
            store.ensurePlain(id)
            val file = store.csvFile(id)
            val isNew = !file.exists() || file.length() == 0L
            val w = BufferedWriter(FileWriter(file, true))
            if (isNew) {
                w.write(TrackStore.CSV_HEADER)
                w.newLine()
                w.flush()
                val meta = JSONObject()
                    .put("id", id)
                    .put("name", "")
                    .put("note", "")
                    .put("source", "recorded")
                    .put("startMs", started)
                    .put("tzOffsetMin", TimeZone.getDefault().getOffset(started) / 60000)
                    .put("device", Build.MANUFACTURER + " " + Build.MODEL + ", Android " + Build.VERSION.RELEASE)
                store.writeMeta(id, meta.toString())
            }
            writer = w
        } catch (e: Exception) {
            Log.e(TAG, "Could not open the track file", e)
            getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
            publishStopped()
            stopForeground(STOP_FOREGROUND_REMOVE)
            stopSelf()
            return
        }

        val power = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = power.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "skitracker:recording").apply {
            setReferenceCounted(false)
            acquire(WAKE_LOCK_MAX_MS)
        }

        trackId = id
        startedMs = started
        fixCount = 0
        lastFix = null
        isRecording = true
        publishState()

        val t = HandlerThread("ski-tracker-recorder").apply { start() }
        thread = t
        val handler = Handler(t.looper)
        this.handler = handler
        handler.postDelayed(heartbeat, RecorderState.BEAT_MS)

        val sensors = getSystemService(Context.SENSOR_SERVICE) as SensorManager
        sensors.getDefaultSensor(Sensor.TYPE_PRESSURE)?.let { barometer ->
            sensors.registerListener(this, barometer, SensorManager.SENSOR_DELAY_NORMAL, handler)
        }

        val locations = getSystemService(Context.LOCATION_SERVICE) as LocationManager
        try {
            // The raw GPS provider, not the fused one: it reports Doppler
            // speed and altitude, works without a data connection, and its
            // one-second cadence is what the analysis expects.
            locations.requestLocationUpdates(LocationManager.GPS_PROVIDER, FIX_INTERVAL_MS, 0f, this, t.looper)
        } catch (e: Exception) {
            Log.e(TAG, "Could not request GPS updates", e)
        }

        friends = FriendsLink(this).also { it.start() }

        Log.i(TAG, "Recording $id")
    }

    /** Stop listening, close the log and leave the foreground. Safe to call twice. */
    private fun stopRecording() {
        val wasRecording = isRecording
        isRecording = false
        try {
            (getSystemService(Context.LOCATION_SERVICE) as LocationManager).removeUpdates(this)
        } catch (e: Exception) {
            Log.w(TAG, "removeUpdates failed", e)
        }
        (getSystemService(Context.SENSOR_SERVICE) as SensorManager).unregisterListener(this)
        handler?.removeCallbacks(heartbeat)
        handler = null
        // Let any fix already queued on the recorder thread finish before the file closes.
        thread?.quitSafely()
        try {
            thread?.join(1500)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        }
        thread = null
        synchronized(this) {
            try {
                writer?.close()
            } catch (e: Exception) {
                Log.w(TAG, "Closing the track file failed", e)
            }
            writer = null
        }
        val link = friends
        friends = null
        val lock = wakeLock
        wakeLock = null
        getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().clear().apply()
        if (wasRecording) Log.i(TAG, "Stopped $trackId after $fixCount fixes")
        trackId = null
        lastFix = null
        // The day is on disk: say so and take the notification down now.
        // What is left needs the network, which a mountain often lacks, and
        // must never keep the screen showing a recording that has ended.
        publishStopped()
        stopForeground(STOP_FOREGROUND_REMOVE)

        // Taking this phone's position off friends' maps happens in the
        // background. The wake lock is kept until that is done (or its
        // deadline passes), then the service ends, unless a new recording
        // has started in the meantime: that one has its own lock and link.
        val finish = {
            lock?.let { if (it.isHeld) it.release() }
            Handler(Looper.getMainLooper()).post { if (!isRecording) stopSelf() }
            Unit
        }
        if (link != null) link.stop(finish) else finish()
    }

    override fun onDestroy() {
        if (isRecording) stopRecording()
        super.onDestroy()
    }

    // ------------------------------------------------------------------ GPS

    /** One fix: append a line to the log. Runs on the recorder thread. */
    override fun onLocationChanged(location: Location) {
        val now = SystemClock.elapsedRealtime()
        val pressure = if (!pressureHpa.isNaN() && now - pressureAtMs < PRESSURE_FRESH_MS) pressureHpa else Float.NaN
        val msl: Double? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && location.hasAltitude()) {
            MslAltitude.of(this, location)
        } else {
            null
        }
        val line = buildString(96) {
            append(String.format(Locale.US, "%.3f", location.time / 1000.0)).append(',')
            append(String.format(Locale.US, "%.7f", location.latitude)).append(',')
            append(String.format(Locale.US, "%.7f", location.longitude)).append(',')
            if (location.hasAltitude()) append(String.format(Locale.US, "%.2f", location.altitude))
            append(',')
            if (location.hasBearing()) append(String.format(Locale.US, "%.1f", location.bearing))
            append(',')
            if (location.hasSpeed()) append(String.format(Locale.US, "%.2f", location.speed))
            append(',')
            if (location.hasAccuracy()) append(String.format(Locale.US, "%.1f", location.accuracy))
            append(',')
            if (location.hasVerticalAccuracy()) append(String.format(Locale.US, "%.1f", location.verticalAccuracyMeters))
            append(',')
            if (location.hasSpeedAccuracy()) append(String.format(Locale.US, "%.2f", location.speedAccuracyMetersPerSecond))
            append(',')
            if (!pressure.isNaN()) append(String.format(Locale.US, "%.2f", pressure))
            append(',')
            if (msl != null && !msl.isNaN()) append(String.format(Locale.US, "%.2f", msl))
        }
        synchronized(this) {
            val w = writer ?: return
            try {
                w.write(line)
                w.newLine()
                // Flushed every fix: the cost is one small write a second, and
                // it means the live screen and a crash both see every fix.
                w.flush()
            } catch (e: Exception) {
                Log.e(TAG, "Writing a fix failed", e)
                return
            }
        }
        fixCount++
        // Only finite numbers go into the snapshot: it is turned into JSON for
        // the page, and JSON has no way to write NaN or infinity.
        if (location.latitude.isFinite() && location.longitude.isFinite()) {
            lastFixElapsedMs = now
            lastFix = JSONObject()
                .put("t", location.time / 1000.0)
                .put("lat", location.latitude)
                .put("lon", location.longitude)
                .put("alt", finiteOrNull(msl ?: if (location.hasAltitude()) location.altitude else null))
                .put("spd", finiteOrNull(if (location.hasSpeed()) location.speed.toDouble() else null))
                .put("hacc", finiteOrNull(if (location.hasAccuracy()) location.accuracy.toDouble() else null))
            friends?.onFix(location.latitude, location.longitude, (msl ?: if (location.hasAltitude()) location.altitude else null)?.takeIf { it.isFinite() })
        }
        publishState()
    }

    private fun finiteOrNull(x: Double?): Any = if (x != null && x.isFinite()) x else JSONObject.NULL

    /** Write the current state for the screen; see [RecorderState]. */
    private fun publishState() {
        lastStateWriteMs = SystemClock.elapsedRealtime()
        RecorderState.write(this, isRecording, trackId, startedMs, fixCount, lastFix, lastFixElapsedMs)
    }

    /** Tell the screen nothing is being recorded. */
    private fun publishStopped() {
        RecorderState.write(this, false, null, 0L, 0, null, 0L)
    }

    // LocationListener gained default implementations for these in Android 11.
    // On Android 8 to 10 they are abstract, so they must exist here.
    override fun onProviderEnabled(provider: String) {}

    override fun onProviderDisabled(provider: String) {}

    @Deprecated("Deprecated in Java")
    override fun onStatusChanged(provider: String?, status: Int, extras: Bundle?) {
    }

    // ------------------------------------------------------------------ barometer

    /** Low-pass the barometer so each fix gets a steady reading. Runs on the recorder thread. */
    override fun onSensorChanged(event: SensorEvent) {
        if (event.sensor.type != Sensor.TYPE_PRESSURE) return
        val p = event.values[0]
        if (p.isNaN() || p < 300f || p > 1100f) return
        pressureHpa = if (pressureHpa.isNaN()) p else pressureHpa + PRESSURE_SMOOTHING * (p - pressureHpa)
        pressureAtMs = SystemClock.elapsedRealtime()
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) {}

    // ------------------------------------------------------------------ notification

    private fun buildNotification(started: Long): Notification {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        manager.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, getString(R.string.channel_recording), NotificationManager.IMPORTANCE_LOW).apply {
                description = getString(R.string.channel_recording_description)
                setShowBadge(false)
            }
        )
        val open = PendingIntent.getActivity(
            this, 0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_track)
            .setContentTitle(getString(R.string.notification_title))
            .setContentText(getString(R.string.notification_text))
            .setContentIntent(open)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setCategory(Notification.CATEGORY_SERVICE)
            // A running clock in the notification shows the recording is alive
            // without the service having to update it.
            .setWhen(started)
            .setShowWhen(true)
            .setUsesChronometer(true)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            builder.setForegroundServiceBehavior(Notification.FOREGROUND_SERVICE_IMMEDIATE)
        }
        return builder.build()
    }

    /**
     * Height above mean sea level.
     *
     * GPS altitude on Android is height above the WGS84 ellipsoid, which in
     * the eastern United States is roughly 30 m below the sea-level height
     * printed on a trail map. Android 14 added a converter that applies the
     * geoid correction on the device. Kept in its own object so that older
     * phones never load a class that refers to it.
     */
    @TargetApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    internal object MslAltitude {
        private val converter = AltitudeConverter()

        fun of(context: Context, location: Location): Double? {
            return try {
                if (!location.hasMslAltitude()) converter.addMslAltitudeToLocation(context, location)
                if (location.hasMslAltitude()) location.mslAltitudeMeters else null
            } catch (e: Exception) {
                null
            }
        }
    }

    companion object {
        private const val TAG = "SkiTracker"
        const val ACTION_START = "io.github.jsimmo45.skitracker.action.START"
        const val ACTION_STOP = "io.github.jsimmo45.skitracker.action.STOP"
        private const val CHANNEL_ID = "recording"
        private const val NOTIFICATION_ID = 1
        private const val PREFS = "recording"
        private const val KEY_TRACK = "trackId"
        private const val KEY_STARTED = "startedMs"
        private const val FIX_INTERVAL_MS = 1000L
        private const val PRESSURE_FRESH_MS = 5000L
        private const val PRESSURE_SMOOTHING = 0.2f
        private const val WAKE_LOCK_MAX_MS = 16L * 60 * 60 * 1000

        /** Start recording. The caller must already hold the location permission and be in the foreground. */
        fun start(context: Context) {
            context.startForegroundService(Intent(context, TrackingService::class.java).setAction(ACTION_START))
        }

        /**
         * Stop recording. Sent even when the state file says nothing is
         * recording, so a recorder whose heartbeat has gone stale is still
         * told to stop; a recorder that is not running just starts and stops.
         */
        fun stop(context: Context) {
            try {
                context.startService(Intent(context, TrackingService::class.java).setAction(ACTION_STOP))
            } catch (e: Exception) {
                // Android refuses to start services from the background.
                Log.w(TAG, "Could not reach the recorder to stop it", e)
            }
        }
    }
}
