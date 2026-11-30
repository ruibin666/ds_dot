import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type BrowserUseMode = 'headless' | 'cdp'

export type AuthorizedDesktopApp = {
  id: string
  name: string
  bundleId?: string
}

export type DesktopControlSettings = {
  computerUseEnabled: boolean
  computerUseSupported: boolean
  browserUseEnabled: boolean
  browserMode: BrowserUseMode
  browserMaxTabs: number
  browserCdpUrl: string
  allowAnyApp: boolean
  authorizedApps: AuthorizedDesktopApp[]
}

type PersistedDesktopControl = {
  version: 1
  computerUseEnabled: boolean
  browserUseEnabled: boolean
  browserMode: BrowserUseMode
  browserMaxTabs: number
  browserCdpUrl: string
  allowAnyApp: boolean
  authorizedApps: AuthorizedDesktopApp[]
}

const CUA_BUNDLE_NAME = '@deepseek-ai/dsh-cua-bundle'

function configPath(root: string): string {
  return join(root, 'desktop-control.json')
}

function defaultPersisted(): PersistedDesktopControl {
  return {
    version: 1,
    computerUseEnabled: false,
    browserUseEnabled: true,
    browserMode: 'headless',
    browserMaxTabs: 8,
    browserCdpUrl: 'http://127.0.0.1:9222',
    allowAnyApp: false,
    authorizedApps: [],
  }
}

function readPersisted(root: string): PersistedDesktopControl {
  const file = configPath(root)
  const base = defaultPersisted()
  if (!existsSync(file)) return base
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<PersistedDesktopControl>
    const maxTabs = typeof raw.browserMaxTabs === 'number' && Number.isInteger(raw.browserMaxTabs)
      ? Math.min(10, Math.max(1, raw.browserMaxTabs))
      : base.browserMaxTabs
    return {
      version: 1,
      computerUseEnabled: typeof raw.computerUseEnabled === 'boolean' ? raw.computerUseEnabled : base.computerUseEnabled,
      browserUseEnabled: typeof raw.browserUseEnabled === 'boolean' ? raw.browserUseEnabled : base.browserUseEnabled,
      browserMode: raw.browserMode === 'cdp' ? 'cdp' : 'headless',
      browserMaxTabs: maxTabs,
      browserCdpUrl: typeof raw.browserCdpUrl === 'string' && raw.browserCdpUrl.trim() ? raw.browserCdpUrl.trim() : base.browserCdpUrl,
      allowAnyApp: typeof raw.allowAnyApp === 'boolean' ? raw.allowAnyApp : base.allowAnyApp,
      authorizedApps: Array.isArray(raw.authorizedApps)
        ? raw.authorizedApps.filter((a): a is AuthorizedDesktopApp =>
            Boolean(a && typeof a.id === 'string' && typeof a.name === 'string'))
        : [],
    }
  } catch {
    return base
  }
}

function writePersisted(root: string, payload: PersistedDesktopControl): void {
  const file = configPath(root)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
}

/**
 * Mount or unmount `@deepseek-ai/dsh-cua-bundle` in the headless profile's
 * bundle stack so Computer Use stays cleanly decoupled as a runtime plugin.
 */
function syncCuaBundleMount(root: string, enabled: boolean): void {
  if (process.platform !== 'darwin') return
  const pkgPath = join(root, 'profiles', 'headless', 'package.json')
  if (!existsSync(pkgPath)) return
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as {
      dsh?: { profile?: { bundles?: string[] } }
      [key: string]: unknown
    }
    const current = Array.isArray(pkg.dsh?.profile?.bundles) ? [...pkg.dsh.profile.bundles] : ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless']
    const hasBundle = current.includes(CUA_BUNDLE_NAME)
    if (enabled && !hasBundle) {
      current.push(CUA_BUNDLE_NAME)
    } else if (!enabled && hasBundle) {
      const idx = current.indexOf(CUA_BUNDLE_NAME)
      if (idx !== -1) current.splice(idx, 1)
    } else {
      return
    }
    pkg.dsh = { ...(pkg.dsh ?? {}), profile: { ...(pkg.dsh?.profile ?? {}), bundles: current } }
    const tmp = `${pkgPath}.${process.pid}.tmp`
    writeFileSync(tmp, `${JSON.stringify(pkg, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, pkgPath)
  } catch {
    // Non-fatal if profile manifest is locked or malformed
  }
}

export function readDesktopControlSettings(root: string): DesktopControlSettings {
  const persisted = readPersisted(root)
  return {
    computerUseEnabled: process.platform === 'darwin' ? persisted.computerUseEnabled : false,
    computerUseSupported: process.platform === 'darwin',
    browserUseEnabled: persisted.browserUseEnabled,
    browserMode: persisted.browserMode,
    browserMaxTabs: persisted.browserMaxTabs,
    browserCdpUrl: persisted.browserCdpUrl,
    allowAnyApp: persisted.allowAnyApp,
    authorizedApps: persisted.authorizedApps,
  }
}

export function saveDesktopControlSettings(
  root: string,
  patch: Partial<Pick<DesktopControlSettings, 'computerUseEnabled' | 'browserUseEnabled' | 'browserMode' | 'browserMaxTabs' | 'browserCdpUrl' | 'allowAnyApp'>>,
): DesktopControlSettings {
  const current = readPersisted(root)
  const next: PersistedDesktopControl = {
    ...current,
    ...(typeof patch.computerUseEnabled === 'boolean' && process.platform === 'darwin'
      ? { computerUseEnabled: patch.computerUseEnabled }
      : {}),
    ...(typeof patch.browserUseEnabled === 'boolean' ? { browserUseEnabled: patch.browserUseEnabled } : {}),
    ...(patch.browserMode === 'headless' || patch.browserMode === 'cdp' ? { browserMode: patch.browserMode } : {}),
    ...(typeof patch.browserMaxTabs === 'number' && Number.isInteger(patch.browserMaxTabs)
      ? { browserMaxTabs: Math.min(10, Math.max(1, patch.browserMaxTabs)) }
      : {}),
    ...(typeof patch.browserCdpUrl === 'string' && patch.browserCdpUrl.trim()
      ? { browserCdpUrl: patch.browserCdpUrl.trim() }
      : {}),
    ...(typeof patch.allowAnyApp === 'boolean' ? { allowAnyApp: patch.allowAnyApp } : {}),
  }
  writePersisted(root, next)
  if (typeof patch.computerUseEnabled === 'boolean') {
    syncCuaBundleMount(root, next.computerUseEnabled)
  }
  return readDesktopControlSettings(root)
}

export function revokeAuthorizedDesktopApp(root: string, appId: string): DesktopControlSettings {
  const current = readPersisted(root)
  const next: PersistedDesktopControl = {
    ...current,
    authorizedApps: current.authorizedApps.filter((a) => a.id !== appId),
  }
  writePersisted(root, next)
  return readDesktopControlSettings(root)
}
