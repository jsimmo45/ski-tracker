plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// -PskiTrackerTestHooks=true: the build the emulator test installs (see
// MainActivity.handleDebugIntent). Never the APK people install.
val testHooks = project.findProperty("skiTrackerTestHooks") == "true"

// The release key is kept outside the repository. CI decodes it from a
// repository secret into a temporary file and passes its path and password
// here through the environment (see .github/workflows/build.yml).
val releaseKeystore: String? = System.getenv("SIGNING_KEYSTORE")?.takeIf { it.isNotBlank() }

android {
    namespace = "io.github.jsimmo45.skitracker"
    compileSdk = 35

    defaultConfig {
        applicationId = "io.github.jsimmo45.skitracker"
        // Android 8.0: the first release with notification channels and the
        // vertical and speed accuracy fields the recorder writes.
        minSdk = 26
        // 34, not 35: apps targeting 35 are drawn edge to edge, which would
        // put the page under the system bars. Revisit together with insets.
        targetSdk = 34
        // CI passes its run number so each build installs over the last.
        versionCode = (System.getenv("VERSION_CODE") ?: "1").toInt()
        versionName = System.getenv("VERSION_NAME") ?: "0.1-local"
        // Test hooks let an automated test start and stop a recording through
        // an intent. They are compiled in only for the build the emulator
        // test uses (-PskiTrackerTestHooks=true), never for the APK you install.
        resValue("bool", "test_hooks", testHooks.toString())
        // Friends: the Firebase project the app talks to, from the
        // repository secrets FIREBASE_API_KEY and FIREBASE_DATABASE_URL (see
        // README). Empty when they are not set: the Friends tab then says it
        // is not set up, and nothing else changes.
        resValue("string", "firebase_api_key", (System.getenv("FIREBASE_API_KEY") ?: "").trim())
        resValue("string", "firebase_db_url", (System.getenv("FIREBASE_DATABASE_URL") ?: "").trim())
    }

    signingConfigs {
        // A fixed key kept in the repository, in place of the per-machine key
        // the Android tools would otherwise generate. Android refuses to
        // install an update signed with a different key from the installed
        // copy, so every build, on any machine, has to use the same one.
        // The password is the Android tools' own well-known debug password,
        // so this key signs only test builds, never the APK people install.
        getByName("debug") {
            storeFile = file("debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
        if (releaseKeystore != null) {
            create("release") {
                storeFile = file(releaseKeystore)
                storeType = "pkcs12"
                storePassword = System.getenv("SIGNING_PASSWORD")
                keyAlias = System.getenv("SIGNING_KEY_ALIAS") ?: "skitracker"
                keyPassword = System.getenv("SIGNING_PASSWORD")
            }
        }
    }

    buildTypes {
        getByName("release") {
            // Shrink and optimise the code. proguard-rules.pro keeps the
            // methods the page calls by name.
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // The test build is a release build too, so the emulator test
            // checks the shrunk code that ships, but it is signed with the
            // shared debug key (-PsignWithDebugKey=true) and is debuggable so
            // the test can read the app's files. Without a key in the
            // environment the release APK comes out unsigned.
            signingConfig = if (project.findProperty("signWithDebugKey") == "true") {
                signingConfigs.getByName("debug")
            } else {
                signingConfigs.findByName("release")
            }
            isDebuggable = testHooks
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    lint {
        abortOnError = true
        textReport = true
        // The target SDK is held back on purpose (see above).
        disable += "OldTargetApi"
        // Photos.kt reads only the orientation tag, from a stream; the
        // framework ExifInterface does that correctly on every Android this
        // app supports (8.0 and up), so the AndroidX copy is not needed.
        disable += "ExifInterface"
    }
}
