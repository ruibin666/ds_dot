import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { existsSync } from 'node:fs'
import { mkdtemp, appendFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { evaluateProactiveGate, DEFAULT_ACCOUNT_PROACTIVE } from '../packages/personal-agent/lib/proactive/account-proactive.js'
import { initializeProductState } from '../lib/product-home.js'
import { EventInbox } from '../lib/event-inbox.js'

const cli = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))

test('Proactive gate enforces 23:00-07:00 quiet hours, daily quota, and high-priority bypass', () => {
  assert.equal(DEFAULT_ACCOUNT_PROACTIVE.enabled, true)
  assert.equal(DEFAULT_ACCOUNT_PROACTIVE.quietHours.start, '23:00')
  assert.equal(DEFAULT_ACCOUNT_PROACTIVE.quietHours.end, '07:00')

  const quietNow = new Date('2026-11-24T16:30:00Z') // 00:30 Asia/Shanghai (inside 23:00-07:00)
  const morningNow = new Date('2026-11-24T23:30:00Z') // 07:30 Asia/Shanghai (outside 23:00-07:00)

  assert.equal(evaluateProactiveGate(DEFAULT_ACCOUNT_PROACTIVE, 0, 'normal', quietNow).allowed, false)
  assert.equal(evaluateProactiveGate(DEFAULT_ACCOUNT_PROACTIVE, 0, 'high', quietNow).allowed, true)
  assert.equal(evaluateProactiveGate(DEFAULT_ACCOUNT_PROACTIVE, 0, 'normal', morningNow).allowed, true)
  assert.equal(evaluateProactiveGate(DEFAULT_ACCOUNT_PROACTIVE, 5, 'normal', morningNow).allowed, false)
  assert.equal(evaluateProactiveGate({ ...DEFAULT_ACCOUNT_PROACTIVE, enabled: false }, 0, 'high', morningNow).allowed, false)
})

test('Bot-level profile isolation and end-to-end proactive tracking loop through Inbox and Outbox', { timeout: 60000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dot-proactive-'))
  const servers = []
  const proactiveRequests = []

  const proxy = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const wire = JSON.parse(body.toString('utf8'))
      const textPayload = JSON.stringify(wire.messages)
      let mockOptions
      if (textPayload.includes('proactive_check')) {
        proactiveRequests.push(wire)
        mockOptions = {
          sequence: ['tool_call_success'],
          toolName: 'send_message',
          toolArguments: JSON.stringify({ messages: ['主动提醒：你让我盯的发布动态刚刚更新了。'], done: true }),
        }
      } else {
        mockOptions = {
          sequence: ['tool_call_success'],
          toolName: 'send_message',
          toolArguments: JSON.stringify({ messages: ['收到，我已经记下来了。'], done: true }),
        }
      }
      const model = await startMockLlmServer(mockOptions)
      servers.push(model)
      const upstream = await fetch(new URL(req.url, model.baseURL), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      const bytes = Buffer.from(await upstream.arrayBuffer())
      res.writeHead(upstream.status, { 'content-type': upstream.headers.get('content-type') || 'application/json' })
      res.end(bytes)
    } catch {
      res.destroy()
    }
  })
  proxy.listen(0, '127.0.0.1')
  await once(proxy, 'listening')

  const env = {
    ...process.env,
    DSH_HOME: home,
    DS_DOT_IMMEDIATE_RESPONSE: '1',
    DEEPSEEK_BASE_URL: 'http://127.0.0.1:' + proxy.address().port,
    DEEPSEEK_API_KEY: 'test',
    DSH_TELEMETRY_DISABLED: '1',
  }
  const command = args => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 30000 })
  const owner = await initializeProductState(home)
  await appendFile(join(home, 'cordis.patch.yml'), '\n- id: session-title-llm\n  disabled: true\n')

  const server = spawn(process.execPath, [cli, 'gateway', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit')
      server.kill('SIGKILL')
      await exit
    }
    proxy.closeAllConnections()
    proxy.close()
    proxy.unref()
    await Promise.all(servers.map(m => m.close()))
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })

  let base
  const rl = createInterface({ input: server.stdout })
  for await (const line of rl) {
    if (line.startsWith('ds-dot gateway: ')) {
      base = line.split(' ').at(-1)
      break
    }
  }
  rl.close()
  server.stdout.resume()

  const grant = (await command(['gateway', 'login'])).stdout.trim()
  const token = (await (await fetch(base + '/api/v1/login/local', { method: 'POST', headers: { authorization: 'Bearer ' + grant } })).json()).access_token
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' }
  const botId = basename(owner.botDirectory)

  // 1. Verify account-level proactive.json and Bot-scoped profile.json isolation
  assert.ok(existsSync(join(owner.accountDirectory, 'proactive.json')), 'Account proactive.json should be initialized')
  const proactivePut = await fetch(base + '/api/v1/account/proactive', {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      enabled: true,
      maxDailyProactive: 5,
      quietHours: { enabled: false, start: '23:00', end: '07:00', timeZone: 'Asia/Shanghai' },
    }),
  })
  assert.equal(proactivePut.status, 200)

  const putRes = await fetch(base + `/api/v1/bots/${botId}/profile`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({
      name: 'Dot Pro',
      description: '我的个人研究助手',
      customInstructions: '总是保持极简风格。',
    }),
  })
  assert.equal(putRes.status, 200)
  assert.ok(existsSync(join(owner.botDirectory, 'profile.json')), 'Profile must be persisted under bot directory')

  const meRes = await (await fetch(base + '/api/v1/me', { headers })).json()
  assert.equal(meRes.bot.display_name, 'Dot Pro')

  const forbidden = await fetch(base + '/api/v1/bots/other-bot/profile', { headers })
  assert.equal(forbidden.status, 403)

  // 2. Establish main conversation context
  const chatRes = await fetch(base + '/api/v1/chat/messages', {
    method: 'POST',
    headers: { ...headers, 'x-ds-dot-format': 'grouped' },
    body: JSON.stringify({ text: '帮我持续关注一下新品发布动态', client_message_id: 'proactive-seed-1' }),
  })
  assert.equal(chatRes.status, 200)

  // 3. Create an immediately due tracking item via Gateway API
  const createTrack = await fetch(base + '/api/v1/tracking', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      title: '新品发布动态',
      context: '用户关心新品发布时间与核心变化',
      priority: 'normal',
      next_check_at: new Date(Date.now() - 1000).toISOString(),
    }),
  })
  assert.equal(createTrack.status, 201)
  const tracked = await createTrack.json()

  // 4. Wait for Gateway tick -> scanProactive -> Inbox proactive.check -> Pipeline 2 -> Outbox
  let history
  for (let i = 0; i < 60; i++) {
    history = await (await fetch(base + '/api/v1/chat/messages', { headers })).json()
    if (history.messages.filter(message => message.text.trim()).at(-1)?.text === '主动提醒：你让我盯的发布动态刚刚更新了。') break
    await delay(150)
  }
  assert.equal(history.messages.filter(message => message.text.trim()).at(-1)?.text, '主动提醒：你让我盯的发布动态刚刚更新了。')
  assert.equal(proactiveRequests.length, 1)
  // Verify Pipeline 2 received bot custom instructions AND main conversation context
  assert.match(proactiveRequests[0].system, /总是保持极简风格/)
  assert.match(JSON.stringify(proactiveRequests[0].messages), /帮我持续关注一下新品发布动态/)

  // 5. Verify tracking item notify_count incremented
  using inbox = new EventInbox(owner)
  const updatedItem = inbox.tracking.get(tracked.id)
  assert.equal(updatedItem.notify_count, 1)
  assert.ok(updatedItem.last_notified_at)
})
