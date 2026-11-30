import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtemp, appendFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { initializeProductState } from '../lib/product-home.js'

const cli = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))

function futureDate(daysAhead = 3) {
  const d = new Date(Date.now() + daysAhead * 86_400_000)
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(d)
  const get = t => parts.find(p => p.type === t).value
  return `${get('year')}-${get('month')}-${get('day')}`
}

test('Gateway schedules bidirectional CRUD (calendar events, recurring tasks, pause/resume, delete, SSE)', { timeout: 45000 }, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dot-schedules-crud-'))
  const env = {
    ...process.env,
    DSH_HOME: home,
    DS_DOT_IMMEDIATE_RESPONSE: '1',
    DEEPSEEK_API_KEY: 'test',
    DSH_TELEMETRY_DISABLED: '1',
  }
  const command = args => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 20000 })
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

  // Subscribe to SSE to verify live schedules event broadcast
  let scheduleEvents = 0
  const ssePromise = (async () => {
    try {
      const res = await fetch(origin + '/api/v1/events/stream', {
        headers: { Authorization: 'Bearer ' + token },
        signal: streamController.signal,
      })
      const reader = res.body.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        if (buf.includes('event: schedules')) {
          scheduleEvents++
          buf = buf.slice(buf.lastIndexOf('event: schedules') + 16)
        }
      }
    } catch { /* aborted */ }
  })()

  // Wait briefly for SSE initial handshake
  await new Promise(r => setTimeout(r, 400))

  // 1. Create a one-shot calendar event with location, notes, and 15m alert
  const targetDay = futureDate(3)
  const createEventRes = await fetch(origin + '/api/v1/schedules', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      title: '产品评审会',
      kind: 'event',
      date: targetDay,
      time: '14:00',
      end: '15:30',
      location: '3号会议室',
      notes: '带上原型图',
      alerts: ['开始前 15 分钟'],
    }),
  })
  assert.equal(createEventRes.status, 201)
  const createdEvent = await createEventRes.json()
  assert.equal(createdEvent.title, '产品评审会')
  assert.equal(createdEvent.ui.kind, 'event')
  assert.equal(createdEvent.ui.location, '3号会议室')
  assert.equal(createdEvent.ui.notes, '带上原型图')
  assert.deepEqual(createdEvent.ui.alerts, ['开始前 15 分钟'])
  assert.equal(createdEvent.actions.length, 1)
  assert.equal(createdEvent.actions[0].wakeup_bound, true)

  // 2. Retime the calendar event via PATCH (simulating drag-and-drop)
  const retimeRes = await fetch(`${origin}/api/v1/schedules/${createdEvent.id}`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({
      date: targetDay,
      time: '16:00',
      end: '17:00',
      location: '5号会议室',
    }),
  })
  assert.equal(retimeRes.status, 200)
  const retimed = await retimeRes.json()
  assert.equal(retimed.occurrences[0].effective.start, `${targetDay}T16:00`)
  assert.equal(retimed.occurrences[0].effective.end, `${targetDay}T17:00`)
  assert.equal(retimed.ui.location, '5号会议室')

  // 3. Create a recurring scheduled task (weekdays 09:30)
  const createTaskRes = await fetch(origin + '/api/v1/schedules', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      title: '工作日早报',
      kind: 'task',
      instruction: '帮我总结今天的待办事项和重要日程',
      repeat: 'weekdays',
      time: '09:30',
      time_zone: 'Asia/Shanghai',
      mode: 'execute',
    }),
  })
  assert.equal(createTaskRes.status, 201)
  const createdTask = await createTaskRes.json()
  assert.equal(createdTask.title, '工作日早报')
  assert.equal(createdTask.ui.kind, 'task')
  assert.ok(createdTask.recurrence.expression.includes('BYDAY=MO,TU,WE,TH,FR'))
  assert.ok(createdTask.recurrence.next_at)

  // 4. Pause then resume the recurring scheduled task
  const pauseRes = await fetch(`${origin}/api/v1/schedules/${createdTask.id}`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ state: 'paused' }),
  })
  assert.equal(pauseRes.status, 200)
  assert.equal((await pauseRes.json()).state, 'paused')

  const resumeRes = await fetch(`${origin}/api/v1/schedules/${createdTask.id}`, {
    method: 'PATCH',
    headers: authHeaders,
    body: JSON.stringify({ state: 'active' }),
  })
  assert.equal(resumeRes.status, 200)
  assert.equal((await resumeRes.json()).state, 'active')

  // 5. List schedules and verify both appear with rich ui & recurrence metadata
  const listRes = await fetch(origin + '/api/v1/schedules?limit=50', {
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(listRes.status, 200)
  const listBody = await listRes.json()
  const foundEvent = listBody.items.find(i => i.id === createdEvent.id)
  const foundTask = listBody.items.find(i => i.id === createdTask.id)
  assert.ok(foundEvent && foundEvent.ui?.location === '5号会议室')
  assert.ok(foundTask && foundTask.recurrence?.expression.includes('BYDAY=MO,TU,WE,TH,FR'))

  // 6. Delete (cancel) the calendar event and skip one occurrence of recurring task
  const delEventRes = await fetch(`${origin}/api/v1/schedules/${createdEvent.id}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer ' + token },
  })
  assert.equal(delEventRes.status, 200)
  assert.equal((await delEventRes.json()).state, 'cancelled')

  const skipOnceRes = await fetch(
    `${origin}/api/v1/schedules/${createdTask.id}?scope=once&original_at=${encodeURIComponent(createdTask.recurrence.next_at)}`,
    { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } },
  )
  assert.equal(skipOnceRes.status, 200)
  const skippedTask = await skipOnceRes.json()
  assert.ok(skippedTask.recurrence.exceptions.some(e => e.effective === null))

  // Verify SSE received at least one schedules change event
  await new Promise(r => setTimeout(r, 800))
  assert.ok(scheduleEvents >= 1, `expected >=1 SSE schedules event, got ${scheduleEvents}`)

  streamController.abort()
  await ssePromise
})
