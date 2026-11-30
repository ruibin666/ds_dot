import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-llm'
/**
 * DSH CLI tool plugin for controlling the Android Self-ADB Phone Virtual Desktop
 * (`$DSH_HOME/runtime/phone-desktop.json` loopback HTTP bridge).
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'

type BridgeDiscovery = {
  port: number
  token: string
}

function resolveDshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.ds-dot')
}

export function readPhoneDesktopBridge(dshHome = resolveDshHome()): BridgeDiscovery | null {
  const file = join(dshHome, 'runtime', 'phone-desktop.json')
  if (!existsSync(file)) return null
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { port?: unknown; token?: unknown }
    if (typeof raw.port !== 'number' || raw.port <= 0 || typeof raw.token !== 'string' || !raw.token) {
      return null
    }
    return { port: raw.port, token: raw.token }
  } catch {
    return null
  }
}

export async function callPhoneDesktopBridge<T = unknown>(
  method: 'GET' | 'POST',
  path: string,
  body?: Record<string, unknown>,
  dshHome = resolveDshHome(),
): Promise<T> {
  const bridge = readPhoneDesktopBridge(dshHome)
  if (!bridge) {
    throw new Error('手机副桌面未运行：请先在 App 的「设置 → 手机操控」开启虚拟副屏。')
  }
  const init: RequestInit = {
    method,
    headers: {
      Authorization: `Bearer ${bridge.token}`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    signal: AbortSignal.timeout(method === 'POST' ? 120_000 : 15_000),
  }
  if (body) init.body = JSON.stringify(body)
  const res = await fetch(`http://127.0.0.1:${bridge.port}${path}`, init).catch(() => {
    throw new Error('手机副桌面控制服务未连接，请重新打开手机 App 后重试；不要据此判断模型不支持读图。')
  })
  const text = await res.text()
  const parsed = text ? (JSON.parse(text) as T) : ({} as T)
  if (!res.ok) {
    const err = (parsed as { error?: string })?.error ?? `HTTP ${res.status}`
    throw new Error(`phone_desktop ${path} failed: ${err}`)
  }
  return parsed
}

export async function capturePhoneDesktopScreenshot(dshHome = resolveDshHome()): Promise<Buffer> {
  const bridge = readPhoneDesktopBridge(dshHome)
  if (!bridge) {
    throw new Error('手机副桌面未运行：请先在 App 的「设置 → 手机操控」开启虚拟副屏。')
  }
  const res = await fetch(`http://127.0.0.1:${bridge.port}/screenshot`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${bridge.token}` },
    signal: AbortSignal.timeout(15_000),
  }).catch(() => {
    throw new Error('手机副桌面控制服务未连接，请重新打开手机 App 后重试。')
  })
  if (!res.ok) {
    const detail = await res.json().catch(() => ({})) as { error?: string }
    throw new Error(`phone_desktop /screenshot failed: ${detail.error ?? `HTTP ${res.status}`}; check status and use phone_desktop_start if stopped, then open an app before capturing.`)
  }
  return Buffer.from(await res.arrayBuffer())
}

/**
 * Attaches Android Phone Virtual Desktop control tools to the DSH CLI Agent.
 * Activated on Android embedded runtime (`DS_DOT_RUNTIME=android-proot`) or whenever
 * `$DSH_HOME/runtime/phone-desktop.json` is present.
 */
export function registerPhoneDesktop(ctx: Context): () => void {
  const isAndroidRuntime = (process.env.DS_DOT_RUNTIME ?? '').startsWith('android')
  if (!isAndroidRuntime && !readPhoneDesktopBridge()) {
    return () => {}
  }

  ctx.get('systemPrompt')?.section({
    name: 'phone-desktop-runtime',
    order: 950,
    text: () => {
      return [
        '[Android 内嵌运行环境说明]',
        '你当前运行在用户的 Android 手机本机内嵌内核（android-proot）中，而不是 macOS。',
        '发现文件只代表控制服务入口。先调用 phone_desktop_status 查询实时状态；用户关闭操控后不得自行启动。',
        '手机操作由原生端执行应用安全规则及单次审批。phone_app_denied 或 phone_control_disabled 表示禁止，不得通过 shell、ADB 或其他工具绕过；操作未批准、超时或目标变化时停止该操作，不要自动重试。',
        '当用户询问能否读取/查看/操作手机桌面或手机里的 App 时，必须优先调用 `phone_desktop_status`、`phone_desktop_list_apps`、`phone_desktop_open_app`、`phone_desktop_screenshot`、`phone_desktop_tap`、`phone_desktop_swipe`、`phone_desktop_key`、`phone_desktop_input_text` 工具，切勿误认为自己只在 Mac 上而拒绝。',
      ].join('\n')
    },
  })

  ctx.tools.register(defineTool({
    name: 'phone_desktop_start',
    description: 'Start or reconnect the Android background Phone Virtual Desktop after checking status. Requires the user to have paired Wireless Debugging in the app; does not change Android settings.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      return JSON.stringify(await callPhoneDesktopBridge('POST', '/start'))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_desktop_status',
    description: 'Check Android Phone Virtual Desktop (background VirtualDisplay) status, display ID, and dimensions.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      const bridge = readPhoneDesktopBridge()
      if (!bridge) {
        return JSON.stringify({ active: false, reason: 'phone_desktop_not_running' })
      }
      return JSON.stringify(await callPhoneDesktopBridge('GET', '/status'))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_desktop_list_apps',
    description: 'List installed launchable Android apps (package name and label) that can be opened on the Phone Virtual Desktop.',
    parameters: {
      query: { type: 'string', description: 'Optional case-insensitive filter by app label or package name.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ query }) {
      const data = await callPhoneDesktopBridge<{ apps?: Array<{ package: string; label: string }> }>('GET', '/apps')
      const all = data.apps ?? []
      const q = typeof query === 'string' ? query.trim().toLowerCase() : ''
      const filtered = q
        ? all.filter(a => a.label.toLowerCase().includes(q) || a.package.toLowerCase().includes(q))
        : all
      return JSON.stringify({ count: filtered.length, apps: filtered.slice(0, 80) })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_desktop_open_app',
    description: 'Launch an Android app onto the background Phone Virtual Desktop without disturbing the main screen.',
    parameters: {
      package_name: { type: 'string', required: true, description: 'Android package name, e.g. com.tencent.mm.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ package_name }) {
      const pkg = String(package_name).trim()
      if (!pkg) throw new ToolArgsError(['package_name is required.'])
      return JSON.stringify(await callPhoneDesktopBridge('POST', '/launch', { package: pkg }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_desktop_screenshot',
    description: 'Capture a JPEG screenshot of the background Phone Virtual Desktop and save it to disk (inspect with read_image).',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute(_args, exec) {
      const jpeg = await capturePhoneDesktopScreenshot()
      const cwd = exec.agent ? ctx.workingDirectory.get(exec.agent.session) : process.cwd()
      const outDir = resolve(cwd, '.phone-desktop-screenshots')
      mkdirSync(outDir, { recursive: true })
      const filePath = join(outDir, `phone-${Date.now()}.jpg`)
      writeFileSync(filePath, jpeg)
      return JSON.stringify({ path: filePath, bytes: jpeg.byteLength })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_desktop_tap',
    description: 'Tap coordinates (x, y) on the background Phone Virtual Desktop.',
    parameters: {
      x: { type: 'number', required: true, description: 'X coordinate in virtual display pixels.' },
      y: { type: 'number', required: true, description: 'Y coordinate in virtual display pixels.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ x, y }) {
      return JSON.stringify(await callPhoneDesktopBridge('POST', '/tap', { x: Number(x), y: Number(y) }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_desktop_swipe',
    description: 'Swipe from (x1, y1) to (x2, y2) on the background Phone Virtual Desktop.',
    parameters: {
      x1: { type: 'number', required: true, description: 'Start X coordinate.' },
      y1: { type: 'number', required: true, description: 'Start Y coordinate.' },
      x2: { type: 'number', required: true, description: 'End X coordinate.' },
      y2: { type: 'number', required: true, description: 'End Y coordinate.' },
      duration_ms: { type: 'number', description: 'Swipe duration in ms (default 260).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ x1, y1, x2, y2, duration_ms }) {
      return JSON.stringify(
        await callPhoneDesktopBridge('POST', '/swipe', {
          x1: Number(x1),
          y1: Number(y1),
          x2: Number(x2),
          y2: Number(y2),
          durationMs: typeof duration_ms === 'number' ? Math.floor(duration_ms) : 260,
        }),
      )
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_desktop_key',
    description: 'Send a navigation or action key (back | home | enter | del | recents) to the Phone Virtual Desktop.',
    parameters: {
      key: { type: 'string', required: true, description: 'One of: back, home, enter, del, recents.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ key }) {
      return JSON.stringify(await callPhoneDesktopBridge('POST', '/key', { key: String(key) }))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_desktop_input_text',
    description: 'Type ASCII text into the focused input field on the Phone Virtual Desktop.',
    parameters: {
      text: { type: 'string', required: true, description: 'ASCII text to type.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ text }) {
      return JSON.stringify(await callPhoneDesktopBridge('POST', '/text', { text: String(text) }))
    },
  }))

  return () => {}
}
