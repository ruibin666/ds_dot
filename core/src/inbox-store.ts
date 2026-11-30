import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { assignDispatch } from './scheduler.ts'
import {
  chatSource,
  decodeEvent,
  fields,
  InboxError,
  label,
  normalized,
  object,
  type DispatchRequest,
  type EventInput,
  type Fields,
  type InboxEvent,
  type Ingress,
  type SourceInput,
} from './types.ts'

export const receiptJoins = `
  LEFT JOIN harness_inputs pending ON pending.event_id = e.id
  LEFT JOIN task_notifications n ON n.event_id = e.id
  LEFT JOIN task_reviews tr ON tr.event_id = e.id
  LEFT JOIN run_events membership ON membership.event_id = e.id
  LEFT JOIN runs r ON r.id = membership.run_id AND r.bot_id = e.bot_id
  LEFT JOIN outbox_groups g ON g.bot_id = e.bot_id AND g.run_id = r.id AND g.output_key = 'final'`

export const receiptSummary = `json_object(
  'dispatch', CASE WHEN coalesce(pending.dispatch_mode, membership.dispatch_mode, CASE WHEN tr.event_id IS NOT NULL THEN 'delayed' END) IS NOT NULL THEN json_object(
    'dispatch_mode', coalesce(pending.dispatch_mode, membership.dispatch_mode, CASE WHEN tr.event_id IS NOT NULL THEN 'delayed' END),
    'dispatch_value', json(coalesce(pending.dispatch_value, membership.dispatch_value, tr.delay_seconds)),
    'eligible_at', coalesce(pending.eligible_at, membership.eligible_at, tr.eligible_at),
    'window_id', coalesce(pending.window_id, membership.window_id)) END,
  'event_id', e.id, 'run_id', r.id, 'status', coalesce(r.status, CASE WHEN tr.consumed_at IS NOT NULL THEN 'consumed' WHEN n.status = 'superseded' THEN 'superseded' ELSE 'pending' END),
  'received_at', e.received_at, 'claimed_at', r.claimed_at, 'started_at', r.started_at,
  'finished_at', coalesce(r.finished_at, tr.consumed_at), 'review_outcome', tr.outcome, 'notification_status', n.status,
  'queue_ms', round((julianday(r.claimed_at) - julianday(e.received_at)) * 86400000),
  'execution_ms', round((julianday(r.finished_at) - julianday(r.started_at)) * 86400000), 'error_code', r.error_code, 'group_id', g.group_id,
  'output_decision', CASE WHEN r.status = 'completed' THEN coalesce(r.output_decision, 'unknown') END
)`

export const receiptDetail = `SELECT ${receiptSummary} AS summary,
  (SELECT json_group_array(member.id ORDER BY member.sequence)
   FROM run_events link JOIN events member ON member.id = link.event_id
   WHERE link.run_id = r.id AND member.bot_id = e.bot_id) AS event_ids,
  (SELECT json_group_array(i.item_id ORDER BY i.position)
   FROM outbox_items i WHERE i.group_id = g.group_id) AS message_ids
  FROM events e ${receiptJoins} WHERE e.bot_id = ? AND e.id = ?`

export class InboxStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly account: string,
    private readonly bot: string,
  ) {}

  agentSource(): string {
    return String(this.db.prepare('SELECT id FROM scheduler_agent_source WHERE singleton = 1').get()!.id)
  }

  reservedSource(id: unknown): boolean {
    return (
      id === this.agentSource() ||
      id === chatSource ||
      id === this.db.prepare('SELECT id FROM timer_source WHERE singleton = 1').get()!.id
    )
  }

  get(id: string): InboxEvent {
    const row = this.db.prepare('SELECT * FROM events WHERE bot_id = ? AND id = ?').get(this.bot, id)
    if (!row) throw new InboxError(404, 'event_not_found', 'Event not found')
    return decodeEvent(row)
  }

  list(after = 0, limit = 50, withReceipt = false) {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new InboxError(400, 'invalid_request', 'Invalid sequence or limit')
    }
    if (withReceipt) {
      return this.db
        .prepare(
          `SELECT e.*, ${receiptSummary} AS summary FROM events e ${receiptJoins}
           WHERE e.bot_id = ? AND e.sequence > ? ORDER BY e.sequence LIMIT ?`,
        )
        .all(this.bot, after, limit)
        .map(({ summary, ...row }) => ({ ...decodeEvent(row), receipt: JSON.parse(String(summary)) }))
    }
    return this.db
      .prepare('SELECT * FROM events WHERE bot_id = ? AND sequence > ? ORDER BY sequence LIMIT ?')
      .all(this.bot, after, limit)
      .map(decodeEvent)
  }

  sources() {
    return this.db.prepare('SELECT * FROM event_sources ORDER BY id').all()
  }

  registerSource(body: SourceInput) {
    if (this.reservedSource(body?.id)) throw new InboxError(400, 'reserved_source', 'Reserved source')
    return this.storeSource(body)
  }

  storeSource(body: SourceInput) {
    fields(object(body), ['id', 'kind', 'display_name', 'external_ref'])
    const id = label(body.id, 'id')
    const kind = label(body.kind, 'kind')
    const display = label(body.display_name, 'display_name')
    const ref = body.external_ref == null ? null : label(body.external_ref, 'external_ref')
    this.db.prepare('INSERT INTO event_sources VALUES(?, ?, ?, ?) ON CONFLICT(id) DO NOTHING').run(id, kind, display, ref)
    const row = this.db.prepare('SELECT * FROM event_sources WHERE id = ?').get(id)!
    if (row.kind !== kind || row.display_name !== display || row.external_ref !== ref) {
      throw new InboxError(409, 'source_conflict', 'Source ID conflict')
    }
    return row
  }

  append(body: EventInput, ingress: Ingress = 'internal'): InboxEvent {
    if (this.reservedSource(body?.source_id)) throw new InboxError(400, 'reserved_source', 'Reserved source')
    if (body?.type === 'local.message' && (body.schema_version ?? 1) === 1) {
      fields(object(body.payload), ['text'])
      label(body.payload.text, 'text')
    }
    return this.write(body, 0, ingress).event
  }

  chatEvent(id: string): InboxEvent | undefined {
    const row = this.db
      .prepare('SELECT * FROM events WHERE bot_id = ? AND source_id = ? AND source_event_id = ?')
      .get(this.bot, chatSource, id)
    return row ? decodeEvent(row) : undefined
  }

  attachImmediate(runId: string) {
    this.db
      .prepare(
        `INSERT INTO run_events(event_id, run_id, dispatch_mode, dispatch_value, eligible_at, window_id)
         SELECT h.event_id, ?, h.dispatch_mode, h.dispatch_value, h.eligible_at, h.window_id
         FROM harness_inputs h JOIN events e ON e.id = h.event_id
         WHERE e.bot_id = ? AND e.source_id = ? AND e.type = 'chat.message' AND json_extract(e.payload, '$.response_lane') = 'immediate'
           AND EXISTS(SELECT 1 FROM run_events m JOIN events first ON first.id = m.event_id WHERE m.run_id = ? AND first.type = 'chat.message')`,
      )
      .run(runId, this.bot, chatSource, runId)
    this.db.prepare('DELETE FROM harness_inputs WHERE event_id IN (SELECT event_id FROM run_events WHERE run_id = ?)').run(runId)
  }

  taskEvent(
    key: string,
    type: string,
    payload: Fields,
    request: DispatchRequest = { dispatch_mode: 'immediate' },
  ): InboxEvent {
    const source = this.agentSource()
    this.storeSource({ id: source, kind: 'agent', display_name: 'Dot Agent' })
    return this.write({ source_id: source, source_event_id: key, type, payload }, 0, 'internal', request).event
  }

  write(body: EventInput, floor = 0, ingress: Ingress = 'internal', request: DispatchRequest = {}) {
    fields(object(body), ['source_id', 'source_event_id', 'type', 'subject', 'occurred_at', 'schema_version', 'payload'])
    const source = label(body.source_id, 'source_id')
    const key = label(body.source_event_id, 'source_event_id')
    const type = label(body.type, 'type')
    const version = body.schema_version ?? 1
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 1) {
      throw new InboxError(400, 'invalid_request', 'Invalid schema_version')
    }
    const subject = body.subject == null ? null : label(body.subject, 'subject')
    let occurred: string | null = null
    if (body.occurred_at != null) {
      const raw = label(body.occurred_at, 'occurred_at')
      if (!/^\d{4}-\d\d-\d\dT.*(Z|[+-]\d\d:\d\d)$/i.test(raw) || !Number.isFinite(Date.parse(raw))) {
        throw new InboxError(400, 'invalid_request', 'Expected timestamp with timezone')
      }
      occurred = new Date(raw).toISOString()
    }
    const payload = JSON.stringify(normalized(object(body.payload)))
    const ownsTransaction = !this.db.isTransaction
    if (ownsTransaction) this.db.exec('BEGIN IMMEDIATE')
    try {
      const prior = this.db
        .prepare('SELECT * FROM events WHERE bot_id = ? AND source_id = ? AND source_event_id = ?')
        .get(this.bot, source, key)
      if (
        prior &&
        (prior.type !== type ||
          prior.payload !== payload ||
          prior.subject !== subject ||
          prior.schema_version !== version ||
          prior.occurred_at !== occurred)
      ) {
        throw new InboxError(409, 'event_conflict', 'Event ID conflict')
      }
      let row = prior
      if (!row) {
        if (!this.db.prepare('SELECT 1 FROM event_sources WHERE id = ?').get(source)) {
          throw new InboxError(404, 'source_not_found', 'Unknown event source (FOREIGN KEY)')
        }
        row = this.db
          .prepare(
            `INSERT INTO events(id, account_id, bot_id, sequence, source_id, source_event_id, type, subject, occurred_at, received_at, schema_version, payload)
             VALUES(?, ?, ?, (SELECT max(coalesce(max(sequence), 0), ?) + 1 FROM events WHERE bot_id = ?), ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
          )
          .get(
            randomUUID(),
            this.account,
            this.bot,
            floor,
            this.bot,
            source,
            key,
            type,
            subject,
            occurred,
            new Date().toISOString(),
            version,
            payload,
          )!
      }
      if (version === 1 && (type === 'local.message' || this.reservedSource(source))) {
        assignDispatch(this.db, this.bot, String(row.id), String(row.received_at), ingress, request, !!prior)
      }
      if (!prior && source === chatSource && type === 'chat.message' && body.payload.response_lane === 'immediate') {
        const active = this.db
          .prepare(
            `SELECT r.id FROM immediate_responses i JOIN runs r ON r.id = i.run_id
             WHERE r.bot_id = ? AND r.status IN ('claimed', 'running') AND i.evidence IS NULL AND NOT EXISTS(SELECT 1 FROM deferred_bash_calls d WHERE d.run_id=r.id)
               AND EXISTS(SELECT 1 FROM run_events m JOIN events e ON e.id = m.event_id WHERE m.run_id = r.id AND e.source_id = 'ds-dot.chat' AND e.type = 'chat.message')`,
          )
          .get(this.bot)
        if (active) this.attachImmediate(String(active.id))
      }
      if (ownsTransaction) this.db.exec('COMMIT')
      return { event: decodeEvent(row), inserted: !prior }
    } catch (error) {
      if (ownsTransaction) this.db.exec('ROLLBACK')
      throw error
    }
  }
}
