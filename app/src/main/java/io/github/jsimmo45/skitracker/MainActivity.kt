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
import android.provider.DocumentsContract
import android.provider.Settings
import android.util.Log
import android.view.ViewGroup
import android.webkit.ConsoleMessage
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import android.content.ClipData
import android.graphics.Color
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.widget.FrameLayout
import android.window.OnBackInvokedDispatcher
import org.json.JSONObject
import java.io.File
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.atomic.AtomicBoolean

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
 * only ever exposed to the app's own page. The one exception is the trail
 * map service (Overpass), which is fetched here on the page's behalf; see
 * [AssetClient.proxyOverpass].
 *
 * If the WebView's renderer crashes or is killed to free memory, the page
 * is rebuilt rather than taking the app down. Recording is unaffected
 * either way: it runs in a separate process (see [TrackingService]).
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var store: TrackStore

    /**
     * Holds the WebView. The app draws behind the status and navigation
     * bars (Android 15 and later insist on it), so the WebView is inset
     * from the bars by [applyInsets], and these show in the gaps: [root]'s
     * white behind the navigation bar, under the page's tab bar, and
     * [statusStrip], the page's background colour, behind the status bar.
     */
    private lateinit var root: FrameLayout
    private lateinit var statusStrip: View

    /** The insets last applied, for the log (and the emulator test) when they change. */
    private var lastInsets = ""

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
        upkeep()

        if (isDebuggable()) WebView.setWebContentsDebuggingEnabled(true)

        drawBehindSystemBars()
        root = FrameLayout(this).apply { setBackgroundColor(getColor(R.color.paper)) }
        statusStrip = View(this).apply { setBackgroundColor(getColor(R.color.snow)) }
        root.addView(statusStrip, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, Gravity.TOP))
        root.setOnApplyWindowInsetsListener { _, insets -> applyInsets(insets) }
        setContentView(root)

        webView = createWebView()
        registerBack()
        handleDebugIntent(intent)
        handleOpenIntent(intent)
    }

    /**
     * Lay the window out behind the status and navigation bars, with dark
     * icons on them. Android 15 and later do this for every app that
     * targets them; doing it on every version keeps one layout to test.
     */
    @Suppress("DEPRECATION")
    private fun drawBehindSystemBars() {
        val w = window
        w.statusBarColor = Color.TRANSPARENT
        w.navigationBarColor = Color.TRANSPARENT
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            w.isStatusBarContrastEnforced = false
            w.isNavigationBarContrastEnforced = false
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            w.setDecorFitsSystemWindows(false)
            val light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS or WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS
            w.insetsController?.setSystemBarsAppearance(light, light)
        } else {
            w.decorView.systemUiVisibility = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or
                View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR or
                View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR
        }
    }

    /**
     * Keep the page clear of the system bars, a display cutout and the
     * keyboard: the WebView gets margins of those sizes, and the strip
     * behind the status bar takes the top one. The insets are consumed
     * here, so the page lays out as it always has.
     */
    @Suppress("DEPRECATION")
    private fun applyInsets(insets: WindowInsets): WindowInsets {
        val left: Int; val top: Int; val right: Int; val bottom: Int
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout())
            val ime = insets.getInsets(WindowInsets.Type.ime())
            left = bars.left; top = bars.top; right = bars.right; bottom = maxOf(bars.bottom, ime.bottom)
        } else {
            // Before Android 11 the keyboard is part of the system window insets.
            left = insets.systemWindowInsetLeft; top = insets.systemWindowInsetTop
            right = insets.systemWindowInsetRight; bottom = insets.systemWindowInsetBottom
        }
        (statusStrip.layoutParams as FrameLayout.LayoutParams).let {
            if (it.height != top) { it.height = top; statusStrip.layoutParams = it }
        }
        if (::webView.isInitialized) placeWebView(left, top, right, bottom)
        val text = "$left,$top,$right,$bottom"
        if (text != lastInsets) {
            lastInsets = text
            Log.i(TAG, "insets left,top,right,bottom = $text")
        }
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) WindowInsets.CONSUMED else insets.consumeSystemWindowInsets()
    }

    /** Set the WebView's margins; requests a layout only when they change. */
    private fun placeWebView(left: Int, top: Int, right: Int, bottom: Int) {
        val lp = webView.layoutParams as? FrameLayout.LayoutParams ?: return
        if (lp.leftMargin == left && lp.topMargin == top && lp.rightMargin == right && lp.bottomMargin == bottom) return
        lp.setMargins(left, top, right, bottom)
        webView.layoutParams = lp
    }

    /**
     * Back goes to the page first (close a dialog, leave the map, go up a
     * level). If the page has nothing to go back from, the app leaves the
     * screen; a recording in progress carries on in the service.
     *
     * Android 13 and later deliver Back to a registered callback (and
     * Android 16 no longer calls [onBackPressed] for apps that target it);
     * older versions call [onBackPressed]. Both end up in [handleBack].
     */
    private fun registerBack() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT) { handleBack() }
        }
    }

    private fun handleBack() {
        webView.evaluateJavascript("(window.onNativeBack && window.onNativeBack()) === true") { handled ->
            if (handled == "true") {
                Log.i(TAG, "back: handled by the page")
            } else {
                Log.i(TAG, "back: leaving the app")
                if (RecorderState.isRecording(this)) moveTaskToBack(true) else finish()
            }
        }
    }

    /**
     * A tapped message notification names the screen to show ("open":
     * "friends") and the group. The page may still be loading, so the
     * event is sent once it has finished (see [AssetClient.onPageFinished]),
     * or straight away if it is already up.
     */
    private fun handleOpenIntent(intent: Intent?) {
        if (intent?.getStringExtra("open") != "friends") return
        val event = JSONObject().put("type", "open").put("view", "friends").put("group", intent.getStringExtra("group") ?: "")
        intent.removeExtra("open")
        if (pageReady) emit(event) else pendingOpen = event
    }

    /** Whether the page has loaded, so events reach it. */
    private var pageReady = false
    private var pendingOpen: JSONObject? = null

    /** Make the WebView, show it, and load the bundled page. */
    @SuppressLint("SetJavaScriptEnabled")
    private fun createWebView(): WebView {
        val view = WebView(this)
        pageReady = false
        root.addView(view, 0, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
        // A rebuilt WebView (after a renderer crash) needs the current insets too.
        root.requestApplyInsets()
        view.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            setSupportZoom(false)
            // Tile servers ask apps to identify themselves.
            userAgentString = "$userAgentString SkiTracker (+$PROJECT_URL)"
        }
        view.overScrollMode = WebView.OVER_SCROLL_NEVER
        view.webViewClient = AssetClient()
        view.webChromeClient = ChromeClient()
        view.addJavascriptInterface(JsBridge(this, store), "Android")
        view.loadUrl("https://$APP_HOST/www/index.html")
        return view
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleDebugIntent(intent)
        handleOpenIntent(intent)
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
     * Back on Android 12 and earlier; see [registerBack]. Lint's advice to
     * use AndroidX instead does not apply: Android 13 and later never reach
     * this, because the callback is registered there.
     */
    @Deprecated("Deprecated in Java")
    @Suppress("OVERRIDE_DEPRECATION")
    @SuppressLint("GestureBackNavigation")
    override fun onBackPressed() {
        handleBack()
    }

    // ------------------------------------------------------------------ recording

    /** Start recording, asking for the location permission first if it has not been granted. */
    fun requestStartRecording() {
        if (RecorderState.isRecording(this)) return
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
            REQUEST_PHOTOS -> {
                emit(JSONObject().put("type", "photos").put("access", Photos.access(this)))
                return
            }
        }
        emit(JSONObject().put("type", "state"))
    }

    // ------------------------------------------------------------------ photos and sharing

    /** Ask for permission to read photos (on Android 14 the user may pick just some). */
    fun requestPhotoAccess() {
        requestPermissions(Photos.permissions(), REQUEST_PHOTOS)
    }

    /** Show one photo in the phone's gallery app. */
    fun openPhoto(id: Long) {
        try {
            startActivity(
                Intent(Intent.ACTION_VIEW).setDataAndType(Photos.uriOf(id), "image/*")
                    .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            )
        } catch (e: Exception) {
            Log.w(TAG, "No app to show a photo", e)
            message("No app on this phone can show the photo.")
        }
    }

    /**
     * Put a file in the app's share folder and open the phone's share sheet
     * for it. The receiving app gets a one-off read grant through
     * [ShareProvider]. Older shared files are cleared out first.
     */
    fun shareFile(name: String, mime: String, bytes: ByteArray, text: String) {
        try {
            val safe = name.replace(Regex("[^A-Za-z0-9._-]"), "-").trimStart('.', '-').ifEmpty { "ski-tracker" }.take(100)
            val dir = ShareProvider.dir(cacheDir).apply { mkdirs() }
            val dayAgo = System.currentTimeMillis() - 24L * 60 * 60 * 1000
            dir.listFiles()?.forEach { if (it.lastModified() < dayAgo) it.delete() }
            File(dir, safe).writeBytes(bytes)
            val uri = ShareProvider.uriFor(packageName, safe)
            val send = Intent(Intent.ACTION_SEND)
                .setType(mime)
                .putExtra(Intent.EXTRA_STREAM, uri)
                .putExtra(Intent.EXTRA_TEXT, text)
                .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            // The clip carries the grant to the share sheet's preview and to the chosen app.
            send.clipData = ClipData.newRawUri(safe, uri)
            startActivity(Intent.createChooser(send, "Share this day"))
        } catch (e: Exception) {
            Log.w(TAG, "Could not share $name", e)
            message("This phone could not open the share menu.")
        }
    }

    /** Open the phone's share sheet with plain text. */
    fun shareText(text: String) {
        try {
            val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
            startActivity(Intent.createChooser(send, "Send invite"))
        } catch (e: Exception) {
            Log.w(TAG, "Could not share text", e)
            message("This phone could not open the share menu.")
        }
    }

    // ------------------------------------------------------------------ backup

    /**
     * Housekeeping on the stored days (see [TrackStore.maintain]), in the
     * background and at low priority so that opening the app does not wait
     * for it. The first run after an update compresses every older day.
     */
    private fun upkeep(idleMs: Long = TrackStore.COMPRESS_AFTER_MS) {
        Thread({
            try {
                val n = store.maintain(RecorderState.recordingTrack(this), idleMs)
                if (n > 0 || idleMs == 0L) Log.i(TAG, "upkeep: compressed $n finished days")
            } catch (e: Exception) {
                Log.w(TAG, "Housekeeping failed", e)
            }
        }, "ski-tracker-upkeep").apply {
            isDaemon = true
            priority = Thread.MIN_PRIORITY
        }.start()
    }

    /** One backup or restore at a time. */
    private val transferring = AtomicBoolean(false)

    /** Ask where to keep a backup of every day, then write it there. The result arrives as a "backup" event. */
    fun requestBackup() {
        val name = "ski-tracker-backup-" + SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date()) + ".zip"
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("application/zip")
            .putExtra(Intent.EXTRA_TITLE, name)
        try {
            startActivityForResult(intent, REQUEST_BACKUP)
        } catch (e: Exception) {
            Log.w(TAG, "No app can save files", e)
            emit(JSONObject().put("type", "backup").put("ok", false).put("error", "This phone has no app that can save files."))
        }
    }

    /** Ask for a backup file, then add the days in it that this phone does not have. The result arrives as a "restore" event. */
    fun requestRestore() {
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .putExtra(Intent.EXTRA_MIME_TYPES, arrayOf("application/zip", "application/x-zip-compressed", "application/octet-stream"))
        try {
            startActivityForResult(intent, REQUEST_RESTORE)
        } catch (e: Exception) {
            Log.w(TAG, "No app can open files", e)
            emit(JSONObject().put("type", "restore").put("ok", false).put("error", "This phone has no app that can open files."))
        }
    }

    /** Write the backup to the place the user chose. Off the main thread: it can be a cloud folder. */
    private fun writeBackup(uri: Uri) {
        if (!transferring.compareAndSet(false, true)) {
            emit(JSONObject().put("type", "backup").put("ok", false).put("error", "A backup or restore is still running."))
            return
        }
        Thread {
            val event = JSONObject().put("type", "backup")
            try {
                val out = contentResolver.openOutputStream(uri) ?: throw IOException("Could not open the file")
                val days = Backup.write(store, out, appVersion())
                event.put("ok", true).put("days", days)
            } catch (e: Exception) {
                Log.w(TAG, "Backup failed", e)
                // Do not leave an empty or partial file that looks like a backup.
                try {
                    DocumentsContract.deleteDocument(contentResolver, uri)
                } catch (x: Exception) {
                    Log.w(TAG, "Could not remove the unfinished backup")
                }
                event.put("ok", false).put("error", "The backup could not be written there.")
            } finally {
                transferring.set(false)
            }
            runOnUiThread { emit(event) }
        }.start()
    }

    /** Read a backup the user picked. Off the main thread. */
    private fun readBackup(uri: Uri) {
        if (!transferring.compareAndSet(false, true)) {
            emit(JSONObject().put("type", "restore").put("ok", false).put("error", "A backup or restore is still running."))
            return
        }
        Thread {
            val event = JSONObject().put("type", "restore")
            try {
                val input = contentResolver.openInputStream(uri) ?: throw IOException("Could not open the file")
                val r = input.use { Backup.restore(store, it, File(cacheDir, "restore")) }
                event.put("ok", true).put("added", r.added).put("present", r.present).put("damaged", r.damaged)
            } catch (e: Backup.NotABackup) {
                event.put("ok", false).put("error", e.message)
            } catch (e: Exception) {
                Log.w(TAG, "Restore failed", e)
                event.put("ok", false).put("error", if (e is IOException && e.message?.startsWith("This backup") == true) e.message else "That file could not be read as a backup.")
            } finally {
                transferring.set(false)
            }
            runOnUiThread { emit(event) }
        }.start()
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
            REQUEST_BACKUP -> {
                val uri = data?.data
                if (resultCode != RESULT_OK || uri == null) emit(JSONObject().put("type", "backup").put("ok", false).put("cancelled", true))
                else writeBackup(uri)
            }
            REQUEST_RESTORE -> {
                val uri = data?.data
                if (resultCode != RESULT_OK || uri == null) emit(JSONObject().put("type", "restore").put("ok", false).put("cancelled", true))
                else readBackup(uri)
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
    /** Send an event to the page; for the bridge, whose answers can arrive after a call returns. Main thread only. */
    fun postEvent(event: JSONObject) = emit(event)

    private fun emit(event: JSONObject) {
        webView.evaluateJavascript("window.onNativeEvent && window.onNativeEvent($event)", null)
    }

    /** Show a short message in the page. */
    private fun message(text: String) {
        emit(JSONObject().put("type", "message").put("text", text))
    }

    private fun isDebuggable(): Boolean = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    private fun appVersion(): String = try {
        packageManager.getPackageInfo(packageName, 0).versionName ?: "?"
    } catch (e: Exception) {
        "?"
    }

    /**
     * Test hooks, present only in the build made for the emulator test
     * (see app/build.gradle.kts). They let that test drive the app without
     * tapping the screen:
     *
     *     adb shell am start -n <package>/.MainActivity --es debug start|stop|open-last|crash-renderer|add-test-photo|share-day|friends-selftest|compress-now|backup-selftest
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
            // The documented way to make a WebView's renderer crash, for testing onRenderProcessGone.
            "crash-renderer" -> webView.post { webView.loadUrl("chrome://crash") }
            "add-test-photo" -> Thread { Photos.addTestPhoto(this) }.start()
            // Checks the Friends database and its rules with two throwaway
            // sign-ins; logs "friends selftest PASS" or where it failed.
            "friends-selftest" -> Thread {
                if (Friends.configured(this)) Friends.selfTest(this) else Log.i(TAG, "friends selftest skipped: not configured")
            }.start()
            // Compress every finished day now, whatever its age; logs "upkeep: compressed N finished days".
            "compress-now" -> upkeep(0L)
            // Back everything up, restore it into an empty store and compare; logs "backup selftest PASS" or what differed.
            "backup-selftest" -> Thread { Backup.selfTest(store, File(cacheDir, "backup-selftest"), appVersion()) }.start()
            "share-day" -> webView.post {
                webView.evaluateJavascript(
                    "(function(){var b=document.querySelector('.day-head [data-act=\"share\"]');if(b)b.click();})()", null
                )
            }
        }
    }

    /** Serves the bundled interface and keeps everything else out of this WebView. */
    private inner class AssetClient : WebViewClient() {

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url
            if (url.host in OVERPASS_HOSTS) return proxyOverpass(request)
            if (url.host != APP_HOST) return null // map tiles: let the network answer
            val path = (url.path ?: "").trimStart('/')
            if (path.startsWith("photo/")) return photo(path)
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

        /**
         * Fetch a trail map query for the page.
         *
         * The public Overpass servers turn away requests that do not name the
         * app making them, and the page cannot set its own User-Agent or
         * Referer, so the query is made here with both and the answer handed
         * back to the page. Only GET queries to the interpreter are passed
         * on; anything else is refused. Runs on a WebView worker thread, so
         * blocking here does not freeze the screen.
         */
        private fun proxyOverpass(request: WebResourceRequest): WebResourceResponse {
            val url = request.url
            if (request.method != "GET" || url.scheme != "https" || url.path != "/api/interpreter") {
                return plain(403, "Forbidden", "Only trail queries are allowed.")
            }
            var conn: HttpURLConnection? = null
            return try {
                conn = (URL(url.toString()).openConnection() as HttpURLConnection).apply {
                    instanceFollowRedirects = false
                    connectTimeout = OVERPASS_TIMEOUT_MS
                    readTimeout = OVERPASS_TIMEOUT_MS
                    setRequestProperty("User-Agent", "SkiTracker/${appVersion()} (+$PROJECT_URL)")
                    setRequestProperty("Referer", PROJECT_URL)
                    setRequestProperty("Accept", "application/json")
                }
                var code = conn.responseCode
                val stream = (if (code >= 400) conn.errorStream else conn.inputStream)
                val body = stream?.use { it.readBytes() } ?: ByteArray(0)
                // A WebResourceResponse cannot carry a redirect or an
                // informational status, and the page has no use for one.
                if (code !in 200..299 && code !in 400..599) code = 502
                val type = (conn.contentType ?: "application/json").substringBefore(';').trim()
                WebResourceResponse(
                    type, "utf-8", code, reason(code, conn.responseMessage),
                    mapOf("Access-Control-Allow-Origin" to "*", "Cache-Control" to "no-store"),
                    ByteArrayInputStream(body)
                )
            } catch (e: SocketTimeoutException) {
                Log.w(TAG, "Trail query timed out (${url.host})")
                plain(504, "Gateway Timeout", "The trail map service did not answer in time.")
            } catch (e: Exception) {
                Log.w(TAG, "Trail query failed (${url.host})", e)
                plain(502, "Bad Gateway", "The trail map service could not be reached.")
            } finally {
                conn?.disconnect()
            }
        }

        /**
         * A photo from the phone's gallery, as a JPEG: photo/<id>/thumb for
         * the map and the strip, photo/<id>/view for the full-screen view.
         * Only ids of images the app is allowed to read are served.
         */
        private fun photo(path: String): WebResourceResponse {
            val m = PHOTO_PATH.matchEntire(path) ?: return notFound()
            val id = m.groupValues[1].toLongOrNull() ?: return notFound()
            val max = if (m.groupValues[2] == "thumb") Photos.THUMB_PX else Photos.VIEW_PX
            return try {
                val bytes = Photos.jpeg(this@MainActivity, id, max)
                WebResourceResponse("image/jpeg", null, 200, "OK", mapOf("Cache-Control" to "private, max-age=86400"), ByteArrayInputStream(bytes))
            } catch (e: SecurityException) {
                plain(403, "Forbidden", "No access to this photo.")
            } catch (e: Exception) {
                Log.w(TAG, "Could not load photo $id", e)
                notFound()
            }
        }

        /** A non-empty reason phrase, which WebResourceResponse insists on. */
        private fun reason(code: Int, given: String?): String =
            given?.trim()?.takeIf { it.isNotEmpty() } ?: when (code) {
                200 -> "OK"
                429 -> "Too Many Requests"
                504 -> "Gateway Timeout"
                in 200..299 -> "Success"
                in 400..499 -> "Client Error"
                else -> "Server Error"
            }

        private fun plain(code: Int, reason: String, text: String) = WebResourceResponse(
            "text/plain", "utf-8", code, reason,
            mapOf("Access-Control-Allow-Origin" to "*"), ByteArrayInputStream(text.toByteArray())
        )

        /**
         * The renderer crashed or was killed to free memory. Returning false
         * here would end the whole app, so the dead WebView is dropped and a
         * new one loads the page again. The page reads everything it shows
         * from disk and from the recorder, so nothing is lost.
         */
        override fun onPageFinished(view: WebView, url: String?) {
            if (view !== webView) return
            pageReady = true
            pendingOpen?.let { emit(it) }
            pendingOpen = null
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(TAG, "Page renderer gone (crashed: ${detail.didCrash()}); reloading the page")
            if (view !== webView) return true
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
            if (isFinishing || isDestroyed) return true
            webView = createWebView()
            return true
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

        /** Named in the User-Agent and Referer of the app's own network requests. */
        const val PROJECT_URL = "https://github.com/jsimmo45/ski-tracker"

        /** The trail map servers the page queries (see trails.js and app.js), fetched natively. */
        private val OVERPASS_HOSTS = setOf("overpass-api.de", "overpass.private.coffee")
        private const val OVERPASS_TIMEOUT_MS = 45_000

        private val PHOTO_PATH = Regex("photo/([0-9]{1,19})/(thumb|view)")

        private const val REQUEST_LOCATION = 1
        private const val REQUEST_NOTIFICATIONS = 2
        private const val REQUEST_PICK = 3
        private const val REQUEST_SAVE = 4
        private const val REQUEST_PHOTOS = 5
        private const val REQUEST_BACKUP = 6
        private const val REQUEST_RESTORE = 7

        /** Whether the notification permission has been requested in this process. */
        private var askedForNotifications = false
    }
}
