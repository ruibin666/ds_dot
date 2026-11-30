import type { DatabaseSync } from 'node:sqlite'
import { InboxError, type Decision, type OutboxGroup, type OutboxPart, type Result } from './types.ts'

export function readOutboxGroup(
  db: DatabaseSync,
  bot: string,
  run: string,
  key = 'final',
): OutboxGroup | null {
  const row = db
    .prepare('SELECT group_id, sequence, published_at AS created_at FROM outbox_groups WHERE bot_id = ? AND run_id = ? AND output_key = ?')
    .get(bot, run, key)
  if (!row) return null
  return {
    group_id: String(row.group_id),
    created_at: String(row.created_at),
    run_id: run,
    sequence: Number(row.sequence),
    items: db
      .prepare('SELECT item_id, position, payload_json FROM outbox_items WHERE group_id = ? ORDER BY position')
      .all(row.group_id!)
      .map(item => ({
        message_id: String(item.item_id),
        position: Number(item.position),
        kind: 'message' as const,
        parts: JSON.parse(String(item.payload_json)) as OutboxPart[],
      })),
  }
}

// Called inside the transaction that completes the Run. The first ID preserves the legacy history anchor.
export function publishOutboxGroup(
  db: DatabaseSync,
  account: string,
  bot: string,
  run: string,
  result: Result,
  decision: Decision,
  seq: number,
  key: 'quick' | 'final' = 'final',
) {
  const texts = decision.messages
  if (!texts.length) return
  const group = 'group:' + run + (key === 'quick' ? ':quick' : '')
  db.prepare(
    `INSERT INTO outbox_groups SELECT ?, ?, ?, ?, ?, ?, coalesce(max(sequence), 0) + 1, ?, 1
     FROM outbox_groups WHERE bot_id = ?`,
  ).run(group, run, bot, account, result.session_id, key, new Date().toISOString(), bot)

  const insert = db.prepare("INSERT INTO outbox_items VALUES(?, ?, ?, 'message', ?)")
  texts.forEach((text, i) => {
    const parts: OutboxPart[] = text ? [{ type: 'text', text }] : []
    if (i === texts.length - 1) {
      for (const attachment of result.attachments ?? []) {
        parts.push({ type: 'attachment', attachment })
      }
    }
    const itemId = result.session_id + ':' + (key === 'quick' ? 'quick.' + run + '.' : '') + seq + (i ? '.' + i : '')
    insert.run(itemId, group, i, JSON.stringify(parts))
  })
}

export class OutboxStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly account: string,
    private readonly bot: string,
  ) {}

  list(after = 0, limit = 50): (OutboxGroup | null)[] {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new InboxError(400, 'invalid_request', 'Invalid Outbox sequence or limit')
    }
    return this.db
      .prepare('SELECT run_id, output_key FROM outbox_groups WHERE bot_id = ? AND sequence > ? ORDER BY sequence LIMIT ?')
      .all(this.bot, after, limit)
      .map(row => this.readGroup(String(row.run_id), String(row.output_key)))
  }

  readGroup(runId: string, key = 'final'): OutboxGroup | null {
    return readOutboxGroup(this.db, this.bot, runId, key)
  }

  publishGroup(
    run: string,
    result: Result,
    decision: Decision,
    seq: number,
    key: 'quick' | 'final' = 'final',
  ) {
    publishOutboxGroup(this.db, this.account, this.bot, run, result, decision, seq, key)
  }
}
