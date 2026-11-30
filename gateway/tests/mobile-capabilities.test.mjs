import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { RunWorkers, resolveWorkerExecutionMode } from '../../core/lib/worker-lock.js'
import { readGatewayCapabilities } from '../lib/capabilities.js'

test('resolveWorkerExecutionMode defaults to process and recognizes worker_threads', () => {
  assert.equal(resolveWorkerExecutionMode({}), 'process')
  assert.equal(resolveWorkerExecutionMode({ DS_DOT_WORKER_MODE: 'worker_threads' }), 'worker_threads')
  assert.equal(resolveWorkerExecutionMode({ DS_DOT_WORKER_MODE: 'WORKER_THREADS' }), 'worker_threads')
  assert.equal(resolveWorkerExecutionMode({ DS_DOT_WORKER_MODE: 'invalid' }), 'process')
})

test('readGatewayCapabilities derives sensible defaults and honors overrides', () => {
  const desktop = readGatewayCapabilities('process', {})
  assert.equal(desktop.runtime, 'desktop')
  assert.equal(desktop.profile, 'full')
  assert.equal(desktop.shell, 'full')
  assert.equal(desktop.browser, 'chromium')
  assert.deepEqual(desktop.desktop, { enabled: false })
  assert.deepEqual(desktop.concurrency, { mode: 'process', max_background_runs: 4 })

  const coreLocal = readGatewayCapabilities('worker_threads', {
    DS_DOT_RUNTIME: 'android-nodemobile',
  })
  assert.equal(coreLocal.profile, 'core-local')
  assert.equal(coreLocal.shell, 'sandbox')
  assert.equal(coreLocal.browser, 'webview')
  assert.deepEqual(coreLocal.concurrency, { mode: 'worker_threads', max_background_runs: 2 })

  const xfce = readGatewayCapabilities('process', {
    DS_DOT_RUNTIME: 'android-proot',
    DS_DOT_PROFILE: 'xfce-desktop',
    DS_DOT_DESKTOP_ENABLED: '1',
    DS_DOT_DESKTOP_RESOLUTION: '1440x900',
    DS_DOT_MAX_BACKGROUND_RUNS: '3',
  })
  assert.deepEqual(xfce.desktop, {
    enabled: true,
    vnc_ws_path: '/api/v1/desktop/vnc',
    resolution: '1440x900',
  })
  assert.equal(xfce.concurrency.max_background_runs, 3)
})

test('RunWorkers executes a worker script in worker_threads mode with matching argv and DSH_HOME', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-worker-threads-'))
  try {
    const outFile = join(dir, 'result.json')
    const scriptFile = join(dir, 'echo-worker.mjs')
    writeFileSync(
      scriptFile,
      `import { writeFileSync } from 'node:fs'
writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  dshHome: process.env.DSH_HOME,
}))
`,
    )
    const workers = new RunWorkers(pathToFileURL(scriptFile), { mode: 'worker_threads' })
    const code = await workers.waitForRun(dir, 'acc-1', 'bot-1', 'run-1', false)
    assert.equal(code, 0)
    const result = JSON.parse(readFileSync(outFile, 'utf8'))
    assert.deepEqual(result, {
      argv: ['acc-1', 'bot-1', 'run-1'],
      dshHome: dir,
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
