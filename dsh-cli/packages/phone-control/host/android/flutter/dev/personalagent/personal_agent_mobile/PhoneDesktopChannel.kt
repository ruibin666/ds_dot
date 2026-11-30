package dev.personalagent.personal_agent_mobile

import android.content.Context
import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.BinaryMessenger
import io.flutter.plugin.common.EventChannel
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.concurrent.thread

/**
 * Flutter MethodChannel (`dev.personalagent/phone_desktop`) and EventChannel
 * (`dev.personalagent/phone_desktop_frames`) for Self-ADB Phone Virtual Desktop.
 */
class PhoneDesktopChannel(private val context: Context) : MethodChannel.MethodCallHandler, EventChannel.StreamHandler {
    private val manager = sharedManager(context)
    private val mainHandler = Handler(Looper.getMainLooper())
    private val streaming = AtomicBoolean(false)

    companion object {
        fun sharedManager(context: Context) = PhoneAdbManager.sharedManager(context)
    }

    fun register(messenger: BinaryMessenger) {
        val channel = MethodChannel(messenger, "dev.personalagent/phone_desktop")
        channel.setMethodCallHandler(this)
        manager.policy.changed = { channel.invokeMethod("approvalChanged", null) }
        EventChannel(messenger, "dev.personalagent/phone_desktop_frames").setStreamHandler(this)
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "getStatus" -> result.success(manager.statusMap())
            "getPolicies" -> result.success(manager.policy.snapshot())
            "setPolicies" -> runAsync(result) { manager.policy.update(call.argument<String>("mode"), call.argument<String>("package"), call.argument<String>("rule")) }
            "pendingApproval" -> result.success(manager.policy.pendingMap())
            "decideApproval" -> {
                manager.policy.decide(call.argument<String>("id") ?: "", call.argument<Boolean>("approved") == true)
                result.success(true)
            }
            "startDiscovery" -> result.success(manager.startDiscovery())
            "stopDiscovery" -> {
                manager.stopDiscovery()
                result.success(true)
            }
            "openWirelessSettings" -> result.success(manager.openWirelessDebuggingSettings())
            "beginNotificationPairing" -> {
                manager.startDiscovery()
                PhoneAdbPairingNotification.show(context)
                result.success(manager.openWirelessDebuggingSettings())
            }
            "dismissPairingNotification" -> {
                PhoneAdbPairingNotification.dismiss(context)
                result.success(true)
            }
            "pair" -> {
                val code = call.argument<String>("code") ?: ""
                val port = call.argument<Int>("port")
                runAsync(result) { manager.pair(code, port) }
            }
            "listApps" -> runAsync(result) { manager.listLaunchableApps() }
            "appIcon" -> runAsync(result) {
                manager.appIcon(call.argument<String>("package") ?: "")
            }
            "startDisplay" -> {
                val width = call.argument<Int>("width") ?: 720
                val height = call.argument<Int>("height") ?: 1560
                val dpi = call.argument<Int>("dpi") ?: 320
                val connectPort = call.argument<Int>("connectPort")
                runAsync(result) { jsonToMap(manager.startDisplay(width, height, dpi, connectPort)) }
            }
            "stopDisplay" -> runAsync(result) { jsonToMap(manager.stopDisplay()) }
            "launchApp" -> {
                val pkg = call.argument<String>("package") ?: ""
                runAsync(result) { jsonToMap(manager.launchApp(pkg)) }
            }
            "tap" -> {
                val x = (call.argument<Number>("x") ?: -1).toFloat()
                val y = (call.argument<Number>("y") ?: -1).toFloat()
                runAsync(result) { jsonToMap(manager.tap(x, y)) }
            }
            "swipe" -> {
                val x1 = (call.argument<Number>("x1") ?: -1).toFloat()
                val y1 = (call.argument<Number>("y1") ?: -1).toFloat()
                val x2 = (call.argument<Number>("x2") ?: -1).toFloat()
                val y2 = (call.argument<Number>("y2") ?: -1).toFloat()
                val durationMs = (call.argument<Number>("durationMs") ?: 260).toLong()
                runAsync(result) { jsonToMap(manager.swipe(x1, y1, x2, y2, durationMs)) }
            }
            "key" -> {
                val key = call.argument<String>("key") ?: "back"
                runAsync(result) { jsonToMap(manager.key(key)) }
            }
            "inputText" -> {
                val text = call.argument<String>("text") ?: ""
                runAsync(result) { jsonToMap(manager.inputText(text)) }
            }
            else -> result.notImplemented()
        }
    }

    override fun onListen(arguments: Any?, events: EventChannel.EventSink) {
        streaming.set(true)
        thread(name = "phone-desktop-preview", isDaemon = true) {
            var seq = 0
            while (streaming.get()) {
                val (meta, jpeg) = manager.captureFrame(68)
                if (!streaming.get()) break
                val payload = HashMap<String, Any?>()
                payload["seq"] = ++seq
                payload["width"] = meta.optInt("width", 720)
                payload["height"] = meta.optInt("height", 1560)
                payload["display_id"] = meta.optInt("displayId", -1)
                if (meta.optBoolean("ok") && jpeg != null) {
                    payload["state"] = "frame"
                    payload["jpeg"] = jpeg
                } else if (meta.optBoolean("ok")) {
                    payload["state"] = "waiting"
                } else {
                    payload["state"] = "unavailable"
                    payload["error"] = meta.optString("error")
                }
                mainHandler.post {
                    if (streaming.get()) events.success(payload)
                }
                try {
                    Thread.sleep(200L)
                } catch (_: InterruptedException) {
                    break
                }
            }
        }
    }

    override fun onCancel(arguments: Any?) {
        streaming.set(false)
    }

    private fun runAsync(result: MethodChannel.Result, block: () -> Any?) {
        thread(name = "phone-desktop-rpc", isDaemon = true) {
            try {
                val out = block()
                mainHandler.post { result.success(out) }
            } catch (t: Throwable) {
                mainHandler.post { result.error("phone_desktop_error", t.message ?: t.javaClass.simpleName, null) }
            }
        }
    }

    private fun jsonToMap(obj: JSONObject): Map<String, Any?> {
        val map = HashMap<String, Any?>()
        val keys = obj.keys()
        while (keys.hasNext()) {
            val k = keys.next()
            map[k] = obj.opt(k)
        }
        return map
    }
}
