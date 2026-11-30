import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, mkdirSync, writeFileSync, statSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { connect } from 'node:net'

type DesktopProcess = { pid: number; parent: number; state: string; command: string; env: string[] }

// Only the installed, local :1 desktop is controlled. Never signal the Gateway
// or its CLI workers, even when they inherit DISPLAY from the Android service.
function desktopProcesses() {
  const processes: DesktopProcess[] = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, 'utf8')
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
      processes.push({ pid: Number(name), parent: Number(fields[1]), state: fields[0]!,
        command: readFileSync(`/proc/${name}/cmdline`, 'utf8').replaceAll('\0', ' '),
        env: readFileSync(`/proc/${name}/environ`, 'utf8').split('\0') })
    } catch { /* A process can exit during the snapshot. */ }
  }
  const excluded = new Set<number>()
  let ancestor = process.pid
  while (ancestor && !excluded.has(ancestor)) {
    excluded.add(ancestor)
    ancestor = processes.find(p => p.pid === ancestor)?.parent ?? 0
  }
  const candidates = processes.filter(p => !excluded.has(p.pid) &&
    !/(?:^|\/)(?:node|proot)(?:\s|$)/.test(p.command) && p.state !== 'Z')
  const selected = new Set(candidates.filter(p =>
    p.env.includes('PA_XFCE_SESSION=1') ||
    p.env.includes('XDG_RUNTIME_DIR=/tmp/xdg-runtime-root') ||
    (p.env.includes('DISPLAY=:1') && /^(?:\S*\/)?(?:xf\S*|Thunar|thunar|mousepad|epiphany|chromium\S*|firefox\S*|WebKit\S*|dbus-daemon|at-spi\S*|xterm)(?:\s|$)/.test(p.command)) ||
    /^(?:\S*\/)?(?:Xvnc|Xtigervnc) :1\b/.test(p.command) ||
    /websockify .*127\.0\.0\.1:5901/.test(p.command)
  ).map(p => p.pid))
  let size = -1
  while (size !== selected.size) {
    size = selected.size
    for (const p of candidates) if (selected.has(p.parent)) selected.add(p.pid)
  }
  return candidates.filter(p => selected.has(p.pid))
}

type NativeHost = { port: number; token: string; pid: number | null; vncPort: number }
function nativeHost(): NativeHost | undefined {
  const file = join(process.env.DSH_HOME || '', 'runtime/xfce-host.json')
  return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) as NativeHost : undefined
}

export function xfceLifecycleStatus() {
  if (!existsSync('/usr/local/bin/pa-xfce-start')) return { state: 'unavailable', vncPort: 6080 }
  const host = nativeHost()
  if (host) {
    if (!host.pid || !existsSync(`/proc/${host.pid}/stat`)) return { state: 'stopped', vncPort: host.vncPort }
    const state = readFileSync(`/proc/${host.pid}/stat`, 'utf8').split(') ').at(-1)![0]
    return { state: state === 'T' ? 'paused' : 'running', vncPort: host.vncPort }
  }
  const server = desktopProcesses().find(p => /(?:Xvnc|Xtigervnc) :1\b/.test(p.command))
  return { state: server ? (server.state === 'T' ? 'paused' : 'running') : 'stopped',
    vncPort: Number(process.env.DS_DOT_VNC_PORT || 6080) }
}

function signal(processes: DesktopProcess[], value: NodeJS.Signals) {
  for (const p of processes) {
    try { process.kill(p.pid, value) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
}

function portReady(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const socket = connect({ host: '127.0.0.1', port })
    const finish = (ready: boolean) => { socket.destroy(); resolve(ready) }
    socket.setTimeout(300, () => finish(false))
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

export async function controlXfceDesktop(action: 'start' | 'pause' | 'restart') {
  if (action !== 'pause') recordXfceActivity()
  const host = nativeHost()
  if (host) {
    const response = await fetch(`http://127.0.0.1:${host.port}/${action}`, {
      method: 'POST', headers: { Authorization: `Bearer ${host.token}` }, signal: AbortSignal.timeout(45_000),
    })
    const result = await response.json() as { state: string; vncPort: number; error?: string }
    if (!response.ok) throw new Error(result.error || 'Desktop host control failed')
    return result
  }
  const status = xfceLifecycleStatus()
  if (status.state === 'unavailable') throw new Error('XFCE desktop extension is not installed')
  const processes = desktopProcesses()
  if (action === 'pause') {
    signal(processes, 'SIGSTOP')
    for (let attempt = 0; attempt < 20; attempt++) {
      const current = xfceLifecycleStatus()
      if (current.state !== 'running') return current
      await delay(50)
    }
    throw new Error('Desktop did not enter suspended state')
  }
  if (action === 'restart' || status.state === 'stopped') {
    // Kill works even when X11 is hung or the session is suspended.
    signal(processes, 'SIGKILL')
    for (let attempt = 0; attempt < 30 && desktopProcesses().length; attempt++) await delay(100)
    if (desktopProcesses().length) throw new Error('Old desktop processes have not exited')
    await new Promise<void>((resolve, reject) => {
      const child = spawn('/usr/local/bin/pa-xfce-start', [String(status.vncPort)], {
        detached: true, stdio: 'ignore', timeout: 60_000, killSignal: 'SIGKILL',
        env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/KEY|PASSWORD|SECRET|TOKEN|DATABASE_URL/i.test(key))), DS_DOT_DESKTOP_RESOLUTION: process.env.DS_DOT_DESKTOP_RESOLUTION || '2560x1440', HOME: '/root', DISPLAY: ':1', PA_XFCE_SESSION: '1' },
      })
      child.once('error', reject)
      child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Desktop startup failed: ${code}`)))
    })
  } else if (status.state === 'paused') {
    signal(processes, 'SIGCONT')
  }
  for (let attempt = 0; attempt < 100; attempt++) {
    if (xfceLifecycleStatus().state === 'running' && await portReady(status.vncPort)) return xfceLifecycleStatus()
    await delay(300)
  }
  throw new Error('Desktop startup timed out')
}

// Shared by CLI workers and the native touch surface; timestamps survive worker exit.
export function recordXfceActivity(root = process.env.DSH_HOME) {
  if (!root) return
  mkdirSync(join(root, 'runtime'), { recursive: true })
  writeFileSync(join(root, 'runtime', 'desktop-activity'), String(Date.now()))
}

export function monitorXfceIdle(root: string) {
  if (!existsSync('/usr/local/bin/pa-xfce-start')) return () => {}
  recordXfceActivity(root)
  let handled = 0
  let busy = false
  const timer = setInterval(async () => {
    if (busy) return
    try {
      const activity = statSync(join(root, 'runtime', 'desktop-activity')).mtimeMs
      if (activity <= handled || Date.now() - activity < 120_000) return
      busy = true
      if (xfceLifecycleStatus().state === 'running') await controlXfceDesktop('pause')
      handled = activity
    } catch (error) {
      console.error('[desktop] idle pause failed', (error as Error).message)
    } finally { busy = false }
  }, 5_000)
  timer.unref()
  return () => clearInterval(timer)
}
