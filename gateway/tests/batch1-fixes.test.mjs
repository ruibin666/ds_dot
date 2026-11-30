import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { readWorkspaceFile, deleteWorkspaceFile, listLibraryFiles } from '../lib/library-files.js'
import { revokeAccountSessions, revokeDeviceSessions } from '../lib/identity.js'
import { MultiTabBrowserPool } from '../../dsh-cli/packages/browser-control/lib/tools.js'

test('library-files rejects symlink escape on read, delete, and scan while allowing regular workspace files', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ag-batch1-lib-'))
  try {
    const workspace = join(root, 'accounts', 'alice', 'workspaces', 'default-workspace')
    const outside = join(root, 'outside')
    mkdirSync(workspace, { recursive: true })
    mkdirSync(outside, { recursive: true })

    const normal = join(workspace, 'note.txt')
    const secret = join(outside, 'secret.txt')
    writeFileSync(normal, 'hello')
    writeFileSync(secret, 'top-secret')
    symlinkSync(outside, join(workspace, 'linked-dir'))
    symlinkSync(secret, join(workspace, 'linked-file.txt'))

    // Regular file works
    const found = readWorkspaceFile(root, 'alice', 'note.txt')
    assert.ok(found)
    assert.equal(await new Response(found.stream).text(), 'hello')

    // Symlinked directory & file are rejected
    assert.equal(readWorkspaceFile(root, 'alice', 'linked-dir/secret.txt'), null)
    assert.equal(readWorkspaceFile(root, 'alice', 'linked-file.txt'), null)
    assert.equal(deleteWorkspaceFile(root, 'alice', 'linked-dir/secret.txt'), false)
    assert.equal(deleteWorkspaceFile(root, 'alice', 'linked-file.txt'), false)
    assert.equal(existsSync(secret), true)

    // Scan skips symlinks and returns only regular file
    const items = await listLibraryFiles(root, 'alice', 'bot1', async () => ({ sessionId: null, messages: [] }))
    assert.deepEqual(items.map(i => i.relative_path), ['note.txt'])

    // Delete regular file succeeds
    assert.equal(deleteWorkspaceFile(root, 'alice', 'note.txt'), true)
    assert.equal(existsSync(normal), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('identity revocation works atomically standalone and inside an outer transaction', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE devices (id TEXT PRIMARY KEY, account_id TEXT NOT NULL);
    CREATE TABLE auth_sessions (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, revoked_at INTEGER);
    CREATE TABLE refresh_tokens (id TEXT PRIMARY KEY, device_id TEXT NOT NULL, revoked_at INTEGER);
    INSERT INTO devices VALUES ('dev-1', 'acc-1'), ('dev-2', 'acc-1');
    INSERT INTO auth_sessions VALUES ('s-1', 'dev-1', NULL), ('s-2', 'dev-2', NULL);
    INSERT INTO refresh_tokens VALUES ('r-1', 'dev-1', NULL), ('r-2', 'dev-2', NULL);
  `)
  revokeDeviceSessions(db, 'dev-1', 1000)
  assert.equal(db.prepare('SELECT revoked_at FROM auth_sessions WHERE id=?').get('s-1').revoked_at, 1000)
  assert.equal(db.prepare('SELECT revoked_at FROM refresh_tokens WHERE id=?').get('r-1').revoked_at, 1000)
  assert.equal(db.prepare('SELECT revoked_at FROM auth_sessions WHERE id=?').get('s-2').revoked_at, null)

  db.exec('BEGIN IMMEDIATE')
  revokeAccountSessions(db, 'acc-1', 2000)
  db.exec('COMMIT')
  assert.equal(db.prepare('SELECT revoked_at FROM auth_sessions WHERE id=?').get('s-2').revoked_at, 2000)
  assert.equal(db.prepare('SELECT revoked_at FROM refresh_tokens WHERE id=?').get('r-2').revoked_at, 2000)
  db.close()
})

test('MultiTabBrowserPool dispose is idempotent and blocks opening tabs after disposal', async () => {
  const pool = new MultiTabBrowserPool({ forceHeadless: true })
  await pool.dispose()
  await pool.dispose()
  await assert.rejects(
    () => pool.openTab('https://example.com'),
    /Browser Run has ended/,
  )
})
