export const DEFAULT_CHAT_HISTORY_TOKENS = 8192
const MESSAGE_OVERHEAD = 4

type ChatMessage = { role: 'user' | 'assistant'; text: string; received_at?: string }

const localClock = new Intl.DateTimeFormat('sv-SE', {
  dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23',
})

export function inboxReceiptTime(received_at?: string) {
  if (!received_at) return {}
  const instant = Date.parse(received_at)
  if (!Number.isFinite(instant)) return { received_at }
  return { received_at, received_local: localClock.format(instant), time_zone: localClock.resolvedOptions().timeZone }
}

export function chatHistoryText(message: ChatMessage): string {
  return message.role === 'user' && message.received_at
    ? JSON.stringify({ text: message.text, ...inboxReceiptTime(message.received_at) })
    : message.text
}

async function loadTokenizer() {
  const { fromPreTrained } = await import('@tlibnx/tokenizer-deepseek_v4')
  return fromPreTrained()
}
let tokenizer: ReturnType<typeof loadTokenizer> | undefined

/** Quick replies retain at most three answered turns, never fragments of a turn. */
export async function quickChatHistory(history: ChatMessage[]): Promise<ChatMessage[]> {
  const turns: ChatMessage[][] = []
  for (const message of history) {
    if (message.role === 'user' && (!turns.length || turns.at(-1)!.at(-1)!.role === 'assistant')) turns.push([])
    turns.at(-1)?.push(message)
  }
  if (turns.at(-1)?.at(-1)?.role === 'user') turns.pop()
  const recent = turns.slice(-3)
  const bytes = recent.flat().reduce((n, message) => n + Buffer.byteLength(chatHistoryText(message)) + MESSAGE_OVERHEAD, 0)
  if (bytes <= 2000) return recent.flat()
  const encoder = await (tokenizer ??= loadTokenizer())
  let remaining = 2000
  const kept: ChatMessage[][] = []
  for (const turn of recent.reverse()) {
    const cost = turn.reduce((n, message) => n + MESSAGE_OVERHEAD + encoder.encode(chatHistoryText(message), { add_special_tokens: false }).length, 0)
    if (cost > remaining) break
    remaining -= cost
    kept.unshift(turn)
  }
  return kept.flat()
}

/** Keep the newest contiguous sequence of complete turns. */
export async function recentChatHistory(history: ChatMessage[], budget: number): Promise<ChatMessage[]> {
  if (!history.length || budget === 0) return []
  // A byte-based upper bound avoids loading the vocabulary for short conversations.
  let upperBound = 0
  for (const message of history) {
    upperBound += Buffer.byteLength(chatHistoryText(message)) + MESSAGE_OVERHEAD
    if (upperBound > budget) break
  }
  if (upperBound <= budget) return history

  const encoder = await (tokenizer ??= loadTokenizer())
  let remaining = budget
  let start = history.length
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i]!
    remaining -= MESSAGE_OVERHEAD + encoder.encode(chatHistoryText(message), { add_special_tokens: false }).length
    if (remaining < 0) break
    if (message.role === 'user' || i === 0) start = i
  }
  return history.slice(start)
}
