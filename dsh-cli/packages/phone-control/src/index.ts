import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { exposeTools } from '@personal-agent/dsh-native-capabilities'
import { registerPhoneDesktop } from './tools.ts'
export const name = 'pa-phone-control'
export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'productTools']
export const Config = Schema.object({})
export const toolNames = ["phone_desktop_status", "phone_desktop_start", "phone_desktop_list_apps", "phone_desktop_open_app", "phone_desktop_screenshot", "phone_desktop_tap", "phone_desktop_swipe", "phone_desktop_key", "phone_desktop_input_text"] as const
export function apply(ctx: Context) {
  if (ctx.get('tenantPolicy')?.allowDesktopControl === false) return
  ctx.effect(() => registerPhoneDesktop(ctx))
  exposeTools(ctx, toolNames, ['phone_desktop_start', 'phone_desktop_open_app', 'phone_desktop_tap', 'phone_desktop_swipe', 'phone_desktop_key', 'phone_desktop_input_text'])
}
