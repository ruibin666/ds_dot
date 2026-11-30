/** Route configuration edits to their owning document, serialized with Loader hot reload. */
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Context, FiberState, Service } from '@deepseek-ai/cordis'
import { entryListSchema, type PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import yaml from 'js-yaml'
import type { Entry, EntryOptions } from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-hmr'
import { composeEntries, loadOptionalPatches, loadProfileDirectory, PROFILE_PATCH_FILENAME, readProfilePatches, reconcileProfilePatches } from '@deepseek-ai/dsh-app-boot'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { isMap, isSeq, parseDocument, Scalar, visit } from 'yaml'

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Persistent edits to the active plugin configuration. */
    configEditor: ConfigEditor
  }
}

function flatten(rows: EntryOptions[]): EntryOptions[] {
  return rows.flatMap(row => [row, ...row.group && Array.isArray(row.config) ? flatten(row.config as EntryOptions[]) : []])
}

// These are the provider adapters exposing the native Models settings, and its default selection.
const sharedModelPlugins = new Set([
  '@deepseek-ai/dsh-agent-default-model',
  '@deepseek-ai/dsh-llm-deepseek',
  '@deepseek-ai/dsh-llm-deepseek-api-key',
  '@deepseek-ai/dsh-llm-deepseek-account',
  '@deepseek-ai/dsh-llm-pi-ai',
])

interface DocumentLayers {
  lower: PatchOptions[][]
  own: PatchOptions[]
  upper: PatchOptions[][]
}

function isSharedModel(entry: Entry): boolean {
  return sharedModelPlugins.has(entry.options.name ?? '')
}

function inheritedConfig(id: string, layer: DocumentLayers): Record<string, unknown> {
  const inherited = layer.own.map(patch => {
    if (patch.id !== id || patch.insert !== undefined) return patch
    const rest = { ...patch }
    delete rest.config
    return rest
  })
  const row = flatten(composeEntries([...layer.lower, inherited])).find(row => row.id === id)
  return structuredClone((row?.config ?? {}) as Record<string, unknown>)
}

/** Persist complete raw configs and apply them through the normal Loader path. */
export class ConfigEditor extends Service {
  static inject = ['loader', 'profileContext']

  constructor(private readonly ownerContext: Context) {
    super(ownerContext, 'configEditor')
  }

  /** The profile patch edited by this service. */
  get documentPath(): string { return this.ownerContext.profileContext.patchPath }

  private get sharedPath(): string { return join(this.ownerContext.profileContext.home, PROFILE_PATCH_FILENAME) }

  private layers(): { profile: DocumentLayers; shared: DocumentLayers } {
    const context = this.ownerContext.profileContext
    const loaded = loadProfileDirectory('dsh', context.dir, context.installAnchor)
    const bundles = loaded.layers.map(layer => layer.patches)
    const shared = loadOptionalPatches('dsh', this.sharedPath) ?? []
    const overlays = [...context.overlays]
    return {
      profile: { lower: bundles, own: loaded.patches, upper: [shared, overlays] },
      shared: { lower: [...bundles, loaded.patches], own: shared, upper: [overlays] },
    }
  }

  /** Addressable profile rows; nested Includes have independent configuration ownership.
   * @returns Active entries with unique profile patch ids.
   */
  entries(): Entry[] {
    const candidates = [...this.ownerContext.loader.entries()].filter(entry => entry.parent.tree.ctx.fiber.entry?.id === 'include')
    const counts = new Map<string, number>()
    for (const entry of candidates) counts.set(entry.options.id, (counts.get(entry.options.id) ?? 0) + 1)
    return candidates.filter(entry => counts.get(entry.options.id) === 1)
  }

  /** Read inherited and explicit profile values for the active entries.
   * @returns Detached layer values alongside their Loader entries.
   */
  configuration(): Array<{ entry: Entry; inherited: Record<string, unknown>; override: Record<string, unknown> }> {
    const layers = this.layers()
    const compiled = (layer: DocumentLayers) =>
      new Map(flatten(composeEntries([...layer.lower, layer.own])).map(row => [row.id, row]))
    const profileRows = compiled(layers.profile)
    const sharedRows = compiled(layers.shared)
    return this.entries().map(entry => {
      const shared = isSharedModel(entry)
      const layer = shared ? layers.shared : layers.profile
      const id = entry.options.id
      const override = layer.own.findLast(row => row.id === id && Object.hasOwn(row, 'config'))
      const inherited = override !== undefined && override.insert === undefined
        ? inheritedConfig(id, layer)
        : structuredClone(((shared ? sharedRows : profileRows).get(id)?.config ?? {}) as Record<string, unknown>)
      return { entry, inherited, override: structuredClone((override?.config ?? {}) as Record<string, unknown>) }
    })
  }

  /** Validate, persist, and reconcile a plugin's next config; ordinary fields keep normal lifecycle rules.
   * @param entry Current Loader entry, also used to detect replacement during the write.
   * @param change Derive a raw config from the current entry and its inherited layer.
   * @returns Fulfillment after Loader reconciliation completes.
   */
  async edit(
    entry: Entry,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void> {
    const shared = isSharedModel(entry)
    const path = shared ? this.sharedPath : this.documentPath
    const run = () => withFileLock(this.sharedPath, () =>
      withFileLock(join(this.ownerContext.profileContext.dir, 'package.json'), async () => {
        if (!this.entries().includes(entry) || entry.fiber === undefined) throw new Error('Configuration entry is no longer available')
        const beforePatches = readProfilePatches('dsh', this.ownerContext.profileContext)
        await reconcileProfilePatches(this.ownerContext.root, beforePatches, 'dsh')
        if (!this.entries().includes(entry)) throw new Error('Configuration entry changed during reload')
        const current = structuredClone((entry.options.config ?? {}) as Record<string, unknown>)
        const layers = this.layers()
        const layer = shared ? layers.shared : layers.profile
        const inherited = inheritedConfig(entry.options.id, layer)
        const next = change(current, inherited)
        const fiber = entry.fiber
        if (fiber.state !== FiberState.ACTIVE) throw new Error('Configuration plugin is no longer active')
        fiber.resolveConfig(next)
        let before: string | undefined
        try { before = await readFile(path, 'utf8') }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
        const document = parseDocument(before ?? '[]\n', {
          customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: (value: string) => value }],
        })
        if (document.errors[0] !== undefined) throw document.errors[0]
        if (!isSeq(document.contents)) throw new Error('Profile patch must be a YAML sequence')
        document.contents.flow = false
        const index = document.contents.items.findLastIndex((item, index) => isMap(item)
          && document.getIn([index, 'id']) === entry.options.id && !item.has('insert')
          && (!item.has('name') || document.getIn([index, 'name']) === entry.options.name))
        // A saved global choice must also take effect in profiles with different inherited values.
        if (!shared && isDeepStrictEqual(next, inherited)) {
          for (let index = document.contents.items.length - 1; index >= 0; index--) {
            const row = document.contents.items[index]
            if (!isMap(row) || document.getIn([index, 'id']) !== entry.options.id || row.has('insert')) continue
            row.delete('config')
            if (row.items.length === Number(row.has('id')) + Number(row.has('name'))) document.delete(index)
          }
        } else if (index < 0) document.add(document.createNode({ id: entry.options.id, name: entry.options.name, config: next }))
        else document.setIn([index, 'config'], document.createNode(next))
        visit(document, { Map(_key, node) {
          if (node.items.length !== 1 || typeof node.get('__jsExpr') !== 'string') return
          const expression = new Scalar(node.get('__jsExpr'))
          expression.tag = 'tag:yaml.org,2002:js'
          return expression
        } })
        const profile = this.ownerContext.profileContext
        const candidate = yaml.load(String(document), { schema: entryListSchema }) as PatchOptions[]
        const effective = flatten(composeEntries([...layer.lower, candidate, ...layer.upper]))
          .find(row => row.id === entry.options.id)
        if (!isDeepStrictEqual(effective?.config ?? {}, next)) {
          throw new Error(`Configuration for "${entry.options.id}" is overridden by a home patch or command-line overlay`)
        }
        await writeFileAtomic(path, String(document), { mode: 0o600 })
        try {
          const patches = readProfilePatches('dsh', profile)
          await reconcileProfilePatches(this.ownerContext.root, patches, 'dsh', [entry.options.id])
        } catch (error) {
          if (before === undefined) await rm(path, { force: true })
          else await writeFileAtomic(path, before, { mode: 0o600 })
          await reconcileProfilePatches(this.ownerContext.root, beforePatches, 'dsh')
          throw error
        }
      }))
    const hmr = this.ownerContext.get('hmr')
    await (hmr === undefined ? run() : hmr.runExclusive(run))
  }
}

export default ConfigEditor
