import type { Snapshot } from '../../../gateway/lib/history.js'
import { readConversationHistory, readRunHistory } from '../conversation-history.ts'
import type { EventInbox, Run } from '../event-inbox.ts'
import { readTaskTrace } from '../task-trace.ts'

export async function settleTaskFailure(
  inbox: EventInbox,
  botDirectory: string,
  id: string,
  code: string,
) {
  const evidence = await readTaskTrace(botDirectory, inbox.run(id).run.session_id, id)
  const failed = evidence.failure
  const last = evidence.last_success
  inbox.settleTask(id, 'failed', null, code, undefined, {
    direct_reason: failed ? '第' + failed.step + '步：' + failed.reason : code,
    last_success: last ? '第' + last.step + '步：' + last.action : null,
  })
}

export async function recoverInterruptedRun(
  root: string,
  account: string,
  bot: string,
  botDirectory: string,
  inbox: EventInbox,
  run: Run,
) {
  const id = run.id
  const task = run.task_id
  const log: Snapshot | undefined = await (run.session_id
    ? readRunHistory(botDirectory, run.session_id)
    : readConversationHistory(root, account, bot, true, task ?? undefined)).catch(() => undefined)
  const answer = log?.messages.find(m => m.run_id === id && m.role === 'assistant')
  if (task) {
    const code = log?.failedRuns?.get(id)
    if (!answer && code) {
      await settleTaskFailure(inbox, botDirectory, id, code)
      return
    }
    inbox.settleTask(
      id,
      answer ? 'completed' : 'unconfirmed',
      answer && log?.sessionId
        ? { session_id: log.sessionId, text: answer.text, ...(answer.attachments ? { attachments: answer.attachments } : {}) }
        : null,
      answer ? null : code ?? 'result_unconfirmed',
      answer?.output,
    )
    return
  }
  if (answer?.output && log?.sessionId) {
    inbox.publish(
      id,
      { session_id: log.sessionId, text: answer.text, ...(answer.attachments ? { attachments: answer.attachments } : {}) },
      answer.output,
      Number(answer.seq),
    )
  } else if (answer && log?.sessionId) {
    inbox.finish(
      id,
      'completed',
      { session_id: log.sessionId, text: answer.text, ...(answer.attachments ? { attachments: answer.attachments } : {}) },
      null,
    )
  } else if (log?.failedRuns?.has(id)) {
    inbox.finish(id, 'failed', null, log.failedRuns.get(id)!, run.session_id)
  } else {
    inbox.finish(id, 'unconfirmed', null, 'result_unconfirmed', run.session_id)
  }
}
