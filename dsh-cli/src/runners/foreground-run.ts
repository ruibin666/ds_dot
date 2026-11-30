import { createMemoryContext } from '@personal-agent/dsh-personal-agent/memory/context'
import { join, resolve } from 'node:path'
import { scheduleTools } from '../../../calendar/lib/index.js'
import type { Snapshot } from '../../../gateway/lib/history.js'
import { type accountMemory } from '../../../memory/lib/index.js'
import type { ImmediateResponse } from '../../packages/personal-agent/lib/immediate-response.js'
import { readConversationHistory } from '../conversation-history.ts'
import { chatSource, type EventInbox, type InboxEvent } from '../event-inbox.ts'
import { receipt } from '../gateway-attachments.ts'
import { publishFileBytes, publishOutput } from '../output-files.ts'

type AccountMemory = ReturnType<typeof accountMemory>

async function prepareCallbackContext(options: {
  root: string
  account: string
  inbox: EventInbox
  global: AccountMemory
  first: InboxEvent
  attachments: NonNullable<Snapshot['messages'][number]['attachments']>
}) {
  const { root, account, inbox, global, first, attachments } = options
  const callbackContext: Record<string, unknown> = {
    event_type: first.type,
    ...first.payload,
  }
  if (Array.isArray(callbackContext.applied_memory)) {
    callbackContext.applied_memory = global.historical(callbackContext.applied_memory)
  }

  const savedFallback = first.payload.fallback
  let fallbackMessages =
    typeof savedFallback === 'string'
      ? [savedFallback]
      : Array.isArray(savedFallback)
        ? savedFallback.filter((line): line is string => typeof line === 'string' && !!line.trim())
        : undefined

  const requests = inbox.taskDeliveryRequests(first)
  if (requests.length) callbackContext.original_user_requests = requests

  if (first.type === 'schedule.notice' && typeof callbackContext.period_file === 'string') {
    try {
      const file = await publishOutput(root, account, callbackContext.period_file)
      attachments.push(file)
      fallbackMessages = ['本期的《' + file.name + '》已附上。']
    } catch (error) {
      const reason = error instanceof Error ? error.message : 'attachment_store_error'
      callbackContext.delivery_failure = { file: callbackContext.period_file, reason }
      fallbackMessages = ['本期文件未能附上：' + reason]
    }
  }

  const observations = first.payload.observations ?? first.payload.schedule_observations
  if (Array.isArray(observations)) {
    for (const check of observations) {
      if (typeof check.file_delivery !== 'string') continue
      try {
        const file = await inbox.prepareScheduleAttachment(check.file_delivery, (path, data) => publishFileBytes(root, account, path, data))
        if (!attachments.some(a => a.attachment_id === file.attachment_id)) attachments.push(file)
        if (first.type === 'schedule.notice') fallbackMessages = ['《' + file.name + '》有新版了，文件已随消息附上。']
      } catch (error) {
        const reason = error instanceof Error ? error.message : 'attachment_store_error'
        callbackContext.delivery_failure = { file: check.file, reason }
        if (first.type === 'schedule.notice') fallbackMessages = ['《' + check.file + '》有新版了，这次未能附上文件。']
      }
    }
  }

  callbackContext.attachments = attachments
  return { callbackContext, fallbackMessages }
}

export async function buildForegroundResponse(options: {
  root: string
  account: string
  bot: string
  accountDirectory: string
  workspace: string
  inbox: EventInbox
  global: AccountMemory
  id: string
  first: InboxEvent
  scheduled: boolean
  isInternalCallback: boolean
  enableQuickResponse: boolean
  attachments: NonNullable<Snapshot['messages'][number]['attachments']>
  outputPaths: Map<string, string>
  ownsRevision: (path: string) => boolean
  trace: (session: string | null, execution: string, step?: number) => Promise<unknown>
}): Promise<ImmediateResponse> {
  const {
    root,
    account,
    bot,
    accountDirectory,
    inbox,
    global,
    id,
    first,
    scheduled,
    isInternalCallback,
    enableQuickResponse,
    attachments,
    outputPaths,
    ownsRevision,
    trace,
  } = options

  const actionReceipts = () =>
    inbox.actionReceipts(id).map(row => ({
      ...row,
      attachments: row.attachments.filter(file => {
        const path = outputPaths.get(file.attachment_id)
        return !path || !ownsRevision(path)
      }),
    }))

  const publishedHistory = () =>
    inbox
      .publishedCommissionHistory(id, inbox.isTaskDelivery(first) ? String(first.payload.task_id) : null)
      .map(({ channel, published_at, parts }) => ({ channel, published_at, parts }))

  const callbackData = isInternalCallback
    ? await prepareCallbackContext({ root, account, inbox, global, first, attachments })
    : undefined

  return {
    isOnboardingGreeting: first.type === 'onboarding.greeting',
    isProactiveCheck: inbox.isProactiveCheck(first),
    ...(scheduled
      ? {
          ongoingFollowup: !!(first.payload.facts as { observation?: { check_interval_seconds?: number } })?.observation?.check_interval_seconds,
          scheduled: {
            agreement: first.payload.agreement,
            period: first.payload.period,
            facts: first.payload.facts,
            prior_receipts: inbox.scheduleWork.prior(first.id),
            observation: inbox.scheduleWork.observe(first.id),
          },
          readScheduledVersion: (version, offset) => inbox.scheduleWork.read(first.id, version, offset),
        }
      : {}),
    ...(isInternalCallback && callbackData
      ? {
          isInternalCallback: true,
          callbackContext: callbackData.callbackContext,
          ...(callbackData.fallbackMessages ? { fallbackMessages: callbackData.fallbackMessages } : {}),
          publishedHistory,
        }
      : {}),
    ...(!scheduled && !isInternalCallback && first.source_id === chatSource ? {interactions: {
      pending: () => inbox.interactions.pending().map(({id,kind,message_id,prompt,summary,question}) => ({id,kind,message_id,prompt,summary,question})),
      ask: (question: string,snapshot: string,count: number) => inbox.interactions.ask(id,question,snapshot,count),
      reply: (request: string,event: string,decision?: 'approved' | 'denied',note?: string) => inbox.interactions.reply(id,request,event,decision,note),
    }} : {}),
    firstReceivedAt: first.received_at,
    botDirectory: join(accountDirectory, 'bots', bot),
    tracking: {
      create: input => inbox.tracking.create(input as Parameters<typeof inbox.tracking.create>[0]),
      list: status => inbox.tracking.list(status as Parameters<typeof inbox.tracking.list>[0]),
      update: (itemId, patch) => inbox.tracking.update(itemId, patch as Parameters<typeof inbox.tracking.update>[1]),
    },
    memory: createMemoryContext({
      accountDirectory, bot, runId: id, global,
      pendingDeliveries: inbox.pendingMemoryDeliveries(),
      runEvents: () => inbox.run(id).events,
      withMemoryWrite: (write, run, event) => inbox.withMemoryWrite(write, run, event),
    }),
    work: inbox.workRecord(id),
    scheduleTools,
    schedule: (name, args) => inbox.schedules.call(id, name, args),
    loopState: (rounds, ms) => inbox.loopState(id, rounds, ms, enableQuickResponse ? first.received_at : undefined),
    ...(enableQuickResponse
      ? {
          publishedHistory,
          publishProgress: (version: number, session: string, text: string) => inbox.publishProgress(id, version, session, text),
          quickReceipt: () => {
            const row = inbox.progressReceipt(id)
            return row && typeof row.text === 'string' && row.text.trim() ? { text: row.text } : null
          },
        }
      : {}),
    reserveRound: () => inbox.reserveRound(id, true),
    beginAction: (key, name) => inbox.beginAction(id, key, name),
    finishAction: (key, outcome) => inbox.finishAction(id, key, outcome),
    actionReceipts,
    receipts: () => inbox.loopReceipts(id),
    register: (version, key, op, summary) => inbox.registerOperation(id, version, key, op, summary, true),
    seal: (version, evidence) => inbox.sealResponse(id, version, evidence),
    save: messages => inbox.saveComposition(id, messages),
    defer: () => inbox.deferComposition(id),
    tasks: () => inbox.taskSnapshots(true),
    listTasks: (status, limit, cursor) => inbox.listTasks(status, limit, cursor),
    detail: (taskId, execution, step) => inbox.taskDetail(taskId, trace, execution, step),
    anchor: seq => inbox.anchorResponse(id, seq),
    history: async () => {
      const parked = inbox.approvals.parkedRuns()
      return (await readConversationHistory(root, account, bot)).messages.filter(m =>
        m.run_id !== id && !(m.run_id && parked.has(m.run_id)))
    },
    inputs: () =>
      Promise.all(
        inbox.run(id).events.map(async e => {
          const ids = e.source_id === chatSource ? (e.payload.attachment_ids as string[] | undefined) : undefined
          const files = ids?.length ? await Promise.all(ids.map(async key => (await receipt(root, account, key)).part)) : []
          const quote = e.source_id === chatSource && e.payload.quote && typeof e.payload.quote === 'object'
            ? (e.payload.quote as { message_id: string; role: 'user' | 'assistant'; text: string })
            : undefined
          return { event_id: e.id, text: String(e.payload.text ?? ''), attachments: files, ...(quote ? { quote } : {}) }
        }),
      ),
    version: () => inbox.responseVersion(id),
    fail: (version, code, detail) => inbox.failResponse(id, version, code, detail),
    publish: (version, session_id, messages, handoff, silentReason) =>
      inbox.publishResponse(
        id,
        version,
        { session_id, text: messages.join('\n\n'), attachments: [...attachments, ...actionReceipts().flatMap(row => row.attachments)] },
        { version: 1, messages },
        handoff,
        silentReason,
      ),
  }
}

export function makeRevisionChecker(inbox: EventInbox, workspace: string, id: string) {
  return (path: string) => inbox.revisionPaths(id).includes(resolve(workspace, path))
}
