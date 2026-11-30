import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { listPlugins, updatePlugin } from '../../gateway/lib/plugins.js'
import { TrackingStore } from '../packages/personal-agent/lib/proactive/tracking-store.js'
import { scanProactive } from '../packages/personal-agent/lib/proactive/host.js'
import { streamProductRequest } from '../packages/personal-agent/lib/models/complete.js'
import { installUsageAccounting } from '../packages/personal-agent/lib/models/usage.js'
import { acquireBackgroundSlot } from '../../core/lib/worker-lock.js'

function temporary(t) { const root = mkdtempSync(join(tmpdir(), 'pa-phase1-')); t.after(() => rmSync(root, { recursive: true, force: true })); return root }

test('secret configuration never echoes and survives toggle/blank save; explicit clearing works', t => {
  const root = temporary(t)
  const secret = 'synthetic-secret-123'
  const item = updatePlugin(root, 'test', 'github', { config: { token: secret } })
  assert.equal(JSON.stringify(item).includes(secret), false)
  assert.deepEqual(item.configuredSecrets, ['token'])
  updatePlugin(root, 'test', 'github', { enabled: false, config: { token: '' } })
  assert.deepEqual(listPlugins(root, 'test').find(i => i.id === 'github').configuredSecrets, ['token'])
  updatePlugin(root, 'test', 'github', { clearSecrets: ['token'] })
  assert.deepEqual(listPlugins(root, 'test').find(i => i.id === 'github').configuredSecrets, [])
})

test('proactive enqueue failure rolls back schedule advancement', t => {
  const root = temporary(t)
  using db = new DatabaseSync(':memory:')
  const store = new TrackingStore(db, 'account', 'bot')
  const item = store.create({ title: 'atomic', priority: 'high', next_check_at: '2026-11-29T00:00:00.000Z' })
  assert.throws(() => scanProactive(store, { taskEvent() { throw new Error('injected failure') } }, root, new Date('2026-11-29T01:00:00Z')), /injected/)
  assert.equal(store.get(item.id).next_check_at, item.next_check_at)
  assert.equal(store.get(item.id).last_checked_at, null)
})

test('notification counts represent events across bots', () => {
  using db = new DatabaseSync(':memory:')
  const a = new TrackingStore(db, 'account', 'a'), b = new TrackingStore(db, 'account', 'b')
  const item = a.create({ title: 'counter' })
  for (let i = 0; i < 5; i++) a.markNotified(item.id)
  assert.equal(b.notifiedCountSince('2020-01-01T00:00:00Z'), 5)
})

test('request retry follows native policy and exposes only successful attempt', async () => {
  let requests = 0
  const ctx = { llm: {
    providerRetryPolicy: () => ({ mode: 'normal', maxRetries: 2, retryableCodes: ['RATE_LIMIT'], initialDelayMs: 1, maxDelayMs: 10, jitterRatio: 0 }),
    async *stream() { requests++; yield { type: 'finish', reason: requests === 1 ? { kind: 'error', failure: { code: 'RATE_LIMIT', message: 'retry' } } : { kind: 'stop' } } } } }
  const chunks = await Array.fromAsync(streamProductRequest(ctx, { provider: 'fake' }))
  assert.equal(requests, 2)
  assert.equal(chunks.length, 1)
  assert.equal(chunks[0].reason.kind, 'stop')
})

test('account usage persists, includes retry attempts, retains unknown usage and enforces admission', async t => {
  const root = temporary(t), handlers = {}, disposers = []
  const policy = { workspaceRoot: join(root, 'workspaces'), dailyTokenBudget: 100 }
  installUsageAccounting({ get: () => policy, on: (name, fn) => { handlers[name] = fn }, effect: fn => disposers.push(fn()) })
  const options = { messages: [], maxTokens: 10, provider: 'fake', sessionId: 'test' }
  await Array.fromAsync(handlers['llm/stream'](options, async function* () { yield { type: 'usage', usage: { inputTokens: 5, outputTokens: 3 } }; yield { type: 'finish', reason: { kind: 'stop' } } }))
  await Array.fromAsync(handlers['llm/stream'](options, async function* () { yield { type: 'finish', reason: { kind: 'error' } } }))
  await assert.rejects(Array.fromAsync(handlers['llm/stream']({ ...options, maxTokens: 100 }, async function* () {})), /预算/)
  disposers.forEach(dispose => dispose())
  using db = new DatabaseSync(join(root, 'model-usage.sqlite3'))
  const rows = db.prepare('SELECT actual, status FROM attempts ORDER BY rowid').all()
  assert.equal(rows.length, 2); assert.equal(rows[0].actual, 8); assert.equal(rows[1].actual, null)
})

test('background slots limit all bots sharing an account and release on close', t => {
  const root = temporary(t), leases = []
  for (let i = 0; i < 2; i++) leases.push(acquireBackgroundSlot(root, 'account', 2))
  assert.ok(leases.every(Boolean))
  assert.equal(acquireBackgroundSlot(root, 'account', 2), undefined)
  leases[0][Symbol.dispose]()
  using replacement = acquireBackgroundSlot(root, 'account', 2)
  assert.ok(replacement)
  leases[1][Symbol.dispose]()
})

for (const modelReply of ['', '计算已完成，结果385。']) test(`unconfirmed ordinary task remains visible with model reply ${Boolean(modelReply)}`, async t => {
  const { EventInbox } = await import('../../gateway/lib/event-inbox.js')
  const root = temporary(t)
  using inbox = new EventInbox({ accountDirectory: join(root, 'account'), botDirectory: join(root, 'account/bots/test') })
  inbox.acceptChat('probe-request', { text: '整理文档', ids: [], tagged: true }, 0, 'gateway')
  const front = inbox.claim(); inbox.start(front); inbox.bind(front, 'main')
  inbox.publishResponse(front, 1, { text: '正在整理', session_id: 'main' }, { version: 1, messages: ['正在整理'] }, [{ instruction: '整理文档', event_ids: inbox.run(front).events.map(e => e.id) }])
  const run = inbox.activeTasks()[0].id; inbox.start(run); inbox.bind(run, 'task')
  inbox.settleTask(run, 'unconfirmed', null, 'result_unconfirmed')
  inbox.settleTask(run, 'unconfirmed', null, 'result_unconfirmed')
  assert.equal(inbox.taskSnapshots()[0].status, 'unconfirmed')
  assert.equal(inbox.list().filter(e => e.type === 'task.result' || e.type === 'task.progress').length, 1)
  const callback = inbox.claim(); inbox.start(callback); inbox.bind(callback, 'main')
  inbox.publishResponse(callback, 1, { text: modelReply, session_id: 'main' }, { version: 1, messages: modelReply ? [modelReply] : [] }, [], modelReply ? undefined : 'No user notification needed.')
  const published = inbox.outputs().find(group => group.run_id === callback)
  assert.ok(published)
  assert.match(published.items[0].parts[0].text, /尚未确认完成/)

})

test('safe diagnostics redact nested synthetic credentials, including stderr fallback', async t => {
  const { reportStartupFailure } = await import('../lib/startup-diagnostics.js')
  const root = temporary(t), output = []
  await reportStartupFailure(Object.assign(new Error('token=synthetic-secret'), { cause: { apiKey: 'nested-synthetic', authorization: 'Bearer synthetic-bearer' } }), { home: root, version: 'test', profile: 'test' }, text => output.push(text))
  const { readdirSync } = await import('node:fs')
  const report = readFileSync(join(root, 'logs', readdirSync(join(root, 'logs'))[0]), 'utf8')
  assert.equal((report + output.join('')).includes('synthetic-secret'), false)
  assert.equal(report.includes('nested-synthetic'), false)
  assert.equal(report.includes('synthetic-bearer'), false)
})

test('notification replay repairs stale cursor and epoch while preserving stable delivery identity', async t => {
  // Exercise replay during delivery hours, independently of the CI host's wall clock.
  t.mock.timers.enable({ apis: ['Date'], now: new Date('2026-11-30T04:00:00Z') })
  const { EventEmitter } = await import('node:events')
  const { EventInbox, openInbox } = await import('../../gateway/lib/event-inbox.js')
  const { InboxStore } = await import('../../core/lib/inbox-store.js')
  const { handleEventStream } = await import('../../gateway/lib/realtime.js')
  const root = temporary(t), account = 'account', bot = 'bot'
  const owner = { accountDirectory: join(root, 'accounts', account), botDirectory: join(root, 'accounts', account, 'bots', bot) }
  using inbox = new EventInbox(owner)
  using db = openInbox(owner.accountDirectory)
  const item = inbox.tracking.create({ title: 'reminder' })
  new InboxStore(db, account, bot).taskEvent('one', 'proactive.check', { kind: 'proactive_check', text: 'reminder', tracking_id: item.id })
  const run = inbox.claim(); inbox.start(run); inbox.bind(run, 'test-session')
  inbox.publishResponse(run, 1, { session_id: 'test-session', text: 'Due reminder' }, { version: 1, messages: ['Due reminder'] })
  const capture = (after, epoch = '') => {
    const req = new EventEmitter(), res = new EventEmitter(); let output = ''
    req.url = `/api/v1/events/stream?mode=notifications&cursor_bot=${bot}&epoch=${epoch}`
    req.headers = { 'last-event-id': String(after) }
    res.writeHead = () => {}; res.flushHeaders = () => {}; res.write = text => { output += text; return true }; res.end = () => { res.writableEnded = true }
    handleEventStream(req, res, root, account, bot)
    req.emit('close'); res.emit('close')
    return output.split('\n\n').filter(Boolean).map(block => ({ event: block.match(/event: (.*)/)?.[1], data: JSON.parse(block.match(/data: (.*)/)[1]) }))
  }
  const first = capture(999)
  const ready = first.find(e => e.event === 'ready')
  assert.ok(ready)
  assert.equal(ready.data.sequence, 0)
  assert.equal(first.filter(e => e.event === 'outbox').length, 1)
  const delivered = first.find(e => e.event === 'outbox').data
  const reconnect = capture(delivered.sequence, ready.data.epoch)
  assert.equal(reconnect.filter(e => e.event === 'outbox').length, 0)
  assert.equal(capture(0).find(e => e.event === 'outbox').data.group_id, delivered.group_id)
})


test('background worker capacity is shared across accounts and released on disposal', t => {
  const root = temporary(t)
  const previous = process.env.DS_DOT_MAX_BACKGROUND_RUNS
  process.env.DS_DOT_MAX_BACKGROUND_RUNS = '1'
  t.after(() => { if (previous === undefined) delete process.env.DS_DOT_MAX_BACKGROUND_RUNS; else process.env.DS_DOT_MAX_BACKGROUND_RUNS = previous })
  const first = acquireBackgroundSlot(root, 'alice', 1)
  assert.ok(first)
  try { assert.equal(acquireBackgroundSlot(root, 'bob', 1), undefined) }
  finally { first[Symbol.dispose]() }
  using second = acquireBackgroundSlot(root, 'bob', 1)
  assert.ok(second)
})
