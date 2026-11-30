import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { ensureAccountProactiveConfig } from '../../dsh-cli/packages/personal-agent/lib/proactive/account-proactive.js'
import { inboxOwner } from '../../runtime/lib/worker.js'
import { EventInbox } from './event-inbox.ts'
import { openIdentity, revokeAccountSessions, revokeDeviceSessions } from './identity.ts'
import { hashPassword } from './password.ts'

const USERNAME_RE = /^[a-zA-Z0-9_.-]{1,64}$/

export class AdminAccountError extends Error {
  constructor(readonly status: number, readonly code: string, message?: string) {
    super(message ?? code)
  }
}

export type AdminAccountSummary = {
  id: string
  username: string
  display_name: string
  role: 'admin' | 'member'
  status: 'active' | 'disabled'
  has_password: boolean
  bot_id: string
  active_sessions: number
}

export type AdminAccountSession = {
  device_id: string
  kind: string
  label: string | null
  created_at: number | null
  last_used_at: number | null
}

function allocateAccountId(db: ReturnType<typeof openIdentity>, root: string, username: string): string {
  const base = username.toLowerCase().replace(/[^a-z0-9_-]/g, '_').slice(0, 48) || 'user'
  if (!existsSync(join(root, 'accounts', base)) && !db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(base)) {
    return base
  }
  for (let i = 0; i < 8; i++) {
    const candidate = `${base}_${randomBytes(3).toString('hex')}`
    if (!existsSync(join(root, 'accounts', candidate)) && !db.prepare('SELECT 1 FROM accounts WHERE id = ?').get(candidate)) {
      return candidate
    }
  }
  return `user_${randomBytes(6).toString('hex')}`
}

function provisionMemberDirectories(root: string, accountId: string, botId: string): string {
  const owner = inboxOwner(root, accountId, botId)
  ensureAccountProactiveConfig(owner.accountDirectory)
  mkdirSync(owner.botDirectory, { recursive: true, mode: 0o700 })
  mkdirSync(join(owner.accountDirectory, 'workspaces', 'default-workspace'), { recursive: true, mode: 0o700 })
  using _inbox = new EventInbox(owner)
  return owner.accountDirectory
}

export function listAdminAccounts(root: string): {
  instance_id: string
  multi_account_enabled: boolean
  items: AdminAccountSummary[]
} {
  using db = openIdentity(root)
  const inst = db.prepare('SELECT id, admin_id, multi_account_enabled FROM instance WHERE singleton = 1').get() as
    | { id: string; admin_id: string; multi_account_enabled: number }
    | undefined
  if (!inst) throw new AdminAccountError(503, 'not_ready')

  const now = Date.now()
  const rows = db
    .prepare(
      `
    SELECT a.id, a.username, a.display_name, a.status,
      (a.password_hash IS NOT NULL) AS has_password,
      b.id AS bot_id,
      (
        SELECT COUNT(DISTINCT d.id)
        FROM devices d
        WHERE d.account_id = a.id
          AND (
            EXISTS (SELECT 1 FROM auth_sessions s WHERE s.device_id = d.id AND s.revoked_at IS NULL AND s.expires_at > ?)
            OR EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.device_id = d.id AND r.revoked_at IS NULL AND r.used_at IS NULL AND r.expires_at > ?)
          )
      ) AS active_sessions
    FROM accounts a
    JOIN bots b ON b.account_id = a.id
    ORDER BY CASE WHEN a.id = ? THEN 0 ELSE 1 END, a.username ASC
  `,
    )
    .all(now, now, inst.admin_id) as Array<Record<string, unknown>>

  return {
    instance_id: String(inst.id),
    multi_account_enabled: inst.multi_account_enabled === 1,
    items: rows.map(row => ({
      id: String(row.id),
      username: String(row.username),
      display_name: String(row.display_name),
      role: row.id === inst.admin_id ? 'admin' : 'member',
      status: row.status === 'disabled' ? 'disabled' : 'active',
      has_password: Boolean(row.has_password),
      bot_id: String(row.bot_id),
      active_sessions: Number(row.active_sessions ?? 0),
    })),
  }
}

/** Validate before a local CLI prompts; creation rechecks under its write lock. */
export function validateNewAccount(root: string, value: unknown): string {
  const username = typeof value === 'string' ? value.trim() : ''
  if (!USERNAME_RE.test(username)) {
    throw new AdminAccountError(400, 'invalid_username', 'Username must be 1-64 chars of letters, digits, ".", "_", or "-"')
  }
  using db = openIdentity(root)
  if (db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username)) {
    throw new AdminAccountError(409, 'username_taken', `Username already exists: ${username}`)
  }
  return username
}

export async function createAdminAccount(
  root: string,
  input: { username: unknown; display_name?: unknown; password: unknown },
  passwordMinimum: 1 | 8 = 8,
): Promise<AdminAccountSummary> {
  const username = validateNewAccount(root, input.username)
  const password = typeof input.password === 'string' ? input.password : ''
  if (password.length < passwordMinimum || Buffer.byteLength(password) > 1024) {
    throw new AdminAccountError(
      400,
      'invalid_password',
      `Password must be at least ${passwordMinimum} characters and at most 1024 bytes`,
    )
  }
  const displayName = (
    typeof input.display_name === 'string' && input.display_name.trim() ? input.display_name.trim() : username
  ).slice(0, 80)

  const hash = await hashPassword(password)
  let accountId = ''
  let botId = ''
  let createdDir: string | undefined

  using db = openIdentity(root)
  db.exec('BEGIN IMMEDIATE')
  try {
    if (db.prepare('SELECT 1 FROM accounts WHERE username = ?').get(username)) {
      throw new AdminAccountError(409, 'username_taken')
    }
    accountId = allocateAccountId(db, root, username)
    db.prepare(
      `
      INSERT INTO accounts (id, username, display_name, password_hash, status)
      VALUES (?, ?, ?, ?, 'active')
    `,
    ).run(accountId, username, displayName, hash)
    db.prepare('UPDATE instance SET multi_account_enabled = 1 WHERE singleton = 1').run()
    const bot = db.prepare('SELECT id FROM bots WHERE account_id = ?').get(accountId) as { id?: unknown } | undefined
    if (typeof bot?.id !== 'string') throw new AdminAccountError(500, 'internal_error')
    botId = bot.id
    createdDir = provisionMemberDirectories(root, accountId, botId)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    if (createdDir) {
      rmSync(createdDir, { recursive: true, force: true })
    }
    throw error
  }

  return {
    id: accountId,
    username,
    display_name: displayName,
    role: 'member',
    status: 'active',
    has_password: true,
    bot_id: botId,
    active_sessions: 0,
  }
}

export function updateAdminAccount(
  root: string,
  accountId: string,
  patch: { status?: unknown; display_name?: unknown },
): AdminAccountSummary {
  const nextStatus =
    patch.status === undefined ? undefined : patch.status === 'active' || patch.status === 'disabled' ? patch.status : null
  if (nextStatus === null) throw new AdminAccountError(400, 'invalid_status')

  const nextDisplayName =
    patch.display_name === undefined
      ? undefined
      : typeof patch.display_name === 'string' && patch.display_name.trim()
        ? patch.display_name.trim().slice(0, 80)
        : null
  if (nextDisplayName === null) throw new AdminAccountError(400, 'invalid_display_name')
  if (nextStatus === undefined && nextDisplayName === undefined) {
    throw new AdminAccountError(400, 'invalid_request')
  }

  using db = openIdentity(root)
  db.exec('BEGIN IMMEDIATE')
  try {
    const inst = db.prepare('SELECT admin_id FROM instance WHERE singleton = 1').get() as { admin_id?: unknown } | undefined
    const existing = db.prepare('SELECT id, username, display_name, status FROM accounts WHERE id = ?').get(accountId) as
      | { id: string; username: string; display_name: string; status: string }
      | undefined
    if (!existing) throw new AdminAccountError(404, 'account_not_found')
    if (nextStatus === 'disabled' && existing.id === inst?.admin_id) {
      throw new AdminAccountError(400, 'cannot_disable_admin')
    }
    if (nextStatus !== undefined) {
      db.prepare('UPDATE accounts SET status = ? WHERE id = ?').run(nextStatus, accountId)
      if (nextStatus === 'disabled') revokeAccountSessions(db, accountId)
    }
    if (nextDisplayName !== undefined) {
      db.prepare('UPDATE accounts SET display_name = ? WHERE id = ?').run(nextDisplayName, accountId)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }

  const found = listAdminAccounts(root).items.find(item => item.id === accountId)
  if (!found) throw new AdminAccountError(404, 'account_not_found')
  return found
}

export async function resetAdminAccountPassword(
  root: string,
  accountId: string,
  newPassword: unknown,
  passwordMinimum: 1 | 8 = 8,
): Promise<{ account_id: string; updated: true; sessions_revoked: true }> {
  const password = typeof newPassword === 'string' ? newPassword : ''
  if (password.length < passwordMinimum || Buffer.byteLength(password) > 1024) {
    throw new AdminAccountError(
      400,
      'invalid_password',
      `Password must be at least ${passwordMinimum} characters and at most 1024 bytes`,
    )
  }
  const hash = await hashPassword(password)
  using db = openIdentity(root)
  db.exec('BEGIN IMMEDIATE')
  try {
    const existing = db.prepare('SELECT id FROM accounts WHERE id = ?').get(accountId)
    if (!existing) throw new AdminAccountError(404, 'account_not_found')
    db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(hash, accountId)
    revokeAccountSessions(db, accountId)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return { account_id: accountId, updated: true, sessions_revoked: true }
}

export function listAdminAccountSessions(
  root: string,
  accountId: string,
): { account_id: string; items: AdminAccountSession[] } {
  using db = openIdentity(root)
  const existing = db.prepare('SELECT id FROM accounts WHERE id = ?').get(accountId)
  if (!existing) throw new AdminAccountError(404, 'account_not_found')
  const now = Date.now()
  const rows = db
    .prepare(
      `
    SELECT d.id, d.kind, d.label, d.created_at, d.last_used_at
    FROM devices d
    WHERE d.account_id = ?
      AND (
        EXISTS (SELECT 1 FROM auth_sessions s WHERE s.device_id = d.id AND s.revoked_at IS NULL AND s.expires_at > ?)
        OR EXISTS (SELECT 1 FROM refresh_tokens r WHERE r.device_id = d.id AND r.revoked_at IS NULL AND r.used_at IS NULL AND r.expires_at > ?)
      )
    ORDER BY COALESCE(d.last_used_at, d.created_at, 0) DESC
  `,
    )
    .all(accountId, now, now) as Array<Record<string, unknown>>
  return {
    account_id: accountId,
    items: rows.map(row => ({
      device_id: String(row.id),
      kind: String(row.kind),
      label: typeof row.label === 'string' ? row.label : null,
      created_at: typeof row.created_at === 'number' ? row.created_at : null,
      last_used_at: typeof row.last_used_at === 'number' ? row.last_used_at : null,
    })),
  }
}

export function revokeAdminAccountSession(
  root: string,
  accountId: string,
  deviceId: string,
): { account_id: string; device_id: string; revoked: true } {
  using db = openIdentity(root)
  const existing = db.prepare('SELECT id FROM accounts WHERE id = ?').get(accountId)
  if (!existing) throw new AdminAccountError(404, 'account_not_found')
  if (deviceId === 'all') {
    revokeAccountSessions(db, accountId)
    return { account_id: accountId, device_id: 'all', revoked: true }
  }
  const owned = db.prepare('SELECT id FROM devices WHERE id = ? AND account_id = ?').get(deviceId, accountId)
  if (!owned) throw new AdminAccountError(404, 'session_not_found')
  revokeDeviceSessions(db, deviceId)
  return { account_id: accountId, device_id: deviceId, revoked: true }
}

/** Resolve a local administrator's CLI target without exposing password hashes. */
export function resolveAccountTarget(root: string, username?: string) {
  using db = openIdentity(root)
  const row = db
    .prepare(
      `
    SELECT a.id, a.username, a.display_name, a.status, i.admin_id
    FROM accounts a JOIN instance i ON i.singleton = 1
    WHERE ${username ? 'a.username = ?' : 'a.id = i.admin_id'}
  `,
    )
    .get(...(username ? [username] : [])) as
    | { id: string; username: string; display_name: string; status: string; admin_id: string }
    | undefined
  if (!row) {
    throw new AdminAccountError(
      404,
      'account_not_found',
      username ? `Account not found: ${username}` : 'Default admin account unavailable',
    )
  }
  return row
}
