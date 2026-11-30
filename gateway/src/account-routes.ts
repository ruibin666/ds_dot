import { randomUUID } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import {
  readAccountUserProfile,
  readMultiTenantPolicy,
  writeAccountUserProfile,
  writeMultiTenantPolicy,
} from '../../core/lib/index.js'
import { accountMemory } from '../../memory/lib/index.js'
import {
  createAdminAccount,
  listAdminAccounts,
  listAdminAccountSessions,
  resetAdminAccountPassword,
  revokeAdminAccountSession,
  updateAdminAccount,
} from './account-service.ts'
import { openIdentity, revokeDeviceSessions } from './identity.ts'
import { readJsonObject } from './request-body.ts'

const authLogoutPath = '/api/v1/auth/logout'
const authSessionsPath = '/api/v1/auth/sessions'
const authSessionItemPattern = /^\/api\/v1\/auth\/sessions\/([a-f0-9-]{36})$/
const accountUserProfilePath = '/api/v1/account/profile'
const accountUserMemoryPath = '/api/v1/account/memory'
const accountUserMemoryItemPattern = /^\/api\/v1\/account\/memory\/(entry-[a-f0-9]{32})$/
const multiTenantPolicyPath = '/api/v1/settings/multi-tenant'
const adminAccountsPath = '/api/v1/admin/accounts'
const adminAccountItemPattern = /^\/api\/v1\/admin\/accounts\/([a-zA-Z0-9_-]+)$/
const adminAccountPasswordPattern = /^\/api\/v1\/admin\/accounts\/([a-zA-Z0-9_-]+)\/password$/
const adminAccountSessionsPattern = /^\/api\/v1\/admin\/accounts\/([a-zA-Z0-9_-]+)\/sessions$/
const adminAccountSessionItemPattern = /^\/api\/v1\/admin\/accounts\/([a-zA-Z0-9_-]+)\/sessions\/(all|[a-f0-9-]{36})$/

export type AccountRouteContext = {
  root: string
  req: IncomingMessage
  account: string
  currentDeviceId: string | null
  isAdmin: boolean
  reply: (status: number, body: unknown) => void
  fail: (status: number, code: string) => void
}

/** Account endpoints share the listener's method checks, identity, and errors. */
export function matchAccountRoute(path: string) {
  const authSessionId = authSessionItemPattern.exec(path)?.[1]
  const accountMemoryEntryId = accountUserMemoryItemPattern.exec(path)?.[1]
  const adminAccountId = adminAccountItemPattern.exec(path)?.[1]
  const adminAccountPasswordId = adminAccountPasswordPattern.exec(path)?.[1]
  const adminAccountSessionsId = adminAccountSessionsPattern.exec(path)?.[1]
  const adminAccountSessionMatch = adminAccountSessionItemPattern.exec(path)
  const method =
    path === authLogoutPath || adminAccountPasswordId
      ? 'POST'
      : path === authSessionsPath || adminAccountSessionsId
        ? 'GET'
        : authSessionId || adminAccountSessionMatch || accountMemoryEntryId
          ? 'DELETE'
          : adminAccountId
            ? 'PATCH'
            : path === adminAccountsPath || path === accountUserMemoryPath
              ? 'GET, POST'
              : path === multiTenantPolicyPath || path === accountUserProfilePath
                ? 'GET, PUT'
                : undefined
  if (!method) return undefined
  return {
    method,
    async handle({ root, req, account, currentDeviceId, isAdmin, reply, fail }: AccountRouteContext) {
      if (path === authLogoutPath) {
        if (currentDeviceId) {
          using db = openIdentity(root)
          revokeDeviceSessions(db, currentDeviceId)
        }
        return reply(200, { logged_out: true })
      }
      if (path === authSessionsPath) {
        const { items } = listAdminAccountSessions(root, account)
        return reply(200, {
          items: items.map(item => ({ ...item, current: item.device_id === currentDeviceId })),
        })
      }
      if (authSessionId) {
        using db = openIdentity(root)
        const owned = db.prepare('SELECT id FROM devices WHERE id = ? AND account_id = ?').get(authSessionId, account)
        if (!owned) return fail(404, 'not_found')
        revokeDeviceSessions(db, authSessionId)
        return reply(200, { device_id: authSessionId, revoked: true })
      }
      if (path === accountUserProfilePath) {
        const accountDirectory = join(root, 'accounts', account)
        if (req.method === 'PUT') {
          const body = await readJsonObject(req, fail, 3 * 1024 * 1024)
          if (!body) return
          using db = openIdentity(root)
          if (body.avatarUrl === null) {
            db.prepare('UPDATE accounts SET avatar_url = NULL WHERE id = ?').run(account)
          } else if (
            typeof body.avatarUrl === 'string' &&
            /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(body.avatarUrl) &&
            body.avatarUrl.length <= 2_800_000
          ) {
            db.prepare('UPDATE accounts SET avatar_url = ? WHERE id = ?').run(
              body.avatarUrl,
              account,
            )
          }
          writeAccountUserProfile(accountDirectory, body)
        }
        using db = openIdentity(root)
        const row = db
          .prepare('SELECT username, display_name, avatar_url FROM accounts WHERE id = ?')
          .get(account) as
          | { username?: string; display_name?: string; avatar_url?: string | null }
          | undefined
        const prefs = readAccountUserProfile(accountDirectory)
        const memCount = accountMemory(accountDirectory).listAll().length
        return reply(200, {
          username: row?.username ?? '',
          displayName: row?.display_name ?? '',
          avatarUrl: row?.avatar_url ?? null,
          ...prefs,
          userMemoryCount: memCount,
        })
      }
      if (path === accountUserMemoryPath) {
        const global = accountMemory(join(root, 'accounts', account))
        if (req.method === 'GET') {
          return reply(200, { items: global.listAll() })
        }
        const body = await readJsonObject(req, fail, 16384)
        if (!body || typeof body.text !== 'string' || !body.text.trim()) {
          return fail(400, 'invalid_request')
        }
        const text = body.text.trim().slice(0, 1000)
        const rawTitle = typeof body.title === 'string' ? body.title.trim() : ''
        const title = (rawTitle || text.split(/\r?\n/)[0] || '个人记忆').slice(0, 80)
        const topic =
          typeof body.topic === 'string' && body.topic.trim()
            ? body.topic.trim().slice(0, 40)
            : '个人偏好'
        const opId = randomUUID()
        global.update(
          { action: 'add', title, topics: [topic], text },
          `ui:${opId}`,
          { event_id: `user-ui:${opId}`, bot: 'user', quote: text },
        )
        return reply(200, { items: global.listAll() })
      }
      if (accountMemoryEntryId) {
        const global = accountMemory(join(root, 'accounts', account))
        try {
          const cur = global.read(accountMemoryEntryId)
          if ('revision' in cur && !('status' in cur)) {
            const opId = randomUUID()
            global.update(
              { action: 'remove', id: accountMemoryEntryId, revision: cur.revision },
              `ui-del:${opId}`,
              { event_id: `user-ui-del:${opId}`, bot: 'user', quote: 'removed by user' },
            )
          }
        } catch {
          return fail(404, 'not_found')
        }
        return reply(200, { items: global.listAll() })
      }
      if (!isAdmin) return fail(403, 'forbidden')
      if (path === multiTenantPolicyPath) {
        if (req.method === 'GET') return reply(200, readMultiTenantPolicy(root))
        const body = await readJsonObject(req, fail, 8192)
        if (!body) return
        return reply(200, writeMultiTenantPolicy(root, body))
      }
      if (path === adminAccountsPath) {
        if (req.method === 'GET') return reply(200, listAdminAccounts(root))
        const body = await readJsonObject(req, fail, 8192)
        if (!body) return
        return reply(
          201,
          await createAdminAccount(root, {
            username: body.username,
            display_name: body.display_name,
            password: body.password,
          }),
        )
      }
      if (adminAccountId) {
        const body = await readJsonObject(req, fail, 8192)
        if (!body) return
        return reply(
          200,
          updateAdminAccount(root, adminAccountId, {
            status: body.status,
            display_name: body.display_name,
          }),
        )
      }
      if (adminAccountPasswordId) {
        const body = await readJsonObject(req, fail, 8192)
        if (!body) return
        return reply(200, await resetAdminAccountPassword(root, adminAccountPasswordId, body.password))
      }
      if (adminAccountSessionsId) {
        return reply(200, listAdminAccountSessions(root, adminAccountSessionsId))
      }
      if (adminAccountSessionMatch) {
        return reply(200, revokeAdminAccountSession(root, adminAccountSessionMatch[1]!, adminAccountSessionMatch[2]!))
      }
    },
  }
}
