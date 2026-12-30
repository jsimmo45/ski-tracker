package io.github.jsimmo45.skitracker

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.io.RandomAccessFile
import java.util.Calendar
import java.util.TimeZone
import java.util.zip.CRC32
import java.util.zip.CheckedInputStream
import java.util.zip.GZIPInputStream
import java.util.zip.GZIPOutputStream

/**
 * Where recorded and imported days live on disk.
 *
 * Each day is two files in the app's private storage:
 *
 *     files/tracks/<id>.csv      the fix log, one GPS fix per line, append-only
 *     files/tracks/<id>.csv.gz   the same log, compressed, once the day is over
 *     files/tracks/<id>.json     metadata: name, place, time zone, cached summary
 *
 * and optionally extra data the page keeps with a day, such as the trail
 * map used to rate its runs:
 *
 *     no_backup/extras/<id>.<name>.json
 *
 * Plain files were chosen over a database on purpose. The recorder only ever
 * appends a line, so a crash or a dead battery can cost at most the last
 * second of a day, and the log can be exported or inspected as it is.
 *
 * A day's log is compressed (to about an eighth of its size) once it has
 * not been touched for a day; see [maintain]. Android's own cloud backup
 * holds 25 MB per app and backs up nothing at all once an app is over that,
 * so the difference is between about a dozen recorded days and a hundred.
 * For the same reason the extra data, which can be downloaded again, is
 * kept in a folder Android's backup leaves out. [Backup] writes everything,
 * extras included, to a file the user keeps.
 *
 * Track ids arrive from the web page as strings, so every id is checked
 * against [ID_PATTERN] before it is turned into a file name.
 *
 * @param dir where logs and metadata go
 * @param extras where extra data goes
 */
class TrackStore(private val dir: File, private val extras: File) {

    constructor(context: Context) : this(File(context.filesDir, "tracks"), File(context.noBackupFilesDir, "extras"))

    init {
        dir.mkdirs()
        extras.mkdirs()
    }

    /** Guards a log's change from plain to compressed against a reader in the same process. */
    private val lock = Any()

    /** The plain fix log for a track: the one the recorder appends to. Throws if the id is not a safe file name. */
    fun csvFile(id: String): File = File(dir, checked(id) + ".csv")

    /** The compressed fix log for a track, which replaces the plain one once the day is over. */
    private fun gzFile(id: String): File = File(dir, checked(id) + ".csv.gz")

    /** Whether a track with this id is stored, in either form. */
    fun exists(id: String): Boolean = csvFile(id).exists() || gzFile(id).exists()

    /** The ids of every stored track. */
    fun ids(): Set<String> {
        val out = LinkedHashSet<String>()
        for (f in dir.listFiles() ?: return out) {
            val id = when {
                f.name.endsWith(".csv") -> f.name.removeSuffix(".csv")
                f.name.endsWith(".csv.gz") -> f.name.removeSuffix(".csv.gz")
                else -> continue
            }
            if (ID_PATTERN.matches(id)) out.add(id)
        }
        return out
    }

    /** The metadata file for a track. Throws if the id is not a safe file name. */
    fun metaFile(id: String): File = File(dir, checked(id) + ".json")

    private fun checked(id: String): String {
        require(ID_PATTERN.matches(id)) { "Invalid track id" }
        return id
    }

    /**
     * Metadata for every stored track, in no particular order.
     *
     * A fix log with no readable metadata (the app was killed between
     * creating the two files, or the JSON was damaged) still gets an entry,
     * so a recording is never hidden by a metadata problem.
     */
    fun list(): JSONArray {
        val out = JSONArray()
        for (id in ids()) {
            var meta: JSONObject? = null
            val metaFile = File(dir, "$id.json")
            if (metaFile.exists()) {
                try {
                    meta = JSONObject(metaFile.readText())
                } catch (e: Exception) {
                    android.util.Log.w(TAG, "Unreadable metadata for $id", e)
                }
            }
            if (meta == null) {
                meta = JSONObject().put("name", "").put("note", "").put("source", "recorded")
                id.substringAfter('-', "").toLongOrNull()?.let { meta.put("startMs", it * 1000) }
            }
            meta.put("id", id)
            out.put(meta)
        }
        return out
    }

    /** The whole fix log as text, or an empty string if the track does not exist. */
    fun readCsv(id: String): String = synchronized(lock) {
        openCsv(id)?.use { it.readBytes().toString(Charsets.US_ASCII) } ?: ""
    }

    /**
     * The fix log as a stream of plain text, whichever form it is stored in,
     * or null if the track does not exist. The plain file wins if both are
     * there: that only happens if the app died half-way through swapping
     * one for the other, when the plain one is the original.
     */
    fun openCsv(id: String): InputStream? {
        val plain = csvFile(id)
        if (plain.exists()) return plain.inputStream()
        val gz = gzFile(id)
        return if (gz.exists()) GZIPInputStream(gz.inputStream()) else null
    }

    /** The stored metadata text for a track, or null if it has none. */
    fun metaText(id: String): String? = metaFile(id).takeIf { it.exists() }?.readText()

    /**
     * The part of a fix log after byte offset [from], cut at the last complete
     * line. The live screen calls this every few seconds while recording, so
     * it only ever parses fixes it has not seen yet. Returns {text, next},
     * where next is the offset to pass on the following call.
     */
    fun readTail(id: String, from: Long): JSONObject {
        val f = csvFile(id)
        val out = JSONObject()
        if (!f.exists()) return out.put("text", "").put("next", 0)
        val length = f.length()
        val start = from.coerceIn(0L, length)
        val size = (length - start).coerceAtMost(MAX_TAIL_BYTES).toInt()
        val buf = ByteArray(size)
        RandomAccessFile(f, "r").use { raf ->
            raf.seek(start)
            raf.readFully(buf)
        }
        // The recorder may be part-way through a line; hand back whole lines only.
        var end = size
        while (end > 0 && buf[end - 1] != NEWLINE) end--
        return out.put("text", String(buf, 0, end, Charsets.US_ASCII)).put("next", start + end)
    }

    /**
     * Replace a track's metadata. Written to a temporary file and renamed
     * into place so a crash cannot leave a half-written file behind.
     */
    fun writeMeta(id: String, json: String) {
        JSONObject(json) // reject anything that is not a JSON object
        val target = metaFile(id)
        val tmp = File(dir, "$id.json.tmp")
        tmp.writeText(json)
        if (!tmp.renameTo(target)) {
            target.writeText(json)
            tmp.delete()
        }
    }

    /**
     * Store an imported track. Returns its id, or an empty string if a track
     * with that id is already present (importing the same file twice is a
     * no-op, not a duplicate).
     */
    fun create(metaJson: String, csv: String): String {
        val meta = JSONObject(metaJson)
        val id = meta.getString("id")
        if (exists(id)) return ""
        // An imported day is never added to, so it is stored compressed from the start.
        writeCompressed(id, ByteArrayInputStream(csv.toByteArray(Charsets.US_ASCII)))
        writeMeta(id, meta.toString())
        return id
    }

    /**
     * Store a day from a backup: its log (plain text, from [csv]), its
     * metadata if the backup had any, and its extra data. Returns false,
     * storing nothing, if a track with that id is already present.
     */
    fun adopt(id: String, csv: InputStream, metaJson: String?, extra: Map<String, String>): Boolean {
        if (exists(id)) return false
        writeCompressed(id, csv)
        if (metaJson != null) {
            try {
                writeMeta(id, JSONObject(metaJson).put("id", id).toString())
            } catch (e: Exception) {
                // No readable metadata: list() makes do without, and the page works the day out again.
                android.util.Log.w(TAG, "Backup had unreadable metadata for $id")
            }
        }
        for ((name, text) in extra) {
            try {
                writeAux(id, name, text)
            } catch (e: Exception) {
                android.util.Log.w(TAG, "Backup had unusable extra data ($name) for $id")
            }
        }
        return true
    }

    /** Write a compressed log from plain text, aside and then renamed into place. */
    private fun writeCompressed(id: String, plainText: InputStream) {
        val target = gzFile(id)
        val tmp = File(dir, target.name + ".tmp")
        try {
            GZIPOutputStream(FileOutputStream(tmp)).use { out -> plainText.copyTo(out) }
            if (!tmp.renameTo(target)) throw java.io.IOException("Could not store the day")
        } finally {
            tmp.delete()
        }
    }

    /** Remove a track's files, extra data included. */
    fun delete(id: String) {
        synchronized(lock) {
            csvFile(id).delete()
            gzFile(id).delete()
            metaFile(id).delete()
            auxNames(id).forEach { auxFile(id, it).delete() }
        }
    }

    /** An extra data file kept with a track. Throws if the id or name is not safe. */
    private fun auxFile(id: String, name: String): File {
        require(AUX_PATTERN.matches(name)) { "Invalid data name" }
        return File(extras, checked(id) + "." + name + ".json")
    }

    /** The names of the extra data kept with a track. */
    fun auxNames(id: String): List<String> {
        val prefix = checked(id) + "."
        return (extras.listFiles() ?: emptyArray()).mapNotNull { f ->
            if (!f.name.startsWith(prefix) || !f.name.endsWith(".json")) return@mapNotNull null
            f.name.removePrefix(prefix).removeSuffix(".json").takeIf { AUX_PATTERN.matches(it) }
        }
    }

    /** Extra data kept with a track, or an empty string if there is none. */
    fun readAux(id: String, name: String): String {
        val f = auxFile(id, name)
        return if (f.exists()) f.readText() else ""
    }

    /**
     * Keep extra data with a track, replacing any earlier copy. Only for days
     * that exist, and only up to [MAX_AUX_BYTES]. Written aside and renamed
     * into place, like the metadata.
     */
    fun writeAux(id: String, name: String, text: String) {
        val target = auxFile(id, name)
        require(exists(id)) { "No such track" }
        require(text.length <= MAX_AUX_BYTES) { "Data too large" }
        val tmp = File(extras, target.name + ".tmp")
        tmp.writeText(text)
        if (!tmp.renameTo(target)) {
            target.writeText(text)
            tmp.delete()
        }
    }

    // ------------------------------------------------------------------ upkeep

    /**
     * Make sure a track's log is in its plain, appendable form, for the
     * recorder to carry on with it. A no-op for a day that is already plain
     * or does not exist.
     */
    fun ensurePlain(id: String) {
        synchronized(lock) {
            val plain = csvFile(id)
            val gz = gzFile(id)
            if (plain.exists() || !gz.exists()) return
            val tmp = File(dir, plain.name + ".tmp")
            try {
                GZIPInputStream(gz.inputStream()).use { input -> tmp.outputStream().use { input.copyTo(it) } }
                if (!tmp.renameTo(plain)) throw java.io.IOException("Could not reopen the day")
                gz.delete()
            } finally {
                tmp.delete()
            }
        }
    }

    /**
     * Housekeeping, run in the background when the app opens:
     *
     *  - compress the log of every day that is over: not [recording], and
     *    not written to for [idleMs] (a day can be carried on after lunch,
     *    so today's is left alone);
     *  - move extra data stored by earlier versions next to the logs into
     *    the folder Android's backup leaves out;
     *  - clear away files left half-written by a crash.
     *
     * A log is only replaced by its compressed copy after that copy has
     * been read back and found identical, and only if the log did not
     * change in the meantime.
     *
     * @return how many logs were compressed
     */
    fun maintain(recording: String?, idleMs: Long = COMPRESS_AFTER_MS): Int {
        val now = System.currentTimeMillis()
        var done = 0
        for (f in dir.listFiles() ?: return 0) {
            try {
                when {
                    // Left behind by a crash; anything recent may be in use.
                    f.name.endsWith(".tmp") -> if (now - f.lastModified() > STALE_TMP_MS) f.delete()
                    f.name.endsWith(".csv") -> {
                        val id = f.name.removeSuffix(".csv")
                        if (ID_PATTERN.matches(id) && id != recording && now - f.lastModified() >= idleMs && compress(id)) done++
                    }
                    f.name.endsWith(".json") -> {
                        // "<id>.<name>.json" next to the logs: extra data from an earlier version.
                        val stem = f.name.removeSuffix(".json")
                        val id = stem.substringBeforeLast('.', "")
                        val name = stem.substringAfterLast('.')
                        if (id.isNotEmpty() && ID_PATTERN.matches(id) && AUX_PATTERN.matches(name)) {
                            val target = auxFile(id, name)
                            if (target.exists() || !f.renameTo(target)) {
                                if (!target.exists()) f.copyTo(target)
                                f.delete()
                            }
                        }
                    }
                }
            } catch (e: Exception) {
                android.util.Log.w(TAG, "Housekeeping skipped ${f.name}: ${e.message}")
            }
        }
        return done
    }

    /** Replace a plain log with a checked compressed copy. False if it was left as it is. */
    private fun compress(id: String): Boolean {
        val plain = csvFile(id)
        val gz = gzFile(id)
        val tmp = File(dir, gz.name + ".tmp")
        val length = plain.length()
        val modified = plain.lastModified()
        try {
            val written = CRC32()
            GZIPOutputStream(FileOutputStream(tmp)).use { out ->
                CheckedInputStream(plain.inputStream(), written).use { it.copyTo(out) }
            }
            val readBack = CRC32()
            var bytes = 0L
            CheckedInputStream(GZIPInputStream(tmp.inputStream()), readBack).use { input ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n < 0) break
                    bytes += n
                }
            }
            if (bytes != length || readBack.value != written.value) {
                android.util.Log.w(TAG, "Compressed copy of $id did not match; keeping the original")
                return false
            }
            synchronized(lock) {
                // Written to while it was being compressed (a recording carried on): leave it.
                if (plain.length() != length || plain.lastModified() != modified) return false
                if (!tmp.renameTo(gz)) return false
                plain.delete()
            }
            return true
        } finally {
            tmp.delete()
        }
    }

    /**
     * The recorded day that started on the same calendar day as [timeMs], in
     * the phone's current time zone, or null. Used to carry on with that day
     * when recording starts again (after lunch, say). The latest one wins if
     * there are several.
     */
    fun recordedDayOf(timeMs: Long): String? {
        val zone = TimeZone.getDefault()
        fun dayOf(ms: Long): Long {
            val c = Calendar.getInstance(zone).apply { timeInMillis = ms }
            return c.get(Calendar.YEAR) * 1000L + c.get(Calendar.DAY_OF_YEAR)
        }
        val today = dayOf(timeMs)
        var best: String? = null
        var bestStart = Long.MIN_VALUE
        val all = list()
        for (i in 0 until all.length()) {
            val m = all.getJSONObject(i)
            if (m.optString("source") != "recorded") continue
            val start = m.optLong("startMs", 0L)
            if (start <= 0L || start > timeMs || dayOf(start) != today) continue
            if (start > bestStart) {
                bestStart = start
                best = m.getString("id")
            }
        }
        return best
    }

    companion object {
        private const val TAG = "SkiTracker"
        private const val NEWLINE = '\n'.code.toByte()
        private const val MAX_TAIL_BYTES = 16L * 1024 * 1024

        /** Ids become file names, so only a conservative character set is allowed. */
        val ID_PATTERN = Regex("[A-Za-z0-9_-]{1,64}")

        /** Names of extra data files: lower-case letters only, so they cannot clash with ids or each other. */
        val AUX_PATTERN = Regex("[a-z]{1,16}")

        /** A day's log is compressed once it has not been written to for this long. */
        const val COMPRESS_AFTER_MS = 24L * 60 * 60 * 1000

        /** A half-written file older than this was left by a crash. */
        private const val STALE_TMP_MS = 60L * 60 * 1000

        /** Largest extra data file the page may store with a day (characters). */
        private const val MAX_AUX_BYTES = 8 * 1024 * 1024

        /** First line of every fix log the app records. The parser skips lines starting with '#'. */
        const val CSV_HEADER = "#skitracker v1 t,lat,lon,alt,brg,spd,hacc,vacc,sacc,pres,msl"
    }
}
