import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type TrackingStatus = 'active' | 'paused' | 'resolved'
export type TrackingPriority = 'low' | 'normal' | 'high'

export type TrackingItem = {
  id: string
  account_id: string
  bot_id: string
  title: string
  context: string
  status: TrackingStatus
  priority: TrackingPriority
  next_check_at: string | null
  interval_minutes: number | null
  last_checked_at: string | null
  last_notified_at: string | null
  last_reported_summary: string | null
  last_reported_source_at: string | null
  notify_count: number
  created_at: string
  updated_at: string
}

export type CreateTrackingInput = {
  title: string
  context?: string
  priority?: TrackingPriority
  next_check_at?: string | null
  interval_minutes?: number | null
  last_reported_summary?: string | null
  last_reported_source_at?: string | null
}

export type UpdateTrackingInput = {
  title?: string
  context?: string
  status?: TrackingStatus
  priority?: TrackingPriority
  next_check_at?: string | null
  interval_minutes?: number | null
  last_reported_summary?: string | null
  last_reported_source_at?: string | null
}

export const TRACKING_SCHEMA = `
  CREATE TABLE IF NOT EXISTS tracking_items (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    title TEXT NOT NULL,
    context TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'resolved')),
    priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('low', 'normal', 'high')),
    next_check_at TEXT,
    interval_minutes INTEGER,
    last_checked_at TEXT,
    last_notified_at TEXT,
    notify_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS tracking_notifications (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL, tracking_id TEXT NOT NULL, notified_at TEXT NOT NULL
  ) STRICT;
  CREATE INDEX IF NOT EXISTS tracking_notifications_time ON tracking_notifications(account_id, notified_at);
  CREATE INDEX IF NOT EXISTS tracking_due ON tracking_items(bot_id, status, next_check_at);
`

function toItem(row: Record<string, unknown>): TrackingItem {
  return {
    id: String(row.id),
    account_id: String(row.account_id),
    bot_id: String(row.bot_id),
    title: String(row.title),
    context: String(row.context),
    status: String(row.status) as TrackingStatus,
    priority: String(row.priority) as TrackingPriority,
    next_check_at: row.next_check_at ? String(row.next_check_at) : null,
    interval_minutes: typeof row.interval_minutes === 'number' ? row.interval_minutes : null,
    last_checked_at: row.last_checked_at ? String(row.last_checked_at) : null,
    last_notified_at: row.last_notified_at ? String(row.last_notified_at) : null,
    last_reported_summary: row.last_reported_summary ? String(row.last_reported_summary) : null,
    last_reported_source_at: row.last_reported_source_at ? String(row.last_reported_source_at) : null,
    notify_count: Number(row.notify_count ?? 0),
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
  }
}

export class TrackingStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly account: string,
    private readonly bot: string,
  ) {
    const nested = this.db.isTransaction
    this.db.exec(nested ? 'SAVEPOINT tracking_schema' : 'BEGIN IMMEDIATE')
    try {
      // Acquire the write lock before inspecting columns; concurrent startup must serialize DDL.
      this.db.exec(TRACKING_SCHEMA)
      const cols = new Set(
        (this.db.prepare('PRAGMA table_info(tracking_items)').all() as Array<{ name?: string }>).map(c => String(c.name)),
      )
      if (!cols.has('last_reported_summary')) this.db.exec('ALTER TABLE tracking_items ADD COLUMN last_reported_summary TEXT')
      if (!cols.has('last_reported_source_at')) this.db.exec('ALTER TABLE tracking_items ADD COLUMN last_reported_source_at TEXT')
      this.db.exec(nested ? 'RELEASE tracking_schema' : 'COMMIT')
    } catch (error) {
      this.db.exec(nested ? 'ROLLBACK TO tracking_schema; RELEASE tracking_schema' : 'ROLLBACK')
      throw error
    }
  }

  create(input: CreateTrackingInput): TrackingItem {
    const title = typeof input.title === 'string' ? input.title.trim() : ''
    if (!title) throw new Error('Tracking title is required')
    const now = new Date().toISOString()
    const id = randomUUID()
    const context = typeof input.context === 'string' ? input.context.trim().slice(0, 4000) : ''
    const priority: TrackingPriority =
      input.priority === 'low' || input.priority === 'high' ? input.priority : 'normal'
    const interval =
      typeof input.interval_minutes === 'number' && Number.isInteger(input.interval_minutes) && input.interval_minutes >= 1
        ? input.interval_minutes
        : null
    const nextCheckAt =
      input.next_check_at === null
        ? null
        : typeof input.next_check_at === 'string' && !Number.isNaN(Date.parse(input.next_check_at))
          ? new Date(input.next_check_at).toISOString()
          : interval
            ? new Date(Date.now() + interval * 60_000).toISOString()
            : null

    this.db
      .prepare(
        `INSERT INTO tracking_items
          (id, account_id, bot_id, title, context, status, priority, next_check_at, interval_minutes, last_checked_at, last_notified_at, notify_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, NULL, NULL, 0, ?, ?)`,
      )
      .run(id, this.account, this.bot, title.slice(0, 200), context, priority, nextCheckAt, interval, now, now)
    return this.get(id)!
  }

  get(id: string): TrackingItem | null {
    const row = this.db
      .prepare('SELECT * FROM tracking_items WHERE id = ? AND account_id = ? AND bot_id = ?')
      .get(id, this.account, this.bot)
    return row ? toItem(row) : null
  }

  list(status?: TrackingStatus | 'all'): TrackingItem[] {
    const rows =
      !status || status === 'all'
        ? this.db
            .prepare('SELECT * FROM tracking_items WHERE account_id = ? AND bot_id = ? ORDER BY updated_at DESC LIMIT 100')
            .all(this.account, this.bot)
        : this.db
            .prepare('SELECT * FROM tracking_items WHERE account_id = ? AND bot_id = ? AND status = ? ORDER BY updated_at DESC LIMIT 100')
            .all(this.account, this.bot, status)
    return rows.map(toItem)
  }

  update(id: string, patch: UpdateTrackingInput): TrackingItem | null {
    const current = this.get(id)
    if (!current) return null
    const title = typeof patch.title === 'string' && patch.title.trim() ? patch.title.trim().slice(0, 200) : current.title
    const context = typeof patch.context === 'string' ? patch.context.trim().slice(0, 4000) : current.context
    const status: TrackingStatus =
      patch.status === 'active' || patch.status === 'paused' || patch.status === 'resolved' ? patch.status : current.status
    const priority: TrackingPriority =
      patch.priority === 'low' || patch.priority === 'normal' || patch.priority === 'high' ? patch.priority : current.priority
    const interval =
      patch.interval_minutes === null
        ? null
        : typeof patch.interval_minutes === 'number' && Number.isInteger(patch.interval_minutes) && patch.interval_minutes >= 1
          ? patch.interval_minutes
          : current.interval_minutes
    const nextCheckAt =
      patch.next_check_at === null
        ? null
        : typeof patch.next_check_at === 'string' && !Number.isNaN(Date.parse(patch.next_check_at))
          ? new Date(patch.next_check_at).toISOString()
          : current.next_check_at
    const lastReportedSummary =
      patch.last_reported_summary === null
        ? null
        : typeof patch.last_reported_summary === 'string'
          ? patch.last_reported_summary.trim().slice(0, 1000)
          : current.last_reported_summary
    const lastReportedSourceAt =
      patch.last_reported_source_at === null
        ? null
        : typeof patch.last_reported_source_at === 'string' && patch.last_reported_source_at.trim()
          ? patch.last_reported_source_at.trim().slice(0, 100)
          : current.last_reported_source_at
    const now = new Date().toISOString()
    this.db
      .prepare(
        `UPDATE tracking_items
         SET title = ?, context = ?, status = ?, priority = ?, next_check_at = ?, interval_minutes = ?,
             last_reported_summary = ?, last_reported_source_at = ?, updated_at = ?
         WHERE id = ? AND account_id = ? AND bot_id = ?`,
      )
      .run(title, context, status, priority, nextCheckAt, interval, lastReportedSummary, lastReportedSourceAt, now, id, this.account, this.bot)
    return this.get(id)
  }

  delete(id: string): boolean {
    const res = this.db
      .prepare('DELETE FROM tracking_items WHERE id = ? AND account_id = ? AND bot_id = ?')
      .run(id, this.account, this.bot)
    return Number(res.changes) > 0
  }

  dueItems(nowIso = new Date().toISOString()): TrackingItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM tracking_items
         WHERE account_id = ? AND bot_id = ? AND status = 'active' AND next_check_at IS NOT NULL AND next_check_at <= ?
         ORDER BY next_check_at ASC LIMIT 20`,
      )
      .all(this.account, this.bot, nowIso)
    return rows.map(toItem)
  }

  markChecked(id: string, nowIso = new Date().toISOString(), nextCheckAt: string | null = null): void {
    this.db
      .prepare(
        `UPDATE tracking_items
         SET last_checked_at = ?, next_check_at = ?, updated_at = ?
         WHERE id = ? AND account_id = ? AND bot_id = ?`,
      )
      .run(nowIso, nextCheckAt, nowIso, id, this.account, this.bot)
  }

  transaction<T>(operation: () => T): T {
    this.db.exec('SAVEPOINT proactive_occurrence')
    try {
      const result = operation()
      this.db.exec('RELEASE proactive_occurrence')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK TO proactive_occurrence; RELEASE proactive_occurrence')
      throw error
    }
  }

  markNotified(id: string, nowIso = new Date().toISOString()): void {
    this.db.prepare('INSERT INTO tracking_notifications VALUES (?, ?, ?, ?)').run(randomUUID(), this.account, id, nowIso)
    this.db
      .prepare(
        `UPDATE tracking_items
         SET last_notified_at = ?, notify_count = notify_count + 1, updated_at = ?
         WHERE id = ? AND account_id = ? AND bot_id = ?`,
      )
      .run(nowIso, nowIso, id, this.account, this.bot)
  }

  notifiedCountSince(sinceIso: string): number {
    const row = this.db
      .prepare(
        `SELECT count(*) AS n FROM tracking_notifications
         WHERE account_id = ? AND notified_at >= ?`,
      )
      .get(this.account, sinceIso)
    return Number(row?.n ?? 0)
  }
}
