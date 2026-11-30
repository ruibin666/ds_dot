import { createHash } from 'node:crypto'

import type { Attachment, MessageQuote } from './attachments.ts'

import type { Decision, OutboxGroup as Group } from '../../core/lib/index.js'

export type Snapshot = { sessionId: string | null; failedIds?: Set<string>; failedRuns?: Map<string,string>; messages: { client_message_id?: string; run_id?:string; event_id?:string; received_at?:string; quote?: MessageQuote; output?:Decision; group?:Group; seq: number|string; role: 'user' | 'assistant'; text: string; attachments?: Attachment[] }[] }
export type HistoryReader = (root: string, accountId: string, botId: string) => Promise<Snapshot>

export function historyQuery(params: URLSearchParams) {
  for (const key of params.keys()) {
    if (!['limit', 'after', 'before'].includes(key) || params.getAll(key).length !== 1) return
  }
  const limit = params.get('limit') ?? '50'
  const after = params.get('after')
  const before = params.get('before')
  if (!/^[1-9]\d{0,2}$/.test(limit) || Number(limit) > 100 || (after !== null && before !== null)) return
  if (after === '' || before === '') return
  return { limit: Number(limit), after, before }
}

export function historyPage(snapshot: Snapshot, instance: string, account: string, bot: string, query: NonNullable<ReturnType<typeof historyQuery>>, grouped=false) {
  const { messages, sessionId } = snapshot
  const { limit, before, after } = query
  // Include the ordered prefix so a late insertion before the anchor invalidates the cursor.
  const scope = (id: string | null) => createHash('sha256').update(JSON.stringify([grouped ? 3 : 2, instance, account, bot, id])).digest('base64url')
  const prefix = scope(sessionId) + '.'
  const origin = scope(null) + '.start'
  const cursor = (index: number) => {
    const digest = createHash('sha256')
    for (let i = 0; i <= index; i++) digest.update(JSON.stringify(messages[i]!.seq) + '\n')
    return prefix + digest.digest('base64url') + ':' + messages[index]!.seq
  }
  let low = 0
  let high = messages.length
  const anchor = before ?? after
  if (anchor !== null) {
    if (after !== null && (anchor === origin || anchor === prefix + 'start')) {
      low = 0
    } else {
      const seq = anchor.slice(anchor.indexOf(':') + 1)
      const index = messages.findIndex(m => String(m.seq) === seq)
      if (index < 0 || cursor(index) !== anchor) return
      if (before !== null) high = index
      else low = index + 1
    }
  }
  const start = after !== null ? low : Math.max(low, high - limit)
  const end = Math.min(high, start + limit)
  const page = messages.slice(start, end)
  return {
    session_id: sessionId,
    messages: page.map(m => {
      const createdAt = m.received_at
      return {
        ...(grouped && m.group ? {output_group:m.group} : {}),
        message_id: sessionId + ':' + m.seq,
        role: m.role,
        text: m.text,
        ...(createdAt ? {created_at: createdAt} : {}),
        ...(m.quote ? {quote: m.quote} : {}),
        ...(m.run_id ? {run_id:m.run_id} : {}),
        ...(m.client_message_id ? {client_message_id: m.client_message_id} : {}),
        ...(m.attachments ? {attachments: m.attachments} : {}),
      }
    }),
    older_cursor: start > 0 && page.length ? cursor(start) : null,
    resume_cursor: before !== null ? null : page.length ? cursor(end - 1) : after ?? prefix + 'start',
    has_more_after: after !== null && end < high,
  }
}
