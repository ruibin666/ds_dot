import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initializeProductIdentity, recordLocalWebSession } from '../src/product-identity.ts'

describe('product identity initialization', () => {
  let root: string
  let filename: string
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'ds-dot-identity-'))
    filename = join(root, 'identity', 'identity.sqlite3')
  })
  afterEach(() => { rmSync(root, { recursive: true, force: true }) })

  it('seeds one private instance with a local account, and preserves edits on restart', () => {
    expect(initializeProductIdentity(root)).toBe('default')
    if (process.platform !== 'win32') expect(statSync(filename).mode & 0o777).toBe(0o600)
    using db = new DatabaseSync(filename)
    const instance = db.prepare('SELECT id, admin_id, multi_account_enabled FROM instance').get()
    expect(instance).toMatchObject({ admin_id: 'default', multi_account_enabled: 0 })
    expect(db.prepare('SELECT id, username, password_hash, status FROM accounts').all()).toEqual([
      { id: 'default', username: 'admin', password_hash: null, status: 'active' },
    ])
    expect(db.prepare('SELECT id FROM auth_sessions').all()).toEqual([])
    db.exec("UPDATE accounts SET username = 'renamed'; UPDATE instance SET multi_account_enabled = 1")
    expect(initializeProductIdentity(root)).toBe('default')
    expect(db.prepare('SELECT id, multi_account_enabled FROM instance').get()).toMatchObject({
      id: instance!.id, multi_account_enabled: 1,
    })
    expect(db.prepare('SELECT username FROM accounts').all()).toEqual([{ username: 'renamed' }])
  })

  it('provisions one stable unnamed Bot per account and omits account descriptions', () => {
    initializeProductIdentity(root)
    using db = new DatabaseSync(filename)
    expect(db.prepare('PRAGMA table_info(accounts)').all().map(c => c.name)).not.toContain('description')
    const read = db.prepare('SELECT id,account_id,display_name,avatar_url FROM bots')
    const bot = read.get()
    expect(bot).toMatchObject({account_id: 'default', display_name: '', avatar_url: null})
    expect(() => db.exec("INSERT INTO bots (account_id) VALUES ('default')")).toThrow()
    initializeProductIdentity(root)
    expect(read.all()).toEqual([bot])
  })

  it('binds a verified cookie only once and respects expiry, revocation and account status', () => {
    initializeProductIdentity(root)
    using db = new DatabaseSync(filename)
    const issued = Date.now() - 1000
    const expiry = issued + 60_000
    expect(recordLocalWebSession(root, 'expired', issued, Date.now() - 1)).toBe(false)
    expect(recordLocalWebSession(root, 'browser-cookie', issued, expiry)).toBe(true)
    expect(recordLocalWebSession(root, 'browser-cookie', issued, expiry)).toBe(true)
    expect(db.prepare('SELECT account_id FROM devices').all()).toEqual([{ account_id: 'default' }])
    const sessions = db.prepare('SELECT id FROM auth_sessions').all()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]!.id).toMatch(/^[a-f0-9]{64}$/)
    db.prepare('UPDATE auth_sessions SET revoked_at = ?').run(Date.now())
    expect(recordLocalWebSession(root, 'browser-cookie', issued, expiry)).toBe(false)
    db.exec("UPDATE accounts SET status = 'disabled'")
    expect(recordLocalWebSession(root, 'new-cookie', issued, expiry)).toBe(false)
    expect(db.prepare('SELECT count(*) AS n FROM devices').get()).toEqual({ n: 1 })
  })
})
