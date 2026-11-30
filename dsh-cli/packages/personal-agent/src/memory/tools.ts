import type { AppliedMemory } from '../../../../../memory/lib/global.js'
import type { ImmediateResponse } from '../immediate-response.ts'
import { botNoteSource } from '../prompts/foreground.ts'
export const memoryToolNames = new Set(['memory_search', 'memory_read', 'memory_update'])
export function executeMemoryTool(memory: NonNullable<ImmediateResponse['memory']>, name: string, args: Record<string, any>, call: string, observed: Map<string, AppliedMemory>, candidates: Set<string>): unknown {
  if (name === 'memory_search') return memory.search(String(args.query ?? ''))
  if (name === 'memory_update') {
    const { scope, ...edit } = args
    if (scope !== 'this_bot' && scope !== 'account') throw Error('provide_memory_scope')
    return scope === 'account' ? memory.updateGlobal(edit, call) : memory.update(edit, call)
  }
  const result = args.id === undefined ? { ...memory.read(), source: botNoteSource } : memory.readGlobal(String(args.id))
  if (result && typeof result === 'object' && 'id' in result && 'revision' in result && 'text' in result) {
    const entry = result as AppliedMemory
    if ('candidate' in result) candidates.add(entry.id)
    else observed.set(entry.id, { id: entry.id, revision: entry.revision, text: entry.text })
  }
  return result
}
