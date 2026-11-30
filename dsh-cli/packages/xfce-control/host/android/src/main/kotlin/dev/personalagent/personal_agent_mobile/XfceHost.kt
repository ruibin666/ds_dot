package dev.personalagent.personal_agent_mobile

import android.content.Context
import android.system.Os
import android.system.OsConstants
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import kotlin.concurrent.thread

/** XFCE owns a separate tracer: stopping the Gateway's PRoot would also stop the agent. */
object XfceHost {
    private var context: Context? = null
    private var server: ServerSocket? = null
    private var process: Process? = null
    private var vncPort = 6080
    private var token = ""
    private var tracerPid: Int? = null
    private val pid: Int? get() = if (process?.isAlive == true) tracerPid else null
    private fun discovery() = File(context!!.filesDir, "dsh-home/runtime/xfce-host.json")
    private fun state(): String {
        val id = pid ?: return "stopped"
        val stat = File("/proc/$id/stat").readText().substringAfterLast(") ")
        return if (stat.startsWith("T")) "paused" else "running"
    }
    private fun result() = JSONObject().put("state", state()).put("vncPort", vncPort)
    private fun publish() {
        val file = discovery()
        file.parentFile?.mkdirs()
        val data = JSONObject().put("port", server!!.localPort).put("token", token)
            .put("pid", pid ?: JSONObject.NULL).put("vncPort", vncPort)
        val temp = File(file.parentFile, file.name + ".tmp")
        temp.writeText(data.toString())
        check(temp.renameTo(file)) { "Could not publish XFCE host discovery" }
    }

    @Synchronized
    fun initialize(ctx: Context, port: Int, start: Boolean) {
        close()
        context = ctx.applicationContext
        vncPort = port
        token = UUID.randomUUID().toString()
        val listener = ServerSocket(0, 8, InetAddress.getByName("127.0.0.1"))
        server = listener
        publish()
        thread(name = "xfce-host", isDaemon = true) {
            while (!listener.isClosed) {
                val client = runCatching { listener.accept() }.getOrNull() ?: break
                thread(name = "xfce-control", isDaemon = true) {
                    try { handle(client) } catch (_: IOException) { /* A local client disconnected or timed out. */ }
                }
            }
        }
        if (start) thread(name = "xfce-start", isDaemon = true) {
            synchronized(this) {
                if (server === listener) {
                    try { control("start") }
                    catch (error: Exception) { android.util.Log.e("XfceHost", "Desktop startup failed", error) }
                }
            }
        }
    }

    private fun handle(client: Socket) {
        client.use { socket ->
            socket.soTimeout = 5000
            val reader = socket.getInputStream().bufferedReader()
            val request = reader.readLine()?.split(" ") ?: return
            var authorization = ""
            var size = 0
            while (true) {
                val line = reader.readLine() ?: return
                size += line.length
                if (size > 8192) return
                if (line.isEmpty()) break
                if (line.startsWith("Authorization:", true)) authorization = line.substringAfter(':').trim()
            }
            var status = 200
            val body = if (authorization != "Bearer $token") {
                status = 401; JSONObject().put("error", "unauthorized")
            } else if (request.size < 2 || request[0] != "POST" || request[1] !in listOf("/start", "/pause", "/restart")) {
                status = 404; JSONObject().put("error", "not_found")
            } else try {
                control(request[1].removePrefix("/"))
            } catch (error: Exception) {
                status = 503; JSONObject().put("error", error.message ?: "desktop_control_failed")
            }
            val bytes = body.toString().toByteArray(Charsets.UTF_8)
            val output = socket.getOutputStream()
            output.write("HTTP/1.1 $status Result\r\nContent-Type: application/json\r\nContent-Length: ${bytes.size}\r\nConnection: close\r\n\r\n".toByteArray())
            output.write(bytes)
            output.flush()
        }
    }

    @Synchronized
    private fun control(action: String): JSONObject {
        if (action == "pause") {
            pid?.let { Os.kill(it, OsConstants.SIGSTOP) }
            repeat(40) {
                if (state() != "running") return result()
                Thread.sleep(25)
            }
            error("Desktop tracer did not stop")
        }
        if (action == "restart") stopDesktop()
        if (pid == null) launch()
        else if (state() == "paused") Os.kill(pid!!, OsConstants.SIGCONT)
        repeat(120) {
            check(pid != null) { "Desktop process exited during startup" }
            if (runCatching { Socket().use { it.connect(InetSocketAddress("127.0.0.1", vncPort), 200) }; true }.getOrDefault(false)) return result()
            Thread.sleep(250)
        }
        stopDesktop()
        error("Desktop startup timed out")
    }

    private fun launch() {
        val ctx = context!!
        val files = ctx.filesDir
        val lib = ctx.applicationInfo.nativeLibraryDir
        val tmp = File(ctx.cacheDir, "xfce-proot-tmp").apply { mkdirs() }
        check(File(files, "rootfs/current/usr/local/bin/pa-xfce-start").exists()) { "XFCE desktop extension is not installed" }
        val command = listOf("$lib/libproot.so", "--link2symlink", "-0", "-r", "$files/rootfs/current",
            "-b", "/dev", "-b", "/proc", "-b", "/sys", "-b", "$files/dsh-home:/data/dsh-home",
            "-b", "$files/kernel/current:/opt/dsh-kernel", "-w", "/root", "/bin/sh", "-c",
            "export HOME=/root PATH=/usr/local/bin:/usr/bin:/bin DISPLAY=:1 PA_XFCE_SESSION=1 DS_DOT_DESKTOP_RESOLUTION=2560x1440; /usr/local/bin/pa-xfce-start $vncPort && exec sleep infinity")
        val pidFile = File(ctx.cacheDir, "xfce-tracer.pid")
        pidFile.delete()
        val wrapper = listOf("/system/bin/sh", "-c",
            "echo ${'$'}${'$'} > '${pidFile.absolutePath}'; exec \"${'$'}@\"", "xfce-host") + command
        val builder = ProcessBuilder(wrapper).redirectErrorStream(true)
            .redirectOutput(File(ctx.cacheDir, "xfce-host.log"))
        builder.environment().apply {
            put("PROOT_TMP_DIR", tmp.absolutePath)
            put("PROOT_LOADER", "$lib/libproot-loader.so")
            put("LD_LIBRARY_PATH", lib)
        }
        process = builder.start()
        for (attempt in 0 until 100) {
            tracerPid = runCatching { pidFile.readText().trim().toInt() }.getOrNull()
            if (tracerPid != null) break
            check(process!!.isAlive) { "Desktop tracer exited before startup" }
            Thread.sleep(10)
        }
        check(tracerPid != null) { "Desktop tracer did not publish its PID" }
        publish()
    }

    private fun stopDesktop() {
        val tracer = pid
        if (tracer != null) {
            // Kill this tracer's tracees only, including daemonized desktop children.
            File("/proc").listFiles()?.forEach { entry ->
                val child = entry.name.toIntOrNull() ?: return@forEach
                val owner = runCatching { File(entry, "status").useLines { lines ->
                    lines.firstOrNull { it.startsWith("TracerPid:") }?.substringAfter(':')?.trim()?.toIntOrNull()
                } }.getOrNull()
                if (owner == tracer) runCatching { Os.kill(child, OsConstants.SIGKILL) }
            }
            runCatching { Os.kill(tracer, OsConstants.SIGCONT) }
            process?.destroyForcibly()
            process?.waitFor()
        }
        process = null
        tracerPid = null
        if (server != null) publish()
    }

    @Synchronized
    fun close() {
        stopDesktop()
        server?.close()
        server = null
        context?.let { discovery().delete() }
        context = null
    }

    fun startupCommand(vncPort: Int): String =
        "export DISPLAY=:1 DS_DOT_DESKTOP_ENABLED=1 DS_DOT_DESKTOP_VNC_PATH=/api/v1/desktop/vnc DS_DOT_VNC_PORT=$vncPort DS_DOT_DESKTOP_RESOLUTION=2560x1440; "
}
