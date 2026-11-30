import { resolveNativeHelper } from './helper.ts'
import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-llm'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'

function resolveDshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.ds-dot')
}

function isComputerUseEnabled(): boolean {
  if (process.platform !== 'darwin') return false
  const file = join(resolveDshHome(), 'desktop-control.json')
  if (!existsSync(file)) return false
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as { computerUseEnabled?: unknown }
    return raw.computerUseEnabled === true
  } catch {
    return false
  }
}

function resolveCuaNativeExecutable(): string | null {
  if (process.platform !== 'darwin') return null
  const archDir = process.arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64'
  const here = dirname(fileURLToPath(import.meta.url))
  return resolveNativeHelper([
    resolve(here, '../../../node_modules/@deepseek-ai/dsh-experimental-cua-macos/native/bin', archDir),
    resolve(here, '../../../../node_modules/@deepseek-ai/dsh-experimental-cua-macos/native/bin', archDir),
    resolve(process.cwd(), 'dsh-cli/node_modules/@deepseek-ai/dsh-experimental-cua-macos/native/bin', archDir),
  ])?.executablePath ?? null
}

type RpcResponse = {
  id?: string
  result?: unknown
  error?: { code?: string; message?: string }
}

export class CuaNativeClient {
  private child: ChildProcess | null = null
  private buffer = ''
  private nextId = 1
  private queue: Promise<unknown> = Promise.resolve()
  private pending: {
    id: string
    resolve: (val: unknown) => void
    reject: (err: Error) => void
    timer: ReturnType<typeof setTimeout>
  } | null = null

  private ensureProcess(): ChildProcess {
    if (this.child && this.child.exitCode === null && !this.child.killed) {
      return this.child
    }
    const exe = resolveCuaNativeExecutable()
    if (!exe) {
      throw new Error('未找到 macOS 原生电脑操控驱动 (DSH Computer Use.app)')
    }
    const child = spawn(exe, [], { stdio: ['pipe', 'pipe', 'ignore'] })
    this.child = child
    this.buffer = ''

    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      this.buffer += chunk
      let idx: number
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).trim()
        this.buffer = this.buffer.slice(idx + 1)
        if (!line) continue
        try {
          const msg = JSON.parse(line) as RpcResponse & { type?: string }
          if (msg.type === 'diagnostic') continue
          if (this.pending && msg.id === this.pending.id) {
            const p = this.pending
            this.pending = null
            clearTimeout(p.timer)
            if (msg.error) {
              p.reject(new Error(`${msg.error.code ?? 'CUA_ERROR'}: ${msg.error.message ?? 'unknown error'}`))
            } else {
              p.resolve(msg.result)
            }
          }
        } catch {
          // Ignore non-JSON lines
        }
      }
    })

    const failPending = (reason: string) => {
      if (this.pending) {
        const p = this.pending
        this.pending = null
        clearTimeout(p.timer)
        p.reject(new Error(reason))
      }
      if (this.child === child) this.child = null
    }
    child.on('error', (err) => failPending(`CUA helper error: ${err.message}`))
    child.on('exit', (code) => failPending(`CUA helper exited (code=${code ?? 'null'})`))
    return child
  }

  call<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = 15000): Promise<T> {
    const run = () =>
      new Promise<T>((resolveCall, rejectCall) => {
        const child = this.ensureProcess()
        const id = String(this.nextId++)
        const timer = setTimeout(() => {
          if (this.pending?.id === id) {
            this.pending = null
            rejectCall(new Error(`CUA method "${method}" timed out after ${timeoutMs}ms`))
          }
        }, timeoutMs)
        this.pending = {
          id,
          resolve: (val) => resolveCall(val as T),
          reject: rejectCall,
          timer,
        }
        child.stdin?.write(`${JSON.stringify({ id, method, params })}\n`)
      })

    const next = this.queue.then(run, run)
    this.queue = next.then(() => undefined, () => undefined)
    return next
  }

  dispose(): void {
    if (this.pending) {
      clearTimeout(this.pending.timer)
      this.pending.reject(new Error('CUA client disposed'))
      this.pending = null
    }
    if (this.child && this.child.exitCode === null) {
      try { this.child.kill('SIGTERM') } catch { /* ignore */ }
    }
    this.child = null
  }
}

export const COMPUTER_USE_TOOL_NAMES = [
  'desktop_list_apps',
  'desktop_get_app',
  'desktop_list_windows',
  'desktop_get_state',
  'desktop_invoke',
  'desktop_click',
  'desktop_type_text',
  'desktop_press_key',
  'desktop_screenshot',
] as const

export function registerComputerUse(ctx: Context): () => void {
  if (!isComputerUseEnabled()) {
    return () => {}
  }

  const client = new CuaNativeClient()

  ctx.tools.register(defineTool({
    name: 'desktop_list_apps',
    description: 'List currently running macOS desktop applications with pid, name, and bundleId using native Computer Use (does NOT use osascript).',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute() {
      const apps = await client.call('listApps', {})
      return JSON.stringify(apps)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_get_app',
    description: 'Bind a macOS desktop application by name or bundleId (e.g. "Finder", "访达", "com.apple.finder") to obtain an appHandle for window inspection and background control.',
    parameters: {
      selector: { type: 'string', required: true, description: 'App name or macOS bundleId.' },
      launch: { type: 'boolean', description: 'Launch the app if not currently running (default false).' },
      activate: { type: 'boolean', description: 'Bring app to foreground after binding (default false; omit for background control).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ selector, launch, activate }) {
      const app = await client.call<{ appHandle: string; running?: boolean; name?: string; bundleId?: string; pid?: number }>('getApp', {
        selector: String(selector),
      })
      if (launch && app.running === false && app.appHandle) {
        const launched = await client.call('launchApp', { appHandle: app.appHandle })
        if (activate) await client.call('activate', { appHandle: app.appHandle }).catch(() => {})
        return JSON.stringify(launched)
      }
      if (activate && app.appHandle) {
        await client.call('activate', { appHandle: app.appHandle }).catch(() => {})
      }
      return JSON.stringify({
        appHandle: app.appHandle,
        pid: app.pid,
        name: app.name,
        bundleId: app.bundleId,
        running: app.running,
      })
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_list_windows',
    description: 'List open windows of a bound macOS desktop application (returns windowId, title, bounds, isOnScreen).',
    parameters: {
      app_handle: { type: 'string', required: true, description: 'appHandle returned by desktop_get_app.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ app_handle }) {
      const windows = await client.call('listWindows', { appHandle: String(app_handle) })
      return JSON.stringify(windows)
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_get_state',
    description: 'Inspect the native macOS Accessibility UI tree of an app or window, returning snapshotId and interactive elements (elementId, role, title, value, actions, bounds).',
    parameters: {
      app_handle: { type: 'string', required: true, description: 'appHandle from desktop_get_app.' },
      window_id: { type: 'number', description: 'Optional windowId from desktop_list_windows.' },
      max_elements: { type: 'number', description: 'Max elements to return (default 150).' },
      max_depth: { type: 'number', description: 'Max AX tree depth (default 12).' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ app_handle, window_id, max_elements, max_depth }) {
      const params: Record<string, unknown> = {
        appHandle: String(app_handle),
        maxElements: typeof max_elements === 'number' ? Math.min(500, Math.max(10, Math.floor(max_elements))) : 150,
        maxDepth: typeof max_depth === 'number' ? Math.min(32, Math.max(2, Math.floor(max_depth))) : 12,
      }
      if (typeof window_id === 'number' && window_id > 0) params.windowId = Math.floor(window_id)
      const state = await client.call<{
        snapshotId?: string
        windowId?: number
        focusedWindowId?: number
        truncated?: boolean
        elements?: Array<{ elementId?: string; role?: string; title?: string; value?: unknown; description?: string; actions?: string[]; enabled?: boolean; bounds?: number[] }>
      }>('getState', params)
      const summary = (state.elements ?? []).slice(0, 120).map((el) => {
        const parts = [
          el.elementId ? `[${el.elementId}]` : '',
          el.role ?? '',
          el.title ? `"${el.title}"` : '',
          el.description && el.description !== el.title ? `(${el.description})` : '',
          typeof el.value === 'string' && el.value ? `value="${el.value.slice(0, 60)}"` : '',
          el.actions?.length ? `actions=[${el.actions.join(',')}]` : '',
        ].filter(Boolean)
        return parts.join(' ')
      })
      return [
        `snapshotId: ${state.snapshotId ?? ''}`,
        `windowId: ${state.windowId ?? state.focusedWindowId ?? 'none'}`,
        `truncated: ${Boolean(state.truncated)}`,
        '',
        'Elements:',
        summary.length ? summary.join('\n') : '(none)',
      ].join('\n')
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_invoke',
    description: 'Invoke an element default Accessibility action (e.g. AXPress on a button) directly in the background without moving the user mouse.',
    parameters: {
      app_handle: { type: 'string', required: true, description: 'appHandle from desktop_get_app.' },
      snapshot_id: { type: 'string', required: true, description: 'snapshotId from desktop_get_state.' },
      element_id: { type: 'string', required: true, description: 'elementId from desktop_get_state.' },
      window_id: { type: 'number', description: 'Optional windowId.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ app_handle, snapshot_id, element_id, window_id }) {
      const params: Record<string, unknown> = {
        appHandle: String(app_handle),
        snapshotId: String(snapshot_id),
        elementId: String(element_id),
      }
      if (typeof window_id === 'number' && window_id > 0) params.windowId = Math.floor(window_id)
      return JSON.stringify(await client.call('invoke', params))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_click',
    description: 'Click a UI element (by snapshot_id + element_id) or window-local coordinates (by window_id + x + y) in a macOS desktop app.',
    parameters: {
      app_handle: { type: 'string', required: true, description: 'appHandle from desktop_get_app.' },
      window_id: { type: 'number', description: 'windowId (required when clicking by x/y coordinates).' },
      snapshot_id: { type: 'string', description: 'snapshotId from desktop_get_state (required when clicking by element_id).' },
      element_id: { type: 'string', description: 'elementId from desktop_get_state.' },
      x: { type: 'number', description: 'Window-local X coordinate in points.' },
      y: { type: 'number', description: 'Window-local Y coordinate in points.' },
      mouse_button: { type: 'string', description: 'left | right | middle (default left).' },
      click_count: { type: 'number', description: '1 for single click, 2 for double click.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ app_handle, window_id, snapshot_id, element_id, x, y, mouse_button, click_count }) {
      const params: Record<string, unknown> = { appHandle: String(app_handle) }
      if (typeof window_id === 'number' && window_id > 0) params.windowId = Math.floor(window_id)
      if (typeof element_id === 'string' && element_id && typeof snapshot_id === 'string' && snapshot_id) {
        params.snapshotId = snapshot_id
        params.elementId = element_id
      } else if (typeof x === 'number' && typeof y === 'number' && typeof window_id === 'number' && window_id > 0) {
        params.x = x
        params.y = y
        if (typeof snapshot_id === 'string' && snapshot_id) params.snapshotId = snapshot_id
      } else {
        throw new ToolArgsError(['Provide either (snapshot_id + element_id) or (window_id + x + y).'])
      }
      if (mouse_button === 'left' || mouse_button === 'right' || mouse_button === 'middle') {
        params.mouseButton = mouse_button
      }
      if (click_count === 1 || click_count === 2) params.clickCount = click_count
      return JSON.stringify(await client.call('click', params))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_type_text',
    description: 'Type text directly into a bound macOS desktop application or window using native Computer Use.',
    parameters: {
      app_handle: { type: 'string', required: true, description: 'appHandle from desktop_get_app.' },
      text: { type: 'string', required: true, description: 'Text to type.' },
      window_id: { type: 'number', description: 'Optional windowId.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ app_handle, text, window_id }) {
      const params: Record<string, unknown> = {
        appHandle: String(app_handle),
        text: String(text),
      }
      if (typeof window_id === 'number' && window_id > 0) params.windowId = Math.floor(window_id)
      return JSON.stringify(await client.call('typeText', params))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_press_key',
    description: 'Send a key press (e.g. "Return", "Escape", "Tab", "n") with optional modifiers (command/control/option/shift) to a macOS desktop app.',
    parameters: {
      app_handle: { type: 'string', required: true, description: 'appHandle from desktop_get_app.' },
      key: { type: 'string', required: true, description: 'Key name to press.' },
      modifiers: { type: 'array', items: { type: 'string' }, description: 'Optional modifiers: command, control, option, shift.' },
      window_id: { type: 'number', description: 'Optional windowId.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ app_handle, key, modifiers, window_id }) {
      const params: Record<string, unknown> = {
        appHandle: String(app_handle),
        key: String(key),
      }
      if (typeof window_id === 'number' && window_id > 0) params.windowId = Math.floor(window_id)
      if (Array.isArray(modifiers) && modifiers.length > 0) {
        params.modifiers = modifiers.map(String)
      }
      return JSON.stringify(await client.call('pressKey', params))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'desktop_screenshot',
    description: 'Capture a PNG screenshot of a specific macOS app window using native ScreenCaptureKit and save it to disk (can be inspected with read_image).',
    parameters: {
      app_handle: { type: 'string', required: true, description: 'appHandle from desktop_get_app.' },
      window_id: { type: 'number', required: true, description: 'windowId from desktop_list_windows.' },
    },
    output: { schema: { type: 'string' }, render: (_args, text) => [{ type: 'text', text }] },
    async execute({ app_handle, window_id }, exec) {
      const shot = await client.call<{ data?: string; mimeType?: string; pixelWidth?: number; pixelHeight?: number; windowId?: number }>('screenshot', {
        appHandle: String(app_handle),
        windowId: Math.floor(Number(window_id)),
      }, 20000)
      if (!shot?.data) throw new Error('Screenshot returned no image data')
      const cwd = exec.agent ? ctx.workingDirectory.get(exec.agent.session) : process.cwd()
      const outDir = resolve(cwd, '.desktop-screenshots')
      mkdirSync(outDir, { recursive: true })
      const filePath = join(outDir, `window-${window_id}-${Date.now()}.png`)
      writeFileSync(filePath, Buffer.from(shot.data, 'base64'))
      return JSON.stringify({ path: filePath, pixelWidth: shot.pixelWidth, pixelHeight: shot.pixelHeight, windowId: shot.windowId })
    },
  }))

  const cleanup = () => client.dispose()
  process.once('exit', cleanup)
  return cleanup
}
