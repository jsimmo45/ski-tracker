package io.github.jsimmo45.skitracker

import android.util.Log
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream

/**
 * One file holding every day, for the user to keep: to move to a new phone,
 * or against losing this one.
 *
 * A backup is an ordinary zip:
 *
 *     manifest.json            {"app": "ski-tracker", "format": 1, "days": n, ...}
 *     days/<id>.csv            a day's fix log, as plain text
 *     days/<id>.json           its metadata (name, note, time zone, summary)
 *     days/<id>.<name>.json    extra data kept with it (the trail map)
 *
 * so the logs can be read by anything, with or without this app.
 *
 * Restoring adds the days a phone does not have and leaves the ones it has
 * alone, so restoring the same backup twice, or a backup over newer days, is
 * harmless. A backup is a file someone picked, so nothing in it is trusted:
 * only entries with exactly the names above are read, and each is limited
 * in size.
 */
object Backup {

    private const val TAG = "SkiTracker"
    private const val APP = "ski-tracker"
    private const val FORMAT = 1
    private const val MANIFEST = "manifest.json"

    /** Largest log (plain text) and largest metadata or extra file accepted from a backup. */
    private const val MAX_CSV_BYTES = 128L * 1024 * 1024
    private const val MAX_JSON_BYTES = 8L * 1024 * 1024

    private val id = TrackStore.ID_PATTERN.pattern
    private val CSV = Regex("days/($id)\\.csv")
    private val META = Regex("days/($id)\\.json")
    private val EXTRA = Regex("days/($id)\\.(${TrackStore.AUX_PATTERN.pattern})\\.json")

    /** The file is not one of this app's backups. */
    class NotABackup : IOException("That file is not a Ski Tracker backup.")

    /** What a restore did: days added, days already on the phone, days that could not be read. */
    data class Restored(val added: Int, val present: Int, val damaged: Int)

    /**
     * Write every stored day to [out] as a zip, and close it.
     *
     * @return how many days were written
     */
    fun write(store: TrackStore, out: OutputStream, appVersion: String): Int {
        val ids = store.ids().sorted()
        return ZipOutputStream(out.buffered()).use { zip ->
            zip.putNextEntry(ZipEntry(MANIFEST))
            zip.write(
                JSONObject().put("app", APP).put("format", FORMAT).put("days", ids.size)
                    .put("created", System.currentTimeMillis()).put("version", appVersion)
                    .toString().toByteArray()
            )
            zip.closeEntry()
            var written = 0
            for (id in ids) {
                // A day deleted while the backup runs simply is not in it.
                val csv = store.openCsv(id) ?: continue
                zip.putNextEntry(ZipEntry("days/$id.csv"))
                csv.use { it.copyTo(zip) }
                zip.closeEntry()
                store.metaText(id)?.let { text ->
                    zip.putNextEntry(ZipEntry("days/$id.json"))
                    zip.write(text.toByteArray())
                    zip.closeEntry()
                }
                for (name in store.auxNames(id)) {
                    val text = store.readAux(id, name)
                    if (text.isEmpty()) continue
                    zip.putNextEntry(ZipEntry("days/$id.$name.json"))
                    zip.write(text.toByteArray())
                    zip.closeEntry()
                }
                written++
            }
            written
        }
    }

    /**
     * Add the days in a backup that [store] does not have.
     *
     * The backup is unpacked into [scratch] (an empty folder made for it,
     * removed again afterwards) before anything is stored, because a day's
     * log, metadata and extra data can come in any order.
     *
     * @throws NotABackup if the file does not start with this app's manifest
     * @throws IOException if it cannot be read
     */
    fun restore(store: TrackStore, input: InputStream, scratch: File): Restored {
        scratch.deleteRecursively()
        if (!scratch.mkdirs()) throw IOException("No room to unpack the backup")
        try {
            val days = LinkedHashSet<String>()
            ZipInputStream(input.buffered()).use { zip ->
                val first = zip.nextEntry
                if (first == null || first.name != MANIFEST) throw NotABackup()
                val manifest = try {
                    JSONObject(String(readLimited(zip, MAX_JSON_BYTES)))
                } catch (e: Exception) {
                    throw NotABackup()
                }
                if (manifest.optString("app") != APP) throw NotABackup()
                if (manifest.optInt("format", 0) > FORMAT) throw IOException("This backup was made by a newer version of the app. Update the app, then restore it.")
                while (true) {
                    val entry = zip.nextEntry ?: break
                    if (entry.isDirectory) continue
                    // Names are matched whole, so nothing with a path in it gets through.
                    val csv = CSV.matchEntire(entry.name)
                    val json = META.matchEntire(entry.name) ?: EXTRA.matchEntire(entry.name)
                    when {
                        csv != null -> {
                            copyLimited(zip, File(scratch, csv.groupValues[1] + ".csv"), MAX_CSV_BYTES)
                            days.add(csv.groupValues[1])
                        }
                        json != null -> copyLimited(zip, File(scratch, entry.name.removePrefix("days/")), MAX_JSON_BYTES)
                        else -> Log.i(TAG, "Backup: ignoring ${entry.name.take(80)}")
                    }
                }
            }
            var added = 0
            var present = 0
            var damaged = 0
            for (id in days) {
                try {
                    val csv = File(scratch, "$id.csv")
                    if (store.exists(id)) {
                        present++
                        continue
                    }
                    if (csv.length() == 0L) {
                        damaged++
                        continue
                    }
                    val meta = File(scratch, "$id.json").takeIf { it.exists() }?.readText()
                    val extra = HashMap<String, String>()
                    val wanted = Regex(Regex.escape(id) + "\\.(" + TrackStore.AUX_PATTERN.pattern + ")\\.json")
                    for (f in scratch.listFiles() ?: emptyArray()) {
                        val m = wanted.matchEntire(f.name) ?: continue
                        extra[m.groupValues[1]] = f.readText()
                    }
                    if (csv.inputStream().use { store.adopt(id, it, meta, extra) }) added++ else present++
                } catch (e: Exception) {
                    Log.w(TAG, "Backup: could not restore $id: ${e.message}")
                    damaged++
                }
            }
            return Restored(added, present, damaged)
        } finally {
            scratch.deleteRecursively()
        }
    }

    /** Read the rest of the current zip entry, refusing more than [limit] bytes. */
    private fun readLimited(zip: ZipInputStream, limit: Long): ByteArray {
        val out = java.io.ByteArrayOutputStream()
        pump(zip, out, limit)
        return out.toByteArray()
    }

    /** Copy the current zip entry to [target], refusing more than [limit] bytes. */
    private fun copyLimited(zip: ZipInputStream, target: File, limit: Long) {
        try {
            target.outputStream().use { pump(zip, it, limit) }
        } catch (e: IOException) {
            target.delete()
            throw e
        }
    }

    private fun pump(input: InputStream, out: OutputStream, limit: Long) {
        val buf = ByteArray(64 * 1024)
        var total = 0L
        while (true) {
            val n = input.read(buf)
            if (n < 0) break
            total += n
            if (total > limit) throw IOException("The backup holds a file that is too large to be a ski day.")
            out.write(buf, 0, n)
        }
    }

    /**
     * Test hook: back up [store] to a file, restore that into an empty
     * store beside it, and check every day's log came back identical. Logs
     * "backup selftest PASS" or the first thing that differed.
     */
    fun selfTest(store: TrackStore, work: File, appVersion: String) {
        work.deleteRecursively()
        work.mkdirs()
        try {
            val zip = File(work, "backup.zip")
            val wrote = zip.outputStream().use { write(store, it, appVersion) }
            val copy = TrackStore(File(work, "tracks"), File(work, "extras"))
            val got = zip.inputStream().use { restore(copy, it, File(work, "unpack")) }
            if (got.added != wrote || got.damaged != 0) throw IllegalStateException("wrote $wrote days, restored ${got.added} (${got.damaged} damaged)")
            for (id in store.ids()) {
                if (store.readCsv(id) != copy.readCsv(id)) throw IllegalStateException("the log of $id differs")
                if (store.metaText(id) != null && copy.metaText(id) == null) throw IllegalStateException("the metadata of $id is missing")
                if (store.auxNames(id).sorted() != copy.auxNames(id).sorted()) throw IllegalStateException("the extra data of $id differs")
            }
            // A second restore of the same file must add nothing.
            val again = zip.inputStream().use { restore(copy, it, File(work, "unpack")) }
            if (again.added != 0 || again.present != wrote) throw IllegalStateException("a second restore added ${again.added} days")
            // A zip that is not a backup must be refused.
            val other = File(work, "other.zip")
            ZipOutputStream(other.outputStream()).use { z ->
                z.putNextEntry(ZipEntry("../escape.csv"))
                z.write("x".toByteArray())
                z.closeEntry()
            }
            val refused = try {
                other.inputStream().use { restore(copy, it, File(work, "unpack")) }
                false
            } catch (e: NotABackup) {
                true
            }
            if (!refused) throw IllegalStateException("a file that is not a backup was accepted")
            // Entries that try to leave the folder are ignored, not followed.
            val sly = File(work, "sly.zip")
            ZipOutputStream(sly.outputStream()).use { z ->
                z.putNextEntry(ZipEntry(MANIFEST))
                z.write(JSONObject().put("app", APP).put("format", FORMAT).toString().toByteArray())
                z.closeEntry()
                for (name in listOf("days/../escape.csv", "../escape.json", "days/a/b.csv", "/escape.csv")) {
                    z.putNextEntry(ZipEntry(name))
                    z.write("x".toByteArray())
                    z.closeEntry()
                }
            }
            val slyResult = sly.inputStream().use { restore(copy, it, File(work, "unpack")) }
            if (slyResult.added != 0 || File(work, "escape.csv").exists() || File(work, "escape.json").exists()) {
                throw IllegalStateException("an entry with a path in its name was followed")
            }
            Log.i(TAG, "backup selftest PASS ($wrote days, ${zip.length()} bytes)")
        } catch (e: Exception) {
            Log.w(TAG, "backup selftest FAIL: ${e.message}")
        } finally {
            work.deleteRecursively()
        }
    }
}
