import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

const bin = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))
const execFileAsync = promisify(execFile)

async function runCli(args, env, stdinText) {
  if (stdinText === undefined) {
    return execFileAsync(process.execPath, [bin, ...args], { env })
  }
  const child = spawn(process.execPath, [bin, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })
  child.stdin.end(stdinText)
  const [code] = await once(child, 'exit')
  if (code !== 0) {
    throw Object.assign(new Error(`CLI exited with ${code}: ${stderr}`), { code, stdout, stderr })
  }
  return { stdout, stderr }
}

async function startProxyGateway(t, env) {
  const child = spawn(process.execPath, [bin, 'gateway', '--port', '0', '--proxy', '0'], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', chunk => { stderr += chunk })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit')
      child.kill()
      await exited
    }
  })
  let localEndpoint
  let proxyEndpoint
  const lines = createInterface({ input: child.stdout })
  for await (const line of lines) {
    if (line.startsWith('ds-dot gateway: ')) {
      localEndpoint = new URL(line.slice('ds-dot gateway: '.length))
    } else if (line.startsWith('ds-dot gateway proxy: ')) {
      proxyEndpoint = new URL(line.slice('ds-dot gateway proxy: '.length))
      return { localEndpoint, proxyEndpoint }
    }
  }
  throw new Error('Gateway failed to start: ' + stderr)
}

test('account create, list, passwd, disable/enable, and sessions CLI end-to-end', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-dot-cli-ops-'))
  const env = { ...process.env, DSH_HOME: root }
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  // Set admin password
  await runCli(['account', 'passwd'], env, 'admin-pass-1\n')

  // Create member account bob
  const createdRaw = await runCli(['account', 'create', 'bob', '--name', 'Bob Chen', '--json'], env, 'bob-pass-1\n')
  const created = JSON.parse(createdRaw.stdout)
  assert.equal(created.username, 'bob')
  assert.equal(created.display_name, 'Bob Chen')
  assert.equal(created.role, 'member')
  assert.equal(created.status, 'active')
  assert.ok(created.bot_id)

  // Verify account directory provisioning
  assert.equal(existsSync(join(root, 'accounts', created.id, 'bots', created.bot_id)), true)
  assert.equal(existsSync(join(root, 'accounts', created.id, 'workspaces')), true)
  assert.equal(existsSync(join(root, 'accounts', created.id, 'proactive.json')), true)
  assert.equal(existsSync(join(root, 'accounts', created.id, 'inbox')), true)

  // List accounts
  const listRaw = await runCli(['account', 'list', '--json'], env)
  const listed = JSON.parse(listRaw.stdout)
  assert.equal(listed.multi_account_enabled, true)
  assert.equal(listed.items.length, 2)
  assert.equal(listed.items[0].username, 'admin')
  assert.equal(listed.items[0].role, 'admin')
  assert.equal(listed.items[1].username, 'bob')
  assert.equal(listed.items[1].role, 'member')

  // Start Gateway with proxy and login as bob
  const { proxyEndpoint } = await startProxyGateway(t, env)
  const loginBob = async (password) => {
    const res = await fetch(new URL('/api/v1/login/password', proxyEndpoint), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'bob', password, device_label: 'CLI Test' }),
    })
    return { status: res.status, body: await res.json() }
  }

  const s1 = await loginBob('bob-pass-1')
  assert.equal(s1.status, 200)
  assert.equal((await fetch(new URL('/api/v1/me', proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + s1.body.access_token },
  })).status, 200)

  // List sessions via CLI and revoke by device_id
  const sessList = JSON.parse((await runCli(['account', 'sessions', 'bob', '--json'], env)).stdout)
  assert.equal(sessList.items.length, 1)
  assert.equal(sessList.items[0].device_id, s1.body.device_id)
  assert.equal(sessList.items[0].label, 'CLI Test')

  await runCli(['account', 'sessions', 'bob', '--revoke', s1.body.device_id], env)
  assert.equal((await fetch(new URL('/api/v1/me', proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + s1.body.access_token },
  })).status, 401)

  // Login again, then change password -> old session revoked, new password works
  const s2 = await loginBob('bob-pass-1')
  assert.equal(s2.status, 200)
  await runCli(['account', 'passwd', 'bob'], env, 'bob-pass-2\n')
  assert.equal((await fetch(new URL('/api/v1/me', proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + s2.body.access_token },
  })).status, 401)
  assert.equal((await loginBob('bob-pass-1')).status, 401)
  const s3 = await loginBob('bob-pass-2')
  assert.equal(s3.status, 200)

  // Cannot disable admin
  await assert.rejects(() => runCli(['account', 'disable', 'admin'], env))

  // Disable bob -> active session immediately revoked & login blocked; re-enable restores login
  await runCli(['account', 'disable', 'bob'], env)
  assert.equal((await fetch(new URL('/api/v1/me', proxyEndpoint), {
    headers: { Authorization: 'Bearer ' + s3.body.access_token },
  })).status, 401)
  assert.equal((await loginBob('bob-pass-2')).status, 401)

  await runCli(['account', 'enable', 'bob'], env)
  assert.equal((await loginBob('bob-pass-2')).status, 200)
})

test('status and doctor CLI reflect stopped vs running states', async t => {
  const root = await mkdtemp(join(tmpdir(), 'ds-dot-cli-status-'))
  const env = { ...process.env, DSH_HOME: root }
  t.after(async () => { await rm(root, { recursive: true, force: true }) })

  // Before password / gateway
  const statusStopped = JSON.parse((await runCli(['status', '--json'], env)).stdout)
  assert.equal(statusStopped.gateway.state, 'stopped')
  const doctorBefore = JSON.parse((await runCli(['doctor', '--json'], env)).stdout)
  assert.equal(doctorBefore.ok, true)
  assert.equal(doctorBefore.checks.find(c => c.id === 'node_runtime')?.status, 'ok')

  // Set admin password and start gateway with proxy
  await runCli(['account', 'passwd'], env, 'admin-pass-1\n')
  const doctorAfterPwd = JSON.parse((await runCli(['doctor', '--json'], env)).stdout)
  assert.equal(doctorAfterPwd.checks.find(c => c.id === 'admin_password')?.status, 'ok')

  const { localEndpoint, proxyEndpoint } = await startProxyGateway(t, env)
  const statusRunning = JSON.parse((await runCli(['status', '--json'], env)).stdout)
  assert.equal(statusRunning.gateway.state, 'running')
  assert.equal(statusRunning.gateway.live, true)
  assert.equal(statusRunning.gateway.ready, true)
  assert.equal(statusRunning.gateway.local_origin, localEndpoint.origin)
  assert.equal(statusRunning.gateway.proxy_origin, proxyEndpoint.origin)
  assert.equal(statusRunning.identity.admin_has_password, true)
})
