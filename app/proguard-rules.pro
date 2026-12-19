# R8 rules for the release build (see app/build.gradle.kts).

# The page calls these methods by name through window.Android. R8 cannot see
# those calls, so without this rule it would rename or remove the methods
# and every call from the page would fail silently.
-keepclassmembers class io.github.jsimmo45.skitracker.JsBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepattributes JavascriptInterface

# Readable stack traces in logcat from the shrunk build.
-keepattributes SourceFile,LineNumberTable
