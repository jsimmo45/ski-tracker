package io.github.jsimmo45.skitracker

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.util.concurrent.atomic.AtomicReference
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/**
 * The recorder's link to the user's friends, while a day is being recorded.
 *
 *  - Sends this phone's position to each group the user shares it with, at
 *    most every [SEND_EVERY_MS], from the recorder's own fixes (no extra GPS
 *    use), and removes it when recording stops.
 *  - Follows each group's new messages and shows a notification for any
 *    from someone else, unless the app is on screen (the page shows those).
 *
 * Picks up changes to the groups and sharing choices (made on the Friends
 * screen) within a minute. All network work happens on its own threads, so
 * it can never hold up the recording.
 */
class FriendsLink(private val ctx: Context) {

    private val io = Executors.newSingleThreadScheduledExecutor { r -> Thread(r, "ski-tracker-friends").apply { isDaemon = true } }
    /** Group id to the thread following its messages; touched only on the [io] thread. */
    private val followers = HashMap<String, Follower>()

    private class Follower(val thread: Thread, val conn: AtomicReference<HttpURLConnection?>) {
        @Volatile var stopped = false
        fun end() {
            stopped = true
            thread.interrupt()
            try { conn.get()?.disconnect() } catch (e: Exception) { /* already closed */ }
        }
    }
    @Volatile private var running = true
    @Volatile private var lastFix: DoubleArray? = null   // lat, lon, alt (NaN if none)
    @Volatile private var lastFixAt = 0L                 // SystemClock.elapsedRealtime() of lastFix
    private var lastSentMs = 0L
    private var uid: String? = null
    private var shared = setOf<String>()

    fun start() {
        if (!Friends.configured(ctx)) return
        channel()
        io.scheduleWithFixedDelay({ safely("refresh") { refresh() } }, 0, 60, TimeUnit.SECONDS)
        io.scheduleWithFixedDelay({ safely("send") { sendPosition() } }, 5, 5, TimeUnit.SECONDS)
    }

    /** A new fix from the recorder (any thread). */
    fun onFix(lat: Double, lon: Double, alt: Double?) {
        lastFix = doubleArrayOf(lat, lon, alt ?: Double.NaN)
        lastFixAt = SystemClock.elapsedRealtime()
    }

    /** Stop following and take this phone's position off the shared map. */
    fun stop() {
        running = false
        io.execute {
            followers.values.forEach { it.end() }
            followers.clear()
            safely("remove position") { removePosition() }
        }
        io.shutdown()
        try {
            io.awaitTermination(8, TimeUnit.SECONDS)
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    /** Re-read the groups and sharing choices; start or stop following groups to match. */
    private fun refresh() {
        val state = Friends.readState(ctx)
        val groups = state.optJSONArray("groups") ?: return
        val ids = HashMap<String, String>()
        val sharing = HashSet<String>()
        for (i in 0 until groups.length()) {
            val g = groups.optJSONObject(i) ?: continue
            ids[g.getString("id")] = g.optString("name", "Group")
            if (g.optBoolean("share", false)) sharing.add(g.getString("id"))
        }
        // Groups where sharing was just turned off: take the position down there now.
        val a = Friends.auth(ctx, false) ?: return
        uid = a.uid
        (shared - sharing).forEach { gid -> Friends.request(ctx, "DELETE", "/groups/$gid/pos/${a.uid}", a) }
        shared = sharing
        followers.keys.filter { it !in ids }.forEach { followers.remove(it)?.end() }
        ids.forEach { (gid, name) -> if (gid !in followers) followers[gid] = followMessages(gid, name) }
    }

    private fun sendPosition() {
        val fix = lastFix ?: return
        if (shared.isEmpty() || System.currentTimeMillis() - lastSentMs < SEND_EVERY_MS) return
        // No fix for a while (in a building, say): send nothing, so friends
        // see the last real position ageing rather than a stale one marked new.
        if (SystemClock.elapsedRealtime() - lastFixAt > FIX_STALE_MS) return
        val a = Friends.auth(ctx, false) ?: return
        val body = JSONObject().put("lat", fix[0]).put("lon", fix[1]).put("t", Friends.serverTime())
        if (!fix[2].isNaN()) body.put("alt", Math.round(fix[2] * 10) / 10.0)
        shared.forEach { gid ->
            val (code, text) = Friends.request(ctx, "PUT", "/groups/$gid/pos/${a.uid}", a, body.toString())
            if (code != 200) Log.w(TAG, "Position not sent to a group: $code ${text.take(120)}")
        }
        lastSentMs = System.currentTimeMillis()
    }

    private fun removePosition() {
        val a = Friends.auth(ctx, false) ?: return
        shared.forEach { gid -> Friends.request(ctx, "DELETE", "/groups/$gid/pos/${a.uid}", a) }
    }

    /**
     * Follow one group's messages from now on, on a thread of its own.
     *
     * The first answer from the database lists the messages already there
     * (since this recording started); those are noted, not announced. After
     * a dropped connection the database sends that list again, and anything
     * in it not seen before arrived during the gap and is announced then.
     */
    private fun followMessages(gid: String, groupName: String): Follower {
        val since = System.currentTimeMillis()
        val conn = AtomicReference<HttpURLConnection?>(null)
        val seen = HashSet<String>()
        var first = true
        lateinit var me: Follower
        val t = Thread({
            Friends.follow(ctx, "/groups/$gid/msgs", { "&orderBy=%22t%22&startAt=$since" }, { running && !me.stopped }, conn) { kind, path, data ->
                if (kind != "put") return@follow
                try {
                    if (path == "/") {
                        val all = if (data == "null") JSONObject() else JSONObject(data)
                        all.keys().forEach { id ->
                            if (seen.add(id) && !first) announce(gid, groupName, all.optJSONObject(id))
                        }
                        first = false
                    } else {
                        val id = path.trim('/').substringBefore('/')
                        if (id.isNotEmpty() && seen.add(id) && data != "null") announce(gid, groupName, JSONObject(data))
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "Unreadable message", e)
                }
            }
        }, "ski-tracker-friends-msgs")
        t.isDaemon = true
        me = Follower(t, conn)
        t.start()
        return me
    }

    /** Notify about one message, unless it is this phone's own. */
    private fun announce(gid: String, groupName: String, m: JSONObject?) {
        if (m == null || m.optString("from") == uid) return
        notify(gid, groupName, m.optString("name", "A friend"), m.optString("text"))
    }

    /** A notification for a friend's message, unless the app is on screen. */
    private fun notify(gid: String, groupName: String, from: String, text: String) {
        if (appOnScreen()) return
        val open = PendingIntent.getActivity(
            ctx, gid.hashCode(),
            Intent(ctx, MainActivity::class.java).putExtra("open", "friends").putExtra("group", gid)
                .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )
        val n = Notification.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_stat_track)
            .setContentTitle(from + " · " + groupName)
            .setContentText(text)
            .setStyle(Notification.BigTextStyle().bigText(text))
            .setContentIntent(open)
            .setAutoCancel(true)
            .setCategory(Notification.CATEGORY_MESSAGE)
            .build()
        try {
            (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify("friends", gid.hashCode(), n)
        } catch (e: SecurityException) {
            Log.w(TAG, "Notifications are off for this app")
        }
    }

    /** Whether the screen's process is in the foreground (the recorder runs in another). */
    private fun appOnScreen(): Boolean {
        val am = ctx.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        return am.runningAppProcesses?.any {
            it.processName == ctx.packageName && it.importance == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND
        } == true
    }

    private fun channel() {
        (ctx.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).createNotificationChannel(
            NotificationChannel(CHANNEL_ID, ctx.getString(R.string.channel_friends), NotificationManager.IMPORTANCE_HIGH).apply {
                description = ctx.getString(R.string.channel_friends_description)
            }
        )
    }

    private inline fun safely(what: String, block: () -> Unit) {
        if (!running && what != "remove position") return
        try {
            block()
        } catch (e: Exception) {
            Log.w(TAG, "Friends $what failed: ${e.message}")
        }
    }

    companion object {
        private const val TAG = "SkiTracker"
        const val CHANNEL_ID = "friends"
        /** How often the position goes out while sharing. */
        const val SEND_EVERY_MS = 15_000L
        /** A fix older than this is not sent. */
        private const val FIX_STALE_MS = 60_000L
    }
}
