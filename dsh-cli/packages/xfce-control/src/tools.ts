import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import { controlXfceDesktop, xfceLifecycleStatus, recordXfceActivity } from './lifecycle.ts'
/**
 * DSH CLI tool plugin for controlling the offline macOS-styled XFCE Linux
 * Virtual Desktop running on local X11 (`DISPLAY=:1` via TigerVNC + noVNC).
 *
 * Screenshot capture writes a PNG file to `.xfce-desktop-screenshots/` and
 * returns its path so the Agent inspects it with `read_image` before acting.
 */
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'

const execFileAsync = promisify(execFile)

export interface XfceExecResult {
  stdout: string
  stderr: string
}

export interface XfceRuntimeDriver {
  display: string
  vncPort: number
  isX11SocketPresent: () => boolean
  exec: (cmd: string, args: string[], opts?: { input?: string; timeoutMs?: number }) => Promise<XfceExecResult>
  spawnDetached: (cmd: string, args: string[]) => void
}

function resolveDisplay(): string {
  const raw = process.env.DISPLAY?.trim()
  return raw && raw.startsWith(':') ? raw : ':1'
}

function resolveVncPort(): number {
  const parsed = Number.parseInt(process.env.DS_DOT_VNC_PORT ?? '6080', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 6080
}

function displaySocketPath(display: string): string {
  const num = display.replace(/^:/, '').split('.')[0] || '1'
  return `/tmp/.X11-unix/X${num}`
}

export function createSystemXfceDriver(): XfceRuntimeDriver {
  const display = resolveDisplay()
  const vncPort = resolveVncPort()
  const baseEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|PASSWORD|SECRET|TOKEN|DATABASE_URL/i.test(key))),
    DISPLAY: display,
    LIBGL_ALWAYS_SOFTWARE: '1',
    WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS: '1',
    WEBKIT_DISABLE_COMPOSITING_MODE: '1',
    WEBKIT_DISABLE_DMABUF_RENDERER: '1',
  }

  return {
    display,
    vncPort,
    isX11SocketPresent: () => existsSync(displaySocketPath(display)),
    async exec(cmd, args, opts) {
      if (opts?.input !== undefined) {
        return new Promise<XfceExecResult>((resolvePromise, reject) => {
          const child = spawn(cmd, args, { env: baseEnv, stdio: ['pipe', 'pipe', 'pipe'] })
          let stdout = ''
          let stderr = ''
          const timer = setTimeout(() => {
            child.kill('SIGKILL')
            reject(new Error(`${cmd} timed out`))
          }, opts.timeoutMs ?? 15_000)
          child.stdout.on('data', chunk => { stdout += String(chunk) })
          child.stderr.on('data', chunk => { stderr += String(chunk) })
          child.on('error', err => {
            clearTimeout(timer)
            reject(err)
          })
          child.on('close', code => {
            clearTimeout(timer)
            if (code === 0) resolvePromise({ stdout, stderr })
            else reject(new Error(`${cmd} exited with code ${code}: ${stderr.trim() || stdout.trim()}`))
          })
          child.stdin.end(opts.input)
        })
      }
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        env: baseEnv,
        timeout: opts?.timeoutMs ?? 15_000,
      })
      return { stdout: String(stdout), stderr: String(stderr) }
    },
    spawnDetached(cmd, args) {
      const child = spawn(cmd, args, {
        env: { ...baseEnv, PA_XFCE_SESSION: '1' },
        detached: true,
        stdio: 'ignore',
      })
      child.unref()
    },
  }
}

export async function getXfceDesktopStatus(driver: XfceRuntimeDriver): Promise<{
  active: boolean
  display: string
  vnc_port: number
  resolution: string | null
  windows: Array<{ id: string; title: string }>
  reason?: string
}> {
  if (!driver.isX11SocketPresent()) {
    return {
      active: false,
      display: driver.display,
      vnc_port: driver.vncPort,
      resolution: null,
      windows: [],
      reason: 'xfce_desktop_not_running',
    }
  }

  let resolution: string | null = process.env.DS_DOT_DESKTOP_RESOLUTION?.trim() || null
  try {
    const { stdout } = await driver.exec('xrandr', ['--query'], { timeoutMs: 5_000 })
    const match = stdout.match(/current\s+(\d+)\s*x\s*(\d+)/)
    if (match) resolution = `${match[1]}x${match[2]}`
  } catch {
    // Keep fallback resolution
  }

  const windows: Array<{ id: string; title: string }> = []
  try {
    const { stdout } = await driver.exec('wmctrl', ['-l'], { timeoutMs: 5_000 })
    for (const line of stdout.split('\n')) {
      const m = line.trim().match(/^(\S+)\s+(-?\d+)\s+\S+\s+(.*)$/)
      if (m && m[1] && m[3]) {
        const title = m[3].trim()
        if (title && title !== 'Desktop' && title !== 'xfce4-panel') {
          windows.push({ id: m[1], title })
        }
      }
    }
  } catch {
    // wmctrl is optional
  }

  return {
    active: true,
    display: driver.display,
    vnc_port: driver.vncPort,
    resolution,
    windows,
  }
}

function assertXfceRunning(driver: XfceRuntimeDriver): void {
  recordXfceActivity()
  if (xfceLifecycleStatus().state === 'paused') throw new Error('云电脑已暂停，请先调用 xfce_desktop_start 恢复。')
  if (!driver.isX11SocketPresent()) {
    throw new Error(
      'Linux 副桌面（XFCE）未运行：请先调用 xfce_desktop_start 启动，再重试。',
    )
  }
}

const APP_PRESETS: Record<string, [string, string[]]> = {
  browser: ['/usr/local/bin/pa-browser', []],
  files: ['thunar', ['/data/dsh-home']],
  terminal: ['xfce4-terminal', ['--working-directory=/data/dsh-home']],
  editor: ['mousepad', []],
  settings: ['xfce4-settings-manager', []],
}

export function shouldEnableXfceDesktop(): boolean {
  const runtime = process.env.DS_DOT_RUNTIME ?? ''
  if (process.env.DS_DOT_DESKTOP_ENABLED === '1' || process.env.DS_DOT_DESKTOP_ENABLED === 'true') {
    return true
  }
  if (runtime.startsWith('android')) {
    return true
  }
  return existsSync('/usr/local/bin/pa-xfce-start')
}

export function registerXfceDesktop(
  ctx: Context,
  driver: XfceRuntimeDriver = createSystemXfceDriver(),
): () => void {
  if (!shouldEnableXfceDesktop()) {
    return () => {}
  }

  ctx.get('systemPrompt')?.section({
    name: 'xfce-desktop-runtime',
    order: 955,
    text: () => {
      return [
        '[Linux 副桌面（XFCE）环境说明]',
        '当前设备支持离线运行的类 macOS Linux 副桌面（XFCE + 桌面浏览器 + 终端），不依赖 Wi-Fi 或无线调试。',
        '当用户要求打开桌面浏览器、查看/操作 Linux 副桌面或运行图形应用时，优先使用 `xfce_desktop_status`、`xfce_desktop_open_url`、`xfce_desktop_launch_app`、`xfce_desktop_screenshot`、`xfce_desktop_click`、`xfce_desktop_type`、`xfce_desktop_key`。',
        '用 xfce_desktop_start 启动或恢复桌面；不用时用 xfce_desktop_pause 挂起节省 CPU（保留内存）；卡死时用 xfce_desktop_restart 强制重启（丢失未保存内容）。暂停期间先恢复再截图或操作。',
        '每次点击前先用 `xfce_desktop_screenshot` 截屏，直接查看返回的图片并看清坐标，操作后再截屏核验。',
      ].join('\n')
    },
  })

  for (const action of ['start', 'pause', 'restart'] as const) {
    ctx.tools.register(defineTool({
      name: `xfce_desktop_${action}`,
      description: action === 'start' ? 'Start or resume the local XFCE cloud computer.'
        : action === 'pause' ? 'Suspend desktop processes to save CPU while preserving windows and memory.'
        : 'Force restart a hung desktop session. Unsaved desktop work is lost; the chat engine stays running.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
      async execute() { return JSON.stringify(await controlXfceDesktop(action)) },
    }))
  }

  ctx.tools.register(defineTool({
    name: 'xfce_desktop_status',
    description: 'Check offline Linux XFCE Virtual Desktop status, resolution, noVNC port, and open windows.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      const lifecycle = xfceLifecycleStatus()
      return JSON.stringify(lifecycle.state === 'paused' ? { ...lifecycle, active: false } : { ...await getXfceDesktopStatus(driver), ...lifecycle })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'xfce_desktop_screenshot',
    description: 'Capture the XFCE desktop and return its actual image for visual inspection. Coordinates are in original desktop pixels; use the reported dimensions when the preview is scaled.',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => {
      const result = JSON.parse(text) as { path: string; image: ImageAttachmentRef }
      return [{ type: 'text', text }, { type: 'image', attachment: result.image }]
    } },
    async execute(_args, exec) {
      assertXfceRunning(driver)
      const route = exec.agent?.session.requestHeader()?.config ?? exec.agent?.options
      const llm = ctx.get('llm')
      if (!route?.provider || !route.model || !llm ||
          !(await llm.resolveModelInfo(route.provider, route.model, exec.signal)).inputModalities?.includes('image')) {
        throw new Error('当前模型不支持图片输入，请在模型服务中选择 deepseek-flash 或其他视觉模型。不能根据未读取的截图猜测坐标。')
      }
      const cwd = exec.agent ? ctx.workingDirectory.get(exec.agent.session) : process.cwd()
      const outDir = resolve(cwd, '.xfce-desktop-screenshots')
      mkdirSync(outDir, { recursive: true })
      const filePath = join(outDir, `xfce-${Date.now()}.png`)
      await driver.exec('scrot', ['-o', filePath], { timeoutMs: 15_000 })
      const attachments = ctx.get('attachments')
      if (!attachments) throw new Error('Image attachment service unavailable')
      const image = await attachments.saveImage({ data: readFileSync(filePath), mediaType: 'image/png', name: 'desktop.png' })
      return JSON.stringify({ path: filePath, image, display: driver.display, coordinateSpace: image.originalDimensions ?? { width: image.width, height: image.height } })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'xfce_desktop_open_url',
    description: 'Open an HTTP/HTTPS URL in the Linux XFCE Virtual Desktop browser (pa-browser / Epiphany).',
    parameters: {
      url: { type: 'string', required: true, description: 'Full URL starting with http:// or https://.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ url }) {
      assertXfceRunning(driver)
      const target = String(url).trim()
      if (!/^https?:\/\//i.test(target)) {
        throw new ToolArgsError(['url must start with http:// or https://'])
      }
      const browserBin = existsSync('/usr/local/bin/pa-browser') ? '/usr/local/bin/pa-browser' : 'epiphany-browser'
      driver.spawnDetached(browserBin, [target])
      return JSON.stringify({ ok: true, launched: browserBin, url: target })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'xfce_desktop_launch_app',
    description: 'Launch a desktop application on the Linux XFCE Virtual Desktop (presets: browser, files, terminal, editor, settings).',
    parameters: {
      app: { type: 'string', required: true, description: 'Preset name (browser | files | terminal | editor | settings).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ app }) {
      assertXfceRunning(driver)
      const key = String(app).trim().toLowerCase()
      const entry = APP_PRESETS[key]
      if (!entry) {
        throw new ToolArgsError([`Unknown app preset "${key}". Supported: ${Object.keys(APP_PRESETS).join(', ')}`])
      }
      driver.spawnDetached(entry[0], entry[1])
      return JSON.stringify({ ok: true, app: key, command: entry[0] })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'xfce_desktop_click',
    description: 'Click at coordinates (x, y) on the Linux XFCE Virtual Desktop.',
    parameters: {
      x: { type: 'number', required: true, description: 'X coordinate in desktop pixels.' },
      y: { type: 'number', required: true, description: 'Y coordinate in desktop pixels.' },
      button: { type: 'string', description: 'Mouse button: left (default), right, or double.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ x, y, button }) {
      assertXfceRunning(driver)
      const px = Math.round(Number(x))
      const py = Math.round(Number(y))
      if (!Number.isFinite(px) || !Number.isFinite(py) || px < 0 || py < 0) {
        throw new ToolArgsError(['x and y must be non-negative numbers.'])
      }
      const mode = typeof button === 'string' ? button.trim().toLowerCase() : 'left'
      const args = mode === 'right'
        ? ['mousemove', '--sync', String(px), String(py), 'click', '3']
        : mode === 'double'
          ? ['mousemove', '--sync', String(px), String(py), 'click', '--repeat', '2', '--delay', '80', '1']
          : ['mousemove', '--sync', String(px), String(py), 'click', '1']
      await driver.exec('xdotool', args)
      return JSON.stringify({ ok: true, x: px, y: py, button: mode })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'xfce_desktop_type',
    description: 'Type text (supports both ASCII and Chinese/Unicode via clipboard paste) into the focused window on the Linux XFCE Virtual Desktop.',
    parameters: {
      text: { type: 'string', required: true, description: 'Text to input.' },
      press_enter: { type: 'boolean', description: 'Optional: press Return after typing (default false).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ text, press_enter }) {
      assertXfceRunning(driver)
      const value = String(text)
      if (!value) throw new ToolArgsError(['text is required.'])
      const isAscii = /^[\x20-\x7E\n\t]+$/.test(value)
      if (isAscii) {
        await driver.exec('xdotool', ['type', '--clearmodifiers', '--delay', '20', '--', value])
      } else {
        await driver.exec('xclip', ['-selection', 'clipboard', '-i'], { input: value })
        await driver.exec('xdotool', ['key', '--clearmodifiers', 'ctrl+v'])
      }
      if (press_enter === true) {
        await driver.exec('xdotool', ['key', '--clearmodifiers', 'Return'])
      }
      return JSON.stringify({ ok: true, length: value.length, mode: isAscii ? 'xdotool' : 'clipboard' })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'xfce_desktop_key',
    description: 'Send a key or shortcut combo (e.g. Return, Escape, BackSpace, ctrl+l, ctrl+t, alt+F4) to the Linux XFCE Virtual Desktop.',
    parameters: {
      key: { type: 'string', required: true, description: 'X11 key name or shortcut combo.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ key }) {
      assertXfceRunning(driver)
      const combo = String(key).trim()
      if (!combo || combo.length > 64) {
        throw new ToolArgsError(['key must be a non-empty X11 key or shortcut combo.'])
      }
      await driver.exec('xdotool', ['key', '--clearmodifiers', combo])
      return JSON.stringify({ ok: true, key: combo })
    },
  }))

  return () => {}
}
