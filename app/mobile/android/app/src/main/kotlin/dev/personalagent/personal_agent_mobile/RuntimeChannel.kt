package dev.personalagent.personal_agent_mobile

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import kotlin.concurrent.thread

class RuntimeChannel(private val context: Context) : MethodChannel.MethodCallHandler {
    private val mainHandler = Handler(Looper.getMainLooper())

    fun register(messenger: BinaryMessenger) {
        MethodChannel(messenger, "dev.personalagent/runtime").setMethodCallHandler(this)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        try { when (call.method) {
            "onboardingDraft" -> thread(name = "onboarding-draft") {
                try {
                    val draft = KernelUpdates.onboardingDraft(context, call.argument<String>("value"), call.argument<Boolean>("clear") == true)
                    mainHandler.post { result.success(draft) }
                } catch (e: Exception) { mainHandler.post { result.error("onboarding_draft", AppStrings.text("无法保存或读取初始化草稿", "Could not save or load the setup draft"), null) } }
            }
            "productUpdateInfo" -> {
                val info = context.packageManager.getPackageInfo(context.packageName, 0)
                val prefs = context.getSharedPreferences("product-updates", Context.MODE_PRIVATE)
                result.success(mapOf("version" to info.versionName, "build" to (if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()),
                    "enabled" to prefs.getBoolean("enabled", true), "skipped" to prefs.getString("skipped", "")))
            }
            "productUpdatePreferences" -> {
                val prefs = context.getSharedPreferences("product-updates", Context.MODE_PRIVATE).edit()
                call.argument<Boolean>("enabled")?.let { prefs.putBoolean("enabled", it) }
                call.argument<String>("skipped")?.let { prefs.putString("skipped", it) }
                prefs.commit(); result.success(true)
            }
            "copyBundledBase", "copyBundledDesktop" -> thread(name = "bundled-environment") {
                try {
                    val desktop = call.method == "copyBundledDesktop"
                    if (desktop && context.assets.list("bootstrap")?.contains("xfce4-desktop.bin") != true) {
                        mainHandler.post { result.success(null) }
                        return@thread
                    }
                    val envelope = context.assets.open("bootstrap/manifest.json").bufferedReader().use { it.readText() }
                    val manifest = org.json.JSONObject(KernelUpdates.verify(context, envelope))
                    val downloads = File(context.cacheDir, "downloads").apply { mkdirs() }
                    for (id in if (desktop) listOf("xfce4-desktop") else listOf("kernel", "android-proot-base")) {
                        val installed = File(context.filesDir, if (id == "kernel") "kernel/current/dsh-cli/bin/ds-dot" else "rootfs/current/usr/local/bin/node")
                        if (!desktop && installed.isFile) continue
                        val artifact = manifest.getJSONObject("artifacts").getJSONObject(id)
                        val target = File(downloads, "$id-${artifact.getString("sha256")}.tar.gz.part")
                        context.assets.open("bootstrap/$id.bin").use { input -> target.outputStream().use { input.copyTo(it) } }
                    }
                    mainHandler.post { result.success(envelope) }
                } catch (e: Exception) { mainHandler.post { result.error("bundled_base", e.message, null) } }
            }
            "installApp" -> {
                val file = File(call.argument<String>("path")!!)
                require(file.parentFile?.canonicalPath == File(context.cacheDir, "downloads").canonicalPath && file.extension == "apk")
                @Suppress("DEPRECATION")
                val incoming = context.packageManager.getPackageArchiveInfo(file.path, android.content.pm.PackageManager.GET_SIGNATURES) ?: error(AppStrings.text("APK 无效", "Invalid APK"))
                @Suppress("DEPRECATION")
                val current = context.packageManager.getPackageInfo(context.packageName, android.content.pm.PackageManager.GET_SIGNATURES)
                require(incoming.packageName == context.packageName) { AppStrings.text("APK 包名不匹配", "APK package name mismatch") }
                val nextBuild = if (Build.VERSION.SDK_INT >= 28) incoming.longVersionCode else incoming.versionCode.toLong()
                val currentBuild = if (Build.VERSION.SDK_INT >= 28) current.longVersionCode else current.versionCode.toLong()
                require(nextBuild > currentBuild) { AppStrings.text("已安装当前或更新版本", "This version or a newer version is already installed") }
                @Suppress("DEPRECATION")
                val sameSigner = incoming.signatures?.map { it.toCharsString() }?.toSet() == current.signatures?.map { it.toCharsString() }?.toSet()
                require(sameSigner && !incoming.signatures.isNullOrEmpty()) { AppStrings.text("APK 签名与当前客户端不同", "APK signature does not match the installed app") }
                if (!context.packageManager.canRequestPackageInstalls()) {
                    context.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${context.packageName}")).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                    result.success(false)
                } else {
                    val uri = androidx.core.content.FileProvider.getUriForFile(context, "${context.packageName}.updates", file)
                    context.startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, "application/vnd.android.package-archive")
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_GRANT_READ_URI_PERMISSION))
                    result.success(true)
                }
            }
            "getUpdateSettings" -> result.success(KernelUpdates.settings(context))
            "saveUpdateSettings" -> {
                KernelUpdates.saveSettings(context, call.argument<String>("repo")!!, call.argument<String>("channel")!!,
                    call.argument<String>("mirror")!!, call.argument<String>("token"), call.argument<Boolean>("clear_token") == true)
                result.success(true)
            }
            "getUpdateToken" -> result.success(KernelUpdates.token(context))
            "verifyRelease" -> result.success(KernelUpdates.verify(context, call.argument<String>("envelope")!!))
            "activateKernel" -> {
                KernelUpdates.activate(context, call.argument<String>("staging")!!, call.argument<String>("version")!!,
                    call.argument<Number>("sequence")!!.toLong(), call.argument<Int>("data_epoch")!!, call.argument<Boolean>("was_running") == true, call.argument<String>("slot") ?: "kernel", call.argument<String>("previous_profile") ?: "linux-cli", call.argument<Boolean>("base_rootfs") == true)
                result.success(true)
            }
            "confirmKernel" -> { KernelUpdates.confirm(context, call.argument<String>("version")!!); result.success(true) }
            "rollbackKernel" -> { KernelUpdates.rollback(context); result.success(true) }

            "verifyDesktopBrowser" -> thread(name = "desktop-browser-check") {
                try {
                    val lib = context.applicationInfo.nativeLibraryDir
                    val tmp = File(context.cacheDir, "browser-probe").apply { mkdirs() }
                    val pb = ProcessBuilder("$lib/libproot.so", "--link2symlink", "-0", "-r",
                        File(context.filesDir, "rootfs/current").absolutePath, "-b", "/dev", "-b", "/proc",
                        "-w", "/root", "/usr/bin/epiphany", "--version").redirectErrorStream(true)
                    pb.environment().putAll(mapOf("PROOT_TMP_DIR" to tmp.absolutePath,
                        "PROOT_LOADER" to "$lib/libproot-loader.so", "LD_LIBRARY_PATH" to lib))
                    val proc = pb.start()
                    if (!proc.waitFor(15, java.util.concurrent.TimeUnit.SECONDS)) { proc.destroyForcibly(); error(AppStrings.text("浏览器检查超时", "Browser check timed out")) }
                    check(proc.exitValue() == 0) { AppStrings.text("浏览器无法运行", "Browser cannot run") }
                    mainHandler.post { result.success(true) }
                } catch (e: Exception) { mainHandler.post { result.error("browser_check", e.message, null) } }
            }
            "stageDesktop" -> thread(name = "desktop-stage") {
                try {
                    KernelUpdates.stageDesktop(context, call.argument<String>("staging")!!)
                    mainHandler.post { result.success(true) }
                } catch (e: Exception) { mainHandler.post { result.error("desktop_stage", e.message, null) } }
            }
            "getPaths" -> {
                // Recover a base installation before Dart inspects its files.
                if (KernelUpdates.pending(context)?.optBoolean("base_rootfs") == true) KernelUpdates.rollback(context)
                val abi = Build.SUPPORTED_ABIS.firstOrNull() ?: "arm64-v8a"
                result.success(
                    mapOf(
                        "files_dir" to context.filesDir.absolutePath,
                        "cache_dir" to context.cacheDir.absolutePath,
                        "native_lib_dir" to context.applicationInfo.nativeLibraryDir,
                        "dsh_home" to File(context.filesDir, "dsh-home").absolutePath,
                        "kernel_dir" to File(context.filesDir, "kernel/current").absolutePath,
                        "rootfs_dir" to File(context.filesDir, "rootfs/current").absolutePath,
                        "abi" to abi,
                        "app_build" to context.packageManager.getPackageInfo(context.packageName, 0).let {
                            if (Build.VERSION.SDK_INT >= 28) it.longVersionCode else @Suppress("DEPRECATION") it.versionCode.toLong()
                        },
                        "has_proot" to File(context.applicationInfo.nativeLibraryDir, "libproot.so").exists(),
                    )
                )
            }
            "extractTarGz" -> {
                val archivePath = call.argument<String>("archive_path")
                val targetDir = call.argument<String>("target_dir")
                if (archivePath.isNullOrBlank() || targetDir.isNullOrBlank()) {
                    result.error("invalid_args", "archive_path and target_dir are required", null)
                    return
                }
                thread(name = "tar-extract") {
                    try {
                        TarExtractor.extractTarGz(File(archivePath), File(targetDir))
                        mainHandler.post { result.success(true) }
                    } catch (e: Exception) {
                        mainHandler.post { result.error("extract_failed", e.message, null) }
                    }
                }
            }
            "startGateway", "ensureGateway" -> {
                val profile = call.argument<String>("profile") ?: "linux-cli"
                val port = call.argument<Int>("port") ?: 0
                val vncPort = call.argument<Int>("vnc_port") ?: 6080
                val intent = Intent(context, GatewayForegroundService::class.java).apply {
                    action = if (call.method == "ensureGateway") GatewayForegroundService.ACTION_ENSURE else GatewayForegroundService.ACTION_START
                    putExtra(GatewayForegroundService.EXTRA_PROFILE, profile)
                    putExtra(GatewayForegroundService.EXTRA_PORT, port)
                    putExtra(GatewayForegroundService.EXTRA_VNC_PORT, vncPort)
                }
                context.startForegroundService(intent)
                result.success(true)
            }
            "stopGateway" -> {
                val intent = Intent(context, GatewayForegroundService::class.java).apply {
                    action = GatewayForegroundService.ACTION_STOP
                }
                context.startService(intent)
                result.success(true)
            }
            "getStatus" -> {
                result.success(GatewayForegroundService.statusMap())
            }
            "getBackgroundPolicy" -> {
                val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
                result.success(
                    mapOf(
                        "battery_exempt" to pm.isIgnoringBatteryOptimizations(context.packageName),
                        "manufacturer" to (Build.MANUFACTURER ?: ""),
                    )
                )
            }
            "openBatteryProtection" -> {
                openBatteryOptimizationSettings()
                result.success(true)
            }
            "openBrowser" -> {
                val rawUrl = call.argument<String>("url")
                if (rawUrl.isNullOrBlank()) {
                    result.success(false)
                    return
                }
                val parsed = runCatching { Uri.parse(rawUrl) }.getOrNull()
                if (parsed == null || (parsed.scheme != "https" && parsed.scheme != "http")) {
                    result.success(false)
                    return
                }
                val intent = Intent(Intent.ACTION_VIEW, parsed).apply {
                    addCategory(Intent.CATEGORY_BROWSABLE)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                val launched = runCatching {
                    context.startActivity(intent)
                    true
                }.getOrDefault(false)
                result.success(launched)
            }
            else -> result.notImplemented()
        } } catch (e: Exception) {
            result.error("runtime_update", e.message, null)
        }
    }

    private fun openBatteryOptimizationSettings() {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (!pm.isIgnoringBatteryOptimizations(context.packageName)) {
            val direct = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS).apply {
                data = Uri.parse("package:${context.packageName}")
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            if (tryStartActivity(direct)) return
        }

        // Fallback to vendor background/startup manager (Honor/Huawei/Xiaomi/vivo), then App Details.
        val vendor = Build.MANUFACTURER?.lowercase().orEmpty()
        val vendorIntents = when {
            vendor.contains("honor") -> listOf(
                ComponentName("com.hihonor.systemmanager", "com.hihonor.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            )
            vendor.contains("huawei") -> listOf(
                ComponentName("com.huawei.systemmanager", "com.huawei.systemmanager.startupmgr.ui.StartupNormalAppListActivity"),
            )
            vendor.contains("xiaomi") || vendor.contains("redmi") -> listOf(
                ComponentName("com.miui.powerkeeper", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity"),
            )
            vendor.contains("vivo") || vendor.contains("iqoo") -> listOf(
                ComponentName("com.vivo.abe", "com.vivo.applicationbehaviorengine.ui.ExcessivePowerManagerActivity"),
            )
            else -> emptyList()
        }
        for (cn in vendorIntents) {
            val intent = Intent().setComponent(cn).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            if (tryStartActivity(intent)) return
        }

        val details = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
            data = Uri.parse("package:${context.packageName}")
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        tryStartActivity(details)
    }

    private fun tryStartActivity(intent: Intent): Boolean {
        val resolved = context.packageManager.resolveActivity(intent, 0) ?: return false
        if (!resolved.activityInfo.exported) return false
        return runCatching {
            context.startActivity(intent)
            true
        }.getOrDefault(false)
    }
}
