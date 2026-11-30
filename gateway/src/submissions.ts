import type { HistoryReader } from './history.ts'
import { EventInbox } from './event-inbox.ts'
import { inboxOwner, executionLock } from './queue.ts'

export const submissionPath = /^\/api\/v1\/chat\/submissions\/([A-Za-z0-9_-]{1,128})$/

// Shared by both listeners. After a process restart only durable evidence counts.
export class Submissions {
  async lookup(history: HistoryReader, root: string, account: string, bot: string, id: string, grouped = false) {
    const owner = inboxOwner(root, account, bot)
    using inbox = new EventInbox(owner)
    const event = inbox.chatEvent(id)
    if (!event) return
    let run = inbox.progress(event.id)
    const log = run?.started_at ? await history(root, account, bot).catch(() => undefined) : undefined
    if (run?.status === 'running') run = inbox.progress(event.id)
    const user = log?.messages.find(m => m.role === 'user' && m.event_id === event.id)
    const assistant = log?.messages.find(m => m.role === 'assistant' && run && m.run_id === run.id && m.group?.group_id !== 'group:' + run.id + ':quick')
    let result = run?.result ? JSON.parse(run.result) : null
    if (!result && (event.payload.response_lane !== 'immediate' || run?.status === 'completed') && assistant && log?.sessionId && (!assistant.output || run?.status === 'completed')) {
      result = { session_id: log.sessionId, text: assistant.text, ...(assistant.attachments ? { attachments: assistant.attachments } : {}) }
    }
    if (result && run?.status === 'completed' && !run.result) inbox.restoreResult(run.id, result)
    let state = 'queued'
    if (result) state = 'completed'
    else if (run?.status === 'failed') state = 'failed'
    else if (run?.status === 'unconfirmed') state = 'unconfirmed'
    else if (run?.status === 'running' && run.error_code === 'approval_pending') state = 'processing'
    else if (run?.status === 'running') {
      using free = executionLock(owner.botDirectory)
      state = free && event.payload.response_lane !== 'immediate' ? 'unconfirmed' : user ? 'processing' : 'accepted'
    }
    const group = run?.status === 'completed' ? inbox.group(run.id) : null
    if (result && grouped) result = { ...result, output_group: group }
    return {
      ...(grouped ? {
        group_id: group?.group_id ?? null,
        assistant_message_ids: group?.items.map(item => item.message_id) ?? (assistant ? [log!.sessionId + ':' + assistant.seq] : []),
      } : {}),
      client_message_id: id,
      sequence: event.sequence,
      state,
      ...(run?.error_code === 'outbox_pending' ? { delivery_state: 'pending' } : {}),
      run_id: run?.id ?? null,
      session_id: result?.session_id ?? run?.session_id ?? null,
      user_message_id: user ? log!.sessionId + ':' + user.seq : null,
      assistant_message_id: group?.items[0]?.message_id ?? (assistant ? log!.sessionId + ':' + assistant.seq : null),
      result,
      error_code: run?.error_code ?? null,
    }
  }
}
