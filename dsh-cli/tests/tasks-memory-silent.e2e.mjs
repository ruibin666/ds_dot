import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdtemp, appendFile, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { openCoreDatabase } from '../../core/lib/index.js'
import { initCalendarSchema } from '../../calendar/lib/index.js'
import { EventInbox } from '../../gateway/lib/event-inbox.js'
import { initializeProductState } from '../lib/product-home.js'

const cli = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))

test('Gateway Bot memory PUT/GET, tracking DELETE, and task detail + user cancel APIs', { timeout: 45000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dot-phase42-api-'))
  const env = {
    ...process.env,
    DSH_HOME: home,
    DS_DOT_IMMEDIATE_RESPONSE: '1',
    DEEPSEEK_API_KEY: 'test',
    DSH_TELEMETRY_DISABLED: '1',
  }
  const command = args => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 20000 })
  const owner = await initializeProductState(home)
  await appendFile(join(home, 'cordis.patch.yml'), '\n- id: session-title-llm\n  disabled: true\n')

  const server = spawn(process.execPath, [cli, 'gateway', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(async () => {
    if (server.exitCode === null && server.signalCode === null) {
      const exit = once(server, 'exit')
      server.kill('SIGKILL')
      await exit
    }
    await rm(home, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 })
  })

  const lines = createInterface({ input: server.stdout })
  let origin
  for await (const line of lines) {
    const match = /ds-dot gateway: (http:\/\/127\.0\.0\.1:\d+)/.exec(line)
    if (match) {
      origin = match[1]
      break
    }
  }
  lines.close()
  server.stdout.resume()
  assert.ok(origin, 'gateway started')

  const { stdout: grant } = await command(['gateway', 'login'])
  const loginRes = await fetch(origin + '/api/v1/login/local', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + grant.trim() },
  })
  assert.equal(loginRes.status, 200)
  const { access_token: token } = await loginRes.json()
  const authHeaders = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }

  // 1. Bot Memory GET -> PUT -> GET
  const mem1 = await (await fetch(origin + '/api/v1/memory', { headers: { Authorization: 'Bearer ' + token } })).json()
  assert.equal(mem1.content, '')
  assert.equal(mem1.limit, 2200)

  const saveMemRes = await fetch(origin + '/api/v1/memory', {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({ content: '- 偏好简洁回复\n- 关注 INTC 价格' }),
  })
  assert.equal(saveMemRes.status, 200)
  const mem2 = await saveMemRes.json()
  assert.equal(mem2.content, '- 偏好简洁回复\n- 关注 INTC 价格')
  assert.equal(mem2.state, 'populated')

  // Over-limit memory rejected with 400
  const overRes = await fetch(origin + '/api/v1/memory', {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({ content: 'x'.repeat(2300) }),
  })
  assert.equal(overRes.status, 400)

  // 2. Tracking POST -> PATCH -> DELETE
  const createTrk = await fetch(origin + '/api/v1/tracking', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ title: '跟进 INTC', context: '跌破 50 提醒我', priority: 'high' }),
  })
  assert.equal(createTrk.status, 201)
  const trk = await createTrk.json()

  const pauseTrk = await fetch(`${origin}/api/v1/tracking/${trk.id}`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ status: 'paused' }),
  })
  assert.equal(pauseTrk.status, 200)
  assert.equal((await pauseTrk.json()).status, 'paused')

  const delTrk = await fetch(`${origin}/api/v1/tracking/${trk.id}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(delTrk.status, 200)
  assert.equal((await delTrk.json()).deleted, true)

  // 3. Seed an active background task, inspect detail, then cancel via Gateway API
  const taskId = randomUUID()
  const execRunId = randomUUID()
  const botId = basename(owner.botDirectory)
  {
    const now = new Date().toISOString()
    using db = openCoreDatabase(owner.accountDirectory, initCalendarSchema)
    db.prepare("INSERT INTO runs(id, bot_id, status, claimed_at) VALUES(?, ?, 'completed', ?)").run(taskId, botId, now)
    db.prepare("INSERT INTO runs(id, bot_id, task_id, status, claimed_at) VALUES(?, ?, ?, 'running', ?)").run(execRunId, botId, taskId, now)
    db.prepare("INSERT INTO task_state VALUES(?, ?, ?, 'running', 1, ?, ?, ?, ?)").run(
      taskId,
      botId,
      '长耗时调研任务',
      execRunId,
      '正在检索资料',
      '汇总报告',
      now,
    )
  }

  const detailRes = await fetch(`${origin}/api/v1/inbox/tasks/${taskId}`, {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(detailRes.status, 200)
  const detail = await detailRes.json()
  assert.equal(detail.task_id, taskId)

  const cancelRes = await fetch(`${origin}/api/v1/inbox/tasks/${taskId}/cancel`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({ reason: '测试手动取消' }),
  })
  assert.equal(cancelRes.status, 200)
  const cancelled = await cancelRes.json()
  assert.equal(cancelled.cancelled, true)
  assert.equal(cancelled.status, 'failed')

  // 4. Library files API: list, read content, block path traversal, and delete workspace file
  const wsDir = join(owner.accountDirectory, 'workspaces', 'default-workspace', 'reports')
  await mkdir(wsDir, { recursive: true })
  await writeFile(join(wsDir, 'summary.md'), '# Research Summary\nHello Dot Library!', 'utf8')

  const libListRes = await fetch(origin + '/api/v1/library/files', {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(libListRes.status, 200)
  const libList = await libListRes.json()
  const report = libList.items.find(i => i.relative_path === 'reports/summary.md')
  assert.ok(report, 'workspace file should appear in library list')
  assert.equal(report.kind, 'document')

  const contentRes = await fetch(origin + '/api/v1/library/files/content?path=' + encodeURIComponent('reports/summary.md'), {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(contentRes.status, 200)
  assert.equal(await contentRes.text(), '# Research Summary\nHello Dot Library!')

  const traversalRes = await fetch(origin + '/api/v1/library/files/content?path=' + encodeURIComponent('../proactive.json'), {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(traversalRes.status, 404)

  const delFileRes = await fetch(origin + '/api/v1/library/files?path=' + encodeURIComponent('reports/summary.md'), {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(delFileRes.status, 200)
  assert.equal((await delFileRes.json()).deleted, true)
})

test('Scheduled/proactive check plain-text draft stays strictly silent and never leaks to Outbox', { timeout: 45000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dot-silent-leak-'))
  const servers = []

  const proxy = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      // Simulate LLM outputting plain text "(例行检查，无异常，未打扰)" WITHOUT calling send_message
      const model = await startMockLlmServer({
        sequence: ['success'],
        successText: '(例行检查，无异常，未打扰)',
      })
      servers.push(model)
      const upstream = await fetch(new URL(req.url, model.baseURL), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      })
      const bytes = Buffer.from(await upstream.arrayBuffer())
      res.writeHead(upstream.status, {
        'content-type': upstream.headers.get('content-type') || 'application/json',
        connection: 'close',
      })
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
  const command = args => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 20000 })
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

  const lines = createInterface({ input: server.stdout })
  let origin
  for await (const line of lines) {
    const match = /ds-dot gateway: (http:\/\/127\.0\.0\.1:\d+)/.exec(line)
    if (match) {
      origin = match[1]
      break
    }
  }
  lines.close()
  server.stdout.resume()

  const { stdout: grant } = await command(['gateway', 'login'])
  const { access_token: token } = await (
    await fetch(origin + '/api/v1/login/local', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + grant.trim() },
    })
  ).json()
  const authHeaders = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }

  // Disable quiet hours for test determinism, then create a due tracking item so BotQueue.tick() triggers proactive.check
  await fetch(origin + '/api/v1/account/proactive', {
    method: 'PUT',
    headers: authHeaders,
    body: JSON.stringify({
      enabled: true,
      maxDailyProactive: 5,
      quietHours: { enabled: false, start: '23:00', end: '07:00', timeZone: 'Asia/Shanghai' },
    }),
  })
  const createTrk = await fetch(origin + '/api/v1/tracking', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      title: '监控 INTC',
      context: '跌破 50 才提醒',
      priority: 'high',
      next_check_at: new Date(Date.now() - 60_000).toISOString(),
    }),
  })
  assert.equal(createTrk.status, 201)

  // Wait for the proactive.check run to settle silently
  let completed = false
  for (let i = 0; i < 60; i++) {
    using inbox = new EventInbox(owner)
    const ev = inbox.list().find(e => e.type === 'proactive.check')
    if (ev) {
      const rec = inbox.receipt(ev.id)
      if (rec?.output_decision === 'silent') {
        completed = true
        break
      }
    }
    await new Promise(r => setTimeout(r, 250))
  }
  assert.equal(completed, true, 'proactive check run should finish with output_decision=silent')

  // Verify zero assistant messages were published to Outbox / chat history
  const chatRes = await fetch(origin + '/api/v1/chat/messages?limit=20', {
    headers: { Authorization: 'Bearer ' + token },
  })
  const chat = await chatRes.json()
  assert.equal(chat.messages.length, 0, 'silent routine check must not leak plain text to Outbox')
})
