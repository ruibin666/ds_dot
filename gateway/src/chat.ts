import { fork } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'

import type { Job } from './queue.ts'

export async function sendChatMessage(workerEntry: URL, root: string, accountId: string, botId: string, job: Job, id: string, foreground: boolean) {
  const worker = fork(workerEntry, [accountId, botId, job.tagged ? id : '', JSON.stringify(job.cli ?? null), ...job.ids], {
    env: { ...process.env, DSH_HOME: root }, execArgv: [], stdio: ['pipe', 'pipe', foreground ? 'inherit' : 'ignore', 'ipc'],
  })
  const closed = once(worker, 'close')
  let result: { session_id: string; text: string } | undefined
  let code = 'CHAT_FAILED'
  if (foreground) worker.stdout!.pipe(process.stdout, { end: false })
  worker.on('message', (value: unknown) => {
    if (value && typeof value === 'object' && 'session_id' in value && typeof value.session_id === 'string'
      && 'text' in value && typeof value.text === 'string') result = { session_id: value.session_id, text: value.text, ...('attachments' in value && Array.isArray(value.attachments) ? {attachments:value.attachments} : {}) }
  })
  const lines = createInterface({ input: worker.stdout! })
  lines.on('line', line => {
    try {
      const event = JSON.parse(line)
      if (event.type === 'final' && event.reason?.kind === 'completed' && typeof event.sessionId === 'string' && typeof event.text === 'string') {
        result = { session_id: event.sessionId, text: event.text, ...(event.attachments?.length ? {attachments:event.attachments} : {}) }
      }
      if (event.type === 'final' && event.reason?.kind === 'error') code = 'TURN_FAILED'
      if (event.type === 'error' && event.code === 'CONVERSATION_UNAVAILABLE') code = event.code
    } catch { /* Startup diagnostics may also appear on stdout. */ }
  })
  worker.stdin!.on('error', () => { /* An early exit is reported by the close event. */ })
  worker.stdin!.end(job.text)
  const [exitCode] = await closed
  if (exitCode === 0 && result) return result
  throw Object.assign(new Error('Main conversation turn failed'), { code })
}
