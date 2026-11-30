import { workspacePartition } from './workspace-partition.ts'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import type { EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import { composeEntries, type Profile } from '@deepseek-ai/dsh-app-boot'
import { WorkspaceRegistry } from '@deepseek-ai/dsh-workspace'

/** Use the account's workspace when the native UI asks to initialize it. */
export default class AccountWorkspaceRegistry extends WorkspaceRegistry {
  constructor(ctx: Context, private readonly options: { defaultDirectory: string }) {
    super(ctx)
  }

  override initializeDefault() {
    return super.initializeDefault(() => workspacePartition(this.options.defaultDirectory))
  }
}

/** Keep the backend's other limits and codecs, including loader expressions. */
function withStoragePath(config: Record<string, unknown> | undefined, key: string, path: string) {
  if (typeof config?.__jsExpr === 'string') {
    return { __jsExpr: `({ ...(${config.__jsExpr}), ${key}: ${JSON.stringify(path)} })` }
  }
  return { ...config, [key]: path }
}

/**
 * Apply product paths after the profile, home and CLI overlays. All native
 * entry points share these backends. Keep SDK Minimal's default log encoding
 * compatible with Web, while respecting an explicitly configured codec.
 */
export function accountStoragePatches(
  patches: PatchOptions[], directories: { accountDirectory: string; botDirectory: string }, profile: Pick<Profile, 'layers'>,
): PatchOptions[] {
  const { accountDirectory, botDirectory } = directories
  const effective = [...patches]
  let bundleEnd = 0
  for (const layer of profile.layers) {
    bundleEnd += layer.patches.length
    if (layer.packageName === '@deepseek-ai/dsh-sdk-minimal') {
      const entry = composeEntries([effective.slice(0, bundleEnd)]).find(row => row.id === 'sessions')
      if (entry?.name === '@deepseek-ai/dsh-session-persistence-jsonl' && entry.config?.compression === 'none') {
        effective.splice(bundleEnd, 0, { id: entry.id, config: { ...entry.config, compression: 'zstd' } })
        bundleEnd++
      }
    }
  }

  const routes: PatchOptions[] = []
  function visit(entries: EntryOptions[], parentId?: string) {
    for (const entry of entries) {
      const { id, name, config } = entry
      switch (name) {
        case '@deepseek-ai/dsh-session-persistence-jsonl':
          routes.push({ id, name, config: withStoragePath(config, 'root', join(botDirectory, 'sessions')) })
          break
        case '@deepseek-ai/dsh-storage-json':
          routes.push({ id, name, config: withStoragePath(config, 'root', join(accountDirectory, 'storages')) })
          break
        case '@deepseek-ai/dsh-attachment-local':
          routes.push({ id, name, config: withStoragePath(config, 'dshHome', accountDirectory) })
          break
        case '@deepseek-ai/dsh-workspace':
          // Cordis treats patch.name as a match condition. Preserve this
          // entry's activation and group scope by replacing its provider.
          routes.push({ id, name, disabled: true })
          routes.push({
            ...(parentId === undefined ? {} : { id: parentId }),
            insert: [{
              ...entry, id: `${id}-ds-dot`, name: import.meta.url,
              config: { defaultDirectory: join(accountDirectory, 'workspaces', 'default-workspace') },
            }],
          })
          break
      }
      if (entry.group && Array.isArray(config)) visit(config, id)
    }
  }
  visit(composeEntries([effective]))
  return routes
}
