import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  DEFAULT_MULTI_TENANT_POLICY,
  LocalCommandExecutor,
  assertPathInsideWorkspace,
  buildSafeSubprocessEnv,
  checkToolArgsForTenant,
  isToolAllowedForTenant,
  readMultiTenantPolicy,
  resolveTenantExecutionPolicy,
  selectTasksWithinConcurrencyLimit,
  writeMultiTenantPolicy,
} from '../../core/lib/index.js'
import { initializeProductState } from '../../dsh-cli/lib/product-home.js'
import { issueLocalGrant, setDefaultPassword, startGateway } from '../lib/gateway.js'
import { RunWorkers } from '../../runtime/lib/worker.js'

const emptyHistory = async () => ({ session_id: null, messages: [] })
const noopAttachments = {
  upload: async () => { throw new Error('unused') },
  download: async () => { throw new Error('unused') },
  metadata: async () => { throw new Error('unused') },
}

test('L2 multi-tenant policy defaults, workspace cage, env filter, concurrency cap, and LocalCommandExecutor', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-dot-l2-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // 1. Default global policy
  const defaults = readMultiTenantPolicy(root)
  assert.deepEqual(defaults, DEFAULT_MULTI_TENANT_POLICY)
  assert.equal(defaults.memberMaxConcurrentTasks, 3)
  assert.equal(defaults.dailyTokenBudget, null)
  assert.equal(defaults.memberAllowBash, false)
  assert.equal(defaults.memberAllowHeadlessBrowser, true)

  // 2. Policy persistence & clamping
  const updated = writeMultiTenantPolicy(root, {
    memberMaxConcurrentTasks: 99,
    memberAllowBash: true,
    dailyTokenBudget: 500000,
  })
  assert.equal(updated.memberMaxConcurrentTasks, 20)
  assert.equal(updated.memberAllowBash, true)
  assert.equal(updated.dailyTokenBudget, 500000)
  const resetBudget = writeMultiTenantPolicy(root, { memberMaxConcurrentTasks: 3, memberAllowBash: false, dailyTokenBudget: null })
  assert.equal(resetBudget.dailyTokenBudget, null)

  // 3. Role-based tool permissions
  const adminPolicy = resolveTenantExecutionPolicy(root, 'default', 'admin')
  const memberPolicy = resolveTenantExecutionPolicy(root, 'alice', 'member')
  assert.equal(adminPolicy.allowDesktopControl, true)
  assert.equal(adminPolicy.allowHostBrowserCdp, true)
  assert.equal(memberPolicy.allowDesktopControl, false)
  assert.equal(memberPolicy.allowHostBrowserCdp, false)
  assert.equal(memberPolicy.allowHeadlessBrowser, true)
  assert.equal(memberPolicy.allowBash, false)
  assert.equal(memberPolicy.maxConcurrentTasks, 3)

  assert.equal(isToolAllowedForTenant('desktop_click', adminPolicy).allowed, true)
  assert.equal(isToolAllowedForTenant('desktop_click', memberPolicy).allowed, false)
  assert.equal(isToolAllowedForTenant('bash', memberPolicy).allowed, false)
  assert.equal(isToolAllowedForTenant('browser_open_tab', memberPolicy).allowed, true)

  writeMultiTenantPolicy(root, { memberAllowHeadlessBrowser: false })
  const memberNoBrowser = resolveTenantExecutionPolicy(root, 'alice', 'member')
  assert.equal(isToolAllowedForTenant('browser_open_tab', memberNoBrowser).allowed, false)

  // 4. Workspace path & symlink escape defense
  const ws = join(root, 'accounts', 'alice', 'workspaces', 'default-workspace')
  mkdirSync(ws, { recursive: true })
  const outsideFile = join(root, 'host-secret.txt')
  writeFileSync(outsideFile, 'secret', 'utf8')
  const insideFile = join(ws, 'notes.md')
  writeFileSync(insideFile, 'hello', 'utf8')
  const escapeLink = join(ws, 'escape-link.txt')
  symlinkSync(outsideFile, escapeLink)

  assert.equal(checkToolArgsForTenant('read', { path: 'notes.md' }, memberPolicy, ws).allowed, true)
  assert.equal(checkToolArgsForTenant('read', { path: '../../../host-secret.txt' }, memberPolicy, ws).allowed, false)
  assert.equal(checkToolArgsForTenant('read', { file_path: outsideFile }, memberPolicy, ws).allowed, false)
  assert.equal(checkToolArgsForTenant('read', { path: 'escape-link.txt' }, memberPolicy, ws).allowed, false)
  assert.throws(() => assertPathInsideWorkspace(memberPolicy.workspaceRoot, '/etc/passwd', ws))

  // 5. Subprocess environment filtering
  const rawEnv = {
    PATH: process.env.PATH,
    HOME: '/tmp/home',
    DSH_HOME: root,
    DEEPSEEK_API_KEY: 'sk-secret',
    OPENAI_API_KEY: 'sk-openai',
    MY_CUSTOM_TOKEN: 'tok-123',
    APP_SECRET: 'sec-456',
    SAFE_VAR: 'visible',
  }
  const memberEnv = buildSafeSubprocessEnv(rawEnv, 'member')
  assert.equal(memberEnv.SAFE_VAR, 'visible')
  assert.equal(memberEnv.DSH_HOME, undefined)
  assert.equal(memberEnv.DEEPSEEK_API_KEY, undefined)
  assert.equal(memberEnv.OPENAI_API_KEY, undefined)
  assert.equal(memberEnv.MY_CUSTOM_TOKEN, undefined)
  assert.equal(memberEnv.APP_SECRET, undefined)
  const adminEnv = buildSafeSubprocessEnv(rawEnv, 'admin')
  assert.equal(adminEnv.DEEPSEEK_API_KEY, 'sk-secret')

  // 6. LocalCommandExecutor L2 env sanitization in real subprocess
  const executor = new LocalCommandExecutor()
  const execRes = await executor.execute({
    command: process.execPath,
    args: ['-e', 'process.stdout.write(JSON.stringify({ safe: process.env.SAFE_VAR, key: process.env.DEEPSEEK_API_KEY ?? null, home: process.env.DSH_HOME ?? null }))'],
    cwd: ws,
    env: rawEnv,
    role: 'member',
    timeoutMs: 5000,
  })
  assert.equal(execRes.exitCode, 0)
  assert.deepEqual(JSON.parse(execRes.stdout), { safe: 'visible', key: null, home: null })

  // 7. Per-member concurrency cap (default 3)
  assert.deepEqual(selectTasksWithinConcurrencyLimit(['t1', 't2', 't3', 't4', 't5'], 0, 3), ['t1', 't2', 't3'])
  assert.deepEqual(selectTasksWithinConcurrencyLimit(['t1', 't2', 't3'], 2, 3), ['t1'])
  assert.deepEqual(selectTasksWithinConcurrencyLimit(['t1', 't2'], 3, 3), [])
})

test('Gateway Admin Accounts & Multi-Tenant Policy APIs E2E', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ds-dot-admin-api-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  await initializeProductState(root)
  await setDefaultPassword(root, 'admin-pass-1234')

  const workers = new RunWorkers(async () => 0)
  const origLog = console.log
  const urls = []
  console.log = (...args) => {
    const line = args.join(' ')
    const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(line)
    if (m) urls.push(`http://127.0.0.1:${m[1]}`)
  }
  try {
    const service = await startGateway(workers, root, 0, initializeProductState, emptyHistory, noopAttachments, 0)
    t.after(() => service.close())
  } finally {
    console.log = origLog
  }
  const [localUrl, proxyUrl] = urls
  assert.ok(localUrl && proxyUrl)

  // Authenticate as admin via local grant
  const grant = issueLocalGrant(root)
  const adminLoginRes = await fetch(`${localUrl}/api/v1/login/local`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${grant}` },
  })
  assert.equal(adminLoginRes.status, 200)
  const adminToken = (await adminLoginRes.json()).access_token

  // 1. Admin GET/PUT /api/v1/settings/multi-tenant
  const policyGet = await fetch(`${localUrl}/api/v1/settings/multi-tenant`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  assert.equal(policyGet.status, 200)
  assert.equal((await policyGet.json()).memberMaxConcurrentTasks, 3)

  const policyPut = await fetch(`${localUrl}/api/v1/settings/multi-tenant`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ memberMaxConcurrentTasks: 4, memberAllowBash: false }),
  })
  assert.equal(policyPut.status, 200)
  assert.equal((await policyPut.json()).memberMaxConcurrentTasks, 4)

  // 2. Admin creates member 'alice'
  const createRes = await fetch(`${localUrl}/api/v1/admin/accounts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', display_name: 'Alice Chen', password: 'alice-password-1' }),
  })
  assert.equal(createRes.status, 201)
  const alice = await createRes.json()
  assert.equal(alice.username, 'alice')
  assert.equal(alice.role, 'member')
  assert.equal(alice.status, 'active')

  // Duplicate username -> 409
  const dupRes = await fetch(`${localUrl}/api/v1/admin/accounts`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-password-2' }),
  })
  assert.equal(dupRes.status, 409)

  // 3. Member 'alice' logs in on proxy listener
  const aliceLogin = await fetch(`${proxyUrl}/api/v1/login/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-password-1', device_label: 'Alice iPhone' }),
  })
  assert.equal(aliceLogin.status, 200)
  const aliceAuth = await aliceLogin.json()

  // Member /api/v1/me reports role === 'member'
  const aliceMe = await fetch(`${proxyUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${aliceAuth.access_token}` },
  })
  assert.equal(aliceMe.status, 200)
  assert.equal((await aliceMe.json()).role, 'member')

  // 4. Member is forbidden (403) from admin endpoints & global policy
  for (const forbiddenPath of [
    '/api/v1/admin/accounts',
    '/api/v1/settings/multi-tenant',
    '/api/v1/settings/providers',
    '/api/v1/settings/desktop-control',
  ]) {
    const res = await fetch(`${proxyUrl}${forbiddenPath}`, {
      headers: { Authorization: `Bearer ${aliceAuth.access_token}` },
    })
    assert.equal(res.status, 403, `Expected 403 for member on ${forbiddenPath}`)
  }

  // 5. Admin lists accounts & sees alice with 1 active session
  const listRes = await fetch(`${localUrl}/api/v1/admin/accounts`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  assert.equal(listRes.status, 200)
  const listBody = await listRes.json()
  assert.equal(listBody.multi_account_enabled, true)
  const listedAlice = listBody.items.find(i => i.id === alice.id)
  assert.equal(listedAlice.active_sessions, 1)

  // 6. Admin lists & revokes alice's device session
  const sessRes = await fetch(`${localUrl}/api/v1/admin/accounts/${alice.id}/sessions`, {
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  assert.equal(sessRes.status, 200)
  const sessBody = await sessRes.json()
  assert.equal(sessBody.items.length, 1)
  assert.equal(sessBody.items[0].label, 'Alice iPhone')

  const revokeRes = await fetch(`${localUrl}/api/v1/admin/accounts/${alice.id}/sessions/${sessBody.items[0].device_id}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${adminToken}` },
  })
  assert.equal(revokeRes.status, 200)

  const afterRevoke = await fetch(`${proxyUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${aliceAuth.access_token}` },
  })
  assert.equal(afterRevoke.status, 401)

  // 7. Admin resets alice's password
  const resetRes = await fetch(`${localUrl}/api/v1/admin/accounts/${alice.id}/password`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'alice-new-password-9' }),
  })
  assert.equal(resetRes.status, 200)

  const oldPassLogin = await fetch(`${proxyUrl}/api/v1/login/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-password-1' }),
  })
  assert.equal(oldPassLogin.status, 401)

  const newPassLogin = await fetch(`${proxyUrl}/api/v1/login/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-new-password-9' }),
  })
  assert.equal(newPassLogin.status, 200)
  const aliceAuth2 = await newPassLogin.json()

  // 8. Admin cannot disable admin account
  const disableAdmin = await fetch(`${localUrl}/api/v1/admin/accounts/default`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'disabled' }),
  })
  assert.equal(disableAdmin.status, 400)

  // 9. Admin disables alice -> immediately revokes her session
  const disableAlice = await fetch(`${localUrl}/api/v1/admin/accounts/${alice.id}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'disabled' }),
  })
  assert.equal(disableAlice.status, 200)
  assert.equal((await disableAlice.json()).status, 'disabled')

  const disabledMe = await fetch(`${proxyUrl}/api/v1/me`, {
    headers: { Authorization: `Bearer ${aliceAuth2.access_token}` },
  })
  assert.equal(disabledMe.status, 401)

  // 10. Admin re-enables alice -> can log in again
  const enableAlice = await fetch(`${localUrl}/api/v1/admin/accounts/${alice.id}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'active' }),
  })
  assert.equal(enableAlice.status, 200)
  const relogin = await fetch(`${proxyUrl}/api/v1/login/password`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: 'alice-new-password-9' }),
  })
  assert.equal(relogin.status, 200)
})
