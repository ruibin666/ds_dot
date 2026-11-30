import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type AccountUserProfile = { language: 'zh-CN' | 'en' }
export const DEFAULT_ACCOUNT_USER_PROFILE: AccountUserProfile = { language: 'zh-CN' }

export function readAccountUserProfile(accountDirectory: string): AccountUserProfile {
  const file = join(accountDirectory, 'user-profile.json')
  if (!existsSync(file)) return { ...DEFAULT_ACCOUNT_USER_PROFILE }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    // Preserve the two supported choices from earlier profile versions.
    return { language: ['en', 'English', '英语', '英文'].includes(raw.language) ? 'en' : 'zh-CN' }
  } catch { return { ...DEFAULT_ACCOUNT_USER_PROFILE } }
}

export function writeAccountUserProfile(accountDirectory: string, patch: Record<string, unknown>): AccountUserProfile {
  const next = readAccountUserProfile(accountDirectory)
  if (patch.language === 'zh-CN' || patch.language === 'en') next.language = patch.language
  mkdirSync(accountDirectory, { recursive: true, mode: 0o700 })
  writeFileSync(join(accountDirectory, 'user-profile.json'), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  return next
}
