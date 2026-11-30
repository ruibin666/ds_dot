import { repository } from './repository.js'
export { accountMemory } from './global.js'
import { createHash } from 'node:crypto'

function digest(value: string) {
  return createHash('sha256').update(value).digest('hex')
}

export type BotMemorySource = 'user' | 'bot'

export type BotMemoryOperation =
  | { action: 'add'; text: string; pinned?: boolean; source?: BotMemorySource }
  | { action: 'update'; id: string; text?: string; pinned?: boolean }
  | { action: 'delete'; id: string }

export type BotMemoryEntry = {
  id: string
  text: string
  pinned: boolean
  source: BotMemorySource
  created_at: string
  updated_at: string
}

export type BotMemorySnapshot = {
  revision: string
  state: 'populated' | 'empty_after_removal' | 'never_written'
  content: string
  characters: number
  limit: number
  entries: BotMemoryEntry[]
  totalCharacters: number
  entriesLimit: number
  summaryUpdatedAt: string | null
}

type EntriesFile = {
  version: 1
  summary_updated_at: string | null
  entries: BotMemoryEntry[]
}

export const BOT_MEMORY_ENTRIES_LIMIT = 8000
export const BOT_MEMORY_ENTRY_MAX_CHARS = 500

function charLength(value: string): number {
  return Array.from(value).length
}

function truncateChars(value: string, maxChars: number): string {
  const chars = Array.from(value)
  if (chars.length <= maxChars) return value
  if (maxChars <= 1) return chars.slice(0, maxChars).join('')
  return chars.slice(0, maxChars - 1).join('') + '…'
}

function parseLegacyMemory(raw: string, fallbackIso: string): BotMemoryEntry[] {
  const trimmed = raw.trim()
  if (!trimmed) return []
  const lines = trimmed
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
  const entries: BotMemoryEntry[] = []
  for (let i = 0; i < lines.length; i++) {
    const cleaned = lines[i]!.replace(/^[-*•]\s+/, '').trim()
    if (!cleaned || /^#+\s*/.test(cleaned) && !cleaned.replace(/^#+\s*/, '').trim()) continue
    const text = truncateChars(cleaned, BOT_MEMORY_ENTRY_MAX_CHARS)
    entries.push({
      id: 'mem-' + digest(`legacy:${i}:${text}`).slice(0, 12),
      text,
      pinned: false,
      source: 'bot',
      created_at: fallbackIso,
      updated_at: fallbackIso,
    })
  }
  return entries
}

function sortEntriesForSummary(entries: BotMemoryEntry[]): BotMemoryEntry[] {
  return [...entries].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1
    return b.updated_at.localeCompare(a.updated_at)
  })
}

export function buildBotMemorySummary(entries: BotMemoryEntry[], limit: number): string {
  if (!entries.length) return ''
  const ordered = sortEntriesForSummary(entries)
  const lines: string[] = []
  let used = 0
  for (const entry of ordered) {
    const line = `- ${entry.text.replace(/\r?\n+/g, ' ').trim()}`
    const sep = lines.length > 0 ? 1 : 0
    const len = charLength(line)
    if (used + sep + len <= limit) {
      lines.push(line)
      used += sep + len
    } else if (lines.length === 0) {
      lines.push(truncateChars(line, limit))
      break
    } else {
      const remaining = limit - used - sep
      if (entry.pinned && remaining >= 24) {
        lines.push(truncateChars(line, remaining))
        used = limit
      }
      break
    }
  }
  return lines.join('\n')
}

function totalEntriesChars(entries: BotMemoryEntry[]): number {
  return entries.reduce((sum, item) => sum + charLength(item.text), 0)
}

export function botMemory(accountDirectory: string, bot: string, limit = 2200) {
  if (!/^[a-zA-Z0-9_-]+$/.test(bot) || !Number.isSafeInteger(limit) || limit < 1) {
    throw Error('invalid_memory_configuration')
  }
  const { git, ref, init, head, current: headCommit, commitFiles } = repository(accountDirectory)
  const path = 'bots/' + bot + '/MEMORY.md'
  const entriesPath = 'bots/' + bot + '/entries.json'

  function readBlob(commit: string | null, filePath: string): string {
    if (!commit) return ''
    const blob = git(['ls-tree', '--format=%(objectname)', commit, '--', filePath]).trim()
    return blob ? git(['cat-file', 'blob', blob]) : ''
  }

  function readEntriesFile(commit: string | null, summaryContent: string): EntriesFile {
    const raw = readBlob(commit, entriesPath)
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<EntriesFile>
        if (Array.isArray(parsed.entries)) {
          const valid = parsed.entries.filter(
            (item): item is BotMemoryEntry =>
              !!item &&
              typeof item.id === 'string' &&
              typeof item.text === 'string' &&
              typeof item.pinned === 'boolean' &&
              (item.source === 'user' || item.source === 'bot') &&
              typeof item.created_at === 'string' &&
              typeof item.updated_at === 'string',
          )
          return {
            version: 1,
            summary_updated_at: typeof parsed.summary_updated_at === 'string' ? parsed.summary_updated_at : null,
            entries: valid,
          }
        }
      } catch {
        // Fall through to legacy migration
      }
    }
    if (!summaryContent.trim()) {
      return { version: 1, summary_updated_at: null, entries: [] }
    }
    const commitIso =
      (commit && git(['log', '-1', '--format=%cI', commit, '--', path]).trim()) || new Date().toISOString()
    return {
      version: 1,
      summary_updated_at: commitIso,
      entries: parseLegacyMemory(summaryContent, commitIso),
    }
  }

  function snapshot(commit: string | null): BotMemorySnapshot {
    const blob = commit && git(['ls-tree', '--format=%(objectname)', commit, '--', path]).trim()
    const content = blob ? git(['cat-file', 'blob', blob]) : ''
    const entriesBlob = commit && git(['ls-tree', '--format=%(objectname)', commit, '--', entriesPath]).trim()
    const revision =
      (commit &&
        (blob || entriesBlob) &&
        git(['log', '-1', '--format=%H', commit, '--', path, entriesPath]).trim()) ||
      ''
    const entriesFile = readEntriesFile(commit, content)
    const entries = sortEntriesForSummary(entriesFile.entries)
    const hasData = Boolean(content.trim() || entries.length > 0)
    const state: BotMemorySnapshot['state'] = hasData
      ? 'populated'
      : revision
        ? 'empty_after_removal'
        : 'never_written'
    return {
      revision: revision || 'empty',
      state,
      content,
      characters: charLength(content),
      limit,
      entries,
      totalCharacters: totalEntriesChars(entries),
      entriesLimit: BOT_MEMORY_ENTRIES_LIMIT,
      summaryUpdatedAt: entriesFile.summary_updated_at,
    }
  }

  function read(): BotMemorySnapshot {
    return snapshot(headCommit())
  }

  function commitEntriesAndSummary(
    parent: string | null,
    entries: BotMemoryEntry[],
    summaryContent: string,
    summaryUpdatedAt: string,
    message: string,
    op: string,
  ): string {
    const payload: EntriesFile = {
      version: 1,
      summary_updated_at: summaryUpdatedAt,
      entries,
    }
    const files = new Map<string, string>([
      [path, summaryContent],
      [entriesPath, JSON.stringify(payload, null, 2) + '\n'],
    ])
    return commitFiles(parent, files, message, op)
  }

  function update(args: Record<string, unknown>, operation: string): BotMemorySnapshot {
    const { action, revision, old_text, text } = args
    if (
      !operation ||
      Object.keys(args).some(k => !['action', 'revision', 'old_text', 'text'].includes(k)) ||
      typeof revision !== 'string' ||
      !['add', 'replace', 'remove'].includes(String(action)) ||
      (action !== 'remove' && (typeof text !== 'string' || !text.trim())) ||
      (action !== 'add' && (typeof old_text !== 'string' || !old_text.trim())) ||
      (action === 'add' && old_text !== undefined) ||
      (action === 'remove' && text !== undefined)
    ) {
      throw Error('invalid_memory_edit')
    }
    init()
    const op = 'refs/operations/' + digest(JSON.stringify([bot, operation]))
    const message = 'Update Bot memory ' + digest(JSON.stringify([bot, operation, action, revision, old_text, text]))
    function replay(commit: string) {
      if (git(['show', '-s', '--format=%s', commit]).trim() !== message) throw Error('memory_operation_conflict')
      return snapshot(commit)
    }
    const prior = ref(op)
    if (prior) return replay(prior)
    const parent = ref(head)
    const current = snapshot(parent)
    if (revision !== current.revision) throw Error('memory_version_conflict: read the current note before editing')

    const now = new Date().toISOString()
    let content: string
    let nextEntries = [...current.entries]

    if (action === 'add') {
      const rawText = text as string
      content = [current.content, rawText].filter(Boolean).join('\n')
      const entryText = truncateChars(rawText.trim(), BOT_MEMORY_ENTRY_MAX_CHARS)
      nextEntries.unshift({
        id: 'mem-' + digest(`${bot}:${operation}:${rawText}`).slice(0, 12),
        text: entryText,
        pinned: false,
        source: 'bot',
        created_at: now,
        updated_at: now,
      })
    } else {
      const old = old_text as string
      const at = current.content.indexOf(old)
      if (at < 0 || current.content.indexOf(old, at + 1) >= 0) throw Error('memory_text_missing_or_ambiguous')
      content =
        current.content.slice(0, at) + (action === 'remove' ? '' : (text as string)) + current.content.slice(at + old.length)
      if (action === 'remove') content = content.trim()

      // Keep structured entries synchronized with text edits
      const matchIdx = nextEntries.findIndex(item => item.text.includes(old))
      if (matchIdx >= 0) {
        const target = nextEntries[matchIdx]!
        const replaced = target.text.replace(old, action === 'remove' ? '' : (text as string)).trim()
        if (!replaced) {
          nextEntries.splice(matchIdx, 1)
        } else {
          nextEntries[matchIdx] = {
            ...target,
            text: truncateChars(replaced, BOT_MEMORY_ENTRY_MAX_CHARS),
            updated_at: now,
          }
        }
      } else {
        nextEntries = parseLegacyMemory(content, now)
      }
    }

    const size = charLength(content)
    if (size > limit) throw Error('memory_over_limit_by_' + String(size - limit))
    return replay(commitEntriesAndSummary(parent, nextEntries, content, now, message, op))
  }

  function set(rawContent: string, operation: string): BotMemorySnapshot {
    if (!operation || typeof rawContent !== 'string') throw Error('invalid_memory_edit')
    const content = rawContent.trim()
    const size = charLength(content)
    if (size > limit) throw Error('memory_over_limit_by_' + String(size - limit))
    init()
    const op = 'refs/operations/' + digest(JSON.stringify([bot, 'set', operation]))
    const message = 'Set Bot memory ' + digest(JSON.stringify([bot, operation, content]))
    const prior = ref(op)
    if (prior) return snapshot(prior)
    const parent = ref(head)
    const now = new Date().toISOString()
    const existingRaw = readBlob(parent, entriesPath)
    const entries = existingRaw ? readEntriesFile(parent, content).entries : parseLegacyMemory(content, now)
    return snapshot(commitEntriesAndSummary(parent, entries, content, now, message, op))
  }

  function addEntry(
    input: { text: string; pinned?: boolean; source?: BotMemorySource },
    operation: string,
  ): BotMemorySnapshot {
    const text = typeof input.text === 'string' ? input.text.trim() : ''
    if (!operation || !text) throw Error('invalid_memory_entry')
    if (charLength(text) > BOT_MEMORY_ENTRY_MAX_CHARS) {
      throw Error('memory_entry_too_long')
    }
    init()
    const pinned = Boolean(input.pinned)
    const source: BotMemorySource = input.source === 'bot' ? 'bot' : 'user'
    const op = 'refs/operations/' + digest(JSON.stringify([bot, 'add_entry', operation]))
    const prior = ref(op)
    if (prior) return snapshot(prior)
    const parent = ref(head)
    const current = snapshot(parent)
    if (current.totalCharacters + charLength(text) > BOT_MEMORY_ENTRIES_LIMIT) {
      throw Error('memory_entries_over_limit')
    }
    const now = new Date().toISOString()
    const entry: BotMemoryEntry = {
      id: 'mem-' + digest(`${bot}:${operation}:${now}:${text}`).slice(0, 12),
      text,
      pinned,
      source,
      created_at: now,
      updated_at: now,
    }
    const nextEntries = [entry, ...current.entries]
    const summary = buildBotMemorySummary(nextEntries, limit)
    const message = 'Add Bot memory entry ' + digest(JSON.stringify([bot, operation, entry.id]))
    return snapshot(commitEntriesAndSummary(parent, nextEntries, summary, now, message, op))
  }

  function updateEntry(
    id: string,
    patch: { text?: string; pinned?: boolean },
    operation: string,
  ): BotMemorySnapshot {
    if (!operation || !id) throw Error('invalid_memory_entry')
    init()
    const op = 'refs/operations/' + digest(JSON.stringify([bot, 'update_entry', id, operation]))
    const prior = ref(op)
    if (prior) return snapshot(prior)
    const parent = ref(head)
    const current = snapshot(parent)
    const idx = current.entries.findIndex(item => item.id === id)
    if (idx < 0) throw Error('memory_entry_not_found')

    const existing = current.entries[idx]!
    const nextText = patch.text !== undefined ? patch.text.trim() : existing.text
    if (!nextText) throw Error('invalid_memory_entry')
    if (charLength(nextText) > BOT_MEMORY_ENTRY_MAX_CHARS) {
      throw Error('memory_entry_too_long')
    }
    const nextPinned = patch.pinned !== undefined ? Boolean(patch.pinned) : existing.pinned
    const delta = charLength(nextText) - charLength(existing.text)
    if (current.totalCharacters + delta > BOT_MEMORY_ENTRIES_LIMIT) {
      throw Error('memory_entries_over_limit')
    }

    const now = new Date().toISOString()
    const nextEntries = [...current.entries]
    nextEntries[idx] = {
      ...existing,
      text: nextText,
      pinned: nextPinned,
      updated_at: now,
    }
    const summary = buildBotMemorySummary(nextEntries, limit)
    const message = 'Update Bot memory entry ' + digest(JSON.stringify([bot, operation, id]))
    return snapshot(commitEntriesAndSummary(parent, nextEntries, summary, now, message, op))
  }

  function deleteEntry(id: string, operation: string): BotMemorySnapshot {
    if (!operation || !id) throw Error('invalid_memory_entry')
    init()
    const op = 'refs/operations/' + digest(JSON.stringify([bot, 'delete_entry', id, operation]))
    const prior = ref(op)
    if (prior) return snapshot(prior)
    const parent = ref(head)
    const current = snapshot(parent)
    const nextEntries = current.entries.filter(item => item.id !== id)
    if (nextEntries.length === current.entries.length) throw Error('memory_entry_not_found')
    const now = new Date().toISOString()
    const summary = buildBotMemorySummary(nextEntries, limit)
    const message = 'Delete Bot memory entry ' + digest(JSON.stringify([bot, operation, id]))
    return snapshot(commitEntriesAndSummary(parent, nextEntries, summary, now, message, op))
  }

  function rebuildSummary(operation: string, customSummary?: string, expectedRevision?: string): BotMemorySnapshot {
    if (!operation) throw Error('invalid_memory_edit')
    init()
    const op = 'refs/operations/' + digest(JSON.stringify([bot, 'rebuild_summary', operation]))
    const prior = ref(op)
    if (prior) return snapshot(prior)
    const parent = ref(head)
    const current = snapshot(parent)
    if (expectedRevision !== undefined && current.revision !== expectedRevision) throw Error('version_conflict')
    const summary =
      typeof customSummary === 'string' && customSummary.trim()
        ? truncateChars(customSummary.trim(), limit)
        : buildBotMemorySummary(current.entries, limit)
    const now = new Date().toISOString()
    const message = 'Rebuild Bot memory summary ' + digest(JSON.stringify([bot, operation]))
    return snapshot(commitEntriesAndSummary(parent, current.entries, summary, now, message, op))
  }

  function applyBatch(
    operations: BotMemoryOperation[],
    customSummary: string | undefined,
    operation: string,
    expectedRevision?: string,
  ): BotMemorySnapshot {
    if (!operation || !Array.isArray(operations)) throw Error('invalid_memory_edit')
    init()
    const op = 'refs/operations/' + digest(JSON.stringify([bot, 'batch', operation]))
    const prior = ref(op)
    if (prior) return snapshot(prior)
    const parent = ref(head)
    const current = snapshot(parent)
    if (expectedRevision !== undefined && current.revision !== expectedRevision) throw Error('version_conflict')
    const now = new Date().toISOString()
    let nextEntries = [...current.entries]

    for (let i = 0; i < operations.length; i++) {
      const item = operations[i]
      if (!item || typeof item !== 'object') continue
      if (item.action === 'add') {
        const text = typeof item.text === 'string' ? item.text.trim() : ''
        if (!text) continue
        const clipped = truncateChars(text, BOT_MEMORY_ENTRY_MAX_CHARS)
        if (totalEntriesChars(nextEntries) + charLength(clipped) > BOT_MEMORY_ENTRIES_LIMIT) continue
        nextEntries.unshift({
          id: 'mem-' + digest(`${bot}:${operation}:${i}:${clipped}`).slice(0, 12),
          text: clipped,
          pinned: Boolean(item.pinned),
          source: item.source === 'bot' ? 'bot' : 'user',
          created_at: now,
          updated_at: now,
        })
      } else if (item.action === 'update' && typeof item.id === 'string') {
        const idx = nextEntries.findIndex(e => e.id === item.id)
        if (idx < 0) continue
        const existing = nextEntries[idx]!
        const nextText =
          typeof item.text === 'string' && item.text.trim()
            ? truncateChars(item.text.trim(), BOT_MEMORY_ENTRY_MAX_CHARS)
            : existing.text
        const delta = charLength(nextText) - charLength(existing.text)
        if (totalEntriesChars(nextEntries) + delta > BOT_MEMORY_ENTRIES_LIMIT) continue
        nextEntries[idx] = {
          ...existing,
          text: nextText,
          pinned: typeof item.pinned === 'boolean' ? item.pinned : existing.pinned,
          updated_at: now,
        }
      } else if (item.action === 'delete' && typeof item.id === 'string') {
        nextEntries = nextEntries.filter(e => e.id !== item.id)
      }
    }

    const summary =
      nextEntries.length === 0
        ? ''
        : typeof customSummary === 'string' && customSummary.trim()
          ? truncateChars(customSummary.trim(), limit)
          : buildBotMemorySummary(nextEntries, limit)
    const message = 'Batch update Bot memory ' + digest(JSON.stringify([bot, operation]))
    return snapshot(commitEntriesAndSummary(parent, nextEntries, summary, now, message, op))
  }

  return { read, update, set, addEntry, updateEntry, deleteEntry, rebuildSummary, applyBatch }
}
