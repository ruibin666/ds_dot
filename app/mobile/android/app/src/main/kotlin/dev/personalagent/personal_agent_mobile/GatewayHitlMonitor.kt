package dev.personalagent.personal_agent_mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.ConcurrentHashMap
import kotlin.concurrent.thread

/**
 * Background Human-in-the-Loop (HITL) monitor hosted inside GatewayForegroundService.
 * Subscribes directly to the local Gateway SSE stream (`GET /api/v1/events/stream`)
 * so background task completions and high-risk tool approvals surface in Android's
 * notification shade with one-tap Approve / Deny buttons even when the UI is closed.
 */
class GatewayHitlMonitor(private val context: Context, private val onBusy: (Boolean) -> Unit) {
    companion object {
        const val ACTION_APPROVE = "dev.personalagent.embedded.HITL_APPROVE"
        const val ACTION_DENY = "dev.personalagent.embedded.HITL_DENY"
        const val EXTRA_APPROVAL_ID = "approval_id"
        const val EXTRA_NOTIFY_ID = "notify_id"

        private const val CHANNEL_APPROVALS = "personal_agent_approvals"
        private const val CHANNEL_TASKS = "personal_agent_tasks"
        private const val APPROVAL_NOTIFY_BASE = 6100
        private const val TASK_NOTIFY_BASE = 7100

        @Volatile var appInForeground: Boolean = false
        @Volatile var connected: Boolean = false
            private set
        @Volatile private var activeAccessToken: String? = null
        @Volatile private var activePort: Int = 0

        fun onAppResumed(context: Context) {
            appInForeground = true
            // Dismiss informational task notifications once the user returns to chat.
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            runCatching {
                nm.activeNotifications?.forEach { sbn ->
                    if (sbn.id >= TASK_NOTIFY_BASE && sbn.id < TASK_NOTIFY_BASE + 500) {
                        nm.cancel(sbn.id)
                    }
                }
            }
        }

        fun onAppPaused() {
            appInForeground = false
        }

        fun notificationIdForApproval(approvalId: String): Int {
            return APPROVAL_NOTIFY_BASE + (approvalId.hashCode() and 0x0FFF) % 500
        }

        fun notificationIdForTask(taskId: String): Int {
            return TASK_NOTIFY_BASE + (taskId.hashCode() and 0x0FFF) % 500
        }

        /**
         * Submits an approval decision (`approved` or `denied`) directly to the local
         * Gateway. Falls back to re-exchanging `gateway.json` if the cached access token
         * expired or the process restarted.
         */
        fun submitApprovalDecision(
            context: Context,
            approvalId: String,
            decision: String,
            note: String? = null,
        ): Boolean {
            var port = activePort
            var token = activeAccessToken
            if (port <= 0 || token.isNullOrBlank()) {
                val fresh = exchangeLocalSession(context) ?: return false
                port = fresh.first
                token = fresh.second
            }
            if (postDecision(port, token, approvalId, decision, note)) return true
            val refreshed = exchangeLocalSession(context) ?: return false
            return postDecision(refreshed.first, refreshed.second, approvalId, decision, note)
        }

        private fun exchangeLocalSession(context: Context): Pair<Int, String>? {
            val file = File(context.filesDir, "dsh-home/runtime/gateway.json")
            if (!file.exists()) return null
            val parsed = runCatching { JSONObject(file.readText()) }.getOrNull() ?: return null
            val port = parsed.optInt("port", 0)
            val localToken = parsed.optString("local_token", "")
            if (port <= 0 || localToken.isBlank()) return null

            val conn = (URL("http://127.0.0.1:$port/api/v1/login/local").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 4_000
                readTimeout = 5_000
                setRequestProperty("Authorization", "Bearer $localToken")
                doOutput = false
            }
            return try {
                if (conn.responseCode != 200) return null
                val body = conn.inputStream.bufferedReader().use { it.readText() }
                val access = JSONObject(body).optString("access_token", "")
                if (access.isBlank()) null else {
                    activePort = port
                    activeAccessToken = access
                    port to access
                }
            } catch (_: Exception) {
                null
            } finally {
                conn.disconnect()
            }
        }

        private fun postDecision(
            port: Int,
            accessToken: String,
            approvalId: String,
            decision: String,
            note: String?,
        ): Boolean {
            val payload = JSONObject().put("decision", decision)
            if (!note.isNullOrBlank()) payload.put("note", note)
            val bytes = payload.toString().toByteArray(Charsets.UTF_8)
            val conn = (URL("http://127.0.0.1:$port/api/v1/approvals/$approvalId/decision").openConnection() as HttpURLConnection).apply {
                requestMethod = "POST"
                connectTimeout = 4_000
                readTimeout = 6_000
                doOutput = true
                setRequestProperty("Authorization", "Bearer $accessToken")
                setRequestProperty("Content-Type", "application/json")
                setFixedLengthStreamingMode(bytes.size)
            }
            return try {
                conn.outputStream.use { it.write(bytes) }
                conn.responseCode in 200..299
            } catch (_: Exception) {
                false
            } finally {
                conn.disconnect()
            }
        }
    }

    class ActionReceiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            AppStrings.init(context)
            val action = intent.action ?: return
            val approvalId = intent.getStringExtra(EXTRA_APPROVAL_ID)?.trim().orEmpty()
            if (approvalId.isEmpty()) return
            val decision = when (action) {
                ACTION_APPROVE -> "approved"
                ACTION_DENY -> "denied"
                else -> return
            }
            val notifyId = intent.getIntExtra(EXTRA_NOTIFY_ID, notificationIdForApproval(approvalId))
            val pending = goAsync()
            thread(name = "hitl-decision", isDaemon = true) {
                try {
                    val ok = submitApprovalDecision(
                        context = context.applicationContext,
                        approvalId = approvalId,
                        decision = decision,
                        note = if (decision == "denied") "Denied from Android notification" else "Approved from Android notification",
                    )
                    val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
                    if (ok) {
                        nm.cancel(notifyId)
                        GatewayForegroundService.appendLog("[hitl] approval $approvalId -> $decision (via notification)")
                    } else {
                        val openIntent = PendingIntent.getActivity(
                            context,
                            notifyId,
                            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
                            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
                        )
                        val fallback = Notification.Builder(context, CHANNEL_APPROVALS)
                            .setSmallIcon(android.R.drawable.ic_dialog_alert)
                            .setContentTitle(AppStrings.text("审批提交失败", "Could not submit approval"))
                            .setContentText(AppStrings.text("请点此打开 Personal Agent 手动处理该审批。", "Open Personal Agent to respond to this approval."))
                            .setContentIntent(openIntent)
                            .setAutoCancel(true)
                            .build()
                        nm.notify(notifyId, fallback)
                    }
                } finally {
                    pending.finish()
                }
            }
        }
    }

    @Volatile private var running = false
    @Volatile private var generation = 0
    @Volatile private var currentConnection: HttpURLConnection? = null
    private val notifiedApprovals = ConcurrentHashMap.newKeySet<String>()
    private val taskStatuses = ConcurrentHashMap<String, String>()
    private var initialTaskSnapshotLoaded = false
    private var busy = false
    private val prefs = context.getSharedPreferences("gateway_notifications", Context.MODE_PRIVATE)
    private var lastSequence = prefs.getLong("sequence", 0)
    private var botId = prefs.getString("bot", "") ?: ""
    private var epoch = prefs.getString("epoch", "") ?: ""


    fun start() {
        stop()
        ensureChannels()
        running = true
        initialTaskSnapshotLoaded = false
        taskStatuses.clear()
        notifiedApprovals.clear()

        val started = ++generation
        thread(name = "gateway-hitl-sse", isDaemon = true) {
            var backoffMs = 1_000L
            while (running && started == generation) {
                val session = exchangeLocalSession(context)
                if (session == null) {
                    connected = false
                    sleepQuietly(backoffMs)
                    backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
                    continue
                }
                backoffMs = 1_000L
                streamSse(session.first, session.second, started)
                connected = false
                if (running) sleepQuietly(2_000L)
            }
        }
    }

    fun stop() {
        generation++
        running = false
        busy = false
        onBusy(false)
        connected = false
        runCatching { currentConnection?.disconnect() }
        currentConnection = null
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        if (nm != null) {
            for (id in notifiedApprovals) {
                runCatching { nm.cancel(notificationIdForApproval(id)) }
            }
        }
        notifiedApprovals.clear()
        taskStatuses.clear()
    }

    private fun flushPendingNotifications() {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        if (!nm.areNotificationsEnabled()) return
        val pending = runCatching { JSONObject(prefs.getString("pending_notifications", "{}") ?: "{}") }.getOrDefault(JSONObject())
        val keys = pending.keys().asSequence().toList()
        for (key in keys) pending.optJSONObject(key)?.let { receiveMessage(it, true) }
    }

    private fun streamSse(port: Int, accessToken: String, started: Int) {
        flushPendingNotifications()
        val conn = (URL("http://127.0.0.1:$port/api/v1/events/stream?mode=notifications&cursor_bot=$botId&epoch=$epoch").openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 5_000
            readTimeout = 45_000 // Heartbeats arrive every 15 seconds; recover half-open sockets.
            if (lastSequence > 0) setRequestProperty("Last-Event-ID", lastSequence.toString())
            setRequestProperty("Authorization", "Bearer $accessToken")
            setRequestProperty("Accept", "text/event-stream")
        }
        currentConnection = conn
        try {
            if (conn.responseCode != 200) return
            connected = true
            GatewayForegroundService.appendLog("[hitl] connected to local Gateway SSE (port=$port)")

            var eventName = "message"
            val dataBuf = StringBuilder()
            BufferedReader(InputStreamReader(conn.inputStream, Charsets.UTF_8)).use { reader ->
                while (running && started == generation) {
                    val line = reader.readLine() ?: break
                    when {
                        line.isEmpty() -> {
                            if (dataBuf.isNotEmpty()) {
                                val payload = dataBuf.toString().trim()
                                dataBuf.setLength(0)
                                handleSseEvent(eventName, payload)
                            }
                            eventName = "message"
                        }
                        line.startsWith(":") -> {
                            onBusy(busy)
                            flushPendingNotifications()
                        }
                        line.startsWith("event:") -> eventName = line.substring(6).trim()
                        line.startsWith("data:") -> {
                            if (dataBuf.isNotEmpty()) dataBuf.append('\n')
                            dataBuf.append(line.substring(5).trim())
                        }
                    }
                }
            }
        } catch (_: Exception) {
            // Reconnect handled by outer loop
        } finally {
            if (currentConnection === conn) currentConnection = null
            runCatching { conn.disconnect() }
        }
    }

    private fun handleSseEvent(eventName: String, rawJson: String) {
        val json = runCatching { JSONObject(rawJson) }.getOrNull() ?: return
        when (eventName) {
            "runtime" -> {
                busy = json.optBoolean("busy")
                onBusy(busy)
            }
            "outbox" -> receiveMessage(json)
            "ready" -> {
                epoch = json.optString("epoch")
                val currentBot = json.optString("bot_id")
                if (currentBot != botId) { botId = currentBot; lastSequence = 0 }
                lastSequence = json.optLong("sequence")
                saveCursor()
                reconcileTasks(json.optJSONArray("tasks") ?: JSONArray())
                reconcileApprovals(json.optJSONArray("approvals") ?: JSONArray())
            }
            "approvals" -> {
                reconcileApprovals(json.optJSONArray("items") ?: JSONArray())
            }
            "tasks" -> {
                reconcileTasks(json.optJSONArray("tasks") ?: JSONArray())
            }
        }
    }

    private fun saveCursor() {
        prefs.edit().putLong("sequence", lastSequence).putString("bot", botId).putString("epoch", epoch).apply()
    }

    private fun receiveMessage(group: JSONObject, replay: Boolean = false) {
        val currentBot = group.optString("bot_id")
        if (!replay && currentBot != botId) { botId = currentBot; lastSequence = 0 }
        val sequence = group.optLong("sequence")
        if (sequence <= lastSequence && !replay) return
        val parts = mutableListOf<String>()
        val items = group.optJSONArray("items") ?: JSONArray()
        for (i in 0 until items.length()) {
            val content = items.optJSONObject(i)?.optJSONArray("parts") ?: continue
            for (j in 0 until content.length()) {
                val part = content.optJSONObject(j) ?: continue
                parts.add(if (part.optString("type") == "text") part.optString("text") else AppStrings.text("[附件]", "[Attachment]"))
            }
        }
        val deliveryKey = currentBot + ":" + group.optString("group_id")
        val delivered = loadDeliveredKeys()
        if (!appInForeground && parts.isNotEmpty() && !delivered.contains(deliveryKey)) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            if (!nm.areNotificationsEnabled()) {
                val pending = runCatching { JSONObject(prefs.getString("pending_notifications", "{}") ?: "{}") }.getOrDefault(JSONObject())
                pending.put(group.optString("group_id"), group)
                prefs.edit().putString("pending_notifications", pending.toString()).apply()
                return
            }
            postTaskNotification(
                nm, group.optString("group_id"), "message", parts.joinToString("\n").take(500),
                JSONObject().put("kind", "message").put("bot_id", currentBot)
                    .put("message_id", items.optJSONObject(0)?.optString("message_id") ?: "")
                    .put("group_id", group.optString("group_id")),
            )
        }
        val pending = runCatching { JSONObject(prefs.getString("pending_notifications", "{}") ?: "{}") }.getOrDefault(JSONObject())
        pending.remove(group.optString("group_id"))
        delivered.remove(deliveryKey)
        delivered.add(deliveryKey)
        while (delivered.size > 200) delivered.removeFirst()
        prefs.edit().putString("delivered_keys", JSONArray(delivered).toString()).putString("pending_notifications", pending.toString()).apply()
        // Pending delivery can belong to an earlier Bot or data generation.
        // Replaying it must not move the active SSE cursor.
        if (!replay) {
            lastSequence = maxOf(lastSequence, sequence)
            saveCursor()
        }
    }

    private fun loadDeliveredKeys(): ArrayDeque<String> {
        val list = ArrayDeque<String>()
        val arr = runCatching { JSONArray(prefs.getString("delivered_keys", "[]") ?: "[]") }.getOrDefault(JSONArray())
        for (i in 0 until arr.length()) list.add(arr.optString(i))
        return list
    }

    private fun reconcileApprovals(items: JSONArray) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val activePendingIds = HashSet<String>()

        for (i in 0 until items.length()) {
            val item = items.optJSONObject(i) ?: continue
            val id = item.optString("id", "").trim()
            val status = item.optString("status", "pending")
            if (id.isEmpty() || status != "pending") continue
            activePendingIds.add(id)

            if (notifiedApprovals.add(id)) {
                val toolName = item.optString("tool_name", AppStrings.text("高风险操作", "Sensitive action"))
                val summary = item.optString("summary", AppStrings.text("Agent 请求执行一项敏感操作", "The assistant requests a sensitive action"))
                val detail = item.optString("detail", "")
                postApprovalNotification(nm, id, toolName, summary, detail)
            }
        }

        // Cancel notifications for approvals that were resolved or expired elsewhere.
        val stale = notifiedApprovals.filter { it !in activePendingIds }
        for (id in stale) {
            notifiedApprovals.remove(id)
            nm.cancel(notificationIdForApproval(id))
        }
    }

    private fun reconcileTasks(tasks: JSONArray) {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        val isFirst = !initialTaskSnapshotLoaded
        initialTaskSnapshotLoaded = true

        for (i in 0 until tasks.length()) {
            val task = tasks.optJSONObject(i) ?: continue
            val taskId = task.optString("task_id", "").trim()
            val status = task.optString("status", "").trim()
            if (taskId.isEmpty() || status.isEmpty()) continue
            val prev = taskStatuses.put(taskId, status)
            if (isFirst || prev == status) continue

            val transitionedToAlert = status in setOf("completed", "failed", "waiting_user") &&
                (prev == null || prev in setOf("queued", "running", "waiting_user"))
            if (transitionedToAlert && !appInForeground) {
                val text = task.optString("text", "").trim()
                postTaskNotification(nm, taskId, status, text)
            }
        }
    }

    private fun postApprovalNotification(
        nm: NotificationManager,
        approvalId: String,
        toolName: String,
        summary: String,
        detail: String,
    ) {
        val notifyId = notificationIdForApproval(approvalId)
        val openIntent = PendingIntent.getActivity(
            context,
            notifyId,
            Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val approveIntent = PendingIntent.getBroadcast(
            context,
            notifyId * 2,
            Intent(context, ActionReceiver::class.java).apply {
                action = ACTION_APPROVE
                putExtra(EXTRA_APPROVAL_ID, approvalId)
                putExtra(EXTRA_NOTIFY_ID, notifyId)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val denyIntent = PendingIntent.getBroadcast(
            context,
            notifyId * 2 + 1,
            Intent(context, ActionReceiver::class.java).apply {
                action = ACTION_DENY
                putExtra(EXTRA_APPROVAL_ID, approvalId)
                putExtra(EXTRA_NOTIFY_ID, notifyId)
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )

        val expanded = buildString {
            append(summary)
            if (detail.isNotBlank()) {
                append("\n")
                append(detail.take(220))
            }
        }
        val notification = Notification.Builder(context, CHANNEL_APPROVALS)
            .setSmallIcon(android.R.drawable.ic_dialog_alert)
            .setContentTitle(AppStrings.text("待审批：$toolName", "Approval needed: $toolName"))
            .setContentText(summary)
            .setStyle(Notification.BigTextStyle().bigText(expanded))
            .setContentIntent(openIntent)
            .addAction(Notification.Action.Builder(null, AppStrings.text("批准执行", "Approve"), approveIntent).build())
            .addAction(Notification.Action.Builder(null, AppStrings.text("拒绝", "Deny"), denyIntent).build())
            .setAutoCancel(false)
            .setOngoing(true)
            .build()
        nm.notify(notifyId, notification)
    }

    private fun postTaskNotification(
        nm: NotificationManager,
        taskId: String,
        status: String,
        text: String,
        target: JSONObject = JSONObject().put("kind", "task").put("task_id", taskId).put("bot_id", botId),
    ) {
        val notifyId = notificationIdForTask(taskId)
        val title = when (status) {
            "message" -> AppStrings.text("Personal Agent 新消息", "New Personal Agent message")
            "completed" -> AppStrings.text("后台任务已完成", "Background task completed")
            "failed" -> AppStrings.text("后台任务执行失败", "Background task failed")
            "waiting_user" -> AppStrings.text("后台任务需要你的回复", "Background task needs your reply")
            else -> AppStrings.text("后台任务更新", "Background task update")
        }
        val body = text.ifBlank { AppStrings.text("点击打开 Personal Agent 查看任务结果。", "Open Personal Agent to view the result.") }
        val openIntent = PendingIntent.getActivity(
            context,
            notifyId,
            Intent(context, MainActivity::class.java).apply {
                addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_NEW_TASK)
                data = android.net.Uri.Builder().scheme("personalagent").authority("notification")
                    .appendPath(target.optString("kind")).appendPath(taskId).build()
                putExtra("notification_target", target.toString())
            },
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = Notification.Builder(context, CHANNEL_TASKS)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body.take(300)))
            .setContentIntent(openIntent)
            .setAutoCancel(true)
            .build()
        nm.notify(notifyId, notification)
    }

    private fun ensureChannels() {
        val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_APPROVALS, AppStrings.text("高风险操作审批（HITL）", "Action approvals"), NotificationManager.IMPORTANCE_HIGH),
        )
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_TASKS, AppStrings.text("对话与后台任务消息", "Chat and task messages"), NotificationManager.IMPORTANCE_HIGH),
        )
    }

    private fun sleepQuietly(ms: Long) {
        try {
            Thread.sleep(ms)
        } catch (_: InterruptedException) {
        }
    }
}
