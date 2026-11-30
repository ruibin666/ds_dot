package dev.personalagent.personal_agent_mobile

import android.content.Context
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.security.SecureRandom
import java.util.Base64
import kotlin.concurrent.thread

/**
 * Loopback-only (`127.0.0.1:0`) RPC bridge exposing platform-neutral device
 * capabilities to the embedded DSH CLI `device-bridge` plugin.
 * Discovery file: `<filesDir>/dsh-home/runtime/device-bridge.json`.
 */
class DeviceBridgeServer(
    private val context: Context,
    private val manager: DeviceBridgeManager,
) {
    @Volatile private var serverSocket: ServerSocket? = null
    @Volatile private var running = false
    @Volatile var port: Int = 0
        private set
    @Volatile private var token: String = ""

    private val discoveryFile: File
        get() = File(File(context.filesDir, "dsh-home/runtime"), "device-bridge.json")

    @Synchronized
    fun start() {
        if (running && serverSocket != null) return
        val bytes = ByteArray(32)
        SecureRandom().nextBytes(bytes)
        token = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
        val ss = ServerSocket(0, 16, InetAddress.getByName("127.0.0.1"))
        serverSocket = ss
        port = ss.localPort
        running = true
        writeDiscoveryFile()
        thread(name = "device-bridge-server", isDaemon = true) {
            while (running) {
                val client = runCatching { ss.accept() }.getOrNull() ?: break
                thread(name = "device-bridge-req", isDaemon = true) {
                    handleClient(client)
                }
            }
        }
    }

    @Synchronized
    fun stop() {
        running = false
        runCatching { serverSocket?.close() }
        serverSocket = null
        port = 0
        token = ""
        runCatching { discoveryFile.delete() }
    }

    private fun writeDiscoveryFile() {
        val file = discoveryFile
        file.parentFile?.mkdirs()
        val payload = JSONObject()
            .put("version", 1)
            .put("platform", "android")
            .put("port", port)
            .put("token", token)
            .toString()
        val tmp = File("${file.absolutePath}.tmp")
        tmp.writeText(payload)
        tmp.renameTo(file)
    }

    private fun handleClient(socket: Socket) {
        socket.use { sock ->
            sock.soTimeout = 10_000
            val input = BufferedInputStream(sock.getInputStream())
            val rawHeaders = readHeaderBlock(input) ?: return
            val lines = rawHeaders.split("\r\n")
            val reqParts = lines.firstOrNull()?.split(" ") ?: return
            if (reqParts.size < 2) return
            val method = reqParts[0].uppercase()
            val path = reqParts[1].substringBefore("?")
            val headers = HashMap<String, String>()
            for (line in lines.drop(1)) {
                val idx = line.indexOf(':')
                if (idx > 0) headers[line.substring(0, idx).trim().lowercase()] = line.substring(idx + 1).trim()
            }
            if ((headers["authorization"] ?: "") != "Bearer $token") {
                writeJson(sock, 401, JSONObject().put("ok", false).put("error", "unauthenticated"))
                return
            }
            val contentLength = headers["content-length"]?.toIntOrNull()?.coerceIn(0, 262144) ?: 0
            val bodyBytes = if (contentLength > 0) readExact(input, contentLength) else ByteArray(0)
            val bodyJson = if (bodyBytes.isNotEmpty()) {
                runCatching { JSONObject(String(bodyBytes, Charsets.UTF_8)) }.getOrNull() ?: JSONObject()
            } else {
                JSONObject()
            }

            when {
                method == "GET" && path == "/capabilities" -> {
                    writeJson(sock, 200, manager.getCapabilities())
                }
                method == "POST" && path == "/rpc" -> {
                    val action = bodyJson.optString("action", "").trim()
                    val params = bodyJson.optJSONObject("params") ?: JSONObject()
                    if (action.isEmpty()) {
                        writeJson(sock, 400, JSONObject().put("ok", false).put("error", "action_required"))
                        return
                    }
                    val res = manager.dispatchRpc(action, params)
                    writeJson(sock, if (res.optBoolean("ok")) 200 else 400, res)
                }
                else -> {
                    writeJson(sock, 404, JSONObject().put("ok", false).put("error", "not_found"))
                }
            }
        }
    }

    private fun readHeaderBlock(input: BufferedInputStream): String? {
        val buf = ByteArrayOutputStream()
        var matched = 0
        while (buf.size() < 16384) {
            val b = input.read()
            if (b < 0) return null
            buf.write(b)
            matched = when {
                (matched == 0 || matched == 2) && b == '\r'.code -> matched + 1
                (matched == 1 || matched == 3) && b == '\n'.code -> matched + 1
                b == '\r'.code -> 1
                else -> 0
            }
            if (matched == 4) return buf.toString(Charsets.UTF_8.name())
        }
        return null
    }

    private fun readExact(input: BufferedInputStream, length: Int): ByteArray {
        val out = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val read = input.read(out, offset, length - offset)
            if (read <= 0) break
            offset += read
        }
        return if (offset == length) out else out.copyOf(offset)
    }

    private fun writeJson(sock: Socket, status: Int, body: JSONObject) {
        val bytes = body.toString().toByteArray(Charsets.UTF_8)
        val statusText = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            else -> "Not Found"
        }
        val header = buildString {
            append("HTTP/1.1 $status $statusText\r\n")
            append("Content-Type: application/json; charset=utf-8\r\n")
            append("Content-Length: ${bytes.size}\r\n")
            append("Connection: close\r\n\r\n")
        }.toByteArray(Charsets.US_ASCII)
        val out = sock.getOutputStream()
        out.write(header)
        out.write(bytes)
        out.flush()
    }
}
