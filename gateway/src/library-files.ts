import { opendir, lstat } from 'node:fs/promises'
import { closeSync, constants, fstatSync, lstatSync, openSync, createReadStream, realpathSync, unlinkSync } from 'node:fs'
import { extname, join, relative, resolve, sep } from 'node:path'
import type { HistoryReader } from './history.ts'

export type LibraryFileKind = 'document' | 'image' | 'code' | 'sheet' | 'slides' | 'video' | 'audio' | 'other'

export type LibraryFileItem = {
  id: string
  name: string
  source: 'workspace' | 'attachment'
  kind: LibraryFileKind
  media_type: string
  size: number
  updated_at: string
  relative_path?: string
  attachment_id?: string
  sha256?: string
}

export class LibraryLimitError extends Error {}
const MAX_LIBRARY_ITEMS = 10000

const IGNORED_DIRS = new Set(['.git', 'node_modules', '.DS_Store', 'dist', 'build', '.cache'])

const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.mdx': 'text/markdown',
  '.log': 'text/plain',
  '.txt': 'text/plain',
  '.pdf': 'application/pdf',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.csv': 'text/csv',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.json': 'application/json',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.py': 'text/x-python',
  '.sh': 'text/x-shellscript',
  '.html': 'text/html',
  '.css': 'text/css',
}

export function classifyFileKind(name: string, mediaType: string): LibraryFileKind {
  const ext = extname(name).toLowerCase()
  const mime = mediaType.toLowerCase()
  if (mime.startsWith('image/') || ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg'].includes(ext)) return 'image'
  if (mime.startsWith('video/') || ['.mp4', '.mov', '.webm', '.mkv'].includes(ext)) return 'video'
  if (mime.startsWith('audio/') || ['.mp3', '.m4a', '.wav', '.ogg'].includes(ext)) return 'audio'
  if (['.xls', '.xlsx', '.csv'].includes(ext) || mime.includes('spreadsheet')) return 'sheet'
  if (['.ppt', '.pptx'].includes(ext) || mime.includes('presentation')) return 'slides'
  if (['.md', '.markdown', '.mdx', '.txt', '.log', '.pdf', '.doc', '.docx', '.rtf'].includes(ext) || mime === 'application/pdf') return 'document'
  if (['.ts', '.tsx', '.js', '.jsx', '.mjs', '.py', '.json', '.yaml', '.yml', '.sh', '.html', '.css', '.sql'].includes(ext)) return 'code'
  return 'other'
}

function workspaceRoot(root: string, account: string): string {
  return join(root, 'accounts', account, 'workspaces', 'default-workspace')
}

function safeWorkspacePath(root: string, account: string, relPath: string): string | null {
  if (!relPath || relPath.includes('\0') || relPath.startsWith('/') || relPath.startsWith('\\')) return null
  try {
    const base = realpathSync(workspaceRoot(root, account))
    const candidate = resolve(base, relPath)
    if (candidate !== base && !candidate.startsWith(base + sep)) return null
    const realTarget = realpathSync(candidate)
    if (realTarget !== base && !realTarget.startsWith(base + sep)) return null
    return realTarget
  } catch {
    return null
  }
}

async function scanWorkspace(root: string, account: string): Promise<LibraryFileItem[]> {
  const base = safeWorkspacePath(root, account, '.')
  if (!base) return []
  const items: LibraryFileItem[] = []
  let visited = 0
  const walk = async (dir: string, depth = 0): Promise<void> => {
    if (depth > 32) throw new LibraryLimitError('library_too_large')
    let entries
    try {
      entries = await opendir(dir)
    } catch {
      return
    }
    for await (const entry of entries) {
      if (++visited > MAX_LIBRARY_ITEMS) throw new LibraryLimitError('library_too_large')
      if (entry.name.startsWith('.') || IGNORED_DIRS.has(entry.name) || entry.isSymbolicLink()) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
      } else if (entry.isFile()) {
        try {
          const st = await lstat(full)
          if (!st.isFile() || st.isSymbolicLink()) continue
          const rel = relative(base, full).split(sep).join('/')
          const mediaType = MIME_BY_EXT[extname(entry.name).toLowerCase()] ?? 'application/octet-stream'
          items.push({
            id: `ws:${rel}`,
            name: entry.name,
            source: 'workspace',
            kind: classifyFileKind(entry.name, mediaType),
            media_type: mediaType,
            size: st.size,
            updated_at: st.mtime.toISOString(),
            relative_path: rel,
          })
        } catch { /* ignore unreadable files */ }
      }
    }
  }
  await walk(base)
  return items
}

export async function listLibraryFiles(
  root: string,
  account: string,
  bot: string,
  readHistory: HistoryReader,
): Promise<LibraryFileItem[]> {
  const workspaceItems = await scanWorkspace(root, account)
  const attachmentItems: LibraryFileItem[] = []
  const seenAttachments = new Set<string>()
  {
    const snapshot = await readHistory(root, account, bot)
    // Most recent real use wins for repeated attachments; unknown dates sort last.
    const messages = [...snapshot.messages].sort((a, b) =>
      (b.group?.created_at ?? b.received_at ?? "").localeCompare(a.group?.created_at ?? a.received_at ?? ""))
    for (const msg of messages) {
      if (!msg.attachments?.length) continue
      for (const att of msg.attachments) {
        if (seenAttachments.has(att.attachment_id)) continue
        seenAttachments.add(att.attachment_id)
        if (attachmentItems.length + workspaceItems.length >= MAX_LIBRARY_ITEMS) throw new LibraryLimitError('library_too_large')
        attachmentItems.push({
          id: `att:${att.attachment_id}`,
          name: att.name,
          source: 'attachment',
          kind: classifyFileKind(att.name, att.media_type),
          media_type: att.media_type,
          size: att.size,
          updated_at: msg.group?.created_at ?? msg.received_at ?? '',
          attachment_id: att.attachment_id,
          sha256: att.sha256,
        })
      }
    }
  }

  return [...workspaceItems, ...attachmentItems].sort((a, b) => b.updated_at.localeCompare(a.updated_at) || a.id.localeCompare(b.id))
}

export function readWorkspaceFile(root: string, account: string, relPath: string): { name: string; media_type: string; size: number; stream: ReturnType<typeof createReadStream> } | null {
  const full = safeWorkspacePath(root, account, relPath)
  if (!full) return null
  let fd: number | undefined
  try {
    fd = openSync(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    const st = fstatSync(fd)
    if (!st.isFile()) return null
    const name = relPath.split('/').at(-1) ?? 'file'
    const media_type = MIME_BY_EXT[extname(name).toLowerCase()] ?? 'application/octet-stream'
    const stream = createReadStream(full, { fd, autoClose: true })
    fd = undefined
    return { name, media_type, size: st.size, stream }
  } catch {
    return null
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

export function deleteWorkspaceFile(root: string, account: string, relPath: string): boolean {
  const full = safeWorkspacePath(root, account, relPath)
  if (!full) return false
  try {
    const st = lstatSync(full)
    if (!st.isFile() || st.isSymbolicLink()) return false
    unlinkSync(full)
    return true
  } catch {
    return false
  }
}
