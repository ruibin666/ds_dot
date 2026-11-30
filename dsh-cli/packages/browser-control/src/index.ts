import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { exposeTools } from '@personal-agent/dsh-native-capabilities'
import { registerBrowserUse } from './tools.ts'
export const name = 'pa-browser-control'
export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'productTools']
export const Config = Schema.object({})
export const toolNames = ["browser_open_tab", "browser_list_tabs", "browser_snapshot", "browser_click", "browser_type", "browser_screenshot", "browser_close_tab"] as const
export function apply(ctx: Context) {
  ctx.effect(() => registerBrowserUse(ctx, ctx.get('tenantPolicy')))
  exposeTools(ctx, toolNames, ['browser_open_tab', 'browser_click', 'browser_type', 'browser_close_tab'])
}
