import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'

const bin = fileURLToPath(new URL('../../dsh-cli/bin/ds-dot', import.meta.url))
const loginPath = '/api/v1/login/local'
const mePath = '/api/v1/me'

async function instance(t, withProxy = false) {
  const root = await mkdtemp(join(tmpdir(), 'ds-dot-gateway-'))
  const env = { ...process.env, DSH_HOME: root }
  const password = randomBytes(24).toString('base64url')
  if (withProxy) {
    const setter = spawn(process.execPath, [bin, 'account', 'set-password'], { env, stdio: ['pipe', 'ignore', 'inherit'] })
    const exit = once(setter, 'exit')
    setter.stdin.end(password + '\n')
    assert.equal((await exit)[0], 0)
  }
  let child
  let endpoint
  let proxyEndpoint
  let stderr = ''

  async function stop() {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  }
  t.after(async () => { await stop(); await rm(root, { recursive: true, force: true }) })

  async function start(clockOffsetMs = 0) {
    // Advance only this test process's clock so the real TTL checks can run immediately.
    const flags = clockOffsetMs ? ['--import', 'data:text/javascript,' + encodeURIComponent(
      'const now = Date.now; Date.now = () => now() + ' + clockOffsetMs,
    )] : []
    const args = [...flags, bin, 'gateway', '--port', endpoint?.port ?? '0']
    if (withProxy) args.push('--proxy', proxyEndpoint?.port ?? '0')
    child = spawn(process.execPath, args, {
      env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => { stderr += chunk })
    const lines = createInterface({ input: child.stdout })
    for await (const line of lines) {
      if (line.startsWith('ds-dot gateway: ')) {
        endpoint = new URL(line.slice('ds-dot gateway: '.length))
        if (!withProxy) return
      } else if (line.startsWith('ds-dot gateway proxy: ')) {
        proxyEndpoint = new URL(line.slice('ds-dot gateway proxy: '.length))
        return
      }
    }
    throw new Error('Gateway stopped before startup: ' + stderr)
  }

  async function grant() {
    const { stdout } = await promisify(execFile)(process.execPath, [bin, 'gateway', 'login'], { env })
    return stdout.trim()
  }

  async function request(path, { method = 'GET', token } = {}) {
    const res = await fetch(new URL(path, endpoint), { method, headers: token ? { Authorization: 'Bearer ' + token } : {} })
    const body = await res.json()
    assert.equal(res.headers.get('content-type'), 'application/json')
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const id = res.headers.get('x-request-id')
    assert.ok(id)
    if (res.status === 503 && new URL(path, endpoint).pathname === '/health/ready' && body.queue) {
      const { last_success_at, failures, consecutive_failures } = body.queue
      assert.ok(last_success_at === null || (Number.isFinite(last_success_at) && last_success_at <= Date.now()))
      assert.ok(Number.isInteger(failures) && failures >= 0)
      assert.ok(Number.isInteger(consecutive_failures) && consecutive_failures >= 0 && consecutive_failures <= failures)
      assert.deepEqual(body, { status: 'not_ready', queue: { ready: false, last_success_at, failures, consecutive_failures } })
    } else if (!res.ok) {
      const codes = { 401: 'unauthenticated', 404: 'not_found', 405: 'method_not_allowed', 500: 'internal_error', 503: 'not_ready' }
      assert.deepEqual(body, { error: { code: codes[res.status] }, request_id: id })
    }
    if (process.env.DS_DOT_SHOW_ACCEPTANCE) {
      const safe = body.access_token ? { ...body, access_token: '<redacted>' } : body
      console.log(method, path, res.status, JSON.stringify(safe))
    }
    return { status: res.status, body, allow: res.headers.get('allow') }
  }

  await start()
  return { root, env, endpoint, proxyEndpoint, password, logs: () => stderr, stop, start, grant, request, login: token => request(loginPath, { method: 'POST', token }) }
}

test('HTTP contract for all four Gateway endpoints', async t => {
  const a = await instance(t)
  for (const [path, allowed] of [['/health/live', 'GET'], ['/health/ready', 'GET'], [loginPath, 'POST'], [mePath, 'GET']]) {
    const result = await a.request(path, { method: allowed === 'GET' ? 'POST' : 'GET' })
    assert.equal(result.status, 405)
    assert.equal(result.allow, allowed)
  }
  assert.equal((await a.request('/unknown')).status, 404)
  for (const state of ['live', 'ready']) {
    const result = await a.request('/health/' + state + '?probe=1')
    assert.equal(result.status, 200)
    if (state === 'ready') {
      const { last_success_at, ...queue } = result.body.queue
      assert.equal(typeof last_success_at, 'number')
      assert.ok(last_success_at > 0 && last_success_at <= Date.now())
      assert.deepEqual(result.body, { status: state, queue: { ...queue, last_success_at } })
      assert.deepEqual(queue, { ready: true, failures: 0, consecutive_failures: 0 })
    } else {
      assert.deepEqual(result.body, { status: state })
    }
  }
  assert.equal((await a.login()).status, 401)
})

test('local login, concurrent redemption, instance isolation and restart', async t => {
  const a = await instance(t)
  const b = await instance(t)
  assert.equal((await a.request(mePath)).status, 401)
  const grant = await a.grant()
  assert.equal((await a.request(mePath, { token: grant })).status, 401)
  assert.equal((await b.login(grant)).status, 401)
  const attempts = await Promise.all(Array.from({ length: 4 }, () => a.login(grant)))
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 401, 401, 401])
  const login = attempts.find(r => r.status === 200).body
  assert.equal(login.expires_in, 7200)
  assert.equal(login.refresh_expires_in, 2592000)
  assert.equal(login.token_type, 'Bearer')
  assert.ok(typeof login.refresh_token === 'string' && login.refresh_token.length === 43)
  assert.ok(typeof login.device_id === 'string' && login.device_id.length > 0)
  const token = login.access_token
  const me = await a.request(mePath, { token })
  assert.equal(me.status, 200)
  assert.equal(me.body.account_id, 'default')
  assert.equal(me.body.username, 'admin')
  assert.ok(me.body.instance_id)
  assert.equal((await b.request(mePath, { token })).status, 401)
  const bLogin = await b.login(await b.grant())
  assert.equal(bLogin.status, 200)
  const bMe = await b.request(mePath, { token: bLogin.body.access_token })
  assert.equal(bMe.status, 200)
  assert.notEqual(bMe.body.instance_id, me.body.instance_id)
  await a.stop()
  await a.start()
  assert.equal((await a.request('/health/ready')).status, 200)
  assert.deepEqual(await a.request(mePath, { token }), me)
  assert.equal((await a.login(grant)).status, 401)
})

test('expired one-time grant and expired access token', async t => {
  const a = await instance(t)
  const login = await a.login(await a.grant())
  assert.equal(login.status, 200)
  const token = login.body.access_token
  const pending = await a.grant()
  await a.stop()
  await a.start(61_000)
  assert.equal((await a.login(pending)).status, 401)
  assert.equal((await a.request(mePath, { token })).status, 200)
  await a.stop()
  await a.start(7_201_000)
  assert.equal((await a.request(mePath, { token })).status, 401)
})

test('startup diagnostics and live/ready during identity failure and recovery', { timeout: 15000 }, async t => {
  const a = await instance(t)
  async function failedStart(port, code) {
    await assert.rejects(promisify(execFile)(process.execPath, [bin, 'gateway', '--port', port], { env: a.env }), err => {
      assert.equal(err.code, 1)
      assert.equal(err.stdout, '')
      const entry = JSON.parse(err.stderr)
      assert.equal(entry.event, 'gateway.startup_failed')
      assert.equal(entry.code, code)
      if (code === 'EADDRINUSE') assert.ok(entry.message.includes('127.0.0.1:' + port))
      if (process.env.DS_DOT_SHOW_ACCEPTANCE) console.log('CLI exit 1', err.stderr.trim())
      return true
    })
  }
  await failedStart(a.endpoint.port, 'EADDRINUSE')
  assert.equal((await a.request('/health/live')).status, 200)
  assert.equal((await a.request('/health/ready')).status, 200)
  const file = join(a.root, 'identity', 'identity.sqlite3')
  await rename(file, file + '.saved')
  assert.equal((await a.request('/health/live')).status, 200)
  const failed = await a.request('/health/ready?probe=private-marker', { token: 'private-marker' })
  assert.equal(failed.status, 503)
  await writeFile(file, 'invalid sqlite fixture', { flag: 'wx', mode: 0o600 })
  await failedStart('0', 'ERR_SQLITE_ERROR')
  await rename(file + '.saved', file)
  // Identity recovers immediately; queue health recovers on the next 500 ms scan.
  let recovered
  for (let attempt = 0; attempt < 50; attempt++) {
    recovered = await a.request('/health/ready')
    if (recovered.status === 200) break
    assert.equal(recovered.status, 503)
    await delay(100)
  }
  assert.equal(recovered.status, 200)
  assert.equal(recovered.body.queue.ready, true)
  assert.equal(recovered.body.queue.consecutive_failures, 0)

  // Exercise the unexpected-error path with a test-only transaction failure.
  const grant = await a.grant()
  const db = new DatabaseSync(file)
  try {
    db.exec("CREATE TRIGGER refuse_insert BEFORE INSERT ON devices BEGIN SELECT RAISE(ABORT, 'private-marker'); END")
  } finally { db.close() }
  const internal = await a.login(grant)
  assert.equal(internal.status, 500)
  await a.stop()
  const logs = a.logs()
  assert.ok(!logs.includes('private-marker') && !logs.includes(grant))
  const entries = logs.trim().split('\n').map(line => JSON.parse(line))
  assert.ok(entries.some(e => e.request_id === failed.body.request_id && e.event === 'gateway.identity_unavailable' && e.reason === 'SQLITE_CANTOPEN'))
  assert.ok(entries.some(e => e.request_id === internal.body.request_id && e.event === 'gateway.internal_error'))
  if (process.env.DS_DOT_SHOW_ACCEPTANCE) console.log(logs.trim())
})

test('me follows the session owner when the default login account changes', async t => {
  const a = await instance(t)
  const login = await a.login(await a.grant())
  assert.equal(login.status, 200)
  const token = login.body.access_token
  const original = await a.request(mePath, { token })
  assert.equal(original.status, 200)
  assert.equal(original.body.account_id, 'default')
  const pendingGrant = await a.grant()

  // Change only this temporary instance's default to distinguish login selection
  // from session ownership. Both tokens go through the real CLI login flow.
  const db = new DatabaseSync(join(a.root, 'identity', 'identity.sqlite3'))
  try {
    assert.equal(db.prepare('SELECT multi_account_enabled FROM instance').get().multi_account_enabled, 0)
    db.exec(`BEGIN;
      INSERT INTO accounts (id, username, display_name, avatar_url, status)
      VALUES ('second', 'second', 'Second', 'https://example.invalid/second.png', 'active');
      UPDATE bots SET avatar_url='https://example.invalid/dot.png' WHERE account_id='second';
      UPDATE instance SET admin_id = 'second';
      COMMIT;`)
    assert.equal((await a.login(pendingGrant)).status, 401)
    const secondLogin = await a.login(await a.grant())
    assert.equal(secondLogin.status, 200)
    const second = await a.request(mePath, { token: secondLogin.body.access_token })
    assert.equal(second.status, 200)
    assert.deepEqual(original.body, { instance_id: original.body.instance_id, account_id: 'default', username: 'admin',
      display_name: 'admin', avatar_url: null, role: 'admin', bot: { id: original.body.bot.id, display_name: '', avatar_url: null } })
    assert.notEqual(original.body.bot.id, second.body.bot.id)
    assert.deepEqual(second.body, { instance_id: original.body.instance_id, account_id: 'second', username: 'second',
      display_name: 'Second', avatar_url: 'https://example.invalid/second.png', role: 'admin', bot: { id: second.body.bot.id, display_name: '', avatar_url: 'https://example.invalid/dot.png' } })
    const originalAfterSwitch = { ...original, body: { ...original.body, role: 'member' } }
    assert.deepEqual(await a.request(mePath, { token }), originalAfterSwitch)
    await a.stop()
    await a.start()
    assert.deepEqual(await a.request(mePath, { token }), originalAfterSwitch)
    assert.deepEqual(await a.request(mePath, { token: secondLogin.body.access_token }), second)
    db.exec("UPDATE accounts SET status='disabled' WHERE id='default'")
    assert.equal((await a.request(mePath, { token })).status, 401)
    db.exec("UPDATE auth_sessions SET revoked_at=issued_at WHERE device_id IN (SELECT id FROM devices WHERE account_id='second')")
    assert.equal((await a.request(mePath, { token: secondLogin.body.access_token })).status, 401)
  } finally { db.close() }
})

test('proxy listener cannot redeem local grants', async t => {
  const a = await instance(t, true)
  const grant = await a.grant()
  const rejected = await a.request(new URL(loginPath, a.proxyEndpoint), { method: 'POST', token: grant })
  assert.equal(rejected.status, 404)
  assert.equal((await a.login(grant)).status, 200)
  assert.equal((await a.login(grant)).status, 401)
})

test('password login, listener scope, restart and rate limiting', async t => {
  const a = await instance(t, true)
  const login = async password => fetch(new URL('/api/v1/login/password', a.proxyEndpoint), {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  })
  const success = await login(a.password)
  assert.equal(success.status, 200)
  const remote = (await success.json()).access_token
  assert.equal((await login('wrong')).status, 401)
  const local = await a.login(await a.grant())
  assert.equal((await a.request(mePath, { token: local.body.access_token })).status, 200)
  const me = new URL(mePath, a.proxyEndpoint)
  assert.equal((await a.request(me, { token: local.body.access_token })).status, 401)
  const before = await a.request(me, { token: remote })
  assert.equal(before.status, 200)
  assert.deepEqual(before.body, (await a.request(mePath, { token: local.body.access_token })).body)
  assert.equal((await a.request(mePath, { token: remote })).status, 401)
  await a.stop()
  await a.start()
  assert.deepEqual(await a.request(me, { token: remote }), before)
  for (let i = 0; i < 5; i++) assert.equal((await login('wrong')).status, 401)
  assert.equal((await login('wrong')).status, 429)
  assert.ok(!a.logs().includes(a.password) && !a.logs().includes(remote))
})



test('proxy startup without a password releases both listeners', async t => {
  const a = await instance(t)
  const b = await instance(t)
  const ports = [a.endpoint.port, b.endpoint.port]
  await Promise.all([a.stop(), b.stop()])
  await assert.rejects(promisify(execFile)(process.execPath,
    [bin, 'gateway', '--port', ports[0], '--proxy', ports[1]], { env: a.env }), error => {
    assert.equal(error.code, 1)
    assert.equal(JSON.parse(error.stderr).code, 'PASSWORD_REQUIRED')
    assert.equal(error.stdout, '')
    return true
  })
  await Promise.all([a.start(), b.start()])
  for (const instance of [a, b]) assert.equal((await instance.request('/health/ready')).status, 200)
})

test('refresh token rotation, replay detection, logout, sessions, and proxy health', async t => {
  const a = await instance(t, true)
  const live = await fetch(new URL('/health/live', a.proxyEndpoint))
  assert.equal(live.status, 200)
  assert.deepEqual(await live.json(), { status: 'live' })

  const loginRes = await fetch(new URL('/api/v1/login/password', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: a.password, device_label: 'MacBook Pro' }),
  })
  assert.equal(loginRes.status, 200)
  const first = await loginRes.json()
  assert.equal(first.expires_in, 7200)
  assert.equal(first.refresh_expires_in, 2592000)
  assert.ok(first.refresh_token && first.device_id)

  const me1 = await fetch(new URL(mePath, a.proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + first.access_token },
  })
  assert.equal(me1.status, 200)
  const me1Body = await me1.json()
  assert.equal(me1Body.role, 'admin')
  assert.equal('device_id' in me1Body, false)

  // Rotate refresh token
  const refreshRes = await fetch(new URL('/api/v1/auth/refresh', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: first.refresh_token }),
  })
  assert.equal(refreshRes.status, 200)
  const rotated = await refreshRes.json()
  assert.equal(rotated.device_id, first.device_id)
  assert.notEqual(rotated.access_token, first.access_token)
  assert.notEqual(rotated.refresh_token, first.refresh_token)

  // Old access token is immediately revoked; new access token works
  assert.equal((await fetch(new URL(mePath, a.proxyEndpoint), { headers: { Authorization: 'Bearer ' + first.access_token } })).status, 401)
  assert.equal((await fetch(new URL(mePath, a.proxyEndpoint), { headers: { Authorization: 'Bearer ' + rotated.access_token } })).status, 200)

  // Replaying the old refresh token triggers token_reused and revokes the entire device
  const replayRes = await fetch(new URL('/api/v1/auth/refresh', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: first.refresh_token }),
  })
  assert.equal(replayRes.status, 401)
  assert.equal((await replayRes.json()).error.code, 'token_reused')
  assert.equal((await fetch(new URL(mePath, a.proxyEndpoint), { headers: { Authorization: 'Bearer ' + rotated.access_token } })).status, 401)
  assert.equal((await fetch(new URL('/api/v1/auth/refresh', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: rotated.refresh_token }),
  })).status, 401)

  // Session listing, remote device revocation, and logout
  const s1 = await (await fetch(new URL('/api/v1/login/password', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: a.password, device_label: 'Device One' }),
  })).json()
  const s2 = await (await fetch(new URL('/api/v1/login/password', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: a.password, device_label: 'Device Two' }),
  })).json()

  const listRes = await fetch(new URL('/api/v1/auth/sessions', a.proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + s2.access_token },
  })
  assert.equal(listRes.status, 200)
  const { items } = await listRes.json()
  assert.equal(items.length, 2)
  assert.equal(items.find(i => i.device_id === s2.device_id)?.current, true)
  assert.equal(items.find(i => i.device_id === s1.device_id)?.label, 'Device One')

  const revokeRes = await fetch(new URL(`/api/v1/auth/sessions/${s1.device_id}`, a.proxyEndpoint), {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + s2.access_token },
  })
  assert.equal(revokeRes.status, 200)
  assert.equal((await fetch(new URL(mePath, a.proxyEndpoint), { headers: { Authorization: 'Bearer ' + s1.access_token } })).status, 401)
  assert.equal((await fetch(new URL(mePath, a.proxyEndpoint), { headers: { Authorization: 'Bearer ' + s2.access_token } })).status, 200)

  const logoutRes = await fetch(new URL('/api/v1/auth/logout', a.proxyEndpoint), {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + s2.access_token },
  })
  assert.equal(logoutRes.status, 200)
  assert.equal((await fetch(new URL(mePath, a.proxyEndpoint), { headers: { Authorization: 'Bearer ' + s2.access_token } })).status, 401)
})

test('refresh token respects listener scope isolation', async t => {
  const a = await instance(t, true)
  const localLogin = await a.login(await a.grant())
  assert.equal(localLogin.status, 200)
  const proxyLogin = await (await fetch(new URL('/api/v1/login/password', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: a.password }),
  })).json()

  // Cross-listener refresh must fail
  assert.equal((await fetch(new URL('/api/v1/auth/refresh', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: localLogin.body.refresh_token }),
  })).status, 401)
  assert.equal((await fetch(new URL('/api/v1/auth/refresh', a.endpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: proxyLogin.refresh_token }),
  })).status, 401)

  // Same-listener refresh succeeds
  assert.equal((await fetch(new URL('/api/v1/auth/refresh', a.endpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: localLogin.body.refresh_token }),
  })).status, 200)
  assert.equal((await fetch(new URL('/api/v1/auth/refresh', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: proxyLogin.refresh_token }),
  })).status, 200)
})

test('multi-account member role isolation and admin-only settings guard', async t => {
  const a = await instance(t, true)
  const { hashPassword } = await import('../lib/password.js')
  const memberPassword = randomBytes(18).toString('base64url')
  const memberHash = await hashPassword(memberPassword)
  const db = new DatabaseSync(join(a.root, 'identity', 'identity.sqlite3'))
  try {
    db.exec('UPDATE instance SET multi_account_enabled = 1 WHERE singleton = 1')
    db.prepare(`
      INSERT INTO accounts (id, username, display_name, password_hash, status)
      VALUES ('alice', 'alice', 'Alice', ?, 'active')
    `).run(memberHash)
  } finally { db.close() }

  const adminSession = await (await fetch(new URL('/api/v1/login/password', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: a.password }),
  })).json()
  const aliceSession = await (await fetch(new URL('/api/v1/login/password', a.proxyEndpoint), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'alice', password: memberPassword }),
  })).json()

  const aliceMe = await (await fetch(new URL(mePath, a.proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + aliceSession.access_token },
  })).json()
  assert.equal(aliceMe.account_id, 'alice')
  assert.equal(aliceMe.role, 'member')

  // Member is blocked (403) from instance-wide settings
  for (const [method, route] of [
    ['GET', '/api/v1/settings/providers'],
    ['PUT', '/api/v1/settings/providers/deepseek'],
    ['GET', '/api/v1/settings/desktop-control'],
    ['PUT', '/api/v1/settings/desktop-control'],
  ]) {
    const res = await fetch(new URL(route, a.proxyEndpoint), {
      method,
      headers: {
        Authorization: 'Bearer ' + aliceSession.access_token,
        ...(method === 'PUT' ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(method === 'PUT' ? { body: JSON.stringify({}) } : {}),
    })
    assert.equal(res.status, 403, `Expected 403 for member ${method} ${route}`)
    assert.equal((await res.json()).error.code, 'forbidden')
  }

  // Member cannot revoke admin's device
  const crossRevoke = await fetch(new URL(`/api/v1/auth/sessions/${adminSession.device_id}`, a.proxyEndpoint), {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + aliceSession.access_token },
  })
  assert.equal(crossRevoke.status, 404)

  // Admin can still access instance-wide settings over proxy
  assert.equal((await fetch(new URL('/api/v1/settings/providers', a.proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + adminSession.access_token },
  })).status, 200)
  assert.equal((await fetch(new URL('/api/v1/settings/desktop-control', a.proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + adminSession.access_token },
  })).status, 200)
})
