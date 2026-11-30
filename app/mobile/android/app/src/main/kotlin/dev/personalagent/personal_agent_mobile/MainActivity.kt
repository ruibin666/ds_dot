package dev.personalagent.personal_agent_mobile

import io.flutter.plugin.common.MethodChannel
import android.content.Intent
import android.os.Bundle
import io.flutter.embedding.android.FlutterActivity
import io.flutter.embedding.engine.FlutterEngine

class MainActivity : FlutterActivity() {
    private var deviceBridgeChannel: DeviceBridgeChannel? = null
    private var notificationChannel: MethodChannel? = null

    private fun receiveNotification(intent: Intent) {
        val target = intent.getStringExtra("notification_target") ?: return
        getSharedPreferences("notification_navigation", MODE_PRIVATE)
            .edit().putString("pending", target).apply()
        intent.removeExtra("notification_target")
        notificationChannel?.invokeMethod("available", null)
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        AppStrings.init(this)
        super.onCreate(savedInstanceState)
        DeviceBridgeChannel.sharedManager(this).ingestShareIntent(intent)
        receiveNotification(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        DeviceBridgeChannel.sharedManager(this).ingestShareIntent(intent)
        receiveNotification(intent)
    }

    override fun onResume() {
        super.onResume()
        GatewayHitlMonitor.onAppResumed(this)
    }

    override fun onPause() {
        GatewayHitlMonitor.onAppPaused()
        super.onPause()
    }

    override fun configureFlutterEngine(flutterEngine: FlutterEngine) {
        super.configureFlutterEngine(flutterEngine)
        MethodChannel(flutterEngine.dartExecutor.binaryMessenger, "dev.personalagent/locale")
            .setMethodCallHandler { call, result ->
                if (call.method == "set") {
                    AppStrings.set(this, call.arguments as String)
                    AppStrings.refreshChannels(this)
                    GatewayForegroundService.refreshLanguage()
                    result.success(null)
                } else result.notImplemented()
            }
        notificationChannel = MethodChannel(
            flutterEngine.dartExecutor.binaryMessenger, "dev.personalagent/notification_navigation",
        ).also { channel ->
            channel.setMethodCallHandler { call, result ->
                if (call.method == "consume") {
                    val prefs = getSharedPreferences("notification_navigation", MODE_PRIVATE)
                    val target = prefs.getString("pending", null)
                    prefs.edit().remove("pending").apply()
                    result.success(target)
                } else result.notImplemented()
            }
        }
        RuntimeChannel(applicationContext).register(flutterEngine.dartExecutor.binaryMessenger)
        PhoneDesktopChannel(applicationContext).register(flutterEngine.dartExecutor.binaryMessenger)
        deviceBridgeChannel = DeviceBridgeChannel(applicationContext) { this }.also {
            it.register(flutterEngine.dartExecutor.binaryMessenger)
        }
        flutterEngine.platformViewsController.registry.registerViewFactory(
            "dev.personalagent/desktop_webview",
            DesktopWebViewFactory(flutterEngine.dartExecutor.binaryMessenger, this),
        )
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        deviceBridgeChannel?.onRequestPermissionsResult(requestCode, grantResults)
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        deviceBridgeChannel?.onActivityResult(requestCode, resultCode, data)
    }

    override fun onDestroy() {
        deviceBridgeChannel?.dispose()
        super.onDestroy()
    }
}
