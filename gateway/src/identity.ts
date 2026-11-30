import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

export function openIdentity(root: string) {
  // Only product initialization creates the database. A probe must never replace a missing store.
  const file = pathToFileURL(join(root, 'identity', 'identity.sqlite3'))
  file.searchParams.set('mode', 'rw')
  const db = new DatabaseSync(file.href, { timeout: 5000 })
  db.exec('PRAGMA journal_mode = WAL')
  return db
}

function revokeAtomically(db: DatabaseSync, mutate: () => void): void {
  db.exec('SAVEPOINT revoke_sessions')
  try {
    mutate()
    db.exec('RELEASE revoke_sessions')
  } catch (error) {
    db.exec('ROLLBACK TO revoke_sessions')
    db.exec('RELEASE revoke_sessions')
    throw error
  }
}

export function revokeDeviceSessions(db: DatabaseSync, deviceId: string, now = Date.now()): void {
  revokeAtomically(db, () => {
    db.prepare('UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE device_id = ?').run(now, deviceId)
    db.prepare('UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?) WHERE device_id = ?').run(now, deviceId)
  })
}

export function revokeAccountSessions(db: DatabaseSync, accountId: string, now = Date.now()): void {
  revokeAtomically(db, () => {
    db.prepare(`
      UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?)
      WHERE device_id IN (SELECT id FROM devices WHERE account_id = ?)
    `).run(now, accountId)
    db.prepare(`
      UPDATE refresh_tokens SET revoked_at = COALESCE(revoked_at, ?)
      WHERE device_id IN (SELECT id FROM devices WHERE account_id = ?)
    `).run(now, accountId)
  })
}
