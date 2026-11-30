import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  callPhoneDesktopBridge,
  capturePhoneDesktopScreenshot,
  readPhoneDesktopBridge,
} from '../../dsh-cli/packages/phone-control/lib/tools.js'

test('DSH CLI phone-desktop plugin reads runtime/phone-desktop.json and invokes loopback bridge with Bearer auth', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pa-phone-desktop-plugin-'))
  const runtimeDir = join(root, 'runtime')
  mkdirSync(runtimeDir, { recursive: true })
  const token = 'secret-bridge-token-123'
  const calls = []

  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: 'unauthenticated' }))
      return
    }
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null
    calls.push({ method: req.method, url: req.url, body })

    if (req.url === '/status') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ display_active: true, display_id: 4, width: 720, height: 1560 }))
      return
    }
    if (req.url === '/tap') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
      return
    }
    if (req.url === '/screenshot') {
      res.writeHead(200, { 'content-type': 'image/jpeg' })
      res.end(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))
      return
    }
    res.writeHead(404).end()
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    writeFileSync(join(runtimeDir, 'phone-desktop.json'), JSON.stringify({ port, token }))

    const discovery = readPhoneDesktopBridge(root)
    assert.deepEqual(discovery, { port, token })

    const status = await callPhoneDesktopBridge('GET', '/status', undefined, root)
    assert.equal(status.display_active, true)
    assert.equal(status.display_id, 4)

    const tap = await callPhoneDesktopBridge('POST', '/tap', { x: 360, y: 780 }, root)
    assert.equal(tap.ok, true)

    const jpeg = await capturePhoneDesktopScreenshot(root)
    assert.equal(jpeg[0], 0xff)
    assert.equal(jpeg[1], 0xd8)

    assert.equal(calls.length, 3)
    assert.deepEqual(calls[1].body, { x: 360, y: 780 })
  } finally {
    server.close()
    rmSync(root, { recursive: true, force: true })
  }
})
