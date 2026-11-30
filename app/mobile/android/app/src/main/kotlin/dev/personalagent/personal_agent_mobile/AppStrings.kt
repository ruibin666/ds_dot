package dev.personalagent.personal_agent_mobile

import android.content.Context

/** App language also applies when a service starts without a Flutter screen. */
object AppStrings {
    private var context: Context? = null
    fun init(value: Context) { context = value.applicationContext }
    fun set(value: Context, language: String) {
        init(value)
        value.getSharedPreferences("app_locale", Context.MODE_PRIVATE).edit()
            .putString("language", if (language == "en") "en" else "zh-CN").apply()
    }
    fun refreshChannels(value: Context) {
        val manager = value.getSystemService(android.app.NotificationManager::class.java)
        val names = mapOf(
            "personal_agent_runtime" to text("本地引擎", "Local engine"),
            "personal_agent_approvals" to text("操作审批", "Action approvals"),
            "personal_agent_tasks" to text("对话与后台任务消息", "Chat and task messages"),
            "personal_agent_alerts" to text("Personal Agent 提醒", "Personal Agent reminders"),
            "pa_phone_pairing" to text("无线调试配对", "Wireless debugging pairing"),
            "phone-approval" to text("手机操控确认", "Phone control approvals"),
        )
        for ((id, name) in names) {
            val channel = manager.getNotificationChannel(id) ?: continue
            channel.name = name
            manager.createNotificationChannel(channel)
        }
    }
    fun text(zh: String, en: String): String =
        if (context?.getSharedPreferences("app_locale", Context.MODE_PRIVATE)?.getString("language", "zh-CN") == "en") en else zh
}
