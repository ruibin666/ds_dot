import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdtemp, appendFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { detectHighRiskToolCall } from '../../core/lib/index.js'
import { initializeProductState } from '../lib/product-home.js'

const cli = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))
// Minimal valid 1x1 transparent PNG
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
)

test('High-risk bash detector flags destructive commands and allows safe ones', () => {
  assert.ok(detectHighRiskToolCall('bash', { command: 'rm -rf /tmp/demo' }))
  assert.ok(detectHighRiskToolCall('bash', { command: 'sudo ls' }))
  assert.ok(detectHighRiskToolCall('bash', { command: 'git reset --hard HEAD~1' }))
  assert.equal(detectHighRiskToolCall('bash', { command: 'ls -la' }), null)
  assert.equal(detectHighRiskToolCall('read', { file_path: 'README.md' }), null)
})

test('Bot avatar upload and end-to-end permission approval SSE + decision flow', { timeout: 60000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dot-perm-avatar-'))
  const servers = []

  const proxy = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const wire = JSON.parse(body.toString('utf8'))
      const wireText = JSON.stringify(wire.messages)
      let mockOptions
      if (wireText.includes('Permission denied by user')) {
        mockOptions = {
          sequence: ['tool_call_success'],
          toolName: 'send_message',
          toolArguments: JSON.stringify({ messages: ['明白，你已拒绝执行删除命令，我什么都没有删。'], done: true }),
        }
      } else {
        mockOptions = {
          sequence: ['tool_call_success'],
          toolName: 'bash',
          toolArguments: JSON.stringify({ command: 'rm -rf /tmp/nonexistent-dot-approval-test', description: '删除临时目录' }),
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
  const streamController = new AbortController()
  t.after(async () => {
    streamController.abort()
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

  // 1. Upload Bot avatar via Gateway and verify GET + /api/v1/me
  const uploadRes = await fetch(base + `/api/v1/bots/${botId}/avatar`, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'image/png' },
    body: TINY_PNG,
  })
  assert.equal(uploadRes.status, 200)
  const uploadedProfile = await uploadRes.json()
  assert.match(uploadedProfile.avatarUrl, /^data:image\/png;base64,/)

  const avatarBin = await fetch(base + `/api/v1/bots/${botId}/avatar`, {
    headers: { authorization: 'Bearer ' + token },
  })
  assert.equal(avatarBin.status, 200)
  assert.equal(avatarBin.headers.get('content-type'), 'image/png')
  assert.deepEqual(Buffer.from(await avatarBin.arrayBuffer()), TINY_PNG)

  const me = await (await fetch(base + '/api/v1/me', { headers })).json()
  assert.match(me.bot.avatar_url, /^data:image\/png;base64,/)

  // 2. Subscribe to SSE approvals stream
  const sseRes = await fetch(base + '/api/v1/events/stream', {
    headers: { authorization: 'Bearer ' + token, accept: 'text/event-stream' },
    signal: streamController.signal,
  })
  assert.equal(sseRes.status, 200)
  const reader = sseRes.body.getReader()
  const decoder = new TextDecoder()
  const gotApproval = Promise.withResolvers()
  let buf = ''
  let eventName = 'message'
  let dataLines = []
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
              if (eventName === 'approvals' && Array.isArray(payload.items) && payload.items.length) {
                gotApproval.resolve(payload.items[0])
              }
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
    } catch { /* aborted */ }
  })()

  // 3. Trigger high-risk bash command, receive SSE approval request, and deny it
  const chatPromise = fetch(base + '/api/v1/chat/messages', {
    method: 'POST',
    headers: { ...headers, 'x-ds-dot-format': 'grouped' },
    body: JSON.stringify({ text: '帮我清理一下临时目录', client_message_id: 'approval-test-1' }),
  })

  const pendingApproval = await gotApproval.promise
  assert.equal(pendingApproval.tool_name, 'bash')
  assert.match(pendingApproval.detail, /rm -rf/)

  const decideRes = await fetch(base + `/api/v1/approvals/${pendingApproval.id}/decision`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ decision: 'denied', note: '不要删除' }),
  })
  assert.equal(decideRes.status, 200)

  const chatRes = await chatPromise
  assert.equal(chatRes.status, 200)
  const chatBody = await chatRes.json()
  assert.equal(chatBody.output_group.items[0].parts[0].text, '明白，你已拒绝执行删除命令，我什么都没有删。')
  streamController.abort()
})
