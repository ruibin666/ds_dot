import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { exposeTools } from '@personal-agent/dsh-native-capabilities'
import { registerComputerUse } from './tools.ts'
export const name = 'pa-computer-control'
export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'productTools']
export const Config = Schema.object({})
export const toolNames = ["desktop_list_apps", "desktop_get_app", "desktop_list_windows", "desktop_get_state", "desktop_invoke", "desktop_click", "desktop_type_text", "desktop_press_key", "desktop_screenshot"] as const
export function apply(ctx: Context) {
  if (ctx.get('tenantPolicy')?.allowDesktopControl === false) return
  ctx.effect(() => registerComputerUse(ctx))
  exposeTools(ctx, toolNames, ['desktop_invoke', 'desktop_click', 'desktop_type_text', 'desktop_press_key'])
}
