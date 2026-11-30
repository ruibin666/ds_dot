#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const runtimeEntry = join(repoRoot, 'app', 'mobile', 'runtime', 'dsh-cli', 'bin', 'ds-dot')

if (!existsSync(runtimeEntry)) {
  console.error('[mobile-kernel-smoke] Missing staged runtime. Run scripts/build-mobile-kernel.mjs first.')
  process.exit(1)
}

const tempHome = mkdtempSync(join(tmpdir(), 'dsh-mobile-kernel-smoke-'))
const discoveryFile = join(tempHome, 'runtime', 'gateway.json')
const logs = []

const child = spawn(process.execPath, ['--jitless', runtimeEntry, 'gateway', '--port', '0'], {
  env: {
    ...process.env,
    DSH_HOME: tempHome,
    DS_DOT_RUNTIME: 'android-nodemobile',
    DS_DOT_PROFILE: 'core-local',
    DS_DOT_WORKER_MODE: 'worker_threads',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})

child.stdout.on('data', chunk => logs.push(String(chunk)))
child.stderr.on('data', chunk => logs.push(String(chunk)))

async function waitForDiscovery(timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Gateway exited early (${child.exitCode}):\n${logs.join('')}`)
    }
    if (existsSync(discoveryFile)) {
      try {
        const parsed = JSON.parse(readFileSync(discoveryFile, 'utf8'))
        if (parsed.port && parsed.local_token) return parsed
      } catch {
        // File may still be flushing
      }
    }
    await delay(100)
  }
  throw new Error(`Timed out waiting for gateway.json:\n${logs.join('')}`)
}

try {
  const discovery = await waitForDiscovery()
  const baseUrl = `http://127.0.0.1:${discovery.port}`
  const headers = { Authorization: `Bearer ${discovery.local_token}` }

  const liveRes = await fetch(`${baseUrl}/health/live`)
  assert.equal(liveRes.status, 200)
  assert.deepEqual(await liveRes.json(), { status: 'live' })

  const readyRes = await fetch(`${baseUrl}/health/ready`)
  assert.equal(readyRes.status, 200)
  assert.deepEqual(await readyRes.json(), { status: 'ready' })

  const capRes = await fetch(`${baseUrl}/api/v1/capabilities`, { headers })
  assert.equal(capRes.status, 200)
  const cap = await capRes.json()
  assert.equal(cap.runtime, 'android-nodemobile')
  assert.equal(cap.profile, 'core-local')
  assert.equal(cap.shell, 'sandbox')
  assert.equal(cap.browser, 'webview')
  assert.equal(cap.desktop.enabled, false)
  assert.equal(cap.concurrency.mode, 'worker_threads')
  assert.equal(cap.concurrency.max_background_runs, 2)

  const meRes = await fetch(`${baseUrl}/api/v1/me`, { headers })
  assert.equal(meRes.status, 200)
  const me = await meRes.json()
  assert.equal(me.role, 'admin')
  assert.ok(me.bot?.id)

  console.log(`[mobile-kernel-smoke] PASS (--jitless + worker_threads, port=${discovery.port}, kernel=${cap.kernel_version})`)
} finally {
  if (child.exitCode === null) {
    child.kill('SIGTERM')
    await Promise.race([
      new Promise(resolveExit => child.once('exit', resolveExit)),
      delay(3000),
    ])
    if (child.exitCode === null) child.kill('SIGKILL')
  }
  rmSync(tempHome, { recursive: true, force: true })
}
