package io.github.jsimmo45.skitracker

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.RandomAccessFile

/**
 * Where recorded and imported days live on disk.
 *
 * Each day is two files in the app's private storage:
 *
 *     files/tracks/<id>.csv    the fix log, one GPS fix per line, append-only
 *     files/tracks/<id>.json   metadata: name, place, time zone, cached summary
 *
 * Plain files were chosen over a database on purpose. The recorder only ever
 * appends a line, so a crash or a dead battery can cost at most the last
 * second of a day, and the log can be exported or inspected as it is.
 *
 * Track ids arrive from the web page as strings, so every id is checked
 * against [ID_PATTERN] before it is turned into a file name.
 */
class TrackStore(context: Context) {

    private val dir: File = File(context.filesDir, "tracks").apply { mkdirs() }

    /** The fix log for a track. Throws if the id is not a safe file name. */
    fun csvFile(id: String): File = File(dir, checked(id) + ".csv")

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
        val files = dir.listFiles() ?: return out
        for (csv in files) {
            if (!csv.name.endsWith(".csv")) continue
            val id = csv.name.removeSuffix(".csv")
            if (!ID_PATTERN.matches(id)) continue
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
    fun readCsv(id: String): String {
        val f = csvFile(id)
        return if (f.exists()) f.readText(Charsets.US_ASCII) else ""
    }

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
        val file = csvFile(id)
        if (file.exists()) return ""
        file.writeText(csv, Charsets.US_ASCII)
        writeMeta(id, meta.toString())
        return id
    }

    /** Remove a track's files. */
    fun delete(id: String) {
        csvFile(id).delete()
        metaFile(id).delete()
    }

    companion object {
        private const val TAG = "SkiTracker"
        private const val NEWLINE = '\n'.code.toByte()
        private const val MAX_TAIL_BYTES = 16L * 1024 * 1024

        /** Ids become file names, so only a conservative character set is allowed. */
        val ID_PATTERN = Regex("[A-Za-z0-9_-]{1,64}")

        /** First line of every fix log the app records. The parser skips lines starting with '#'. */
        const val CSV_HEADER = "#skitracker v1 t,lat,lon,alt,brg,spd,hacc,vacc,sacc,pres,msl"
    }
}
