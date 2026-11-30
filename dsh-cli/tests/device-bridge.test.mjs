import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { toolNames } from '../packages/device-bridge/lib/index.js'
import { buildForegroundSystemPrompt } from '../packages/personal-agent/src/prompts/foreground.ts'
import {
  deviceBridgePlugin,
  LocalHttpDeviceTransport,
  registerDeviceBridge,
} from '../packages/device-bridge/src/tools.ts'

test('device-bridge plugin registers all platform-neutral tools in foreground allowlist and prompt', () => {
  for (const name of deviceBridgePlugin.toolNames) {
    assert.ok(toolNames.includes(name), `missing ${name} in plugin declaration`)
  }
  const prev = process.env.DS_DOT_RUNTIME
  process.env.DS_DOT_RUNTIME = 'android-proot'
  try {
    const prompt = buildForegroundSystemPrompt({
      hasProgressNotice: false,
      hasMemory: false,
      nativeTools: new Set(toolNames),
      isScheduled: false,
    })
    assert.match(prompt, /device_capabilities/)
    assert.match(prompt, /device_share_inbox/)
    assert.match(prompt, /device_recent_media/)
  } finally {
    if (prev === undefined) delete process.env.DS_DOT_RUNTIME
    else process.env.DS_DOT_RUNTIME = prev
  }
})

test('device-bridge plugin talks to local HTTP bridge with Bearer auth and handles all 8 cross-platform actions', async () => {
  const dshHome = mkdtempSync(join(tmpdir(), 'device-bridge-test-'))
  const runtimeDir = join(dshHome, 'runtime')
  mkdirSync(runtimeDir, { recursive: true })
  const token = 'test-device-token'
  const rpcCalls = []

  const server = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${token}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ ok: false, error: 'unauthenticated' }))
      return
    }
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      const payload = JSON.parse(body || '{}')
      rpcCalls.push(payload)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      if (payload.action === 'capabilities') {
        res.end(JSON.stringify({ ok: true, platform: 'android', capabilities: { clipboard: { supported: true, permission: 'granted' } } }))
      } else if (payload.action === 'clipboard_read') {
        res.end(JSON.stringify({ ok: true, text: 'hello from phone', has_text: true }))
      } else if (payload.action === 'recent_media_list') {
        res.end(JSON.stringify({ ok: true, count: 1, items: [{ id: '42', name: 'Screenshot_1.png' }] }))
      } else {
        res.end(JSON.stringify({ ok: true, echo: payload }))
      }
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  writeFileSync(join(runtimeDir, 'device-bridge.json'), JSON.stringify({ version: 1, platform: 'android', port, token }))

  const tools = new Map()
  const fakeCtx = {
    get: () => undefined,
    tools: {
      register(tool) {
        tools.set(tool.name, tool)
        return () => {}
      },
    },
  }

  try {
    registerDeviceBridge(fakeCtx, new LocalHttpDeviceTransport(dshHome))
    assert.equal(tools.size, 15)

    const caps = JSON.parse(await tools.get('device_capabilities').execute({}, {}))
    assert.equal(caps.platform, 'android')

    const clip = JSON.parse(await tools.get('device_clipboard_read').execute({}, {}))
    assert.equal(clip.text, 'hello from phone')

    await tools.get('device_clipboard_write').execute({ text: 'copied by dot' }, {})
    await tools.get('device_share_inbox').execute({ clear: true }, {})
    await tools.get('device_calendar_create').execute({ title: 'Standup', start_iso: '2026-11-28T09:00:00+08:00' }, {})
    const media = JSON.parse(await tools.get('device_recent_media').execute({ screenshots_only: true }, {}))
    assert.equal(media.count, 1)
    await tools.get('device_contacts_search').execute({ query: 'Alice' }, {})
    await tools.get('device_location').execute({ geocode: true }, {})
    await tools.get('device_notify').execute({ title: 'Done', body: 'Report ready' }, {})
    await tools.get('device_speak').execute({ text: '你好', rate: 1.1 }, {})
    await tools.get('device_alarm_set').execute({ mode: 'alarm', hour: 7, minute: 30, message: '起床' }, {})
    await tools.get('device_alarm_set').execute({ mode: 'timer', duration_seconds: 900, message: '关火' }, {})
    await tools.get('device_notifications_list').execute({ query: '微信', limit: 10 }, {})
    await tools.get('device_sms_list').execute({ query: '快递', limit: 5 }, {})
    await tools.get('device_usage_stats').execute({ days: 3, limit: 10 }, {})

    assert.ok(rpcCalls.some(c => c.action === 'clipboard_write' && c.params.text === 'copied by dot'))
    assert.ok(rpcCalls.some(c => c.action === 'calendar_create' && c.params.title === 'Standup'))
    assert.ok(rpcCalls.some(c => c.action === 'contacts_search' && c.params.query === 'Alice'))
    assert.ok(rpcCalls.some(c => c.action === 'location_get' && c.params.geocode === true))
    assert.ok(rpcCalls.some(c => c.action === 'notify_send' && c.params.body === 'Report ready'))
    assert.ok(rpcCalls.some(c => c.action === 'tts_speak' && c.params.text === '你好'))
    assert.ok(rpcCalls.some(c => c.action === 'alarm_set' && c.params.mode === 'alarm' && c.params.hour === 7))
    assert.ok(rpcCalls.some(c => c.action === 'alarm_set' && c.params.mode === 'timer' && c.params.duration_seconds === 900))
    assert.ok(rpcCalls.some(c => c.action === 'notifications_list' && c.params.query === '微信'))
    assert.ok(rpcCalls.some(c => c.action === 'sms_list' && c.params.query === '快递'))
    assert.ok(rpcCalls.some(c => c.action === 'usage_stats' && c.params.days === 3))
  } finally {
    server.close()
  }
})
