package io.github.jsimmo45.skitracker

import android.content.Context
import android.util.Log
import java.io.File

/**
 * A small store for things the page downloaded and can download again: the
 * trail maps of the areas where friends are.
 *
 * Kept in the folder Android's backup leaves out, since losing it costs
 * nothing but a download, and limited in number and size so it cannot grow
 * without bound: writing a new entry beyond [MAX_ENTRIES] removes the one
 * least recently written.
 *
 * Names arrive from the web page, so each is checked against [NAME] before
 * it becomes a file name.
 */
class PageCache(context: Context) {

    private val dir = File(context.noBackupFilesDir, "page-cache").apply { mkdirs() }

    private fun file(name: String): File {
        require(NAME.matches(name)) { "Invalid cache name" }
        return File(dir, "$name.json")
    }

    /** The stored text, or an empty string if there is none. */
    fun read(name: String): String {
        val f = file(name)
        return if (f.exists()) f.readText() else ""
    }

    /** Store [text] under [name], replacing any earlier copy; an empty text removes it. */
    fun write(name: String, text: String) {
        val target = file(name)
        if (text.isEmpty()) {
            target.delete()
            return
        }
        require(text.length <= MAX_CHARS) { "Too large to cache" }
        val tmp = File(dir, target.name + ".tmp")
        tmp.writeText(text)
        if (!tmp.renameTo(target)) {
            target.writeText(text)
            tmp.delete()
        }
        val files = (dir.listFiles() ?: return).filter { it.name.endsWith(".json") }.sortedByDescending { it.lastModified() }
        files.drop(MAX_ENTRIES).forEach {
            if (!it.delete()) Log.w(TAG, "Could not trim the page cache")
        }
    }

    companion object {
        private const val TAG = "SkiTracker"
        val NAME = Regex("[a-z0-9-]{1,32}")
        private const val MAX_ENTRIES = 12
        private const val MAX_CHARS = 4 * 1024 * 1024
    }
}
