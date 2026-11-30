import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readModelProviders, saveModelProvider } from '../lib/model-providers.js'
import { readSharedModels, readCredentialRef } from '../../dsh-cli/packages/config-editor/lib/shared-models.js'
import {
  createAdminAccount,
  listAdminAccounts,
  resetAdminAccountPassword,
  resolveAccountTarget,
  updateAdminAccount,
} from '../lib/account-service.js'
import { initializeProductState } from '../../dsh-cli/lib/product-home.js'

test('model provider configuration supports Anthropic protocol and keeps API keys out of process.env', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-batch2-models-'))
  const prevAnthropic = process.env.ANTHROPIC_API_KEY
  const prevOpenAi = process.env.OPENAI_API_KEY
  delete process.env.ANTHROPIC_API_KEY
  delete process.env.OPENAI_API_KEY
  try {
    const snap = await saveModelProvider(root, 'anthropic', {
      model: 'claude-sonnet-4-20250514',
      apiKey: 'sk-ant-test-1234567890',
    })
    assert.equal(snap.activeProviderId, 'deepseek')
    assert.equal(process.env.ANTHROPIC_API_KEY, undefined)

    const config = readSharedModels(root)
    const resolved = config.providers['anthropic-api']
    assert.ok(resolved)
    assert.equal(resolved.api, 'anthropic-messages')
    assert.equal(readCredentialRef(root, resolved.apiKeyEnv), 'sk-ant-test-1234567890')

    await saveModelProvider(root, 'openai', {
      model: 'gpt-4o',
      apiKey: 'sk-openai-test-9876543210',
    })
    const openaiConfig = readSharedModels(root)
    const openai = openaiConfig.providers['openai-api']
    assert.ok(openai)
    assert.equal(openai.api, 'openai-completions')
    assert.equal(readModelProviders(root).activeProviderId, 'deepseek')
  } finally {
    if (prevAnthropic !== undefined) process.env.ANTHROPIC_API_KEY = prevAnthropic
    if (prevOpenAi !== undefined) process.env.OPENAI_API_KEY = prevOpenAi
    rmSync(root, { recursive: true, force: true })
  }
})

test('lean account-service creates, updates, and resets member accounts without extra lock files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-batch2-accounts-'))
  try {
    await initializeProductState(root)
    const created = await createAdminAccount(root, {
      username: 'alice',
      display_name: 'Alice',
      password: 'password-1234',
    })
    assert.equal(created.username, 'alice')
    assert.equal(created.role, 'member')
    assert.equal(created.status, 'active')
    assert.equal(existsSync(join(root, 'accounts', created.id, 'workspaces', 'default-workspace')), true)
    assert.equal(existsSync(join(root, 'accounts', created.id, 'bots', created.bot_id)), true)

    // No leaked provisioning sqlite3 lock files
    const identityFiles = readdirSync(join(root, 'identity'))
    assert.equal(identityFiles.some(f => f.startsWith('account-provisioning')), false)

    const listed = listAdminAccounts(root)
    assert.equal(listed.multi_account_enabled, true)
    assert.ok(listed.items.some(i => i.username === 'alice'))

    const target = resolveAccountTarget(root, 'alice')
    assert.equal(target.id, created.id)

    const disabled = updateAdminAccount(root, created.id, { status: 'disabled' })
    assert.equal(disabled.status, 'disabled')

    const reset = await resetAdminAccountPassword(root, created.id, 'new-password-5678')
    assert.equal(reset.updated, true)
    assert.equal(reset.sessions_revoked, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})


test('model configuration rejects cleartext remote credentials before discovery', async () => {
  const {listProviderModels} = await import('../lib/model-providers.js')
  await assert.rejects(listProviderModels('/unused', 'openai', {baseURL:'http://example.com',apiKey:'synthetic-test-key'}), error => error.code === 'invalid_provider_url')
})
