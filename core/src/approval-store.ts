import { publishInteraction, approvalQuestion } from './interaction-store.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type ApprovalStatus = 'pending' | 'approved' | 'denied' | 'expired'

export type ApprovalRequest = {
  id: string
  account_id: string
  bot_id: string
  run_id: string
  tool_name: string
  summary: string
  detail: string
  status: ApprovalStatus
  decision_note: string | null
  created_at: string
  resolved_at: string | null
}

export const APPROVAL_SCHEMA = `
  CREATE TABLE IF NOT EXISTS approval_requests (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL,
    bot_id TEXT NOT NULL,
    run_id TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    summary TEXT NOT NULL,
    detail TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'expired')),
    decision_note TEXT,
    created_at TEXT NOT NULL,
    resolved_at TEXT
  ) STRICT;
  CREATE INDEX IF NOT EXISTS approvals_pending ON approval_requests(bot_id, status, created_at);
`

const HIGH_RISK_BASH_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /\brm\s+-[a-zA-Z]*[rf][a-zA-Z]*\b/, reason: '递归或强制删除文件' },
  { pattern: /\bsudo\s+/, reason: '以管理员权限执行命令' },
  { pattern: /\bgit\s+push\s+.*(?:--force|-f)\b/, reason: '强制推送 Git 分支' },
  { pattern: /\bgit\s+reset\s+--hard\b/, reason: '强制重置 Git 工作区' },
  { pattern: /\b(?:mkfs|dd\s+if=|shutdown|reboot)\b/, reason: '高危系统级操作' },
  { pattern: /\bchmod\s+777\b/, reason: '放开全局文件权限' },
  { pattern: /\bkill\s+-9\b/, reason: '强制终止进程' },
]

export function detectHighRiskToolCall(
  toolName: string,
  args: Record<string, unknown>,
): { summary: string; detail: string } | null {
  if (toolName === 'bash') {
    const command = typeof args.command === 'string' ? args.command : ''
    for (const rule of HIGH_RISK_BASH_PATTERNS) {
      if (rule.pattern.test(command)) {
        return {
          summary: `请求执行高风险命令（${rule.reason}）`,
          detail: command,
        }
      }
    }
    return null
  }
  if (toolName === 'device_calendar_create') {
    const title = typeof args.title === 'string' ? args.title.trim() : '未命名日程'
    const rawStart = typeof args.start_iso === 'string' ? args.start_iso : typeof args.start === 'string' ? args.start : ''
    const ms = rawStart ? Date.parse(rawStart) : NaN
    const when = Number.isFinite(ms)
      ? new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }).format(ms)
      : rawStart
    return {
      summary: '写入系统日历日程',
      detail: when ? `日程「${title}」，时间 ${when}` : `日程「${title}」`,
    }
  }
  if (toolName === 'device_alarm_set') {
    const label = typeof args.label === 'string' && args.label.trim() ? args.label.trim() : '提醒闹钟'
    const hour = args.hour ?? ''
    const minute = args.minute !== undefined ? String(args.minute).padStart(2, '0') : ''
    return {
      summary: '设置系统闹钟',
      detail: hour !== '' ? `闹钟「${label}」，时间：${hour}:${minute}` : `闹钟「${label}」`,
    }
  }
  if (/^(?:send_email|send_external|delete_|remove_|submit_|pay_)/.test(toolName)) {
    return {
      summary: `执行外部高风险操作（${toolName}）`,
      detail: JSON.stringify(args).slice(0, 600),
    }
  }
  return null
}

function toRecord(row: Record<string, unknown>): ApprovalRequest {
  return {
    id: String(row.id),
    account_id: String(row.account_id),
    bot_id: String(row.bot_id),
    run_id: String(row.run_id),
    tool_name: String(row.tool_name),
    summary: String(row.summary),
    detail: String(row.detail),
    status: String(row.status) as ApprovalStatus,
    decision_note: row.decision_note ? String(row.decision_note) : null,
    created_at: String(row.created_at),
    resolved_at: row.resolved_at ? String(row.resolved_at) : null,
  }
}

export class ApprovalStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly account: string,
    private readonly bot: string,
    private readonly onDecision?: (request: ApprovalRequest) => void,
  ) {}

  create(input: { run_id: string; tool_name: string; summary: string; detail: string }): ApprovalRequest {
    const id = randomUUID()
    const now = new Date().toISOString()
    this.db
      .prepare(
        `INSERT INTO approval_requests
          (id, account_id, bot_id, run_id, tool_name, summary, detail, status, decision_note, created_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
      )
      .run(
        id,
        this.account,
        this.bot,
        input.run_id,
        input.tool_name.slice(0, 64),
        input.summary.slice(0, 300),
        input.detail,
        now,
      )
    return this.get(id)!
  }

  parkedRuns(): Set<string> {
    const rows = this.db.prepare(`SELECT d.run_id FROM deferred_bash_calls d JOIN runs r ON r.id=d.run_id
      WHERE r.bot_id=? AND r.status='running' AND d.consumed=0`).all(this.bot)
    return new Set(rows.map(row => String(row.run_id)))
  }

  suspend(runId: string, summary: string, detail: string, snapshot: string, inputCount?: number, toolName = 'bash') {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const owner = this.db.prepare(`SELECT 1 FROM deferred_bash_calls d JOIN approval_requests a ON a.id=d.approval_id
        WHERE a.account_id=? AND a.bot_id=? AND a.tool_name=? AND a.detail=? AND a.run_id<>? AND d.consumed=0`)
        .get(this.account, this.bot, toolName, detail, runId)
      if (owner) throw Error('Another run already owns this pending approval. Leave it pending and answer the current user message.')
      const parked = this.db.prepare(`UPDATE runs SET error_code='approval_pending', worker_pid=NULL
        WHERE id=? AND bot_id=? AND status='running' AND
        (? IS NULL OR (SELECT count(*) FROM run_events WHERE run_id=runs.id)=?)`)
        .run(runId, this.bot, inputCount ?? null, inputCount ?? null)
      if (!parked.changes) throw new Error('Approval input changed')
      const request = this.create({ run_id: runId, tool_name: toolName, summary, detail })
      this.db.prepare(`INSERT OR REPLACE INTO deferred_bash_calls(run_id,approval_id,snapshot,parked_at)
        VALUES(?,?,?,?)`).run(runId, request.id, snapshot, Date.now())
      publishInteraction(this.db,this.account,this.bot,runId,request.id,'approval',approvalQuestion(summary,detail,toolName))
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  continuation(runId: string) {
    const row = this.db.prepare(`SELECT d.snapshot, d.consumed, a.status, a.decision_note FROM deferred_bash_calls d
      JOIN deferred_decisions a ON a.id=d.approval_id JOIN runs r ON r.id=d.run_id WHERE d.run_id=? AND r.bot_id=?`)
      .get(runId, this.bot)
    return row && { snapshot: String(row.snapshot), consumed: !!row.consumed,
      decision: row.status as ApprovalStatus | 'answered', note: String(row.decision_note ?? '') }
  }

  consume(runId: string) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const claimed = this.db.prepare(`UPDATE deferred_bash_calls SET consumed=1,snapshot='{}'
        WHERE run_id=? AND consumed=0 AND EXISTS(
          SELECT 1 FROM runs r JOIN deferred_decisions a ON a.id=deferred_bash_calls.approval_id
          WHERE r.id=? AND r.status='running' AND r.bot_id=?
          AND a.id=deferred_bash_calls.approval_id AND a.status!='pending')`)
        .run(runId, runId, this.bot).changes
      if (claimed) this.db.prepare("UPDATE runs SET error_code='approval_resuming', worker_pid=? WHERE id=?").run(process.pid, runId)
      this.db.exec('COMMIT')
      return !!claimed
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  expire(): void {
    const cutoff = new Date(Date.now() - 600000).toISOString()
    const overdue = this.db.prepare(`SELECT id FROM approval_requests WHERE account_id=?
      AND bot_id=? AND status='pending' AND created_at<?`).all(this.account, this.bot, cutoff)
    for (const row of overdue) this.decide(String(row.id), 'expired', 'Approval expired')
  }

  get(id: string): ApprovalRequest | null {
    this.expire()
    return this.read(id)
  }

  private read(id: string): ApprovalRequest | null {
    const row = this.db.prepare('SELECT * FROM approval_requests WHERE id=? AND account_id=? AND bot_id=?')
      .get(id, this.account, this.bot)
    return row ? toRecord(row) : null
  }

  list(status: ApprovalStatus | 'all' = 'pending'): ApprovalRequest[] {
    this.expire()
    const rows =
      status === 'all'
        ? this.db
            .prepare('SELECT * FROM approval_requests WHERE account_id = ? AND bot_id = ? ORDER BY created_at DESC LIMIT 50')
            .all(this.account, this.bot)
        : this.db
            .prepare('SELECT * FROM approval_requests WHERE account_id = ? AND bot_id = ? AND status = ? ORDER BY created_at ASC LIMIT 50')
            .all(this.account, this.bot, status)
    return rows.map(toRecord)
  }

  resolve(id: string, decision: 'approved' | 'denied' | 'expired', note?: string): ApprovalRequest | null {
    this.expire()
    return this.decide(id, decision, note)
  }

  private decide(id: string, decision: Exclude<ApprovalStatus, 'pending'>, note?: string) {
    this.db.exec('SAVEPOINT approval_decision')
    try {
      const updated = this.db.prepare(`UPDATE approval_requests SET
        status=?, decision_note=?, resolved_at=? WHERE id=? AND account_id=? AND bot_id=? AND status='pending'`)
        .run(decision, note?.slice(0, 500) ?? null, new Date().toISOString(), id, this.account, this.bot)
      const request = this.read(id)
      if (updated.changes && request) this.onDecision?.(request)
      this.db.exec('RELEASE approval_decision')
      return request
    } catch (error) {
      this.db.exec('ROLLBACK TO approval_decision; RELEASE approval_decision')
      throw error
    }
  }
}
