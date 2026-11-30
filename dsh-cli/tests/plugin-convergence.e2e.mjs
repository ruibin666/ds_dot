import test from 'node:test'
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile, rm, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { initializeProductState } from '../lib/product-home.js'
import { setNativePluginEnabled, nativePluginPatches } from '../packages/native-capabilities/lib/settings.js'
import { listPlugins, updatePlugin } from '../../gateway/lib/plugins.js'
import { completeAuxiliaryModel } from '../lib/auxiliary-model.js'
import { askLlmMemoryUpdate, synthesizeLlmSummary } from '../packages/personal-agent/lib/memory/generation.js'

async function temporary(t) {
  const root = await mkdtemp(join(tmpdir(), 'pa-plugin-accept-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const owner = await initializeProductState(root)
  return { root, owner, account: owner.accountDirectory.split('/').at(-1), bot: owner.botDirectory.split('/').at(-1) }
}
function probe(scope, runtime = 'android-proot') {
  return new Promise((resolve, reject) => {
    let result, log = ''
    const child = fork(new URL('./fixtures/plugin-profile-probe.mjs', import.meta.url), [scope.root, scope.account, scope.bot], {
      env: { ...process.env, DSH_HOME: scope.root, DS_DOT_RUNTIME: runtime, DSH_TELEMETRY_DISABLED: '1' },
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(Error('probe timeout: ' + log)) }, 20000)
    child.stderr.on('data', chunk => { log += chunk })
    child.once('error', reject)
    child.once('message', value => { result = value })
    child.once('exit', code => { clearTimeout(timer); code === 0 ? resolve(result) : reject(Error(log)) })
  })
}

test('real Profile keeps built-ins available, honors host switches, and releases registrations', { timeout: 60000 }, async t => {
  const scope = await temporary(t)
  const enabled = await probe(scope)
  assert.equal(enabled.product, true)
  assert.ok(enabled.foreground.every(name => enabled.names.includes(name)))
  for (const name of ['phone_desktop_status', 'xfce_desktop_status', 'device_capabilities', 'browser_open_tab']) {
    assert.ok(enabled.names.includes(name), name)
    assert.ok(enabled.foreground.includes(name), name)
  }
  assert.equal(enabled.remaining, 0)
  const legacy = JSON.stringify({ version: 1, plugins: { 'phone-desktop': { installed: true, enabled: true } } })
  await writeFile(join(scope.owner.accountDirectory, 'plugins.json'), legacy)
  for (const id of ['phone-desktop', 'xfce-desktop', 'device-bridge']) {
    const updated = updatePlugin(scope.root, scope.account, id, { enabled: false })
    assert.equal(updated.enabled, true)
  }
  assert.equal(await readFile(join(scope.owner.accountDirectory, 'plugins.json'), 'utf8'), legacy)
  assert.equal(listPlugins(scope.root, scope.account).find(p => p.id === 'phone-desktop').enabled, true)
  const disabled = await probe(scope)
  for (const prefix of ['phone_desktop_', 'xfce_desktop_', 'device_']) {
    assert.ok(disabled.names.some(name => name.startsWith(prefix)), prefix)
    assert.ok(disabled.foreground.some(name => name.startsWith(prefix)), prefix)
    assert.ok(disabled.prompt.includes(prefix), prefix)
  }
  assert.ok(disabled.names.includes('browser_open_tab'))
  setNativePluginEnabled(scope.owner.accountDirectory, 'phone-desktop', true)
  const restored = await probe(scope)
  assert.ok(restored.names.includes('phone_desktop_status'))
  assert.ok(restored.names.includes('xfce_desktop_status'))
  // Another account's overlay never inherits the first account's state.
  const other = { ...scope, account: 'other', bot: 'other-bot' }
  await mkdir(join(scope.root, 'accounts', other.account, 'bots', other.bot), { recursive: true })
  const isolated = await probe(other)
  assert.ok(isolated.names.includes('xfce_desktop_status'))
  assert.ok(isolated.names.includes('device_capabilities'))
  await writeFile(join(scope.root, 'desktop-control.json'), JSON.stringify({ browserUseEnabled: false }))
  assert.ok(!(await probe(scope)).names.includes('browser_open_tab'))
})

test('legacy preferences are preserved but cannot disable built-in capabilities', async t => {
  const { root } = await temporary(t)
  const account = join(root, 'accounts', 'migration')
  await mkdir(account)
  const file = join(account, 'plugins.json')
  await writeFile(file, JSON.stringify({ plugins: { 'phone-desktop': { enabled: false } } }))
  assert.deepEqual(nativePluginPatches(account), ['pa-phone-control', 'pa-xfce-control', 'pa-device-bridge'].map(id => ({id, disabled: false})))
  assert.equal(await readFile(file, 'utf8'), JSON.stringify({ plugins: { 'phone-desktop': { enabled: false } } }))
  await writeFile(file, JSON.stringify({ plugins: { 'phone-desktop': { enabled: true } } }))
  assert.equal(nativePluginPatches(account)[0].disabled, false)
})

test('memory generation uses a real native model worker and never creates a conversation', { timeout: 60000 }, async t => {
  const scope = await temporary(t)
  const response = { operations: [{ action: 'add', text: '喜欢简约界面', pinned: true }], summary: '- 喜欢简约界面', reply: '已记住。' }
  const model = await startMockLlmServer({ sequence: ['success'], repeatLast: true, successText: JSON.stringify(response), apiKey: 'native-test-key' })
  t.after(() => model.close())
  const previous = { DEEPSEEK_BASE_URL: process.env.DEEPSEEK_BASE_URL, DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY }
  Object.assign(process.env, { DEEPSEEK_BASE_URL: model.baseURL, DEEPSEEK_API_KEY: 'native-test-key' })
  t.after(() => { for (const [k,v] of Object.entries(previous)) v === undefined ? delete process.env[k] : process.env[k] = v })
  const before = await readdir(scope.owner.botDirectory)
  const complete = request => completeAuxiliaryModel(scope, request)
  const result = await askLlmMemoryUpdate({ complete, instruction: '记住偏好', entries: [], currentSummary: '', summaryLimit: 2200 })
  assert.equal(result.operations[0].text, '喜欢简约界面')
  assert.equal(await synthesizeLlmSummary({ complete, entries: [{ id: 'one', text: '喜欢简约界面', pinned: true }], summaryLimit: 2200 }), response.summary)
  assert.equal(model.requests.length, 2)
  for (const request of model.requests) {
    assert.equal((request.body.tools ?? []).length, 0)
    assert.ok(!JSON.stringify(request.body).includes('Plugin probe'))
  }
  const after = await readdir(scope.owner.botDirectory)
  assert.deepEqual(after.filter(name => /main-conversation|sessions|task-/.test(name)), before.filter(name => /main-conversation|sessions|task-/.test(name)))
  await assert.rejects(complete({ system: 'Timeout', user: 'Abort', timeoutMs: 1 }))
})

test('Gateway memory ask and summary rebuild persist through native model IPC', { timeout: 45000 }, async t => {
  const { spawn } = await import('node:child_process')
  const { setTimeout: delay } = await import('node:timers/promises')
  const scope = await temporary(t)
  const answer = { operations: [{ action: 'add', text: '每天喝水', pinned: false }], summary: '- 每天喝水', reply: '已记住。' }
  const model = await startMockLlmServer({ sequence: ['success'], repeatLast: true, successText: JSON.stringify(answer), apiKey: 'gateway-memory-test' })
  t.after(() => model.close())
  const gateway = spawn(process.execPath, [new URL('../bin/ds-dot', import.meta.url).pathname, 'gateway', '--port', '0'], {
    env: { ...process.env, DSH_HOME: scope.root, DEEPSEEK_BASE_URL: model.baseURL, DEEPSEEK_API_KEY: 'gateway-memory-test', DSH_TELEMETRY_DISABLED: '1' }, stdio: ['ignore', 'ignore', 'pipe'],
  })
  let errors = ''
  gateway.stderr.on('data', chunk => { errors += chunk })
  t.after(async () => {
    if (gateway.exitCode !== null) return
    const done = new Promise(resolve => gateway.once('exit', resolve))
    gateway.kill('SIGTERM')
    const timer = setTimeout(() => gateway.kill('SIGKILL'), 6000)
    await done; clearTimeout(timer)
  })
  let discovery
  for (let i = 0; i < 100; i++) {
    try { discovery = JSON.parse(await readFile(join(scope.root, 'runtime/gateway.json'), 'utf8')); break } catch {}
    if (gateway.exitCode !== null) throw Error(errors)
    await delay(100)
  }
  assert.ok(discovery, errors)
  const base = `http://127.0.0.1:${discovery.port}`
  const headers = { authorization: `Bearer ${discovery.local_token}`, 'content-type': 'application/json' }
  for (let i = 0; i < 100; i++) {
    if ((await fetch(base + '/health/ready')).ok) break
    await delay(100)
  }
  const asked = await fetch(base + '/api/v1/memory/ask', { method: 'POST', headers, body: JSON.stringify({ instruction: '记住每天喝水' }) })
  const result = await asked.json()
  assert.equal(asked.status, 200, JSON.stringify(result))
  assert.ok(result.entries.some(entry => entry.text === '每天喝水'))
  assert.equal(result.reply, answer.reply)
  const rebuilt = await fetch(base + '/api/v1/memory/summary/rebuild', { method: 'POST', headers })
  assert.equal(rebuilt.status, 200, await rebuilt.text())
  const memory = await (await fetch(base + '/api/v1/memory', { headers })).json()
  assert.equal(memory.content, answer.summary)
  assert.equal(model.requests.length, 2)
  assert.ok(!(await readdir(scope.owner.botDirectory)).includes('main-conversation.json'))
})

test('official-account route fails closed without sign-in instead of falling back to API key', { timeout: 20000 }, async t => {
  const { editSharedModels, setModelFields } = await import('../packages/config-editor/lib/shared-models.js')
  const scope = await temporary(t)
  await editSharedModels(scope.root, document => setModelFields(document, 'agent-default-model', { provider: 'deepseek-account', model: 'deepseek-chat' }))
  await assert.rejects(completeAuxiliaryModel(scope, { system: 'Return JSON', user: 'Do not fall back', timeoutMs: 5000 }), /sign.in|account|login|登录|credential|账户/i)
})
