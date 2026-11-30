import { streamProductRequest } from './models/complete.ts'
import { memoryToolNames, executeMemoryTool } from './memory/tools.ts'
import { trackingToolNames, executeTrackingTool } from './proactive/tools.ts'
import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { BlockAssembler, createAssistantMessage, createToolResultMessage, LlmError, type RequestMessage, type ToolCallBlock } from '@deepseek-ai/dsh-llm'
import { canonicalHeader, headerEquals, type SessionId } from '@deepseek-ai/dsh-session'
import type { AppliedMemory } from '../../../../memory/lib/global.js'
import { checkToolArgsForTenant, detectHighRiskToolCall, isToolAllowedForTenant } from '../../../../core/lib/index.js'
import { chatHistoryText, DEFAULT_CHAT_HISTORY_TOKENS, recentChatHistory, quickChatHistory } from './chat-history-budget.ts'
import { searchConversation } from './conversation-search.ts'
import type { DeliveredFile } from './present.ts'
import { botNoteSource, botNotesPreamble, buildForegroundSystemPrompt, responseLanguageInstruction, quickProfileInstruction } from './prompts/foreground.ts'
import { composeQuickResponse, InvalidQuickReply, QuickResponse, readQuickResponseConfig } from './quick-response.ts'
import {
  canReceiveInput,
  containsToolEnvelope,
  describeTasks,
  errorReason,
  HandoffValidationError,
  nativeNames,
  readComposition,
  recordedNames,
  statusFor,
  submitOperation,
} from './tools/helpers.ts'
import { buildProductTools, sendMessageTool } from './tools/schemas.ts'

export type NativeOutcome = {
  isError: boolean
  content: ReturnType<typeof createToolResultMessage>['content']
  attachments?: DeliveredFile[]
}
export type NativeContext = { agent: Agent; presented: Map<string, DeliveredFile> }
export type BotNoteSnapshot = { revision: string; state: string; content: string; characters: number; limit: number }
export type TaskOperation = {
  stop?: boolean
  candidate_ids?: string[]
  evidence_work_ids?: string[]
  instruction: string
  event_ids: string[]
  task_id?: string
  review_conflict?: boolean
  applied_memory?: AppliedMemory[]
}
export type TaskSnapshot = {
  task_id: string
  status: string
  final_pending?: number
  subject?: string | null
  text?: string | null
  next?: string | null
  updated_at: string
  attachments?: ReadonlyArray<{ name: string; attachment_id: string }> | null
}
export type ResponseInput = {
  event_id: string
  text: string
  quote?: { message_id: string; role: 'user' | 'assistant'; text: string }
  attachments?: Context['gatewayAttachments'][number]['part'][]
}

export interface ImmediateResponse {
  isOnboardingGreeting?: boolean
  isProactiveCheck?: boolean
  memory?: {
    pendingDeliveries?: unknown
    snapshot: BotNoteSnapshot
    directory: unknown
    search(query: string): unknown
    readGlobal(id: string): unknown
    updateGlobal(args: Record<string, unknown>, call: string): unknown
    read(): BotNoteSnapshot
    update(args: Record<string, unknown>, call: string): unknown
  }
  ongoingFollowup?: boolean
  scheduled?: unknown
  isInternalCallback?: boolean
  callbackContext?: Record<string, unknown>
  fallbackMessages?: string[]
  firstReceivedAt?: string
  botDirectory?: string
  tracking?: {
    create(input: Record<string, unknown>): unknown
    list(status?: string): unknown
    update(id: string, patch: Record<string, unknown>): unknown
  }
  interactions?: {
    pending(): unknown[]
    ask(question: string, snapshot: string, count: number): void
    reply(requestId: string, eventId: string, decision?: 'approved' | 'denied', note?: string): unknown
  }
  bashApproval?: import('./main-conversation.ts').BashApprovalHooks
  readScheduledVersion?(version: string, offset: number): unknown
  scheduleTools?: {
    name: string
    description: string
    parameters: { type: string; properties: Record<string, unknown>; required: string[]; additionalProperties: boolean }
  }[]
  schedule?(name: string, args: Record<string, unknown>): unknown
  work?: {
    start(preceding: unknown): void
    recent(): unknown[]
    resume(id?: string, schedule?: string, occurrenceRun?: string): unknown
    readObservation(id: number, offset: number): unknown
    snapshot(): unknown
    beginStep?(call: string, tool: string, reference: string): void
    observe(call: string, tool: string, reference: string, excerpt: string, failed: boolean): void
  }
  anchor(seq: number): void
  history(): Promise<{ role: 'user' | 'assistant'; text: string; received_at?: string }[]>
  inputs(): ResponseInput[] | Promise<ResponseInput[]>
  version(): number
  listTasks(status?: string, limit?: number, cursor?: string): unknown
  detail?(task: string, execution?: string, step?: number): Promise<TaskSnapshot>
  beginAction?(key: string, name: string): NativeOutcome | undefined
  finishAction?(key: string, result: NativeOutcome): void
  actionReceipts?(): { name: string; status: string; attachments?: DeliveredFile[] }[]
  tasks(): TaskSnapshot[]
  publish(version: number, session: string, messages: string[], operations?: TaskOperation[], silentReason?: string): boolean
  loopState(maxRounds: number, timeoutMs: number): {
    rounds: number
    deadline: number
    limit: number
    evidence: unknown
    composed: string[] | null
  }
  publishedHistory?(): unknown[]
  publishProgress?(version: number, session: string, text: string): void
  quickReceipt?(): { text: string } | null
  reserveRound(): boolean
  receipts(): Record<string, unknown>[]
  register(version: number, key: string, op: TaskOperation, summary: string): { task_id: string; registered: boolean }
  seal(version: number, evidence: unknown): boolean
  save(messages: string[]): void
  defer(): void
  fail(version: number, code: string, detail: { stage: string; reason: string }): boolean
}

function textMessage(text: string): RequestMessage {
  return { role: 'user', content: [{ type: 'text', text }] }
}

const productEffects = new Set(['memory_update', 'track_item', 'update_tracked_item', 'schedule_create', 'schedule_edit', 'start_background_task', 'update_background_task', 'cancel_task', 'handoff'])

const terminalTaskTools = new Set(['start_background_task', 'update_background_task', 'cancel_task', 'handoff', 'send_message', 'compose_reply'])

export class ModelServiceError extends Error {
  readonly code = 'model_service_error'
  constructor(message = 'Model service interrupted without producing a reply') {
    super(message)
    this.name = 'ModelServiceError'
  }
}

type LoopResult = {
  messages: string[]
  silentReason?: string | undefined
  continuation?: { seconds: number; reason: string } | undefined
  explicitlyFinished?: boolean | undefined
  stop: string
  evidence: Record<string, unknown>
}

async function runLoop(
  ctx: Context,
  response: ImmediateResponse,
  sessionId: SessionId,
  selection: ModelSelection,
  inputs: ResponseInput[],
  historyBudget: number,
  signal: AbortSignal,
  rounds: number,
  limit: number,
  native?: NativeContext,
  quick?: QuickResponse,
): Promise<LoopResult> {
  let dispatch: Promise<unknown> | undefined
  const user = inputs.map(e => e.text)
  let explicitlyFinished = false
  let continuation: { seconds: number; reason: string } | undefined
  let silentReason: string | undefined
  let quickNotedText: string | undefined
  const candidates = new Set<string>()
  const observed = new Map<string, AppliedMemory>()
  const sentMessages: string[] = []
  const draft: string[] = []
  const errors: string[] = []
  let actionSequence = 0

  const approval = response.bashApproval
  let resume = approval?.resume && JSON.parse(approval.resume.snapshot) as {
    clarification?: boolean; messages: RequestMessage[]; calls: ToolCallBlock[]; sent: string[]; draft: string[];
    cwd: string; sessionId: string; actionSequence: number; candidates: string[]; observed: [string, AppliedMemory][];
    roundHadError: boolean; roundMarkedDone: boolean; explicitlyFinished: boolean; continuation?: typeof continuation; silentReason?: string; errors: string[]
  }
  const collect = async (): Promise<string> => {
    const history = (await response.history()).filter(m => m.role !== 'assistant' || !containsToolEnvelope(m.text))
    const prior = response.scheduled ? [] : await recentChatHistory(history, historyBudget)
    const quickHistory = quick ? await quickChatHistory(history) : []
    response.work?.start(prior.slice(-4).map(m => ({ role: m.role, text: m.text.slice(-3000) })))

    const messages: RequestMessage[] = prior.map(m =>
      m.role === 'user'
        ? textMessage(chatHistoryText(m))
        : createAssistantMessage({ source: selection, content: [{ type: 'text', text: m.text }] }),
    )
    if (response.memory) {
      messages.unshift(
        textMessage(
          botNotesPreamble +
            JSON.stringify({
              bot_note: { ...response.memory.snapshot, source: botNoteSource },
              account_topics: response.memory.directory,
              unpublished_background_deliveries: response.memory.pendingDeliveries,
            }),
        ),
      )
    }

    const tasks = response.tasks()
    const catalog = tasks
      .filter(canReceiveInput)
      .map(({ task_id, status, subject, text, next }) => ({
        task_id,
        status,
        subject,
        ...(status === 'waiting_user' ? { checkpoint: text, waiting_for: next } : {}),
      }))
    if (catalog.length) messages.push(textMessage('Active background tasks: ' + JSON.stringify(catalog)))

    const receipts = response.receipts()
    const actions = response.actionReceipts?.()
    if (response.isInternalCallback && response.callbackContext) {
      const priorDeliveries = response.publishedHistory?.() ?? []
      messages.push(
        textMessage(
          JSON.stringify({
            internal_callback: response.callbackContext,
            ...(priorDeliveries.length ? { prior_deliveries: priorDeliveries } : {}),
            ...(receipts.length ? { registered: receipts } : {}),
            ...(actions?.length ? { actions } : {}),
          }),
        ),
      )
    } else {
      messages.push(
        textMessage(
          JSON.stringify({
            events: inputs.map(({ event_id, text, quote }) => ({
              event_id,
              text,
              ...(quote
                ? {
                    quoted_message: {
                      message_id: quote.message_id,
                      role: quote.role,
                      excerpt: quote.text.slice(0, 600),
                    },
                  }
                : {}),
            })),
            ...(response.interactions ? { pending_user_requests: response.interactions.pending() } : {}),
            ...(response.work
              ? { current_work: response.work.snapshot(), recent_work: !response.scheduled && historyBudget > 0 ? response.work.recent() : [] }
              : {}),
            ...(receipts.length ? { registered: receipts } : {}),
            ...(actions?.length ? { actions } : {}),
          }),
        ),
      )
    }
    for (const input of inputs) {
      if (input.attachments?.length) {
        messages.push({ role: 'user', content: [{ type: 'text', text: 'Attachments for event ' + input.event_id }, ...input.attachments] })
      }
    }
    if (response.scheduled) messages.push(textMessage(JSON.stringify({ scheduled_execution: response.scheduled })))

    if (resume) {
      messages.splice(0, messages.length, ...resume.messages)
      sentMessages.push(...resume.sent)
      draft.push(...resume.draft)
      explicitlyFinished = resume.explicitlyFinished
      continuation = resume.continuation
      silentReason = resume.silentReason
      errors.push(...resume.errors)
      actionSequence = resume.actionSequence
      for (const id of resume.candidates) candidates.add(id)
      for (const [key, value] of resume.observed) observed.set(key, value)
    }
    const { scheduleTools, productTools } = buildProductTools(response)
    const promptOptions = {
      hasProgressNotice: !!response.publishProgress,
      hasMemory: !!response.memory,
      isScheduled: !!response.scheduled,
      isInternalCallback: !!response.isInternalCallback,
      hasTracking: !!response.tracking,
      ...(response.botDirectory ? { botDirectory: response.botDirectory } : {}),
    }
    let systemPrompt = buildForegroundSystemPrompt(promptOptions)

    while (!signal.aborted && (resume || response.reserveRound())) {
      const admission = native ? await ctx.tools.resolve({ agent: native.agent, modelSelection: selection, signal }) : undefined
      const session = native?.agent.session
      const turn = session ? ctx.agents.turnBoundaryOf(session).lastTurn + 1 : 0
      let roundError: unknown
      if (session) {
        session.append('turn/start', { turn })
        session.append('step/start', { turn, step: 1 })
      }
      try {
        const tenantPolicy = ctx.get('tenantPolicy')
        const schemas = native
          ? ctx.tools.schemas(native.agent, admission).filter(tool =>
              (nativeNames.has(tool.name) || ctx.productTools.foreground.has(tool.name)) && (!tenantPolicy || isToolAllowedForTenant(tool.name, tenantPolicy).allowed))
          : []
        systemPrompt = buildForegroundSystemPrompt({ ...promptOptions, nativeTools: new Set(schemas.map(tool => tool.name)) })
        const tools = [...productTools, ...schemas]
        if (native) {
          // This foreground loop calls the model directly, outside Agent.loop's header logging.
          // Native image tools still resolve their route from the session's latest request header.
          const session = native.agent.session
          const header = canonicalHeader({ config: selection, tools })
          const previous = session.requestHeader()
          if (!previous || !headerEquals(previous, header)) {
            session.append('request/header', { header, reason: previous ? 'change' : 'initial' })
          }
        }

        // Inform Pipeline 2 once if Pipeline 1 already sent a quick holding reply.
        const quickSent = quick?.sent ?? response.quickReceipt?.()?.text
        if (quickSent && quickSent !== quickNotedText) {
          quickNotedText = quickSent
          messages.push(
            textMessage(
              `[Quick holding reply already sent to the user while you were working: ${JSON.stringify(quickSent)}. Continue naturally without repeating it.]`,
            ),
          )
        }

        let calls: ToolCallBlock[]
        let roundHadError = resume?.roundHadError ?? false
        let roundMarkedDone = resume?.roundMarkedDone ?? false
        if (resume) {
          calls = resume.calls
        } else {
          const assembler = new BlockAssembler()
          rounds++
          const laterRounds = Math.max(0, limit - rounds)
          const runtimeContext = textMessage(
            JSON.stringify({
              foreground_budget: {
                now: new Date().toISOString(),
                round: rounds,
                later_rounds: laterRounds,
                ...(laterRounds <= 1
                  ? {
                      note:
                        laterRounds === 0
                          ? 'Final foreground round: finish your reply to the user with send_message (done: true) now, or delegate remaining multi-step work via start_background_task.'
                          : 'One foreground round left after this: wrap up soon and reply via send_message.',
                    }
                  : {}),
              },
              ...(native
                ? { working_directory: ctx.workingDirectory.get(native.agent.session), schedule_path_base: native.agent.session.header.cwd }
                : {}),
            }),
          )
          const snapshot = { system: systemPrompt, languageInstruction: responseLanguageInstruction(response.botDirectory), messages: [...messages, runtimeContext] }
          // The final main-loop message is runtime metadata, not the user's request.
          const quickMessages: RequestMessage[] = [
            ...quickHistory.map(message => message.role === 'user'
              ? textMessage(chatHistoryText(message))
              : createAssistantMessage({ source: selection, content: [{ type: 'text', text: message.text }] })),
            textMessage(JSON.stringify({ current_request: inputs.map(input => ({
              text: input.text,
              ...(input.quote ? { quoted_message: input.quote } : {}),
            })) })),
          ]
          quick?.observe({ ...snapshot, quickMessages, profileInstruction: quickProfileInstruction(response.botDirectory) })
          for await (const chunk of streamProductRequest(ctx, { ...selection, sessionId, ...snapshot, tools, signal })) {
            assembler.push(chunk)
          }
          signal.throwIfAborted()
          if (assembler.finish.kind === 'error' || assembler.finish.kind === 'aborted') {
            throw LlmError.fromFailure(assembler.finish.failure)
          }
          const blocks = assembler.blocks()
          calls = blocks.filter(b => b.type === 'tool-call')
          const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('').trim()
          if (!calls.length) {
            if (assembler.finish.kind !== 'stop' || containsToolEnvelope(text)) {
              throw new HandoffValidationError('invalid_model_output')
            }
            if (response.ongoingFollowup) {
              messages.push(assembler.message(selection), textMessage('Record your decision with continue_followup or finish_followup.'))
              continue
            }
            if (text) draft.push(text)
            return 'model_finished'
          }
          messages.push(assembler.message(selection))
        }

        for (const call of calls) {
          signal.throwIfAborted()
          let result: unknown
          let failed = false
          let productAction: string | undefined
          try {
            if (resume && !(resume.clarification && call.name === 'request_user_input') && (!native || !schemas.some(tool => tool.name === call.name))) {
              resume = undefined
              approval!.consume()
              throw Error('Approved tool is no longer available')
            }
            const args = JSON.parse(call.arguments)
            if (call.name === 'request_user_input' && response.interactions && approval) {
              if (resume?.clarification) {
                if (resume.sessionId !== sessionId || approval.resume?.decision !== 'answered' || !approval.consume()) throw Error('Question is no longer awaiting this answer')
                resume = undefined
                messages.push(createToolResultMessage({callId:call.id,isError:false,content:[{type:'text',text:JSON.stringify({user_answer:approval.resume.note})}]}))
                continue
              }
              if (args.operation === 'resolve' || args.operation === 'answer' || args.operation === 'revise') {
                const decision = args.operation === 'revise' ? 'denied' : args.decision
                const outcome = response.interactions.reply(args.request_id, args.event_id, decision, args.note)
                messages.push(createToolResultMessage({
                  callId: call.id,
                  isError: false,
                  content: [{
                    type: 'text',
                    text: JSON.stringify({
                      ...(outcome as Record<string, unknown>),
                      next_step:
                        'The original suspended turn is waiting for THIS turn to finish before it can run the approved action. Do NOT verify results or call any other work tools right now—just send one brief reply via send_message with done: true so the original turn can resume immediately.',
                    }),
                  }],
                }))
                continue
              }
              if (calls.length !== 1) throw Error('Use request_user_input clarify alone in its turn')
              if (args.operation !== 'clarify') throw Error('Unknown interaction operation')
              response.interactions.ask(args.question,JSON.stringify({
                clarification:true,messages,calls:[call],cwd:'',sessionId,actionSequence,candidates:[...candidates],
                observed:[...observed],sent:sentMessages,draft,roundHadError,roundMarkedDone,explicitlyFinished,continuation,silentReason,errors
              }),inputs.length)
              return 'approval_pending'
            }
            if (native && schemas.some(tool => tool.name === call.name)) {
              const tenantPolicy = ctx.get('tenantPolicy')
              if (tenantPolicy?.role === 'member') {
                const tenantDecision = checkToolArgsForTenant(
                  call.name,
                  (args && typeof args === 'object' ? args : {}) as Record<string, unknown>,
                  tenantPolicy,
                  ctx.workingDirectory.get(native.agent.session),
                )
                if (!tenantDecision.allowed) {
                  if (resume) {
                    resume = undefined
                    approval!.consume()
                  }
                  roundHadError = true
                  messages.push(createToolResultMessage({
                    callId: call.id,
                    isError: true,
                    content: [{ type: 'text', text: tenantDecision.reason }],
                  }))
                  continue
                }
              }
              const fingerprint = JSON.stringify([call.name, args], (_key, value) =>
                value && typeof value === 'object' && !Array.isArray(value)
                  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)))
                  : value,
              )
              // Distinct clicks/keystrokes with identical arguments are intentional within
              // one live run. Interrupted runs with effects are reconciled by the host.
              const pluginEffect = ctx.productTools.mutating.has(call.name)
              const key = createHash('sha256').update(pluginEffect ? `${++actionSequence}:${fingerprint}` : fingerprint).digest('hex')
              const record = recordedNames.has(call.name) || pluginEffect
              const risk = detectHighRiskToolCall(call.name, args)
              let approvalReceipt: { decision: string; note: string | undefined } | undefined
              if ((risk || resume) && approval) {
                let denial: string | undefined
                if (resume) {
                  const sameTarget = resume.cwd === ctx.workingDirectory.get(native.agent.session) && resume.sessionId === sessionId
                  resume = undefined
                  if (!approval.consume()) throw Error('Approval is no longer executable')
                  if (approval.resume!.decision !== 'approved') denial = approval.resume!.decision === 'expired'
                    ? 'Permission approval timed out.' : 'Permission denied by user: ' + approval.resume!.note
                  else if (!sameTarget) denial = 'Approval target changed.'
                  else approvalReceipt = { decision: approval.resume!.decision, note: approval.resume!.note }
                } else if (risk && approval.mode === 'ask') {
                  const cwd = ctx.workingDirectory.get(native.agent.session)
                  approval.suspend(risk.summary, cwd + '\n' + risk.detail, JSON.stringify({
                    messages, calls: calls.slice(calls.indexOf(call)), cwd,
                    sessionId, actionSequence: actionSequence - Number(pluginEffect), candidates: [...candidates],
                    observed: [...observed], sent: sentMessages, draft, roundHadError, roundMarkedDone,
                    explicitlyFinished, continuation, silentReason, errors,
                  }), inputs.length, call.name)
                  return 'approval_pending'
                }
                if (approval.mode === 'deny') denial = 'Permission denied by read-only policy.'
                if (denial) {
                  roundHadError = true
                  messages.push(createToolResultMessage({ callId: call.id, isError: true, content: [{ type: 'text', text: denial }] }))
                  continue
                }
              }
              let outcome = record ? response.beginAction!(key, call.name) : undefined
              if (!outcome) {
                native.presented.clear()
                const stepRef = Object.fromEntries(
                  Object.entries(args).filter(([k]) =>
                    ['file_path', 'path', 'offset', 'limit', 'pattern', 'url', 'query', 'files', 'description', 'command', 'selector', 'key'].includes(k),
                  ),
                )
                response.work?.beginStep?.(
                  call.id,
                  call.name,
                  JSON.stringify({ cwd: ctx.workingDirectory.get(native.agent.session), ...stepRef }).slice(0, 900),
                )
                const pending = ctx.tools.execute({ agent: native.agent, ...(admission ? { toolSet: admission } : {}), calls: [call], signal })
                dispatch = pending
                const batch = await pending
                const executed = batch.results[0]!.result
                outcome = {
                  isError: executed.isError,
                  content: executed.content,
                  ...(native.presented.size ? { attachments: [...native.presented.values()] } : {}),
                }
                if (record) response.finishAction!(key, outcome)
              }
              const reference = Object.fromEntries(
                Object.entries(args).filter(([k]) =>
                  ['file_path', 'path', 'offset', 'limit', 'pattern', 'url', 'query', 'files', 'description', 'command'].includes(k),
                ),
              )
              const textOut = outcome.content.flatMap(b => (b.type === 'text' ? [b.text] : [])).join('\n')
              response.work?.observe(
                call.id,
                call.name,
                JSON.stringify({ cwd: ctx.workingDirectory.get(native.agent.session), ...reference }).slice(0, 900),
                textOut,
                outcome.isError,
              )
              if (outcome.isError) roundHadError = true
              messages.push(createToolResultMessage({ callId: call.id, isError: outcome.isError, content: [...outcome.content, ...(approvalReceipt ? [{type: 'text' as const, text: JSON.stringify({approval:approvalReceipt})}] : [])] }))
              continue
            }

            if (productEffects.has(call.name) && response.beginAction) {
              productAction = `product:${++actionSequence}:${call.id}`
              response.beginAction(productAction, call.name)
            }
            if (call.name === 'send_message' || call.name === 'compose_reply') {
              const batch = readComposition(call.arguments)
              sentMessages.push(...batch)
              if (args.done === true || call.name === 'compose_reply') roundMarkedDone = true
              quick?.close()
              result = {
                delivered_to_outbox: true,
                count: batch.length,
                next: args.done === true ? 'Reply complete.' : 'Messages staged. Continue with more bubbles/tools, or stop with no tool calls when finished.',
              }
            } else if (call.name === 'read_scheduled_version' && response.readScheduledVersion) {
              result = response.readScheduledVersion(args.version, args.offset)
            } else if (call.name === 'continue_followup' && response.ongoingFollowup) {
              if (
                !['silent', 'notify'].includes(args.delivery) ||
                (args.delivery === 'notify') !== (args.message !== undefined) ||
                typeof args.reason !== 'string' ||
                !args.reason.trim() ||
                !Number.isSafeInteger(args.after_seconds) ||
                args.after_seconds < 1 ||
                Date.now() + args.after_seconds * 1000 > Date.parse('9999-12-31T23:59:59Z') ||
                (args.message !== undefined && (typeof args.message !== 'string' || !args.message.trim()))
              ) {
                throw Error('invalid_continuation')
              }
              continuation = { seconds: args.after_seconds, reason: args.reason.trim().slice(0, 3000) }
              if (args.message) sentMessages.push(args.message.trim())
              else silentReason = continuation.reason
              return 'model_finished'
            } else if (call.name === 'finish_followup' && response.ongoingFollowup) {
              if (!['notify', 'silent'].includes(args.delivery) || typeof args.text !== 'string' || !args.text.trim()) {
                throw Error('provide_one_followup_disposition_and_text')
              }
              explicitlyFinished = true
              if (args.delivery === 'notify') sentMessages.push(args.text.trim())
              else silentReason = args.text.trim().slice(0, 3000)
              return 'model_finished'
            } else if (call.name === 'finish_quietly' && (response.scheduled || response.isInternalCallback) && !response.ongoingFollowup) {
              if (typeof args.reason !== 'string' || !args.reason.trim()) {
                throw Error('provide_one_terminal_reason')
              }
              silentReason = args.reason.trim().slice(0, 3000)
              return 'model_finished'
            } else if (response.memory && memoryToolNames.has(call.name)) {
              result = executeMemoryTool(response.memory, call.name, args, call.id, observed, candidates)
            } else if (response.schedule && scheduleTools.some(tool => tool.name === call.name)) {
              const reminder = call.name === 'schedule_create' ? args.reminder : call.name === 'schedule_edit' ? args.add_reminder : undefined
              if (!response.scheduled && reminder?.mode === 'execute' && reminder.trigger?.recheck_seconds && user.length) {
                const quote = typeof reminder.instruction === 'string' ? reminder.instruction.trim() : ''
                if (!quote) reminder.instruction = user.join('\n').slice(0, 1000)
              }
              result = response.schedule(call.name, args)
            } else if (response.tracking && trackingToolNames.has(call.name)) {
              result = executeTrackingTool(response.tracking, call.name, args)
            } else if (call.name === 'read_work_observation' && response.work) {
              result = response.work.readObservation(args.observation_id, args.offset ?? 0)
            } else if (call.name === 'resume_work' && response.work) {
              result = response.work.resume(args.work_id, args.schedule_id, args.occurrence_run)
            } else if (call.name === 'search_conversation') {
              result = searchConversation(history, args)
            } else if (call.name === 'start_background_task') {
              result = submitOperation(response, inputs, args, observed, candidates)
            } else if (call.name === 'update_background_task') {
              if (typeof args.task_id !== 'string' || !args.task_id.trim()) throw new HandoffValidationError('unknown_task_id')
              result = submitOperation(response, inputs, { ...args, task_id: args.task_id.trim() }, observed, candidates)
            } else if (call.name === 'cancel_task') {
              if (typeof args.task_id !== 'string' || !args.task_id.trim()) throw new HandoffValidationError('unknown_task_id')
              result = submitOperation(
                response,
                inputs,
                {
                  ...args,
                  task_id: args.task_id.trim(),
                  stop: true,
                  instruction: typeof args.reason === 'string' && args.reason.trim() ? args.reason.trim() : 'Stop task requested by user.',
                },
                observed,
                candidates,
              )
            } else if (call.name === 'get_task_status') {
              if (Array.isArray(args.task_ids)) {
                const ids = [...new Set<string>(args.task_ids)]
                if ((args.step !== undefined || args.execution_id !== undefined) && ids.length !== 1) {
                  throw new HandoffValidationError('select_one_task')
                }
                if (ids.length && response.detail) {
                  const details = await Promise.all(ids.map(id => response.detail!(id, args.execution_id, args.step)))
                  result = { status: describeTasks(details, ids), details }
                } else {
                  result = { status: statusFor(response, ids) }
                }
              } else {
                result = response.listTasks(args.status, args.limit, args.cursor)
              }
            } else if (call.name === 'list_tasks') {
              result = response.listTasks(args.status, args.limit, args.cursor)
            } else if (call.name === 'read_task_status') {
              if (!Array.isArray(args.task_ids) || args.task_ids.some((id: unknown) => typeof id !== 'string')) {
                throw new HandoffValidationError('unknown_task_id')
              }
              const ids = [...new Set<string>(args.task_ids)]
              if (ids.length && response.detail) {
                const details = await Promise.all(ids.map(id => response.detail!(id, args.execution_id, args.step)))
                result = { status: describeTasks(details, ids), details }
              } else {
                result = { status: statusFor(response, ids) }
              }
            } else if (call.name === 'handoff') {
              if (!Array.isArray(args.operations) || !args.operations.length) throw new HandoffValidationError('missing_operations')
              const operations = args.operations.map((op: TaskOperation) => {
                try {
                  return submitOperation(response, inputs, op, observed, candidates)
                } catch (error) {
                  const reason = errorReason(error)
                  errors.push(reason)
                  return { error: reason }
                }
              })
              result = { operations }
              failed = operations.every((op: { error?: string }) => op.error)
            } else {
              throw new HandoffValidationError('unknown_tool')
            }
          } catch (error) {
            const reason = errorReason(error)
            errors.push(reason)
            result = { error: reason }
            failed = true
            roundHadError = true
          }
          const content = [{ type: 'text' as const, text: JSON.stringify(result) }]
          if (productAction) response.finishAction!(productAction, { isError: failed, content })
          messages.push(createToolResultMessage({ callId: call.id, isError: failed, content }))
        }

        // Allow same-turn parallel tool execution (e.g., start_background_task + send_message with done:true) to complete in one round.
        if (!response.ongoingFollowup && roundMarkedDone && !roundHadError && calls.every(call => terminalTaskTools.has(call.name))) {
          return 'model_finished'
        }
      } catch (error) {
        roundError = error
        signal.throwIfAborted()
        const reason = errorReason(error)
        errors.push(reason)
        messages.push(textMessage(JSON.stringify({ previous_round_error: reason })))
      } finally {
        if (session) {
          session.append('step/end', { turn, step: 1 })
          session.append('turn/end', { turn, reason: signal.aborted
            ? { kind: 'interrupted' }
            : roundError ? { kind: 'error', error: { code: 'UNKNOWN', message: errorReason(roundError) } }
            : { kind: 'completed' } })
        }
        admission?.dispose()
      }
    }
    if (
      !signal.aborted &&
      !sentMessages.length &&
      !draft.length &&
      !response.ongoingFollowup &&
      !response.isInternalCallback &&
      !response.scheduled
    ) {
      // Round budget exhausted mid-tool-chain: force one tool-free synthesis turn so the user always gets a follow-up answer.
      try {
        const quickSent = quick?.sent ?? response.quickReceipt?.()?.text
        if (quickSent && quickSent !== quickNotedText) {
          quickNotedText = quickSent
          messages.push(
            textMessage(
              `[Quick holding reply already sent to the user while you were working: ${JSON.stringify(quickSent)}. Continue naturally without repeating it.]`,
            ),
          )
        }
        const wrapUpPrompt = textMessage(
          '[Foreground tool round limit reached. Do NOT call any more work tools. Immediately report what you accomplished, observed, or any remaining steps to the user via send_message with done: true.]',
        )
        const assembler = new BlockAssembler()
        for await (const chunk of streamProductRequest(ctx, {
          ...selection,
          sessionId,
          system: systemPrompt,
          messages: [...messages, wrapUpPrompt],
          tools: [sendMessageTool],
          signal,
        })) {
          assembler.push(chunk)
        }
        signal.throwIfAborted()
        if (assembler.finish.kind !== 'error' && assembler.finish.kind !== 'aborted') {
          const blocks = assembler.blocks()
          const calls = blocks.filter(b => b.type === 'tool-call')
          const text = blocks.filter(b => b.type === 'text').map(b => b.text).join('').trim()
          for (const call of calls) {
            if (call.name === 'send_message' || call.name === 'compose_reply') {
              try {
                const batch = readComposition(call.arguments)
                sentMessages.push(...batch)
                quick?.close()
              } catch {
                // Fall back to plain text below if send_message payload was malformed
              }
            }
          }
          if (!sentMessages.length && text && !containsToolEnvelope(text)) {
            draft.push(text)
            quick?.close()
          }
        }
      } catch (error) {
        if (signal.aborted) throw error
        errors.push(errorReason(error))
      }
    }
    return 'round_limit'
  }

  let stop: string
  const interrupted = Promise.withResolvers<never>()
  const abort = () => interrupted.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    signal.throwIfAborted()
    stop = await Promise.race([collect(), interrupted.promise])
  } catch (error) {
    stop = signal.aborted ? 'interrupted' : 'loop_error'
    if (!signal.aborted) errors.push(errorReason(error))
  } finally {
    signal.removeEventListener('abort', abort)
  }
  if (dispatch) await dispatch.catch(() => undefined)

  const interruptedFollowup = response.ongoingFollowup && !continuation && !explicitlyFinished
  if (interruptedFollowup) {
    silentReason = `The check ended before a follow-up decision was recorded (${stop}).`
  }

  // Determine final Outbox messages directly without any second-stage LLM rewrite.
  let finalMessages = [...sentMessages]
  if (!finalMessages.length) {
    if (response.isInternalCallback && !response.isProactiveCheck && !silentReason && draft.length && stop === 'model_finished') {
      // A normal final answer to a delivery callback is user-visible, just as
      // in a chat turn. Do not reinterpret model-authored output as silence.
      finalMessages = [draft.join('\n\n')]
    } else if (response.isInternalCallback || response.scheduled) {
      if (stop !== 'model_finished' && !silentReason && response.fallbackMessages?.length) {
        finalMessages = response.fallbackMessages
      } else {
        // Unfinished callbacks and scheduled checks without a delivery remain internal.
        silentReason = silentReason || draft.join('\n\n').trim() || 'No user notification needed.'
      }
    } else if (draft.length) {
      finalMessages = [draft.join('\n\n')]
    } else if (response.receipts().length) {
      finalMessages = ['好的，已经在后台为你处理了，完成后我会在这里告诉你。']
    }
  }

  const evidence: Record<string, unknown> = {
    user,
    messages: finalMessages,
    ...(continuation ? { next_check_seconds: continuation.seconds, continuation_reason: continuation.reason } : {}),
    ...(interruptedFollowup ? { followup_interrupted: true } : {}),
    ...(explicitlyFinished ? { followup_finished: true, followup_ends_on_publication: !silentReason } : {}),
    ...(silentReason ? { silent_reason: silentReason } : {}),
    ...(response.actionReceipts?.().some(action => action.status === 'unknown') ? { action_outcome: 'unknown' } : {}),
    registered_operations: response.receipts(),
    errors: [...new Set(errors)],
    stop,
  }

  return {
    messages: finalMessages,
    silentReason,
    continuation,
    explicitlyFinished,
    stop,
    evidence,
  }
}

export async function respond(
  ctx: Context,
  response: ImmediateResponse,
  sessionId: SessionId,
  selection: ModelSelection,
  historyBudget = DEFAULT_CHAT_HISTORY_TOKENS,
  config: { maxRounds?: number; timeoutMs?: number } = {},
  native?: NativeContext,
) {
  if (response.isOnboardingGreeting) {
    const inputs = await response.inputs()
    const version = inputs.length
    const state = response.loopState(1, 60000)
    let messages = state.composed
    if (!messages) {
      const instruction = inputs.map(input => input.text).join('\n')
      const raw = await composeQuickResponse(ctx, selection, sessionId, {
        system: instruction,
        messages: [textMessage(instruction)],
        profileInstruction: quickProfileInstruction(response.botDirectory),
        languageInstruction: responseLanguageInstruction(response.botDirectory),
      }, [sendMessageTool], AbortSignal.timeout(60000), instruction)
      messages = readComposition(raw)
      if (!response.seal(version, {messages})) return
      response.save(messages)
    }
    try {
      response.publish(version, sessionId, messages)
    } catch {
      response.defer()
    }
    return
  }
  let quickTimeoutMs = 8000
  if (response.publishProgress) {
    try {
      quickTimeoutMs = readQuickResponseConfig().timeoutMs
    } catch {
      quickTimeoutMs = 8000
    }
  }
  const anchorTime = response.firstReceivedAt ? Date.parse(response.firstReceivedAt) : Date.now()
  const quickDeadline = (Number.isFinite(anchorTime) ? anchorTime : Date.now()) + quickTimeoutMs
  const alreadySentQuick = response.quickReceipt?.()?.text

  // Keep Pipeline 1 scoped to the entire waiting window across merged user messages so it fires at most once.
  const quick =
    response.publishProgress &&
    new QuickResponse(
      quickDeadline,
      async (snapshot, signal) => {
        for (let attempt = 0; attempt < 2; attempt++) {
          if (signal.aborted || response.version() < 0) return undefined
          try {
            const raw = await composeQuickResponse(ctx, selection, sessionId, snapshot, [sendMessageTool], signal)
            const messages = readComposition(raw)
            if (messages.length !== 1) throw new InvalidQuickReply('Expected one acknowledgement')
            const currentVersion = response.version()
            if (!signal.aborted && currentVersion > 0) {
              response.publishProgress?.(currentVersion, sessionId, messages[0]!)
              return messages[0]!
            }
            return undefined
          } catch (error) {
            if (attempt || !(error instanceof InvalidQuickReply || error instanceof SyntaxError || error instanceof HandoffValidationError)) {
              throw error
            }
            snapshot = {
              ...snapshot,
              messages: [
                ...snapshot.messages,
                textMessage('Return a single short acknowledgement via send_message with valid JSON.'),
              ],
            }
          }
        }
        return undefined
      },
      alreadySentQuick,
    )

  try {
    for (;;) {
      const inputs = await response.inputs()
      const version = inputs.length
      const state = response.loopState(config.maxRounds ?? 16, config.timeoutMs ?? 45000)
      if (response.publishProgress && response.version() < 0) return

      let messagesToPublish = state.composed
      let silentReason: string | undefined

      if (!messagesToPublish) {
        if (state.evidence && typeof state.evidence === 'object' && 'messages' in state.evidence && Array.isArray((state.evidence as { messages?: unknown }).messages)) {
          messagesToPublish = (state.evidence as { messages: string[] }).messages
          silentReason = (state.evidence as { silent_reason?: string }).silent_reason
        } else {
          const controller = new AbortController()
          const poll = setInterval(() => {
            if (response.version() !== version) controller.abort()
          }, 50)
          try {
            const result = await runLoop(
              ctx,
              response,
              sessionId,
              selection,
              inputs,
              historyBudget,
              controller.signal,
              state.rounds,
              state.limit,
              native,
              quick,
            )
            if (result.stop === 'approval_pending') return
            if (response.publishProgress && response.version() < 0) return
            if (response.version() !== version) continue
            if (!response.isInternalCallback && !response.scheduled && !result.messages.length && !result.silentReason && result.stop !== 'interrupted') {
              throw new ModelServiceError(`Model run ended without output (${result.stop})`)
            }
            if (!response.seal(version, result.evidence)) continue
            messagesToPublish = result.messages
            silentReason = result.silentReason
            response.save(messagesToPublish)
          } finally {
            clearInterval(poll)
            controller.abort()
          }
        }
      }

      if (response.publishProgress && response.version() < 0) return
      try {
        if (response.publish(version, sessionId, messagesToPublish, undefined, silentReason)) return
      } catch {
        // The model result is already saved. Retry publication without replaying tools or inference.
        response.defer()
        return
      }
    }
  } finally {
    quick?.close()
  }
}
