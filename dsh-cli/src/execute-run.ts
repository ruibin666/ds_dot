import { join, resolve } from 'node:path'
import type { BashApprovalHooks } from '@personal-agent/dsh-personal-agent/main-conversation'
import { loadLayeredEnv } from '@deepseek-ai/dsh-app-boot'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { acquireRun, acquireBackgroundSlot, inboxOwner } from '../../core/lib/worker-lock.js'
import {
  readAccountPermissionConfig,
  resolveAccountPermissionKnobs,
  resolveTenantExecutionPolicy,
} from '../../core/lib/index.js'
import type { Snapshot } from '../../gateway/lib/history.js'
import { openIdentity } from '../../gateway/lib/identity.js'
import type { Job } from '../../gateway/lib/queue.js'
import { accountMemory } from '../../memory/lib/index.js'
import { chatSource, EventInbox } from './event-inbox.ts'
import { receipt } from './gateway-attachments.ts'
import { runMainConversation } from './main-conversation.ts'
import { publishOutput } from './output-files.ts'
import { buildForegroundResponse, makeRevisionChecker } from './runners/foreground-run.ts'
import { recoverInterruptedRun, settleTaskFailure } from './runners/recover-run.ts'
import { buildTaskContext } from './runners/task-run.ts'
import { readTaskTrace } from './task-trace.ts'

export async function executeRun(account: string, bot: string, id: string) {
  const root = resolveDshHome()
  const owner = inboxOwner(root, account, bot)
  using inbox = new EventInbox(owner)
  using lease = acquireRun(owner.botDirectory, () => inbox.run(id))
  if (!lease) return

  const { run, events } = lease.current
  const first = events[0]!
  const task = run.task_id
  const scheduled = inbox.isScheduleWork(first)
  const isInternalCallback = !scheduled && !task && inbox.isOutboxDelivery(first)
  // Pipeline 2 handles all foreground chat, scheduled executions, and Pipeline 3 background callbacks.
  const immediate = scheduled || isInternalCallback || (first.source_id === chatSource && first.payload.response_lane === 'immediate')
  const ticket = run.status === 'running' ? inbox.approvals.continuation(id) : undefined
  if (ticket?.decision === 'pending') return
  const resuming = ticket && !ticket.consumed
  // Pipeline 1 (quick holding reply) only applies to fresh user chat messages, never resumed runs.
  const enableQuickResponse = immediate && !resuming && !scheduled && !isInternalCallback && !task && first.type === 'chat.message'
  if (run.status === 'running' && immediate && !resuming && !inbox.canResumeResponse(id)) {
    if (task) inbox.settleTask(id, 'unconfirmed', null, 'result_unconfirmed')
    else if (isInternalCallback) inbox.failDelivery(id, 'result_unconfirmed', false)
    else inbox.finish(id, 'unconfirmed', null, 'result_unconfirmed', run.session_id)
    return
  }
  if (run.status === 'running' && !immediate && !resuming) {
    await recoverInterruptedRun(root, account, bot, owner.botDirectory, inbox, run)
    return
  }

  using identity = openIdentity(root)
  const accountRow = identity.prepare(`
    SELECT a.id, (a.id = i.admin_id) AS is_admin
    FROM accounts a JOIN instance i ON i.singleton = 1
    WHERE a.id = ? AND a.status = 'active'
  `).get(account) as { id?: string; is_admin?: number } | undefined
  if (!accountRow) {
    if (task) inbox.settleTask(id, 'failed', null, 'account_disabled')
    else inbox.finish(id, 'failed', null, 'account_disabled')
    return
  }
  const tenantPolicy = resolveTenantExecutionPolicy(root, account, accountRow.is_admin === 1 ? 'admin' : 'member')
  using capacity = task ? acquireBackgroundSlot(root, account, tenantPolicy.maxConcurrentTasks) : undefined
  if (task && !capacity) return
  if (!resuming && !(immediate && run.status === 'running') && !inbox.start(id)) return
  if ((scheduled || isInternalCallback) && inbox.stopReplayedDelivery(id)) return
  if (scheduled && inbox.stopCancelledScheduleWork(id)) return

  let publishing = false
  try {
    const global = accountMemory(owner.accountDirectory)
    const workspace = join(owner.accountDirectory, 'workspaces', 'default-workspace')
    const outputPaths = new Map<string, string>()
    const ownsRevision = makeRevisionChecker(inbox, workspace, id)
    const trace = (session: string | null, execution: string, step?: number) => readTaskTrace(owner.botDirectory, session, execution, step)

    const taskContext = task ? buildTaskContext(inbox, global, id, task, events, outputPaths) : undefined
    const inputs = await Promise.all(
      events.map(async (event, index) => {
        const job = event.source_id === chatSource ? (event.payload as unknown as Omit<Job, 'ids'> & { attachment_ids: string[] }) : undefined
        const internal = event.type === 'onboarding.greeting' || event.type === 'timer.fired' || event.type === 'agent.event' || isInternalCallback
        const text = taskContext
          ? taskContext.formatInputText(event, index)
          : internal
            ? JSON.stringify({ event_id: event.id, source_id: event.source_id, type: event.type, payload: event.payload })
            : String(event.payload.text ?? '')
        const fileKeys = job?.attachment_ids ?? (index === 0 ? taskContext?.sourceFiles ?? [] : [])
        return {
          event_id: event.id,
          internal,
          ...(job?.tagged ? { client_message_id: event.source_event_id } : {}),
          text,
          attachments: await Promise.all(fileKeys.map(key => receipt(root, account, key))),
        }
      }),
    )

    const attachments: NonNullable<Snapshot['messages'][number]['attachments']> =
      ((scheduled && inbox.isTaskDelivery(first)) || isInternalCallback) && Array.isArray(first.payload.attachments)
        ? [...first.payload.attachments]
        : []

    const response = immediate
      ? await buildForegroundResponse({
          root,
          account,
          bot,
          accountDirectory: owner.accountDirectory,
          workspace,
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
        })
      : undefined

    const cli = first.source_id === chatSource ? (first.payload as unknown as Job).cli : undefined
    const fail = (code: string, terminalFlushed = false) =>
      task && terminalFlushed
        ? settleTaskFailure(inbox, owner.botDirectory, id, code)
        : isInternalCallback
          ? inbox.failDelivery(id, code)
          : (!publishing || terminalFlushed) &&
            (task ? inbox.settleTask(id, 'failed', null, code) : inbox.finish(id, 'failed', null, code, inbox.run(id).run.session_id))

    const requestedMode = readAccountPermissionConfig(owner.accountDirectory).mode
    const permKnobs = resolveAccountPermissionKnobs(
      tenantPolicy.role !== 'admin' && (requestedMode === 'auto' || requestedMode === 'danger-full-access') ? 'workspace-write' : requestedMode,
    )
    const bashApproval: BashApprovalHooks = {
      mode: permKnobs.mode === 'read-only' ? 'deny' : permKnobs.mode === 'danger-full-access' ? 'allow' : 'ask',
      suspend: (summary, detail, snapshot, inputCount, toolName) => inbox.approvals.suspend(id, summary, detail, snapshot, inputCount, toolName),
      consume: () => inbox.approvals.consume(id),
      ...(resuming ? { resume: { snapshot: ticket.snapshot, decision: ticket.decision, note: ticket.note } } : {}),
    }
    if (response) response.bashApproval = bashApproval
    // Android PRoot has no OS sandbox backend (bubblewrap/landlock); PRoot itself
    // isolates the container while bashApproval enforces read-only / ask / allow.
    const effectiveSandbox =
      (process.env.DS_DOT_RUNTIME ?? '').startsWith('android') && permKnobs.sandbox === 'workspace-write'
        ? 'danger-full-access'
        : permKnobs.sandbox
    process.env.DSH_PERMISSION_MODE = effectiveSandbox

    await runMainConversation(
      {
        inboxRun: {
          id,
          claimedAt: run.claimed_at,
          inputs,
          bashApproval,
          ...(task ? {askUser:(question:string,snapshot:string) => inbox.interactions.ask(id,question,snapshot,events.length)} : {}),
          ...(taskContext ? taskContext.hooks : {}),
          ...(response ? { response } : {}),
          createEvent: (callId, instruction, request) => inbox.createAgentEvent(id, callId, instruction, request),
          bind: session => inbox.bind(id, session),
          fail,
          beginTerminal: () => {
            publishing = true
          },
          publish: (session_id, text, files, decision, seq) => {
            if (task) return inbox.settleTask(id, 'completed', { session_id, text, ...(files?.length ? { attachments: files } : {}) }, null, decision)
            return inbox.publish(id, { session_id, text, ...(files?.length ? { attachments: files } : {}) }, decision, seq)
          },
        },
        publishOutput: async path => {
          if (immediate && ownsRevision(path)) throw Error('The original background task owns this revision and its file delivery.')
          const file = await publishOutput(root, account, path)
          outputPaths.set(file.attachment_id, resolve(workspace, path))
          return file
        },
        environment: loadLayeredEnv('dsh'),
        tenantPolicy,
        profile: 'headless',
        patchFiles: cli?.patches ?? [],
        fromDefaultProfile: cli?.fromDefaultProfile,
        args: cli?.args ?? ['--permission-mode', effectiveSandbox, '--approval-policy', permKnobs.approval, '--json', '-'],
      },
      { accountId: account, botId: bot, ...(task ? { taskId: task } : {}) },
    )
  } catch (error) {
    const errorCode =
      error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'model_service_error'
        ? 'model_service_error'
        : 'chat_failed'
    if (isInternalCallback) inbox.failDelivery(id, errorCode)
    else if (!publishing && task) inbox.settleTask(id, 'failed', null, errorCode)
    else if (!publishing) inbox.finish(id, 'failed', null, errorCode, inbox.run(id).run.session_id)
    throw error
  }
}
