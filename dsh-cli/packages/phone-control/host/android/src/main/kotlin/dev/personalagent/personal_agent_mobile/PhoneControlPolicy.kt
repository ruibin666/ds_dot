package dev.personalagent.personal_agent_mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Native authority. No policy mutation or approval route is exposed to the agent HTTP bridge. */
class PhoneControlPolicy(private val context: Context) {
    private val prefs = context.getSharedPreferences("phone-control-policy", Context.MODE_PRIVATE)
    @Volatile var changed: (() -> Unit)? = null
    @Volatile var revision = 0L
        private set
    private data class Request(val id: String, val pkg: String, val action: String, val detail: String,
        val latch: CountDownLatch = CountDownLatch(1), var approved: Boolean = false)
    private var pending: Request? = null
    private val detectedDefaults: MutableMap<String, String> by lazy {
        val result = defaults.toMutableMap()
        val pm = context.packageManager
        val apps = pm.queryIntentActivities(Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER), 0)
        for (app in apps) {
            val label = app.loadLabel(pm).toString()
            if (financialName.containsMatchIn(label)) result[app.activityInfo.packageName] = label
        }
        result
    }
    private val notifications = context.getSystemService(NotificationManager::class.java)

    companion object {
        private const val NOTIFICATION_ID = 48120
        private val financialName = Regex("银行|銀行|金融|证券|證券|期货|期貨|基金|贷款|貸款|保险|保險|理财|理財|(?i)\\b(bank|banking|finance|brokerage|securities|insurance)\\b")
        // Exact Android package IDs; defaults cover common banking, payment and securities apps.
        val defaults = mapOf(
            "com.icbc" to "中国工商银行", "com.chinamworld.main" to "中国建设银行",
            "com.android.bankabc" to "中国农业银行", "com.chinamworld.bocmbci" to "中国银行",
            "cmb.pb" to "招商银行", "com.bankcomm.Bankcomm" to "交通银行",
            "com.yitong.mbank.psbc" to "中国邮政储蓄银行", "com.citic.bank.mobile" to "中信银行",
            "com.pingan.paces.ccms" to "平安口袋银行", "cn.com.spdb.mobilebank.per" to "浦发银行",
            "com.cebbank.mobile.cemb" to "光大银行", "com.cib.cibmb" to "兴业银行",
            "com.cmbc.cc.mbank" to "民生银行", "com.eg.android.AlipayGphone" to "支付宝",
            "com.unionpay" to "云闪付", "com.jd.jrapp" to "京东金融",
            "com.hexin.plat.android" to "同花顺", "com.eastmoney.android.berlin" to "东方财富",
            "com.hundsun.winner.pazq" to "平安证券", "com.android.haitong" to "海通证券",
            "com.tencent.portfolio" to "腾讯自选股", "com.futu.futunn" to "富途牛牛"
        )
    }

    @Synchronized fun snapshot(): Map<String, Any> = mapOf(
        "mode" to prefs.getString("mode", "ask")!!,
        "rules" to rules(), "defaults" to detectedDefaults.toMap(),
    )
    @Synchronized fun rules(): Map<String, String> {
        val result = detectedDefaults.keys.associateWith { "deny" }.toMutableMap()
        val overrides = JSONObject(prefs.getString("rules", "{}")!!)
        for (pkg in overrides.keys()) {
            val rule = overrides.getString(pkg)
            if (rule == "inherit") result.remove(pkg) else result[pkg] = rule
        }
        // The agent cannot enter this app to approve its own request or change these rules.
        result[context.packageName] = "deny"
        return result
    }
    @Synchronized fun ruleFor(pkg: String): String? {
        if (pkg.isEmpty()) return null
        if (!detectedDefaults.containsKey(pkg)) {
            val name = label(pkg)
            if (financialName.containsMatchIn(name)) detectedDefaults[pkg] = name
        }
        return rules()[pkg]
    }
    @Synchronized fun update(mode: String?, pkg: String?, rule: String?): Map<String, Any> {
        if (mode != null) require(mode == "ask" || mode == "auto")
        if (pkg != null) {
            require(pkg != context.packageName && pkg.matches(Regex("[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+")))
            require(rule in listOf("deny", "ask", "inherit"))
            val overrides = JSONObject(prefs.getString("rules", "{}")!!).put(pkg, rule)
            prefs.edit().putString("rules", overrides.toString()).commit()
        }
        if (mode != null) prefs.edit().putString("mode", mode).commit()
        invalidate()
        return snapshot()
    }
    @Synchronized fun invalidate() {
        revision++
        pending?.let { it.approved = false; it.latch.countDown() }
        pending = null
        notifications.cancel(NOTIFICATION_ID)
        signal()
    }
    @Synchronized fun pendingMap(): Map<String, String>? = pending?.let {
        mapOf("id" to it.id, "package" to it.pkg, "app" to label(it.pkg), "action" to actionLabel(it.action), "detail" to it.detail)
    }
    @Synchronized fun decide(id: String, approved: Boolean) {
        val request = pending ?: return
        if (request.id != id) return
        request.approved = approved
        request.latch.countDown()
        pending = null
        notifications.cancel(NOTIFICATION_ID)
        signal()
    }
    private fun signal() { Handler(Looper.getMainLooper()).post { changed?.invoke() } }
    private fun label(pkg: String): String = runCatching {
        context.packageManager.getApplicationLabel(context.packageManager.getApplicationInfo(pkg, 0)).toString()
    }.getOrDefault(defaults[pkg] ?: pkg)

    /** One approval, bound to the waiting native call; no reusable agent-supplied approval token. */
    fun authorize(pkg: String, op: String, args: JSONObject): Boolean {
        val request: Request
        synchronized(this) {
            val rule = ruleFor(pkg)
            if (rule == "deny") return false
            if (op == "capture") return true
            if (rule != "ask" && prefs.getString("mode", "ask") == "auto") return true
            if (pending != null) return false
            val action = when (op) {
                "launchApp" -> "打开应用"; "tap" -> "点击"; "swipe" -> "滑动"
                "key" -> "按键"; "inputText" -> "输入文字"; else -> op
            }
            val detail = when (op) {
                "inputText" -> args.optString("text")
                "key" -> args.optString("key")
                "tap" -> phoneText(context, "坐标 (${args.optDouble("x")}, ${args.optDouble("y")})", "Coordinates (${args.optDouble("x")}, ${args.optDouble("y")})")
                "swipe" -> phoneText(context, "从 (${args.optDouble("x1")}, ${args.optDouble("y1")}) 到 (${args.optDouble("x2")}, ${args.optDouble("y2")})", "From (${args.optDouble("x1")}, ${args.optDouble("y1")}) to (${args.optDouble("x2")}, ${args.optDouble("y2")})")
                else -> label(pkg)
            }
            request = Request(UUID.randomUUID().toString(), pkg, action, detail)
            pending = request
            showNotification(request)
            signal()
        }
        val answered = request.latch.await(90, TimeUnit.SECONDS)
        synchronized(this) {
            if (pending === request) { pending = null; notifications.cancel(NOTIFICATION_ID); signal() }
            return answered && request.approved
        }
    }
    private fun actionLabel(action: String): String = when (action) {
        "打开应用" -> phoneText(context, action, "Open app")
        "点击" -> phoneText(context, action, "Tap")
        "滑动" -> phoneText(context, action, "Swipe")
        "按键" -> phoneText(context, action, "Press key")
        "输入文字" -> phoneText(context, action, "Enter text")
        else -> action
    }
    private fun showNotification(r: Request) {
        notifications.createNotificationChannel(NotificationChannel("phone-approval", phoneText(context, "手机操控确认", "Phone control approvals"), NotificationManager.IMPORTANCE_HIGH))
        fun action(allow: Boolean): PendingIntent = PendingIntent.getBroadcast(context, if (allow) 48121 else 48122,
            Intent(context, Receiver::class.java).putExtra("id", r.id).putExtra("approved", allow),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val open = PendingIntent.getActivity(context, 48123,
            context.packageManager.getLaunchIntentForPackage(context.packageName)!!.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(context, "phone-approval")
            .setSmallIcon(android.R.drawable.ic_dialog_info).setContentTitle(phoneText(context, "允许本次手机操作？", "Allow this phone action?"))
            .setContentText("${label(r.pkg)} · ${actionLabel(r.action)}").setContentIntent(open)
            .setStyle(Notification.BigTextStyle().bigText("${label(r.pkg)} · ${actionLabel(r.action)}\n${if (r.action == "输入文字") phoneText(context, "输入内容请打开应用查看", "Open the app to view the input text") else r.detail}"))
            .setVisibility(Notification.VISIBILITY_PRIVATE).setTimeoutAfter(90_000)
            .addAction(Notification.Action.Builder(null, phoneText(context, "拒绝", "Deny"), action(false)).build())
            .addAction(Notification.Action.Builder(null, phoneText(context, "允许本次", "Allow once"), action(true)).build()).build()
        runCatching { notifications.notify(NOTIFICATION_ID, notification) }
    }
    class Receiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            PhoneAdbManager.sharedManager(context).policy.decide(intent.getStringExtra("id") ?: return, intent.getBooleanExtra("approved", false))
        }
    }
}
