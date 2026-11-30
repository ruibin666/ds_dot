package dev.personalagent.personal_agent_mobile

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.Settings
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * Platform-neutral Flutter MethodChannel (`dev.personalagent/device_bridge`)
 * shared between Android (Kotlin) and future iOS (Swift) adapters.
 */
class DeviceBridgeChannel(
    private val context: Context,
    private val activityProvider: () -> Activity?,
) : MethodChannel.MethodCallHandler {

    companion object {
        private const val REQUEST_CODE_PERMISSIONS = 4708
        private const val REQUEST_CODE_FILE = 4709
        fun sharedManager(context: Context) = DeviceBridgeManager.sharedManager(context)
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val manager = sharedManager(context)
    private var pendingPermission: MethodChannel.Result? = null
    private var pendingFile: MethodChannel.Result? = null

    fun onRequestPermissionsResult(requestCode: Int, grantResults: IntArray) {
        if (requestCode != REQUEST_CODE_PERMISSIONS) return
        pendingPermission?.success(grantResults.isNotEmpty() && grantResults.all { it == PackageManager.PERMISSION_GRANTED })
        pendingPermission = null
    }

    fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (requestCode != REQUEST_CODE_FILE) return
        val result = pendingFile ?: return
        pendingFile = null
        val uri = data?.data
        if (resultCode != Activity.RESULT_OK || uri == null) {
            result.success(false)
            return
        }
        thread(name = "onboarding-file-import") {
            try {
                val share = Intent(Intent.ACTION_SEND).apply {
                    type = context.contentResolver.getType(uri) ?: "application/octet-stream"
                    putExtra(Intent.EXTRA_STREAM, uri)
                }
                val imported = manager.ingestShareIntent(share)
                mainHandler.post {
                    if (imported) result.success(true)
                    else result.error("import_failed", "无法读取所选文件", null)
                }
            } catch (e: Exception) {
                mainHandler.post { result.error("import_failed", e.message, null) }
            }
        }
    }

    fun dispose() {
        pendingPermission?.error("activity_closed", "Activity closed", null)
        pendingPermission = null
        pendingFile?.error("activity_closed", "Activity closed", null)
        pendingFile = null
    }

    private fun openSettings(intent: Intent, result: MethodChannel.Result) {
        try {
            context.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            result.success(true)
        } catch (e: Exception) { result.error("settings_unavailable", e.message, null) }
    }


    fun register(messenger: BinaryMessenger) {
        MethodChannel(messenger, "dev.personalagent/device_bridge").setMethodCallHandler(this)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "invoke" -> {
                val action = call.argument<String>("action")
                if (action.isNullOrBlank()) {
                    result.error("invalid_args", "action is required", null)
                    return
                }
                val rawParams = call.argument<Map<String, Any?>>("params") ?: emptyMap()
                thread(name = "device-bridge-channel") {
                    try {
                        val response = manager.dispatchRpc(action, JSONObject(rawParams))
                        mainHandler.post { result.success(response.toString()) }
                    } catch (e: Exception) {
                        mainHandler.post { result.error("rpc_failed", e.message, null) }
                    }
                }
            }
            "requestPermission" -> {
                val capability = call.argument<String>("capability") ?: ""
                if (capability == "files" && android.os.Build.VERSION.SDK_INT >= 30) {
                    val intent = Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION)
                        .setData(Uri.parse("package:${context.packageName}"))
                    if (intent.resolveActivity(context.packageManager) != null) openSettings(intent, result)
                    else openSettings(Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION), result)
                    return
                }
                if (capability == "notification_listener") {
                    val intent = Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    openSettings(intent, result)
                    return
                }
                if (capability == "usage_stats") {
                    val intent = Intent(Settings.ACTION_USAGE_ACCESS_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    openSettings(intent, result)
                    return
                }
                if (capability == "notifications" && android.os.Build.VERSION.SDK_INT < 33) {
                    openSettings(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName), result)
                    return
                }
                val perms = manager.requiredPermissionsFor(capability)
                val activity = activityProvider()
                if (perms.isEmpty() || activity == null) {
                    result.success(false)
                    return
                }
                if (pendingPermission != null) {
                    result.error("permission_busy", "Permission request already active", null)
                    return
                }
                val missing = perms.filter { context.checkSelfPermission(it) != PackageManager.PERMISSION_GRANTED }
                if (missing.isEmpty()) {
                    if (capability == "notifications") {
                        openSettings(Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName), result)
                    } else result.success(true)
                    return
                }
                val prefs = context.getSharedPreferences("device_permission_requests", Context.MODE_PRIVATE)
                if (missing.any { prefs.getBoolean(it, false) && !activity.shouldShowRequestPermissionRationale(it) }) {
                    openSettings(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).setData(Uri.parse("package:${context.packageName}")), result)
                    return
                }
                pendingPermission = result
                try {
                    activity.requestPermissions(missing.toTypedArray(), REQUEST_CODE_PERMISSIONS)
                    prefs.edit().apply { missing.forEach { putBoolean(it, true) } }.apply()
                } catch (e: Exception) {
                    pendingPermission = null
                    result.error("permission_failed", e.message, null)
                }
            }
            "importFile" -> {
                val activity = activityProvider()
                if (activity == null || pendingFile != null) {
                    result.error("picker_unavailable", "File picker unavailable", null)
                    return
                }
                pendingFile = result
                try {
                    activity.startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    }, REQUEST_CODE_FILE)
                } catch (e: Exception) {
                    pendingFile = null
                    result.error("picker_unavailable", e.message, null)
                }
            }
            "openAppSettings" -> {
                val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                    data = Uri.parse("package:${context.packageName}")
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                openSettings(intent, result)
            }
            else -> result.notImplemented()
        }
    }
}
