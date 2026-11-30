package dev.personalagent.personal_agent_mobile

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.RemoteInput
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import kotlin.concurrent.thread

/**
 * LADB / DSHGo-style heads-up notification with an inline [RemoteInput] box so
 * the user can type the 6-digit pairing code right from the notification shade
 * while staying on the system "使用配对码配对设备" dialog (which otherwise
 * closes its pairing port the moment you leave the dialog).
 */
object PhoneAdbPairingNotification {
    const val CHANNEL_ID = "pa_phone_pairing"
    const val NOTIFICATION_ID = 0x5041
    const val CODE_KEY = "pa_pairing_code"
    const val ACTION_SUBMIT = "dev.personalagent.embedded.PHONE_ADB_PAIR_CODE"

    fun show(context: Context) {
        val nm = context.getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(
            NotificationChannel(CHANNEL_ID, phoneText(context, "无线调试配对", "Wireless debugging pairing"), NotificationManager.IMPORTANCE_HIGH),
        )
        val remoteInput = RemoteInput.Builder(CODE_KEY)
            .setLabel(phoneText(context, "输入 6 位配对码", "Enter the 6-digit pairing code"))
            .build()
        val submitIntent = Intent(ACTION_SUBMIT).setPackage(context.packageName)
        val pending = PendingIntent.getBroadcast(
            context,
            0,
            submitIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE,
        )
        val action = Notification.Action.Builder(0, phoneText(context, "输入配对码", "Enter pairing code"), pending)
            .addRemoteInput(remoteInput)
            .setAllowGeneratedReplies(false)
            .build()
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle(phoneText(context, "手机副桌面 · 等待配对码", "Phone desktop \u00b7 Awaiting pairing code"))
            .setContentText(phoneText(context, "停留在系统配对弹窗，下拉点「输入配对码」填 6 位数字即可", "Keep the system pairing dialog open. Enter its 6-digit code in this notification."))
            .setOngoing(true)
            .addAction(action)
            .build()
        nm.notify(NOTIFICATION_ID, notification)
    }

    fun dismiss(context: Context) {
        context.getSystemService(NotificationManager::class.java).cancel(NOTIFICATION_ID)
    }

    fun showResult(context: Context, ok: Boolean, detail: String?) {
        val nm = context.getSystemService(NotificationManager::class.java)
        val openApp = PendingIntent.getActivity(
            context,
            NOTIFICATION_ID,
            context.packageManager.getLaunchIntentForPackage(context.packageName)!!.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val title = if (ok) "手机副桌面配对成功" else "无线调试配对失败"
        val body = if (ok) {
            "点此返回 PA Embedded，直接点击「开启手机副桌面」即可使用"
        } else {
            detail ?: "请确认停留在配对码弹窗并重试"
        }
        val notification = Notification.Builder(context, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_sys_data_bluetooth)
            .setContentTitle(title)
            .setContentText(body)
            .setStyle(Notification.BigTextStyle().bigText(body))
            .setContentIntent(openApp)
            .setOnlyAlertOnce(true)
            .setAutoCancel(true)
            .build()
        nm.notify(NOTIFICATION_ID, notification)
    }

    class Receiver : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val code = RemoteInput.getResultsFromIntent(intent)
                ?.getCharSequence(CODE_KEY)
                ?.toString()
                ?.trim()
                ?: return
            val appCtx = context.applicationContext
            val pendingResult = goAsync()
            thread(name = "pa-adb-pair-notif", isDaemon = true) {
                try {
                    val manager = PhoneAdbManager.sharedManager(appCtx)
                    // Give mDNS a brief moment if it was just discovered.
                    val res = manager.pair(code, null)
                    val ok = res["ok"] == true
                    val err = res["error"] as? String
                    showResult(appCtx, ok, err)
                } finally {
                    pendingResult.finish()
                }
            }
        }
    }
}

internal fun phoneText(context: Context, zh: String, en: String): String =
    if (context.getSharedPreferences("app_locale", Context.MODE_PRIVATE).getString("language", "zh-CN") == "en") en else zh
