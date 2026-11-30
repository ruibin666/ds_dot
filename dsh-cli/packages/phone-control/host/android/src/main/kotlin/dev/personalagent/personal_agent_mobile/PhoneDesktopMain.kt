package dev.personalagent.personal_agent_mobile

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.PixelFormat
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.hardware.input.InputManager
import android.media.ImageReader
import android.os.Build
import android.os.IBinder
import android.os.Looper
import android.os.Process
import android.os.SystemClock
import android.view.Display
import android.view.InputDevice
import android.view.InputEvent
import android.view.KeyEvent
import android.view.MotionEvent
import androidx.annotation.Keep
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.FileDescriptor
import java.io.FileOutputStream
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.system.exitProcess

/**
 * Self-ADB `app_process` entry running in Android Shell UID (`uid=2000`):
 * `CLASSPATH='<apk>' exec /system/bin/app_process /system/bin dev.personalagent.personal_agent_mobile.PhoneDesktopMain`
 *
 * Speaks a simple length-prefixed binary protocol over stdin/stdout:
 * - Startup banner on stdout: 4-byte magic `"PAVD"`
 * - Request frame: `[4-byte jsonLen][UTF-8 JSON]`
 * - Response frame: `[4-byte jsonLen][UTF-8 JSON][4-byte binLen][optional JPEG bytes]`
 *
 * When the ADB stream closes (app exits or disconnects), stdin EOF releases the
 * VirtualDisplay immediately so no ghost display is ever left behind.
 */
@Keep
object PhoneDesktopMain {
    val MAGIC = byteArrayOf('P'.code.toByte(), 'A'.code.toByte(), 'V'.code.toByte(), 'D'.code.toByte())

    @JvmStatic
    @SuppressLint("PrivateApi")
    fun main(args: Array<String>) {
        if (Looper.myLooper() == null) Looper.prepareMainLooper()
        val ctx = obtainShellContext()
        val core = PhoneDesktopCore(ctx)
        val worker = Thread({ serve(core) }, "pa-phone-desktop-main").apply { isDaemon = true }
        worker.start()
        runCatching { Looper.loop() }
        core.release()
        exitProcess(0)
    }

    @SuppressLint("PrivateApi")
    private fun obtainShellContext(): Context {
        val atClass = Class.forName("android.app.ActivityThread")
        val thread = atClass.getMethod("systemMain").invoke(null)
        val sysCtx = atClass.getMethod("getSystemContext").invoke(thread) as Context
        return runCatching {
            sysCtx.createPackageContext("com.android.shell", Context.CONTEXT_IGNORE_SECURITY)
        }.getOrDefault(sysCtx)
    }

    private fun serve(core: PhoneDesktopCore) {
        val input = DataInputStream(BufferedInputStream(System.`in`))
        val output = DataOutputStream(FileOutputStream(FileDescriptor.out))
        try {
            output.write(MAGIC)
            output.flush()
            while (true) {
                val len = try {
                    input.readInt()
                } catch (_: Throwable) {
                    break
                }
                if (len <= 0 || len > 1_048_576) break
                val reqBytes = ByteArray(len)
                input.readFully(reqBytes)
                val req = runCatching { JSONObject(String(reqBytes, Charsets.UTF_8)) }.getOrNull() ?: JSONObject()
                val (respJson, bin) = core.execute(req)
                val jsonBytes = respJson.toString().toByteArray(Charsets.UTF_8)
                output.writeInt(jsonBytes.size)
                output.write(jsonBytes)
                output.writeInt(bin?.size ?: 0)
                if (bin != null && bin.isNotEmpty()) output.write(bin)
                output.flush()
            }
        } catch (_: Throwable) {
            // Stream closed; fall through to cleanup.
        } finally {
            core.release()
            exitProcess(0)
        }
    }
}

internal class PhoneDesktopCore(private val context: Context) {
    private val lock = ReentrantLock()
    private val displayManager: DisplayManager by lazy {
        context.getSystemService(DisplayManager::class.java)
    }

    private var virtualDisplay: VirtualDisplay? = null
    private var imageReader: ImageReader? = null
    private var width: Int = 0
    private var height: Int = 0
    private var lastJpeg: ByteArray? = null
    private var captureScope = ""

    fun execute(req: JSONObject): Pair<JSONObject, ByteArray?> = lock.withLock {
        val op = req.optString("op", "")
        return try {
            if (req.has("expectedPackage")) {
                val state = inspectDisplay()
                if (!state.optBoolean("ok")) return state to null
                if (state.optString("package") != req.optString("expectedPackage") || state.optInt("taskId") != req.optInt("expectedTask") || state.optString("activity") != req.optString("expectedActivity"))
                    return err("phone_target_changed") to null
                val denied = req.getJSONArray("deniedPackages")
                val packages = state.getJSONArray("visiblePackages")
                for (i in 0 until denied.length()) {
                    val pkg = denied.getString(i)
                    if ((op == "launchApp" && req.optString("package") == pkg) ||
                        (0 until packages.length()).any { packages.getString(it) == pkg })
                        return err("phone_app_denied") to null
                }
            }
            when (op) {
                "inspect" -> inspectDisplay() to null
                "probe" -> ok().apply {
                    put("uid", Process.myUid())
                    put("sdk", Build.VERSION.SDK_INT)
                    put("displayId", virtualDisplay?.display?.displayId ?: -1)
                    put("width", width)
                    put("height", height)
                } to null
                "create" -> createDisplay(
                    req.optInt("width", 720),
                    req.optInt("height", 1560),
                    req.optInt("dpi", 320),
                ) to null
                "launchApp" -> launchApp(req.optString("package", "")) to null
                "capture" -> {
                    if (req.has("expectedPackage")) {
                        val scope = req.optString("expectedPackage") + ":" + req.optString("expectedActivity") + ":" + req.optInt("expectedTask")
                        if (captureScope != scope) {
                            captureScope = scope
                            lastJpeg = null
                        }
                    }
                    val captured = captureFrame(req.optInt("quality", 70).coerceIn(30, 95))
                    if (req.has("expectedPackage")) {
                        val after = inspectDisplay()
                        if (!after.optBoolean("ok") || after.optString("package") != req.optString("expectedPackage") ||
                            after.optInt("taskId") != req.optInt("expectedTask") || after.optString("activity") != req.optString("expectedActivity")) {
                            lastJpeg = null
                            captureScope = ""
                            return err("phone_target_changed") to null
                        }
                    }
                    captured
                }
                "tap" -> injectTap(req.optDouble("x", -1.0).toFloat(), req.optDouble("y", -1.0).toFloat()) to null
                "swipe" -> injectSwipe(
                    req.optDouble("x1", -1.0).toFloat(),
                    req.optDouble("y1", -1.0).toFloat(),
                    req.optDouble("x2", -1.0).toFloat(),
                    req.optDouble("y2", -1.0).toFloat(),
                    req.optLong("durationMs", 260L).coerceIn(60L, 1500L),
                ) to null
                "key" -> injectKey(req.optString("key", "back")) to null
                "inputText" -> injectText(req.optString("text", "")) to null
                "release" -> {
                    release()
                    ok() to null
                }
                else -> err("unknown_op:$op") to null
            }
        } catch (t: Throwable) {
            err(t.message ?: t.javaClass.simpleName) to null
        }
    }

    /** Shell UID can inspect tasks on the virtual display without reading the physical screen. */
    @SuppressLint("PrivateApi")
    private fun inspectDisplay(): JSONObject {
        val id = virtualDisplay?.display?.displayId ?: return err("display_not_ready")
        return try {
            val service = Class.forName("android.app.ActivityTaskManager").getMethod("getService").invoke(null)
            val method = service.javaClass.methods.first { it.name == "getTasks" && it.parameterTypes.size in 3..4 }
            val args = if (method.parameterTypes.size == 4) arrayOf<Any>(100, false, true, id)
                else arrayOf<Any>(100, false, true)
            val tasks = (method.invoke(service, *args) as List<*>).filterIsInstance<android.app.ActivityManager.RunningTaskInfo>()
                .filter { it.javaClass.getField("displayId").getInt(it) == id }
            val visible = tasks.filter { it.isVisible }
            if (visible.size > 1) return err("phone_multiple_windows")
            val top = visible.firstOrNull()
            if (top == null && tasks.isNotEmpty()) return err("phone_target_unknown")
            val pkg = top?.topActivity?.packageName.orEmpty()
            if (tasks.isNotEmpty() && pkg.isEmpty()) return err("phone_target_unknown")
            ok().put("package", pkg).put("taskId", top?.taskId ?: -1).put("activity", top?.topActivity?.flattenToString().orEmpty())
                .put("visiblePackages", org.json.JSONArray(visible.mapNotNull { it.topActivity?.packageName }))
        } catch (_: Throwable) { err("phone_target_unknown") }
    }

    private fun createDisplay(reqWidth: Int, reqHeight: Int, dpi: Int): JSONObject {
        if (Build.VERSION.SDK_INT < 34) return err("android_14_required")
        virtualDisplay?.let { existing ->
            val id = existing.display.displayId
            if (id > Display.DEFAULT_DISPLAY) {
                return ok().put("displayId", id).put("width", width).put("height", height)
            }
            release()
        }
        val w = reqWidth.coerceIn(360, 1440)
        val h = reqHeight.coerceIn(640, 3200)
        val flags = resolveFlags() ?: return err("virtual_display_flags_unsupported")
        val reader = ImageReader.newInstance(w, h, PixelFormat.RGBA_8888, 3)
        return try {
            val vd = displayManager.createVirtualDisplay(
                "pa-phone-desktop",
                w,
                h,
                dpi.coerceIn(160, 480),
                reader.surface,
                flags,
            )
            val id = vd.display.displayId
            if (id <= Display.DEFAULT_DISPLAY) {
                vd.release()
                reader.close()
                return err("invalid_display_id")
            }
            virtualDisplay = vd
            imageReader = reader
            width = w
            height = h
            lastJpeg = null
            runCatching { setImePolicyHide(id) }
            ok().put("displayId", id).put("width", w).put("height", h)
        } catch (t: Throwable) {
            runCatching { reader.close() }
            err("create_failed:${t.message ?: t.javaClass.simpleName}")
        }
    }

    private fun launchApp(packageName: String): JSONObject {
        if (packageName.isBlank()) return err("missing_package")
        if (virtualDisplay == null) {
            val created = createDisplay(720, 1560, 320)
            if (!created.optBoolean("ok")) return created
        }
        val displayId = virtualDisplay?.display?.displayId ?: return err("display_not_ready")
        val launchIntent = context.packageManager.getLaunchIntentForPackage(packageName)
            ?: return err("app_not_launchable:$packageName")
        val component = launchIntent.component?.flattenToShortString()
            ?: return err("app_component_missing:$packageName")
        val proc = ProcessBuilder(
            "am",
            "start",
            "--display",
            displayId.toString(),
            "-a",
            Intent.ACTION_MAIN,
            "-c",
            Intent.CATEGORY_LAUNCHER,
            "-n",
            component,
        ).redirectErrorStream(true).start()
        val output = proc.inputStream.bufferedReader().readText().trim()
        val exit = proc.waitFor()
        if (exit != 0) {
            return err("am_start_failed:$exit:$output")
        }
        return ok().put("displayId", displayId).put("package", packageName).put("component", component)
    }

    private fun captureFrame(quality: Int): Pair<JSONObject, ByteArray?> {
        val reader = imageReader ?: return err("display_not_ready") to null
        val displayId = virtualDisplay?.display?.displayId ?: return err("display_not_ready") to null
        val image = reader.acquireLatestImage()
        if (image != null) {
            try {
                val plane = image.planes[0]
                val pixelStride = plane.pixelStride
                val rowStride = plane.rowStride
                val rowPadding = rowStride - pixelStride * width
                val padded = Bitmap.createBitmap(width + rowPadding / pixelStride, height, Bitmap.Config.ARGB_8888)
                padded.copyPixelsFromBuffer(plane.buffer)
                val cropped = if (rowPadding > 0) {
                    Bitmap.createBitmap(padded, 0, 0, width, height).also { padded.recycle() }
                } else {
                    padded
                }
                val out = ByteArrayOutputStream()
                cropped.compress(Bitmap.CompressFormat.JPEG, quality, out)
                cropped.recycle()
                lastJpeg = out.toByteArray()
            } finally {
                image.close()
            }
        }
        val jpeg = lastJpeg
        val meta = ok().put("displayId", displayId).put("width", width).put("height", height)
        if (jpeg == null) {
            meta.put("waiting", true)
        }
        return meta to jpeg
    }

    private fun injectTap(x: Float, y: Float): JSONObject {
        if (x < 0f || y < 0f) return err("invalid_coords")
        val now = SystemClock.uptimeMillis()
        val down = MotionEvent.obtain(now, now, MotionEvent.ACTION_DOWN, x, y, 0).apply {
            source = InputDevice.SOURCE_TOUCHSCREEN
        }
        val up = MotionEvent.obtain(now, now + 45L, MotionEvent.ACTION_UP, x, y, 0).apply {
            source = InputDevice.SOURCE_TOUCHSCREEN
        }
        try {
            injectInputEvent(down)
            Thread.sleep(45L)
            injectInputEvent(up)
        } finally {
            down.recycle()
            up.recycle()
        }
        return ok()
    }

    private fun injectSwipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long): JSONObject {
        if (x1 < 0f || y1 < 0f || x2 < 0f || y2 < 0f) return err("invalid_coords")
        val downTime = SystemClock.uptimeMillis()
        val steps = (durationMs / 16L).toInt().coerceIn(4, 30)
        val down = MotionEvent.obtain(downTime, downTime, MotionEvent.ACTION_DOWN, x1, y1, 0).apply {
            source = InputDevice.SOURCE_TOUCHSCREEN
        }
        try {
            injectInputEvent(down)
            for (i in 1..steps) {
                val t = i.toFloat() / steps.toFloat()
                Thread.sleep(durationMs / steps)
                val move = MotionEvent.obtain(
                    downTime,
                    SystemClock.uptimeMillis(),
                    MotionEvent.ACTION_MOVE,
                    x1 + (x2 - x1) * t,
                    y1 + (y2 - y1) * t,
                    0,
                ).apply { source = InputDevice.SOURCE_TOUCHSCREEN }
                try {
                    injectInputEvent(move)
                } finally {
                    move.recycle()
                }
            }
            val up = MotionEvent.obtain(
                downTime,
                SystemClock.uptimeMillis(),
                MotionEvent.ACTION_UP,
                x2,
                y2,
                0,
            ).apply { source = InputDevice.SOURCE_TOUCHSCREEN }
            try {
                injectInputEvent(up)
            } finally {
                up.recycle()
            }
        } finally {
            down.recycle()
        }
        return ok()
    }

    private fun injectKey(name: String): JSONObject {
        val keyCode = when (name.lowercase()) {
            "back" -> KeyEvent.KEYCODE_BACK
            "home" -> KeyEvent.KEYCODE_HOME
            "enter" -> KeyEvent.KEYCODE_ENTER
            "del", "backspace" -> KeyEvent.KEYCODE_DEL
            "recents", "app_switch" -> KeyEvent.KEYCODE_APP_SWITCH
            else -> return err("unknown_key:$name")
        }
        val now = SystemClock.uptimeMillis()
        val down = KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0).apply {
            source = InputDevice.SOURCE_KEYBOARD
        }
        val up = KeyEvent(now, now + 30L, KeyEvent.ACTION_UP, keyCode, 0).apply {
            source = InputDevice.SOURCE_KEYBOARD
        }
        injectInputEvent(down)
        Thread.sleep(30L)
        injectInputEvent(up)
        return ok()
    }

    private fun injectText(text: String): JSONObject {
        if (text.isEmpty()) return ok()
        val displayId = virtualDisplay?.display?.displayId ?: return err("display_not_ready")
        val sanitized = text.replace(" ", "%s")
        val exit = ProcessBuilder("input", "-d", displayId.toString(), "text", sanitized)
            .redirectErrorStream(true)
            .start()
            .waitFor()
        return if (exit == 0) ok() else err("input_text_failed:$exit")
    }

    fun release() {
        runCatching { virtualDisplay?.release() }
        runCatching { imageReader?.close() }
        virtualDisplay = null
        imageReader = null
        width = 0
        height = 0
        lastJpeg = null
    }

    @SuppressLint("BlockedPrivateApi")
    private fun injectInputEvent(event: InputEvent) {
        val displayId = virtualDisplay?.display?.displayId ?: throw IllegalStateException("display_not_ready")
        InputEvent::class.java
            .getDeclaredMethod("setDisplayId", Int::class.javaPrimitiveType)
            .apply { isAccessible = true }
            .invoke(event, displayId)
        val im = context.getSystemService(InputManager::class.java)
        val accepted = InputManager::class.java
            .getMethod("injectInputEvent", InputEvent::class.java, Int::class.javaPrimitiveType)
            .invoke(im, event, 2) == true
        if (!accepted) throw IllegalStateException("input_rejected")
    }

    private fun resolveFlags(): Int? = runCatching {
        FLAG_NAMES.fold(0) { bits, name ->
            bits or DisplayManager::class.java.getDeclaredField("VIRTUAL_DISPLAY_FLAG_$name").getInt(null)
        }
    }.getOrNull()

    private fun setImePolicyHide(displayId: Int) {
        val sm = Class.forName("android.os.ServiceManager")
        val binder = sm.getMethod("getService", String::class.java).invoke(null, "window") as IBinder
        val wm = Class.forName("android.view.IWindowManager\$Stub")
            .getMethod("asInterface", IBinder::class.java)
            .invoke(null, binder)
        wm.javaClass
            .getMethod("setDisplayImePolicy", Int::class.javaPrimitiveType, Int::class.javaPrimitiveType)
            .invoke(wm, displayId, 2)
    }

    private fun ok() = JSONObject().put("ok", true)
    private fun err(code: String) = JSONObject().put("ok", false).put("error", code)

    companion object {
        private val FLAG_NAMES = listOf(
            "PUBLIC",
            "OWN_CONTENT_ONLY",
            "SUPPORTS_TOUCH",
            "DESTROY_CONTENT_ON_REMOVAL",
            "TRUSTED",
            "OWN_FOCUS",
            "STEAL_TOP_FOCUS_DISABLED",
        )
    }
}
