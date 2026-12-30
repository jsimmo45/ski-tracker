package io.github.jsimmo45.skitracker

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.SecureRandom

/**
 * Friends: the phone's side of sharing positions and messages with groups
 * of friends, through the app's Firebase Realtime Database.
 *
 * Plain HTTPS against Firebase's documented REST interfaces, so the app
 * needs no Google libraries:
 *  - each phone signs in anonymously (Identity Toolkit), once, and keeps its
 *    refresh token in the app's private storage;
 *  - reads and writes go to the database's REST interface with the sign-in
 *    token, and the database's rules (firebase/database.rules.json) decide
 *    what each phone may see and change;
 *  - streams use the REST interface's server-sent events.
 *
 * The database's address and the project's web API key are built into the
 * app from the repository's secrets (see app/build.gradle.kts). The API key
 * only says which project to sign in to; it is not a password, and the
 * rules are what protect the data.
 *
 * The list of groups the user is in, whether they share their position
 * with each, and their name live in files/friends.json, written by the
 * screen and read by the recorder (which runs in its own process).
 */
object Friends {

    private const val TAG = "SkiTracker"
    private const val STATE = "friends.json"
    private const val AUTH = "friends-auth.json"
    private const val TIMEOUT_MS = 20_000

    private val lock = Any()

    fun apiKey(ctx: Context): String = ctx.getString(R.string.firebase_api_key).trim()

    fun dbUrl(ctx: Context): String = ctx.getString(R.string.firebase_db_url).trim().trimEnd('/')

    /** Whether this build has a database to talk to. */
    fun configured(ctx: Context): Boolean = apiKey(ctx).isNotEmpty() && dbUrl(ctx).startsWith("https://")

    // ------------------------------------------------------------------ local state

    /** {name, groups: [{id, name, share}]}; empty when nothing is saved. Never throws. */
    fun readState(ctx: Context): JSONObject {
        return try {
            val f = File(ctx.filesDir, STATE)
            if (f.exists()) JSONObject(f.readText()) else JSONObject()
        } catch (e: Exception) {
            Log.w(TAG, "Unreadable friends state", e)
            JSONObject()
        }
    }

    /** Replace the saved state with a checked copy of [json] (as the page sends it). */
    fun writeState(ctx: Context, json: JSONObject) {
        val out = JSONObject().put("name", json.optString("name", "").take(30))
        val groups = JSONArray()
        val list = json.optJSONArray("groups") ?: JSONArray()
        for (i in 0 until minOf(list.length(), 20)) {
            val g = list.optJSONObject(i) ?: continue
            val id = g.optString("id", "")
            if (!CODE.matches(id)) continue
            groups.put(JSONObject().put("id", id).put("name", g.optString("name", "Group").take(40)).put("share", g.optBoolean("share", false)))
        }
        out.put("groups", groups)
        writeAtomically(File(ctx.filesDir, STATE), out.toString())
    }

    /** Group codes, as the rules accept them. */
    val CODE = Regex("[2-9A-HJ-NP-Z]{16}")

    // ------------------------------------------------------------------ sign-in

    /** A signed-in identity: [token] is good until [expiresAt] (ms since 1970). */
    data class Auth(val uid: String, val token: String, val refresh: String, val expiresAt: Long)

    /**
     * This phone's sign-in, with a token good for at least five more minutes.
     * Signs in for the first time if [allowSignUp] (the screen does; the
     * recorder only uses an identity that already exists). Blocking network
     * call: never on the main thread.
     */
    fun auth(ctx: Context, allowSignUp: Boolean): Auth? = synchronized(lock) {
        val file = File(ctx.filesDir, AUTH)
        var a: Auth? = try {
            if (file.exists()) JSONObject(file.readText()).let {
                Auth(it.getString("uid"), it.getString("token"), it.getString("refresh"), it.getLong("expiresAt"))
            } else null
        } catch (e: Exception) {
            Log.w(TAG, "Unreadable sign-in; signing in again", e)
            null
        }
        if (a == null) {
            if (!allowSignUp) return null
            a = signUp(ctx)
        } else if (a.expiresAt - System.currentTimeMillis() < 5 * 60_000) {
            a = refresh(ctx, a)
        }
        writeAtomically(
            file,
            JSONObject().put("uid", a.uid).put("token", a.token).put("refresh", a.refresh).put("expiresAt", a.expiresAt).toString()
        )
        a
    }

    /** A new anonymous identity. */
    fun signUp(ctx: Context): Auth {
        val res = post(
            "https://identitytoolkit.googleapis.com/v1/accounts:signUp?key=" + enc(apiKey(ctx)),
            "application/json", JSONObject().put("returnSecureToken", true).toString()
        )
        return Auth(
            res.getString("localId"), res.getString("idToken"), res.getString("refreshToken"),
            System.currentTimeMillis() + res.optString("expiresIn", "3600").toLong() * 1000
        )
    }

    private fun refresh(ctx: Context, a: Auth): Auth {
        val res = post(
            "https://securetoken.googleapis.com/v1/token?key=" + enc(apiKey(ctx)),
            "application/x-www-form-urlencoded", "grant_type=refresh_token&refresh_token=" + enc(a.refresh)
        )
        return Auth(
            res.optString("user_id", a.uid), res.getString("id_token"), res.optString("refresh_token", a.refresh),
            System.currentTimeMillis() + res.optString("expires_in", "3600").toLong() * 1000
        )
    }

    /** Remove an anonymous identity (used by the self-test to clean up after itself). */
    fun deleteAccount(ctx: Context, a: Auth) {
        post("https://identitytoolkit.googleapis.com/v1/accounts:delete?key=" + enc(apiKey(ctx)), "application/json",
            JSONObject().put("idToken", a.token).toString())
    }

    // ------------------------------------------------------------------ database

    /** The REST address of a database path, signed in as [a]. */
    fun url(ctx: Context, path: String, a: Auth, query: String = ""): String =
        dbUrl(ctx) + path + ".json?auth=" + enc(a.token) + query

    /** A database request; returns the HTTP status and body. Blocking. */
    fun request(ctx: Context, method: String, path: String, a: Auth, body: String? = null, query: String = ""): Pair<Int, String> {
        val conn = (URL(url(ctx, path, a, query)).openConnection() as HttpURLConnection).apply {
            requestMethod = if (method == "PATCH") "POST" else method
            if (method == "PATCH") setRequestProperty("X-HTTP-Method-Override", "PATCH")
            connectTimeout = TIMEOUT_MS
            readTimeout = TIMEOUT_MS
            setRequestProperty("Content-Type", "application/json")
            if (body != null) {
                doOutput = true
                outputStream.use { it.write(body.toByteArray()) }
            }
        }
        try {
            val code = conn.responseCode
            val text = (if (code >= 400) conn.errorStream else conn.inputStream)?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
            return code to text
        } finally {
            conn.disconnect()
        }
    }

    /** {".sv": "timestamp"}: the database fills in its own clock. */
    fun serverTime(): JSONObject = JSONObject().put(".sv", "timestamp")

    // ------------------------------------------------------------------ streaming

    /**
     * Follow a database path as server-sent events until [running] says
     * stop, calling [onEvent] with each "put" or "patch" (kind, path, data
     * as JSON text). Reconnects after errors with a growing pause, and with
     * a fresh token when the old one runs out. The open connection is kept
     * in [current], so another thread can end the stream at once by
     * disconnecting it. Blocking: run on its own thread.
     */
    fun follow(
        ctx: Context, path: String, query: () -> String, running: () -> Boolean,
        current: java.util.concurrent.atomic.AtomicReference<HttpURLConnection?>,
        onEvent: (String, String, String) -> Unit
    ) {
        var pause = 2_000L
        while (running()) {
            var conn: HttpURLConnection? = null
            try {
                val a = auth(ctx, false) ?: return
                conn = (URL(url(ctx, path, a, query())).openConnection() as HttpURLConnection).apply {
                    connectTimeout = TIMEOUT_MS
                    readTimeout = 90_000   // the server sends keep-alive events every 30 s
                    setRequestProperty("Accept", "text/event-stream")
                }
                // Held where the caller can reach it: disconnecting from
                // another thread is the only way to end a blocked read now.
                current.set(conn)
                if (!running()) return
                if (conn.responseCode != 200) throw java.io.IOException("Stream answered " + conn.responseCode)
                pause = 2_000L
                BufferedReader(InputStreamReader(conn.inputStream)).use { reader ->
                    var event = ""
                    while (running()) {
                        val line = reader.readLine() ?: break
                        when {
                            line.startsWith("event:") -> event = line.substring(6).trim()
                            line.startsWith("data:") -> {
                                val data = line.substring(5).trim()
                                when (event) {
                                    "put", "patch" -> try {
                                        val j = JSONObject(data)
                                        onEvent(event, j.optString("path", "/"), j.opt("data")?.toString() ?: "null")
                                    } catch (e: Exception) {
                                        Log.w(TAG, "Bad stream event", e)
                                    }
                                    "auth_revoked" -> break        // reconnect with a new token
                                    "cancel" -> return             // no longer allowed to read: stop
                                }
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                if (running()) Log.w(TAG, "Friends stream for $path dropped: ${e.message}")
            } finally {
                current.set(null)
                conn?.disconnect()
            }
            if (!running()) return
            try {
                Thread.sleep(pause)
            } catch (e: InterruptedException) {
                return
            }
            pause = minOf(pause * 2, 60_000L)
        }
    }

    /**
     * The sign-in service answered, but with an error: unlike a lost
     * connection, retrying will not help. [reason] is the service's own
     * code, such as ADMIN_ONLY_OPERATION (anonymous sign-in is turned off in
     * the Firebase project) or API_KEY_INVALID.
     */
    class ServiceError(val status: Int, body: String) : java.io.IOException("Sign-in service answered $status: ${body.take(200)}") {
        val reason: String = try {
            JSONObject(body).getJSONObject("error").optString("message", "")
        } catch (e: Exception) {
            ""
        }

        /** A sentence for the screen. */
        fun explain(): String = when {
            reason.startsWith("ADMIN_ONLY_OPERATION") -> "The Friends server has anonymous sign-in turned off (Firebase: Authentication > Sign-in method > Anonymous)."
            reason.contains("API_KEY") || reason.contains("API key") -> "This copy of the app has the wrong key for its Friends server."
            else -> "The Friends server refused to sign in" + (if (reason.isNotEmpty()) " ($reason)." else ".")
        }
    }

    // ------------------------------------------------------------------ helpers

    fun newCode(): String {
        val alphabet = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
        val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
        return String(CharArray(16) { alphabet[bytes[it].toInt() and 31] })
    }

    private fun enc(s: String): String = URLEncoder.encode(s, "UTF-8")

    private fun post(url: String, type: String, body: String): JSONObject {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = TIMEOUT_MS
            readTimeout = TIMEOUT_MS
            doOutput = true
            setRequestProperty("Content-Type", type)
        }
        try {
            conn.outputStream.use { it.write(body.toByteArray()) }
            val code = conn.responseCode
            val text = (if (code >= 400) conn.errorStream else conn.inputStream)?.use { it.readBytes().toString(Charsets.UTF_8) } ?: ""
            if (code !in 200..299) throw ServiceError(code, text)
            return if (text.isBlank()) JSONObject() else JSONObject(text)
        } finally {
            conn.disconnect()
        }
    }

    private fun writeAtomically(target: File, text: String) {
        val tmp = File(target.parentFile, target.name + ".tmp")
        tmp.writeText(text)
        if (!tmp.renameTo(target)) {
            target.writeText(text)
            tmp.delete()
        }
    }

    // ------------------------------------------------------------------ self-test

    /**
     * Test hook: check the database and its rules end to end with two
     * throwaway identities, and log "friends selftest PASS" or the first
     * step that failed. Leaves nothing behind. Only reachable from builds
     * with test hooks.
     */
    fun selfTest(ctx: Context) {
        var step = "sign in"
        var a: Auth? = null
        var b: Auth? = null
        val gid = newCode()
        val g = "/groups/$gid"
        fun expect(want: Int, got: Pair<Int, String>) {
            if (got.first != want) throw IllegalStateException("$step: wanted $want, got ${got.first} ${got.second.take(160)}")
        }
        try {
            a = signUp(ctx)
            b = signUp(ctx)
            step = "start a group"
            expect(200, request(ctx, "PUT", "$g/meta", a, JSONObject().put("name", "Self-test").put("createdBy", a.uid).put("created", serverTime()).toString()))
            expect(200, request(ctx, "PUT", "$g/members/${a.uid}", a, JSONObject().put("name", "A").put("joined", serverTime()).toString()))
            step = "outsider cannot read the group"
            val outsider = request(ctx, "GET", g, b)
            if (outsider.first == 200) throw IllegalStateException("$step: an outsider could read it")
            step = "outsider cannot post positions"
            if (request(ctx, "PUT", "$g/pos/${b.uid}", b, JSONObject().put("lat", 1).put("lon", 1).put("t", serverTime()).toString()).first == 200)
                throw IllegalStateException(step)
            step = "join with the code"
            expect(200, request(ctx, "PUT", "$g/members/${b.uid}", b, JSONObject().put("name", "B").put("joined", serverTime()).toString()))
            expect(200, request(ctx, "GET", "$g/meta", b))
            step = "share a position"
            expect(200, request(ctx, "PUT", "$g/pos/${a.uid}", a, JSONObject().put("lat", 44.1).put("lon", -110.7).put("alt", 2400).put("t", serverTime()).toString()))
            val pos = request(ctx, "GET", "$g/pos", b)
            expect(200, pos)
            if (!JSONObject(pos.second).has(a.uid)) throw IllegalStateException("$step: the friend cannot see it")
            step = "cannot write someone else's position"
            if (request(ctx, "PUT", "$g/pos/${a.uid}", b, JSONObject().put("lat", 0).put("lon", 0).put("t", serverTime()).toString()).first == 200)
                throw IllegalStateException(step)
            step = "send a message"
            expect(200, request(ctx, "POST", "$g/msgs", b, JSONObject().put("from", b.uid).put("name", "B").put("text", "Meet at the lift").put("t", serverTime()).toString()))
            step = "read the latest messages"
            val msgs = request(ctx, "GET", "$g/msgs", a, null, "&orderBy=%22t%22&limitToLast=5")
            expect(200, msgs)
            if (!msgs.second.contains("Meet at the lift")) throw IllegalStateException("$step: message missing")
            step = "cannot send as someone else"
            if (request(ctx, "POST", "$g/msgs", b, JSONObject().put("from", a.uid).put("name", "A").put("text", "x").put("t", serverTime()).toString()).first == 200)
                throw IllegalStateException(step)
            // Which rules are in place? The current ones refuse extra fields
            // and stale timestamps; the first version allowed both. For
            // information only: either set passes the checks above.
            try {
                val extra = request(ctx, "PUT", "$g/pos/${b.uid}", b, JSONObject().put("lat", 1).put("lon", 1).put("t", serverTime()).put("junk", "x").toString())
                val old = request(ctx, "PUT", "$g/pos/${b.uid}", b, JSONObject().put("lat", 1).put("lon", 1).put("t", 1000).toString())
                Log.i(TAG, "friends rules: " + if (extra.first != 200 && old.first != 200) "current" else "OUT OF DATE (publish firebase/database.rules.json)")
            } catch (e: Exception) {
                Log.i(TAG, "friends rules: could not tell (${e.message})")
            }
            step = "only the starter can delete the group"
            if (request(ctx, "DELETE", g, b).first == 200) throw IllegalStateException(step)
            expect(200, request(ctx, "DELETE", g, a))
            Log.i(TAG, "friends selftest PASS")
        } catch (e: Exception) {
            Log.w(TAG, "friends selftest FAIL at $step: ${e.message}")
            try { if (a != null) request(ctx, "DELETE", g, a) } catch (x: Exception) { /* best effort */ }
        } finally {
            try { if (a != null) deleteAccount(ctx, a) } catch (x: Exception) { /* best effort */ }
            try { if (b != null) deleteAccount(ctx, b) } catch (x: Exception) { /* best effort */ }
        }
    }
}
