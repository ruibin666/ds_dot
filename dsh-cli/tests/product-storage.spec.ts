import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { composeEntries, loadProfile } from '@deepseek-ai/dsh-app-boot'
import type { PatchOptions } from '@deepseek-ai/cordis-plugin-include'
import { expect, it, onTestFinished } from 'vitest'
import { accountStoragePatches } from '../src/product-storage.ts'

async function profileEntries(name: string) {
  const root = await mkdtemp(join(tmpdir(), 'ds-dot-storage-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const manifest = fileURLToPath(new URL('../package.json', import.meta.url))
  const profile = loadProfile('dsh', name, manifest, root)
  const account = join(root, 'accounts', 'default')
  function entries(...overlays: PatchOptions[]) {
    const patches = [...profile.layers.flatMap(layer => layer.patches), ...overlays]
    return composeEntries([patches, accountStoragePatches(patches, { accountDirectory: account, botDirectory: join(account, 'bots', 'dot') }, profile)])
  }
  return { account, entries }
}

it('gives SDK Minimal the shared log encoding and retains an explicit codec override', async () => {
  const { account, entries } = await profileEntries('sdk-minimal')
  expect(entries().find(entry => entry.id === 'sessions')?.config).toMatchObject({
    root: join(account, 'bots', 'dot', 'sessions'), compression: 'zstd',
  })
  const explicit = entries({ id: 'sessions', config: { compression: 'none', listConcurrency: 3 } })
  expect(explicit.find(entry => entry.id === 'sessions')?.config).toMatchObject({
    root: join(account, 'bots', 'dot', 'sessions'), compression: 'none', listConcurrency: 3,
  })
})

it('routes Web backend paths without discarding attachment limits or replacing the WebUI', async () => {
  const { account, entries } = await profileEntries('web')
  const effective = entries({ id: 'attachment-local', config: { dshHome: '/other', maxImagesPerMessage: 2 } })
  expect(effective.find(entry => entry.id === 'storage-json')?.config.root).toBe(join(account, 'storages'))
  expect(effective.find(entry => entry.id === 'attachment-local')?.config).toEqual({
    dshHome: account, maxImagesPerMessage: 2,
  })
  expect(effective.find(entry => entry.id === 'workspace')?.disabled).toBe(true)
  expect(effective.find(entry => entry.id === 'workspace-ds-dot')?.config.defaultDirectory)
    .toBe(join(account, 'workspaces', 'default-workspace'))
  expect(effective.find(entry => entry.id === 'workspace-controller')?.name)
    .toBe('@deepseek-ai/dsh-api-workspace-controller')
})

it('fills legacy official Flash vision metadata without changing explicit or third-party routes', async () => {
  const { entries } = await profileEntries('headless')
  const effective = entries({ id: 'llm-pi-ai', config: { providers: {
    'deepseek-chat-api': { api: 'openai-completions', baseURL: 'https://api.deepseek.com', models: [{ id: 'deepseek-flash' }] },
    explicit: { api: 'openai-completions', baseURL: 'https://api.deepseek.com', models: [{ id: 'deepseek-flash', input: ['text'] }] },
    other: { api: 'openai-completions', baseURL: 'https://example.com', models: [{ id: 'deepseek-flash' }] },
  } } })
  const providers = effective.find(entry => entry.id === 'llm-pi-ai')?.config.providers
  expect(providers['deepseek-chat-api'].models[0].input).toEqual(['text', 'image'])
  expect(providers.explicit.models[0].input).toEqual(['text'])
  expect(providers.other.models[0].input).toBeUndefined()
})
