import { createHash, randomUUID } from 'node:crypto'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const DEFAULT_ACCOUNT_ID = 'default'

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY CHECK (id <> '' AND id NOT GLOB '*[^a-zA-Z0-9_-]*'),
    username TEXT NOT NULL COLLATE NOCASE UNIQUE,
    display_name TEXT NOT NULL,
    avatar_url TEXT,
    password_hash TEXT,
    status TEXT NOT NULL CHECK (status IN ('active', 'disabled'))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS bots (
    id TEXT PRIMARY KEY DEFAULT (lower(hex(randomblob(16)))) CHECK (id <> '' AND id NOT GLOB '*[^a-zA-Z0-9_-]*'),
    account_id TEXT NOT NULL UNIQUE REFERENCES accounts(id),
    display_name TEXT NOT NULL DEFAULT '',
    avatar_url TEXT
  ) STRICT;
  CREATE TRIGGER IF NOT EXISTS create_account_bot AFTER INSERT ON accounts BEGIN
    INSERT INTO bots (account_id) VALUES (NEW.id);
  END;
  CREATE TABLE IF NOT EXISTS instance (
    id TEXT PRIMARY KEY,
    singleton INTEGER NOT NULL DEFAULT 1 UNIQUE CHECK (singleton = 1),
    admin_id TEXT NOT NULL REFERENCES accounts(id),
    multi_account_enabled INTEGER NOT NULL DEFAULT 0 CHECK (multi_account_enabled IN (0, 1))
  ) STRICT;
  CREATE TABLE IF NOT EXISTS gateway_grants (
    id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id), expires_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    kind TEXT NOT NULL,
    label TEXT,
    created_at INTEGER,
    last_used_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS auth_sessions (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
    revoked_at INTEGER
  ) STRICT;
  CREATE TABLE IF NOT EXISTS refresh_tokens (
    id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL REFERENCES devices(id),
    issued_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL CHECK (expires_at > issued_at),
    used_at INTEGER,
    revoked_at INTEGER
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_refresh_tokens_device ON refresh_tokens(device_id);
`

function migrateIdentitySchema(db: DatabaseSync): void {
  const columns = new Set(
    (db.prepare('PRAGMA table_info(devices)').all() as Array<{ name?: unknown }>)
      .map(row => (typeof row.name === 'string' ? row.name : '')),
  )
  if (!columns.has('label')) db.exec('ALTER TABLE devices ADD COLUMN label TEXT')
  if (!columns.has('created_at')) db.exec('ALTER TABLE devices ADD COLUMN created_at INTEGER')
  if (!columns.has('last_used_at')) db.exec('ALTER TABLE devices ADD COLUMN last_used_at INTEGER')
}

function identityPath(productRoot: string): string {
  return join(productRoot, 'identity', 'identity.sqlite3')
}

function transaction<T>(db: DatabaseSync, operation: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Provision one instance and its passwordless local account, preserving all existing records. */
export function initializeProductIdentity(productRoot: string): string {
  const filename = identityPath(productRoot)
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 })
  // Create the database privately before SQLite opens it, without truncating an existing file.
  closeSync(openSync(filename, 'a', 0o600))
  const db = new DatabaseSync(filename, { timeout: 5000 })
  try {
    return transaction(db, () => {
      db.exec(SCHEMA)
      migrateIdentitySchema(db)
      const current = db.prepare('SELECT admin_id FROM instance WHERE singleton = 1').get()
      if (current) return String(current.admin_id)

      db.prepare(`
        INSERT INTO accounts (id, username, display_name, status)
        VALUES (?, 'admin', 'admin', 'active')
      `).run(DEFAULT_ACCOUNT_ID)
      db.prepare('INSERT INTO instance (id, admin_id) VALUES (?, ?)').run(randomUUID(), DEFAULT_ACCOUNT_ID)
      return DEFAULT_ACCOUNT_ID
    })
  } finally {
    db.close()
  }
}

/**
 * Bind a verified native browser cookie to the local account. The native WebUI
 * has no persistent browser installation ID, so the device lasts for this login.
 * Callers authenticate the cookie before calling. The database stores only its digest.
 */
export function recordLocalWebSession(
  productRoot: string, verifiedCookie: string, issuedAt: number, expiresAt: number,
): boolean {
  const now = Date.now()
  if (!verifiedCookie || !Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt)
    || issuedAt > now || expiresAt <= now || issuedAt >= expiresAt) return false

  const sessionId = createHash('sha256').update(verifiedCookie).digest('hex')
  const db = new DatabaseSync(identityPath(productRoot), { timeout: 5000 })
  try {
    const session = db.prepare(`
      SELECT (s.revoked_at IS NULL AND s.expires_at > ? AND a.status = 'active'
          AND a.id = i.admin_id) AS active
      FROM auth_sessions AS s
      JOIN devices AS d ON d.id = s.device_id
      JOIN accounts AS a ON a.id = d.account_id
      JOIN instance AS i ON i.singleton = 1
      WHERE s.id = ?
    `)
    const existing = session.get(now, sessionId)
    if (existing) return existing.active === 1

    return transaction(db, () => {
      // Two tabs can present the same fresh cookie concurrently.
      const admissionTime = Date.now()
      if (expiresAt <= admissionTime) return false
      const concurrent = session.get(admissionTime, sessionId)
      if (concurrent) return concurrent.active === 1
      const account = db.prepare(`
        SELECT a.id FROM instance AS i JOIN accounts AS a ON a.id = i.admin_id
        WHERE i.singleton = 1 AND a.status = 'active'
      `).get()
      if (typeof account?.id !== 'string') return false
      const deviceId = randomUUID()
      db.prepare("INSERT INTO devices (id, account_id, kind) VALUES (?, ?, 'web')").run(deviceId, account.id)
      db.prepare('INSERT INTO auth_sessions (id, device_id, issued_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(sessionId, deviceId, issuedAt, expiresAt)
      return true
    })
  } finally {
    db.close()
  }
}
