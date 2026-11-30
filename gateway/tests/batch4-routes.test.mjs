import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { readJsonObject } from '../lib/request-body.js'
import { matchAccountRoute } from '../lib/account-routes.js'
import { matchSettingsRoute } from '../lib/settings-routes.js'
import { matchResourceRoute } from '../lib/resource-routes.js'
import { matchWorkRoute } from '../lib/work-routes.js'

function mockReq(contentType, bodyText) {
  const req = Readable.from([Buffer.from(bodyText, 'utf8')])
  req.headers = contentType ? { 'content-type': contentType } : {}
  return req
}

test('readJsonObject rejects non-JSON media type, arrays, and invalid JSON', async () => {
  let failed = null
  const fail = (status, code) => {
    failed = { status, code }
  }
  assert.equal(await readJsonObject(mockReq('text/plain', '{}'), fail, 1024), undefined)
  assert.deepEqual(failed, { status: 415, code: 'unsupported_media_type' })

  failed = null
  assert.equal(await readJsonObject(mockReq('application/json', '[1,2]'), fail, 1024), undefined)
  assert.deepEqual(failed, { status: 400, code: 'invalid_request' })

  failed = null
  const ok = await readJsonObject(mockReq('application/json; charset=utf-8', '{"a":1}'), fail, 1024)
  assert.deepEqual(ok, { a: 1 })
  assert.equal(failed, null)
})

test('domain route matchers resolve expected HTTP methods without TaskRecovery bloat', () => {
  assert.equal(matchAccountRoute('/api/v1/admin/accounts')?.method, 'GET, POST')
  assert.equal(matchAccountRoute('/api/v1/auth/sessions')?.method, 'GET')
  assert.equal(matchSettingsRoute('/api/v1/settings/providers')?.method, 'GET')
  assert.equal(matchSettingsRoute('/api/v1/settings/desktop-control')?.method, 'GET, PUT')
  assert.equal(matchResourceRoute('/api/v1/library/files')?.method, 'GET, DELETE')
  assert.equal(matchResourceRoute('/api/v1/attachments')?.method, 'POST')
  assert.equal(matchWorkRoute('/api/v1/schedules')?.method, 'GET, POST')
  assert.equal(matchWorkRoute('/api/v1/inbox/tasks')?.method, 'GET')
  // Confirm heavy TaskRecovery resume endpoint is intentionally excluded
  assert.equal(matchWorkRoute('/api/v1/inbox/tasks/11111111-1111-1111-1111-111111111111/resume'), undefined)
})
