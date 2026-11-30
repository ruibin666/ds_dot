/**
 * Reads persisted plugin enable/disable state from `$DSH_HOME/accounts/<account>/plugins.json`
 * (the same file managed by Gateway `/api/v1/plugins`), so toggling a built-in integration
 * plugin (`device-bridge`, `phone-desktop`, `xfce-desktop`, etc.) takes effect on DSH runs.
 */
import { alwaysOnBuiltinPlugins } from './settings.js'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

interface PersistedPluginRecord {
  installed?: unknown
  enabled?: unknown
}

interface PersistedPluginsFile {
  version?: unknown
  plugins?: Record<string, PersistedPluginRecord>
}

export interface PluginStateOptions {
  dshHome?: string | undefined
  account?: string | undefined
  defaultEnabled?: boolean | undefined
}

function resolveDshHome(explicit?: string): string {
  return explicit?.trim() || process.env.DSH_HOME?.trim() || join(homedir(), '.ds-dot')
}

function resolveAccount(explicit?: string): string {
  return explicit?.trim() || process.env.DSH_ACCOUNT?.trim() || 'default'
}

export function pluginsStateFilePath(opts: PluginStateOptions = {}): string {
  return join(resolveDshHome(opts.dshHome), 'accounts', resolveAccount(opts.account), 'plugins.json')
}

export function isPluginEnabled(pluginId: string, opts: PluginStateOptions = {}): boolean {
  if (alwaysOnBuiltinPlugins.has(pluginId)) return true
  const fallback = opts.defaultEnabled ?? true
  const filePath = pluginsStateFilePath(opts)
  if (!existsSync(filePath)) return fallback
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as PersistedPluginsFile
    const entry = raw?.plugins?.[pluginId]
    if (!entry || typeof entry !== 'object') return fallback
    if (entry.installed === false) return false
    if (typeof entry.enabled === 'boolean') return entry.enabled
    return fallback
  } catch {
    return fallback
  }
}
