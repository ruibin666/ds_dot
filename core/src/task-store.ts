import type { DatabaseSync } from 'node:sqlite'
import { InboxError, type Attachment, type InboxEvent, type TaskState, type TaskStatus } from './types.ts'

export const excludeTaskReviews = `NOT EXISTS(SELECT 1 FROM task_reviews tr WHERE tr.event_id = e.id)`

export function stateFor(db: DatabaseSync, bot: string, task: string): TaskState | undefined {
  return db.prepare('SELECT * FROM task_state WHERE task_id = ? AND bot_id = ?').get(task, bot) as TaskState | undefined
}

// The caller holds BEGIN IMMEDIATE across the snapshot, journal entry and dispatch.
export function advance(
  db: DatabaseSync,
  state: TaskState,
  status: TaskStatus,
  run: string,
  kind: string,
  text: string,
  next: string,
  events: string[],
  attachments: Attachment[] = [],
  callId: string | null = null,
  currentRun = run,
) {
  const now = new Date().toISOString()
  const version = state.version + 1
  const changed = db
    .prepare('UPDATE task_state SET status = ?, version = ?, execution_run_id = ?, text = ?, next = ?, updated_at = ? WHERE task_id = ? AND version = ?')
    .run(status, version, currentRun, text, next, now, state.task_id, state.version)
  if (!changed.changes) throw new Error('Task version changed')
  db.prepare('INSERT INTO task_progress VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    state.task_id,
    version,
    run,
    kind,
    text,
    next,
    JSON.stringify(attachments),
    callId,
    JSON.stringify(events),
    now,
  )
  return version
}

export function commissionMessages(db: DatabaseSync, bot: string, source: string, task: string, through: number) {
  const rows = db
    .prepare(
      `WITH requests AS (
          SELECT payload FROM events WHERE bot_id = ? AND source_id = ? AND type = 'task.request'
            AND payload->>'task_id' = ? AND sequence <= ?
        ), sources AS (
          SELECT ids.value AS event_id FROM requests, json_each(requests.payload, '$.event_ids') ids
          UNION SELECT m.event_id FROM requests JOIN run_events m ON m.run_id = requests.payload->>'origin_run_id'
            WHERE json_type(requests.payload, '$.event_ids') IS NULL
        )
        SELECT msg.id AS event_id, msg.sequence, msg.payload->>'text' AS text, msg.payload->'attachment_ids' AS attachments
        FROM sources JOIN events msg ON msg.id = sources.event_id
        WHERE msg.bot_id = ? AND msg.source_id = 'ds-dot.chat' AND msg.type = 'chat.message' ORDER BY msg.sequence`,
    )
    .all(bot, source, task, through, bot)
  return rows.map(row => ({
    event_id: String(row.event_id),
    sequence: Number(row.sequence),
    text: String(row.text),
    attachment_ids: JSON.parse(String(row.attachments ?? '[]')) as string[],
  }))
}

export function originalWork(db: DatabaseSync, bot: string, source: string, task: string) {
  const request = db
    .prepare(
      `SELECT coalesce(w.work_id, e.payload->>'origin_run_id') AS work_id
       FROM events e LEFT JOIN work_turns w ON w.run_id = e.payload->>'origin_run_id'
       WHERE e.bot_id = ? AND e.source_id = ? AND e.type = 'task.request' AND e.payload->>'task_id' = ?
       ORDER BY e.sequence LIMIT 1`,
    )
    .get(bot, source, task)
  return request?.work_id
}

type CreateReview = (key: string, payload: Record<string, unknown>, seconds: number) => InboxEvent

export class TaskReviews {
  constructor(
    private readonly db: DatabaseSync,
    private readonly bot: string,
    private readonly source: string,
    private readonly create: CreateReview,
  ) {}

  start(task: string, run: string) {
    this.schedule(task, run, 1, 300)
  }

  private schedule(task: string, run: string, ordinal: number, seconds: number) {
    const event = this.create(
      JSON.stringify(['task.review', task, run, ordinal]),
      { task_id: task, execution_run_id: run, review_number: ordinal },
      seconds,
    )
    this.db
      .prepare(
        `INSERT INTO task_reviews(event_id, execution_run_id, ordinal, delay_seconds, eligible_at)
         SELECT event_id, ?, ?, ?, eligible_at FROM harness_inputs WHERE event_id = ?`,
      )
      .run(run, ordinal, seconds, event.id)
  }

  takeCheckpointRequest(run: string) {
    const changed = this.db
      .prepare(
        `UPDATE task_checkpoint_requests SET delivered_at = ?
         WHERE execution_run_id = ? AND delivered_at IS NULL AND checkpoint_version = (
           SELECT coalesce(max(p.version), 0) FROM task_state s JOIN runs r ON r.id = s.execution_run_id
           LEFT JOIN task_progress p ON p.task_id = s.task_id AND p.execution_run_id = r.id AND p.kind = 'progress'
           WHERE r.id = ? AND s.bot_id = ? AND r.status = 'running' AND s.status = 'running'
             AND NOT EXISTS(SELECT 1 FROM task_seals WHERE run_id = r.id)
           GROUP BY r.id)`,
      )
      .run(new Date().toISOString(), run, run, this.bot)
    return changed.changes > 0
  }

  consumeDue(workerActive: (task: string) => boolean) {
    const due = this.db.prepare(
      `SELECT tr.*, r.task_id, r.status AS run_status,
         s.status AS task_status, s.execution_run_id AS current_run, s.version
       FROM task_reviews tr JOIN events e ON e.id = tr.event_id
       JOIN harness_inputs h ON h.event_id = e.id
       JOIN runs r ON r.id = tr.execution_run_id AND r.bot_id = e.bot_id
       LEFT JOIN task_state s ON s.bot_id = r.bot_id AND s.task_id = r.task_id
       WHERE e.bot_id = ? AND e.source_id = ? AND e.type = 'task.review'
         AND tr.consumed_at IS NULL AND h.eligible_at <= ?
       ORDER BY h.eligible_at, e.sequence LIMIT 1`,
    )
    const now = new Date().toISOString()
    if (!due.get(this.bot, this.source, now)) return false
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const row = due.get(this.bot, this.source, now)
      if (!row) {
        this.db.exec('COMMIT')
        return false
      }
      const run = String(row.execution_run_id)
      const task = String(row.task_id)
      const ordinal = Number(row.ordinal)
      let outcome: string
      let nextDelay: number | undefined
      if (row.current_run !== run || row.task_status !== 'running' || row.run_status !== 'running') {
        outcome =
          row.current_run !== run && row.task_status === 'running'
            ? 'execution_changed'
            : String(row.task_status ?? row.run_status)
      } else if (!workerActive(task)) {
        outcome = 'awaiting_session_reconciliation'
      } else {
        const prior = this.db
          .prepare('SELECT observed_version FROM task_reviews WHERE execution_run_id = ? AND ordinal = ?')
          .get(run, ordinal - 1)
        const checkpoint = this.db
          .prepare("SELECT max(version) AS version FROM task_progress WHERE task_id = ? AND execution_run_id = ? AND kind = 'progress'")
          .get(task, run)
        const checkpointVersion = Number(checkpoint?.version ?? 0)
        const changed = checkpointVersion > Number(prior?.observed_version ?? 0)
        if (!changed) {
          this.db
            .prepare(
              `INSERT INTO task_checkpoint_requests(execution_run_id, checkpoint_version, review_event_id)
               SELECT ?, ?, ? WHERE NOT EXISTS(SELECT 1 FROM task_seals WHERE run_id = ?)
               ON CONFLICT(execution_run_id, checkpoint_version) DO NOTHING`,
            )
            .run(run, checkpointVersion, row.event_id!, run)
        }
        outcome = changed ? 'new_checkpoint' : 'no_new_progress'
        nextDelay = ordinal === 1 || changed ? 600 : 1200
      }
      this.db
        .prepare('UPDATE task_reviews SET consumed_at = ?, outcome = ?, observed_version = ? WHERE event_id = ?')
        .run(now, outcome, row.version ?? null, row.event_id!)
      this.db.prepare('DELETE FROM harness_inputs WHERE event_id = ?').run(row.event_id!)
      if (nextDelay !== undefined) this.schedule(task, run, ordinal + 1, nextDelay)
      this.db.exec('COMMIT')
      return true
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}

export class TaskStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly bot: string,
    private readonly agentSource: () => string,
  ) {}

  activeTasks() {
    return this.db
      .prepare(
        `SELECT r.id, r.task_id, json_extract(e.payload, '$.instruction') AS instruction
         FROM runs r JOIN run_events m ON m.run_id = r.id JOIN events e ON e.id = m.event_id
         WHERE r.bot_id = ? AND r.task_id IS NOT NULL AND r.status IN ('claimed', 'running')
           AND (r.error_code IS NOT 'approval_pending' OR EXISTS(SELECT 1 FROM deferred_bash_calls d
             JOIN deferred_decisions a ON a.id=d.approval_id WHERE d.run_id=r.id AND a.status!='pending')) ORDER BY r.rowid`,
      )
      .all(this.bot)
  }

  commission(task: string, through: number) {
    const state = stateFor(this.db, this.bot, task)
    if (!state) throw new InboxError(404, 'unknown_task_id', 'Unknown task')
    const source = this.agentSource()
    return {
      task_id: task,
      work_id: originalWork(this.db, this.bot, source, task),
      original_goal: state.goal,
      messages: commissionMessages(this.db, this.bot, source, task, through),
      latest_checkpoint: state.text,
      next: state.next,
      version: state.version,
    }
  }

  listTasks(status = 'all', limit = 10, cursor = '') {
    if (
      !['all', 'queued', 'running', 'waiting_user', 'completed', 'failed', 'unconfirmed', 'stopped'].includes(status) ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 50
    ) {
      throw new InboxError(400, 'invalid_request', 'Invalid task page')
    }
    const [time, id, ...extra] = cursor.split('|')
    if (cursor && (!time || !id || extra.length)) {
      throw new InboxError(400, 'invalid_request', 'Invalid task cursor')
    }
    const rows = this.db
      .prepare(
        `SELECT task_id, effective_status AS status, updated_at, substr(coalesce(nullif(
           (SELECT summary FROM response_operations WHERE task_id = s.task_id ORDER BY rowid LIMIT 1), ''), goal), 1, 200) AS subject,
           substr(text, 1, 160) AS latest
         FROM (SELECT s.*, CASE WHEN p.kind = 'user_stopped' THEN 'stopped' ELSE s.status END AS effective_status
               FROM task_state s LEFT JOIN task_progress p USING(task_id, version)) s
         WHERE bot_id = ? AND (? = 'all' OR effective_status = ?)
           AND (? = '' OR (updated_at, task_id) < (?, ?))
         ORDER BY updated_at DESC, task_id DESC LIMIT ?`,
      )
      .all(this.bot, status, status, cursor, time ?? '', id ?? '', limit + 1)
    const items = rows.slice(0, limit)
    const last = items.at(-1)
    return { items, next_cursor: rows.length > limit && last ? last.updated_at + '|' + last.task_id : null }
  }

  snapshots(activeOnly = false) {
    this.db.exec('BEGIN')
    try {
      const pendingFinal =
        "EXISTS(SELECT 1 FROM task_notifications n WHERE n.task_id = s.task_id AND n.status = 'pending' AND n.kind = 'complete')"
      const states = this.db
        .prepare(
          `SELECT s.*, CASE WHEN p.kind = 'user_stopped' THEN 'stopped' ELSE s.status END AS status,
             (${pendingFinal}) AS final_pending,
             substr((SELECT op.summary FROM response_operations op WHERE op.task_id = s.task_id ORDER BY op.rowid LIMIT 1), 1, 200) AS subject
           FROM task_state s LEFT JOIN task_progress p USING(task_id, version)
           WHERE bot_id = ? ${activeOnly ? `AND (status IN ('queued', 'running', 'waiting_user') OR (status = 'completed' AND ${pendingFinal}))` : ''}
           ORDER BY updated_at DESC, s.rowid DESC`,
        )
        .all(this.bot) as TaskState[]
      if (!states.length) {
        this.db.exec('COMMIT')
        return []
      }
      const deliveries = this.db
        .prepare(
          `SELECT json_extract(e.payload, '$.task_id') AS task_id, i.payload_json
           FROM outbox_groups g JOIN outbox_items i USING(group_id) JOIN run_events m ON m.run_id = g.run_id
           JOIN events e ON e.id = m.event_id
           WHERE g.bot_id = ? AND e.source_id = ? AND e.type IN ('task.result', 'task.progress')
           ${activeOnly ? "AND json_extract(e.payload, '$.task_id') IN (SELECT task_id FROM task_state WHERE bot_id = g.bot_id AND status IN ('queued', 'running', 'waiting_user'))" : ''}
           ORDER BY g.sequence, i.position`,
        )
        .all(this.bot, this.agentSource())
      const filesByTask = new Map<string, Map<string, Attachment>>()
      for (const row of deliveries) {
        const task = String(row.task_id)
        for (const part of JSON.parse(String(row.payload_json))) {
          if (part.type !== 'attachment') continue
          const files = filesByTask.get(task) ?? new Map<string, Attachment>()
          files.set(part.attachment.attachment_id, part.attachment)
          filesByTask.set(task, files)
        }
      }
      this.db.exec('COMMIT')
      return states.map(state => ({ ...state, attachments: [...(filesByTask.get(state.task_id)?.values() ?? [])] }))
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  supersedeNotifications(task: string, all = true, questions = false) {
    if (all) {
      this.db.prepare("UPDATE task_notifications SET status = 'superseded' WHERE task_id = ? AND status = 'pending'").run(task)
    } else {
      this.db
        .prepare(
          `UPDATE task_notifications SET status = 'superseded' WHERE task_id = ? AND status = 'pending'
           AND (kind = 'progress' OR (? AND kind = 'waiting_user'))`,
        )
        .run(task, Number(questions))
    }
    this.db
      .prepare("DELETE FROM harness_inputs WHERE event_id IN (SELECT event_id FROM task_notifications WHERE task_id = ? AND status = 'superseded')")
      .run(task)
  }
}
