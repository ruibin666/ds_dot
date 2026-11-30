import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { isPluginEnabled, pluginsStateFilePath } from '../packages/native-capabilities/lib/legacy-state.js'

test('isPluginEnabled defaults to true when plugins.json is absent', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-state-'))
  try {
    assert.equal(isPluginEnabled('device-bridge', { dshHome: dir }), true)
    assert.equal(isPluginEnabled('phone-desktop', { dshHome: dir, defaultEnabled: false }), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('built-in capabilities stay enabled despite legacy disabled/installed flags', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-state-'))
  try {
    const file = pluginsStateFilePath({ dshHome: dir, account: 'default' })
    mkdirSync(join(dir, 'accounts', 'default'), { recursive: true })
    writeFileSync(file, JSON.stringify({
      version: 1,
      plugins: {
        'device-bridge': { installed: true, enabled: false, config: {} },
        'phone-desktop': { installed: false, enabled: true, config: {} },
        'xfce-desktop': { installed: true, enabled: true, config: {} },
        'optional-plugin': { installed: true, enabled: false, config: {} },
      },
    }))

    assert.equal(isPluginEnabled('device-bridge', { dshHome: dir }), true)
    assert.equal(isPluginEnabled('phone-desktop', { dshHome: dir }), true)
    assert.equal(isPluginEnabled('xfce-desktop', { dshHome: dir }), true)
    assert.equal(isPluginEnabled('optional-plugin', { dshHome: dir }), false)
    assert.equal(isPluginEnabled('unknown-plugin', { dshHome: dir }), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isPluginEnabled tolerates malformed JSON safely', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-plugin-state-'))
  try {
    const file = pluginsStateFilePath({ dshHome: dir })
    mkdirSync(join(dir, 'accounts', 'default'), { recursive: true })
    writeFileSync(file, '{invalid json')
    assert.equal(isPluginEnabled('device-bridge', { dshHome: dir }), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
