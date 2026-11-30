package dev.personalagent.personal_agent_mobile

import android.content.Context
import android.content.Intent
import android.os.Build
import android.provider.Settings
import io.github.muntashirakon.adb.AbsAdbConnectionManager
import io.github.muntashirakon.adb.AdbStream
import io.github.muntashirakon.adb.android.AdbMdns
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.DataInputStream
import java.io.DataOutputStream
import java.io.File
import java.net.InetAddress
import java.security.PrivateKey
import java.security.cert.Certificate
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock
import kotlin.concurrent.thread

/**
 * Self-ADB (built-in Android Wireless Debugging) manager:
 * zero third-party apps required! Discovers the system Wireless Debugging pairing
 * & connect ports via mDNS, pairs once with a 6-digit code, connects to local `adbd`,
 * launches `PhoneDesktopMain` via `app_process` in Shell UID, and manages the
 * loopback HTTP bridge for the embedded PRoot DSH CLI Agent.
 */
class PhoneAdbManager(private val context: Context) {
    companion object {
        @Volatile private var instance: PhoneAdbManager? = null

        fun sharedManager(context: Context): PhoneAdbManager {
            return instance ?: synchronized(this) {
                instance ?: PhoneAdbManager(context.applicationContext).also { instance = it }
            }
        }
    }

    private val keys = PhoneAdbKeyStore(context)
    private val pairedFlag = File(File(context.filesDir, "phone-adb"), "paired").apply { parentFile?.mkdirs() }
    private val rpcLock = ReentrantLock()
    val policy = PhoneControlPolicy(context)
    private val bridgeServer = PhoneDesktopBridgeServer(context, this)

    private val adbManager = object : AbsAdbConnectionManager() {
        init {
            setApi(Build.VERSION.SDK_INT)
            setTimeout(10, TimeUnit.SECONDS)
        }
        override fun getPrivateKey(): PrivateKey = keys.privateKey()
        override fun getCertificate(): Certificate = keys.certificate()
        override fun getDeviceName(): String = "pa-embedded"
    }

    @Volatile private var pairingMdns: AdbMdns? = null
    @Volatile private var connectMdns: AdbMdns? = null
    @Volatile private var discoveredPairHost: String? = null
    @Volatile private var discoveredPairPort: Int = 0
    @Volatile private var discoveredConnectHost: String? = null
    @Volatile private var discoveredConnectPort: Int = 0

    @Volatile private var shellStream: AdbStream? = null
    @Volatile private var streamIn: DataInputStream? = null
    @Volatile private var streamOut: DataOutputStream? = null

    @Volatile private var displayId: Int = -1
    @Volatile private var displayWidth: Int = 0
    @Volatile private var displayHeight: Int = 0
    @Volatile private var lastError: String? = null
    private val preferences = context.getSharedPreferences("phone-desktop", Context.MODE_PRIVATE)

    init {
        // The control plane must exist even while the display is stopped. Replace
        // stale discovery left by an APK update or process death on every launch.
        bridgeServer.start()
        if (preferences.getBoolean("restore_enabled", false)) {
            thread(name = "phone-desktop-restore", isDaemon = true) {
                runCatching {
                    startDiscovery()
                    startDisplay()
                }.onFailure { lastError = it.message ?: "restore_failed" }
            }
        }
    }

    fun isAndroidSupported(): Boolean = Build.VERSION.SDK_INT >= 34

    fun isPaired(): Boolean = pairedFlag.exists()

    fun isWirelessDebuggingEnabled(): Boolean? = runCatching {
        if (Build.VERSION.SDK_INT >= 36) return@runCatching null
        Settings.Global.getInt(context.contentResolver, "adb_wifi_enabled", 0) == 1
    }.getOrDefault(null)

    fun isDisplayActive(): Boolean = displayId > 0 && shellStream != null && !shellStream!!.isClosed

    fun statusMap(): Map<String, Any?> = mapOf(
        "android_ok" to isAndroidSupported(),
        "sdk_int" to Build.VERSION.SDK_INT,
        "wireless_debugging" to isWirelessDebuggingEnabled(),
        "paired" to isPaired(),
        "pair_port" to discoveredPairPort,
        "connect_port" to discoveredConnectPort,
        "connected" to (shellStream != null && !shellStream!!.isClosed),
        "display_active" to isDisplayActive(),
        "display_id" to displayId,
        "width" to displayWidth,
        "height" to displayHeight,
        "bridge_port" to bridgeServer.port,
        "last_error" to lastError,
        "restore_enabled" to preferences.getBoolean("restore_enabled", false),
        "screen_locked" to (context.getSystemService(Context.KEYGUARD_SERVICE) as android.app.KeyguardManager).isKeyguardLocked,
    )

    fun startDiscovery(): Map<String, Any?> {
        stopDiscovery()
        discoveredPairPort = 0
        discoveredPairHost = null
        pairingMdns = AdbMdns(context, AdbMdns.SERVICE_TYPE_TLS_PAIRING) { addr: InetAddress?, port: Int ->
            if (port in 1..65535) {
                discoveredPairHost = addr?.hostAddress ?: "127.0.0.1"
                discoveredPairPort = port
                android.util.Log.i("PhoneAdbManager", "mDNS pairing port=$port host=$discoveredPairHost")
            }
        }.also { it.start() }
        connectMdns = AdbMdns(context, AdbMdns.SERVICE_TYPE_TLS_CONNECT) { addr: InetAddress?, port: Int ->
            if (port in 1..65535) {
                discoveredConnectHost = addr?.hostAddress ?: "127.0.0.1"
                discoveredConnectPort = port
                android.util.Log.i("PhoneAdbManager", "mDNS connect port=$port host=$discoveredConnectHost")
            }
        }.also { it.start() }
        return mapOf("ok" to true)
    }

    fun stopDiscovery() {
        runCatching { pairingMdns?.stop() }
        runCatching { connectMdns?.stop() }
        pairingMdns = null
        connectMdns = null
    }

    fun openWirelessDebuggingSettings(): Boolean {
        val intents = listOf(
            Intent("android.settings.APPLICATION_DEVELOPMENT_SETTINGS"),
            Intent(Settings.ACTION_APPLICATION_DEVELOPMENT_SETTINGS),
            Intent(Settings.ACTION_SETTINGS),
        )
        for (intent in intents) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            val ok = runCatching {
                context.startActivity(intent)
                true
            }.getOrDefault(false)
            if (ok) return true
        }
        return false
    }

    fun pair(code: String, manualPort: Int?): Map<String, Any?> {
        val trimmed = code.trim()
        if (!trimmed.matches(Regex("\\d{6}"))) {
            return mapOf("ok" to false, "error" to "invalid_code")
        }
        val targetPort = manualPort ?: discoveredPairPort
        if (targetPort !in 1..65535) {
            return mapOf("ok" to false, "error" to "pair_port_missing")
        }
        val host = if (manualPort != null) "127.0.0.1" else (discoveredPairHost ?: "127.0.0.1")
        android.util.Log.i("PhoneAdbManager", "pairing host=$host port=$targetPort manual=${manualPort != null}")
        return try {
            val ok = adbManager.pair(host, targetPort, trimmed)
            android.util.Log.i("PhoneAdbManager", "pairing result ok=$ok port=$targetPort")
            if (ok) {
                pairedFlag.writeText("ok")
                lastError = null
            } else {
                lastError = "pair_rejected"
            }
            mapOf("ok" to ok, "error" to if (ok) null else "pair_rejected")
        } catch (t: Throwable) {
            android.util.Log.w("PhoneAdbManager", "pairing error port=$targetPort: ${t.javaClass.simpleName}: ${t.message}")
            lastError = t.message ?: t.javaClass.simpleName
            mapOf("ok" to false, "error" to lastError)
        }
    }

    fun startDisplay(width: Int = 720, height: Int = 1560, dpi: Int = 320, manualConnectPort: Int? = null): JSONObject =
        rpcLock.withLock {
            if (!ensureShellConnected(manualConnectPort)) {
                return errJson(lastError ?: "adb_connect_failed")
            }
            val (resp, _) = sendRpcLocked(
                JSONObject()
                    .put("op", "create")
                    .put("width", width)
                    .put("height", height)
                    .put("dpi", dpi),
            )
            if (resp.optBoolean("ok")) {
                displayId = resp.optInt("displayId", -1)
                displayWidth = resp.optInt("width", width)
                displayHeight = resp.optInt("height", height)
                lastError = null
                bridgeServer.start()
                preferences.edit().putBoolean("restore_enabled", true).apply()
            } else {
                lastError = resp.optString("error", "create_failed")
            }
            return resp
        }

    fun stopDisplay(): JSONObject = rpcLock.withLock {
        policy.invalidate()
        preferences.edit().putBoolean("restore_enabled", false).apply()
        val resp = if (shellStream != null && !shellStream!!.isClosed) {
            sendRpcLocked(JSONObject().put("op", "release")).first
        } else {
            JSONObject().put("ok", true)
        }
        closeShellLocked()
        return resp
    }

    fun agentStart(): JSONObject = rpcLock.withLock {
        if (!preferences.getBoolean("restore_enabled", false)) return errJson("phone_control_disabled")
        return startDisplay()
    }

    /** All HTTP agent actions, including screenshots, pass through this boundary. */
    fun agentExecute(op: String, args: JSONObject): Pair<JSONObject, ByteArray?> {
        val revision = policy.revision
        val state = rpcLock.withLock {
            if (!preferences.getBoolean("restore_enabled", false) || !isDisplayActive())
                return errJson("phone_control_disabled") to null
            sendRpcLocked(JSONObject().put("op", "inspect")).first
        }
        if (!state.optBoolean("ok")) return state to null
        val current = state.optString("package")
        val target = if (op == "launchApp") args.optString("package") else current
        if (target.isEmpty()) return errJson("phone_target_unknown") to null
        if (policy.ruleFor(target) == "deny" || policy.ruleFor(current) == "deny")
            return errJson("phone_app_denied") to null
        if (!policy.authorize(target, op, args)) return errJson("phone_operation_not_approved") to null
        return rpcLock.withLock {
            if (revision != policy.revision || !preferences.getBoolean("restore_enabled", false))
                return errJson("phone_policy_changed") to null
            val request = JSONObject(args.toString()).put("op", op)
                .put("expectedPackage", current).put("expectedTask", state.optInt("taskId", -1))
                .put("expectedActivity", state.optString("activity"))
                .put("deniedPackages", org.json.JSONArray(policy.rules().filterValues { it == "deny" }.keys.toList()))
            sendRpcLocked(request)
        }
    }

    fun launchApp(packageName: String): JSONObject = rpcLock.withLock {
        if (!ensureShellConnected(null)) return errJson(lastError ?: "adb_connect_failed")
        val (resp, _) = sendRpcLocked(
            JSONObject().put("op", "launchApp").put("package", packageName),
        )
        if (resp.optBoolean("ok")) {
            val id = resp.optInt("displayId", displayId)
            if (id > 0) {
                displayId = id
                if (displayWidth == 0) displayWidth = 720
                if (displayHeight == 0) displayHeight = 1560
                bridgeServer.start()
                preferences.edit().putBoolean("restore_enabled", true).apply()
            }
            lastError = null
        } else {
            lastError = resp.optString("error", "launch_failed")
        }
        return resp
    }

    fun captureFrame(quality: Int = 70): Pair<JSONObject, ByteArray?> = rpcLock.withLock {
        if (!isDisplayActive()) return errJson("display_not_ready") to null
        return sendRpcLocked(JSONObject().put("op", "capture").put("quality", quality))
    }

    fun tap(x: Float, y: Float): JSONObject = rpcLock.withLock {
        if (!isDisplayActive()) return errJson("display_not_ready")
        return sendRpcLocked(JSONObject().put("op", "tap").put("x", x.toDouble()).put("y", y.toDouble())).first
    }

    fun swipe(x1: Float, y1: Float, x2: Float, y2: Float, durationMs: Long = 260L): JSONObject = rpcLock.withLock {
        if (!isDisplayActive()) return errJson("display_not_ready")
        return sendRpcLocked(
            JSONObject()
                .put("op", "swipe")
                .put("x1", x1.toDouble())
                .put("y1", y1.toDouble())
                .put("x2", x2.toDouble())
                .put("y2", y2.toDouble())
                .put("durationMs", durationMs),
        ).first
    }

    fun key(name: String): JSONObject = rpcLock.withLock {
        if (!isDisplayActive()) return errJson("display_not_ready")
        return sendRpcLocked(JSONObject().put("op", "key").put("key", name)).first
    }

    fun inputText(text: String): JSONObject = rpcLock.withLock {
        if (!isDisplayActive()) return errJson("display_not_ready")
        return sendRpcLocked(JSONObject().put("op", "inputText").put("text", text)).first
    }

    fun appIcon(packageName: String): ByteArray? = runCatching {
        val drawable = context.packageManager.getApplicationIcon(packageName)
        val bitmap = android.graphics.Bitmap.createBitmap(96, 96, android.graphics.Bitmap.Config.ARGB_8888)
        try {
            drawable.setBounds(0, 0, 96, 96)
            drawable.draw(android.graphics.Canvas(bitmap))
            java.io.ByteArrayOutputStream().use { out ->
                bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, out)
                out.toByteArray()
            }
        } finally { bitmap.recycle() }
    }.getOrNull()

    fun listLaunchableApps(): List<Map<String, String>> {
        val pm = context.packageManager
        val intent = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val resolved = pm.queryIntentActivities(intent, 0)
        val seen = HashSet<String>()
        val items = ArrayList<Map<String, String>>()
        for (info in resolved) {
            val pkg = info.activityInfo?.packageName ?: continue
            if (pkg == context.packageName || !seen.add(pkg)) continue
            val label = info.loadLabel(pm)?.toString()?.trim().orEmpty().ifEmpty { pkg }
            items.add(mapOf("package" to pkg, "label" to label))
        }
        items.sortBy { it["label"]?.lowercase() }
        return items
    }

    private fun ensureShellConnected(manualConnectPort: Int?): Boolean {
        if (shellStream != null && !shellStream!!.isClosed) return true
        if (!isAndroidSupported()) {
            lastError = "android_14_required"
            return false
        }
        if (!isPaired()) {
            lastError = "adb_not_paired"
            return false
        }
        closeShellLocked()
        return try {
            runCatching { adbManager.disconnect() }
            val connected = when {
                manualConnectPort != null && manualConnectPort in 1..65535 ->
                    adbManager.connect("127.0.0.1", manualConnectPort)
                discoveredConnectPort in 1..65535 ->
                    runCatching { adbManager.connect(discoveredConnectHost ?: "127.0.0.1", discoveredConnectPort) }
                        .getOrDefault(false) || adbManager.autoConnect(context, 8000L)
                else -> adbManager.autoConnect(context, 8000L)
            }
            if (!connected && !adbManager.isConnected) {
                lastError = "adb_connect_failed"
                return false
            }
            val info = context.applicationInfo
            val paths = buildList {
                add(info.sourceDir)
                info.splitSourceDirs?.let { addAll(it) }
            }
            val cp = paths.joinToString(":") { it.replace("'", "'\\''") }
            val cmd = "CLASSPATH='$cp' exec /system/bin/app_process /system/bin ${PhoneDesktopMain::class.java.name}"
            val stream = adbManager.openStream("shell:$cmd")
            val din = DataInputStream(BufferedInputStream(stream.openInputStream()))
            val dout = DataOutputStream(stream.openOutputStream())

            // Wait for 4-byte magic "PAVD" (skipping any shell banner bytes before it)
            if (!readUntilMagic(din, PhoneDesktopMain.MAGIC)) {
                runCatching { stream.close() }
                lastError = "app_process_handshake_failed"
                return false
            }
            shellStream = stream
            streamIn = din
            streamOut = dout
            lastError = null
            true
        } catch (t: Throwable) {
            lastError = t.message ?: t.javaClass.simpleName
            closeShellLocked()
            false
        }
    }

    private fun readUntilMagic(input: DataInputStream, magic: ByteArray): Boolean {
        var matched = 0
        var scanned = 0
        while (scanned < 8192) {
            val b = input.read()
            if (b < 0) return false
            scanned++
            if (b.toByte() == magic[matched]) {
                matched++
                if (matched == magic.size) return true
            } else {
                matched = if (b.toByte() == magic[0]) 1 else 0
            }
        }
        return false
    }

    private fun sendRpcLocked(req: JSONObject): Pair<JSONObject, ByteArray?> {
        val din = streamIn ?: return errJson("adb_disconnected") to null
        val dout = streamOut ?: return errJson("adb_disconnected") to null
        return try {
            val bytes = req.toString().toByteArray(Charsets.UTF_8)
            dout.writeInt(bytes.size)
            dout.write(bytes)
            dout.flush()
            val jsonLen = din.readInt()
            if (jsonLen <= 0 || jsonLen > 2_097_152) {
                closeShellLocked()
                return errJson("protocol_error") to null
            }
            val jsonBytes = ByteArray(jsonLen)
            din.readFully(jsonBytes)
            val binLen = din.readInt()
            val binBytes = if (binLen > 0 && binLen <= 8_388_608) {
                ByteArray(binLen).also { din.readFully(it) }
            } else {
                null
            }
            JSONObject(String(jsonBytes, Charsets.UTF_8)) to binBytes
        } catch (t: Throwable) {
            closeShellLocked()
            errJson("rpc_failed:${t.message ?: t.javaClass.simpleName}") to null
        }
    }

    private fun closeShellLocked() {
        runCatching { shellStream?.close() }
        shellStream = null
        streamIn = null
        streamOut = null
        displayId = -1
        displayWidth = 0
        displayHeight = 0
    }

    private fun errJson(code: String) = JSONObject().put("ok", false).put("error", code)
}
