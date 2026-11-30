import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { parse } from 'yaml'
import z from '@deepseek-ai/schemastery'
import { boot, initProfile, readProfilePatches, type ProfileContext } from '@deepseek-ai/dsh-app-boot'
import type {} from '@deepseek-ai/dsh-settings'
import type {} from '@deepseek-ai/dsh-agent-default-model'

it('saves model changes in the global patch and ordinary settings in the active profile', async ({ onTestFinished }) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-dot-config-scope-'))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  const dir = join(root, 'profiles', 'example')
  initProfile(dir, [])
  const patchPath = join(dir, 'cordis.patch.yml')
  const sharedPath = join(root, 'cordis.patch.yml')
  const configPath = join(dir, 'cordis.yml')
  const installation = new URL('../../../package.json', import.meta.url)
  const profile: ProfileContext = {
    name: 'example', dir, patchPath, home: root, cwd: dir, installAnchor: fileURLToPath(installation),
    startedBundles: [], overlays: [], telemetryDisabledEnv: undefined,
  }
  const initial = [{ insert: [
    { id: 'editor', name: '@deepseek-ai/dsh-config-editor' },
    { id: 'settings', name: '@deepseek-ai/dsh-settings' },
    { id: 'model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'test', model: 'before' } },
    { id: 'ordinary', name: 'cordis:ordinary', config: { count: 1 } },
  ] }]
  writeFileSync(configPath, '[]\n')
  writeFileSync(patchPath, JSON.stringify(initial))
  const ctx = await boot('test', configPath, readProfilePatches('test', profile), ctx => {
    ctx.provide('profileContext', profile)
    ctx.loader.builtins.ordinary = { Config: z.object({ count: z.number().volatile() }), apply() {} }
  }, installation.href)
  try {
    await ctx.settings.update('model', { model: 'shared' })
    expect(ctx.agentDefaultModel.currentSelection()).toEqual({ provider: 'test', model: 'shared' })
    const global = parse(readFileSync(sharedPath, 'utf8'))
    expect(global).toEqual([
      { id: 'model', name: '@deepseek-ai/dsh-agent-default-model', config: { provider: 'test', model: 'shared' } },
    ])
    expect(parse(readFileSync(patchPath, 'utf8'))).toEqual(initial)
    expect(ctx.settings.describe().find(row => row.ns === 'model')).toMatchObject({
      base: { model: 'before' }, user: { model: 'shared' }, value: { model: 'shared' },
    })

    await ctx.settings.update('ordinary', { count: 2 })
    expect(parse(readFileSync(sharedPath, 'utf8'))).toEqual(global)
    expect(parse(readFileSync(patchPath, 'utf8'))).toEqual([
      ...initial, { id: 'ordinary', name: 'cordis:ordinary', config: { count: 2 } },
    ])
  } finally {
    await ctx.fiber.dispose()
  }
})
