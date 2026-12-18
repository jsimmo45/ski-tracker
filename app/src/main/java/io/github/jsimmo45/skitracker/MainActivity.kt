package io.github.jsimmo45.skitracker

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException

/**
 * The app's only screen: a WebView showing the interface in assets/www.
 *
 * The interface is a web page so that the analysis and the drawing code can
 * be developed and tested in a desktop browser, and so the same engine that
 * is unit-tested under Node is the one that runs on the phone. This class
 * supplies what a page cannot do for itself: serving the bundled files,
 * permission prompts, the system file pickers, and the Back button.
 *
 * The page is served from a fixed https origin that never leaves the device
 * ([APP_HOST]); requests to it are answered from the APK's assets. Requests
 * to any other host (map tiles) go to the network as usual, and links to
 * other sites open in the browser, not in this WebView, so the bridge is
 * only ever exposed to the app's own page.
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var store: TrackStore

    /** The page's pending `<input type="file">` request, if a picker is open. */
    private var fileChooser: ValueCallback<Array<Uri>>? = null

    /** A file the page asked to save, held until the user picks a destination. */
    private var pendingSave: PendingSave? = null

    /** True when a permission prompt was raised by pressing Start, so recording should begin once it is granted. */
    private var startWhenGranted = false

    private class PendingSave(val name: String, val bytes: ByteArray)

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        store = TrackStore(this)

        if (isDebuggable()) WebView.setWebContentsDebuggingEnabled(true)

        webView = WebView(this)
        setContentView(webView)
        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            setSupportZoom(false)
            // Tile servers ask apps to identify themselves.
            userAgentString = "$userAgentString SkiTracker (+https://github.com/jsimmo45/ski-tracker)"
        }
        webView.overScrollMode = WebView.OVER_SCROLL_NEVER
        webView.webViewClient = AssetClient()
        webView.webChromeClient = ChromeClient()
        webView.addJavascriptInterface(JsBridge(this, store), "Android")
        webView.loadUrl("https://$APP_HOST/www/index.html")

        handleDebugIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleDebugIntent(intent)
    }

    override fun onResume() {
        super.onResume()
        webView.onResume()
        // Coming back from a settings screen: let the page re-read permissions.
        emit(JSONObject().put("type", "state"))
    }

    override fun onPause() {
        webView.onPause()
        super.onPause()
    }

    override fun onDestroy() {
        fileChooser?.onReceiveValue(null)
        fileChooser = null
        webView.destroy()
        super.onDestroy()
    }

    /**
     * Back goes to the page first (close a dialog, leave the map, go up a
     * level). If the page has nothing to go back from, the app leaves the
     * screen; a recording in progress carries on in the service.
     */
    @Deprecated("Deprecated in Java")
    @Suppress("OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        webView.evaluateJavascript("(window.onNativeBack && window.onNativeBack()) === true") { handled ->
            if (handled != "true") {
                if (TrackingService.isRecording) moveTaskToBack(true) else finish()
            }
        }
    }

    // ------------------------------------------------------------------ recording

    /** Start recording, asking for the location permission first if it has not been granted. */
    fun requestStartRecording() {
        if (TrackingService.isRecording) return
        if (checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) != PackageManager.PERMISSION_GRANTED) {
            startWhenGranted = true
            requestPermissions(startPermissions(), REQUEST_LOCATION)
            return
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED &&
            !askedForNotifications
        ) {
            // Asked once, alongside the first recording. Recording works
            // without it; only the notification is hidden.
            askedForNotifications = true
            startWhenGranted = true
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
            return
        }
        startWhenGranted = false
        try {
            TrackingService.start(this)
        } catch (e: Exception) {
            Log.e(TAG, "Could not start the recorder", e)
            message("Recording could not start.")
        }
        webView.postDelayed({ emit(JSONObject().put("type", "state")) }, 400)
    }

    private fun startPermissions(): Array<String> {
        val list = mutableListOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            askedForNotifications = true
            list.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        return list.toTypedArray()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        val fine = checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        when (requestCode) {
            REQUEST_LOCATION -> {
                if (fine && startWhenGranted) {
                    requestStartRecording()
                } else if (!fine) {
                    startWhenGranted = false
                    if (!shouldShowRequestPermissionRationale(Manifest.permission.ACCESS_FINE_LOCATION)) {
                        // "Don't ask again", or only approximate location was
                        // granted: the prompt will not reappear, so go to the
                        // app's settings page where it can be changed.
                        message("Allow precise location for Ski Tracker in Settings.")
                        openSettings("app")
                    } else {
                        message("Recording needs precise location.")
                    }
                }
            }
            REQUEST_NOTIFICATIONS -> if (fine && startWhenGranted) requestStartRecording()
        }
        emit(JSONObject().put("type", "state"))
    }

    // ------------------------------------------------------------------ settings

    /**
     * Open the system screen that fixes one of the things the page reports
     * as blocking a recording.
     *
     * @param what "location-permission", "notification-permission",
     *   "location" (the phone's location switch), "battery" (exempt the app
     *   from battery optimisation) or "app" (the app's settings page)
     */
    @SuppressLint("BatteryLife")
    fun openSettings(what: String) {
        val pkg = Uri.parse("package:$packageName")
        try {
            when (what) {
                "location-permission" -> {
                    startWhenGranted = false
                    requestPermissions(
                        arrayOf(Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION),
                        REQUEST_LOCATION
                    )
                }
                "notification-permission" -> {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
                        shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS)
                    ) {
                        startWhenGranted = false
                        requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), REQUEST_NOTIFICATIONS)
                    } else {
                        startActivity(
                            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                                .putExtra(Settings.EXTRA_APP_PACKAGE, packageName)
                        )
                    }
                }
                "location" -> startActivity(Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS))
                "battery" -> {
                    try {
                        startActivity(Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, pkg))
                    } catch (e: ActivityNotFoundException) {
                        startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                    }
                }
                else -> startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkg))
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not open settings: $what", e)
            message("That settings screen is not available on this phone.")
        }
    }

    // ------------------------------------------------------------------ files

    /** Ask the user where to save [bytes]; the write happens in [onActivityResult]. */
    fun requestSaveFile(name: String, mime: String, bytes: ByteArray) {
        pendingSave = PendingSave(name, bytes)
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType(mime)
            .putExtra(Intent.EXTRA_TITLE, name)
        try {
            startActivityForResult(intent, REQUEST_SAVE)
        } catch (e: Exception) {
            pendingSave = null
            Log.w(TAG, "No app can save files", e)
            emit(JSONObject().put("type", "saved").put("ok", false).put("name", name))
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            REQUEST_PICK -> {
                val callback = fileChooser
                fileChooser = null
                callback?.onReceiveValue(pickedUris(resultCode, data))
            }
            REQUEST_SAVE -> {
                val save = pendingSave
                pendingSave = null
                val uri = data?.data
                if (save == null) return
                if (resultCode != RESULT_OK || uri == null) {
                    emit(JSONObject().put("type", "saved").put("ok", false).put("name", save.name))
                    return
                }
                // Off the main thread: a day's log is a few megabytes and the
                // destination may be a cloud folder.
                Thread {
                    val ok = try {
                        contentResolver.openOutputStream(uri)?.use { it.write(save.bytes) } != null
                    } catch (e: Exception) {
                        Log.w(TAG, "Saving ${save.name} failed", e)
                        false
                    }
                    runOnUiThread { emit(JSONObject().put("type", "saved").put("ok", ok).put("name", save.name)) }
                }.start()
            }
        }
    }

    /** The files chosen in the picker, whether one or several, or null if it was cancelled. */
    private fun pickedUris(resultCode: Int, data: Intent?): Array<Uri>? {
        if (resultCode != RESULT_OK || data == null) return null
        val clip = data.clipData
        if (clip != null && clip.itemCount > 0) {
            return Array(clip.itemCount) { clip.getItemAt(it).uri }
        }
        return data.data?.let { arrayOf(it) }
    }

    // ------------------------------------------------------------------ page plumbing

    /** Deliver an event to the page's `window.onNativeEvent`. Must be called on the main thread. */
    private fun emit(event: JSONObject) {
        webView.evaluateJavascript("window.onNativeEvent && window.onNativeEvent($event)", null)
    }

    /** Show a short message in the page. */
    private fun message(text: String) {
        emit(JSONObject().put("type", "message").put("text", text))
    }

    private fun isDebuggable(): Boolean = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    /**
     * Test hooks, present only in the build made for the emulator test
     * (see app/build.gradle.kts). They let that test drive the app without
     * tapping the screen:
     *
     *     adb shell am start -n <package>/.MainActivity --es debug start|stop|open-last
     */
    private fun handleDebugIntent(intent: Intent?) {
        if (!resources.getBoolean(R.bool.test_hooks)) return
        when (intent?.getStringExtra("debug")) {
            "start" -> webView.post { requestStartRecording() }
            "stop" -> webView.post { TrackingService.stop(this) }
            "open-last" -> webView.post {
                webView.evaluateJavascript(
                    "(function(){var b=document.querySelector('#view-record [data-day]');if(b)b.click();})()", null
                )
            }
        }
    }

    /** Serves the bundled interface and keeps everything else out of this WebView. */
    private inner class AssetClient : WebViewClient() {

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            if (url.host != APP_HOST) return null // map tiles: let the network answer
            val path = (url.path ?: "").trimStart('/')
            if (path.isEmpty() || path.contains("..")) return notFound()
            return try {
                val response = WebResourceResponse(mimeType(path), if (isText(path)) "utf-8" else null, assets.open(path))
                response.responseHeaders = mapOf("Cache-Control" to "no-cache")
                response
            } catch (e: IOException) {
                Log.w(TAG, "No bundled file for $path")
                notFound()
            }
        }

        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.url.host == APP_HOST) return false
            // Attribution links on the map and anything else external open in the browser.
            try {
                startActivity(Intent(Intent.ACTION_VIEW, request.url))
            } catch (e: Exception) {
                Log.w(TAG, "No app can open ${request.url}", e)
            }
            return true
        }

        private fun notFound() = WebResourceResponse(
            "text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0))
        )

        private fun isText(path: String) =
            path.endsWith(".html") || path.endsWith(".css") || path.endsWith(".js") ||
                path.endsWith(".json") || path.endsWith(".txt") || path.endsWith(".svg")

        private fun mimeType(path: String): String = when (path.substringAfterLast('.', "")) {
            "html" -> "text/html"
            "css" -> "text/css"
            "js" -> "text/javascript"
            "json" -> "application/json"
            "png" -> "image/png"
            "svg" -> "image/svg+xml"
            "woff2" -> "font/woff2"
            "txt" -> "text/plain"
            else -> "application/octet-stream"
        }
    }

    /** File picking for the page's import button, and the page's console in logcat. */
    private inner class ChromeClient : WebChromeClient() {

        override fun onShowFileChooser(
            view: WebView,
            callback: ValueCallback<Array<Uri>>,
            params: WebChromeClient.FileChooserParams
        ): Boolean {
            fileChooser?.onReceiveValue(null)
            fileChooser = callback
            // Any type: .skiz files have no registered MIME type, so a
            // narrower filter would grey them out in the picker.
            val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType("*/*")
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true)
            return try {
                startActivityForResult(intent, REQUEST_PICK)
                true
            } catch (e: Exception) {
                Log.w(TAG, "No file picker available", e)
                fileChooser = null
                false
            }
        }

        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
            Log.d(TAG, "page: ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
            return true
        }
    }

    companion object {
        private const val TAG = "SkiTracker"

        /**
         * Host name the bundled page is served under. It is a name Google
         * reserves for exactly this purpose and it never resolves on the
         * network; requests to it are answered from the APK.
         */
        const val APP_HOST = "appassets.androidplatform.net"

        private const val REQUEST_LOCATION = 1
        private const val REQUEST_NOTIFICATIONS = 2
        private const val REQUEST_PICK = 3
        private const val REQUEST_SAVE = 4

        /** Whether the notification permission has been requested in this process. */
        private var askedForNotifications = false
    }
}
