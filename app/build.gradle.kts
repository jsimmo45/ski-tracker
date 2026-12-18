plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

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
        resValue("bool", "test_hooks", (project.findProperty("skiTrackerTestHooks") == "true").toString())
    }

    signingConfigs {
        // A fixed key kept in the repository, in place of the per-machine key
        // the Android tools would otherwise generate. Android refuses to
        // install an update signed with a different key from the installed
        // copy, so every build, on any machine, has to use the same one.
        // The password is the Android tools' own well-known debug password.
        // This is a debug key: fine for installing your own builds, not for
        // distributing the app to other people.
        getByName("debug") {
            storeFile = file("debug.keystore")
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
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
    }
}
