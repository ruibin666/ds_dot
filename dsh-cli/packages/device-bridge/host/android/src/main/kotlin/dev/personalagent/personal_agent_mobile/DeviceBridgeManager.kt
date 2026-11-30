package dev.personalagent.personal_agent_mobile

import android.Manifest
import android.app.AppOpsManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.usage.UsageStatsManager
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentUris
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Process
import android.provider.AlarmClock
import android.provider.CalendarContract
import android.provider.ContactsContract
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.provider.Telephony
import android.speech.tts.TextToSpeech
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

/**
 * Platform-neutral mobile device capability manager (Android implementation).
 * Mirrors the cross-platform `device_*` contract designed to be shared with
 * future iOS adapters (UIPasteboard, EventKit, PhotoKit, CNContactStore, Share Extension).
 */
class DeviceBridgeManager(private val context: Context) {
    companion object {
        @Volatile private var shared: DeviceBridgeManager? = null

        fun sharedManager(context: Context): DeviceBridgeManager {
            return shared ?: synchronized(this) {
                shared ?: DeviceBridgeManager(context.applicationContext).also { shared = it }
            }
        }
    }

    private val mainHandler = Handler(Looper.getMainLooper())
    private val shareLock = Any()
    private val notifyIdSeq = AtomicInteger(5100)
    @Volatile private var tts: TextToSpeech? = null
    @Volatile private var ttsReady = false

    private val dshRuntimeDir: File
        get() = File(context.filesDir, "dsh-home/runtime").apply { mkdirs() }

    private val shareInboxFile: File
        get() = File(dshRuntimeDir, "share-inbox.json")

    private val shareFilesDir: File
        get() = File(dshRuntimeDir, "share-inbox").apply { mkdirs() }

    private val mediaExportDir: File
        get() = File(dshRuntimeDir, "device-media").apply { mkdirs() }

    val bridgeServer = DeviceBridgeServer(context, this)

    init {
        bridgeServer.start()
    }

    fun dispatchRpc(action: String, params: JSONObject): JSONObject {
        return when (action) {
            "capabilities" -> getCapabilities()
            "share_inbox_list" -> getShareInbox(clear = params.optBoolean("clear", false))
            "share_inbox_clear" -> clearShareInbox()
            "clipboard_read" -> readClipboard()
            "clipboard_write" -> writeClipboard(params.optString("text", ""))
            "calendar_list" -> {
                val now = System.currentTimeMillis()
                val startMs = params.optLong("start_ms", now - 24L * 3600_000L)
                val endMs = params.optLong("end_ms", now + 14L * 24L * 3600_000L)
                val limit = params.optInt("limit", 30).coerceIn(1, 100)
                listCalendarEvents(startMs, endMs, limit)
            }
            "calendar_create" -> createCalendarEvent(
                title = params.optString("title", "").trim(),
                startMs = params.optLong("start_ms", 0L),
                endMs = params.optLong("end_ms", 0L),
                description = params.optString("description", "").trim(),
                location = params.optString("location", "").trim(),
            )
            "recent_media_list" -> listRecentMedia(
                limit = params.optInt("limit", 10).coerceIn(1, 30),
                screenshotsOnly = params.optBoolean("screenshots_only", false),
                exportLatest = params.optBoolean("export_latest", false),
            )
            "media_export" -> exportMediaById(params.optString("id", "").trim())
            "contacts_search" -> searchContacts(
                query = params.optString("query", "").trim(),
                limit = params.optInt("limit", 20).coerceIn(1, 50),
            )
            "location_get" -> getLocation(
                geocode = params.optBoolean("geocode", true),
            )
            "notify_send" -> sendNotification(
                title = params.optString("title", "Personal Agent").trim(),
                body = params.optString("body", "").trim(),
            )
            "tts_speak" -> speakText(
                text = params.optString("text", "").trim(),
                stop = params.optBoolean("stop", false),
                rate = params.optDouble("rate", 1.0).toFloat(),
            )
            "alarm_set" -> setAlarmOrTimer(
                mode = params.optString("mode", "alarm").trim().lowercase(),
                hour = params.optInt("hour", -1),
                minute = params.optInt("minute", -1),
                durationSeconds = params.optInt("duration_seconds", 0),
                message = params.optString("message", "").trim(),
            )
            "notifications_list" -> listNotifications(
                query = params.optString("query", "").trim(),
                limit = params.optInt("limit", 30).coerceIn(1, 80),
            )
            "sms_list" -> listSms(
                query = params.optString("query", "").trim(),
                limit = params.optInt("limit", 20).coerceIn(1, 50),
            )
            "usage_stats" -> getUsageStats(
                days = params.optInt("days", 1).coerceIn(1, 14),
                limit = params.optInt("limit", 15).coerceIn(1, 40),
            )
            else -> JSONObject().put("ok", false).put("error", "unknown_action:$action")
        }
    }

    fun getCapabilities(): JSONObject {
        val mediaPerm = mediaPermissionName()
        val caps = JSONObject()
            .put("files", capEntry(supported = true, permission = if (Build.VERSION.SDK_INT >= 30) {
                if (android.os.Environment.isExternalStorageManager()) "granted" else "denied"
            } else permissionState(Manifest.permission.READ_EXTERNAL_STORAGE), requiresForeground = false))
            .put("share_inbox", capEntry(supported = true, permission = "granted", requiresForeground = false))
            .put("clipboard", capEntry(supported = true, permission = "granted", requiresForeground = true))
            .put(
                "calendar",
                capEntry(
                    supported = true,
                    permission = permissionState(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR),
                    requiresForeground = false,
                ),
            )
            .put(
                "recent_media",
                capEntry(
                    supported = true,
                    permission = permissionState(mediaPerm),
                    requiresForeground = false,
                ),
            )
            .put(
                "contacts",
                capEntry(
                    supported = true,
                    permission = permissionState(Manifest.permission.READ_CONTACTS),
                    requiresForeground = false,
                ),
            )
            .put(
                "location",
                capEntry(
                    supported = true,
                    permission = locationPermissionState(),
                    requiresForeground = false,
                ),
            )
            .put(
                "notifications",
                capEntry(
                    supported = true,
                    permission = notificationPermissionState(),
                    requiresForeground = false,
                ),
            )
            .put("tts", capEntry(supported = true, permission = "granted", requiresForeground = false))
            .put("alarm", capEntry(supported = true, permission = "granted", requiresForeground = false))
            .put(
                "notification_listener",
                capEntry(
                    supported = true,
                    permission = if (DeviceNotificationListener.isEnabled(context)) "granted" else "denied",
                    requiresForeground = false,
                ),
            )
            .put(
                "sms",
                capEntry(
                    supported = true,
                    permission = permissionState(Manifest.permission.READ_SMS),
                    requiresForeground = false,
                ),
            )
            .put(
                "usage_stats",
                capEntry(
                    supported = true,
                    permission = if (hasUsageStatsAccess()) "granted" else "denied",
                    requiresForeground = false,
                ),
            )

        return JSONObject()
            .put("ok", true)
            .put("platform", "android")
            .put("bridge_version", 1)
            .put("device", deviceInfoJson())
            .put("capabilities", caps)
            .put("share_inbox_count", readShareItemsLocked().length())
    }

    fun mediaPermissionName(): String {
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            Manifest.permission.READ_MEDIA_IMAGES
        } else {
            Manifest.permission.READ_EXTERNAL_STORAGE
        }
    }

    fun requiredPermissionsFor(capability: String): Array<String> {
        return when (capability) {
            "files" -> if (Build.VERSION.SDK_INT < 30) arrayOf(Manifest.permission.READ_EXTERNAL_STORAGE) else emptyArray()
            "calendar" -> arrayOf(Manifest.permission.READ_CALENDAR, Manifest.permission.WRITE_CALENDAR)
            "recent_media" -> arrayOf(mediaPermissionName())
            "contacts" -> arrayOf(Manifest.permission.READ_CONTACTS)
            "location" -> arrayOf(Manifest.permission.ACCESS_COARSE_LOCATION, Manifest.permission.ACCESS_FINE_LOCATION)
            "sms" -> arrayOf(Manifest.permission.READ_SMS)
            "notifications" -> if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                arrayOf(Manifest.permission.POST_NOTIFICATIONS)
            } else {
                emptyArray()
            }
            else -> emptyArray()
        }
    }

    private fun locationPermissionState(): String {
        val fine = context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
        val coarse = context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED
        return if (fine || coarse) "granted" else "denied"
    }

    private fun notificationPermissionState(): String {
        val enabled = (context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).areNotificationsEnabled()
        if (!enabled) return "denied"
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return "granted"
        return permissionState(Manifest.permission.POST_NOTIFICATIONS)
    }

    private fun hasUsageStatsAccess(): Boolean {
        return runCatching {
            val appOps = context.getSystemService(Context.APP_OPS_SERVICE) as AppOpsManager
            val mode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                appOps.unsafeCheckOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
            } else {
                @Suppress("DEPRECATION")
                appOps.checkOpNoThrow(AppOpsManager.OPSTR_GET_USAGE_STATS, Process.myUid(), context.packageName)
            }
            mode == AppOpsManager.MODE_ALLOWED
        }.getOrDefault(false)
    }

    private fun permissionState(vararg permissions: String): String {
        val allGranted = permissions.all {
            context.checkSelfPermission(it) == PackageManager.PERMISSION_GRANTED
        }
        return if (allGranted) "granted" else "denied"
    }

    private fun capEntry(supported: Boolean, permission: String, requiresForeground: Boolean): JSONObject {
        return JSONObject()
            .put("supported", supported)
            .put("permission", permission)
            .put("requires_foreground", requiresForeground)
    }

    private fun deviceInfoJson(): JSONObject {
        val batteryIntent = runCatching {
            context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        }.getOrNull()
        val level = batteryIntent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = batteryIntent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else -1
        val status = batteryIntent?.getIntExtra(BatteryManager.EXTRA_STATUS, -1) ?: -1
        val charging = status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL

        val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
        val nc = cm?.getNetworkCapabilities(cm.activeNetwork)
        val networkType = when {
            nc == null -> "offline"
            nc.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
            nc.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
            nc.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
            else -> "other"
        }

        return JSONObject()
            .put("manufacturer", Build.MANUFACTURER ?: "")
            .put("model", Build.MODEL ?: "")
            .put("os_version", "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})")
            .put("battery_percent", pct)
            .put("charging", charging)
            .put("network", networkType)
            .put("timezone", TimeZone.getDefault().id)
    }

    // -------------------------------------------------------------------------
    // Clipboard (cross-platform: Android ClipboardManager / iOS UIPasteboard)
    // -------------------------------------------------------------------------

    fun readClipboard(): JSONObject {
        var result = JSONObject().put("ok", false).put("error", "clipboard_timeout")
        runOnMainSync {
            try {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                val clip = cm.primaryClip
                val text = if (clip != null && clip.itemCount > 0) {
                    clip.getItemAt(0)?.coerceToText(context)?.toString() ?: ""
                } else {
                    ""
                }
                result = JSONObject()
                    .put("ok", true)
                    .put("text", text)
                    .put("has_text", text.isNotEmpty())
            } catch (e: Exception) {
                result = JSONObject().put("ok", false).put("error", e.message ?: "clipboard_read_failed")
            }
        }
        return result
    }

    fun writeClipboard(text: String): JSONObject {
        var result = JSONObject().put("ok", false).put("error", "clipboard_timeout")
        runOnMainSync {
            try {
                val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("Personal Agent", text))
                result = JSONObject().put("ok", true).put("length", text.length)
            } catch (e: Exception) {
                result = JSONObject().put("ok", false).put("error", e.message ?: "clipboard_write_failed")
            }
        }
        return result
    }

    // -------------------------------------------------------------------------
    // System Calendar (cross-platform: Android CalendarContract / iOS EventKit)
    // -------------------------------------------------------------------------

    fun listCalendarEvents(startMs: Long, endMs: Long, limit: Int): JSONObject {
        if (permissionState(Manifest.permission.READ_CALENDAR) != "granted") {
            return permissionError("calendar", deviceText(context, "请先在 App 的「设置 → 设备原生能力」授予日历权限。", "Grant calendar access in Settings \u2192 System permissions."))
        }
        return try {
            val uriBuilder = CalendarContract.Instances.CONTENT_URI.buildUpon()
            ContentUris.appendId(uriBuilder, startMs)
            ContentUris.appendId(uriBuilder, endMs)
            val projection = arrayOf(
                CalendarContract.Instances.EVENT_ID,
                CalendarContract.Instances.TITLE,
                CalendarContract.Instances.BEGIN,
                CalendarContract.Instances.END,
                CalendarContract.Instances.EVENT_LOCATION,
                CalendarContract.Instances.DESCRIPTION,
                CalendarContract.Instances.ALL_DAY,
            )
            val items = JSONArray()
            context.contentResolver.query(
                uriBuilder.build(),
                projection,
                null,
                null,
                "${CalendarContract.Instances.BEGIN} ASC",
            )?.use { cursor ->
                while (cursor.moveToNext() && items.length() < limit) {
                    items.put(
                        JSONObject()
                            .put("id", cursor.getLong(0).toString())
                            .put("title", cursor.getString(1) ?: "")
                            .put("start_ms", cursor.getLong(2))
                            .put("end_ms", cursor.getLong(3))
                            .put("location", cursor.getString(4) ?: "")
                            .put("description", cursor.getString(5) ?: "")
                            .put("all_day", cursor.getInt(6) == 1),
                    )
                }
            }
            JSONObject().put("ok", true).put("count", items.length()).put("events", items)
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "calendar_list_failed")
        }
    }

    fun createCalendarEvent(
        title: String,
        startMs: Long,
        endMs: Long,
        description: String,
        location: String,
    ): JSONObject {
        if (permissionState(Manifest.permission.WRITE_CALENDAR, Manifest.permission.READ_CALENDAR) != "granted") {
            return permissionError("calendar", deviceText(context, "请先在 App 的「设置 → 设备原生能力」授予日历读写权限。", "Grant calendar read and write access in Settings \u2192 System permissions."))
        }
        if (title.isBlank() || startMs <= 0L) {
            return JSONObject().put("ok", false).put("error", "title and start_ms are required")
        }
        val resolvedEnd = if (endMs > startMs) endMs else startMs + 60L * 60_000L
        return try {
            val calendarId = findPrimaryWritableCalendarId()
                ?: return JSONObject().put("ok", false).put("error", "no_writable_calendar_found")
            val values = ContentValues().apply {
                put(CalendarContract.Events.CALENDAR_ID, calendarId)
                put(CalendarContract.Events.TITLE, title)
                put(CalendarContract.Events.DTSTART, startMs)
                put(CalendarContract.Events.DTEND, resolvedEnd)
                put(CalendarContract.Events.EVENT_TIMEZONE, TimeZone.getDefault().id)
                if (description.isNotBlank()) put(CalendarContract.Events.DESCRIPTION, description)
                if (location.isNotBlank()) put(CalendarContract.Events.EVENT_LOCATION, location)
            }
            val inserted = context.contentResolver.insert(CalendarContract.Events.CONTENT_URI, values)
            val eventId = inserted?.lastPathSegment ?: ""
            JSONObject()
                .put("ok", true)
                .put("id", eventId)
                .put("title", title)
                .put("start_ms", startMs)
                .put("end_ms", resolvedEnd)
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "calendar_create_failed")
        }
    }

    private fun findPrimaryWritableCalendarId(): Long? {
        val projection = arrayOf(
            CalendarContract.Calendars._ID,
            CalendarContract.Calendars.IS_PRIMARY,
            CalendarContract.Calendars.CALENDAR_ACCESS_LEVEL,
        )
        var fallbackId: Long? = null
        context.contentResolver.query(
            CalendarContract.Calendars.CONTENT_URI,
            projection,
            "${CalendarContract.Calendars.VISIBLE} = 1",
            null,
            null,
        )?.use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getLong(0)
                val primary = cursor.getInt(1) == 1
                val access = cursor.getInt(2)
                if (access >= CalendarContract.Calendars.CAL_ACCESS_CONTRIBUTOR) {
                    if (primary) return id
                    if (fallbackId == null) fallbackId = id
                }
            }
        }
        return fallbackId
    }

    // -------------------------------------------------------------------------
    // Recent Media & Screenshots (Android MediaStore / iOS PhotoKit)
    // -------------------------------------------------------------------------

    fun listRecentMedia(limit: Int, screenshotsOnly: Boolean, exportLatest: Boolean): JSONObject {
        if (permissionState(mediaPermissionName()) != "granted") {
            return permissionError("recent_media", deviceText(context, "请先在 App 的「设置 → 设备原生能力」授予相册读取权限。", "Grant photo access in Settings \u2192 System permissions."))
        }
        return try {
            val projection = arrayOf(
                MediaStore.Images.Media._ID,
                MediaStore.Images.Media.DISPLAY_NAME,
                MediaStore.Images.Media.DATE_MODIFIED,
                MediaStore.Images.Media.SIZE,
                MediaStore.Images.Media.WIDTH,
                MediaStore.Images.Media.HEIGHT,
                MediaStore.Images.Media.RELATIVE_PATH,
            )
            val selection = if (screenshotsOnly) {
                "${MediaStore.Images.Media.RELATIVE_PATH} LIKE ? OR ${MediaStore.Images.Media.DISPLAY_NAME} LIKE ?"
            } else {
                null
            }
            val selectionArgs = if (screenshotsOnly) arrayOf("%Screenshot%", "%Screenshot%") else null
            val items = JSONArray()
            var firstId: String? = null
            context.contentResolver.query(
                MediaStore.Images.Media.EXTERNAL_CONTENT_URI,
                projection,
                selection,
                selectionArgs,
                "${MediaStore.Images.Media.DATE_MODIFIED} DESC",
            )?.use { cursor ->
                while (cursor.moveToNext() && items.length() < limit) {
                    val id = cursor.getLong(0).toString()
                    if (firstId == null) firstId = id
                    items.put(
                        JSONObject()
                            .put("id", id)
                            .put("name", cursor.getString(1) ?: "image.jpg")
                            .put("modified_ms", cursor.getLong(2) * 1000L)
                            .put("size_bytes", cursor.getLong(3))
                            .put("width", cursor.getInt(4))
                            .put("height", cursor.getInt(5))
                            .put("folder", cursor.getString(6) ?: ""),
                    )
                }
            }
            val res = JSONObject().put("ok", true).put("count", items.length()).put("items", items)
            if (exportLatest && firstId != null) {
                val exported = exportMediaById(firstId!!)
                if (exported.optBoolean("ok")) {
                    res.put("exported_latest", exported)
                }
            }
            res
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "recent_media_failed")
        }
    }

    fun exportMediaById(id: String): JSONObject {
        if (permissionState(mediaPermissionName()) != "granted") {
            return permissionError("recent_media", deviceText(context, "请先在 App 的「设置 → 设备原生能力」授予相册读取权限。", "Grant photo access in Settings \u2192 System permissions."))
        }
        val numericId = id.toLongOrNull()
            ?: return JSONObject().put("ok", false).put("error", "invalid_media_id")
        return try {
            val contentUri = ContentUris.withAppendedId(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, numericId)
            val displayName = queryDisplayName(contentUri) ?: "media-$numericId.jpg"
            val safeName = "${numericId}-${displayName.replace(Regex("[^A-Za-z0-9._-]"), "_")}"
            val outFile = File(mediaExportDir, safeName)
            context.contentResolver.openInputStream(contentUri)?.use { input ->
                outFile.outputStream().use { output -> input.copyTo(output) }
            } ?: return JSONObject().put("ok", false).put("error", "media_unreadable")
            JSONObject()
                .put("ok", true)
                .put("id", id)
                .put("name", displayName)
                .put("host_path", outFile.absolutePath)
                .put("guest_path", "/data/dsh-home/runtime/device-media/$safeName")
                .put("size_bytes", outFile.length())
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "media_export_failed")
        }
    }

    // -------------------------------------------------------------------------
    // Contacts Search (read-only; Android ContactsContract / iOS CNContactStore)
    // -------------------------------------------------------------------------

    fun searchContacts(query: String, limit: Int): JSONObject {
        if (permissionState(Manifest.permission.READ_CONTACTS) != "granted") {
            return permissionError("contacts", deviceText(context, "请先在 App 的「设置 → 设备原生能力」授予通讯录读取权限。", "Grant contact access in Settings \u2192 System permissions."))
        }
        return try {
            val selection = if (query.isNotEmpty()) {
                "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} LIKE ? OR ${ContactsContract.CommonDataKinds.Phone.NUMBER} LIKE ?"
            } else {
                null
            }
            val args = if (query.isNotEmpty()) arrayOf("%$query%", "%$query%") else null
            val seen = LinkedHashMap<String, JSONObject>()
            context.contentResolver.query(
                ContactsContract.CommonDataKinds.Phone.CONTENT_URI,
                arrayOf(
                    ContactsContract.CommonDataKinds.Phone.CONTACT_ID,
                    ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME,
                    ContactsContract.CommonDataKinds.Phone.NUMBER,
                ),
                selection,
                args,
                "${ContactsContract.CommonDataKinds.Phone.DISPLAY_NAME} ASC",
            )?.use { cursor ->
                while (cursor.moveToNext() && seen.size < limit) {
                    val cid = cursor.getString(0) ?: continue
                    val name = cursor.getString(1) ?: ""
                    val phone = cursor.getString(2)?.trim() ?: ""
                    val entry = seen.getOrPut(cid) {
                        JSONObject().put("id", cid).put("name", name).put("phones", JSONArray())
                    }
                    if (phone.isNotEmpty()) {
                        entry.getJSONArray("phones").put(phone)
                    }
                }
            }
            val arr = JSONArray()
            for (obj in seen.values) arr.put(obj)
            JSONObject().put("ok", true).put("count", arr.length()).put("contacts", arr)
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "contacts_search_failed")
        }
    }

    // -------------------------------------------------------------------------
    // Location (cross-platform: Android LocationManager / iOS CoreLocation)
    // -------------------------------------------------------------------------

    @Suppress("MissingPermission")
    fun getLocation(geocode: Boolean): JSONObject {
        if (locationPermissionState() != "granted") {
            return permissionError("location", deviceText(context, "请先在 App 的「设置 → 设备原生能力」授予定位权限。", "Grant location access in Settings \u2192 System permissions."))
        }
        return try {
            val lm = context.getSystemService(Context.LOCATION_SERVICE) as LocationManager
            val providers = listOfNotNull(
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) LocationManager.FUSED_PROVIDER else null,
                LocationManager.GPS_PROVIDER,
                LocationManager.NETWORK_PROVIDER,
                LocationManager.PASSIVE_PROVIDER,
            )
            var best: Location? = null
            for (p in providers) {
                val loc = runCatching { lm.getLastKnownLocation(p) }.getOrNull() ?: continue
                if (best == null || loc.time > best.time) best = loc
            }
            if (best == null) {
                return JSONObject().put("ok", false).put("error", "location_unavailable")
            }
            val out = JSONObject()
                .put("ok", true)
                .put("latitude", best.latitude)
                .put("longitude", best.longitude)
                .put("accuracy_m", best.accuracy.toDouble())
                .put("provider", best.provider ?: "unknown")
                .put("timestamp_ms", best.time)
            if (geocode && Geocoder.isPresent()) {
                runCatching {
                    @Suppress("DEPRECATION")
                    val list = Geocoder(context, Locale.getDefault()).getFromLocation(best.latitude, best.longitude, 1)
                    val addr = list?.firstOrNull()
                    if (addr != null) {
                        out.put("address", addr.getAddressLine(0) ?: "")
                        out.put("city", addr.locality ?: addr.adminArea ?: "")
                        out.put("country", addr.countryName ?: "")
                    }
                }
            }
            out
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "location_failed")
        }
    }

    // -------------------------------------------------------------------------
    // Local Notifications (Android NotificationManager / iOS UNUserNotificationCenter)
    // -------------------------------------------------------------------------

    fun sendNotification(title: String, body: String): JSONObject {
        if (notificationPermissionState() != "granted") {
            return permissionError("notifications", deviceText(context, "请先在 App 的「设置 → 设备原生能力」授予通知权限。", "Enable notifications in Settings \u2192 Notifications and reminders."))
        }
        if (body.isBlank()) {
            return JSONObject().put("ok", false).put("error", "body is required")
        }
        return try {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channelId = "personal_agent_alerts"
            nm.createNotificationChannel(
                NotificationChannel(channelId, deviceText(context, "Personal Agent 提醒", "Personal Agent reminders"), NotificationManager.IMPORTANCE_HIGH),
            )
            val openIntent = PendingIntent.getActivity(
                context,
                0,
                context.packageManager.getLaunchIntentForPackage(context.packageName)!!.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_NEW_TASK),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val id = notifyIdSeq.incrementAndGet()
            val notification = Notification.Builder(context, channelId)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle(title.ifBlank { "Personal Agent" })
                .setContentText(body)
                .setStyle(Notification.BigTextStyle().bigText(body))
                .setContentIntent(openIntent)
                .setAutoCancel(true)
                .build()
            nm.notify(id, notification)
            JSONObject().put("ok", true).put("id", id)
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "notify_failed")
        }
    }

    // -------------------------------------------------------------------------
    // Speech Synthesis TTS (Android TextToSpeech / iOS AVSpeechSynthesizer)
    // -------------------------------------------------------------------------

    fun speakText(text: String, stop: Boolean, rate: Float): JSONObject {
        if (stop) {
            runCatching { tts?.stop() }
            return JSONObject().put("ok", true).put("stopped", true)
        }
        if (text.isBlank()) {
            return JSONObject().put("ok", false).put("error", "text is required")
        }
        ensureTtsInitialized()
        val engine = tts
        if (engine == null || !ttsReady) {
            return JSONObject().put("ok", false).put("error", "tts_not_ready")
        }
        engine.setSpeechRate(rate.coerceIn(0.5f, 2.0f))
        val res = engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "pa-tts-${System.currentTimeMillis()}")
        return JSONObject().put("ok", res == TextToSpeech.SUCCESS).put("length", text.length)
    }

    private fun ensureTtsInitialized() {
        if (ttsReady && tts != null) return
        val latch = CountDownLatch(1)
        runOnMainSync {
            if (tts == null) {
                tts = TextToSpeech(context.applicationContext) { status ->
                    ttsReady = status == TextToSpeech.SUCCESS
                    if (ttsReady) {
                        runCatching { tts?.language = Locale.getDefault() }
                    }
                    latch.countDown()
                }
            } else {
                latch.countDown()
            }
        }
        latch.await(3, TimeUnit.SECONDS)
    }

    // -------------------------------------------------------------------------
    // System Alarm / Timer (Android AlarmClock / iOS Clock Intents)
    // -------------------------------------------------------------------------

    fun setAlarmOrTimer(
        mode: String,
        hour: Int,
        minute: Int,
        durationSeconds: Int,
        message: String,
    ): JSONObject {
        return try {
            val intent = if (mode == "timer") {
                if (durationSeconds <= 0) {
                    return JSONObject().put("ok", false).put("error", "duration_seconds must be > 0 for timer")
                }
                Intent(AlarmClock.ACTION_SET_TIMER).apply {
                    putExtra(AlarmClock.EXTRA_LENGTH, durationSeconds)
                    if (message.isNotEmpty()) putExtra(AlarmClock.EXTRA_MESSAGE, message)
                    putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            } else {
                if (hour !in 0..23 || minute !in 0..59) {
                    return JSONObject().put("ok", false).put("error", "hour (0-23) and minute (0-59) are required for alarm")
                }
                Intent(AlarmClock.ACTION_SET_ALARM).apply {
                    putExtra(AlarmClock.EXTRA_HOUR, hour)
                    putExtra(AlarmClock.EXTRA_MINUTES, minute)
                    if (message.isNotEmpty()) putExtra(AlarmClock.EXTRA_MESSAGE, message)
                    putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                }
            }
            context.startActivity(intent)
            JSONObject()
                .put("ok", true)
                .put("mode", if (mode == "timer") "timer" else "alarm")
                .put("message", message)
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "alarm_set_failed")
        }
    }

    // -------------------------------------------------------------------------
    // Android Extended Context: Notification Listener, SMS (read-only), UsageStats
    // (Gracefully marked supported=false on future iOS clients)
    // -------------------------------------------------------------------------

    fun listNotifications(query: String, limit: Int): JSONObject {
        if (!DeviceNotificationListener.isEnabled(context)) {
            return permissionError(
                "notification_listener",
                deviceText(context, "请先在 App 的「设置 → 设备原生能力」开启「全局通知监听（通知使用权）」。", "Enable notification access in Settings \u2192 System permissions."),
            )
        }
        val items = DeviceNotificationListener.snapshotNotifications(context, query, limit)
        return JSONObject().put("ok", true).put("count", items.length()).put("notifications", items)
    }

    fun listSms(query: String, limit: Int): JSONObject {
        if (permissionState(Manifest.permission.READ_SMS) != "granted") {
            return permissionError("sms", deviceText(context, "请先在 App 的「设置 → 设备原生能力」授予短信读取权限。", "Grant SMS access in Settings \u2192 System permissions."))
        }
        return try {
            val q = query.trim().lowercase()
            val items = JSONArray()
            context.contentResolver.query(
                Telephony.Sms.Inbox.CONTENT_URI,
                arrayOf(
                    Telephony.Sms._ID,
                    Telephony.Sms.ADDRESS,
                    Telephony.Sms.BODY,
                    Telephony.Sms.DATE,
                    Telephony.Sms.READ,
                ),
                null,
                null,
                "${Telephony.Sms.DATE} DESC",
            )?.use { cursor ->
                while (cursor.moveToNext() && items.length() < limit) {
                    val address = cursor.getString(1) ?: ""
                    val body = cursor.getString(2) ?: ""
                    if (q.isNotEmpty() && !address.lowercase().contains(q) && !body.lowercase().contains(q)) {
                        continue
                    }
                    items.put(
                        JSONObject()
                            .put("id", cursor.getLong(0).toString())
                            .put("sender", address)
                            .put("body", body)
                            .put("date_ms", cursor.getLong(3))
                            .put("read", cursor.getInt(4) == 1),
                    )
                }
            }
            JSONObject().put("ok", true).put("count", items.length()).put("messages", items)
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "sms_list_failed")
        }
    }

    fun getUsageStats(days: Int, limit: Int): JSONObject {
        if (!hasUsageStatsAccess()) {
            return permissionError(
                "usage_stats",
                deviceText(context, "请先在 App 的「设置 → 设备原生能力」开启「屏幕使用时间（使用情况访问权限）」。", "Enable usage access in Settings \u2192 System permissions."),
            )
        }
        return try {
            val usm = context.getSystemService(Context.USAGE_STATS_SERVICE) as UsageStatsManager
            val endMs = System.currentTimeMillis()
            val startMs = endMs - days.toLong() * 24L * 3600_000L
            val stats = usm.queryAndAggregateUsageStats(startMs, endMs) ?: emptyMap()
            val sorted = stats.values
                .filter { it.totalTimeInForeground >= 60_000L }
                .sortedByDescending { it.totalTimeInForeground }
            var totalMs = 0L
            val apps = JSONArray()
            for (st in sorted) {
                totalMs += st.totalTimeInForeground
                if (apps.length() < limit) {
                    val label = runCatching {
                        val ai = context.packageManager.getApplicationInfo(st.packageName, 0)
                        context.packageManager.getApplicationLabel(ai).toString()
                    }.getOrDefault(st.packageName)
                    apps.put(
                        JSONObject()
                            .put("package", st.packageName)
                            .put("app_label", label)
                            .put("foreground_minutes", (st.totalTimeInForeground / 60_000L).toInt())
                            .put("last_used_ms", st.lastTimeUsed),
                    )
                }
            }
            JSONObject()
                .put("ok", true)
                .put("days", days)
                .put("total_foreground_minutes", (totalMs / 60_000L).toInt())
                .put("apps", apps)
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "usage_stats_failed")
        }
    }

    // -------------------------------------------------------------------------
    // System Share Target Inbox (Android ACTION_SEND / iOS Share Extension)
    // -------------------------------------------------------------------------

    fun ingestShareIntent(intent: Intent?): Boolean {
        if (intent == null) return false
        val action = intent.action ?: return false
        if (action != Intent.ACTION_SEND && action != Intent.ACTION_SEND_MULTIPLE) return false

        val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.trim().orEmpty()
        val text = intent.getStringExtra(Intent.EXTRA_TEXT)?.trim().orEmpty()
        val mimeType = intent.type ?: "text/plain"

        val uris = mutableListOf<Uri>()
        if (action == Intent.ACTION_SEND) {
            @Suppress("DEPRECATION")
            val single = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM)
            if (single != null) uris.add(single)
        } else {
            @Suppress("DEPRECATION")
            val multi = intent.getParcelableArrayListExtra<Uri>(Intent.EXTRA_STREAM)
            if (multi != null) uris.addAll(multi)
        }

        val files = JSONArray()
        for (uri in uris.take(8)) {
            val saved = copySharedUri(uri)
            if (saved != null) files.put(saved)
        }
        if (text.isEmpty() && subject.isEmpty() && files.length() == 0) return false

        val item = JSONObject()
            .put("id", UUID.randomUUID().toString())
            .put("received_at_ms", System.currentTimeMillis())
            .put("mime_type", mimeType)
            .put("subject", subject)
            .put("text", text)
            .put("files", files)

        synchronized(shareLock) {
            val existing = readShareItemsLocked()
            val updated = JSONArray()
            updated.put(item)
            val maxKeep = 20
            for (i in 0 until minOf(existing.length(), maxKeep - 1)) {
                updated.put(existing.get(i))
            }
            writeShareItemsLocked(updated)
        }
        return true
    }

    fun getShareInbox(clear: Boolean): JSONObject {
        synchronized(shareLock) {
            val items = readShareItemsLocked()
            if (clear) {
                writeShareItemsLocked(JSONArray())
            }
            return JSONObject().put("ok", true).put("count", items.length()).put("items", items)
        }
    }

    fun clearShareInbox(): JSONObject {
        synchronized(shareLock) {
            writeShareItemsLocked(JSONArray())
            shareFilesDir.listFiles()?.forEach { runCatching { it.delete() } }
            return JSONObject().put("ok", true).put("cleared", true)
        }
    }

    private fun copySharedUri(uri: Uri): JSONObject? {
        return runCatching {
            val name = queryDisplayName(uri) ?: "shared-${System.currentTimeMillis()}"
            val safeName = "${System.currentTimeMillis()}-${name.replace(Regex("[^A-Za-z0-9._-]"), "_")}"
            val outFile = File(shareFilesDir, safeName)
            context.contentResolver.openInputStream(uri)?.use { input ->
                outFile.outputStream().use { output -> input.copyTo(output) }
            } ?: return null
            JSONObject()
                .put("name", name)
                .put("mime_type", context.contentResolver.getType(uri) ?: "application/octet-stream")
                .put("host_path", outFile.absolutePath)
                .put("guest_path", "/data/dsh-home/runtime/share-inbox/$safeName")
                .put("size_bytes", outFile.length())
        }.getOrNull()
    }

    private fun queryDisplayName(uri: Uri): String? {
        return runCatching {
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use { c ->
                if (c.moveToFirst()) c.getString(0) else null
            }
        }.getOrNull()
    }

    private fun readShareItemsLocked(): JSONArray {
        if (!shareInboxFile.exists()) return JSONArray()
        return runCatching { JSONArray(shareInboxFile.readText()) }.getOrDefault(JSONArray())
    }

    private fun writeShareItemsLocked(items: JSONArray) {
        val tmp = File("${shareInboxFile.absolutePath}.tmp")
        tmp.writeText(items.toString())
        tmp.renameTo(shareInboxFile)
    }

    private fun permissionError(capability: String, message: String): JSONObject {
        return JSONObject()
            .put("ok", false)
            .put("error", "permission_denied")
            .put("capability", capability)
            .put("message", message)
    }

    private fun runOnMainSync(block: () -> Unit) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            block()
            return
        }
        val latch = CountDownLatch(1)
        mainHandler.post {
            try {
                block()
            } finally {
                latch.countDown()
            }
        }
        latch.await(3, TimeUnit.SECONDS)
    }
}

private fun deviceText(context: Context, zh: String, en: String): String =
    if (context.getSharedPreferences("app_locale", Context.MODE_PRIVATE).getString("language", "zh-CN") == "en") en else zh
