import type { AppliedMemory } from '../../../../../memory/lib/global.js'
import { botMemory, type accountMemory } from '../../../../../memory/lib/index.js'
import { chatSource, type InboxEvent } from '../../../../../core/lib/index.js'
import type { ImmediateResponse } from '../immediate-response.ts'

type GlobalMemory = ReturnType<typeof accountMemory>
export function createMemoryContext(options: {
  accountDirectory: string; bot: string; runId: string; global: GlobalMemory
  pendingDeliveries: unknown
  runEvents(): InboxEvent[]
  withMemoryWrite(write: () => AppliedMemory, run: string, event: string): unknown
}): NonNullable<ImmediateResponse['memory']> {
  const { accountDirectory, bot, runId, global } = options
  const memory = botMemory(accountDirectory, bot, Number(process.env.DS_DOT_BOT_MEMORY_LIMIT ?? 2200))
  return {
    pendingDeliveries: options.pendingDeliveries,
    snapshot: memory.read(), directory: global.directory(), search: global.search, readGlobal: global.read,
    updateGlobal: (args, call) => {
      const events = options.runEvents()
      const event = events.find(e => e.id === args.source_event && e.source_id === chatSource)
        ?? events.find(e => e.source_id === chatSource) ?? events[0]
      if (!event) throw Error('invalid_account_memory_edit')
      const rawText = String(event.payload.text ?? '')
      const quote = typeof args.quote === 'string' && args.quote.trim()
        ? args.quote.trim() : rawText.slice(0, 500) || String(args.text ?? '').slice(0, 500)
      return options.withMemoryWrite(() => global.update(args, runId + '/' + call, { event_id: event.id, bot, quote }), runId, event.id)
    },
    read: memory.read,
    update: (args, call) => memory.update(args, runId + '/' + call),
  }
}
