plugins {
    id("com.android.application")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

val testDistribution = System.getenv("DS_DOT_ANDROID_TEST_BUILD") == "1"

android {
    sourceSets.getByName("main") {
        for (capability in listOf("phone-control", "xfce-control", "device-bridge")) {
            java.srcDir("../../../../dsh-cli/packages/$capability/host/android/flutter")
        }
    }
    namespace = "dev.personalagent.personal_agent_mobile"
    compileSdk = flutter.compileSdkVersion
    ndkVersion = flutter.ndkVersion

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    defaultConfig {
        applicationId = if (testDistribution) "dev.personalagent.embedded.test" else "dev.personalagent.embedded"
        manifestPlaceholders["appLabel"] = if (testDistribution) "ds_dot Test" else "Personal Agent"
        minSdk = 26
        targetSdk = flutter.targetSdkVersion
        // Uses the version code from pubspec.yaml. When using split APKs, 1000 * ABI_VERSION
        // is added automatically by Flutter. (https://developer.android.com/studio/build/configure-apk-splits#configure-APK-versions)
        // You can force using the value of versionCode by specifying the `-P force-version-code-ignoring-abi=true`
        // flag during build.
        versionCode = flutter.versionCode
        versionName = flutter.versionName
    }

    packaging {
        jniLibs {
            useLegacyPackaging = true
        }
        resources {
            excludes += listOf(
                "org/bouncycastle/pqc/crypto/picnic/lowmcL1.bin.properties",
                "org/bouncycastle/pqc/crypto/picnic/lowmcL3.bin.properties",
                "org/bouncycastle/pqc/crypto/picnic/lowmcL5.bin.properties",
            )
        }
    }

    signingConfigs {
        create("production") {
            storeFile = System.getenv("DS_DOT_ANDROID_KEYSTORE")?.let { file(it) }
            storePassword = System.getenv("DS_DOT_ANDROID_STORE_PASSWORD")
            keyAlias = System.getenv("DS_DOT_ANDROID_KEY_ALIAS")
            keyPassword = System.getenv("DS_DOT_ANDROID_KEY_PASSWORD")
        }
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("production")
        }
    }
}

kotlin {
    compilerOptions {
        jvmTarget = org.jetbrains.kotlin.gradle.dsl.JvmTarget.JVM_17
    }
}

flutter {
    source = "../.."
}

dependencies {
    implementation(project(":pa-phone-control"))
    implementation(project(":pa-xfce-control"))
    implementation(project(":pa-device-bridge"))
}

// Debug builds remain usable without production secrets. Release never falls back.
gradle.taskGraph.whenReady {
    if (allTasks.any { it.project == project && it.name.contains("Release") }) {
        for (name in listOf("DS_DOT_ANDROID_KEYSTORE", "DS_DOT_ANDROID_STORE_PASSWORD",
                            "DS_DOT_ANDROID_KEY_ALIAS", "DS_DOT_ANDROID_KEY_PASSWORD")) {
            require(!System.getenv(name).isNullOrBlank()) { "Missing release signing setting: $name" }
        }
    }
}
