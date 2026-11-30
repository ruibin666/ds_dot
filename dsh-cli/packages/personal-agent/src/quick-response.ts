import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { BlockAssembler, ReasoningEffortId, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export const DEFAULT_QUICK_RESPONSE_TIMEOUT_MS = 8000

export type ForegroundSnapshot = { system: string; messages: RequestMessage[]; languageInstruction?: string; profileInstruction?: string; quickMessages?: RequestMessage[] }

export type QuickResponseConfig = {
  timeoutMs: number
  thinking: boolean
  systemPrompt: string
  providers?: Record<string, string>
}

export function readQuickResponseConfig(): QuickResponseConfig {
  const raw = JSON.parse(readFileSync(join(resolveDshHome(), 'config', 'quick-response.json'), 'utf8'))
  if (typeof raw.systemPrompt !== 'string' || !raw.systemPrompt.trim() || typeof raw.thinking !== 'boolean') {
    throw new Error('Invalid quick-response configuration')
  }
  const timeoutMs =
    typeof raw.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0
      ? Math.floor(raw.timeoutMs)
      : DEFAULT_QUICK_RESPONSE_TIMEOUT_MS
  return {
    timeoutMs,
    thinking: raw.thinking,
    systemPrompt: raw.systemPrompt,
    ...(raw.providers && typeof raw.providers === 'object' ? { providers: raw.providers } : {}),
  }
}

export class QuickResponse {
  private snapshot?: ForegroundSnapshot
  private started = false
  private sentText?: string
  private controller = new AbortController()
  private timer?: ReturnType<typeof setTimeout>

  constructor(
    private deadline: number,
    private compose: (snapshot: ForegroundSnapshot, signal: AbortSignal) => Promise<string | undefined>,
    alreadySent?: string,
  ) {
    if (alreadySent) {
      this.sentText = alreadySent
      this.started = true
      return
    }
    this.timer = setTimeout(() => this.trigger(), Math.max(0, deadline - Date.now()))
  }

  get sent(): string | undefined {
    return this.sentText
  }

  observe(snapshot: ForegroundSnapshot) {
    // Capture the opening snapshot of this input version so quick acknowledgement stays anchored to the user's request.
    this.snapshot ??= snapshot
    if (Date.now() >= this.deadline) this.trigger()
  }

  trigger() {
    if (!this.snapshot || this.started || this.controller.signal.aborted) return
    this.started = true
    void this.compose(this.snapshot, this.controller.signal)
      .then(text => {
        if (text && !this.controller.signal.aborted) this.sentText = text
      })
      .catch(error => {
        if (!this.controller.signal.aborted) {
          console.error('Quick response unavailable:', error instanceof Error ? `${error.name}: ${error.message}` : String(error))
        }
      })
  }

  close() {
    if (this.timer) clearTimeout(this.timer)
    this.controller.abort()
  }
}

export class InvalidQuickReply extends Error {}

export async function composeQuickResponse(
  ctx: Context,
  selection: ModelSelection,
  sessionId: SessionId,
  snapshot: ForegroundSnapshot,
  tools: NonNullable<Parameters<Context['llm']['stream']>[0]['tools']>,
  signal: AbortSignal,
  openingPrompt?: string,
): Promise<string> {
  const config = readQuickResponseConfig()
  const provider = config.providers?.[selection.provider] ?? selection.provider
  if (typeof provider !== 'string') throw new Error('Invalid quick-response provider')
  const reasoningEffort = config.thinking ? (selection.reasoningEffort ?? ReasoningEffortId('high')) : ReasoningEffortId('off')
  const quickTools = tools.map(tool =>
    tool.name === 'send_message' || tool.name === 'compose_reply'
      ? {
          ...tool,
          description: openingPrompt ?? 'Send one concise plain-text sentence stating the concrete next action and its key focus for the current request (at most 160 characters).',
          parameters: {
            type: 'object',
            properties: {
              messages: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 1 },
            },
            required: ['messages'],
            additionalProperties: false,
          },
        }
      : tool,
  )
  const latestUser = snapshot.quickMessages ?? snapshot.messages.filter(message => message.role === 'user').slice(-1)
  const streamOnce = async (effort: ReturnType<typeof ReasoningEffortId> | undefined) => {
    const assembler = new BlockAssembler()
    const request = {
      ...selection,
      provider,
      ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      sessionId,
      system: [openingPrompt ?? config.systemPrompt, snapshot.profileInstruction, snapshot.languageInstruction].filter(Boolean).join('\n\n'),
      messages: latestUser,
      tools: quickTools,
      signal,
    }
    if (effort === undefined) delete request.reasoningEffort
    for await (const chunk of ctx.llm.stream(request)) {
      assembler.push(chunk)
    }
    return assembler
  }
  let assembler: BlockAssembler
  try {
    assembler = await streamOnce(reasoningEffort)
  } catch (error) {
    if (signal.aborted || reasoningEffort === undefined) throw error
    // Fallback if the configured provider does not advertise reasoningEffort='off'.
    assembler = await streamOnce(undefined)
  }
  const blocks = assembler.blocks()
  const calls = blocks.filter(b => b.type === 'tool-call')
  // Some chat-completions routes return the short sentence directly as assistant text.
  if (!calls.length && assembler.finish.kind === 'stop') {
    const text = blocks
      .filter(b => b.type === 'text')
      .map(b => b.text)
      .join('')
      .trim()
    if (text && !text.includes('\n') && [...text].length <= 160) {
      return JSON.stringify({ messages: [text] })
    }
  }
  if (
    assembler.finish.kind !== 'tool-calls' ||
    calls.length !== 1 ||
    (calls[0]!.name !== 'send_message' && calls[0]!.name !== 'compose_reply')
  ) {
    throw new InvalidQuickReply('Missing quick response')
  }
  try {
    const parsed = JSON.parse(calls[0]!.arguments) as { messages?: unknown }
    if (
      !Array.isArray(parsed.messages) ||
      parsed.messages.length !== 1 ||
      typeof parsed.messages[0] !== 'string' ||
      parsed.messages[0].includes('\n') ||
      [...parsed.messages[0].trim()].length > 160
    ) {
      throw new InvalidQuickReply('Quick response exceeded single short sentence limit')
    }
  } catch (error) {
    if (error instanceof InvalidQuickReply) throw error
    throw new InvalidQuickReply('Invalid quick response payload')
  }
  return calls[0]!.arguments
}
