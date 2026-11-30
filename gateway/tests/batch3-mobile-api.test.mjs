import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventInbox } from '../lib/event-inbox.js'
import { createUserSchedule, updateUserSchedule } from '../lib/user-schedules.js'
import { pluginStateRevision, updatePlugin } from '../lib/plugins.js'

test('RunStore.list() exposes task_id so SSE distinguishes background tasks from foreground typing', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-batch3-runs-'))
  try {
    const accountDirectory = join(root, 'accounts', 'alice')
    const botDirectory = join(accountDirectory, 'bots', 'bot1')
    mkdirSync(botDirectory, { recursive: true })
    using inbox = new EventInbox({ accountDirectory, botDirectory })
    inbox.db.exec('PRAGMA foreign_keys = OFF')
    inbox.db.prepare("INSERT INTO runs(id, bot_id, task_id, status, claimed_at) VALUES('run-fg', 'bot1', NULL, 'running', ?)").run(new Date().toISOString())
    inbox.db.prepare("INSERT INTO runs(id, bot_id, task_id, status, claimed_at) VALUES('run-bg', 'bot1', 'task-1', 'running', ?)").run(new Date().toISOString())
    const listed = inbox.runs()
    const fg = listed.find(r => r.id === 'run-fg')
    const bg = listed.find(r => r.id === 'run-bg')
    assert.ok(fg && bg)
    assert.equal(fg.task_id, null)
    assert.equal(bg.task_id, 'task-1')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('pluginStateRevision changes when plugin enabled status toggles', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-batch3-plugins-'))
  try {
    mkdirSync(join(root, 'accounts', 'alice'), { recursive: true })
    const before = pluginStateRevision(root, 'alice')
    updatePlugin(root, 'alice', 'calendar', { enabled: false })
    const after = pluginStateRevision(root, 'alice')
    assert.notEqual(before, after)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('user schedules convert cleanly between once and recurring modes under the same ID', () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-batch3-sched-'))
  try {
    const accountDirectory = join(root, 'accounts', 'alice')
    const botDirectory = join(accountDirectory, 'bots', 'bot1')
    mkdirSync(botDirectory, { recursive: true })
    using inbox = new EventInbox({ accountDirectory, botDirectory })

    const created = createUserSchedule(inbox, {
      title: '晨间站会',
      kind: 'reminder',
      date: '2026-12-01',
      time: '09:30',
      time_zone: 'Asia/Shanghai',
      repeat: 'once',
    })
    assert.equal(created.recurrence, undefined)
    const id = String(created.id)

    const daily = updateUserSchedule(inbox, id, { repeat: 'daily', time: '09:30' })
    assert.equal(daily.id, id)
    assert.ok(daily.recurrence)
    assert.match(String(daily.recurrence.expression), /FREQ=DAILY/)

    const weekly = updateUserSchedule(inbox, id, { repeat: 'weekly', weekday: 2 })
    assert.equal(weekly.id, id)
    assert.match(String(weekly.recurrence.expression), /FREQ=WEEKLY/)

    const monthly = updateUserSchedule(inbox, id, { repeat: 'monthly', day_of_month: 15 })
    assert.equal(monthly.id, id)
    assert.match(String(monthly.recurrence.expression), /FREQ=MONTHLY/)

    const weekdays = updateUserSchedule(inbox, id, { repeat: 'weekdays' })
    assert.equal(weekdays.id, id)
    assert.match(String(weekdays.recurrence.expression), /BYDAY=MO,TU,WE,TH,FR/)

    const backToOnce = updateUserSchedule(inbox, id, { repeat: 'once', date: '2026-12-02', time: '10:00' })
    assert.equal(backToOnce.id, id)
    assert.equal(backToOnce.recurrence, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
