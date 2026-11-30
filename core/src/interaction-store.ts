import { randomUUID } from 'node:crypto'
import { chatSource } from './types.ts'
import type { DatabaseSync } from 'node:sqlite'
import type { ApprovalStore } from './approval-store.ts'

// Clarifications hold user-provided data. Only the permission gate creates approval_requests.
export const INTERACTION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS user_questions (
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id), question TEXT NOT NULL,
    answer TEXT, answered_at TEXT
  ) STRICT;
  CREATE TABLE IF NOT EXISTS interaction_messages (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('clarification','approval')),
    group_id TEXT NOT NULL UNIQUE REFERENCES outbox_groups(group_id), after_sequence INTEGER NOT NULL,
    reply_event TEXT UNIQUE REFERENCES events(id)
  ) STRICT;
  CREATE VIEW IF NOT EXISTS deferred_decisions AS
    SELECT id, status, resolved_at, decision_note FROM approval_requests
    UNION ALL SELECT id, CASE WHEN answered_at IS NULL THEN 'pending' ELSE 'answered' END, answered_at, answer FROM user_questions;
`

export function publishInteraction(
  db: DatabaseSync,
  account: string,
  bot: string,
  run: string,
  id: string,
  kind: 'clarification' | 'approval',
  text: string,
) {
  const key = 'interaction.' + id
  const group = 'group:' + key
  const state = db.prepare('SELECT session_id FROM runs WHERE id=? AND bot_id=?').get(run, bot)
  if (!state) throw Error('Unknown interaction run')
  const session = String(state.session_id ?? run)
  db.prepare(
    `INSERT INTO outbox_groups SELECT ?,?,?,?,?,?,coalesce(max(sequence),0)+1,?,1
    FROM outbox_groups WHERE bot_id=?`,
  ).run(group, run, bot, account, session, key, new Date().toISOString(), bot)
  db.prepare("INSERT INTO outbox_items VALUES(?,?,0,'message',?)").run(
    session + ':' + key,
    group,
    JSON.stringify([{ type: 'text', text }]),
  )
  db.prepare(
    `INSERT INTO interaction_messages(id,kind,group_id,after_sequence)
    SELECT ?,?,?,coalesce(max(sequence),0) FROM events WHERE bot_id=?`,
  ).run(id, kind, group, bot)
}

function trimWorkspacePrefix(text: string) {
  return text.replace(/(?:[A-Za-z]:)?[^\s"'`]*?(\/workspaces(?:\/|$))/g, '$1')
}

export function approvalQuestion(summary: string, detail: string, toolName = 'bash') {
  // Keep common inline credentials and internal host path prefixes out of chat history.
  const visible = trimWorkspacePrefix(
    detail
      .replace(/(\b(?:[A-Z_]*(?:PASSWORD|SECRET|TOKEN|API_KEY)|--(?:password|token|api-key))\s*(?:=|\s)\s*)(?:"[^"]*"|'[^']*'|[^\s;&|]+)/giu, '$1[已隐藏]')
      .replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9_+./=~-]+/giu, '$1[已隐藏]')
      .replace(/(https?:\/\/)[^/\s@]+:[^/\s@]+@/giu, '$1[已隐藏]@'),
  )
  const newline = visible.indexOf('\n')
  if (toolName !== 'bash') {
    const body = newline < 0 ? visible.trim() : visible.slice(newline + 1).trim()
    return `这一步涉及**${summary}**（${body}），确认继续吗？`
  }
  const fence = visible.includes('```') ? '~~~~' : '```'
  if (newline < 0) return `${summary}，确认执行吗？\n\n${fence}sh\n${visible}\n${fence}`
  const reason = summary.match(/^请求执行高风险命令（(.+)）$/u)?.[1] ?? summary
  const dir = visible.slice(0, newline).trim()
  const command = visible.slice(newline + 1).trim()
  return `这一步涉及**${reason}**，目录在 \`${dir}\`，确认执行吗？\n\n${fence}sh\n${command}\n${fence}`
}

export class InteractionError extends Error {
  override name = 'InteractionError'
}

export class InteractionStore {
  constructor(
    private db: DatabaseSync,
    private account: string,
    private bot: string,
    private approvals: ApprovalStore,
  ) {}

  history() {
    return this.db
      .prepare(
        `SELECT m.id, m.after_sequence, g.run_id, g.output_key, g.published_at
      FROM interaction_messages m JOIN outbox_groups g USING(group_id)
      WHERE g.account_id=? AND g.bot_id=? ORDER BY g.sequence`,
      )
      .all(this.account, this.bot)
  }

  pending() {
    this.approvals.expire()
    return this.db
      .prepare(
        `SELECT m.id, m.kind, i.item_id AS message_id, json_extract(i.payload_json, '$[0].text') AS prompt, q.question, a.summary, a.detail
      FROM interaction_messages m JOIN outbox_groups g USING(group_id) JOIN outbox_items i USING(group_id)
      JOIN deferred_bash_calls d ON d.approval_id=m.id AND d.consumed=0
      JOIN deferred_decisions s ON s.id=m.id AND s.status='pending'
      LEFT JOIN user_questions q ON q.id=m.id LEFT JOIN approval_requests a ON a.id=m.id
      WHERE g.account_id=? AND g.bot_id=? ORDER BY g.sequence DESC`,
      )
      .all(this.account, this.bot)
  }

  ask(run: string, question: string, snapshot: string, count: number) {
    if (typeof question !== 'string' || !question.trim() || question.length > 1000)
      throw Error('Provide one concise question')
    const id = randomUUID()
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const parked = this.db
        .prepare(
          `UPDATE runs SET error_code='approval_pending',worker_pid=NULL WHERE id=? AND bot_id=?
        AND status='running' AND error_code IS NOT 'approval_pending' AND (SELECT count(*) FROM run_events WHERE run_id=?)=?`,
        )
        .run(run, this.bot, run, count)
      if (!parked.changes) throw Error('Question input changed')
      this.db.prepare('INSERT INTO user_questions(id,run_id,question) VALUES(?,?,?)').run(id, run, question.trim())
      this.db
        .prepare('INSERT OR REPLACE INTO deferred_bash_calls(run_id,approval_id,snapshot,parked_at) VALUES(?,?,?,?)')
        .run(run, id, snapshot, Date.now())
      publishInteraction(this.db, this.account, this.bot, run, id, 'clarification', question.trim())
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  reply(
    run: string,
    id: string,
    event: string,
    decision?: 'approved' | 'denied',
    note?: string,
  ): { kind: 'approval' | 'clarification'; decision: 'approved' | 'denied' | 'answered'; already_resolved?: boolean } {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const rows = this.pending()
      const request = rows.find((row) => row.id === id)
      const input = this.db
        .prepare(
          `SELECT e.sequence,e.payload FROM events e JOIN run_events m ON m.event_id=e.id JOIN runs r ON r.id=m.run_id AND r.status='running'
        WHERE m.run_id=? AND e.id=? AND e.bot_id=? AND e.source_id=? AND e.type='chat.message'`,
        )
        .get(run, event, this.bot, chatSource)
      const prior = this.db.prepare('SELECT id, kind FROM interaction_messages WHERE reply_event=?').get(event)
      if (input && prior?.id === id) {
        const resolved = this.db.prepare('SELECT status FROM deferred_decisions WHERE id=?').get(id)
        this.db.exec('COMMIT')
        return {
          kind: String(prior.kind) as 'approval' | 'clarification',
          decision: (String(resolved?.status ?? 'answered') as 'approved' | 'denied' | 'answered'),
          already_resolved: true,
        }
      }
      if (!input || !request) throw new InteractionError('No matching current user message and open request')
      const { text, quote } = JSON.parse(String(input.payload))
      const origin = this.db
        .prepare(
          `SELECT m.after_sequence FROM interaction_messages m WHERE m.id=?`,
        )
        .get(id)!
      if (
        Number(input.sequence) <= Number(origin.after_sequence) ||
        (quote && (quote.role !== 'assistant' || quote.message_id !== request.message_id))
      ) {
        throw new InteractionError('User message refers to a different message or predates this request')
      }
      const userNote = (typeof note === 'string' && note.trim() ? note.trim() : String(text ?? '')).trim()
      let outcome: 'approved' | 'denied' | 'answered'
      if (request.kind === 'approval') {
        if (decision !== 'approved' && decision !== 'denied') {
          throw new InteractionError('Explicit decision ("approved" or "denied") is required for an approval request')
        }
        const saved = this.approvals.resolve(id, decision, userNote)
        if (saved?.status !== decision) throw new InteractionError('The original action is no longer pending')
        outcome = decision
      } else {
        this.db
          .prepare('UPDATE user_questions SET answer=?,answered_at=? WHERE id=? AND answered_at IS NULL')
          .run(userNote, new Date().toISOString(), id)
        outcome = 'answered'
      }
      this.db.prepare('UPDATE interaction_messages SET reply_event=? WHERE id=?').run(event, id)
      this.db.exec('COMMIT')
      return { kind: String(request.kind) as 'approval' | 'clarification', decision: outcome }
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
}
