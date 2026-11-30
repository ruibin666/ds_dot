import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { exposeTools } from '@personal-agent/dsh-native-capabilities'
import { registerDeviceBridge } from './tools.ts'
export const name = 'pa-device-bridge'
export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'productTools']
export const Config = Schema.object({})
export const toolNames = ["device_capabilities", "device_share_inbox", "device_clipboard_read", "device_clipboard_write", "device_calendar_list", "device_calendar_create", "device_recent_media", "device_contacts_search", "device_location", "device_notify", "device_speak", "device_alarm_set", "device_notifications_list", "device_sms_list", "device_usage_stats"] as const
export function apply(ctx: Context) {
  if (ctx.get('tenantPolicy')?.allowDesktopControl === false) return
  ctx.effect(() => registerDeviceBridge(ctx))
  exposeTools(ctx, toolNames, ['device_clipboard_write', 'device_calendar_create', 'device_notify', 'device_speak', 'device_alarm_set', 'device_share_inbox'])
}
