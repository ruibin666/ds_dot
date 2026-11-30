package dev.personalagent.personal_agent_mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.IBinder
import android.os.PowerManager
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.util.ArrayDeque
import java.util.TimeZone
import kotlin.concurrent.thread

/**
 * Foreground service hosting the embedded Personal Agent Gateway inside PRoot with:
 * - Dynamic DNS sync via ConnectivityManager (live updates on Wi-Fi / cellular switches)
 * - System timezone injection (TZ)
 * - Stray process & proot-tmp cleanup on start/stop
 * - Notification Stop action + WakeLock + background policy logging
 */
class GatewayForegroundService : Service() {
    companion object {
        const val ACTION_START = "dev.personalagent.action.START_GATEWAY"
        const val ACTION_ENSURE = "dev.personalagent.action.ENSURE_GATEWAY"
        const val ACTION_STOP = "dev.personalagent.action.STOP_GATEWAY"
        const val EXTRA_PROFILE = "profile"
        const val EXTRA_PORT = "port"
        const val EXTRA_VNC_PORT = "vnc_port"

        private const val CHANNEL_ID = "personal_agent_runtime"
        private const val NOTIFICATION_ID = 1001
        private const val MAX_LOGS = 200
        private var instance: GatewayForegroundService? = null
        fun refreshLanguage() {
            if (running) instance?.startAsForeground(activeProfile, activePort)
        }

        @Volatile var running: Boolean = false
        @Volatile var activeProfile: String = "stopped"
        @Volatile var activePort: Int = 0
        @Volatile var activeVncPort: Int = 0
        @Volatile var lastError: String? = null
        private val logRing = ArrayDeque<String>(MAX_LOGS)

        fun appendLog(line: String) {
            synchronized(logRing) {
                if (logRing.size >= MAX_LOGS) logRing.removeFirst()
                logRing.addLast(line)
            }
        }

        fun snapshotLogs(): List<String> = synchronized(logRing) { logRing.toList() }

        fun statusMap(): Map<String, Any?> = mapOf(
            "running" to running,
            "profile" to activeProfile,
            "port" to activePort,
            "vnc_port" to activeVncPort,
            "hitl_connected" to GatewayHitlMonitor.connected,
            "last_error" to lastError,
            "recent_logs" to snapshotLogs(),
        )
    }

    private val handler = Handler(Looper.getMainLooper())
    private val recoveryPrefs by lazy { getSharedPreferences("gateway-recovery", MODE_PRIVATE) }
    private var restartAttempts = 0
    private var restart: Runnable? = null
    private var gatewayProcess: Process? = null
    private var wakeLock: PowerManager.WakeLock? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var hitlMonitor: GatewayHitlMonitor? = null

    override fun onCreate() {
        super.onCreate()
        AppStrings.init(this)
        instance = this
        // A sticky Gateway restart can happen before Flutter creates an Activity.
        PhoneAdbManager.sharedManager(this)
        DeviceBridgeManager.sharedManager(this)
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                recoveryPrefs.edit().putBoolean("enabled", false).putBoolean("user_stopped", true).commit()
                cancelRestart()
                stopRuntimeProcess()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_START, ACTION_ENSURE, null -> {
                val profile = intent?.getStringExtra(EXTRA_PROFILE) ?: recoveryPrefs.getString("profile", "linux-cli")!!
                val port = intent?.getIntExtra(EXTRA_PORT, 0) ?: recoveryPrefs.getInt("port", 0)
                val vncPort = intent?.getIntExtra(EXTRA_VNC_PORT, 6080) ?: recoveryPrefs.getInt("vnc_port", 6080)
                // ENSURE is also delivered via startForegroundService. Complete
                // that contract before every early return, including user-stop.
                startAsForeground(profile, port)
                val explicit = intent?.action == ACTION_START
                if ((!explicit && recoveryPrefs.getBoolean("user_stopped", false)) ||
                    (intent == null && !recoveryPrefs.getBoolean("enabled", false))) {
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                    return START_NOT_STICKY
                }
                if (!explicit && (gatewayProcess?.isAlive == true || restart != null)) return START_STICKY
                if (!explicit && restartAttempts >= 3) return START_STICKY
                recoveryPrefs.edit().putBoolean("enabled", true).putBoolean("user_stopped", false)
                    .putString("profile", profile).putInt("port", port).putInt("vnc_port", vncPort).commit()
                if (explicit) restartAttempts = 0
                cancelRestart()
                launchRuntime(profile, port, vncPort)
                return START_STICKY
            }
        }
        return START_NOT_STICKY
    }

    override fun onDestroy() {
        instance = null
        cancelRestart()
        handler.removeCallbacksAndMessages(null)
        // ACTION_STOP already reaped the old runtime; do not reap a new installer.
        if (gatewayProcess != null) stopRuntimeProcess()
        super.onDestroy()
    }

    override fun onTimeout(startId: Int, fgsType: Int) {
        appendLog("[service] foreground timeout callback (fgsType=$fgsType); detaching foreground state safely")
        try {
            stopForeground(STOP_FOREGROUND_DETACH)
        } catch (_: Throwable) {}
    }

    private fun startAsForeground(profile: String, port: Int) {
        val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val channel = NotificationChannel(
            CHANNEL_ID,
            AppStrings.text("本地引擎", "Local engine"),
            NotificationManager.IMPORTANCE_LOW,
        )
        manager.createNotificationChannel(channel)

        val openIntent = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val stopIntent = PendingIntent.getService(
            this,
            1,
            Intent(this, GatewayForegroundService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val portLabel = if (port == 0) AppStrings.text("自动端口", "Automatic port") else "127.0.0.1:$port"
        val notification = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle(AppStrings.text("Personal Agent 本地引擎运行中", "Personal Agent local engine is running"))
            .setContentText(AppStrings.text("模式: $profile · $portLabel", "Mode: $profile · $portLabel"))
            .setSmallIcon(android.R.drawable.stat_notify_sync)
            .setContentIntent(openIntent)
            .addAction(Notification.Action.Builder(null, AppStrings.text("停止引擎", "Stop engine"), stopIntent).build())
            .setOngoing(true)
            .build()

        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE,
                )
            } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(
                    NOTIFICATION_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC,
                )
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
        } catch (t: Throwable) {
            appendLog("[service] startForeground fallback: ${t.javaClass.simpleName}: ${t.message}")
            manager.notify(NOTIFICATION_ID, notification)
        }
    }

    private fun launchRuntime(profile: String, port: Int, vncPort: Int) {
        stopRuntimeProcess()
        try { KernelUpdates.beforeLaunch(this) } catch (e: Exception) {
            failStart(AppStrings.text("内核更新恢复失败：${e.message}", "Runtime update recovery failed: ${e.message}"))
            return
        }
        lastError = null
        activeProfile = profile
        activePort = port
        activeVncPort = if (profile == "xfce-desktop") vncPort else 0

        val nativeLibDir = applicationInfo.nativeLibraryDir
        val prootBin = File(nativeLibDir, "libproot.so")
        val rootfsDir = File(filesDir, "rootfs/current")
        val kernelDir = File(filesDir, "kernel/current")
        val dshHomeDir = File(filesDir, "dsh-home").apply { mkdirs() }
        val prootTmp = File(cacheDir, "proot-tmp").apply { mkdirs() }

        // Clean any orphaned PRoot children & stale temp dirs from previous crashed runs.
        val reaped = RuntimeProcessCleanup.reapStrayProcesses(rootfsDir.absolutePath, kernelDir.absolutePath)
        val pruned = RuntimeProcessCleanup.pruneStaleTempDirs(prootTmp)
        if (reaped > 0 || pruned > 0) {
            appendLog("[runtime] cleanup: reaped=$reaped stray processes, pruned=$pruned proot-tmp dirs")
        }

        // Clear stale discovery file before launch so clients only match the newly started port/token.
        File(dshHomeDir, "runtime/gateway.json").delete()

        if (!prootBin.exists()) {
            failStart("Missing libproot.so in $nativeLibDir")
            return
        }
        if (!rootfsDir.exists()) {
            failStart("Rootfs not installed at ${rootfsDir.path}")
            return
        }
        if (!File(kernelDir, "dsh-cli/bin/ds-dot").exists()) {
            failStart("Kernel bundle not installed at ${kernelDir.path}")
            return
        }

        logBackgroundPolicy()
        syncResolvConf(rootfsDir)
        registerDnsWatcher(rootfsDir)
        acquireWakeLock()

        val tzId = TimeZone.getDefault().id.ifBlank { "Asia/Shanghai" }
        val desktopEnabled = profile == "xfce-desktop"
        val guestCmd = buildString {
            append("export PATH=/usr/local/bin:/usr/bin:/bin; ")
            append("export HOME=/root; ")
            append("export TZ='$tzId'; ")
            append("export DSH_HOME=/data/dsh-home; ")
            // Guest subprocesses cannot use Android's host cache path as their temp directory.
            append("export TMPDIR=/tmp TMP=/tmp TEMP=/tmp; ")
            append("export DS_DOT_RUNTIME=android-proot; ")
            append("export DS_DOT_IMMEDIATE_RESPONSE=1; ")
            append("export DS_DOT_PROFILE=$profile; ")
            append("export DS_DOT_WORKER_MODE=process; ")
            // PRoot --link2symlink rewrites fs.linkSync() in /tmp native-cache to .l2s.*.0001 symlinks,
            // causing Node.js to parse the ELF .node addon as JS ("Invalid or unexpected token").
            append("export NARB_DISABLE_NATIVE_CACHE=1; ")
            append("rm -rf /tmp/node-addon-native-custom-loader-* 2>/dev/null || true; ")
            append("export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt; ")
            append("export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt; ")
            if (desktopEnabled) {
                append(XfceHost.startupCommand(vncPort))
            }
            append("exec /usr/local/bin/node /opt/dsh-kernel/dsh-cli/bin/ds-dot gateway --port $port")
        }

        val cmd = listOf(
            prootBin.absolutePath,
            "--link2symlink",
            "-0",
            "-r", rootfsDir.absolutePath,
            "-b", "/dev",
            "-b", "/proc",
            "-b", "/sys",
            "-b", "${dshHomeDir.absolutePath}:/data/dsh-home",
            "-b", "${kernelDir.absolutePath}:/opt/dsh-kernel",
            "-w", "/data/dsh-home",
            "/bin/sh", "-c", guestCmd,
        )

        val pb = ProcessBuilder(cmd).redirectErrorStream(true)
        pb.environment().apply {
            put("PROOT_TMP_DIR", prootTmp.absolutePath)
            put("PROOT_LOADER", File(nativeLibDir, "libproot-loader.so").absolutePath)
            put("LD_LIBRARY_PATH", nativeLibDir)
        }

        try {
            XfceHost.initialize(applicationContext, vncPort, desktopEnabled)
            val proc = pb.start()
            gatewayProcess = proc
            // A killed Flutter installer must not leave an unconfirmed kernel running forever.
            val trial = KernelUpdates.pending(this)
            if (trial?.optString("phase") == "trial") {
                val trialVersion = trial.getString("version")
                handler.postDelayed({
                    // A previous trial's timer must never affect a newer process/service.
                    if (gatewayProcess !== proc) return@postDelayed
                    val pending = KernelUpdates.pending(this)
                    if (pending?.optString("phase") == "trial" && pending.optString("version") == trialVersion) {
                        stopRuntimeProcess()
                        try {
                            KernelUpdates.rollback(this)
                            appendLog("[runtime] unconfirmed kernel update rolled back")
                            if (pending.optBoolean("was_running")) launchRuntime(pending.optString("previous_profile", profile), port, vncPort)
                            else {
                                recoveryPrefs.edit().putBoolean("enabled", false).putBoolean("user_stopped", true).commit()
                                stopForeground(STOP_FOREGROUND_REMOVE)
                                stopSelf()
                            }
                        } catch (e: Exception) { failStart(AppStrings.text("内核回退失败：${e.message}", "Runtime rollback failed: ${e.message}")) }
                    }
                }, if (trial.optString("slot") == "rootfs") 120_000 else 60_000)
            }
            running = true
            appendLog("[runtime] started profile=$profile port=$port tz=$tzId")
            val monitor = hitlMonitor ?: GatewayHitlMonitor(applicationContext) { busy ->
                if (busy) acquireWakeLock() else releaseWakeLock()
            }.also { hitlMonitor = it }
            monitor.start()
            acquireWakeLock() // bounded startup lease; SSE releases it once idle

            val startedAt = SystemClock.elapsedRealtime()
            thread(name = "gateway-log-reader", isDaemon = true) {
                try {
                    BufferedReader(InputStreamReader(proc.inputStream)).useLines { lines ->
                        lines.forEach { appendLog(it) }
                    }
                } catch (_: Exception) {
                } finally {
                    val code = runCatching { proc.waitFor() }.getOrDefault(-1)
                    appendLog("[runtime] exited code=$code")
                    handler.post {
                        if (gatewayProcess === proc) {
                            stopRuntimeProcess()
                            File(filesDir, "dsh-home/runtime/gateway.json").delete()
                            if (SystemClock.elapsedRealtime() - startedAt >= 60_000L) restartAttempts = 0
                            scheduleRestart(profile, port, vncPort)
                        }
                    }
                }
            }
        } catch (e: Exception) {
            failStart("Failed to spawn PRoot gateway: ${e.message}")
        }
    }

    private fun cancelRestart() {
        restart?.let { handler.removeCallbacks(it) }
        restart = null
    }

    private fun scheduleRestart(profile: String, port: Int, vncPort: Int) {
        if (!recoveryPrefs.getBoolean("enabled", false)) return
        if (restartAttempts >= 3) {
            lastError = AppStrings.text("本地引擎连续退出，请重新启动", "Local engine repeatedly stopped. Restart it.")
            appendLog("[runtime] automatic restart limit reached")
            return
        }
        val delayMs = 1_000L shl restartAttempts++
        lastError = AppStrings.text("本地引擎正在恢复", "Recovering local engine")
        restart = Runnable {
            restart = null
            if (recoveryPrefs.getBoolean("enabled", false)) launchRuntime(profile, port, vncPort)
        }.also { handler.postDelayed(it, delayMs) }
        appendLog("[runtime] restarting after unexpected exit in ${delayMs}ms")
    }

    private fun syncResolvConf(rootfsDir: File, linkProperties: LinkProperties? = null) {
        val servers = mutableListOf<String>()
        runCatching {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
            val lp = linkProperties ?: cm.getLinkProperties(cm.activeNetwork)
            lp?.dnsServers?.forEach { addr ->
                val host = addr.hostAddress?.substringBefore('%')
                if (!host.isNullOrBlank() && host !in servers) servers.add(host)
            }
        }
        if (servers.isEmpty()) {
            servers.addAll(listOf("223.5.5.5", "1.1.1.1"))
        }
        val resolvFile = File(rootfsDir, "etc/resolv.conf")
        runCatching {
            resolvFile.parentFile?.mkdirs()
            val tmp = File(resolvFile.parentFile, "resolv.conf.tmp")
            tmp.writeText(servers.joinToString("\n") { "nameserver $it" } + "\n")
            tmp.renameTo(resolvFile)
            appendLog("[runtime] dns synced: ${servers.joinToString(", ")}")
        }
    }

    private fun registerDnsWatcher(rootfsDir: File) {
        unregisterDnsWatcher()
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onLinkPropertiesChanged(network: Network, linkProperties: LinkProperties) {
                syncResolvConf(rootfsDir, linkProperties)
            }

            override fun onBlockedStatusChanged(network: Network, blocked: Boolean) {
                if (blocked) {
                    appendLog("[runtime] WARNING: system blocked background network access; enable battery exemption")
                }
            }
        }
        runCatching {
            cm.registerDefaultNetworkCallback(cb)
            networkCallback = cb
        }
    }

    private fun unregisterDnsWatcher() {
        val cb = networkCallback ?: return
        networkCallback = null
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        runCatching { cm.unregisterNetworkCallback(cb) }
    }

    private fun logBackgroundPolicy() {
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        val exempt = pm.isIgnoringBatteryOptimizations(packageName)
        appendLog("[runtime] background policy: battery_exempt=$exempt manufacturer=${Build.MANUFACTURER}")
    }

    private fun failStart(message: String) {
        stopRuntimeProcess()
        lastError = message
        appendLog("[runtime] ERROR: $message")
    }

    private fun stopRuntimeProcess() {
        XfceHost.close()
        val proc = gatewayProcess
        gatewayProcess = null
        running = false
        activeProfile = "stopped"
        activeVncPort = 0
        hitlMonitor?.stop()
        unregisterDnsWatcher()
        if (proc != null) {
            runCatching { proc.destroy() }
            runCatching {
                if (proc.isAlive) proc.destroyForcibly()
            }
        }
        val rootfsDir = File(filesDir, "rootfs/current")
        val kernelDir = File(filesDir, "kernel/current")
        val prootTmp = File(cacheDir, "proot-tmp")
        RuntimeProcessCleanup.reapStrayProcesses(rootfsDir.absolutePath, kernelDir.absolutePath)
        RuntimeProcessCleanup.pruneStaleTempDirs(prootTmp)
        releaseWakeLock()
    }

    @Synchronized
    private fun acquireWakeLock() {
        wakeLock?.let { if (it.isHeld) { it.acquire(60_000L); return } }
        val pm = getSystemService(Context.POWER_SERVICE) as PowerManager
        wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "PersonalAgent:GatewayRuntime").apply {
            setReferenceCounted(false)
            acquire(60_000L)
        }
    }

    @Synchronized
    private fun releaseWakeLock() {
        wakeLock?.let {
            if (it.isHeld) runCatching { it.release() }
        }
        wakeLock = null
    }
}
