import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { registerPhoneDesktop, capturePhoneDesktopScreenshot } from '../packages/phone-control/lib/tools.js'
import { toolNames } from '../packages/phone-control/lib/index.js'

test('a stopped phone desktop can be queried and started through admitted Agent tools', async t => {
  const home = await mkdtemp(join(tmpdir(), 'phone-desktop-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const priorHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => { if (priorHome === undefined) delete process.env.DSH_HOME; else process.env.DSH_HOME = priorHome })
  let active = false
  const calls = []
  const server = createServer((req, res) => {
    calls.push(req.method + ' ' + req.url)
    assert.equal(req.headers.authorization, 'Bearer test-only')
    res.setHeader('content-type', 'application/json')
    if (req.url === '/start') { active = true; res.end(JSON.stringify({ ok: true, displayId: 3 })); return }
    if (req.url === '/screenshot') {
      res.writeHead(503); res.end(JSON.stringify({ error: 'display_not_ready' })); return
    }
    res.end(JSON.stringify({ paired: true, display_active: active }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  await mkdir(join(home, 'runtime'))
  await writeFile(join(home, 'runtime/phone-desktop.json'), JSON.stringify({ port: server.address().port, token: 'test-only' }))
  const tools = new Map()
  registerPhoneDesktop({ get: () => undefined, tools: { register: tool => tools.set(tool.name, tool) } })
  assert.ok(toolNames.includes('phone_desktop_start'))
  assert.equal(JSON.parse(await tools.get('phone_desktop_status').execute({}, {})).display_active, false)
  assert.equal(JSON.parse(await tools.get('phone_desktop_start').execute({}, {})).ok, true)
  assert.equal(JSON.parse(await tools.get('phone_desktop_status').execute({}, {})).display_active, true)
  assert.deepEqual(calls, ['GET /status', 'POST /start', 'GET /status'])
  await assert.rejects(capturePhoneDesktopScreenshot(home), /display_not_ready.*phone_desktop_start/)
})
