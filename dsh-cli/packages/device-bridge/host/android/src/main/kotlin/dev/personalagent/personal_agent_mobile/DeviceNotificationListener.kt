package dev.personalagent.personal_agent_mobile

import android.app.Notification
import android.content.Context
import android.provider.Settings
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONArray
import org.json.JSONObject
import java.util.ArrayDeque

/**
 * Captures incoming system notifications across apps when the user explicitly
 * enables Notification Access in Android Settings. Keeps a bounded in-memory
 * ring buffer so the DSH `device_notifications_list` tool can summarize alerts.
 */
class DeviceNotificationListener : NotificationListenerService() {
    companion object {
        private const val MAX_RECORDS = 80
        private val lock = Any()
        private val ring = ArrayDeque<JSONObject>(MAX_RECORDS)
        @Volatile private var instance: DeviceNotificationListener? = null

        fun isEnabled(context: Context): Boolean {
            val flat = Settings.Secure.getString(context.contentResolver, "enabled_notification_listeners") ?: return false
            return flat.contains(context.packageName)
        }

        fun snapshotNotifications(context: Context, query: String, limit: Int): JSONArray {
            val q = query.trim().lowercase()
            val merged = LinkedHashMap<String, JSONObject>()

            // Include currently active status-bar notifications first
            val svc = instance
            if (svc != null) {
                runCatching { svc.activeNotifications }.getOrNull()?.forEach { sbn ->
                    val obj = toJson(context, sbn, active = true)
                    if (obj != null) merged[sbn.key] = obj
                }
            }

            // Fill with recent historical ring entries
            synchronized(lock) {
                for (item in ring) {
                    val key = item.optString("key", "")
                    if (key.isNotEmpty() && !merged.containsKey(key)) {
                        merged[key] = JSONObject(item.toString())
                    }
                }
            }

            val sorted = merged.values
                .sortedByDescending { it.optLong("posted_at_ms", 0L) }
                .filter { obj ->
                    if (q.isEmpty()) true
                    else {
                        obj.optString("app_label").lowercase().contains(q) ||
                            obj.optString("package").lowercase().contains(q) ||
                            obj.optString("title").lowercase().contains(q) ||
                            obj.optString("text").lowercase().contains(q)
                    }
                }
                .take(limit)

            val out = JSONArray()
            for (obj in sorted) out.put(obj)
            return out
        }

        private fun toJson(context: Context, sbn: StatusBarNotification, active: Boolean): JSONObject? {
            if (sbn.packageName == context.packageName) return null
            val extras = sbn.notification?.extras ?: return null
            val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.trim().orEmpty()
            val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString()?.trim().orEmpty()
            val text = bigText.ifEmpty {
                extras.getCharSequence(Notification.EXTRA_TEXT)?.toString()?.trim().orEmpty()
            }
            if (title.isEmpty() && text.isEmpty()) return null
            val label = runCatching {
                val ai = context.packageManager.getApplicationInfo(sbn.packageName, 0)
                context.packageManager.getApplicationLabel(ai).toString()
            }.getOrDefault(sbn.packageName)

            return JSONObject()
                .put("key", sbn.key)
                .put("package", sbn.packageName)
                .put("app_label", label)
                .put("title", title)
                .put("text", text)
                .put("posted_at_ms", sbn.postTime)
                .put("ongoing", sbn.isOngoing)
                .put("active", active)
        }
    }

    override fun onListenerConnected() {
        super.onListenerConnected()
        instance = this
    }

    override fun onListenerDisconnected() {
        if (instance === this) instance = null
        super.onListenerDisconnected()
    }

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        if (sbn == null) return
        val obj = toJson(applicationContext, sbn, active = false) ?: return
        synchronized(lock) {
            if (ring.size >= MAX_RECORDS) ring.removeLast()
            ring.addFirst(obj)
        }
    }
}
