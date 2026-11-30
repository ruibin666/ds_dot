import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { createInterface } from 'node:readline'
import { mkdtemp, appendFile, readFile, readdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { initializeProductState } from '../lib/product-home.js'
import { EventInbox } from '../lib/event-inbox.js'
import { writeMultiToolSse } from './fixtures/tool-stream.mjs'

const cli = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))

function currentEvents(wire) {
  const block = wire.messages
    .flatMap(m => (Array.isArray(m.content) ? m.content : []))
    .findLast(b => b.type === 'text' && typeof b.text === 'string' && b.text.startsWith('{"events":'))
  return block ? JSON.parse(block.text).events : []
}

function currentCallback(wire) {
  const block = wire.messages
    .flatMap(m => (Array.isArray(m.content) ? m.content : []))
    .findLast(b => b.type === 'text' && typeof b.text === 'string' && b.text.startsWith('{"internal_callback":'))
  return block ? JSON.parse(block.text).internal_callback : null
}

async function setupGateway(t, handler, extraEnv = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dot-three-pipelines-'))
  const servers = []
  const proxy = createServer(async (req, res) => {
    try {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks)
      const wire = JSON.parse(body.toString('utf8'))
      const mockOptions = await handler(wire)
      if (mockOptions.rawMultiToolCalls) {
        writeMultiToolSse(res, mockOptions.rawMultiToolCalls)
        return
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
    } catch (error) {
      console.error(error)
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
    ...extraEnv,
  }
  const command = args => promisify(execFile)(process.execPath, [cli, ...args], { env, timeout: 45000 })
  const owner = await initializeProductState(home)
  await appendFile(join(home, 'cordis.patch.yml'), '\n- id: session-title-llm\n  disabled: true\n')

  let server
  t.after(async () => {
    if (server && server.exitCode === null && server.signalCode === null) {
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
  async function start() {
    server = spawn(process.execPath, [cli, 'gateway', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'inherit'] })
    const rl = createInterface({ input: server.stdout })
    for await (const line of rl) {
      if (line.startsWith('ds-dot gateway: ')) {
        base = line.split(' ').at(-1)
        break
      }
    }
    rl.close()
    server.stdout.resume()
  }
  async function restart() {
    const exited = once(server, 'exit')
    server.kill('SIGKILL')
    await exited
    await start()
  }
  await start()
  const grant = (await command(['gateway', 'login'])).stdout.trim()
  const token = (await (await fetch(base + '/api/v1/login/local', { method: 'POST', headers: { authorization: 'Bearer ' + grant } })).json()).access_token
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json', 'x-ds-dot-format': 'grouped' }

  const send = async (text, id) => {
    const r = await fetch(base + '/api/v1/chat/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, client_message_id: id }),
    })
    assert.equal(r.status, 200)
    return (await r.json()).output_group
  }

  return { home, owner, get base() { return base }, headers, send, restart }
}

test('Pipeline 1 cancels when Pipeline 2 replies quickly, and fires once on slow merged user messages', { timeout: 60000 }, async t => {
  let quickCalls = 0
  const slowStarted = Promise.withResolvers()
  const releaseSlow = Promise.withResolvers()

  const { home, owner, send } = await setupGateway(t, async wire => {
    const toolNames = (wire.tools ?? []).map(tool => tool.name)
    const isQuick = toolNames.length === 1 && toolNames[0] === 'send_message'
    if (isQuick) {
      quickCalls++
      return {
        sequence: ['tool_call_success'],
        toolName: 'send_message',
        toolArguments: JSON.stringify({ messages: ['好的，我这就去查一下。'] }),
      }
    }
    const texts = currentEvents(wire).map(e => e.text)
    if (texts.includes('快速问题')) {
      return {
        sequence: ['tool_call_success'],
        toolName: 'send_message',
        toolArguments: JSON.stringify({ messages: ['秒回：42。'], done: true }),
      }
    }
    if (texts.includes('慢速问题')) {
      if (!texts.includes('补充一条')) {
        slowStarted.resolve()
        await releaseSlow.promise
        await delay(500)
      } else {
        // Wait past quick-response timeoutMs (200ms) so Pipeline 1 triggers once
        await delay(400)
      }
      return {
        sequence: ['tool_call_success'],
        toolName: 'send_message',
        toolArguments: JSON.stringify({ messages: ['已合并两条消息并查完结果。'], done: true }),
      }
    }
    return { sequence: ['success'], successText: 'ok' }
  })

  // Verify quick-response.json initializes with default 8000ms timeout
  const quickConfigPath = join(home, 'config', 'quick-response.json')
  const initialQuickConfig = JSON.parse(await readFile(quickConfigPath, 'utf8'))
  assert.equal(initialQuickConfig.timeoutMs, 8000)

  // 1) Fast reply (<8s): Pipeline 1 must NOT fire
  const fastGroup = await send('快速问题', 'fast-1')
  assert.equal(fastGroup.items[0].parts[0].text, '秒回：42。')
  assert.equal(quickCalls, 0)

  // Lower quick-response timeoutMs to 200ms to test slow fallback deterministically
  await writeFile(quickConfigPath, JSON.stringify({ ...initialQuickConfig, timeoutMs: 200 }, null, 2))

  // 2) Slow reply (>200ms) with two merged user messages: Pipeline 1 fires at most once
  const p1 = send('慢速问题', 'slow-1')
  await slowStarted.promise
  const p2 = send('补充一条', 'slow-2')
  releaseSlow.resolve()
  const [g1, g2] = await Promise.all([p1, p2])

  assert.deepEqual(g1, g2)
  assert.equal(g1.items[0].parts[0].text, '已合并两条消息并查完结果。')
  assert.equal(quickCalls, 1, 'Pipeline 1 should fire only once across merged user messages')

  using inbox = new EventInbox(owner)
  const quickGroup = inbox.group(g1.run_id, 'quick')
  assert.ok(quickGroup, 'Outbox should contain quick holding reply group')
  assert.equal(quickGroup.items[0].parts[0].text, '好的，我这就去查一下。')
})

test('Pipeline 2 same-turn parallel start_background_task + send_message, and Pipeline 3 callback wakes Pipeline 2 with full context', { timeout: 60000 }, async t => {
  const callbackRequests = []

  const { owner, base, headers, send } = await setupGateway(t, async wire => {
    const toolNames = (wire.tools ?? []).map(tool => tool.name)
    const isPipeline2 = toolNames.includes('start_background_task') && toolNames.includes('send_message')
    const cb = currentCallback(wire)

    if (isPipeline2 && cb) {
      callbackRequests.push(wire)
      return {
        sequence: ['tool_call_success'],
        toolName: 'send_message',
        toolArguments: JSON.stringify({ messages: ['后台已经跑完了，结果是 Alpha-99。'], done: true }),
      }
    }

    const events = currentEvents(wire)
    const texts = events.map(e => e.text)

    if (isPipeline2 && texts.includes('请帮我后台分析这份数据')) {
      return {
        rawMultiToolCalls: [
          {
            name: 'start_background_task',
            arguments: JSON.stringify({
              instruction: '执行后台分析并返回代号。',
              summary: '后台分析任务',
              event_ids: events.map(e => e.event_id),
            }),
          },
          {
            name: 'send_message',
            arguments: JSON.stringify({
              messages: ['收到，我已经放到后台去分析了，有结果第一时间告诉你。'],
              done: true,
            }),
          },
        ],
      }
    }

    if (isPipeline2) {
      return {
        sequence: ['tool_call_success'],
        toolName: 'send_message',
        toolArguments: JSON.stringify({ messages: ['你好，我是 Dot！'], done: true }),
      }
    }

    // Successful task delivery requires a completed checkpoint.
    if (!JSON.stringify(wire.messages).includes('End this execution now.')) {
      return {sequence:['tool_call_success'], toolName:'task_checkpoint',
        toolArguments:JSON.stringify({kind:'complete',text:'后台分析完成：代号 Alpha-99。'})}
    }
    return {
      sequence: ['success'],
      successText: '后台分析完成：代号 Alpha-99。',
    }
  })

  // Establish prior conversation history
  const hello = await send('先打个招呼', 'hi-1')
  assert.equal(hello.items[0].parts[0].text, '你好，我是 Dot！')

  // Trigger same-turn parallel start_background_task + send_message
  const delegated = await send('请帮我后台分析这份数据', 'bg-1')
  assert.equal(delegated.items[0].parts[0].text, '收到，我已经放到后台去分析了，有结果第一时间告诉你。')

  // Wait for Pipeline 3 to finish and wake Pipeline 2 via Inbox
  let history
  for (let i = 0; i < 100; i++) {
    history = await (await fetch(base + '/api/v1/chat/messages', { headers })).json()
    if (history.messages.at(-1)?.text === '后台已经跑完了，结果是 Alpha-99。') break
    await delay(100)
  }

  assert.equal(history.messages.at(-1)?.text, '后台已经跑完了，结果是 Alpha-99。')
  assert.equal(callbackRequests.length, 1, 'Pipeline 3 completion should wake Pipeline 2 once')

  // Verify Pipeline 2 received full main conversation history when handling Pipeline 3 callback
  const callbackPayload = JSON.stringify(callbackRequests[0].messages)
  assert.match(callbackPayload, /先打个招呼/, 'Pipeline 2 callback should have main conversation context')
  assert.match(callbackPayload, /Alpha-99/, 'Pipeline 2 callback should receive Pipeline 3 result')

  using inbox = new EventInbox(owner)
  const resultEvent = inbox.list().find(e => e.type === 'task.result')
  assert.ok(resultEvent)
  assert.equal(inbox.receipt(resultEvent.id).output_decision, 'published')
})

test('Pipeline 3 callback honors an explicit silent decision without publishing internal text', { timeout: 60000 }, async t => {
  const { owner, base, headers, send } = await setupGateway(t, async wire => {
    const toolNames = (wire.tools ?? []).map(tool => tool.name)
    const isPipeline2 = toolNames.includes('start_background_task') && toolNames.includes('send_message')
    const cb = currentCallback(wire)

    if (isPipeline2 && cb) {
      assert.ok(toolNames.includes('finish_quietly'))
      // Explicit silence must remain silent even when the model has internal explanatory text.
      return {
        sequence: ['tool_call_success'],
        toolName: 'finish_quietly',
        toolArguments: JSON.stringify({reason: '归档已完成，无需打扰用户。'}),
      }
    }

    const events = currentEvents(wire)
    const texts = events.map(e => e.text)
    if (isPipeline2 && texts.includes('静默后台任务')) {
      return {
        rawMultiToolCalls: [
          {
            name: 'start_background_task',
            arguments: JSON.stringify({
              instruction: '静默归档日志，无需打扰用户。',
              summary: '静默归档',
              event_ids: events.map(e => e.event_id),
            }),
          },
          {
            name: 'send_message',
            arguments: JSON.stringify({ messages: ['好的，我在后台静默处理。'], done: true }),
          },
        ],
      }
    }

    if (!JSON.stringify(wire.messages).includes('End this execution now.')) {
      return {sequence:['tool_call_success'], toolName:'task_checkpoint',
        toolArguments:JSON.stringify({kind:'complete',text:'归档完成。'})}
    }
    return { sequence: ['success'], successText: '归档完成。' }
  })

  const ack = await send('静默后台任务', 'silent-bg-1')
  assert.equal(ack.items[0].parts[0].text, '好的，我在后台静默处理。')

  using inbox = new EventInbox(owner)
  let resultReceipt
  for (let i = 0; i < 100; i++) {
    const ev = inbox.list().find(e => e.type === 'task.result')
    if (ev) {
      const r = inbox.receipt(ev.id)
      if (r.status === 'completed') {
        resultReceipt = r
        break
      }
    }
    await delay(100)
  }

  assert.ok(resultReceipt, 'task.result should be processed by Pipeline 2')
  assert.equal(resultReceipt.output_decision, 'silent', 'Pipeline 2 should finish silently without calling send_message')
  const history = await (await fetch(base + '/api/v1/chat/messages', { headers })).json()
  assert.equal(history.messages.at(-1)?.text, '好的，我在后台静默处理。')
})

async function until(probe) {
  for (let i = 0; i < 200; i++) {
    const value = await probe()
    if (value) return value
    await delay(100)
  }
  assert.fail('Timed out waiting for durable state')
}

test('parked Bash approval survives a Gateway restart and runs once after independent chat B', { timeout: 60000 }, async t => {
  const reply = text => ({ sequence: ['tool_call_success'], toolName: 'send_message',
    toolArguments: JSON.stringify({ messages: [text], done: true }) })
  let issued = 0
  const api = await setupGateway(t, async wire => {
    const events = currentEvents(wire).map(event => event.text)
    if (events.includes('Independent B')) {
      // Pending approval metadata is intentionally visible for conversational approval.
      // The suspended execution's input and tool transcript must remain isolated.
      const isolated = wire.messages.map(message => ({...message, content: message.content.map(block => {
        if (block.type !== 'text') return block
        try {
          const envelope = JSON.parse(block.text)
          if (envelope.pending_user_requests) {
            assert.equal(envelope.pending_user_requests.length, 1)
            assert.match(envelope.pending_user_requests[0].prompt, /approval-count\.txt/)
            const {pending_user_requests, ...context} = envelope
            return {...block, text: JSON.stringify(context)}
          }
        } catch (error) { if (!(error instanceof SyntaxError)) throw error }
        return block
      })}))
      assert.doesNotMatch(JSON.stringify(isolated), /Original A|approval-count\.txt/)
      return reply('Answer B')
    }
    if (JSON.stringify(wire.messages).includes('BASH-RECEIPT')) return reply('Answer A')
    issued++
    return { rawMultiToolCalls: [
      { name: 'bash', arguments: JSON.stringify({ command: 'echo before >> sibling-count', description: 'Before approval' }) },
      { name: 'bash', arguments: JSON.stringify({ command: 'echo one >> approval-count.txt && rm -f approval-test-unused && printf "BASH-%s" RECEIPT', description: 'Record one line' }) },
      { name: 'bash', arguments: JSON.stringify({ command: 'echo after >> sibling-count', description: 'After approval' }) },
    ] }
  })
  const get = async path => (await fetch(api.base + path, { headers: api.headers })).json()
  const submit = await fetch(api.base + '/api/v1/chat/messages', { method: 'POST',
    headers: { ...api.headers, prefer: 'respond-async' },
    body: JSON.stringify({ text: 'Original A', client_message_id: 'deferred-a' }) })
  assert.equal(submit.status, 202)
  const approval = await until(async () => (await get('/api/v1/approvals')).items[0])
  const workspace = join(api.owner.accountDirectory, 'workspaces/default-workspace')
  const dated = (await readdir(workspace)).find(name => /^\d{4}-\d{2}-\d{2}$/.test(name))
  const file = join(workspace, dated, 'approval-count.txt')
  assert.equal((await api.send('Independent B', 'independent-b')).items[0].parts[0].text, 'Answer B')
  assert.equal((await get('/api/v1/approvals')).items[0].id, approval.id)
  const siblings = join(workspace, dated, 'sibling-count')
  assert.equal(await readFile(siblings, 'utf8'), 'before\n')
  await assert.rejects(readFile(file), { code: 'ENOENT' })
  await api.restart()
  const decide = () => fetch(api.base + '/api/v1/approvals/' + approval.id + '/decision', {
    method: 'POST', headers: api.headers, body: JSON.stringify({ decision: 'approved' })
  })
  for (const response of await Promise.all([decide(), decide()])) assert.equal(response.status, 200)
  const final = await until(async () => (await get('/api/v1/chat/submissions/deferred-a')).result)
  assert.equal(final.text, 'Answer A')
  assert.equal(issued, 1)
  assert.equal(await readFile(siblings, 'utf8'), 'before\nafter\n')
  assert.equal(await readFile(file, 'utf8'), 'one\n')
  await api.restart()
  assert.equal((await decide()).status, 200)
  assert.equal((await get('/api/v1/chat/submissions/deferred-a')).result.text, 'Answer A')
  assert.equal(await readFile(file, 'utf8'), 'one\n')
})

test('suspended background Bash releases a single worker slot and resumes in its own task session', { timeout: 60000 }, async t => {
  const delegated = text => ({ name: 'send_message', arguments: JSON.stringify({ messages: [text], done: true }) })
  const api = await setupGateway(t, async wire => {
    const events = currentEvents(wire)
    const foreground = wire.tools?.some(tool => tool.name === 'start_background_task')
    if (foreground && events.length && !currentCallback(wire)) {
      return { rawMultiToolCalls: [
        { name: 'start_background_task', arguments: JSON.stringify({ instruction: events[0].text,
          summary: events[0].text, event_ids: [events[0].event_id] }) }, delegated('已登记')
      ] }
    }
    if (foreground) return { rawMultiToolCalls: [delegated('已收到结果')] }
    const history = JSON.stringify(wire.messages)
    const finished = history.includes('Slot test B') ? 'B finished while A parked'
      : history.includes('BG-RECEIPT') ? 'A finished after approval' : undefined
    if (finished) {
      if (history.includes('End this execution now.')) return { sequence: ['success'], successText: finished }
      return { sequence: ['tool_call_success'], toolName: 'task_checkpoint',
        toolArguments: JSON.stringify({ kind: 'complete', text: finished }) }
    }
    return { sequence: ['tool_call_success'], toolName: 'bash', toolArguments: JSON.stringify({
      command: 'echo one >> bg-approval-count && rm -f unused-bg-test && printf "BG-%s" RECEIPT',
      description: 'Record one background execution'
    }) }
  }, { DS_DOT_MAX_BACKGROUND_RUNS: '1' })
  using inbox = new EventInbox(api.owner)
  await api.send('Slot test A', 'slot-a')
  const a = await until(() => inbox.approvals.list()[0])
  await api.send('Slot test B', 'slot-b')
  await until(() => inbox.taskSnapshots().some(task => task.status === 'completed' && task.text.includes('B finished')))
  assert.equal(inbox.approvals.get(a.id).status, 'pending')
  await api.restart()
  const decision = await fetch(api.base + '/api/v1/approvals/' + a.id + '/decision', {
    method: 'POST', headers: api.headers, body: JSON.stringify({ decision: 'approved' })
  })
  assert.equal(decision.status, 200)
  await until(() => inbox.taskSnapshots().some(task => task.status === 'completed' && task.text.includes('A finished')))
  const workspace = join(api.owner.accountDirectory, 'workspaces/default-workspace')
  const dated = (await readdir(workspace)).find(name => /^\d{4}-\d{2}-\d{2}$/.test(name))
  assert.equal(await readFile(join(workspace, dated, 'bg-approval-count'), 'utf8'), 'one\n')
})

test('loss of the approved Bash worker after the side effect leaves A unconfirmed without a replay', { timeout: 60000 }, async t => {
  const api = await setupGateway(t, async () => ({ sequence: ['tool_call_success'], toolName: 'bash',
    toolArguments: JSON.stringify({
      command: 'echo once >> lost-receipt && rm -f unused-test-file && sleep 3',
      description: 'Write the test receipt before returning'
    }) }), { DS_DOT_WORKER_MODE: 'process' })
  using inbox = new EventInbox(api.owner)
  const submit = await fetch(api.base + '/api/v1/chat/messages', { method: 'POST',
    headers: { ...api.headers, prefer: 'respond-async' },
    body: JSON.stringify({ text: 'Receipt loss', client_message_id: 'receipt-loss' }) })
  assert.equal(submit.status, 202)
  const approval = await until(() => inbox.approvals.list()[0])
  const workspace = join(api.owner.accountDirectory, 'workspaces/default-workspace')
  const dated = (await readdir(workspace)).find(name => /^\d{4}-\d{2}-\d{2}$/.test(name))
  const file = join(workspace, dated, 'lost-receipt')
  const decision = await fetch(api.base + '/api/v1/approvals/' + approval.id + '/decision', {
    method: 'POST', headers: api.headers, body: JSON.stringify({ decision: 'approved' })
  })
  assert.equal(decision.status, 200)
  await until(() => readFile(file, 'utf8').catch(() => undefined))
  const worker = inbox.run(approval.run_id).run.worker_pid
  assert.ok(Number.isInteger(worker) && worker > 1 && worker !== process.pid)
  process.kill(worker, 'SIGKILL')
  await api.restart()
  await until(() => inbox.run(approval.run_id).run.status === 'unconfirmed')
  assert.equal(inbox.run(approval.run_id).run.error_code, 'result_unconfirmed')
  assert.equal(await readFile(file, 'utf8'), 'once\n')
  assert.equal(inbox.list().filter(item => item.type === 'approval.resolved').length, 1)
})

test('stopped and expired Bash approvals cannot authorize execution', async t => {
  const previous = process.env.DS_DOT_IMMEDIATE_RESPONSE
  process.env.DS_DOT_IMMEDIATE_RESPONSE = '1'
  t.after(() => { if (previous === undefined) delete process.env.DS_DOT_IMMEDIATE_RESPONSE; else process.env.DS_DOT_IMMEDIATE_RESPONSE = previous })
  const home = await mkdtemp(join(tmpdir(), 'dot-deferred-lifecycle-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const owner = await initializeProductState(home)
  using inbox = new EventInbox(owner)
  using db = new DatabaseSync(join(owner.accountDirectory, 'inbox/inbox.sqlite3'))
  for (const action of ['stop', 'expire']) {
    inbox.acceptChat(action, { text: action, ids: [], tagged: true }, 0, 'gateway')
    const id = inbox.claim()
    inbox.start(id)
    inbox.approvals.suspend(id, 'Bash', 'test', '{}', 1)
    const ticket = inbox.approvals.list()[0]
    assert.equal(inbox.claim(), undefined)
    if (action === 'stop') {
      inbox.stopResponse(id)
      assert.equal(inbox.claim(), undefined)
      assert.equal(inbox.approvals.continuation(id), undefined)
    } else {
      db.prepare("UPDATE approval_requests SET created_at='2000-01-01' WHERE id=?").run(ticket.id)
      assert.equal(inbox.claim(), id)
      assert.equal(inbox.approvals.continuation(id).decision, 'expired')
    }
    assert.equal(inbox.approvals.resolve(ticket.id, 'approved').status, 'expired')
  }
})

for (const kind of ['approval', 'clarification']) {
  test('conversational Outbox resumes original ' + kind + ' from a real chat reply', { timeout: 75000 }, async t => {
    const tool = (name,args) => ({sequence:['tool_call_success'],toolName:name,toolArguments:JSON.stringify(args)})
    const say = text => tool('send_message',{messages:[text],done:true})
    const command = 'echo accepted >> accepted-count && rm -f nonexistent-test-file && printf ACTION-DONE'
    let originActions = 0
    const api = await setupGateway(t, async wire => {
      const envelope = wire.messages.flatMap(m => Array.isArray(m.content) ? m.content : [])
        .map(b => b.text).findLast(text => text?.startsWith('{"events":'))
      const {events,pending_user_requests} = envelope ? JSON.parse(envelope) : {events:[]}
      const event = events.at(-1)
      const results=wire.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>b.type==='tool_result')
      const received=JSON.stringify(results)
      if (event?.text==='Other topic') return say('Answer B')
      // The model judges ambiguous replies; the store does not classify natural language.
      if (event?.text==='好') return say('指的是哪一件？')
      if (event?.text==='周三那份' || event?.text==='同意执行') {
        if (received.includes('next_step')) return say('好的，继续处理。')
        return tool('request_user_input',{operation:'resolve',request_id:pending_user_requests[0]?.id,event_id:event.event_id,
          ...(kind==='approval'?{decision:'approved'}:{})})
      }
      if (!event || wire.tools?.length === 1) return say('处理中。')
      assert.equal(event.text,'Original work')
      if (kind==='approval' && received.includes('ACTION-DONE')) return say('Original action finished')
      if (kind==='clarification' && received.includes('user_answer') && received.includes('周三那份')) return say('Using Wednesday')
      originActions++
      return kind==='approval' ? tool('bash',{command,description:'Write once'}) :
        tool('request_user_input',{operation:'clarify',question:'你想整理周一还是周三那份？'})
    })
    const post = (text,key,quote) => fetch(api.base+'/api/v1/chat/messages',{method:'POST',headers:{...api.headers,prefer:'respond-async'},
      body:JSON.stringify({text,client_message_id:key,...(quote?{quote}:{})})})
    assert.equal((await post('Original work','origin')).status,202)
    using inbox = new EventInbox(api.owner)
    const request = await until(() => inbox.interactions.pending()[0])
    assert.equal(request.kind,kind)
    const history = await (await fetch(api.base+'/api/v1/chat/messages',{headers:api.headers})).json()
    assert.ok(history.messages.some(m=>m.output_group?.items.some(i=>i.message_id===request.message_id)))
    await api.send('Other topic','other')
    await api.send('好','vague')
    assert.equal(inbox.interactions.pending()[0].id,request.id)
    await api.restart()
    const quote = {message_id:request.message_id,role:'assistant',text:'原问题'}
    const answer = kind==='approval'?'同意执行':'周三那份'
    assert.equal((await post(answer,'answer',quote)).status,202)
    const completed=await until(async () => (await (await fetch(api.base+'/api/v1/chat/submissions/origin',{headers:api.headers})).json()).result)
    assert.equal(completed.text,kind==='approval' ? 'Original action finished' : 'Using Wednesday')
    await post(answer,'answer',quote)
    assert.equal(inbox.interactions.pending().length,0)
    assert.equal(originActions,1)
    if (kind==='approval') {
      const workspace = join(api.owner.accountDirectory,'workspaces/default-workspace')
      const dated = (await readdir(workspace)).find(name => /^\d{4}-\d{2}-\d{2}$/.test(name))
      assert.equal(await readFile(join(workspace,dated,'accepted-count'),'utf8'),'accepted\n')
    }
  })
}

test('background task asks in chat and consumes its answer after restart', {timeout:60000}, async t => {
  const call = (toolName,args) => ({sequence:['tool_call_success'],toolName,toolArguments:JSON.stringify(args)})
  const api = await setupGateway(t, async wire => {
    if (wire.tools?.some(tool=>tool.name==='start_background_task')) {
      const events = currentEvents(wire)
      if (events[0]?.text==='Choose an edition') return {rawMultiToolCalls:[
        {name:'start_background_task',arguments:JSON.stringify({instruction:'Select the edition and prepare the task',summary:'Edition selection',event_ids:[events[0].event_id]})},
        {name:'send_message',arguments:JSON.stringify({messages:['已开始。'],done:true})},
      ]}
      if (events[0]?.text==='第二版') {
        const results=wire.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>b.type==='tool_result')
        if (JSON.stringify(results).includes('next_step')) return call('send_message',{messages:['好的，继续处理。'],done:true})
        const block=wire.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).findLast(b=>b.text?.startsWith('{"events":'))
        return call('request_user_input',{operation:'resolve',request_id:JSON.parse(block.text).pending_user_requests[0].id,event_id:events[0].event_id})
      }
      return call('send_message',{messages:['完成。'],done:true})
    }
    const history=JSON.stringify(wire.messages)
    if (history.includes('End this execution now.')) return {sequence:['success'],successText:'已整理第二版。'}
    if (history.includes('user_answer') && history.includes('第二版')) return call('task_checkpoint',{kind:'complete',text:'已整理第二版。'})
    return call('request_user_input',{operation:'clarify',question:'要整理第一版还是第二版？'})
  })
  using inbox = new EventInbox(api.owner)
  await api.send('Choose an edition','bg-origin')
  const request=await until(()=>inbox.interactions.pending()[0])
  assert.equal(request.kind,'clarification')
  assert.equal(inbox.approvals.list().length,0)
  await api.restart()
  await api.send('第二版','bg-answer')
  await until(()=>inbox.taskSnapshots().some(task=>task.status==='completed' && task.text.includes('已整理第二版')))
})

test('changed scope retires the old command and another event cannot approve it', async t => {
  const home = await mkdtemp(join(tmpdir(),'dot-interaction-scope-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  using inbox = new EventInbox(await initializeProductState(home))
  const receive = (key,text,quote) => {
    inbox.acceptChat(key,{text,ids:[],tagged:true,...(quote ? {quote}: {})},0,'gateway')
    const run=inbox.claim()
    inbox.start(run)
    return {run,event:inbox.run(run).events[0].id}
  }
  const a=receive('delete','清理两个文件')
  inbox.approvals.suspend(a.run,'删除两个文件','/tmp\nrm -f first second','{}',1)
  const request=inbox.interactions.pending()[0]
  const change=receive('change','只删第一个',{role:'assistant',message_id:request.message_id,text:'确认删除？'})
  assert.throws(()=>inbox.interactions.reply(change.run,request.id,a.event))
  assert.throws(()=>inbox.interactions.reply(change.run,request.id,change.event))
  assert.equal(inbox.approvals.get(request.id).status,'pending')
  inbox.interactions.reply(change.run,request.id,change.event,'denied')
  inbox.interactions.reply(change.run,request.id,change.event,'denied')
  assert.equal(inbox.approvals.get(request.id).status,'denied')
  assert.equal(inbox.approvals.continuation(a.run).decision,'denied')
  assert.equal(inbox.list().filter(e=>e.type==='approval.resolved').length,1)
})
