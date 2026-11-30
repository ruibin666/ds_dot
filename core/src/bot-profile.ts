import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type BotProfileConfig = {
  name: string
  description: string
  avatarUrl: string | null
  customInstructions: string
}

export const DEFAULT_BOT_PROFILE: BotProfileConfig = {
  name: '',
  description: '',
  avatarUrl: null,
  customInstructions: '',
}

function normalizeProfile(raw: Record<string, unknown>, base: BotProfileConfig = DEFAULT_BOT_PROFILE): BotProfileConfig {
  const name =
    typeof raw.name === 'string' && raw.name.trim()
      ? raw.name.trim().slice(0, 64)
      : base.name
  const avatarUrl =
    raw.avatarUrl === null
      ? null
      : typeof raw.avatarUrl === 'string' && raw.avatarUrl.trim()
        ? raw.avatarUrl.trim().slice(0, 512)
        : base.avatarUrl
  return {
    name,
    description: typeof raw.description === 'string' ? raw.description.slice(0, 500) : base.description,
    avatarUrl,
    customInstructions:
      typeof raw.customInstructions === 'string'
        ? raw.customInstructions.slice(0, 4000)
        : base.customInstructions,
  }
}

/**
 * Read Bot-scoped profile from `accounts/<accountId>/bots/<botId>/profile.json`.
 */
export function readBotProfile(botDirectory: string, fallbackName = ''): BotProfileConfig {
  const file = join(botDirectory, 'profile.json')
  const defaults: BotProfileConfig = { ...structuredClone(DEFAULT_BOT_PROFILE), name: fallbackName }
  if (!existsSync(file)) return defaults
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults
    return normalizeProfile(raw as Record<string, unknown>, defaults)
  } catch {
    return defaults
  }
}

export function writeBotProfile(botDirectory: string, input: unknown, fallbackName = ''): BotProfileConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Invalid bot profile'), { status: 400, code: 'invalid_request' })
  }
  const current = readBotProfile(botDirectory, fallbackName)
  const next = normalizeProfile(input as Record<string, unknown>, current)
  mkdirSync(botDirectory, { recursive: true, mode: 0o700 })
  writeFileSync(join(botDirectory, 'profile.json'), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  return next
}

const ALLOWED_AVATAR_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
export const MAX_AVATAR_BYTES = 2 * 1024 * 1024

export function saveBotAvatar(botDirectory: string, mediaType: string, bytes: Buffer): { mediaType: string; size: number; dataUrl: string } {
  const cleanType = mediaType.split(';')[0]!.trim().toLowerCase()
  if (!ALLOWED_AVATAR_TYPES.has(cleanType)) {
    throw Object.assign(new Error('Unsupported avatar image type'), { status: 415, code: 'unsupported_media_type' })
  }
  if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) {
    throw Object.assign(new Error('Avatar must be between 1 byte and 2 MiB'), { status: 413, code: 'payload_too_large' })
  }
  mkdirSync(botDirectory, { recursive: true, mode: 0o700 })
  writeFileSync(join(botDirectory, 'avatar.bin'), bytes, { mode: 0o600 })
  writeFileSync(
    join(botDirectory, 'avatar.meta.json'),
    JSON.stringify({ mediaType: cleanType, size: bytes.length, updatedAt: new Date().toISOString() }, null, 2) + '\n',
    { mode: 0o600 },
  )
  return {
    mediaType: cleanType,
    size: bytes.length,
    dataUrl: `data:${cleanType};base64,${bytes.toString('base64')}`,
  }
}

export function readBotAvatar(botDirectory: string): { mediaType: string; bytes: Buffer; dataUrl: string } | null {
  const binPath = join(botDirectory, 'avatar.bin')
  const metaPath = join(botDirectory, 'avatar.meta.json')
  if (!existsSync(binPath) || !existsSync(metaPath)) return null
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    if (typeof meta?.mediaType !== 'string' || !ALLOWED_AVATAR_TYPES.has(meta.mediaType)) return null
    const bytes = readFileSync(binPath)
    if (!bytes.length || bytes.length > MAX_AVATAR_BYTES) return null
    return {
      mediaType: meta.mediaType,
      bytes,
      dataUrl: `data:${meta.mediaType};base64,${bytes.toString('base64')}`,
    }
  } catch {
    return null
  }
}
