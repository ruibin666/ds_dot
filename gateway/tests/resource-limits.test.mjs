import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, truncateSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listLibraryFiles, LibraryLimitError } from '../lib/library-files.js'
import { matchResourceRoute } from '../lib/resource-routes.js'

const history = async () => ({ sessionId: null, messages: [] })
test('library traversal rejects excessive depth instead of silently returning an incomplete listing', async t => {
  const root = mkdtempSync(join(tmpdir(), 'library-limit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'accounts/alice/workspaces/default-workspace')
  mkdirSync(join(base, ...Array(34).fill('d')), { recursive: true })
  await assert.rejects(listLibraryFiles(root, 'alice', 'bot', history), LibraryLimitError)
})

test('document preview rejects oversized input before parsing and isolates malformed input', async t => {
  const root = mkdtempSync(join(tmpdir(), 'document-limit-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const base = join(root, 'accounts/alice/workspaces/default-workspace')
  mkdirSync(base, { recursive: true })
  writeFileSync(join(base, 'large.docx'), '')
  truncateSync(join(base, 'large.docx'), 8 * 1024 * 1024 + 1)
  writeFileSync(join(base, 'invalid.docx'), 'not a document')
  const route = matchResourceRoute('/api/v1/library/files/text')
  for (const [name, expected] of [['large.docx', [413, 'document_too_large']], ['invalid.docx', [422, 'document_unreadable']]]) {
    let result
    await route.handle({ root, account: 'alice', botId: 'bot', readHistory: history,
      req: { url: '/api/v1/library/files/text?source=workspace&path=' + name },
      fail: (status, code) => { result = [status, code] },
      reply: () => assert.fail('invalid document must not succeed') })
    assert.deepEqual(result, expected)
  }
})
