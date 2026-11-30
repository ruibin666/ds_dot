import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-llm'
/**
 * Platform-neutral DSH CLI integration plugin (`device-bridge`) for native
 * mobile device capabilities shared across Android and future iOS clients:
 * - Capabilities & device telemetry (`device_capabilities`)
 * - System Share Target inbox (`device_share_inbox`)
 * - Clipboard read/write (`device_clipboard_read`, `device_clipboard_write`)
 * - System calendar read/create (`device_calendar_list`, `device_calendar_create`)
 * - Recent photos & screenshots (`device_recent_media`, pairs with `read_image`)
 * - Read-only contacts search (`device_contacts_search`)
 *
 * Transport is abstracted behind `DeviceBridgeTransport`:
 * - Local Android PRoot uses `LocalHttpDeviceTransport` (`$DSH_HOME/runtime/device-bridge.json`)
 * - Future iOS / remote mobile clients can plug in a remote relay transport without
 *   changing any tool schemas or prompts.
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'

export interface DeviceBridgeDiscovery {
  version: number
  platform: 'android' | 'ios' | string
  port: number
  token: string
}

export interface DeviceBridgeTransport {
  readonly id: string
  isAvailable(): boolean
  invoke<T = Record<string, unknown>>(action: string, params?: Record<string, unknown>): Promise<T>
}

function resolveDshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.ds-dot')
}

export function readDeviceBridgeDiscovery(dshHome = resolveDshHome()): DeviceBridgeDiscovery | null {
  const file = join(dshHome, 'runtime', 'device-bridge.json')
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<DeviceBridgeDiscovery>
    if (typeof raw.port !== 'number' || raw.port <= 0 || typeof raw.token !== 'string' || !raw.token) {
      return null
    }
    return {
      version: typeof raw.version === 'number' ? raw.version : 1,
      platform: typeof raw.platform === 'string' && raw.platform ? raw.platform : 'android',
      port: raw.port,
      token: raw.token,
    }
  } catch {
    return null
  }
}

export class LocalHttpDeviceTransport implements DeviceBridgeTransport {
  readonly id = 'local-http'
  private readonly dshHome: string | undefined

  constructor(dshHome?: string) {
    this.dshHome = dshHome
  }

  isAvailable(): boolean {
    return readDeviceBridgeDiscovery(this.dshHome) !== null
  }

  async invoke<T = Record<string, unknown>>(
    action: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    const discovery = readDeviceBridgeDiscovery(this.dshHome)
    if (!discovery) {
      throw new Error('手机设备原生能力桥接未连接：请确保手机 App 处于运行状态后重试。')
    }
    const res = await fetch(`http://127.0.0.1:${discovery.port}/rpc`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${discovery.token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action, params }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => {
      throw new Error('无法连接手机设备能力桥接服务，请重新打开手机 App 后重试。')
    })

    const text = await res.text()
    const parsed = text ? (JSON.parse(text) as T & { ok?: boolean; error?: string; message?: string }) : ({} as T & { ok?: boolean; error?: string; message?: string })
    if (!res.ok || parsed.ok === false) {
      const detail = parsed.message || parsed.error || `HTTP ${res.status}`
      throw new Error(`device_bridge ${action} failed: ${detail}`)
    }
    return parsed
  }
}

export const deviceBridgePlugin = {
  id: 'device-bridge',
  version: '1.2.0',
  toolNames: [
    'device_capabilities',
    'device_share_inbox',
    'device_clipboard_read',
    'device_clipboard_write',
    'device_calendar_list',
    'device_calendar_create',
    'device_recent_media',
    'device_contacts_search',
    'device_location',
    'device_notify',
    'device_speak',
    'device_alarm_set',
    'device_notifications_list',
    'device_sms_list',
    'device_usage_stats',
  ] as const,
}

export function shouldEnableDeviceBridge(transport: DeviceBridgeTransport): boolean {
  const runtime = process.env.DS_DOT_RUNTIME ?? ''
  if (runtime.startsWith('android') || runtime.startsWith('ios')) return true
  return transport.isAvailable()
}

export function registerDeviceBridge(
  ctx: Context,
  transport: DeviceBridgeTransport = new LocalHttpDeviceTransport(),
): () => void {
  if (!shouldEnableDeviceBridge(transport)) {
    return () => {}
  }

  ctx.get('systemPrompt')?.section({
    name: 'device-bridge-plugin',
    order: 945,
    text: () => {
      return [
        '[移动设备原生能力插件（device-bridge）]',
        '你已挂载跨平台移动设备原生能力工具（无需开启副桌面或无线调试）：',
        '- `device_capabilities`：查询当前手机平台（Android/iOS）、电量/网络及各项权限状态。',
        '- `device_share_inbox`：读取用户通过系统「分享」投递过来的文本、链接、图片或 PDF。',
        '- `device_clipboard_read` / `device_clipboard_write`：读写手机剪贴板。',
        '- `device_calendar_list` / `device_calendar_create`：读取或创建手机系统日历日程。',
        '- `device_recent_media`：列出手机最近照片/截图，可导出最新截图并用 `read_image` 直接看图。',
        '- `device_contacts_search`：只读搜索手机通讯录联系人。',
        '- `device_location`：读取当前手机位置与城市/街道信息。',
        '- `device_notify`：推送原生系统通知提醒用户（点击直达 App）。',
        '- `device_speak`：通过系统 TTS 语音播报回复内容。',
        '- `device_alarm_set`：直接设置系统闹钟或倒计时。',
        '- `device_notifications_list`：读取手机全局通知（微信/快递/验证码/提醒等，需开启通知使用权）。',
        '- `device_sms_list`：只读查询手机短信收件箱（验证码/账单/物流）。',
        '- `device_usage_stats`：查看各 App 屏幕使用时长统计。',
        '若某项能力返回 `permission_denied`，请明确告诉用户在 App「设置 → 设备原生能力」中开启对应权限。',
      ].join('\n')
    },
  })

  ctx.tools.register(defineTool({
    name: 'device_capabilities',
    description: 'Inspect mobile device platform (android/ios), battery/network telemetry, permission states, and share inbox count.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      return JSON.stringify(await transport.invoke('capabilities'))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_share_inbox',
    description: 'Read items shared from other apps via the OS Share sheet (links, text, images, PDFs).',
    parameters: {
      clear: { type: 'boolean', description: 'Optional: clear inbox after reading (default false).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ clear }) {
      return JSON.stringify(await transport.invoke('share_inbox_list', { clear: clear === true }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_clipboard_read',
    description: 'Read current text from the mobile device clipboard.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      return JSON.stringify(await transport.invoke('clipboard_read'))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_clipboard_write',
    description: 'Write text to the mobile device clipboard so the user can paste it anywhere.',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to copy into the clipboard.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ text }) {
      const value = String(text)
      if (!value) throw new ToolArgsError(['text is required.'])
      return JSON.stringify(await transport.invoke('clipboard_write', { text: value }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_calendar_list',
    description: 'List upcoming or recent events from the mobile OS system calendar.',
    parameters: {
      start_iso: { type: 'string', description: 'Optional ISO-8601 start timestamp (defaults to 24h ago).' },
      end_iso: { type: 'string', description: 'Optional ISO-8601 end timestamp (defaults to 14 days ahead).' },
      limit: { type: 'number', description: 'Max events to return (default 30).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ start_iso, end_iso, limit }) {
      const params: Record<string, unknown> = {}
      if (typeof start_iso === 'string' && start_iso.trim()) {
        const ms = Date.parse(start_iso)
        if (!Number.isFinite(ms)) throw new ToolArgsError(['start_iso must be a valid ISO-8601 timestamp.'])
        params.start_ms = ms
      }
      if (typeof end_iso === 'string' && end_iso.trim()) {
        const ms = Date.parse(end_iso)
        if (!Number.isFinite(ms)) throw new ToolArgsError(['end_iso must be a valid ISO-8601 timestamp.'])
        params.end_ms = ms
      }
      if (typeof limit === 'number' && Number.isFinite(limit)) {
        params.limit = Math.max(1, Math.min(100, Math.floor(limit)))
      }
      return JSON.stringify(await transport.invoke('calendar_list', params))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_calendar_create',
    description: 'Create an event in the mobile OS system calendar.',
    parameters: {
      title: { type: 'string', required: true, description: 'Event title.' },
      start_iso: { type: 'string', required: true, description: 'Start time as ISO-8601 string (e.g. 2026-11-28T09:00:00+08:00).' },
      end_iso: { type: 'string', description: 'Optional end time as ISO-8601 string (defaults to +1 hour).' },
      description: { type: 'string', description: 'Optional notes/description.' },
      location: { type: 'string', description: 'Optional location.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ title, start_iso, end_iso, description, location }) {
      const cleanTitle = String(title).trim()
      const startMs = Date.parse(String(start_iso))
      if (!cleanTitle) throw new ToolArgsError(['title is required.'])
      if (!Number.isFinite(startMs)) throw new ToolArgsError(['start_iso must be a valid ISO-8601 timestamp.'])
      let endMs = 0
      if (typeof end_iso === 'string' && end_iso.trim()) {
        endMs = Date.parse(end_iso)
        if (!Number.isFinite(endMs)) throw new ToolArgsError(['end_iso must be a valid ISO-8601 timestamp.'])
      }
      return JSON.stringify(
        await transport.invoke('calendar_create', {
          title: cleanTitle,
          start_ms: startMs,
          end_ms: endMs,
          description: typeof description === 'string' ? description : '',
          location: typeof location === 'string' ? location : '',
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_recent_media',
    description: 'List recent photos/screenshots on the mobile device, or export an image to a local file path for read_image.',
    parameters: {
      screenshots_only: { type: 'boolean', description: 'Filter to screenshots only (default false).' },
      export_latest: { type: 'boolean', description: 'Export the newest matching image immediately and return guest_path for read_image.' },
      export_id: { type: 'string', description: 'Optional specific media id (from a previous list) to export to disk.' },
      limit: { type: 'number', description: 'Max items to list (default 10).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ screenshots_only, export_latest, export_id, limit }) {
      if (typeof export_id === 'string' && export_id.trim()) {
        return JSON.stringify(await transport.invoke('media_export', { id: export_id.trim() }))
      }
      return JSON.stringify(
        await transport.invoke('recent_media_list', {
          screenshots_only: screenshots_only === true,
          export_latest: export_latest === true,
          limit: typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(30, Math.floor(limit))) : 10,
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_contacts_search',
    description: 'Search mobile OS contacts (read-only) by name or phone number.',
    parameters: {
      query: { type: 'string', description: 'Optional search keyword (name or phone substring).' },
      limit: { type: 'number', description: 'Max contacts to return (default 20).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ query, limit }) {
      return JSON.stringify(
        await transport.invoke('contacts_search', {
          query: typeof query === 'string' ? query.trim() : '',
          limit: typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 20,
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_location',
    description: 'Read current mobile device coordinates and optional reverse-geocoded city/address.',
    parameters: {
      geocode: { type: 'boolean', description: 'Include city/address reverse geocoding (default true).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ geocode }) {
      return JSON.stringify(await transport.invoke('location_get', { geocode: geocode !== false }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_notify',
    description: 'Send a native OS notification banner to alert the user (tapping opens Personal Agent).',
    parameters: {
      title: { type: 'string', description: 'Notification title (default Personal Agent).' },
      body: { type: 'string', required: true, description: 'Notification body text.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ title, body }) {
      const cleanBody = String(body).trim()
      if (!cleanBody) throw new ToolArgsError(['body is required.'])
      return JSON.stringify(
        await transport.invoke('notify_send', {
          title: typeof title === 'string' && title.trim() ? title.trim() : 'Personal Agent',
          body: cleanBody,
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_speak',
    description: 'Speak text aloud using the mobile OS text-to-speech engine (or stop current speech).',
    parameters: {
      text: { type: 'string', description: 'Text to speak aloud.' },
      stop: { type: 'boolean', description: 'Stop any ongoing speech (default false).' },
      rate: { type: 'number', description: 'Speech rate between 0.5 and 2.0 (default 1.0).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ text, stop, rate }) {
      if (stop === true) {
        return JSON.stringify(await transport.invoke('tts_speak', { stop: true }))
      }
      const clean = typeof text === 'string' ? text.trim() : ''
      if (!clean) throw new ToolArgsError(['text is required unless stop=true.'])
      return JSON.stringify(
        await transport.invoke('tts_speak', {
          text: clean,
          stop: false,
          rate: typeof rate === 'number' && Number.isFinite(rate) ? rate : 1.0,
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_alarm_set',
    description: 'Create a native OS alarm (mode="alarm" with hour/minute) or countdown timer (mode="timer" with duration_seconds).',
    parameters: {
      mode: { type: 'string', description: '"alarm" (default) or "timer".' },
      hour: { type: 'number', description: 'Alarm hour (0-23), required when mode="alarm".' },
      minute: { type: 'number', description: 'Alarm minute (0-59), required when mode="alarm".' },
      duration_seconds: { type: 'number', description: 'Countdown seconds, required when mode="timer".' },
      message: { type: 'string', description: 'Optional label for the alarm or timer.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ mode, hour, minute, duration_seconds, message }) {
      const m = typeof mode === 'string' && mode.trim().toLowerCase() === 'timer' ? 'timer' : 'alarm'
      if (m === 'timer') {
        const secs = Math.floor(Number(duration_seconds))
        if (!Number.isFinite(secs) || secs <= 0) {
          throw new ToolArgsError(['duration_seconds must be a positive number for mode="timer".'])
        }
        return JSON.stringify(
          await transport.invoke('alarm_set', {
            mode: 'timer',
            duration_seconds: secs,
            message: typeof message === 'string' ? message.trim() : '',
          }),
        )
      }
      const h = Math.floor(Number(hour))
      const min = Math.floor(Number(minute))
      if (!Number.isFinite(h) || h < 0 || h > 23 || !Number.isFinite(min) || min < 0 || min > 59) {
        throw new ToolArgsError(['hour (0-23) and minute (0-59) are required for mode="alarm".'])
      }
      return JSON.stringify(
        await transport.invoke('alarm_set', {
          mode: 'alarm',
          hour: h,
          minute: min,
          message: typeof message === 'string' ? message.trim() : '',
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_notifications_list',
    description: 'Read recent/active system notifications across apps (Android NotificationListenerService; unsupported on iOS).',
    parameters: {
      query: { type: 'string', description: 'Optional keyword filter matching app name, title, or body.' },
      limit: { type: 'number', description: 'Max notifications to return (default 30).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ query, limit }) {
      return JSON.stringify(
        await transport.invoke('notifications_list', {
          query: typeof query === 'string' ? query.trim() : '',
          limit: typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(80, Math.floor(limit))) : 30,
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_sms_list',
    description: 'Read recent incoming SMS messages (read-only; Android only, unsupported on iOS).',
    parameters: {
      query: { type: 'string', description: 'Optional keyword filter matching sender or message body.' },
      limit: { type: 'number', description: 'Max SMS messages to return (default 20).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ query, limit }) {
      return JSON.stringify(
        await transport.invoke('sms_list', {
          query: typeof query === 'string' ? query.trim() : '',
          limit: typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(50, Math.floor(limit))) : 20,
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'device_usage_stats',
    description: 'Read per-app screen time usage statistics over recent days (Android UsageStatsManager; unsupported on iOS).',
    parameters: {
      days: { type: 'number', description: 'Lookback window in days (1-14, default 1).' },
      limit: { type: 'number', description: 'Max top apps to return (default 15).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ days, limit }) {
      return JSON.stringify(
        await transport.invoke('usage_stats', {
          days: typeof days === 'number' && Number.isFinite(days) ? Math.max(1, Math.min(14, Math.floor(days))) : 1,
          limit: typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(40, Math.floor(limit))) : 15,
        }),
      )
    },
  }))

  return () => {}
}
