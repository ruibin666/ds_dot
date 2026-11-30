import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { exposeTools } from '@personal-agent/dsh-native-capabilities'
import { registerXfceDesktop } from './tools.ts'
export const name = 'pa-xfce-control'
export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'productTools', 'attachments', 'llm']
export const Config = Schema.object({})
export const toolNames = ["xfce_desktop_status", "xfce_desktop_start", "xfce_desktop_pause", "xfce_desktop_restart", "xfce_desktop_screenshot", "xfce_desktop_open_url", "xfce_desktop_launch_app", "xfce_desktop_click", "xfce_desktop_type", "xfce_desktop_key"] as const
export function apply(ctx: Context) {
  if (ctx.get('tenantPolicy')?.allowDesktopControl === false) return
  ctx.effect(() => registerXfceDesktop(ctx))
  exposeTools(ctx, toolNames, ['xfce_desktop_start', 'xfce_desktop_pause', 'xfce_desktop_restart', 'xfce_desktop_open_url', 'xfce_desktop_launch_app', 'xfce_desktop_click', 'xfce_desktop_type', 'xfce_desktop_key'])
}
