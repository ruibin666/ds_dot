import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { InboxStore } from './inbox-store.ts'
import type { OutboxStore } from './outbox-store.ts'
import { advance, excludeTaskReviews, stateFor, type TaskReviews } from './task-store.ts'
import {
  chatSource,
  decodeEvent,
  InboxError,
  type Attachment,
  type Decision,
  type InboxEvent,
  type Result,
  type Run,
} from './types.ts'

export class RunStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly bot: string,
    private readonly inbox: InboxStore,
    private readonly outbox: OutboxStore,
  ) {}

  list() {
    return this.db
      .prepare('SELECT id, task_id, session_id, status, claimed_at, started_at, finished_at, error_code FROM runs WHERE bot_id = ? ORDER BY rowid DESC LIMIT 100')
      .all(this.bot)
  }

  get(id: string): { run: Run; events: InboxEvent[] } {
    const row = this.db.prepare('SELECT * FROM runs WHERE bot_id = ? AND id = ?').get(this.bot, id)
    if (!row) throw new InboxError(404, 'run_not_found', 'Run not found')
    const events = this.db
      .prepare('SELECT e.* FROM events e JOIN run_events m ON m.event_id = e.id WHERE m.run_id = ? AND e.bot_id = ? ORDER BY sequence')
      .all(id, this.bot)
      .map(decodeEvent)
    return { run: row as Run, events }
  }

  progress(eventId: string): Run | undefined {
    this.inbox.get(eventId)
    const row = this.db
      .prepare('SELECT r.* FROM runs r JOIN run_events m ON r.id = m.run_id WHERE m.event_id = ? AND r.bot_id = ?')
      .get(eventId, this.bot)
    return row as Run | undefined
  }

  claim(isImmediateRun: (event: InboxEvent) => boolean): string | undefined {
    const ready = this.db
      .prepare(
        `SELECT 1 FROM runs WHERE bot_id = ? AND task_id IS NULL AND status IN ('claimed', 'running')
         UNION ALL SELECT 1 FROM harness_inputs h CROSS JOIN events e ON e.id = h.event_id
         WHERE e.bot_id = ? AND h.eligible_at <= ? AND ${excludeTaskReviews} LIMIT 1`,
      )
      .get(this.bot, this.bot, new Date().toISOString())
    if (!ready) return

    this.db.exec('BEGIN IMMEDIATE')
    try {
      let active = this.db
        .prepare("SELECT id FROM runs WHERE bot_id = ? AND task_id IS NULL AND status IN ('claimed', 'running') AND error_code IS NOT 'outbox_pending' AND error_code IS NOT 'approval_pending'")
        .get(this.bot)
      if (!active) {
        active = this.db.prepare(`SELECT r.id FROM runs r JOIN deferred_bash_calls d ON d.run_id=r.id
          JOIN deferred_decisions a ON a.id=d.approval_id WHERE r.bot_id=? AND r.task_id IS NULL
          AND r.status='running' AND r.error_code='approval_pending' AND a.status!='pending'
          ORDER BY a.resolved_at LIMIT 1`).get(this.bot)
        if (active) {
          this.db.prepare("UPDATE runs SET error_code='approval_resuming' WHERE id=?").run(active.id!)
          this.db.prepare(`UPDATE immediate_responses SET loop_deadline=loop_deadline+?-
            (SELECT parked_at FROM deferred_bash_calls WHERE run_id=?) WHERE run_id=?`)
            .run(Date.now(), active.id!, active.id!)
        }
      }
      if (!active) {
        active = this.db
          .prepare(
            "SELECT r.id FROM runs r JOIN immediate_responses i ON r.id = i.run_id WHERE r.bot_id = ? AND r.status = 'running' AND r.error_code = 'outbox_pending' AND i.retry_at <= ? ORDER BY i.retry_at LIMIT 1",
          )
          .get(this.bot, Date.now())
      }
      if (!active) {
        const pending = this.db
          .prepare(
            `SELECT e.*, h.window_id FROM harness_inputs h JOIN events e ON e.id = h.event_id
             WHERE e.bot_id = ? AND h.eligible_at <= ? AND ${excludeTaskReviews}
             ORDER BY (e.source_id = 'ds-dot.chat' AND json_extract(e.payload, '$.response_lane') = 'immediate') DESC, e.sequence LIMIT 16`,
          )
          .all(this.bot, new Date().toISOString())
        const batch: InboxEvent[] = []
        for (const row of pending) {
          const event = decodeEvent(row)
          if (event.payload.response_lane === 'immediate' && event.source_id === chatSource) {
            if (!batch.length) batch.push(event)
            break
          }
          if (
            batch.length &&
            (!row.window_id ||
              row.window_id !== pending[0]!.window_id ||
              event.payload.cli ||
              batch[0]!.payload.cli ||
              event.type !== batch[0]!.type ||
              event.source_id !== batch[0]!.source_id)
          ) {
            break
          }
          batch.push(event)
        }
        if (batch.length) {
          const id = randomUUID()
          this.db.prepare("INSERT INTO runs(id, bot_id, status, claimed_at) VALUES(?, ?, 'claimed', ?)").run(id, this.bot, new Date().toISOString())
          const member = this.db.prepare(
            `INSERT INTO run_events(event_id, run_id, dispatch_mode, dispatch_value, eligible_at, window_id)
             SELECT event_id, ?, dispatch_mode, dispatch_value, eligible_at, window_id FROM harness_inputs WHERE event_id = ?`,
          )
          const dequeue = this.db.prepare('DELETE FROM harness_inputs WHERE event_id = ?')
          for (const event of batch) {
            member.run(id, event.id)
            dequeue.run(event.id)
          }
          if (isImmediateRun(batch[0]!)) {
            this.db.prepare('INSERT INTO immediate_responses(run_id) VALUES(?)').run(id)
            if (batch[0]!.source_id === chatSource) this.inbox.attachImmediate(id)
          }
          active = { id }
        }
      }
      this.db.exec('COMMIT')
      return active ? String(active.id) : undefined
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  start(id: string, reviews: TaskReviews): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const updated = this.db
        .prepare("UPDATE runs SET status = 'running', started_at = ?, worker_pid = ? WHERE bot_id = ? AND id = ? AND status = 'claimed'")
        .run(new Date().toISOString(), process.pid, this.bot, id).changes
      if (updated) {
        const { run, events } = this.get(id)
        const state = run.task_id && stateFor(this.db, this.bot, run.task_id)
        if (state && state.execution_run_id === id) {
          advance(this.db, state, 'running', id, 'start', state.text, state.next, events.map(e => e.id))
          reviews.start(state.task_id, id)
        }
      }
      this.db.exec('COMMIT')
      return !!updated
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  bind(id: string, session: string) {
    this.db.prepare("UPDATE runs SET session_id = ? WHERE id = ? AND bot_id = ? AND status = 'running'").run(session, id, this.bot)
  }

  finish(
    id: string,
    status: 'completed' | 'failed' | 'unconfirmed',
    result: { session_id: string; text: string } | null,
    error: string | null,
    session?: string | null,
    decision: 'published' | 'silent' | null = null,
  ) {
    return this.db
      .prepare(
        "UPDATE runs SET status = ?, finished_at = ?, session_id = ?, result = ?, error_code = ?, output_decision = ?, worker_pid = NULL WHERE bot_id = ? AND id = ? AND status = 'running'",
      )
      .run(
        status,
        new Date().toISOString(),
        result?.session_id ?? session ?? null,
        result ? JSON.stringify(result) : null,
        error,
        decision,
        this.bot,
        id,
      )
  }

  restoreResult(id: string, result: { session_id: string; text: string }) {
    this.db
      .prepare("UPDATE runs SET result = ? WHERE id = ? AND bot_id = ? AND status = 'completed' AND result IS NULL")
      .run(JSON.stringify(result), id, this.bot)
  }

  publish(id: string, result: Result, decision: Decision, seq: number) {
    if (
      decision.version !== 1 ||
      !Number.isSafeInteger(seq) ||
      !Array.isArray(decision.messages) ||
      decision.messages.some(text => typeof text !== 'string') ||
      decision.messages.join('\n\n') !== result.text ||
      (!decision.messages.length && result.attachments?.length)
    ) {
      throw new Error('Invalid Run output')
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const record = this.get(id).run
      if (record.status === 'running' && record.session_id === result.session_id) {
        this.outbox.publishGroup(id, result, decision, seq)
        if (!this.finish(id, 'completed', result, null, result.session_id, decision.messages.length ? 'published' : 'silent').changes) {
          throw new Error('Run completion was not recorded')
        }
      } else {
        const group = this.outbox.readGroup(id)
        const texts = group?.items.map(item => item.parts.filter(p => p.type === 'text').map(p => p.text).join('')) ?? []
        if (
          record.status !== 'completed' ||
          record.result !== JSON.stringify(result) ||
          JSON.stringify(texts) !== JSON.stringify(decision.messages) ||
          (group && group.items[0]?.message_id !== result.session_id + ':' + seq)
        ) {
          throw new Error('Conflicting Run publication')
        }
      }
      const group = this.outbox.readGroup(id)
      this.db.exec('COMMIT')
      return group
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // Foreground immediate response helpers
  responseVersion(id: string): number {
    const row = this.db
      .prepare("SELECT (SELECT count(*) FROM run_events WHERE run_id = r.id) AS n FROM runs r WHERE r.id = ? AND r.bot_id = ? AND r.status = 'running'")
      .get(id, this.bot)
    return row ? Number(row.n) : -1
  }

  stopResponse(id: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { run, events } = this.get(id)
      if (events[0]?.source_id !== chatSource || events[0].payload.response_lane !== 'immediate') {
        throw new InboxError(409, 'not_immediate_chat', 'Expected an immediate chat Run')
      }
      const stopped = this.db
        .prepare("UPDATE runs SET status = 'failed', finished_at = ?, worker_pid = NULL, error_code = 'stopped_by_user' WHERE id = ? AND bot_id = ? AND status IN ('claimed', 'running')")
        .run(new Date().toISOString(), id, this.bot)
      this.db.exec('COMMIT')
      return { run_id: id, stopped: !!stopped.changes || run.error_code === 'stopped_by_user' }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  loopState(id: string, maxRounds: number, timeoutMs: number, receivedAt?: string) {
    this.db
      .prepare('UPDATE immediate_responses SET loop_deadline = ?, loop_limit = ? WHERE run_id = ? AND loop_deadline IS NULL')
      .run((receivedAt ? Date.parse(receivedAt) : Date.now()) + timeoutMs, maxRounds, id)
    const row = this.db.prepare('SELECT * FROM immediate_responses WHERE run_id = ?').get(id)!
    return {
      rounds: Number(row.loop_rounds),
      deadline: Number(row.loop_deadline),
      limit: Number(row.loop_limit),
      evidence: row.evidence ? JSON.parse(String(row.evidence)) : null,
      composed: row.composed ? (JSON.parse(String(row.composed)) as string[]) : null,
    }
  }

  reserveRound(id: string, softDeadline = false): boolean {
    return !!this.db
      .prepare(
        'UPDATE immediate_responses SET loop_rounds = loop_rounds + 1 WHERE run_id = ? AND evidence IS NULL AND loop_rounds < loop_limit AND (? OR loop_deadline > ?)',
      )
      .run(id, Number(softDeadline), Date.now()).changes
  }

  canResumeResponse(id: string): boolean {
    // A sealed response can be delivered without inference. Otherwise an effect
    // may already have happened outside this process; never replay it on restart.
    return !this.db.prepare(`SELECT 1 FROM immediate_responses i
      WHERE i.run_id=? AND i.evidence IS NULL AND i.composed IS NULL AND (
        EXISTS(SELECT 1 FROM foreground_actions a WHERE a.run_id=i.run_id) OR
        EXISTS(SELECT 1 FROM deferred_bash_calls d WHERE d.run_id=i.run_id AND d.consumed=1))`).get(id)
  }

  beginAction(id: string, key: string, name: string) {
    const inserted = this.db.prepare('INSERT OR IGNORE INTO foreground_actions VALUES(?, ?, ?, NULL)').run(id, key, name)
    if (inserted.changes) return undefined
    const row = this.db.prepare('SELECT outcome FROM foreground_actions WHERE run_id = ? AND action_key = ?').get(id, key)!
    return row.outcome === null
      ? { isError: true, content: [{ type: 'text', text: 'Previous execution outcome is unknown.' }] }
      : JSON.parse(String(row.outcome))
  }

  finishAction(id: string, key: string, result: unknown) {
    this.db
      .prepare('UPDATE foreground_actions SET outcome = ? WHERE run_id = ? AND action_key = ?')
      .run(JSON.stringify(result), id, key)
  }

  publishProgress(id: string, version: number, session: string, text: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { run, events } = this.get(id)
      if (
        run.status === 'running' &&
        events.length === version &&
        events.every(event => event.source_id === chatSource && event.type === 'chat.message') &&
        !this.outbox.readGroup(id, 'quick') &&
        !this.outbox.readGroup(id) &&
        text.trim()
      ) {
        this.outbox.publishGroup(id, { session_id: session, text }, { version: 1, messages: [text] }, events.at(-1)!.sequence, 'quick')
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  progressReceipt(id: string) {
    return this.db
      .prepare(
        `SELECT g.run_id, g.published_at, i.payload_json->>'$[0].text' AS text
         FROM outbox_groups g JOIN outbox_items i USING(group_id)
         WHERE g.bot_id = ? AND g.run_id = ? AND g.output_key = 'quick'`,
      )
      .get(this.bot, id)
  }

  actionReceipts(id: string) {
    return this.db
      .prepare('SELECT name, outcome FROM foreground_actions WHERE run_id = ? ORDER BY rowid')
      .all(id)
      .map(row => {
        const outcome = row.outcome === null ? null : JSON.parse(String(row.outcome))
        return {
          name: String(row.name),
          status: outcome === null ? 'unknown' : outcome.isError ? 'failed' : 'succeeded',
          attachments: (outcome?.attachments ?? []) as Attachment[],
        }
      })
  }

  loopReceipts(id: string) {
    return this.db
      .prepare(
        `SELECT op_key, task_id, summary, CASE WHEN EXISTS(SELECT 1 FROM task_progress p
           WHERE p.task_id = o.task_id AND p.kind = 'user_stopped' AND EXISTS(SELECT 1 FROM json_each(p.event_ids) j
           JOIN run_events m ON m.event_id = j.value WHERE m.run_id = o.run_id)) THEN 'stopped'
           WHEN json_extract(fingerprint, '$[0]') IS NOT NULL THEN 'supplement_registered' ELSE 'registered' END AS disposition
         FROM response_operations o WHERE run_id = ? ORDER BY rowid`,
      )
      .all(id)
  }

  sealResponse(id: string, version: number, evidence: unknown): boolean {
    return !!this.db
      .prepare(
        'UPDATE immediate_responses SET evidence = ? WHERE run_id = ? AND evidence IS NULL AND (SELECT count(*) FROM run_events WHERE run_id = ?) = ?',
      )
      .run(JSON.stringify(evidence), id, id, version).changes
  }

  saveComposition(id: string, messages: string[]) {
    this.db
      .prepare('UPDATE immediate_responses SET composed = coalesce(composed, ?) WHERE run_id = ? AND evidence IS NOT NULL')
      .run(JSON.stringify(messages), id)
  }

  deferComposition(id: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare("UPDATE runs SET error_code = 'outbox_pending' WHERE id = ? AND status = 'running'").run(id)
      this.db.prepare('UPDATE immediate_responses SET retry_at = ? WHERE run_id = ?').run(Date.now() + 5000, id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  immediateHistory() {
    return this.db
      .prepare(
        `SELECT r.id, r.rowid AS run_order, r.result, q.group_id AS quick_group, i.history_anchor, i.published_after, e.id AS event_id, e.type, e.sequence, e.source_event_id, e.received_at,
           json_extract(e.payload, '$.text') AS text, json_extract(e.payload, '$.attachments') AS attachments, json_extract(e.payload, '$.quote') AS quote, json_extract(e.payload, '$.tagged') AS tagged
         FROM immediate_responses i JOIN runs r ON r.id = i.run_id JOIN run_events m ON m.run_id = r.id
         LEFT JOIN outbox_groups q ON q.run_id = r.id AND q.output_key = 'quick'
         JOIN events e ON e.id = m.event_id WHERE r.bot_id = ? AND i.history_anchor IS NOT NULL
         ORDER BY e.sequence`,
      )
      .all(this.bot)
  }

  anchorResponse(id: string, anchor: number) {
    this.db.prepare('UPDATE immediate_responses SET history_anchor = coalesce(history_anchor, ?) WHERE run_id = ?').run(anchor, id)
  }

  failResponse(id: string, version: number, code: string, detail?: { stage: string; reason: string }): boolean {
    return !!this.db
      .prepare(
        `UPDATE runs SET status = 'failed', error_code = ?, response_failure = ?, finished_at = ?, worker_pid = NULL
         WHERE bot_id = ? AND id = ? AND status = 'running'
           AND (SELECT count(*) FROM run_events WHERE run_id = runs.id) = ?`,
      )
      .run(code, detail ? JSON.stringify({ ...detail, input_version: version }) : null, new Date().toISOString(), this.bot, id, version).changes
  }
}
