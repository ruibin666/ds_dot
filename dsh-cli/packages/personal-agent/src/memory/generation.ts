import type { BotMemoryEntry, BotMemoryOperation } from '../../../../../memory/lib/index.js'
import type { CompletionRequest } from '../models/complete.ts'
type Complete = (request: CompletionRequest) => Promise<string>

function extractJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim()
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed)
  const candidate = fenced?.[1]?.trim() ?? trimmed
  try {
    const parsed = JSON.parse(candidate)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch {
    const start = candidate.indexOf('{')
    const end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) {
      const parsed = JSON.parse(candidate.slice(start, end + 1))
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    }
  }
  throw new Error('llm_invalid_response')
}

async function callChatCompletionJson(
  complete: Complete,
  system: string,
  user: string,
  timeoutMs = 30_000,
): Promise<Record<string, unknown>> {
  return extractJsonObject(await complete({ system, user, timeoutMs, json: true }))
}

export async function askLlmMemoryUpdate(options: {
  complete: Complete
  instruction: string
  entries: BotMemoryEntry[]
  currentSummary: string
  summaryLimit: number
}): Promise<{
  operations: BotMemoryOperation[]
  summary?: string
  reply: string
}> {

  const system = [
    'You organize long-term memory for a personal AI assistant. Update memory entries from the user\'s instruction and rebuild the Markdown summary.',
    'Return ONLY valid JSON:',
    '{"operations":[{"action":"add","text":"<=500 chars","pinned":false},{"action":"update","id":"id","text":"...","pinned":true},{"action":"delete","id":"id"}],"summary":"Markdown summary <= ' +
      String(options.summaryLimit) +
      ' chars (keep all pinned=true; empty string if none)","reply":"One short sentence in the user\'s language (<=40 chars)"}',
    'Keep entries atomic and in the user\'s language. Update or delete conflicting entries instead of duplicating. If no change is needed, return "operations": [].',
  ].join('\n')

  const userPayload = JSON.stringify(
    {
      instruction: options.instruction,
      existing_entries: options.entries.map(e => ({
        id: e.id,
        text: e.text,
        pinned: e.pinned,
      })),
      current_summary: options.currentSummary,
    },
    null,
    2,
  )

  const parsed = await callChatCompletionJson(options.complete, system, userPayload)
  const rawOps = Array.isArray(parsed.operations) ? parsed.operations : []
  const operations: BotMemoryOperation[] = []
  for (const raw of rawOps) {
    if (!raw || typeof raw !== 'object') continue
    const op = raw as Record<string, unknown>
    if (op.action === 'add' && typeof op.text === 'string' && op.text.trim()) {
      operations.push({
        action: 'add',
        text: op.text.trim(),
        ...(typeof op.pinned === 'boolean' ? { pinned: op.pinned } : {}),
        source: 'user',
      })
    } else if (op.action === 'update' && typeof op.id === 'string' && op.id.trim()) {
      operations.push({
        action: 'update',
        id: op.id.trim(),
        ...(typeof op.text === 'string' && op.text.trim() ? { text: op.text.trim() } : {}),
        ...(typeof op.pinned === 'boolean' ? { pinned: op.pinned } : {}),
      })
    } else if (op.action === 'delete' && typeof op.id === 'string' && op.id.trim()) {
      operations.push({
        action: 'delete',
        id: op.id.trim(),
      })
    }
  }

  const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : undefined
  const reply =
    typeof parsed.reply === 'string' && parsed.reply.trim()
      ? parsed.reply.trim()
      : operations.length > 0
        ? `已根据你的要求更新 ${operations.length} 条记忆并同步摘要。`
        : '记忆无需变更。'

  return { operations, ...(summary !== undefined ? { summary } : {}), reply }
}

export async function synthesizeLlmSummary(options: {
  complete: Complete
  entries: BotMemoryEntry[]
  summaryLimit: number
}): Promise<string | undefined> {
  if (!options.entries.length) return ''

  const system = [
    `Summarize the given memory entries into concise Markdown in the user's language, strictly within ${options.summaryLimit} characters.`,
    'Preserve all pinned=true entries, merge duplicates, and never invent facts.',
    'Return ONLY valid JSON: {"summary":"..."}.',
  ].join('\n')

  const userPayload = JSON.stringify(
    options.entries.map(e => ({ text: e.text, pinned: e.pinned })),
    null,
    2,
  )

  try {
    const parsed = await callChatCompletionJson(options.complete, system, userPayload, 25_000)
    return typeof parsed.summary === 'string' && parsed.summary.trim() ? parsed.summary.trim() : undefined
  } catch {
    return undefined
  }
}
