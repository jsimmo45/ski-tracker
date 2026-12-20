package io.github.jsimmo45.skitracker

import android.content.ContentProvider
import android.content.ContentValues
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import java.io.File
import java.io.FileNotFoundException

/**
 * Hands files the app shares (a day's report) to the app the user shares
 * them with.
 *
 * Read-only, serves only files in the app's cache/shared folder, and is not
 * exported: another app can read a file only through the one-off grant that
 * comes with the share (see [MainActivity.shareFile]). Plays the part of
 * androidx's FileProvider, which this app does without.
 */
class ShareProvider : ContentProvider() {

    override fun onCreate(): Boolean = true

    /** The shared file a URI names, if it is a plain file name that exists. */
    private fun fileFor(uri: Uri): File? {
        val name = uri.lastPathSegment ?: return null
        if (!NAME.matches(name)) return null
        val ctx = context ?: return null
        return File(dir(ctx.cacheDir), name).takeIf { it.isFile }
    }

    override fun getType(uri: Uri): String {
        val name = uri.lastPathSegment ?: ""
        return when (name.substringAfterLast('.', "").lowercase()) {
            "png" -> "image/png"
            "jpg", "jpeg" -> "image/jpeg"
            "gpx" -> "application/gpx+xml"
            "kml" -> "application/vnd.google-earth.kml+xml"
            "csv" -> "text/csv"
            else -> "application/octet-stream"
        }
    }

    override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
        if (mode != "r") throw SecurityException("Shared files are read-only")
        val file = fileFor(uri) ?: throw FileNotFoundException(uri.toString())
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
    }

    /** Name and size, which receiving apps ask for to label the attachment. */
    override fun query(uri: Uri, projection: Array<out String>?, selection: String?, selectionArgs: Array<out String>?, sortOrder: String?): Cursor {
        val file = fileFor(uri)
        val cols = (projection ?: arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE))
            .filter { it == OpenableColumns.DISPLAY_NAME || it == OpenableColumns.SIZE }.toTypedArray()
        val cursor = MatrixCursor(cols)
        if (file != null) cursor.addRow(cols.map { if (it == OpenableColumns.SIZE) file.length() else file.name }.toTypedArray())
        return cursor
    }

    override fun insert(uri: Uri, values: ContentValues?): Uri? = throw UnsupportedOperationException()
    override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException()
    override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = throw UnsupportedOperationException()

    companion object {
        /** File names that may be shared: no paths, nothing hidden. */
        val NAME = Regex("[A-Za-z0-9][A-Za-z0-9._-]{0,99}")

        fun dir(cacheDir: File) = File(cacheDir, "shared")

        fun uriFor(packageName: String, name: String): Uri = Uri.parse("content://$packageName.share/$name")
    }
}
