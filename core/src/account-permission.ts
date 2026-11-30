import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const ACCOUNT_PERMISSION_MODES = [
  'read-only',
  'workspace-write',
  'auto',
  'danger-full-access',
] as const

export type AccountPermissionMode = (typeof ACCOUNT_PERMISSION_MODES)[number]

export type AccountPermissionConfig = {
  mode: AccountPermissionMode
}

export type ResolvedPermissionKnobs = {
  mode: AccountPermissionMode
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  approval: 'ask' | 'never'
}

export const DEFAULT_ACCOUNT_PERMISSION: AccountPermissionConfig = {
  mode: 'workspace-write',
}

export function isAccountPermissionMode(value: unknown): value is AccountPermissionMode {
  return typeof value === 'string' && (ACCOUNT_PERMISSION_MODES as readonly string[]).includes(value)
}

export function resolveAccountPermissionKnobs(mode: AccountPermissionMode): ResolvedPermissionKnobs {
  switch (mode) {
    case 'read-only':
      return { mode, sandbox: 'read-only', approval: 'ask' }
    case 'workspace-write':
      return { mode, sandbox: 'workspace-write', approval: 'ask' }
    case 'auto':
      return { mode, sandbox: 'danger-full-access', approval: 'ask' }
    case 'danger-full-access':
      return { mode, sandbox: 'danger-full-access', approval: 'never' }
  }
}

export function readAccountPermissionConfig(accountDirectory: string): AccountPermissionConfig {
  const file = join(accountDirectory, 'permission.json')
  if (!existsSync(file)) return { ...DEFAULT_ACCOUNT_PERMISSION }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown> | null
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ...DEFAULT_ACCOUNT_PERMISSION }
    }
    return {
      mode: isAccountPermissionMode(raw.mode) ? raw.mode : DEFAULT_ACCOUNT_PERMISSION.mode,
    }
  } catch {
    return { ...DEFAULT_ACCOUNT_PERMISSION }
  }
}

export function writeAccountPermissionConfig(
  accountDirectory: string,
  input: unknown,
): AccountPermissionConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Invalid permission configuration'), {
      status: 400,
      code: 'invalid_request',
    })
  }
  const candidate = (input as Record<string, unknown>).mode
  if (!isAccountPermissionMode(candidate)) {
    throw Object.assign(new Error('Unsupported permission mode'), {
      status: 400,
      code: 'invalid_permission_mode',
    })
  }
  const next: AccountPermissionConfig = { mode: candidate }
  mkdirSync(accountDirectory, { recursive: true, mode: 0o700 })
  writeFileSync(join(accountDirectory, 'permission.json'), JSON.stringify(next, null, 2) + '\n', {
    mode: 0o600,
  })
  return next
}
