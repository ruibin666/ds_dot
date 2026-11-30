import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const alwaysOnBuiltinPlugins = new Set(['device-bridge', 'phone-desktop', 'xfce-desktop', 'calendar', 'web'])

export const nativePluginRows: Record<string, string> = {
  'phone-desktop': 'pa-phone-control',
  'xfce-desktop': 'pa-xfce-control',
  'device-bridge': 'pa-device-bridge',
}
export type CapabilityPatch = { id: string; disabled: boolean }
export const nativeConfigPath = (accountDirectory: string) => join(accountDirectory, 'native-plugins.json')

function save(accountDirectory: string, patches: CapabilityPatch[]) {
  const file = nativeConfigPath(accountDirectory)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.' + process.pid + '.tmp'
  writeFileSync(tmp, JSON.stringify({ version: 1, patches }, null, 2) + '\n', { mode: 0o600 })
  renameSync(tmp, file)
}
/** Account-only Cordis overlay. Legacy JSON is retained unchanged for rollback. */
export function nativePluginPatches(accountDirectory: string): CapabilityPatch[] {
  const file = nativeConfigPath(accountDirectory)
  const saved: CapabilityPatch[] = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).patches : []
  const builtInRows = new Set(Object.values(nativePluginRows))
  // Built-in capabilities are always available; OS permissions still gate access.
  // Preserve historical preferences on disk for rollback.
  return [
    ...saved.filter(patch => !builtInRows.has(patch.id)),
    ...Object.values(nativePluginRows).map(id => ({ id, disabled: false })),
  ]
}

export function nativePluginEnabled(accountDirectory: string, id: string): boolean | undefined {
  const row = nativePluginRows[id]
  if (!row) return undefined
  const patch = nativePluginPatches(accountDirectory).find(p => p.id === row)
  return patch ? !patch.disabled : undefined
}
export function setNativePluginEnabled(accountDirectory: string, id: string, enabled: boolean): boolean {
  const row = nativePluginRows[id]
  if (!row) return false
  const patches = nativePluginPatches(accountDirectory).filter(p => p.id !== row)
  patches.push({ id: row, disabled: !enabled })
  save(accountDirectory, patches)
  return true
}

/** Existing instance-level desktop preferences remain the authoritative host settings. */
export function desktopPluginPatches(root: string): CapabilityPatch[] {
  const file = join(root, 'desktop-control.json')
  let settings: { browserUseEnabled?: boolean; computerUseEnabled?: boolean } = {}
  try { settings = JSON.parse(readFileSync(file, 'utf8')) } catch { /* Same defaults as host settings. */ }
  return [
    ...(settings.browserUseEnabled === false ? [{ id: 'pa-browser-control', disabled: true }] : []),
    ...(process.platform !== 'darwin' || settings.computerUseEnabled !== true ? [{ id: 'pa-computer-control', disabled: true }] : []),
  ]
}
