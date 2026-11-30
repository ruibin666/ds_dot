import { readAccountProactiveConfig, evaluateProactiveGate } from '../../dsh-cli/packages/personal-agent/lib/proactive/account-proactive.js'
import { scanProactive } from '../../dsh-cli/packages/personal-agent/lib/proactive/host.js'
import { TrackingStore } from '../../dsh-cli/packages/personal-agent/lib/proactive/tracking-store.js'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  advance,
  chatSource,
  commissionMessages,
  InboxError,
  InboxStore,
  label,
  nextEligibleTimestamp,
  normalized,
  offsetInstant,
  openCoreDatabase,
  originalWork,
  OutboxStore,
  receiptDetail,
  resolveCalendarInstant,
  RunStore,
  stateFor,
  TaskReviews,
  TaskStore,
  Timers,
  ApprovalStore,
  InteractionStore,
  type CheckpointKind,
  type Decision,
  type DispatchRequest,
  type EventInput,
  type Fields,
  type Handoff,
  type InboxEvent,
  type InboxOwner,
  type Ingress,
  type Result,
  type Run,
  type SourceInput,
  type TaskState,
} from '../../core/lib/index.js'
import { accountMemory, type AppliedMemory } from '../../memory/lib/global.js'
import {
  cancelledScheduleNotice,
  initCalendarSchema,
  RecurringReminders,
  scheduleClock,
  ScheduleChecks,
  Schedules,
  ScheduleWork,
} from '../../calendar/lib/index.js'
import type { Attachment } from './attachments.ts'
import { WorkRecord } from './work-record.ts'

export { chatSource, InboxError }
export type { EventInput, Handoff, InboxEvent, InboxOwner, Run, SourceInput }

export function openInbox(accountDirectory: string): DatabaseSync {
  return openCoreDatabase(accountDirectory, initCalendarSchema)
}

/**
 * Product-level Inbox facade combining core persistence stores with Calendar and Memory orchestration.
 * Open with directories resolved from the product identity, never from an event envelope.
 */
export class EventInbox {
  private readonly db: DatabaseSync
  private readonly bot: string
  private readonly account: string
  private readonly inboxStore: InboxStore
  private readonly outboxStore: OutboxStore
  private readonly runStore: RunStore
  private readonly taskStore: TaskStore
  private readonly trackingStore: TrackingStore
  readonly interactions: InteractionStore
  private readonly approvalStore: ApprovalStore

  constructor(private owner: InboxOwner) {
    if (dirname(owner.botDirectory) !== join(owner.accountDirectory, 'bots')) {
      throw new Error('Invalid inbox owner')
    }
    this.account = basename(owner.accountDirectory)
    this.bot = basename(owner.botDirectory)
    this.db = openInbox(owner.accountDirectory)
    this.inboxStore = new InboxStore(this.db, this.account, this.bot)
    this.outboxStore = new OutboxStore(this.db, this.account, this.bot)
    this.runStore = new RunStore(this.db, this.bot, this.inboxStore, this.outboxStore)
    this.taskStore = new TaskStore(this.db, this.bot, () => this.inboxStore.agentSource())
    this.trackingStore = new TrackingStore(this.db, this.account, this.bot)
    this.approvalStore = new ApprovalStore(this.db, this.account, this.bot, request => {
      const event = this.inboxStore.taskEvent('approval:' + request.id, 'approval.resolved', {
        approval_id: request.id, run_id: request.run_id, decision: request.status,
      })
      // The decision wakes the original run via deferred_bash_calls, not a new chat turn.
      this.db.prepare('DELETE FROM harness_inputs WHERE event_id=?').run(event.id)
    })
    this.interactions = new InteractionStore(this.db,this.account,this.bot,this.approvalStore)
  }

  [Symbol.dispose]() {
    this.db.close()
  }

  // ---- Event Inbox delegation ----
  get(id: string) { return this.inboxStore.get(id) }
  list(after = 0, limit = 50, withReceipt = false) { return this.inboxStore.list(after, limit, withReceipt) }
  sources() { return this.inboxStore.sources() }
  registerSource(body: SourceInput) { return this.inboxStore.registerSource(body) }
  append(body: EventInput, ingress: Ingress = 'internal') { return this.inboxStore.append(body, ingress) }
  chatEvent(id: string) { return this.inboxStore.chatEvent(id) }
  nextEligible() { return nextEligibleTimestamp(this.db, this.bot) }

  acceptChat(id: string, job: import('./queue.ts').Job, floor: number, ingress: Ingress = 'internal') {
    this.inboxStore.storeSource({ id: chatSource, kind: 'chat', display_name: 'Dot chat' })
    const { ids, ...options } = job
    const immediate =
      job.onboarding || process.env.DS_DOT_IMMEDIATE_RESPONSE === '1' &&
      (!job.cli || (!job.cli.patches.length && job.cli.args.every(arg => arg === '--json' || arg === '-' || arg === job.text)))
    const prior = this.chatEvent(id)
    if (prior) {
      return {
        inserted: false,
        matches: prior.payload.text === job.text && JSON.stringify(prior.payload.attachment_ids) === JSON.stringify(job.ids),
        sequence: prior.sequence,
      }
    }
    try {
      const { event, inserted } = this.inboxStore.write(
        {
          source_id: chatSource,
          source_event_id: id,
          type: job.onboarding ? 'onboarding.greeting' : 'chat.message',
          payload: { ...options, attachment_ids: ids, ...(immediate ? { response_lane: 'immediate' } : {}) },
        },
        floor,
        immediate ? 'gateway' : ingress,
      )
      return { inserted, matches: true, sequence: event.sequence }
    } catch (error) {
      if (error instanceof InboxError && error.code === 'event_conflict') {
        return { inserted: false, matches: false, sequence: 0 }
      }
      throw error
    }
  }

  createAgentEvent(runId: string, callId: string, instruction: string, request: DispatchRequest = {}) {
    const run = this.run(runId).run
    if (run.status !== 'running') throw new InboxError(409, 'inactive_run', 'Origin Run must be running')
    const source = this.inboxStore.agentSource()
    this.inboxStore.storeSource({ id: source, kind: 'agent', display_name: 'Dot Agent' })
    const body = {
      source_id: source,
      source_event_id: JSON.stringify([runId, label(callId, 'call ID')]),
      type: 'agent.event',
      payload: { instruction: label(instruction, 'instruction'), origin_run_id: runId },
    }
    const { event } = this.inboxStore.write(body, 0, 'internal', request)
    return { event_id: event.id, dispatch: this.receipt(event.id).dispatch }
  }

  // ---- Run & Outbox delegation ----
  runs() { return this.runStore.list() }
  run(id: string) { return this.runStore.get(id) }
  progress(id: string) { return this.runStore.progress(id) }
  start(id: string) { return this.runStore.start(id, this.reviews) }
  bind(id: string, session: string) { this.runStore.bind(id, session) }
  finish(
    id: string,
    status: 'completed' | 'failed' | 'unconfirmed',
    result: { session_id: string; text: string } | null,
    error: string | null,
    session?: string | null,
    decision: 'published' | 'silent' | null = null,
  ) {
    return this.runStore.finish(id, status, result, error, session, decision)
  }
  restoreResult(id: string, result: { session_id: string; text: string }) { this.runStore.restoreResult(id, result) }
  notificationEpoch() {
    this.db.exec('CREATE TABLE IF NOT EXISTS notification_epoch (singleton INTEGER PRIMARY KEY, id TEXT NOT NULL)')
    this.db.prepare('INSERT OR IGNORE INTO notification_epoch VALUES(1,?)').run(randomUUID())
    return String(this.db.prepare('SELECT id FROM notification_epoch WHERE singleton=1').get()!.id)
  }

  notificationStartSequence() {
    const row = this.db.prepare('SELECT min(sequence) AS n FROM outbox_groups WHERE bot_id=? AND published_at>=?').get(this.bot, new Date(Date.now() - 86400000).toISOString())
    return row?.n == null ? this.latestOutputSequence() : Math.max(0, Number(row.n) - 1)
  }

  latestOutputSequence() {
    return Number(this.db.prepare('SELECT coalesce(max(sequence), 0) AS sequence FROM outbox_groups WHERE bot_id = ? AND account_id = ?').get(this.bot, this.account)?.sequence ?? 0)
  }
  outputs(after = 0, limit = 50) { return this.outboxStore.list(after, limit) }
  group(runId: string, key = 'final') { return this.outboxStore.readGroup(runId, key) }
  publish(id: string, result: Result, decision: Decision, seq: number) { return this.runStore.publish(id, result, decision, seq) }

  claim() {
    this.approvals.expire()
    return this.runStore.claim(
      event =>
        this.isScheduleWork(event) ||
        this.isOutboxDelivery(event) ||
        (event.source_id === chatSource && event.payload.response_lane === 'immediate'),
    )
  }

  responseVersion(id: string) { return this.runStore.responseVersion(id) }
  stopResponse(id: string) { return this.runStore.stopResponse(id) }
  loopState(id: string, maxRounds: number, timeoutMs: number, receivedAt?: string) {
    return this.runStore.loopState(id, maxRounds, timeoutMs, receivedAt)
  }
  reserveRound(id: string, softDeadline = false) { return this.runStore.reserveRound(id, softDeadline) }
  canResumeResponse(id: string) { return this.runStore.canResumeResponse(id) }
  beginAction(id: string, key: string, name: string) { return this.runStore.beginAction(id, key, name) }
  finishAction(id: string, key: string, result: unknown) { this.runStore.finishAction(id, key, result) }
  publishProgress(id: string, version: number, session: string, text: string) {
    this.runStore.publishProgress(id, version, session, text)
  }
  progressReceipt(id: string) { return this.runStore.progressReceipt(id) }
  actionReceipts(id: string) { return this.runStore.actionReceipts(id) }
  loopReceipts(id: string) { return this.runStore.loopReceipts(id) }
  sealResponse(id: string, version: number, evidence: unknown) { return this.runStore.sealResponse(id, version, evidence) }
  saveComposition(id: string, messages: string[]) { this.runStore.saveComposition(id, messages) }
  deferComposition(id: string) { this.runStore.deferComposition(id) }
  immediateHistory() { return this.runStore.immediateHistory() }
  anchorResponse(id: string, anchor: number) { this.runStore.anchorResponse(id, anchor) }
  failResponse(id: string, version: number, code: string, detail?: { stage: string; reason: string }) {
    return this.runStore.failResponse(id, version, code, detail)
  }

  // ---- Task & Review delegation ----
  get reviews() {
    return new TaskReviews(this.db, this.bot, this.inboxStore.agentSource(), (key, payload, seconds) =>
      this.inboxStore.taskEvent(key, 'task.review', payload, { dispatch_mode: 'delayed', dispatch_value: seconds }),
    )
  }
  activeTasks() { return this.taskStore.activeTasks() }
  listTasks(status = 'all', limit = 10, cursor = '') { return this.taskStore.listTasks(status, limit, cursor) }
  taskSnapshots(activeOnly = false) { return this.taskStore.snapshots(activeOnly) }
  taskCommission(task: string, through: number) { return this.taskStore.commission(task, through) }

  get tracking() {
    return this.trackingStore
  }

  get approvals() {
    return this.approvalStore
  }

  isTaskDelivery(event: InboxEvent) {
    return event.source_id === this.inboxStore.agentSource() && (event.type === 'task.result' || event.type === 'task.progress')
  }

  isProactiveCheck(event: InboxEvent) {
    return event.source_id === this.inboxStore.agentSource() && event.type === 'proactive.check'
  }

  isOutboxDelivery(event: InboxEvent) {
    return (
      this.isTaskDelivery(event) ||
      this.isProactiveCheck(event) ||
      (event.type === 'schedule.notice' && event.source_id === this.inboxStore.agentSource())
    )
  }

  scanProactive(now = new Date()): number {
    return scanProactive(this.trackingStore, this.inboxStore, this.owner.accountDirectory, now)
  }

  isScheduleWork(event: InboxEvent) {
    return (
      event.source_id === this.inboxStore.agentSource() &&
      (event.type === 'schedule.execute' || (event.type === 'task.result' && event.payload.agreement !== undefined))
    )
  }

  taskDeliveryRequests(event: InboxEvent) {
    if (!this.isTaskDelivery(event) || typeof event.payload.task_id !== 'string') return []
    return commissionMessages(this.db, this.bot, this.inboxStore.agentSource(), event.payload.task_id, event.sequence).map(row =>
      String(row.text),
    )
  }

  // ---- Calendar & Timer orchestration ----
  private get checks() {
    return new ScheduleChecks(this.db, this.owner.accountDirectory, this.bot, this.timers, {
      localInstant: resolveCalendarInstant,
      offsetInstant,
    })
  }

  prepareScheduleAttachment(action: string, upload: (path: string, data: Buffer) => Promise<Attachment>) {
    return this.checks.attachment(action, upload)
  }

  private get recurring() {
    return new RecurringReminders(this.db, this.timers, this.bot, resolveCalendarInstant)
  }

  get schedules() {
    return new Schedules(this.db, this.account, this.bot, this.checks, this.recurring, this.scheduleWork, run =>
      this.outboxStore.readGroup(run),
    )
  }

  ensureUiScheduleRun(): string {
    const id = `ui-schedule:${this.bot}`
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT OR IGNORE INTO runs(id, bot_id, status, claimed_at, started_at, finished_at, output_decision)
         VALUES(?, ?, 'completed', ?, ?, ?, 'silent')`,
      )
      .run(id, this.bot, now, now, now)
    return id
  }

  cancelTaskByUser(taskId: string, reason?: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const state = this.db
        .prepare('SELECT * FROM task_state WHERE bot_id = ? AND task_id = ?')
        .get(this.bot, taskId)
      if (!state) throw new InboxError(404, 'task_not_found', 'Task not found')
      const status = String(state.status)
      if (status === 'completed' || status === 'failed' || status === 'unconfirmed') {
        this.db.exec('COMMIT')
        return { task_id: taskId, status, text: String(state.text ?? ''), cancelled: false }
      }
      const now = new Date().toISOString()
      const message = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 500) : '任务已被用户手动取消。'
      const nextVersion = Number(state.version ?? 0) + 1
      const execRunId = String(state.execution_run_id)
      this.db
        .prepare(
          `UPDATE task_state
           SET status = 'failed', version = ?, text = ?, next = '', updated_at = ?
           WHERE bot_id = ? AND task_id = ?`,
        )
        .run(nextVersion, message, now, this.bot, taskId)
      this.db
        .prepare(
          `INSERT INTO task_progress(task_id, version, execution_run_id, kind, text, next, attachments, call_id, event_ids, created_at)
           VALUES(?, ?, ?, 'failed', ?, '', '[]', NULL, '[]', ?)`,
        )
        .run(taskId, nextVersion, execRunId, message, now)
      this.db
        .prepare(
          `UPDATE runs
           SET status = 'failed', finished_at = coalesce(finished_at, ?), error_code = coalesce(error_code, 'cancelled_by_user')
           WHERE bot_id = ? AND (id = ? OR task_id = ?) AND status IN ('claimed', 'running')`,
        )
        .run(now, this.bot, taskId, taskId)
      this.db
        .prepare(
          `UPDATE task_reviews
           SET consumed_at = ?, outcome = 'cancelled_by_user'
           WHERE execution_run_id IN (SELECT id FROM runs WHERE bot_id = ? AND (id = ? OR task_id = ?))
             AND consumed_at IS NULL`,
        )
        .run(now, this.bot, taskId, taskId)
      this.db.exec('COMMIT')
      return { task_id: taskId, status: 'failed', text: message, cancelled: true }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  get scheduleWork() {
    return new ScheduleWork(this.db, this.owner.accountDirectory)
  }

  private wakeWork(action: string, period: string, facts: Fields, taskEvent?: InboxEvent) {
    let wake = this.scheduleWork.prepareWake(action, period, this.bot, chatSource, facts)
    if (!wake) return undefined
    if (wake.previousEvent !== undefined) {
      if (!taskEvent || !this.db.prepare("SELECT 1 FROM task_notifications WHERE event_id = ? AND status = 'superseded'").get(wake.previousEvent)) {
        return wake.previousEvent
      }
      period = 'revision:' + taskEvent.id
      wake = this.scheduleWork.prepareWake(action, period, this.bot, chatSource, facts)
      if (!wake || wake.previousEvent !== undefined) return wake?.previousEvent
    }
    const event =
      taskEvent ??
      this.inboxStore.taskEvent(JSON.stringify(['schedule.execute', action, period]), 'schedule.execute', {
        text: wake.text,
        ...wake.execution,
      })
    if (taskEvent) {
      this.db.prepare('UPDATE events SET payload = json_patch(payload, ?) WHERE id = ?').run(JSON.stringify(wake.execution), event.id)
    }
    this.scheduleWork.recordWake(action, period, event.id)
    return event.id
  }

  get timers() {
    return new Timers(this.db, this.account, this.bot, (input, now) => {
      const event = this.inboxStore.write(input).event
      if (
        this.recurring.fire(
          String(input.subject),
          now,
          (action, original, due, instruction, zone, late, file) =>
            this.wakeWork(action, original, { due, zone, late, schedule_clock: scheduleClock(due, now, zone) }) ??
            this.inboxStore.taskEvent(JSON.stringify(['period', input.subject, original, action]), 'schedule.notice', {
              kind: 'schedule_notice',
              ...(file ? { period_file: file } : {}),
              observations: [
                { outcome: 'due', instruction, scheduled_at: due, time_zone: zone, schedule_clock: scheduleClock(due, now, zone), catch_up: late },
              ],
              fallback: [
                (late ? '补发 ' + new Date(due).toLocaleString('zh-CN', { timeZone: zone }) + ' 的提醒：' : '提醒时间到了：') + instruction,
              ],
              attachments: [],
            }).id,
        )
      ) {
        this.db.prepare('DELETE FROM harness_inputs WHERE event_id = ?').run(event.id)
        return event
      }
      const { linked, notices } = this.checks.observe('timer', String(input.subject), event.id, undefined, now)
      if (linked) this.db.prepare('DELETE FROM harness_inputs WHERE event_id = ?').run(event.id)
      const reminders = notices
        .map(n => ({ ...n, schedule_clock: this.checks.triggerClock(n.action, String(input.subject), now) }))
        .filter(n => !this.wakeWork(n.action, n.check_interval_seconds ? String(input.subject) : 'once', { observation: n, schedule_clock: n.schedule_clock }))
      if (reminders.length) {
        const fallback = reminders.map(n => {
          if (n.outcome === 'due' && n.occurrence_time) {
            return String(n.title) + '将于 ' + n.occurrence_time.start.replace('T', ' ') + '（' + n.occurrence_time.time_zone + '）开始。登记的提醒事项：' + n.instruction
          }
          if (n.outcome === 'due') return '提醒时间到了：' + n.instruction
          if (n.outcome === 'first_seen') return '《' + n.file + '》已首次出现在约定路径，可以读取了。'
          if (n.outcome === 'changed') return '《' + n.file + '》有新版了，文件内容与登记时不同。'
          const reason = n.reason === 'ENOENT' ? '原路径找不到文件' : n.reason === 'EACCES' ? '缺少读取权限' : n.reason
          return '检查《' + n.file + '》时读取失败：' + reason + '。暂时无法判断是否有新版。'
        })
        this.inboxStore.taskEvent('reminder:' + event.id, 'schedule.notice', {
          kind: 'schedule_notice',
          observations: reminders,
          fallback,
          attachments: [],
        })
      }
      return event
    })
  }

  // ---- Work record & Receipt queries ----
  workRecord(id: string) {
    return new WorkRecord(this.db, this.bot, id)
  }

  toggleReaction(
    messageId: string,
    emoji: string,
    sender: 'user' | 'bot' = 'user',
  ): Array<{ emoji: string; sender: 'user' | 'bot'; created_at: string }> {
    const existing = this.db
      .prepare('SELECT 1 FROM message_reactions WHERE bot_id = ? AND message_id = ? AND emoji = ? AND sender = ?')
      .get(this.bot, messageId, emoji, sender)
    if (existing) {
      this.db
        .prepare('DELETE FROM message_reactions WHERE bot_id = ? AND message_id = ? AND emoji = ? AND sender = ?')
        .run(this.bot, messageId, emoji, sender)
    } else {
      this.db
        .prepare('INSERT INTO message_reactions(bot_id, message_id, emoji, sender, created_at) VALUES(?, ?, ?, ?, ?)')
        .run(this.bot, messageId, emoji, sender, new Date().toISOString())
    }
    return this.reactionsFor(messageId)
  }

  reactionsFor(messageId: string): Array<{ emoji: string; sender: 'user' | 'bot'; created_at: string }> {
    const rows = this.db
      .prepare('SELECT emoji, sender, created_at FROM message_reactions WHERE bot_id = ? AND message_id = ? ORDER BY created_at ASC')
      .all(this.bot, messageId)
    return rows.map((row) => ({
      emoji: String(row.emoji),
      sender: row.sender === 'bot' ? 'bot' : 'user',
      created_at: String(row.created_at),
    }))
  }

  reactionsMap(): Map<string, Array<{ emoji: string; sender: 'user' | 'bot'; created_at: string }>> {
    const map = new Map<string, Array<{ emoji: string; sender: 'user' | 'bot'; created_at: string }>>()
    const rows = this.db
      .prepare('SELECT message_id, emoji, sender, created_at FROM message_reactions WHERE bot_id = ? ORDER BY created_at ASC')
      .all(this.bot)
    for (const row of rows) {
      const msgId = String(row.message_id)
      const list = map.get(msgId) ?? []
      list.push({
        emoji: String(row.emoji),
        sender: row.sender === 'bot' ? 'bot' : 'user',
        created_at: String(row.created_at),
      })
      map.set(msgId, list)
    }
    return map
  }

  runSteps(runId: string): Array<{
    call_id: string
    tool: string
    status: 'running' | 'completed' | 'failed'
    reference: string
    excerpt: string
  }> {
    const rows = this.db
      .prepare(
        `SELECT o.call_id, o.tool, o.reference, substr(o.excerpt, 1, 240) AS excerpt, o.failed
         FROM work_observations o
         JOIN runs r ON r.id = o.run_id
         WHERE o.run_id = ? AND r.bot_id = ?
         ORDER BY o.rowid ASC`,
      )
      .all(runId, this.bot)
    return rows.map((row) => {
      const code = Number(row.failed)
      return {
        call_id: String(row.call_id ?? ''),
        tool: String(row.tool ?? ''),
        status: code < 0 ? 'running' : code > 0 ? 'failed' : 'completed',
        reference: String(row.reference ?? ''),
        excerpt: String(row.excerpt ?? ''),
      }
    })
  }

  workerEvidence(payload: Fields) {
    const stored = payload.work_record
    if (!stored || typeof stored !== 'object' || !('preceding_exchange' in stored)) return stored
    const record = stored as Fields
    const { sequences, runs } = this.workRecord(String(payload.origin_run_id)).handoffScope(
      Array.isArray(payload.event_ids) ? payload.event_ids : [],
    )
    const origin = this.db.prepare('SELECT run_id FROM work_observations WHERE rowid = ?')
    return {
      work_id: record.work_id,
      scheduled_occurrence: record.scheduled_occurrence,
      user_requests: Array.isArray(record.user_requests) ? record.user_requests.filter(row => sequences.has(row.sequence)) : [],
      observations: Array.isArray(record.observations)
        ? record.observations.filter(row => Number.isSafeInteger(row.observation_id) && runs.has(String(origin.get(row.observation_id)?.run_id)))
        : [],
    }
  }

  private taskInputs(payload: Fields): string[] {
    if (Array.isArray(payload.event_ids)) return payload.event_ids as string[]
    return this.run(String(payload.origin_run_id)).events.map(event => event.id)
  }

  receipt(id: string) {
    const row = this.db.prepare(receiptDetail).get(this.bot, id)
    if (!row) throw new InboxError(404, 'event_not_found', 'Event not found')
    const summary = JSON.parse(String(row.summary))
    const operations =
      summary.status === 'completed' && summary.output_decision === 'published'
        ? this.db
            .prepare(
              `SELECT payload FROM events WHERE bot_id = ? AND source_id = ?
               AND type = 'task.request' AND json_extract(payload, '$.origin_run_id') = ?`,
            )
            .all(this.bot, this.inboxStore.agentSource(), summary.run_id)
        : []
    const tasks = new Set<string>()
    for (const record of operations) {
      const payload = JSON.parse(String(record.payload))
      if (this.taskInputs(payload).includes(id)) tasks.add(payload.task_id)
    }
    return {
      ...summary,
      ...(tasks.size ? { task_ids: [...tasks] } : {}),
      event_ids: JSON.parse(String(row.event_ids)),
      message_ids: JSON.parse(String(row.message_ids)),
    }
  }

  publishedCommissionHistory(run: string, task: string | null = null) {
    const source = this.inboxStore.agentSource()
    const work = task
      ? originalWork(this.db, this.bot, source, task) ?? run
      : this.db.prepare('SELECT work_id FROM work_turns WHERE run_id = ?').get(run)?.work_id ?? run
    return this.db
      .prepare(
        `WITH turns(id) AS (
            SELECT :run UNION SELECT :work UNION SELECT run_id FROM work_turns WHERE work_id = :work
          ), requests AS (
            SELECT payload->>'origin_run_id' AS origin, payload->>'task_id' AS task, payload->'event_ids' AS inputs FROM events
            WHERE bot_id = :bot AND source_id = :source AND type = 'task.request'
          ), tasks(id) AS (
            SELECT :task WHERE :task IS NOT NULL
            UNION SELECT task FROM requests WHERE :task IS NULL AND origin = :run
            UNION SELECT task FROM requests WHERE :task IS NULL AND origin IN turns
              AND NOT EXISTS (SELECT 1 FROM requests WHERE origin = :run)
              AND (SELECT count(DISTINCT task) FROM requests WHERE origin IN turns) = 1
          ), foreground(id) AS (
            SELECT :run UNION SELECT origin FROM requests GROUP BY origin
              HAVING count(DISTINCT task) = 1 AND min(task) IN tasks
              AND NOT EXISTS (SELECT 1 FROM run_events m WHERE m.run_id = requests.origin AND NOT EXISTS
                (SELECT 1 FROM requests scoped, json_each(scoped.inputs) input WHERE scoped.origin = m.run_id AND input.value = m.event_id))
            UNION SELECT id FROM turns WHERE :task IS NULL AND NOT EXISTS (SELECT 1 FROM requests WHERE origin IN turns)
          ), reports(id) AS (
            SELECT m.run_id FROM events e JOIN run_events m ON m.event_id = e.id
            WHERE e.bot_id = :bot AND e.source_id = :source AND e.type IN ('task.progress', 'task.result')
              AND e.payload->>'task_id' IN tasks
          )
          SELECT g.group_id, g.published_at, CASE WHEN g.output_key = 'quick' THEN 'quick'
            WHEN g.run_id IN reports THEN 'background' ELSE 'foreground' END AS channel,
            (SELECT json_group_array(json(i.payload_json) ORDER BY i.position) FROM outbox_items i WHERE i.group_id = g.group_id) AS parts
          FROM outbox_groups g WHERE g.bot_id = :bot AND g.account_id = :account
            AND (g.run_id IN foreground OR g.run_id IN reports)
          ORDER BY g.sequence DESC LIMIT 6`,
      )
      .all({ run, work, task, bot: this.bot, source, account: this.account })
      .map(row => ({
        group_id: String(row.group_id),
        published_at: String(row.published_at),
        channel: String(row.channel),
        parts: JSON.parse(String(row.parts)).flat(),
      }))
  }

  private priorDecision(event: InboxEvent) {
    if (this.isScheduleWork(event)) {
      const action = (event.payload.agreement as Fields | undefined)?.action
      if (typeof action === 'string' && typeof event.payload.period === 'string') {
        const canonical = this.db
          .prepare(
            `SELECT p.event AS id, g.group_id FROM schedule_work_periods p
             JOIN schedule_actions a ON a.id = p.action JOIN schedules s ON s.id = a.schedule
             LEFT JOIN run_events m ON m.event_id = p.event LEFT JOIN outbox_groups g ON g.run_id = m.run_id AND g.output_key = 'final'
             WHERE s.bot = ? AND p.action = ? AND p.period = ? AND p.event <> ?`,
          )
          .get(this.bot, action, event.payload.period, event.id)
        if (canonical) return canonical
      }
    }
    if (!this.isTaskDelivery(event) || !Number.isSafeInteger(event.payload.version)) return
    return this.db
      .prepare(
        `SELECT r.id, g.group_id, i.evidence->>'silent_reason' AS reason FROM events e
         JOIN run_events m ON m.event_id = e.id JOIN runs r ON r.id = m.run_id LEFT JOIN outbox_groups g ON g.run_id = r.id AND g.output_key = 'final'
         LEFT JOIN immediate_responses i ON i.run_id = r.id WHERE e.bot_id = ? AND e.source_id = ? AND e.type = ? AND e.id <> ?
         AND e.payload->>'task_id' = ? AND e.payload->>'version' = ? AND e.payload->>'kind' = ? AND
         (g.group_id IS NOT NULL OR (r.output_decision = 'silent' AND i.evidence->>'silent_reason' IS NOT NULL))
         ORDER BY e.sequence LIMIT 1`,
      )
      .get(
        this.bot,
        this.inboxStore.agentSource(),
        event.type,
        event.id,
        String(event.payload.task_id),
        Number(event.payload.version),
        String(event.payload.kind),
      )
  }

  describeRun(id: string) {
    this.db.exec('BEGIN')
    try {
      const { run, events } = this.run(id)
      const { worker_pid, result, response_failure, ...details } = run as Run & { response_failure: string | null }
      const output_decision = run.output_decision ?? (run.status === 'completed' ? 'unknown' : null)
      const source = this.inboxStore.agentSource()
      const resultTask = events.find(event => this.isTaskDelivery(event))?.payload.task_id
      const requests = this.db
        .prepare(
          `SELECT payload FROM events WHERE bot_id = ? AND source_id = ? AND type = 'task.request'
           AND json_extract(payload, '$.origin_run_id') = ? ORDER BY sequence`,
        )
        .all(this.bot, source, id)
      const taskIds = new Set(requests.map(row => String(JSON.parse(String(row.payload)).task_id)))
      if (run.task_id || resultTask) taskIds.add(String(run.task_id ?? resultTask))
      const tasks = [...taskIds].map(taskId => {
        const executions = this.db
          .prepare('SELECT id, task_id, status, session_id FROM runs WHERE bot_id = ? AND task_id = ? ORDER BY rowid')
          .all(this.bot, taskId)
        const records = this.db
          .prepare(
            `SELECT id, type, payload FROM events WHERE bot_id = ? AND source_id = ?
             AND type IN ('task.request', 'task.result') AND json_extract(payload, '$.task_id') = ? ORDER BY sequence`,
          )
          .all(this.bot, source, taskId)
        const inputIds = new Set<string>()
        for (const row of records.filter(row => row.type === 'task.request')) {
          const payload = JSON.parse(String(row.payload))
          for (const eventId of this.taskInputs(payload)) inputIds.add(eventId)
        }
        const checkpoints = this.db
          .prepare('SELECT * FROM task_progress WHERE task_id = ? ORDER BY version')
          .all(taskId)
          .map(row => ({ ...row, event_ids: JSON.parse(String(row.event_ids)), attachments: JSON.parse(String(row.attachments)) }))
        const notifications = this.db
          .prepare('SELECT * FROM task_notifications WHERE task_id = ? ORDER BY version, attempt')
          .all(taskId)
        return {
          ...stateFor(this.db, this.bot, taskId),
          id: taskId,
          executions,
          checkpoints,
          notifications,
          event_ids: [...inputIds],
          result_event_ids: records.filter(row => row.type === 'task.result').map(row => row.id),
        }
      })
      const response = {
        ...(tasks.length ? { tasks } : {}),
        ...(tasks.length === 1 ? { task: tasks[0] } : {}),
        run: {
          ...details,
          ...(response_failure ? { response_failure: JSON.parse(response_failure) } : {}),
          output_decision,
          result: result ? JSON.parse(result) : null,
        },
        events,
        output_group: this.group(id),
      }
      this.db.exec('COMMIT')
      return response
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  // ---- Memory + Task + Schedule cross-domain orchestration ----
  pendingMemoryDeliveries() {
    return this.db
      .prepare(
        `SELECT n.task_id, e.payload->'applied_memory' AS refs, e.payload->'attachments' AS files
         FROM task_notifications n JOIN events e ON e.id = n.event_id WHERE e.bot_id = ? AND n.status = 'pending'
           AND json_array_length(e.payload, '$.applied_memory') > 0`,
      )
      .all(this.bot)
      .map(row => ({
        task_id: row.task_id,
        memory: accountMemory(this.owner.accountDirectory).historical(JSON.parse(String(row.refs))),
        files: JSON.parse(String(row.files)),
        delivery: 'pending_from_original_task',
      }))
  }

  revisionPaths(origin: string): string[] {
    return this.db
      .prepare(
        `SELECT DISTINCT p.value AS path FROM events e, json_each(e.payload, '$.revision_paths') p
         WHERE e.bot_id = ? AND e.source_id = ? AND e.type = 'task.request' AND e.payload->>'correction_run' = ?`,
      )
      .all(this.bot, this.inboxStore.agentSource(), origin)
      .map(r => String(r.path))
  }

  private activeCandidateReviews(entry: string) {
    return this.db
      .prepare(
        `SELECT DISTINCT s.task_id FROM task_state s JOIN events e
         ON e.bot_id = s.bot_id AND e.payload->>'task_id' = s.task_id JOIN json_each(e.payload, '$.candidate_ids') candidate
         WHERE s.bot_id = ? AND e.type = 'task.request' AND candidate.value = ? AND s.status IN ('queued', 'running')`,
      )
      .all(this.bot, entry)
      .map(row => String(row.task_id))
  }

  withMemoryWrite<T extends AppliedMemory>(write: () => T, origin: string, source: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      const tasks = this.db
        .prepare(
          `SELECT DISTINCT s.task_id, s.status FROM task_state s JOIN events e ON
             e.bot_id = s.bot_id AND e.payload->>'task_id' = s.task_id JOIN json_each(e.payload, '$.applied_memory') mem
           WHERE s.bot_id = ? AND e.type = 'task.request' AND mem.value->>'id' = ? AND
             (s.status IN ('queued', 'running') OR EXISTS(SELECT 1 FROM task_notifications n WHERE n.task_id = s.task_id
              AND n.status = 'pending' AND n.kind IN ('complete', 'final_unverified', 'waiting_user')))`,
        )
        .all(this.bot, result.id)
      const revisions = this.activeCandidateReviews(result.id).map(task_id => ({
        task_id,
        status: 'checking_candidate_revision',
        delivery: 'pending_from_original_task',
      }))
      for (const row of tasks) {
        const task = String(row.task_id)
        const refs = this.taskMemory(task)
        const selected = refs.find(ref => ref.id === result.id)
        if (!selected || selected.revision === result.revision || selected.text === result.text) continue
        const pending = this.db
          .prepare(
            `SELECT event_id FROM task_notifications WHERE task_id = ? AND status = 'pending'
             AND kind IN ('complete', 'final_unverified', 'waiting_user') ORDER BY version DESC LIMIT 1`,
          )
          .get(task)
        if (pending) {
          const event = this.get(String(pending.event_id))
          if (!this.reconcileTaskDelivery(event, origin)) continue
          this.db.prepare("UPDATE task_notifications SET status = 'superseded' WHERE event_id = ?").run(event.id)
          this.db.prepare('DELETE FROM harness_inputs WHERE event_id = ?').run(event.id)
        } else {
          const updated = refs.map(ref =>
            ref.id === result.id ? { id: result.id, revision: result.revision, ...(result.status ? { status: result.status } : { text: result.text }) } : ref,
          )
          this.enqueueTask(
            origin,
            {
              task_id: task,
              event_ids: [source],
              instruction: 'The shared agreement used for this commission has changed. Apply the current terms to the pending deliverable. Keep completed work and prior evidence.',
              applied_memory: updated,
            },
            -1 - revisions.length,
          )
        }
        revisions.push({ task_id: task, status: 'revision_registered', delivery: 'pending_from_original_task' })
      }
      this.db.exec('COMMIT')
      return { ...result, affected_tasks: revisions }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  registerOperation(id: string, version: number, key: string, op: Handoff, summary: string, softDeadline = false) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.run(id)
      const state = this.db.prepare('SELECT evidence, loop_deadline FROM immediate_responses WHERE run_id = ?').get(id)!
      if (current.events.length !== version || current.run.status !== 'running' || state.evidence !== null || (!softDeadline && Number(state.loop_deadline) <= Date.now())) {
        throw Error('response_changed_or_expired')
      }
      if (current.events.some(event => this.isScheduleWork(event) && this.cancelledScheduleNotice(event))) {
        throw Error('schedule_execution_cancelled')
      }
      if (!op.event_ids.length || op.event_ids.some(e => !current.events.some(x => x.id === e))) {
        throw Error('invalid_event_reference')
      }
      const fingerprint = JSON.stringify([
        op.task_id ?? null,
        [...op.event_ids].sort(),
        op.instruction,
        ...(op.stop ? [{ stop: true }] : []),
        !!op.review_conflict,
        ...(op.candidate_ids?.length ? [{ candidate_ids: op.candidate_ids }] : []),
        ...(op.evidence_work_ids ? [op.evidence_work_ids] : []),
        ...(op.applied_memory?.length ? [op.applied_memory] : []),
      ])
      const existing = this.db
        .prepare('SELECT * FROM response_operations WHERE run_id = ? AND (op_key = ? OR fingerprint = ?) ORDER BY op_key = ? DESC LIMIT 1')
        .get(id, key, fingerprint, key)
      if (existing && existing.op_key === key && existing.fingerprint !== fingerprint) {
        throw Error('operation_key_already_used')
      }
      if (!existing && !op.task_id && op.candidate_ids?.length === 1) {
        const entry = op.candidate_ids[0]!
        const item = accountMemory(this.owner.accountDirectory).read(entry)
        if ('corrected_from' in item && item.source && op.event_ids.includes(item.source.event_id)) {
          const [owner] = this.activeCandidateReviews(entry)
          if (owner) {
            this.db.exec('COMMIT')
            return { task_id: owner, registered: true, delivery: 'pending_from_original_task' }
          }
        }
      }
      let taskId = existing?.task_id
      if (!existing) {
        const index = Number(this.db.prepare('SELECT count(*) AS n FROM response_operations WHERE run_id = ?').get(id)!.n)
        taskId = this.enqueueTask(id, op, index)
        this.db.prepare('INSERT INTO response_operations VALUES(?, ?, ?, ?, ?)').run(id, key, fingerprint, taskId, summary)
      }
      this.db.exec('COMMIT')
      return { task_id: String(taskId), registered: true }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  failDelivery(id: string, code: string, retryAllowed = true) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { run, events } = this.run(id)
      const event = events[0]
      if (!event || !this.isOutboxDelivery(event)) throw new Error('Expected Outbox notification')
      const row = this.db.prepare("SELECT * FROM task_notifications WHERE event_id = ? AND status = 'pending'").get(event.id)
      if (retryAllowed && run.status === 'running' && row?.kind === 'failed') {
        const retryAt = this.db.prepare('SELECT retry_at FROM immediate_responses WHERE run_id = ?').get(id)?.retry_at
        if (Number(retryAt) > Date.now()) {
          this.db.exec('COMMIT')
          return
        }
        const attempt = Number(row.attempt)
        if (attempt < 3) {
          this.db.prepare("UPDATE runs SET error_code = 'outbox_pending' WHERE id = ?").run(id)
          this.db.prepare('UPDATE immediate_responses SET retry_at = ? WHERE run_id = ?').run(Date.now() + (attempt === 1 ? 5000 : 30000), id)
          this.db.prepare('UPDATE task_notifications SET attempt = attempt + 1 WHERE event_id = ?').run(event.id)
          this.db.exec('COMMIT')
          return
        }
      }
      if (this.finish(id, 'failed', null, code, run.session_id).changes) {
        if (row) {
          this.db.prepare("UPDATE task_notifications SET status = 'failed' WHERE event_id = ?").run(event.id)
          const attempt = Number(row.attempt) + 1
          if (retryAllowed && attempt <= 3) {
            const key = JSON.stringify(['task-notification', row.task_id, row.version, row.kind, attempt])
            const retry = this.inboxStore.taskEvent(key, event.type, event.payload, {
              dispatch_mode: 'delayed',
              dispatch_value: attempt === 2 ? 5 : 30,
            })
            this.db.prepare("INSERT INTO task_notifications VALUES(?, ?, ?, ?, ?, 'pending')").run(retry.id, row.task_id!, row.version!, row.kind!, attempt)
          }
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  stopReplayedDelivery(id: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { run, events } = this.run(id)
      const event = events[0]
      const prior = event && events.length === 1 && run.status === 'running' && this.priorDecision(event)
      if (prior && event) {
        const reason = '已有原处理记录 ' + String(prior.group_id ?? prior.id)
        this.db.prepare("UPDATE immediate_responses SET history_anchor = NULL, evidence = json_set(coalesce(evidence, '{}'), '$.silent_reason', ?) WHERE run_id = ?").run(reason, id)
        this.finish(id, 'completed', null, null, run.session_id, 'silent')
        this.db.prepare("UPDATE task_notifications SET status = 'superseded' WHERE event_id = ? AND status = 'pending'").run(event.id)
      }
      this.db.exec('COMMIT')
      return !!prior
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  stopCancelledScheduleWork(id: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { events } = this.run(id)
      const stopped =
        events.length === 1 &&
        this.isScheduleWork(events[0]!) &&
        (this.cancelledScheduleNotice(events[0]!) || this.checks.expireFollowup(events[0]!.id, Date.now()))
      if (stopped) {
        this.finish(id, 'completed', null, null, null, 'silent')
        if (this.isTaskDelivery(events[0]!)) {
          this.db.prepare("UPDATE task_notifications SET status = 'superseded' WHERE event_id = ?").run(events[0]!.id)
        }
      }
      this.db.exec('COMMIT')
      return stopped
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private cancelledScheduleNotice(event: InboxEvent) {
    return cancelledScheduleNotice(this.db, this.bot, event, this.isScheduleWork(event), event.source_id === this.inboxStore.agentSource())
  }

  publishResponse(id: string, version: number, result: Result, decision: Decision, operations: Handoff[] = [], silentReason?: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const current = this.run(id)
      const latest = current.events.at(-1)!
      if (current.run.status !== 'running' || current.run.session_id !== result.session_id) {
        throw new Error('Inactive response')
      }
      const duplicate = this.priorDecision(latest)
      // A terminal unknown outcome must remain visible even when the model elects
      // silence. Reconciliation below still suppresses stopped or stale work.
      if (!duplicate && this.isTaskDelivery(latest) &&
          ['unconfirmed', 'final_unverified'].includes(String(latest.payload.kind))) {
        const detail = typeof latest.payload.text === 'string' ? latest.payload.text.trim() : ''
        const report = decision.messages.length ? decision.messages.join('\n\n') : detail
        const message = '任务状态：尚未确认完成。已保留执行记录，没有自动重做。' + (report ? '\n\n本轮回报：\n' + report : '')
        decision = { ...decision, messages: [message] }
        result = { ...result, text: message }
        silentReason = undefined
      }
      if (duplicate || (this.isTaskDelivery(latest) && silentReason?.trim() && !decision.messages.length)) {
        const reason = duplicate ? '同一任务版本已有处理记录 ' + String(duplicate.group_id ?? duplicate.id) : silentReason!
        this.db.prepare("UPDATE immediate_responses SET evidence = json_set(coalesce(evidence, '{}'), '$.silent_reason', ?) WHERE run_id = ?").run(reason, id)
      }
      let silent =
        !!duplicate ||
        ((this.isTaskDelivery(latest) || this.isProactiveCheck(latest)) && !!silentReason?.trim() && !decision.messages.length) ||
        (this.isScheduleWork(latest) &&
          !decision.messages.length &&
          !!this.db.prepare("SELECT evidence->>'silent_reason' AS reason FROM immediate_responses WHERE run_id = ?").get(id)?.reason)
      if ((!silent && !decision?.messages.length) || result.text !== decision.messages.join('\n\n')) {
        throw new Error('Missing or inconsistent Outbox composition')
      }
      const fresh = current.events.length === version
      const delivery = this.isTaskDelivery(latest)
        ? this.db.prepare('SELECT status FROM task_notifications WHERE event_id = ?').get(latest.id)
        : undefined
      if (
        fresh &&
        delivery?.status === 'pending' &&
        this.db
          .prepare(
            `SELECT 1 FROM harness_inputs h JOIN events e ON e.id = h.event_id
             WHERE e.bot_id = ? AND e.source_id = ? AND e.payload->>'response_lane' = 'immediate' AND h.eligible_at <= ? LIMIT 1`,
          )
          .get(this.bot, chatSource, new Date().toISOString())
      ) {
        this.db.prepare("UPDATE runs SET error_code = 'outbox_pending' WHERE id = ?").run(id)
        this.db.prepare('UPDATE immediate_responses SET retry_at = ? WHERE run_id = ?').run(Date.now() + 5000, id)
        this.db.exec('COMMIT')
        return true
      }
      const stale = !duplicate && fresh && delivery?.status === 'pending' && this.reconcileTaskDelivery(latest)
      const cancelled =
        this.cancelledScheduleNotice(latest) ||
        (fresh && this.isScheduleWork(latest) && this.checks.expireFollowup(latest.id, Date.now())) ||
        (fresh &&
          latest.type === 'schedule.notice' &&
          latest.source_id === this.inboxStore.agentSource() &&
          latest.source_event_id.startsWith('reminder:') &&
          this.checks.expireBeforePublication(latest.source_event_id.slice('reminder:'.length), Date.now()))
      if (fresh && this.isScheduleWork(latest)) {
        const evidence = this.db.prepare('SELECT evidence FROM immediate_responses WHERE run_id = ?').get(id)?.evidence
        const loopEvidence = evidence ? JSON.parse(String(evidence)) : null
        const completed = loopEvidence?.stop === 'model_finished'
        if (!duplicate && !cancelled && !stale && delivery?.status !== 'superseded') {
          const unknown =
            loopEvidence?.action_outcome === 'unknown' ||
            loopEvidence?.actions?.some((a: { status: string }) => a.status === 'unknown')
          const ended = unknown || (completed && loopEvidence.followup_finished === true)
          this.checks.finishFollowup(latest.id, ended, completed ? loopEvidence.next_check_seconds : undefined)
        }
        this.scheduleWork.settle(latest.id, !!completed && !loopEvidence?.followup_interrupted && !cancelled && !stale && delivery?.status !== 'superseded')
      }
      // The account database write lock serializes the final gate and publication
      // across Bots; scans alone cannot reserve the last notification allowance.
      const tracking = this.isProactiveCheck(latest)
        ? this.trackingStore.get(String(latest.payload.tracking_id)) : null
      if (fresh && !silent && !stale && !cancelled && this.isProactiveCheck(latest)) {
        const now = new Date()
        const gate = evaluateProactiveGate(readAccountProactiveConfig(this.owner.accountDirectory),
          this.trackingStore.notifiedCountSince(new Date(now.getTime() - 86400000).toISOString()), tracking?.priority, now)
        if (!tracking || tracking.status !== 'active' || (!gate.allowed && !gate.deferMinutes)) {
          silent = true
        } else if (!gate.allowed) {
          this.db.prepare("UPDATE runs SET error_code = 'outbox_pending' WHERE id = ?").run(id)
          this.db.prepare('UPDATE immediate_responses SET retry_at = ? WHERE run_id = ?').run(now.getTime() + gate.deferMinutes! * 60000, id)
          this.db.exec('COMMIT')
          return true
        }
      }
      if (fresh && (silent || stale || delivery?.status === 'superseded' || cancelled)) {
        this.db.prepare('UPDATE immediate_responses SET history_anchor = NULL WHERE run_id = ?').run(id)
        this.finish(id, 'completed', null, null, result.session_id, 'silent')
        if (delivery) this.db.prepare("UPDATE task_notifications SET status = 'superseded' WHERE event_id = ?").run(latest.id)
      } else if (fresh) {
        this.db.prepare('UPDATE immediate_responses SET published_after = (SELECT max(sequence) FROM events WHERE bot_id = ?) WHERE run_id = ?').run(this.bot, id)
        for (const [index, operation] of operations.entries()) {
          if (
            !Array.isArray(operation.event_ids) ||
            !operation.event_ids.length ||
            operation.event_ids.some(key => !current.events.some(event => event.id === key)) ||
            new Set(operation.event_ids).size !== operation.event_ids.length
          ) {
            throw new Error('Invalid task event references')
          }
          this.enqueueTask(id, operation, index)
        }
        this.outboxStore.publishGroup(id, result, decision, -latest.sequence)
        if (tracking) this.trackingStore.markNotified(tracking.id)
        this.finish(id, 'completed', result, null, result.session_id, 'published')
        if (delivery) this.db.prepare("UPDATE task_notifications SET status = 'published' WHERE event_id = ?").run(latest.id)
      }
      this.db.exec('COMMIT')
      return fresh
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  private taskMemory(task: string): AppliedMemory[] {
    const row = this.db
      .prepare(
        `SELECT json_extract(payload, '$.applied_memory') AS refs FROM events
         WHERE bot_id = ? AND source_id = ? AND type = 'task.request' AND payload->>'task_id' = ?
           AND json_type(payload, '$.applied_memory') = 'array' ORDER BY sequence DESC LIMIT 1`,
      )
      .get(this.bot, this.inboxStore.agentSource(), task)
    return row ? JSON.parse(String(row.refs)) : []
  }

  private reconcileTaskDelivery(event: InboxEvent, correctionRun?: string) {
    const refs = event.payload.applied_memory as AppliedMemory[] | undefined
    if (!['complete', 'final_unverified', 'progress', 'waiting_user'].includes(String(event.payload.kind))) return false
    const task = String(event.payload.task_id)
    if (!refs?.length) return false
    const current = accountMemory(this.owner.accountDirectory).refresh(refs)
    if (current.every((e, i) => e.status === refs[i]!.status && (e.revision === refs[i]!.revision || e.text === refs[i]!.text))) {
      return false
    }
    const state = stateFor(this.db, this.bot, task)!
    if (state.execution_run_id !== event.payload.execution_run_id || event.payload.kind === 'progress') return true
    const prior = this.run(state.execution_run_id)
    const instruction =
      'Resume the original commission: ' +
      state.goal +
      '\nA shared agreement used for the draft changed before publication. Reuse the existing draft and evidence. Drop withdrawn preferences. Apply the current terms where relevant and deliver the revised result once. Prior checkpoint: ' +
      state.text
    const next = this.continuation(
      prior.run,
      prior.events,
      instruction,
      current,
      correctionRun ? { correction_run: correctionRun, revision_paths: event.payload.draft_paths ?? [] } : undefined,
    )
    advance(this.db, state, 'queued', state.execution_run_id, 'memory_revision', state.text, instruction, [event.id], [], null, next)
    return true
  }

  memoryEvidence(workIds: string[]) {
    if (!Array.isArray(workIds) || !workIds.length || workIds.some(id => typeof id !== 'string')) {
      throw Error('provide_source_work_ids')
    }
    const statement = this.db.prepare(
      `SELECT w.work_id, e.id AS event_id, e.bot_id AS bot, e.payload->>'text' AS quote
       FROM work_turns w JOIN run_events r ON r.run_id = w.run_id JOIN events e ON e.id = r.event_id
       WHERE w.work_id = ? AND e.bot_id = ? AND e.source_id = ? AND e.type = 'chat.message' ORDER BY e.sequence`,
    )
    return [...new Set(workIds)].flatMap(id => {
      const rows = statement.all(id, this.bot, chatSource)
      if (!rows.length) throw Error('unknown_source_work')
      return rows.map(row => ({ work_id: id, event_id: String(row.event_id), bot: this.bot, quote: String(row.quote) }))
    })
  }

  private enqueueTask(origin: string, handoff: Handoff, index: number) {
    if (handoff.stop) {
      const state = handoff.task_id && stateFor(this.db, this.bot, handoff.task_id)
      if (!state || !handoff.event_ids.every(id => this.run(origin).events.some(e => e.id === id && e.source_id === chatSource))) {
        throw Error('invalid_stop_source_or_task')
      }
      if (
        !['queued', 'running', 'waiting_user'].includes(state.status) &&
        !this.db.prepare("SELECT 1 FROM task_notifications WHERE task_id = ? AND status = 'pending'").get(state.task_id)
      ) {
        throw Error('task_already_closed')
      }
      advance(this.db, state, 'unconfirmed', state.execution_run_id, 'user_stopped', state.text, '', handoff.event_ids)
      this.db
        .prepare("UPDATE runs SET status = 'unconfirmed', finished_at = ?, error_code = 'user_stopped' WHERE id = ? AND status = 'claimed'")
        .run(new Date().toISOString(), state.execution_run_id)
      this.checks.stopWaitingForTask(state.task_id, origin)
      this.taskStore.supersedeNotifications(state.task_id, true)
      return state.task_id
    }
    if (handoff.evidence_work_ids?.length && handoff.candidate_ids?.length) {
      const known = new Set(accountMemory(this.owner.accountDirectory).candidateEvidence(handoff.candidate_ids).map(row => row.work_id))
      handoff = {
        ...handoff,
        evidence_work_ids: handoff.evidence_work_ids.filter(
          id => !known.has(id) || !!this.db.prepare('SELECT 1 FROM work_turns w JOIN runs r ON r.id = w.run_id WHERE w.work_id = ? AND r.bot_id = ?').get(id, this.bot),
        ),
      }
    }
    if (handoff.evidence_work_ids?.length) this.memoryEvidence(handoff.evidence_work_ids)
    const executionId = randomUUID()
    const task = handoff.task_id ?? (index === 0 ? origin : executionId)
    if (
      handoff.task_id &&
      !this.db
        .prepare(
          "SELECT 1 FROM task_state WHERE bot_id = ? AND task_id = ? AND (status IN ('queued', 'running', 'waiting_user') OR (status = 'completed' AND EXISTS(SELECT 1 FROM task_notifications n WHERE n.task_id = task_state.task_id AND n.status = 'pending' AND n.kind = 'complete')))",
        )
        .get(this.bot, task)
    ) {
      throw new Error('Unknown task')
    }
    const refs = new Map((handoff.task_id ? this.taskMemory(task) : []).map(e => [e.id, e]))
    for (const entry of accountMemory(this.owner.accountDirectory).historical(handoff.applied_memory ?? [])) {
      refs.set(entry.id, entry)
    }
    const request = this.inboxStore.taskEvent(
      index < 0 ? JSON.stringify(['memory-supplement', task, handoff.applied_memory]) : 'task:' + origin + ':' + index,
      'task.request',
      {
        ...(refs.size ? { applied_memory: [...refs.values()] } : {}),
        ...(handoff.evidence_work_ids ? { evidence_work_ids: handoff.evidence_work_ids } : {}),
        ...(handoff.candidate_ids?.length ? { candidate_ids: handoff.candidate_ids } : {}),
        origin_run_id: origin,
        event_ids: handoff.event_ids,
        task_id: task,
        instruction: label(handoff.instruction, 'instruction'),
        ...(this.db.prepare('SELECT 1 FROM work_turns WHERE run_id = ?').get(origin)
          ? { work_record: this.workRecord(origin).handoffEvidence(handoff.event_ids) }
          : {}),
        ...(handoff.review_conflict ? { review_conflict: true } : {}),
      },
    )
    const active = this.db
      .prepare(
        `SELECT id FROM runs WHERE bot_id = ? AND task_id = ? AND status IN ('claimed', 'running')
         AND NOT EXISTS(SELECT 1 FROM task_seals WHERE run_id = runs.id) ORDER BY rowid DESC LIMIT 1`,
      )
      .get(this.bot, task)
    const id = active ? String(active.id) : executionId
    if (!active) {
      this.db
        .prepare("INSERT INTO runs(id, bot_id, task_id, status, claimed_at) VALUES(?, ?, ?, 'claimed', ?)")
        .run(id, this.bot, task, request.received_at)
    }
    this.db.prepare("INSERT INTO run_events(event_id, run_id, dispatch_mode, eligible_at) VALUES(?, ?, 'immediate', ?)").run(request.id, id, request.received_at)
    this.db.prepare('DELETE FROM harness_inputs WHERE event_id = ?').run(request.id)
    const prior = stateFor(this.db, this.bot, task)
    if (!prior) {
      this.db.prepare("INSERT INTO task_state VALUES(?, ?, ?, 'queued', 0, ?, '', '', ?)").run(task, this.bot, handoff.instruction, id, request.received_at)
    }
    const state = prior ?? stateFor(this.db, this.bot, task)!
    advance(this.db, state, active && state.status === 'running' ? 'running' : 'queued', id, prior ? 'supplement' : 'queued', prior?.text ?? '', handoff.instruction, handoff.event_ids)
    if (prior) {
      this.checks.reopenUnpublishedTask(task)
      this.taskStore.supersedeNotifications(task, true)
    }
    return task
  }

  taskUpdates(id: string, after: number, seal: boolean) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (
        this.db
          .prepare("SELECT 1 FROM task_progress p JOIN task_state s USING(task_id, version) WHERE s.bot_id = ? AND s.execution_run_id = ? AND p.kind = 'user_stopped'")
          .get(this.bot, id)
      ) {
        throw Error('task_stopped_by_user')
      }
      const rows = this.db
        .prepare(
          `SELECT e.sequence, e.payload FROM events e
           JOIN run_events m ON m.event_id = e.id WHERE m.run_id = ? AND e.bot_id = ? AND e.sequence > ? ORDER BY e.sequence`,
        )
        .all(id, this.bot, after)
      const updates = rows.map(row => {
        const payload = JSON.parse(String(row.payload))
        const evidence = this.workerEvidence(payload)
        return {
          sequence: Number(row.sequence),
          instruction:
            String(payload.instruction) +
            (payload.applied_memory ? '\nApplied agreements: ' + JSON.stringify(accountMemory(this.owner.accountDirectory).historical(payload.applied_memory)) : '') +
            (evidence ? '\nPrior work evidence: ' + JSON.stringify(evidence) : ''),
        }
      })
      if (this.reviews.takeCheckpointRequest(id)) {
        updates.push({
          sequence: updates.at(-1)?.sequence ?? after,
          instruction: '运行审查：请在当前安全点用 task_checkpoint 记录已核实的进展、可交付产物和下一步。若暂无新的可报告事项，请继续原任务。',
        })
      }
      if (seal && !updates.length) this.db.prepare('INSERT OR IGNORE INTO task_seals VALUES(?)').run(id)
      this.db.exec('COMMIT')
      return updates
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async taskDetail(
    task: string,
    readTrace: (session: string | null, id: string, step?: number) => Promise<unknown>,
    executionId?: string,
    step?: number,
  ) {
    const state = stateFor(this.db, this.bot, task)
    if (!state) throw new InboxError(404, 'unknown_task_id', 'Unknown task')
    const runs = this.db
      .prepare(
        `SELECT r.id, session_id, r.status, started_at, finished_at, error_code,
           (SELECT json_extract(e.payload, '$.diagnosis') FROM events e JOIN task_notifications n ON n.event_id = e.id
            WHERE n.task_id = r.task_id AND n.kind = 'failed' AND json_extract(e.payload, '$.execution_run_id') = r.id LIMIT 1) AS diagnosis
         FROM runs r WHERE r.bot_id = ? AND r.task_id = ? ORDER BY r.rowid DESC`,
      )
      .all(this.bot, task)
    const checkpoints = this.db
      .prepare('SELECT kind, substr(text, 1, 450) AS text, length(text) > 450 AS excerpt_truncated, created_at FROM task_progress WHERE task_id = ? ORDER BY version DESC LIMIT 5')
      .all(task)
    const files = this.db
      .prepare(
        `SELECT DISTINCT json_extract(part.value, '$.attachment.name') AS name FROM events e
         JOIN run_events m ON m.event_id = e.id JOIN outbox_groups g ON g.run_id = m.run_id JOIN outbox_items i USING(group_id),
         json_each(i.payload_json) part WHERE e.bot_id = ? AND e.source_id = ? AND e.type IN ('task.result', 'task.progress')
           AND json_extract(e.payload, '$.task_id') = ? AND json_extract(part.value, '$.type') = 'attachment'`,
      )
      .all(this.bot, this.inboxStore.agentSource(), task)
    if (executionId && !runs.some(row => row.id === executionId)) throw new InboxError(404, 'unknown_execution', 'Unknown execution')
    if (step !== undefined && (!Number.isSafeInteger(step) || step < 1)) throw new InboxError(400, 'invalid_step', 'Invalid step')
    const selected = executionId ? runs.filter(row => row.id === executionId) : runs.slice(0, 3)
    const executions = []
    for (const run of selected) {
      executions.push({
        ...run,
        diagnosis: run.diagnosis ? JSON.parse(String(run.diagnosis)) : null,
        trace: await readTrace(run.session_id ? String(run.session_id) : null, String(run.id), step),
      })
    }
    const publications = this.db
      .prepare(
        `SELECT g.group_id, g.published_at, i.payload_json, e.payload->'applied_memory' AS refs
         FROM task_notifications n JOIN events e ON e.id = n.event_id JOIN run_events m ON m.event_id = e.id
         JOIN outbox_groups g ON g.run_id = m.run_id JOIN outbox_items i USING(group_id)
         WHERE n.task_id = ? AND g.bot_id = ? AND n.status = 'published' ORDER BY g.sequence DESC, i.position LIMIT 30`,
      )
      .all(task, this.bot)
      .map(r => ({
        group_id: r.group_id,
        published_at: r.published_at,
        parts: JSON.parse(String(r.payload_json)),
        applied_memory: r.refs ? accountMemory(this.owner.accountDirectory).historical(JSON.parse(String(r.refs))) : [],
      }))
    const silent_reports = this.db
      .prepare(
        `SELECT e.id AS event, e.payload->>'version' AS version, i.evidence->>'silent_reason' AS reason
         FROM events e JOIN run_events m ON m.event_id = e.id JOIN runs r ON r.id = m.run_id JOIN immediate_responses i ON i.run_id = r.id
         WHERE e.bot_id = ? AND e.source_id = ? AND e.payload->>'task_id' = ? AND r.output_decision = 'silent'
           AND i.evidence->>'silent_reason' IS NOT NULL ORDER BY e.sequence DESC LIMIT 5`,
      )
      .all(this.bot, this.inboxStore.agentSource(), task)
    return {
      silent_reports,
      commission: this.taskCommission(task, Number.MAX_SAFE_INTEGER),
      publications,
      task_id: task,
      status: checkpoints[0]?.kind === 'user_stopped' ? 'stopped' : state.status,
      text: state.text.slice(0, 500),
      next: state.next.slice(0, 250),
      updated_at: state.updated_at,
      execution_ids: runs.map(row => row.id),
      execution_count: runs.length,
      executions,
      checkpoints,
      delivered_files: files,
      workspace_inventory_checked: false,
    }
  }

  private notify(
    state: TaskState,
    run: Run,
    events: InboxEvent[],
    version: number,
    kind: string,
    text: string,
    attachments: Attachment[],
    decision?: Decision,
    diagnosis?: { direct_reason: string; last_success: string | null },
    draftPaths: string[] = [],
  ) {
    this.taskStore.supersedeNotifications(state.task_id, false, kind !== 'progress')
    const refs = this.taskMemory(state.task_id)
    const commission = this.taskCommission(state.task_id, Number.MAX_SAFE_INTEGER)
    const payload = {
      work_id: commission.work_id,
      ...(draftPaths.length ? { draft_paths: draftPaths } : {}),
      ...(refs.length ? { applied_memory: refs } : {}),
      task_id: state.task_id,
      execution_run_id: run.id,
      origin_run_id: events[0]!.payload.origin_run_id,
      event_ids: [...new Set([...commission.messages.map(row => row.event_id), ...events.flatMap(event => this.taskInputs(event.payload))])],
      version,
      kind,
      text,
      attachments,
      ...(diagnosis ? { diagnosis } : {}),
      ...(decision?.messages.length ? { messages: decision.messages } : {}),
    }
    const event = this.inboxStore.taskEvent(
      JSON.stringify(['task-notification', state.task_id, version, kind]),
      kind === 'progress' || kind === 'waiting_user' ? 'task.progress' : 'task.result',
      payload,
    )
    if (['complete', 'final_unverified', 'failed', 'unconfirmed'].includes(kind)) {
      const { notices } = this.checks.observe('task', state.task_id, event.id, kind)
      const remaining = notices.filter(n => !this.wakeWork(n.action, 'once', { task_result: payload }, notices.length === 1 ? event : undefined))
      if (remaining.length) {
        this.db.prepare("UPDATE events SET payload = json_set(payload, '$.schedule_observations', json(?)) WHERE id = ?").run(JSON.stringify(remaining), event.id)
      }
    }
    this.db.prepare("INSERT INTO task_notifications VALUES(?, ?, ?, ?, 1, 'pending')").run(event.id, state.task_id, version, kind)
  }

  private continuation(run: Run, events: InboxEvent[], next: string, refs = this.taskMemory(run.task_id!), revision?: Fields) {
    const id = randomUUID()
    const task = run.task_id!
    const request = this.inboxStore.taskEvent('continue:' + run.id, 'task.request', {
      ...revision,
      ...Object.fromEntries(
        ['candidate_ids', 'evidence_work_ids'].flatMap(key => {
          const ids = [...new Set(events.flatMap(event => (Array.isArray(event.payload[key]) ? event.payload[key] : [])))]
          return ids.length ? [[key, ids]] : []
        }),
      ),
      ...(refs.length ? { applied_memory: refs } : {}),
      origin_run_id: events[0]!.payload.origin_run_id,
      event_ids: [...new Set(events.flatMap(event => this.taskInputs(event.payload)))],
      task_id: task,
      instruction: next,
      previous_run_id: run.id,
      ...(events.some(event => event.payload.review_conflict === true) ? { review_conflict: true } : {}),
    })
    this.db.prepare("INSERT INTO runs(id, bot_id, task_id, status, claimed_at) VALUES(?, ?, ?, 'claimed', ?)").run(id, this.bot, task, request.received_at)
    this.db.prepare("INSERT INTO run_events(event_id, run_id, dispatch_mode, eligible_at) VALUES(?, ?, 'immediate', ?)").run(request.id, id, request.received_at)
    this.db.prepare('DELETE FROM harness_inputs WHERE event_id = ?').run(request.id)
    return id
  }

  checkpoint(
    id: string,
    callId: string,
    kind: CheckpointKind,
    text: string,
    next: string,
    attachments: Attachment[] = [],
    lastInput?: number,
    draftPaths: string[] = [],
  ) {
    label(callId, 'call ID')
    label(text, 'checkpoint')
    if (!['progress', 'continue', 'waiting_user', 'complete'].includes(kind) || typeof next !== 'string' || (kind === 'continue' && !next.trim()) || (kind === 'complete' && next.trim())) {
      throw new Error('Invalid checkpoint')
    }
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { run, events } = this.run(id)
      const state = run.task_id && stateFor(this.db, this.bot, run.task_id)
      if (!state) throw new Error('Expected task Run')
      const prior = this.db.prepare('SELECT * FROM task_progress WHERE execution_run_id = ? AND call_id = ?').get(id, callId)
      let version: number
      if (prior) {
        if (
          prior.kind !== kind ||
          prior.text !== text ||
          prior.next !== next ||
          JSON.stringify(normalized(JSON.parse(String(prior.attachments)))) !== JSON.stringify(normalized(attachments))
        ) {
          throw new Error('Checkpoint ID conflict')
        }
        version = Number(prior.version)
      } else {
        if (run.status !== 'running' || state.status !== 'running' || state.execution_run_id !== id) {
          throw new Error('Inactive task execution')
        }
        if (lastInput !== undefined && events.some(event => event.sequence > lastInput)) {
          throw new Error('New task instructions are waiting. Read them before closing this execution.')
        }
        if (kind !== 'progress') this.db.prepare('INSERT OR IGNORE INTO task_seals VALUES(?)').run(id)
        const successor = kind === 'continue' ? this.continuation(run, events, next) : id
        const status = kind === 'continue' ? 'queued' : kind === 'complete' ? 'completed' : kind === 'waiting_user' ? 'waiting_user' : 'running'
        version = advance(this.db, state, status, id, kind, text, next, events.map(e => e.id), attachments, callId, successor)
        if (kind !== 'continue' || attachments.length) {
          this.notify(
            state,
            run,
            events,
            version,
            kind === 'continue' ? 'progress' : kind,
            kind === 'waiting_user' && next && next !== text ? text + '\n\n' + next : text,
            attachments,
            undefined,
            undefined,
            draftPaths,
          )
        }
      }
      this.db.exec('COMMIT')
      return { task_id: state.task_id, version, kind }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  settleTask(
    id: string,
    status: 'completed' | 'failed' | 'unconfirmed',
    result: Result | null,
    code: string | null,
    decision?: Decision,
    diagnosis?: { direct_reason: string; last_success: string | null },
  ) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const { run, events } = this.run(id)
      if (!run.task_id) throw new Error('Expected task Run')
      const state = stateFor(this.db, this.bot, run.task_id)!
      const finished = this.finish(id, status, result, code, run.session_id).changes
      if (finished && state.execution_run_id === id && state.status === 'running') {
        const progress = this.db
          .prepare("SELECT * FROM task_progress WHERE execution_run_id = ? AND kind = 'progress' ORDER BY version DESC LIMIT 1")
          .get(id)
        const repeated =
          progress &&
          this.db
            .prepare("SELECT 1 FROM task_progress WHERE task_id = ? AND kind = 'auto_continue' AND text = ? AND next = ?")
            .get(state.task_id, progress.text!, progress.next!)
        const eventIds = events.map(e => e.id)
        if (status === 'completed' && progress && String(progress.next).trim() && !repeated) {
          const next = String(progress.next)
          const successor = this.continuation(run, events, next)
          advance(this.db, state, 'queued', id, 'auto_continue', String(progress.text), next, eventIds, [], null, successor)
        } else {
          const outcome = status === 'completed' ? 'unconfirmed' : status
          const kind = status === 'completed' ? 'final_unverified' : outcome
          const text = result?.text || (code ? '后台任务未能确认完成（' + code + '）。' : '本轮执行已结束，任务结果待核实。')
          const files = result?.attachments ?? []
          const version = advance(this.db, state, outcome, id, kind, text, state.next, eventIds, files)
          if (status === 'failed') {
            const receipt = this.db.prepare('SELECT summary FROM response_operations WHERE task_id = ? ORDER BY rowid DESC LIMIT 1').get(state.task_id)
            const subject = receipt?.summary ? String(receipt.summary) + '：' : ''
            this.notify(
              state,
              run,
              events,
              version,
              'failed',
              subject + '这次后台执行失败了，未能完成任务。',
              [],
              undefined,
              diagnosis ?? { direct_reason: code ?? '原因未记录', last_success: null },
            )
          } else if (outcome === 'unconfirmed' || (status === 'completed' && (result?.text || files.length)) || this.checks.waitingForTask(state.task_id)) {
            this.notify(state, run, events, version, kind, text, files, decision)
          }
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
