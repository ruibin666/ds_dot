import { setTimeout as sleep } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-default-model'
import { BlockAssembler, LlmError } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'

export type CompletionRequest = { system: string; user: string; timeoutMs?: number; json?: boolean }
export type ModelScope = { root: string; account: string; bot: string }
export type ModelCompletion = (scope: ModelScope, request: CompletionRequest) => Promise<string>

/** Use the same native provider, credentials and account authorization as chat; no tools or session writes. */
export async function completeModelText(ctx: Context, request: CompletionRequest): Promise<string> {
  const selection = ctx.agentDefaultModel.currentSelection()
  const answer = new BlockAssembler()
  for await (const chunk of streamProductRequest(ctx, {
    ...selection,
    sessionId: `auxiliary-${randomUUID()}` as SessionId,
    system: request.system + (request.json ? '\nReturn only a JSON object.' : ''),
    messages: [{ role: 'user', content: [{ type: 'text', text: request.user }] }],
    tools: [],
    maxTokens: 4096,
    signal: AbortSignal.timeout(request.timeoutMs ?? 30_000),
  })) answer.push(chunk)
  if (answer.finish.kind === 'error' || answer.finish.kind === 'aborted') throw LlmError.fromFailure(answer.finish.failure)
  const text = answer.blocks().filter(block => block.type === 'text').map(block => block.text).join('\n').trim()
  if (answer.finish.kind !== 'stop' || !text) throw new Error('llm_incomplete_response')
  return text
}

/** Retry only a model request; tools and published messages live outside this boundary. */
export async function* streamProductRequest(ctx: Context, options: Parameters<Context['llm']['stream']>[0]) {
  const policy = ctx.llm.providerRetryPolicy(options.provider)
  for (let attempt = 0; ; attempt++) {
    const chunks = []
    let failure: import('@deepseek-ai/dsh-llm').LlmFailure | undefined
    for await (const chunk of ctx.llm.stream(options)) {
      chunks.push(chunk)
      if (chunk.type === 'finish' && (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')) failure = chunk.reason.failure
    }
    if (!failure || options.signal?.aborted || attempt >= (policy.mode === 'normal' ? policy.maxRetries : 5) || (policy.mode === 'normal' && !policy.retryableCodes.includes(failure.code))) {
      yield* chunks
      return
    }
    const requestedDelay = failure.providerRetryAfterMs ?? 0
    if (requestedDelay > policy.maxDelayMs) { yield* chunks; return }
    const delay = Math.max(requestedDelay, Math.min(policy.maxDelayMs, policy.initialDelayMs * 2 ** attempt) * (1 + (Math.random() * 2 - 1) * policy.jitterRatio))
    await sleep(delay, undefined, options.signal ? { signal: options.signal } : {})
  }
}
