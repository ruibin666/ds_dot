import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdtemp, appendFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { initializeProductState } from '../lib/product-home.js'

const cli = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))

test('Gateway SSE streams ready, typing, and outbox events, and serves profile API', { timeout: 45000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dot-realtime-'))
  const model = await startMockLlmServer({
    sequence: ['tool_call_success'],
    repeatLast: true,
    toolName: 'send_message',
    toolArguments: JSON.stringify({ messages: ['第一条气泡', '第二条气泡'], done: true }),
  })
  const env = {
    ...process.env,
    DSH_HOME: home,
    DS_DOT_IMMEDIATE_RESPONSE: '1',
    DEEPSEEK_BASE_URL: model.baseURL,
    DEEPSEEK_API_KEY: 'test',
    DSH_TELEMETRY_DISABLED: '1',
  }
  const command = args => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 30000 })
  await initializeProductState(home)
  await appendFile(join(home, 'cordis.patch.yml'), '\n- id: session-title-llm\n  disabled: true\n')

  const server = spawn(process.execPath, [cli, 'gateway', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  const streamController = new AbortController()
  t.after(async () => {
    streamController.abort()
    if (server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit')
      server.kill('SIGKILL')
      await exit
    }
    await model.close()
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

  // 1. Verify profile GET/PUT API
  const p0 = await (await fetch(base + '/api/v1/profile', { headers })).json()
  assert.equal(p0.name, 'Dot')
  assert.equal(p0.customInstructions, '')
  const p1 = await (await fetch(base + '/api/v1/profile', {
    method: 'PUT',
    headers,
    body: JSON.stringify({ customInstructions: '回复尽量简短，先给结论。' }),
  })).json()
  assert.equal(p1.customInstructions, '回复尽量简短，先给结论。')

  // 2. Verify typing snapshot endpoint
  const t0 = await (await fetch(base + '/api/v1/chat/typing', { headers })).json()
  assert.equal(t0.active, false)

  // 3. Subscribe to SSE stream and verify ready + outbox push
  const sseRes = await fetch(base + '/api/v1/events/stream', {
    headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
    signal: streamController.signal,
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  const received = []
  let buf = ''
  let eventName = 'message'
  let dataLines = []
  const gotReady = Promise.withResolvers()
  const gotOutbox = Promise.withResolvers()

  void (async () => {
    try {
      while (true) {
        const next = await reader.read()
        if (next.done) break
        buf += decoder.decode(next.value, { stream: true })
        let idx
        while ((idx = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, idx).replace(/\r$/, '')
          buf = buf.slice(idx + 1)
          if (!line) {
            if (dataLines.length) {
              const payload = JSON.parse(dataLines.join('\n'))
              received.push({ event: eventName, payload })
              if (eventName === 'ready') gotReady.resolve(payload)
              if (eventName === 'outbox') gotOutbox.resolve(payload)
            }
            eventName = 'message'
            dataLines = []
          } else if (line.startsWith('event:')) {
            eventName = line.slice(6).trim()
          } else if (line.startsWith('data:')) {
            dataLines.push(line.slice(5).trimStart())
          }
        }
      }
    } catch { /* aborted on cleanup */ }
  })()

  const ready = await gotReady.promise
  assert.equal(ready.typing.active, false)

  // Send a chat message and verify SSE pushes the multi-bubble outbox group
  const sendRes = await fetch(base + '/api/v1/chat/messages', {
    method: 'POST',
    headers: { ...headers, 'x-ds-dot-format': 'grouped' },
    body: JSON.stringify({ text: '你好', client_message_id: 'sse-test-1' }),
  })
  assert.equal(sendRes.status, 200)

  const outboxEvent = await gotOutbox.promise
  assert.equal(outboxEvent.items.length, 2)
  assert.equal(outboxEvent.items[0].parts[0].text, '第一条气泡')
  assert.equal(outboxEvent.items[1].parts[0].text, '第二条气泡')
  streamController.abort()
})
