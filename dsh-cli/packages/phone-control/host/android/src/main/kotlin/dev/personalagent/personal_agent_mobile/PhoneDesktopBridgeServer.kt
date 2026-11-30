package dev.personalagent.personal_agent_mobile

import android.content.Context
import org.json.JSONArray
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
 * Loopback-only (`127.0.0.1:0`) HTTP bridge exposing the Self-ADB Android
 * VirtualDisplay to the embedded PRoot DSH CLI plugin.
 * Discovery file: `<filesDir>/dsh-home/runtime/phone-desktop.json` (`{ port, token }`).
 */
class PhoneDesktopBridgeServer(
    private val context: Context,
    private val manager: PhoneAdbManager,
) {
    @Volatile private var serverSocket: ServerSocket? = null
    @Volatile private var running = false
    @Volatile var port: Int = 0
        private set
    @Volatile private var token: String = ""

    private val discoveryFile: File
        get() = File(File(context.filesDir, "dsh-home/runtime"), "phone-desktop.json")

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
        thread(name = "phone-desktop-bridge", isDaemon = true) {
            while (running) {
                val client = runCatching { ss.accept() }.getOrNull() ?: break
                thread(name = "phone-desktop-req", isDaemon = true) {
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
        val payload = JSONObject().put("port", port).put("token", token).toString()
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
                writeJson(sock, 401, JSONObject().put("error", "unauthenticated"))
                return
            }
            val contentLength = headers["content-length"]?.toIntOrNull()?.coerceIn(0, 65536) ?: 0
            val bodyBytes = if (contentLength > 0) readExact(input, contentLength) else ByteArray(0)
            val bodyJson = if (bodyBytes.isNotEmpty()) {
                runCatching { JSONObject(String(bodyBytes, Charsets.UTF_8)) }.getOrNull() ?: JSONObject()
            } else {
                JSONObject()
            }

            when {
                method == "GET" && path == "/status" -> {
                    writeJson(sock, 200, JSONObject(manager.statusMap()))
                }
                method == "POST" && path == "/start" -> {
                    val res = manager.agentStart()
                    writeJson(sock, if (res.optBoolean("ok")) 200 else 400, res)
                }
                method == "GET" && path == "/apps" -> {
                    val arr = JSONArray()
                    for (app in manager.listLaunchableApps()) {
                        arr.put(JSONObject().put("package", app["package"]).put("label", app["label"]))
                    }
                    writeJson(sock, 200, JSONObject().put("apps", arr))
                }
                method == "GET" && path == "/screenshot" -> {
                    val (meta, jpeg) = manager.agentExecute("capture", JSONObject().put("quality", 75))
                    if (meta.optBoolean("ok") && jpeg != null) {
                        writeBytes(sock, 200, "image/jpeg", jpeg)
                    } else {
                        writeJson(sock, 503, JSONObject().put("error", meta.optString("error", "no_frame")))
                    }
                }
                method == "POST" && path in listOf("/launch", "/tap", "/swipe", "/key", "/text") -> {
                    val op = when (path) { "/launch" -> "launchApp"; "/text" -> "inputText"; else -> path.drop(1) }
                    val (res, _) = manager.agentExecute(op, bodyJson)
                    writeJson(sock, if (res.optBoolean("ok")) 200 else 403, res)
                }
                else -> writeJson(sock, 404, JSONObject().put("error", "not_found"))
            }
        }
    }

    private fun readHeaderBlock(input: BufferedInputStream): String? {
        val out = ByteArrayOutputStream()
        var matched = 0
        while (out.size() < 16384) {
            val b = input.read()
            if (b < 0) return null
            out.write(b)
            matched = when {
                matched == 0 && b == '\r'.code -> 1
                matched == 1 && b == '\n'.code -> 2
                matched == 2 && b == '\r'.code -> 3
                matched == 3 && b == '\n'.code -> 4
                b == '\r'.code -> 1
                else -> 0
            }
            if (matched == 4) return out.toString(Charsets.UTF_8.name()).trimEnd()
        }
        return null
    }

    private fun readExact(input: BufferedInputStream, length: Int): ByteArray {
        val buf = ByteArray(length)
        var offset = 0
        while (offset < length) {
            val n = input.read(buf, offset, length - offset)
            if (n < 0) break
            offset += n
        }
        return buf
    }

    private fun writeJson(socket: Socket, status: Int, obj: JSONObject) {
        writeBytes(socket, status, "application/json; charset=utf-8", obj.toString().toByteArray(Charsets.UTF_8))
    }

    private fun writeBytes(socket: Socket, status: Int, contentType: String, payload: ByteArray) {
        val reason = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            401 -> "Unauthorized"
            404 -> "Not Found"
            else -> "Error"
        }
        val header = "HTTP/1.1 $status $reason\r\n" +
            "Content-Type: $contentType\r\n" +
            "Content-Length: ${payload.size}\r\n" +
            "Connection: close\r\n\r\n"
        val out = socket.getOutputStream()
        out.write(header.toByteArray(Charsets.US_ASCII))
        out.write(payload)
        out.flush()
    }
}
