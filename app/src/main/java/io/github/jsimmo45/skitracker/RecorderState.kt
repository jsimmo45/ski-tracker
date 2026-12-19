package io.github.jsimmo45.skitracker

import android.content.Context
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.io.File

/**
 * What the recorder is doing, shared between the app's two processes.
 *
 * The recorder ([TrackingService]) runs in a process of its own
 * (":recorder" in the manifest), so that the screen, which runs a WebView
 * and a map renderer, can crash or be closed by the system without taking a
 * day's recording with it. The two processes share no memory, so the
 * recorder writes its state to a small file and the screen reads it.
 *
 * The file is replaced whole (written aside, then renamed), so a reader
 * never sees half of it. The recorder rewrites it on every fix and at least
 * every [BEAT_MS] even without fixes (under a lift shed, say). A file whose
 * heartbeat is older than [STALE_MS] belongs to a recorder that has died
 * without saying so (killed, or the phone restarted), and is read as "not
 * recording". Heartbeats use the time since the phone started, which no
 * clock change can move; after a restart it is smaller than any stored
 * heartbeat, which also reads as stale.
 */
object RecorderState {

    private const val TAG = "SkiTracker"
    private const val NAME = "recorder.json"

    /** How often the recorder rewrites the file when no fix arrives. */
    const val BEAT_MS = 5_000L

    /** A heartbeat older than this means the recorder is gone. */
    const val STALE_MS = 20_000L

    private fun file(context: Context) = File(context.filesDir, NAME)

    /**
     * Replace the state file. Called only by the recorder process.
     *
     * @param recording whether a recording is running
     * @param trackId the day being recorded, or null
     * @param startedMs when this recording session started (wall clock), for the stopwatch
     * @param fixCount fixes written in this session
     * @param last the latest fix as {t, lat, lon, alt, spd, hacc}, or null
     * @param lastFixElapsedMs [SystemClock.elapsedRealtime] when [last] arrived
     */
    fun write(
        context: Context,
        recording: Boolean,
        trackId: String?,
        startedMs: Long,
        fixCount: Int,
        last: JSONObject?,
        lastFixElapsedMs: Long
    ) {
        val json = JSONObject()
            .put("recording", recording)
            .put("trackId", trackId ?: JSONObject.NULL)
            .put("startedMs", startedMs)
            .put("fixCount", fixCount)
            .put("last", last ?: JSONObject.NULL)
            .put("lastFixElapsedMs", lastFixElapsedMs)
            .put("beatElapsedMs", SystemClock.elapsedRealtime())
        try {
            val target = file(context)
            val tmp = File(context.filesDir, "$NAME.tmp")
            tmp.writeText(json.toString())
            if (!tmp.renameTo(target)) {
                target.writeText(json.toString())
                tmp.delete()
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not write the recorder state", e)
        }
    }

    /**
     * The recorder's state as the screen should see it: the stored file with
     * "recording" forced to false when its heartbeat is stale, and
     * "lastFixAgeMs" added (-1 when there is no recent fix). Never throws.
     */
    fun read(context: Context): JSONObject {
        val now = SystemClock.elapsedRealtime()
        val json = try {
            val f = file(context)
            if (f.exists()) JSONObject(f.readText()) else JSONObject()
        } catch (e: Exception) {
            Log.w(TAG, "Unreadable recorder state", e)
            JSONObject()
        }
        val beatAge = now - json.optLong("beatElapsedMs", Long.MIN_VALUE / 2)
        val alive = json.optBoolean("recording", false) && beatAge in 0 until STALE_MS
        json.put("recording", alive)
        if (!alive) {
            json.put("trackId", JSONObject.NULL).put("fixCount", 0).put("last", JSONObject.NULL)
        }
        val fixAge = now - json.optLong("lastFixElapsedMs", Long.MIN_VALUE / 2)
        json.put("lastFixAgeMs", if (alive && !json.isNull("last") && fixAge >= 0) fixAge else -1L)
        json.remove("beatElapsedMs")
        json.remove("lastFixElapsedMs")
        if (!json.has("startedMs")) json.put("startedMs", 0L)
        return json
    }

    /** Whether a live recorder is running. */
    fun isRecording(context: Context): Boolean = read(context).optBoolean("recording", false)

    /** The day a live recorder is writing to, or null. */
    fun recordingTrack(context: Context): String? {
        val s = read(context)
        return if (s.optBoolean("recording", false) && !s.isNull("trackId")) s.getString("trackId") else null
    }
}
