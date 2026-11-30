import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { InboxError, type EventInput } from './types.ts'

function invalid(message: string): never {
  throw new InboxError(400, 'invalid_request', message)
}

export function offsetInstant(at: unknown) {
  if (
    typeof at !== 'string' ||
    !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(at)
  ) {
    invalid('at must include an explicit UTC offset')
  }
  const day = at.slice(0, 10)
  const midnight = Date.parse(day + 'T00:00:00Z')
  const instant = Date.parse(at)
  if (!Number.isFinite(midnight) || new Date(midnight).toISOString().slice(0, 10) !== day || !Number.isFinite(instant)) {
    invalid('Invalid calendar date')
  }
  return instant
}

function parseTiming(input: unknown) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    invalid('Expected a timer JSON object')
  }
  const body = input as Record<string, unknown>
  if (Object.keys(body).some(k => !['instruction', 'creation_key', 'after', 'at', 'time_zone'].includes(k))) {
    invalid('Unexpected timer field')
  }
  const { instruction, creation_key: key, after, at } = body
  if (typeof instruction !== 'string' || !instruction.trim()) invalid('Expected a nonempty instruction')
  if (typeof key !== 'string' || !key.trim()) invalid('Expected a stable creation_key')
  if ((after === undefined) === (at === undefined)) invalid('Specify either after in seconds or at with a UTC offset')
  const zone = body.time_zone ?? 'UTC'
  if (typeof zone !== 'string' || !zone) invalid('Invalid time_zone')
  let timeZone: string
  try {
    timeZone = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone
  } catch {
    invalid('Invalid time_zone')
  }

  if (after !== undefined) {
    if (typeof after !== 'number' || !Number.isSafeInteger(after) || after <= 0) {
      invalid('after must be a positive integer in seconds')
    }
    return { instruction, key, timeZone, timing: JSON.stringify({ after }), after, instant: 0 }
  }
  const instant = offsetInstant(at)
  return { instruction, key, timeZone, timing: JSON.stringify({ at: new Date(instant).toISOString() }), after: 0, instant }
}

export class Timers {
  constructor(
    private db: DatabaseSync,
    private account: string,
    private bot: string,
    private emit: (input: EventInput, now: number) => { id: string; received_at: string },
  ) {}

  get(id: string) {
    const row = this.db.prepare('SELECT * FROM timers WHERE bot_id = ? AND id = ?').get(this.bot, id)
    if (!row) throw new InboxError(404, 'timer_not_found', 'Timer not found')
    return {
      ...row,
      id: String(row.id),
      due_at: String(row.due_at),
      time_zone: String(row.time_zone),
      timing: JSON.parse(String(row.timing)),
    }
  }

  list(after = 0, limit = 50) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      invalid('Invalid timer sequence or limit')
    }
    return this.db
      .prepare('SELECT * FROM timers WHERE bot_id = ? AND sequence > ? ORDER BY sequence LIMIT ?')
      .all(this.bot, after, limit)
      .map(row => ({ ...row, timing: JSON.parse(String(row.timing)) }))
  }

  create(input: unknown, now = Date.now()) {
    const { instruction, key, timeZone, timing, after, instant } = parseTiming(input)
    const own = !this.db.isTransaction
    if (own) this.db.exec('BEGIN IMMEDIATE')
    try {
      const old = this.db.prepare('SELECT * FROM timers WHERE bot_id = ? AND creation_key = ?').get(this.bot, key)
      let id: string
      if (old) {
        if (old.timing !== timing || old.time_zone !== timeZone || old.instruction !== instruction) {
          throw new InboxError(409, 'timer_conflict', 'Timer creation key conflict')
        }
        id = String(old.id)
      } else {
        const due = after ? now + after * 1000 : instant
        if (due <= now || due > Date.parse('9999-12-31T23:59:59.999Z')) {
          invalid('Due time must be a future four-digit year timestamp')
        }
        id = randomUUID()
        this.db
          .prepare(
            `INSERT INTO timers(id, account_id, bot_id, instruction, creation_key, timing, time_zone, due_at, status, created_at)
             VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'scheduled', ?)`,
          )
          .run(id, this.account, this.bot, instruction, key, timing, timeZone, new Date(due).toISOString(), new Date(now).toISOString())
      }
      const result = this.get(id)
      if (own) this.db.exec('COMMIT')
      return result
    } catch (error) {
      if (own) this.db.exec('ROLLBACK')
      throw error
    }
  }

  cancel(id: string) {
    this.db
      .prepare("UPDATE timers SET status = 'cancelled', cancelled_at = ? WHERE bot_id = ? AND id = ? AND status = 'scheduled'")
      .run(new Date().toISOString(), this.bot, id)
    return this.get(id)
  }

  fireDue(now = Date.now()) {
    return this.fire(now)
  }

  fireIfDue(id: string, now: number) {
    return this.fire(now, id)
  }

  private fire(now: number, id?: string) {
    const cutoff = new Date(now).toISOString()
    const due = this.db.prepare(
      "SELECT * FROM timers WHERE bot_id = ? AND status = 'scheduled' AND due_at <= ? " +
        (id ? ' AND id = ?' : '') +
        ' ORDER BY due_at, sequence LIMIT 64',
    )
    const args = id ? [this.bot, cutoff, id] : [this.bot, cutoff]
    if (!due.get(...args)) return 0
    const own = !this.db.isTransaction
    if (own) this.db.exec('BEGIN IMMEDIATE')
    try {
      const rows = due.all(...args)
      const source = String(this.db.prepare('SELECT id FROM timer_source WHERE singleton = 1').get()!.id)
      this.db.prepare("INSERT OR IGNORE INTO event_sources VALUES(?, 'scheduler', 'Dot Timers', NULL)").run(source)
      for (const row of rows) {
        const timerId = String(row.id)
        const scheduled = String(row.due_at)
        const event = this.emit(
          {
            source_id: source,
            source_event_id: JSON.stringify([timerId, scheduled]),
            type: 'timer.fired',
            subject: timerId,
            occurred_at: scheduled,
            payload: {
              schedule_id: timerId,
              scheduled_at: scheduled,
              instruction: row.instruction,
              origin_run_id: row.origin_run_id,
            },
          },
          now,
        )
        this.db
          .prepare("UPDATE timers SET status = 'fired', fired_event_id = ?, fired_at = ? WHERE id = ? AND bot_id = ?")
          .run(event.id, event.received_at, timerId, this.bot)
      }
      if (own) this.db.exec('COMMIT')
      return rows.length
    } catch (error) {
      if (own) this.db.exec('ROLLBACK')
      throw error
    }
  }
}
