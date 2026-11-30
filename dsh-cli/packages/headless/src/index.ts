import type {} from '@deepseek-ai/dsh-working-directory'
import type {} from '@personal-agent/dsh-personal-agent'
/**
 * @deepseek-ai/dsh-headless — one-shot direct Agent driver. The bundle patch
 * rides over dsh-base without Host, HTTP, or browser plugins; this runner
 * creates one Agent through the core registry (or adopts the exact Session a
 * `--session-id` names), drives the task to quiescence, streams provider
 * reasoning to stderr, flushes its Session, prints the final assistant text to
 * stdout, and exits. With `--json` it projects the run as newline-delimited
 * events instead of the final text.
 *
 * @module @deepseek-ai/dsh-headless
 */

import { deliveredFiles, type DeliveredFile } from '@personal-agent/dsh-personal-agent/present'
import { checkToolArgsForTenant, detectHighRiskToolCall } from '../../../../core/lib/index.js'
import { mainBinding, saveBinding, receiptFailure } from '@personal-agent/dsh-personal-agent/main-conversation'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { installModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-fs'
import { createAssistantMessage, createToolResultMessage, createUserMessage, type ToolCallBlock } from '@deepseek-ai/dsh-llm'
import { APPROVAL_POLICIES, setApprovalPolicy, type ApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import { assertNever } from '@deepseek-ai/dsh-util-values'
import { appendPluginRecord, SessionSeq } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'
// Empty type imports carry the loader Context merge for the settlement await,
// the cmdline Context merge for the appExit host value, and the sessionQuery
// Context merge for exact Session adoption.
import type {} from '@deepseek-ai/cordis-plugin-loader'
import type {} from '@deepseek-ai/dsh-cmdline'
import type {} from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-subagent'
// Optional service peers stay type-only so profiles can omit their packages.
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-sandbox-policy'
import type {} from './startup.ts'
import { internals } from './runner-internals.ts'
import { projectJsonRun, boundJsonLine } from './json-stream.ts'

/** Stable Cordis plugin name. */
export const name = 'headless-runner'

/** Core services required before the one-shot turn can start. */
export const inject = ['personalAgent', 'productTools', 'agentDefaultModel', 'agents', 'sessions', 'tools', 'llm', 'systemPrompt', 'workingDirectory']

/** Plugin config: the task and run options resolved from this app's injected provider service. */
export interface Config {
  /** The prompt text for the single run; absent when the task arrives on stdin. */
  task?: string
  /** Exact Session identity to adopt; absent for a fresh random identity. An id with no stored Session fails. */
  sessionId?: string
  /** Whether stdout carries the machine-readable event stream instead of final text. */
  json?: boolean
  /** Permission preset applied before the task; an explicit CLI flag takes precedence. Omission keeps current policy. */
  permissionMode?: string
  /** Approval behavior applied after preset selection; an explicit CLI flag takes precedence. Omission keeps current policy. */
  approvalPolicy?: ApprovalPolicy
}

export const Config: z<Config> = z.object({
  task: z.string(),
  sessionId: z.string(),
  json: z.boolean(),
  permissionMode: z.string(),
  approvalPolicy: z.union([...APPROVAL_POLICIES]),
})

/** Outcome of one owned run interval. */
interface RunOutcome {
  attachments?: DeliveredFile[]
  text: string
  reason: SessionEvent<'turn/end'>['data']['reason'] | undefined
}

/** Process-facing effects of one run: output streams plus the launcher's bounded exit request. */
interface HeadlessIo {
  stdout: { write(chunk: string): unknown }
  stderr: { write(chunk: string): unknown }
  /** Request process exit with `code` after the tree disposes. */
  exit(code: number): void
}

/** Aggregate the interval's last assistant text; only its final turn can establish completion. */
function summarize(session: Session, firstSeq: SessionLogOffset): RunOutcome {
  const files = new Map<string, DeliveredFile>()
  let started = false
  let text = ''
  let reason: SessionEvent<'turn/end'>['data']['reason'] | undefined
  const length = session.seq
  for (let seq = firstSeq; seq < length; seq++) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) {
      throw new Error(`headless summary cannot read seq ${String(seq)} below captured length ${String(length)}`)
    }
    if (event.type === 'turn/start') {
      files.clear()
      started = true
      reason = undefined
      continue
    }
    if (!started) continue
    for (const file of deliveredFiles(event)) files.set(file.attachment_id, file)
    if (event.type === 'assistant/message') {
      const joined = event.data.message.content
        .filter(block => block.type === 'text')
        .map(block => block.text)
        .join('')
      if (joined !== '') text = joined
    }
    if (event.type === 'turn/end') reason = event.data.reason
  }
  return { text, reason, ...(reason?.kind === 'completed' && files.size ? {attachments:[...files.values()]} : {}) }
}

/**
 * Project provider-reported reasoning from one owned run to stderr as it is
 * streamed, while keeping final outcome derivation on the durable log.
 * @param ctx - plugin context carrying the live Assistant frame feed.
 * @param agent - the exact Agent whose reasoning belongs to this invocation.
 * @param stderr - progress output sink.
 * @returns a disposer that also terminates an unterminated reasoning line.
 */
function streamReasoning(
  ctx: Context,
  agent: Agent,
  stderr: HeadlessIo['stderr'],
): () => void {
  let open = false
  let endsWithNewline = true
  const close = (): void => {
    if (!open) return
    if (!endsWithNewline) stderr.write('\n')
    open = false
    endsWithNewline = true
  }
  const dispose = ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
    if (subject !== agent) return
    if (frame.type === 'start') {
      close()
      return
    }
    if (frame.type === 'end') {
      close()
      return
    }
    const chunk = frame.chunk
    switch (chunk.type) {
      case 'reasoning-delta':
        if (chunk.text === '') return
        if (!open) {
          stderr.write('dsh: reasoning:\n')
          open = true
        }
        stderr.write(chunk.text)
        endsWithNewline = chunk.text.endsWith('\n')
        return
      case 'block-start':
        if (chunk.blockType !== 'reasoning') close()
        return
      case 'block-end':
        if (chunk.block.type !== 'reasoning') close()
        return
      case 'usage':
        return
      case 'text-delta':
      case 'tool-call-delta':
      case 'finish':
        close()
        return
      /* v8 ignore next -- closed-union exhaustiveness guard */
      default:
        return assertNever(chunk, 'headless reasoning stream')
    }
  })
  return () => {
    dispose()
    close()
  }
}

/** The Session facts that decide whether the runner may drive it directly. */
interface AdoptableHeader {
  cwd?: string | undefined
  origin?: 'subagent' | undefined
  agentPreset?: string | undefined
}

/** Iterate a live Session's durable events in order. */
function* liveEvents(session: Session): Generator<SessionEvent> {
  const length = session.seq
  for (let seq = 0; seq < length; seq++) {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    const event = session.eventAt(SessionSeq(seq))
    if (event === undefined) {
      throw new Error(`headless adoption cannot read seq ${String(seq)} below captured length ${String(length)}`)
    }
    yield event
  }
}

/**
 * The preset a Session currently runs under: its creation header advanced by
 * the last `agent-preset/selected` event. The header is only a creation fact;
 * the presets plugin reconstructs a session's composition from the projection.
 */
function currentPreset(header: AdoptableHeader, events: Iterable<SessionEvent>, sessionId: SessionId): string | undefined {
  let preset = header.agentPreset
  for (const event of events) {
    // Owned by dsh-agent-preset-registry, which this bundle does not compose, so the
    // event is read structurally rather than through its module augmentation.
    const candidate = event as unknown as { type: string; data?: { agentPreset?: unknown } }
    if (candidate.type !== 'agent-preset/selected') continue
    const selected = candidate.data?.agentPreset
    // A corrupt record must not read as "no preset": that would let the run
    // continue under this bundle's composition instead of the recorded one.
    if (typeof selected !== 'string' || selected === '') {
      throw new Error(`session "${sessionId}" records a malformed agent-preset/selected event and cannot be adopted`)
    }
    preset = selected
  }
  return preset
}

/** Reject a Session the one-shot runner must not adopt. */
function assertAdoptable(header: AdoptableHeader, events: Iterable<SessionEvent>, sessionId: SessionId, cwd: string): void {
  const preset = currentPreset(header, events, sessionId)
  if (preset !== undefined) {
    // This bundle composes no preset roster, so resuming the session here would
    // silently run it under the headless tools and prompts instead of the
    // composition its log records.
    throw new Error(
      `session "${sessionId}" runs under agent preset "${preset}", which the one-shot runner does not compose`,
    )
  }
  if (header.origin === 'subagent') {
    throw new Error(`session "${sessionId}" is a subagent session and cannot be driven directly`)
  }
  if (header.cwd === undefined) {
    throw new Error(`session "${sessionId}" recorded no working directory, so it cannot be adopted`)
  }
  if (header.cwd !== cwd) {
    throw new Error(`session "${sessionId}" was recorded in "${header.cwd}", not "${cwd}"`)
  }
}

/**
 * Resolve the Agent for one run: adopt the persisted Session with the requested
 * id. The identity must already exist, and no Agent may be live under it; a
 * first round omits the option instead, so a typo cannot pass as a brand-new
 * conversation.
 * @param ctx - plugin context carrying the Session query service.
 * @param agents - the core Agent registry.
 * @param sessionId - exact Session identity to adopt.
 * @param agentOptions - provider/model pair for this run.
 * @param setup - per-Agent scope setup installing the model selection.
 * @param cwd - working directory resolved in the mounted filesystem.
 * @returns the resumed Agent.
 */
async function resolveAgent(
  ctx: Context,
  agents: Context['agents'],
  sessionId: SessionId,
  agentOptions: AgentOptions,
  setup: (agentCtx: Context, agent: Agent) => void | Promise<void>,
  cwd: string,
): Promise<Agent> {
  // Resuming promises the caller a log a later process can continue. Without a
  // durable log the run would succeed, print the id, and still lose the whole
  // history at exit, so a miscomposed profile fails loud before the resume.
  if (ctx.get('sessionPersistence') === undefined) {
    throw new Error('headless --session-id requires the sessionPersistence service; the Session would not survive this process')
  }
  // A later process holds no live Agent and has to find the id through the
  // query service, so every --session-id run requires it.
  const query = ctx.get('sessionQuery')
  if (query === undefined) {
    throw new Error('headless --session-id requires the sessionQuery service; dsh-base provides it')
  }
  const live = agents.get(sessionId)
  if (live !== undefined) {
    // A live Agent already has an owner that may still drive it, and `whenIdle`
    // is not a single-message signal: folding its next interval into this run
    // would mix that owner's events — even its final answer — into the stream.
    // The runner cannot claim an exclusive interval over an Agent it did not
    // create, so it refuses the identity; the adoptability rules run first so a
    // real mismatch is named instead of the generic refusal.
    assertAdoptable(live.session.header, liveEvents(live.session), sessionId, cwd)
    throw new Error(`session "${sessionId}" is live in this process, so the one-shot runner cannot own an exclusive run interval`)
  }
  try {
    using observation = await query.observeSession(sessionId)
    assertAdoptable(observation.header, observation.events, sessionId, cwd)
    const { agent } = await agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
    // The observation is a snapshot: another writer may have appended a preset
    // selection before this process took the write lease. Re-check the log
    // resume actually attached, now that no other process can append.
    assertAdoptable(agent.session.header, liveEvents(agent.session), sessionId, cwd)
    return agent
  } catch (error: unknown) {
    if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
    // --session-id resumes a conversation that already exists; starting a new
    // one is the no-id path, which generates its own identity and reports it in
    // the `session` event. Creating the requested id here would turn a typo
    // into a brand-new empty history the caller believes it is continuing.
    if (ctx.get('mainConversationFile')) throw new Error(`Main conversation "${sessionId}" is missing; its binding has been retained`)
    throw new Error(`session "${sessionId}" does not exist; omit --session-id to start a new Session`)
  }
}

/** Report an unexpected direct-driver failure and request a failing exit. */
function conversationUnavailable(error: unknown): never {
  throw Object.assign(new Error(error instanceof Error ? error.message : 'Conversation unavailable', { cause: error }), { code: 'CONVERSATION_UNAVAILABLE' })
}

function fail(io: HeadlessIo, error: unknown, json: boolean): void {
  const message = error instanceof Error ? error.message : String(error)
  const code = (error as { code?: string } | null)?.code === 'CONVERSATION_UNAVAILABLE' ? 'CONVERSATION_UNAVAILABLE' : undefined
  if (json) io.stdout.write(`${boundJsonLine({ type: 'error', message, code })}\n`)
  io.stderr.write(`dsh: ${message}\n`)
  io.exit(1)
}

/**
 * Run one task through one Agent and request process exit.
 * Live Agent failures require a later durable terminal before a recovered run can succeed.
 * @param ctx - plugin context carrying the Agent, default model, Session, and launcher IO services.
 * @param config - task, exact Session identity, output mode, permission preset, and approval policy.
 * @param io - process-facing effects.
 */
async function run(ctx: Context, config: Config, io: HeadlessIo): Promise<void> {
  // Loader siblings mount concurrently. Await the complete application before
  // creating an Agent so its scoped tools and adapters are not half-composed.
  await ctx.get('loader')?.await()
  const agents = ctx.get('agents')
  const defaultModel = ctx.get('agentDefaultModel')
  const sessions = ctx.get('sessions')
  // Early process shutdown can dispose the tree while settlement is pending.
  if (agents === undefined || defaultModel === undefined || sessions === undefined) return

  // A Cordis overlay sets the row directly and bypasses the CLI trim check, so
  // the same public setting must fail here rather than become a blank identity.
  if (config.sessionId !== undefined && config.sessionId.trim() === '') {
    throw new Error('headless-runner: sessionId must not be blank')
  }

  const startup = ctx.get('headlessStartup')
  const permissionMode = startup?.permissionMode ?? config.permissionMode
  const approvalPolicy = startup?.approvalPolicy ?? config.approvalPolicy
  const approval = ctx.get('approval')
  const permissions = ctx.get('permissionPresets')
  if (permissionMode !== undefined) {
    if (permissions === undefined) throw new Error('headless --permission-mode requires the permissionPresets service')
    permissions.resolve(permissionMode)
  }
  if (approvalPolicy !== undefined && approval === undefined) {
    throw new Error('headless --approval-policy requires the approval service')
  }
  const requestedRoots = startup?.additionalWritableRoots
  if (requestedRoots !== undefined && requestedRoots.length > 0) {
    const policy = ctx.get('sandboxPolicy')
    if (policy === undefined || requestedRoots.some(root => !policy.additionalWritableRoots?.includes(root))) {
      throw new Error('headless --add-dir requires the sandbox-policy row to include headlessStartup.additionalWritableRoots; check the profile overlays')
    }
  }

  const batch = ctx.get('inboxRun')
  const task = config.task === undefined || config.task === '-'
    ? (batch ? batch.inputs.map(item=>item.text).join('\n') : await internals.readStdin())
    : config.task
  const attachments = ctx.get('gatewayAttachments') ?? []
  if (task.trim() === '' && !attachments.length && !batch?.inputs.some(item=>item.attachments.length)) {
    throw new Error('a task is required, for example: dsh --profile headless "run the tests"')
  }

  const publish = ctx.get('publishOutput')
  const bindingFile = ctx.get('mainConversationFile')
  if (bindingFile && (!ctx.get('sessionPersistence') || !ctx.get('sessionQuery'))) {
    throw new Error('Main conversations require persistent sessions and session queries')
  }
  const binding = bindingFile ? await mainBinding(bindingFile, config.sessionId).catch(conversationUnavailable) : undefined
  const sessionId = brandString<SessionId>(binding?.sessionId ?? config.sessionId ?? `session-${randomUUID()}`)
  const configuredModel = defaultModel.currentSelection()
  const policy = batch?.checkpoint ? await ctx.personalAgent.taskModel(configuredModel, sessionId, batch.id) : undefined
  const selection = policy?.selection ?? configuredModel
  const presented=new Map<string,DeliveredFile>()
  if (publish) ctx.personalAgent.registerPresent(publish,(id,files)=>{
    if ((batch?.checkpoint || batch?.response) && id===sessionId) for (const file of files) presented.set(file.attachment_id,file)
  })
  const tenantPolicy = ctx.get('tenantPolicy')
  let staged:string[]|undefined
  let taskHandoffRecorded = false
  if (batch) ctx.personalAgent.registerInboxEvent(sessionId,batch)
  let parked = false
  if (batch?.checkpoint) {
    const checkpoint=batch.checkpoint
    ctx.personalAgent.registerTaskCheckpoint(sessionId,(callId,kind,text,next,files)=>{
      const attachments=new Map(kind==='complete' ? presented : [])
      for (const file of files) attachments.set(file.attachment_id,file)
      const record = checkpoint(callId,kind,text,next,[...attachments.values()])
      taskHandoffRecorded = kind !== 'progress'
      return record
    },publish, () => {
      if (policy?.reviewed && !policy.reviewed() && batch.reviewRequired?.())
        throw new Error('This task explicitly requires independent evidence review. Call review_conflicting_evidence with both source observations, then apply the finding before completing the task.')
    },batch.askUser ? (question,snapshot) => {
      batch.askUser!(question,snapshot)
      parked = true
    } : undefined)
  }
  if (batch) ctx.personalAgent.registerReply(sessionId,messages=>{
    if (batch.checkpoint && !taskHandoffRecorded) throw new Error('Before composing a final task reply, call task_checkpoint: complete for verified completion, continue for remaining work, or request_user_input for a required user decision. A reply alone does not complete the task.')
    staged=messages
  })
  batch?.bind(sessionId)
  let resume = binding ? binding.state === 'ready' : config.sessionId !== undefined
  if (binding?.state === 'creating') {
    // A previous process may already have flushed the header before being interrupted.
    try {
      using observation = await ctx.get('sessionQuery')!.observeSession(sessionId)
      resume = true
    } catch (error) {
      if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_SESSION_NOT_FOUND') throw error
    }
  }
  const agentOptions: AgentOptions = { ...selection }
  // This bundle composes no preset roster, so the model-facing rows sit in the
  // host plane and the agent reads them from the global layer. A deployment
  // that DOES configure one has to join it here first
  // (@deepseek-ai/dsh-agent-preset-registry README, "Composing a child agent").
  const setup = (agentCtx: Context, agent: Agent): void => {
    // A resumed Session continues with this run's configured model.
    if (resume) {
      const previous = agent.model.current()
      const configured = { ...selection }
      if (configured.reasoningEffort === undefined && previous !== undefined
        && previous.provider === configured.provider && previous.model === configured.model
        && previous.reasoningEffort !== undefined) {
        configured.reasoningEffort = previous.reasoningEffort
      }
      agent.model.select(configured)
    }
    installModelSelection(agentCtx)
  }
  const fs = ctx.get('fs')
  const cwd = fs === undefined ? process.cwd() : fs.processPath(await fs.resolve('.'))
  const agent = !resume
    ? (await agents.create({
      sessionId,
      meta: { cwd },
      agentOptions,
      setup,
    })).agent
    : await resolveAgent(ctx, agents, sessionId, agentOptions, setup, cwd).catch(error => {
      if (binding) conversationUnavailable(error)
      throw error
    })
  if (bindingFile && binding?.state === 'creating') {
    await sessions.flush(agent.session)
    await saveBinding(bindingFile, { sessionId, state: 'ready' })
  }
  await agent.whenIdle()
  if (resume) {
    // The resume-time check read a snapshot; an overlay can still append a
    // preset selection between it and the interval this run now owns, so
    // re-read the log the runner holds before submitting the task.
    assertAdoptable(agent.session.header, liveEvents(agent.session), sessionId, cwd)
  }
  const partition = ctx.get('workspacePartition')
  if (partition && !(batch?.checkpoint && resume)) {
    const directory = await partition()
    if (ctx.workingDirectory.get(agent.session) !== directory) await ctx.workingDirectory.set(agent, directory)
  }
  if (permissionMode !== undefined && permissions !== undefined) permissions.set(agent.session, permissionMode)
  if (approvalPolicy !== undefined && approval?.overrideOf(agent.session) !== approvalPolicy) {
    setApprovalPolicy(agent.session, approvalPolicy)
  }
  if (batch?.response) {
    batch.response.anchor(agent.session.seq)
    try {
      await ctx.personalAgent.respond(batch.response,sessionId,selection,startup?.chatHistoryTokens,startup?.responseLoop,{agent,presented})
    } catch(error) {
      batch.fail(receiptFailure(String((error as {code?:string}).code)))
      throw error
    }
    io.exit(0)
    return
  }
  const firstSeq = agent.session.seq
  const projection = config.json === true ? projectJsonRun(ctx, agent, io.stdout, { cwd }) : undefined
  const stopReasoning = projection === undefined ? streamReasoning(ctx, agent, io.stderr) : undefined
  let failure: { error: unknown; atOffset: SessionLogOffset } | undefined
  const stopErrors = ctx.on('agent/error', ({ agent: subject, error }) => {
    if (subject === agent) failure = { error, atOffset: agent.session.seq }
  })
  const stopTerminals = ctx.on('session/event', (session, event) => {
    if (session === agent.session && event.type === 'turn/end'
      && failure !== undefined && event.seq >= failure.atOffset) failure = undefined
  })
  try {
    try {
      const clientId = ctx.get('gatewayClientId')
      const source = { kind: batch?.inputs[0]?.internal ? 'ds-dot.inbox' as const : 'user' as const, ...(clientId ? { client_message_id: clientId } : {}), ...(attachments.length ? { attachments: attachments.map(a => a.meta) } : {}) }
      const inputs=batch?.inputs.map(item=>({...item,text:batch.inputs.length===1 ? task : item.text}))
      if (batch && inputs) Object.assign(source,{run_id:batch.id,inputs:inputs.map(item=>({
        event_id:item.event_id,...(item.client_message_id ? {client_message_id:item.client_message_id} : {}),text:item.text,attachments:item.attachments.map(file=>file.meta)
      }))})
      const approval = batch?.bashApproval
      if (approval?.resume) {
        const saved = JSON.parse(approval.resume.snapshot) as { call: ToolCallBlock; cwd: string; sessionId: string }
        const permitted = approval.mode !== 'deny' && saved.sessionId === sessionId &&
          saved.cwd === ctx.workingDirectory.get(agent.session) &&
          (!tenantPolicy || checkToolArgsForTenant(saved.call.name, JSON.parse(saved.call.arguments), tenantPolicy, saved.cwd).allowed)
        if (!approval.consume()) throw Error('Approval is no longer executable')
        let result = createToolResultMessage({ callId: saved.call.id, isError: true, content: [{
          type: 'text', text: permitted ? 'Approval ' + approval.resume.decision + ': ' + approval.resume.note : 'Current permission or working directory changed.'
        }] })
        if (approval.resume.decision === 'answered' && saved.call.name === 'request_user_input' && saved.sessionId === sessionId) {
          result = createToolResultMessage({callId:saved.call.id,isError:false,content:[{type:'text',text:JSON.stringify({user_answer:approval.resume.note})}]})
        }
        if (approval.resume.decision === 'approved' && saved.call.name !== 'request_user_input' && permitted) {
          const signal = new AbortController().signal
          const admission = await ctx.tools.resolve({ agent, modelSelection: selection, signal })
          try {
            if (ctx.tools.schemas(agent, admission).some(tool => tool.name === saved.call.name)) {
              const batchResult = await ctx.tools.execute({ agent, toolSet: admission, calls: [saved.call], signal })
              const outcome = batchResult.results[0]!.result
              result = createToolResultMessage({ callId: saved.call.id, isError: outcome.isError, content: outcome.content })
            } else {
              result = createToolResultMessage({ callId: saved.call.id, isError: true, content: [{ type: 'text', text: `${saved.call.name} is no longer available.` }] })
            }
          } finally { admission.dispose() }
        }
        // A parked native turn was closed on cancellation. Record the resumed call
        // and tool-role result before giving the task agent its next turn.
        const turn = ctx.agents.turnBoundaryOf(agent.session).lastTurn + 1
        const step = 1
        agent.session.append('turn/start', { turn })
        agent.session.append('step/start', { turn, step })
        agent.session.append('assistant/message', { turn, step, stream: [], message: createAssistantMessage({ source: selection, content: [saved.call] }) }, { surfaceOp: 'append' })
        const call = agent.session.append('tool/call', { turn, step, callId: saved.call.id, name: saved.call.name, arguments: saved.call.arguments })
        agent.session.append('tool/result', { turn, step, message: result }, { surfaceOp: 'append', sourceEventSeqs: [call.seq] })
        agent.session.append('step/end', { turn, step })
        agent.session.append('turn/end', { turn, reason: { kind: 'completed' } })
        await sessions.flush(agent.session)
      }
      const message = approval?.resume
        ? createUserMessage({ source: { ...source, kind: 'ds-dot.inbox' }, content: [{ type: 'text', text: JSON.stringify({instruction:'Continue the original task using the recorded tool result. Report permission history from this receipt; approval does not itself prove execution succeeded.', interaction:{decision:approval.resume.decision,note:approval.resume.note}}) }] })
        : createUserMessage({
            source,
            content: inputs ? inputs.flatMap((item,index)=>[...(item.text ? [{type:'text' as const,text:(index?'\n':'')+item.text}] : []),...item.attachments.map(file=>file.part)]) : [...(task ? [{ type: 'text' as const, text: task }] : []), ...attachments.map(a => a.part)],
          })
      const subagents = ctx.get('subagents')
      const steer=(seal:boolean)=>{
        if (parked) return 0
        const updates=batch?.taskUpdates?.(seal) ?? []
        if (updates.length) { staged=undefined; taskHandoffRecorded=false; presented.clear() }
        for (const text of updates) agent.steer(createUserMessage({content:[{type:'text',text}],source:{kind:'ds-dot.inbox'}}))
        return updates.length
      }
      const stopSteering=batch?.taskUpdates ? ctx.on('agent/turn-stopping',({agent:subject})=>{
        if (subject!==agent) return
        steer(false)
      }) : undefined
      const onStep=batch?.taskUpdates ? ctx.on('agent/pre-step',async ({agent:subject},next)=>{
        const decision=await next()
        if (subject!==agent || decision.kind!=='enter') return decision
        const updates=batch.taskUpdates!(false).map(text=>createUserMessage({
          content:[{type:'text',text}],source:{kind:'ds-dot.inbox'}
        }))
        if (!updates.length) return decision
        staged=undefined
        taskHandoffRecorded=false
        presented.clear()
        return {...decision,messages:[...decision.messages,...updates]}
      }) : undefined
      const stopTenantGuard = tenantPolicy?.role === 'member' ? ctx.on('tools/pre-execute', async (exec, next) => {
        if (exec.agent !== agent) return next()
        const decision = checkToolArgsForTenant(
          exec.name,
          (exec.arguments ?? {}) as Record<string, unknown>,
          tenantPolicy,
          ctx.workingDirectory.get(agent.session),
        )
        if (!decision.allowed) {
          return { kind: 'deny', reason: decision.reason }
        }
        return next()
      }) : undefined
      const stopApproval = approval ? ctx.on('tools/pre-execute', async (exec, next) => {
        if (exec.agent !== agent) return next()
        if (parked) return { kind: 'deny', reason: 'Run parked for approval' }
        const risk = detectHighRiskToolCall(exec.name, (exec.arguments ?? {}) as Record<string, unknown>)
        if (!risk || approval.mode === 'allow') return next()
        if (approval.mode === 'deny') return { kind: 'deny', reason: 'Read-only policy' }
        const snapshot = { sessionId, cwd: ctx.workingDirectory.get(agent.session),
          call: { type: 'tool-call', id: exec.callId, name: exec.name, arguments: JSON.stringify(exec.arguments) } }
        approval.suspend(risk.summary, snapshot.cwd + '\n' + risk.detail, JSON.stringify(snapshot), undefined, exec.name)
        parked = true
        agent.cancel({ kind: 'hook', reason: 'Waiting for Bash approval' })
        return { kind: 'deny', reason: 'Suspended for approval' }
      }) : undefined
      let finalizingTask = false
      const stopFinalizationGuard = batch?.checkpoint ? ctx.on('tools/pre-execute', async (exec, next) => {
        if (finalizingTask && exec.agent === agent && !['task_checkpoint', 'request_user_input'].includes(exec.name))
          return { kind: 'deny', reason: 'This turn only records the task disposition from existing evidence. Do not repeat execution; use task_checkpoint continue if more work is needed.' }
        return next()
      }) : undefined
      try {
        agent.followup(message)
        while (true) {
          await agent.whenIdle()
          if (parked) break
          const idleSeq = agent.session.seq
          // Child settlement can wake the parent before the child wait observes it.
          if (!await subagents?.waitForTreeWork(agent)
            && agent.status === 'idle' && agent.session.seq === idleSeq && !steer(true)) {
            if (batch?.checkpoint && !taskHandoffRecorded && !finalizingTask &&
                failure === undefined && summarize(agent.session, firstSeq).reason?.kind === 'completed') {
              finalizingTask = true
              agent.followup(createUserMessage({ source: { kind: 'ds-dot.inbox' }, content: [{
                type: 'text', text: 'The task execution ended with text but has no terminal checkpoint. Use the existing tool results to record task_checkpoint complete only if the original goal is verified, or continue with the exact remaining work. Use request_user_input if a user decision is indispensable. This turn records the disposition only: do not rerun commands or repeat actions. If evidence is insufficient, do not claim completion.'
              }] }))
              continue
            }
            break
          }
        }
      } finally { stopFinalizationGuard?.(); stopTenantGuard?.(); stopApproval?.(); stopSteering?.(); onStep?.() }
      if (parked) {
        await sessions.flush(agent.session)
        io.exit(0)
        return
      }
    } finally {
      stopReasoning?.()
    }
    await sessions.flush(agent.session)
    if (failure !== undefined) throw failure.error
    const outcome = summarize(agent.session, firstSeq)
    let outputGroup:unknown
    if (batch && (outcome.reason?.kind==='completed' || outcome.reason?.kind==='error')) {
      const messages=staged ?? (outcome.reason.kind==='completed' && !batch.checkpoint && outcome.text.trim()
        ? [outcome.text.trim()]
        : [])
      const files=staged?.length===0 ? undefined : outcome.attachments
      const output={version:1 as const,messages}
      if (!batch.checkpoint || staged) outcome.text=messages.join('\n\n')
      if (files) outcome.attachments=files
      else delete outcome.attachments
      batch.beginTerminal()
      const seq=appendPluginRecord(agent.session,'plugin:ds-dot/run-terminal',{
        ...(outcome.reason.kind==='completed' ? {output} : {failure_code:receiptFailure(outcome.reason.error.code)}),
        run_id:batch.id,event_ids:batch.inputs.map(input=>input.event_id),
        status:outcome.reason.kind==='completed' ? 'completed' : 'failed',text:outcome.text,
        ...(outcome.attachments?.length ? {attachments:outcome.attachments} : {})
      })
      await sessions.flush(agent.session)
      if (outcome.reason.kind==='completed') outputGroup=batch.publish(sessionId,outcome.text,files,output,seq)
    }
    if (!batch && outcome.reason?.kind === 'completed') ctx.get('reportChatResult')?.(sessionId, outcome.text, outcome.attachments)
    if (projection === undefined) {
      io.stdout.write(outcome.text + '\n')
      for (const file of outcome.attachments ?? []) io.stdout.write(file.name + ' (' + file.attachment_id + ')\n')
    } else projection.finish(outcome.text, outcome.reason, outcome.attachments, outputGroup)
    if (outcome.reason?.kind === 'error') {
      await batch?.fail(receiptFailure(outcome.reason.error.code), true)
      io.stderr.write(`dsh: ${outcome.reason.error.code}: ${outcome.reason.error.message}\n`)
    }
    io.exit(outcome.reason?.kind === 'completed' ? 0 : 1)
  } finally {
    stopErrors()
    stopTerminals()
    projection?.dispose()
  }
}

/**
 * Mount the one-shot direct driver.
 * @param ctx - plugin context carrying core services and the launcher-provided exit request.
 * @param config - validated task and run options.
 */
export function apply(ctx: Context, config: Config): void {
  // Read through the global service store, not the property proxy: appExit is
  // an optional host value, never an injected dependency.
  const exit = ctx.get('appExit')
  if (exit === undefined) {
    throw new Error('headless-runner: the launcher must provide ctx.appExit before the tree mounts')
  }
  const io: HeadlessIo = { stdout: internals.stdout, stderr: internals.stderr, exit }
  const ready = ctx.get('appReady')
  if (!ready) throw new Error('headless-runner: launcher must provide appReady')
  ctx.effect(() => ready.onReady(() => {
    void run(ctx, config, io).catch((error: unknown) => { ctx.get('inboxRun')?.fail((error as {code?:string})?.code==='CONVERSATION_UNAVAILABLE'?'conversation_unavailable':'chat_failed'); fail(io, error, config.json === true) })
  }))
}
