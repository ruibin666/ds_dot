import { readFileSync } from 'node:fs'
import { resolveWorkerExecutionMode, type WorkerExecutionMode } from '../../runtime/lib/worker.js'

export type ShellCapability = 'none' | 'sandbox' | 'full'
export type BrowserCapability = 'none' | 'webview' | 'chromium'

export interface GatewayCapabilities {
  runtime: string
  profile: string
  shell: ShellCapability
  browser: BrowserCapability
  desktop: {
    enabled: boolean
    vnc_ws_path?: string
    resolution?: string
  }
  concurrency: {
    mode: WorkerExecutionMode
    max_background_runs: number
  }
  kernel_version: string
}

function parseEnum<T extends string>(raw: string | undefined, allowed: readonly T[], fallback: T): T {
  const value = raw?.trim().toLowerCase()
  return value && (allowed as readonly string[]).includes(value) ? (value as T) : fallback
}

function parseBoolean(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase()
  return value === '1' || value === 'true' || value === 'yes'
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(raw?.trim() ?? '', 10)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback
}

export function readGatewayCapabilities(
  workerMode: WorkerExecutionMode = resolveWorkerExecutionMode(),
  env: NodeJS.ProcessEnv = process.env,
): GatewayCapabilities {
  const runtime = env.DS_DOT_RUNTIME?.trim() || 'desktop'
  const profile = env.DS_DOT_PROFILE?.trim() || (workerMode === 'worker_threads' ? 'core-local' : 'full')
  const defaultShell: ShellCapability = profile === 'core-local' ? 'sandbox' : 'full'
  const defaultBrowser: BrowserCapability = profile === 'core-local' ? 'webview' : 'chromium'
  const desktopEnabled = parseBoolean(env.DS_DOT_DESKTOP_ENABLED)

  return {
    runtime,
    profile,
    shell: parseEnum(env.DS_DOT_CAP_SHELL, ['none', 'sandbox', 'full'] as const, defaultShell),
    browser: parseEnum(env.DS_DOT_CAP_BROWSER, ['none', 'webview', 'chromium'] as const, defaultBrowser),
    desktop: desktopEnabled
      ? {
          enabled: true,
          vnc_ws_path: env.DS_DOT_DESKTOP_VNC_PATH?.trim() || '/api/v1/desktop/vnc',
          resolution: env.DS_DOT_DESKTOP_RESOLUTION?.trim() || '1280x720',
        }
      : { enabled: false },
    concurrency: {
      mode: workerMode,
      max_background_runs: parsePositiveInt(
        env.DS_DOT_MAX_BACKGROUND_RUNS,
        workerMode === 'worker_threads' ? 2 : 4,
      ),
    },
    kernel_version: env.DS_DOT_KERNEL_VERSION?.trim() || installedKernelVersion(),
  }
}

function installedKernelVersion(): string {
  try { return JSON.parse(readFileSync(new URL('../../kernel-meta.json', import.meta.url), 'utf8')).kernel_version } catch { return 'development' }
}
