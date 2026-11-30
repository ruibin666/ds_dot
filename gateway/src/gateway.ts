import { QueueHealth } from './queue-health.ts'
import type { ModelCompletion, CompletionRequest } from '../../dsh-cli/packages/personal-agent/lib/models/complete.js'
import { monitorXfceIdle } from '../../dsh-cli/packages/xfce-control/lib/lifecycle.js'
import { ScheduleError } from '../../calendar/lib/index.js'
import { readAccountPermissionConfig, writeAccountPermissionConfig } from '../../core/lib/index.js'
import { botMemory } from '../../memory/lib/index.js'
import { randomBytes, randomUUID, createHash, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { openIdentity, revokeDeviceSessions } from './identity.ts'
import { DatabaseSync } from 'node:sqlite'
import { once } from 'node:events'
import { join } from 'node:path'
import { EventInbox, InboxError } from './event-inbox.ts'
import { BotQueue } from './queue.ts'
import { hashPassword, verifyPassword, readCredentials } from './password.ts'
import { readJsonBody } from './request-body.ts'
import { historyQuery, historyPage, type HistoryReader } from './history.ts'
import { admittedAttachments, AttachmentError, messageInput, type AttachmentService } from './attachments.ts'
import { Submissions, submissionPath } from './submissions.ts'
import { handleEventStream, readAccountProactive, readDotAvatarBinary, readDotProfile, readTypingSnapshot, uploadDotAvatar, writeAccountProactive, writeDotProfile } from './realtime.ts'
import { askLlmMemoryUpdate, synthesizeLlmSummary } from '../../dsh-cli/packages/personal-agent/lib/memory/generation.js'
import { completePluginOAuthCallback, listPlugins, startPluginOAuth, updatePlugin, verifyPlugin } from './plugins.ts'
import { readPluginIconSvg } from './plugin-icons.ts'
import { AdminAccountError } from './account-service.ts'
import { matchAccountRoute } from './account-routes.ts'
import { matchSettingsRoute } from './settings-routes.ts'
import { getDeepSeekAccountManager, migrateMobileVisionModel } from './deepseek-account.ts'
import { matchResourceRoute } from './resource-routes.ts'
import { matchWorkRoute, type TraceReader } from './work-routes.ts'
import { readGatewayCapabilities } from './capabilities.ts'

const chatPath = '/api/v1/chat/messages'
const capabilitiesPath = '/api/v1/capabilities'
const chatReactionsPath = '/api/v1/chat/reactions'
const typingPath = '/api/v1/chat/typing'
const eventsStreamPath = '/api/v1/events/stream'
const authRefreshPath = '/api/v1/auth/refresh'
const profilePath = '/api/v1/profile'
const profileAvatarPath = '/api/v1/profile/avatar'
const botProfilePattern = /^\/api\/v1\/bots\/([a-zA-Z0-9_-]+)\/profile$/
const botAvatarPattern = /^\/api\/v1\/bots\/([a-zA-Z0-9_-]+)\/avatar$/
const accountProactivePath = '/api/v1/account/proactive'
const accountPermissionPath = '/api/v1/account/permission'
const memoryPath = '/api/v1/memory'
const memoryEntriesPath = '/api/v1/memory/entries'
const memoryEntryPattern = /^\/api\/v1\/memory\/entries\/([a-zA-Z0-9_-]+)$/
const memoryRebuildPath = '/api/v1/memory/summary/rebuild'
const memoryAskPath = '/api/v1/memory/ask'
const trackingPath = '/api/v1/tracking'
const trackingItemPattern = /^\/api\/v1\/tracking\/([a-f0-9-]{36})$/
const approvalsPath = '/api/v1/approvals'
const approvalDecisionPattern = /^\/api\/v1\/approvals\/([a-f0-9-]{36})\/decision$/
const pluginsPath = '/api/v1/plugins'
const pluginItemPattern = /^\/api\/v1\/plugins\/([a-zA-Z0-9_-]+)$/
const pluginIconPattern = /^\/api\/v1\/plugins\/([a-zA-Z0-9_-]+)\/icon$/
const pluginVerifyPattern = /^\/api\/v1\/plugins\/([a-zA-Z0-9_-]+)\/verify$/
const pluginOAuthStartPattern = /^\/api\/v1\/plugins\/([a-zA-Z0-9_-]+)\/oauth\/start$/
const pluginOAuthCallbackPattern = /^\/api\/v1\/plugins\/([a-zA-Z0-9_-]+)\/oauth\/callback$/
const localRoutes = new Map([
  [chatPath, 'GET, POST'],
  ['/api/v1/onboarding/greeting', 'POST'],
  [chatReactionsPath, 'POST'],
  [typingPath, 'GET'],
  [eventsStreamPath, 'GET'],
  [profilePath, 'GET, PUT'],
  [profileAvatarPath, 'POST'],
  [accountProactivePath, 'GET, PUT'],
  [accountPermissionPath, 'GET, PUT'],
  [memoryPath, 'GET, PUT'],
  [memoryEntriesPath, 'POST'],
  [memoryRebuildPath, 'POST'],
  [memoryAskPath, 'POST'],
  [trackingPath, 'GET, POST'],
  [approvalsPath, 'GET'],
  [pluginsPath, 'GET'],
  ['/health/live', 'GET'],
  ['/health/ready', 'GET'],
  ['/api/v1/login/local', 'POST'],
  [authRefreshPath, 'POST'],
  ['/api/v1/me', 'GET'],
  [capabilitiesPath, 'GET'],
  ['/oauth/callback', 'GET'],
])

const proxyRoutes = new Map([
  [chatPath, 'GET, POST'],
  ['/api/v1/onboarding/greeting', 'POST'],
  [chatReactionsPath, 'POST'],
  [typingPath, 'GET'],
  [eventsStreamPath, 'GET'],
  [profilePath, 'GET, PUT'],
  [profileAvatarPath, 'POST'],
  [accountProactivePath, 'GET, PUT'],
  [accountPermissionPath, 'GET, PUT'],
  [memoryPath, 'GET, PUT'],
  [memoryEntriesPath, 'POST'],
  [memoryRebuildPath, 'POST'],
  [memoryAskPath, 'POST'],
  [trackingPath, 'GET, POST'],
  [approvalsPath, 'GET'],
  [pluginsPath, 'GET'],
  ['/health/live', 'GET'],
  ['/api/v1/login/password', 'POST'],
  [authRefreshPath, 'POST'],
  ['/api/v1/me', 'GET'],
  [capabilitiesPath, 'GET'],
  ['/oauth/callback', 'GET'],
])

const defaultAccount = `SELECT i.id AS instance_id, a.id AS account_id, a.username
  FROM instance i JOIN accounts a ON a.id=i.admin_id WHERE i.singleton=1 AND a.status='active'`
const digest = (value: string) => createHash('sha256').update(value).digest('hex')
const secret = () => randomBytes(32).toString('base64url')

function tokenEquals(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function discoveryFilePath(root: string): string {
  return join(root, 'runtime', 'gateway.json')
}

function writeGatewayDiscovery(
  root: string,
  info: { port: number; proxy_port?: number; proxy_host?: string; pid: number; local_token: string; started_at: string },
): void {
  const dir = join(root, 'runtime')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const target = discoveryFilePath(root)
  const tmp = `${target}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 })
  renameSync(tmp, target)
}

function removeGatewayDiscoveryIfOwned(root: string, pid: number): void {
  const target = discoveryFilePath(root)
  try {
    const raw = JSON.parse(readFileSync(target, 'utf8')) as { pid?: unknown }
    if (raw?.pid === pid) rmSync(target, { force: true })
  } catch {
    // Ignore missing or concurrently replaced discovery file
  }
}

function errorDetails(error: unknown) {
  const e = error as { code?: string; errcode?: number } | null
  // Log machine codes only. Error messages can include SQL, paths or request data.
  const code = typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(e.code) ? e.code : 'UNKNOWN'
  const sqlite_code = e?.errcode
  const reason = typeof sqlite_code === 'number' ? storageErrors.get(sqlite_code & 0xff) : undefined
  return { code, sqlite_code, reason }
}

// SQLite extended result codes carry the primary result code in the low byte.
const storageErrors = new Map([
  [3, 'SQLITE_PERM'], [5, 'SQLITE_BUSY'], [6, 'SQLITE_LOCKED'], [8, 'SQLITE_READONLY'],
  [10, 'SQLITE_IOERR'], [11, 'SQLITE_CORRUPT'], [13, 'SQLITE_FULL'], [14, 'SQLITE_CANTOPEN'],
  [23, 'SQLITE_AUTH'], [26, 'SQLITE_NOTADB'],
])

export function reportGatewayCliFailure(error: unknown, operation: 'startup' | 'login', port: number) {
  const details = errorDetails(error)
  const failedPort = (error as NodeJS.ErrnoException & { port?: number })?.port ?? port
  const message = details.code === 'EADDRINUSE'
    ? `address already in use at 127.0.0.1:${failedPort}`
    : details.code === 'PASSWORD_REQUIRED' ? 'Run ds-dot account set-password before enabling the proxy' : `Gateway ${operation} failed`
  console.error(JSON.stringify({ event: 'gateway.' + operation + '_failed', message, ...details }))
}

/** Only a client with local filesystem access can issue a bootstrap credential. */
export function issueLocalGrant(root: string): string {
  using db = openIdentity(root)
  const account = db.prepare(defaultAccount).get()
  if (typeof account?.account_id !== 'string') throw new Error('Default account unavailable')
  const token = secret()
  const now = Date.now()
  db.prepare('DELETE FROM gateway_grants WHERE expires_at <= ?').run(now)
  db.prepare('INSERT INTO gateway_grants VALUES (?, ?, ?)').run(digest(token), account.account_id, now + 60_000)
  return token
}

export async function setDefaultPassword(root: string, password: string) {
  const hash = await hashPassword(password)
  using db = openIdentity(root)
  const updated = db.prepare(`UPDATE accounts SET password_hash=? WHERE id IN (SELECT account_id FROM (${defaultAccount}))`).run(hash)
  if (!updated.changes) throw new Error('Default account unavailable')
}

const ACCESS_TOKEN_TTL_SECONDS = 7200
const REFRESH_TOKEN_TTL_SECONDS = 2592000

function issueSession(db: DatabaseSync, accountId: string, kind: 'gateway' | 'gateway-password', deviceLabel?: string) {
  const now = Date.now()
  const accessToken = secret()
  const refreshToken = secret()
  const device = randomUUID()
  const label = deviceLabel?.trim().slice(0, 120) || null
  db.prepare('INSERT INTO devices (id, account_id, kind, label, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(device, accountId, kind, label, now, now)
  db.prepare('INSERT INTO auth_sessions (id, device_id, issued_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(digest(accessToken), device, now, now + ACCESS_TOKEN_TTL_SECONDS * 1000)
  db.prepare('INSERT INTO refresh_tokens (id, device_id, issued_at, expires_at) VALUES (?, ?, ?, ?)')
    .run(digest(refreshToken), device, now, now + REFRESH_TOKEN_TTL_SECONDS * 1000)
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_expires_in: REFRESH_TOKEN_TTL_SECONDS,
    device_id: device,
  }
}

const passwordAccount = `SELECT a.id, a.password_hash FROM accounts a JOIN instance i ON i.singleton=1
  WHERE a.status='active' AND (i.multi_account_enabled=1 OR a.id=i.admin_id) AND a.username=?`

async function passwordLogin(db: DatabaseSync, username: string, password: string, deviceLabel?: string) {
  const account = db.prepare(passwordAccount).get(username)
  if (!await verifyPassword(password, account?.password_hash) || !account) return
  db.exec('BEGIN IMMEDIATE')
  try {
    const current = db.prepare(passwordAccount).get(username)
    const session = current?.id === account.id && current?.password_hash === account.password_hash
      ? issueSession(db, String(account.id), 'gateway-password', deviceLabel) : undefined
    db.exec('COMMIT')
    return session
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function refreshSession(db: DatabaseSync, refreshToken: string, proxy: boolean) {
  const expectedKind = proxy ? 'gateway-password' : 'gateway'
  const tokenHash = digest(refreshToken)
  db.exec('BEGIN IMMEDIATE')
  try {
    const now = Date.now()
    const row = db.prepare(`
      SELECT r.id, r.device_id, r.expires_at, r.used_at, r.revoked_at,
        d.kind, d.account_id, a.status, i.admin_id, i.multi_account_enabled
      FROM refresh_tokens r
      JOIN devices d ON d.id = r.device_id
      JOIN accounts a ON a.id = d.account_id
      JOIN instance i ON i.singleton = 1
      WHERE r.id = ?
    `).get(tokenHash) as Record<string, unknown> | undefined
    if (!row || row.kind !== expectedKind) {
      db.exec('ROLLBACK')
      return { ok: false as const, code: 'unauthenticated' }
    }
    const deviceId = String(row.device_id)
    if (row.used_at !== null) {
      revokeDeviceSessions(db, deviceId, now)
      db.exec('COMMIT')
      return { ok: false as const, code: 'token_reused' }
    }
    if (row.revoked_at !== null || Number(row.expires_at) <= now || row.status !== 'active') {
      db.exec('ROLLBACK')
      return { ok: false as const, code: 'unauthenticated' }
    }
    if (proxy && Number(row.multi_account_enabled) !== 1 && row.account_id !== row.admin_id) {
      db.exec('ROLLBACK')
      return { ok: false as const, code: 'unauthenticated' }
    }
    const nextAccessToken = secret()
    const nextRefreshToken = secret()
    db.prepare('UPDATE refresh_tokens SET used_at = ? WHERE id = ?').run(now, tokenHash)
    db.prepare('UPDATE auth_sessions SET revoked_at = COALESCE(revoked_at, ?) WHERE device_id = ?').run(now, deviceId)
    db.prepare('INSERT INTO auth_sessions (id, device_id, issued_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(digest(nextAccessToken), deviceId, now, now + ACCESS_TOKEN_TTL_SECONDS * 1000)
    db.prepare('INSERT INTO refresh_tokens (id, device_id, issued_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(digest(nextRefreshToken), deviceId, now, now + REFRESH_TOKEN_TTL_SECONDS * 1000)
    db.prepare('UPDATE devices SET last_used_at = ? WHERE id = ?').run(now, deviceId)
    db.exec('COMMIT')
    return {
      ok: true as const,
      session: {
        access_token: nextAccessToken,
        refresh_token: nextRefreshToken,
        token_type: 'Bearer',
        expires_in: ACCESS_TOKEN_TTL_SECONDS,
        refresh_expires_in: REFRESH_TOKEN_TTL_SECONDS,
        device_id: deviceId,
      },
    }
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function exchangeGrant(db: DatabaseSync, token: string) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const now = Date.now()
    const grant = db.prepare(`DELETE FROM gateway_grants WHERE id=? AND expires_at>?
      AND account_id IN (SELECT account_id FROM (${defaultAccount})) RETURNING account_id`).get(digest(token), now)
    if (!grant) {
      db.exec('ROLLBACK')
      return undefined
    }
    const session = issueSession(db, String(grant.account_id), 'gateway')
    db.exec('COMMIT')
    return session
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function resolveCurrentAccount(db: DatabaseSync, token: string, proxy: boolean) {
  return db.prepare(`
    SELECT i.id AS instance_id, a.id AS account_id, a.username, a.display_name, a.avatar_url,
      CASE WHEN a.id = i.admin_id THEN 'admin' ELSE 'member' END AS role,
      d.id AS device_id,
      b.id AS bot_id, b.display_name AS bot_name, b.avatar_url AS bot_avatar
    FROM auth_sessions s
    JOIN devices d ON d.id = s.device_id AND d.kind = ?
    JOIN accounts a ON a.id = d.account_id AND a.status = 'active'
    JOIN bots b ON b.account_id = a.id
    JOIN instance i ON i.singleton = 1
    WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ?
  `).get(proxy ? 'gateway-password' : 'gateway', digest(token), Date.now())
}

function resolveDefaultLocalAccount(db: DatabaseSync) {
  return db.prepare(`
    SELECT i.id AS instance_id, a.id AS account_id, a.username, a.display_name, a.avatar_url,
      'admin' AS role,
      NULL AS device_id,
      b.id AS bot_id, b.display_name AS bot_name, b.avatar_url AS bot_avatar
    FROM instance i
    JOIN accounts a ON a.id = i.admin_id AND a.status = 'active'
    JOIN bots b ON b.account_id = a.id
    WHERE i.singleton = 1
  `).get()
}

function createGatewayListener(root: string, routes: ReadonlyMap<string, string>, isInitialized: () => boolean, readHistory: HistoryReader, attachments: AttachmentService, submissions: Submissions, queue: BotQueue,traceReader?:TraceReader, localToken?: string, completeModel?: ModelCompletion, queueHealth?: QueueHealth) {
  const loginBuckets = new Map<string, { failures: number; pending: number; windowEnd: number }>()
  const bucketFor = (key: string) => {
    const now = Date.now()
    for (const [id, bucket] of loginBuckets) if (bucket.windowEnd <= now && bucket.pending === 0) loginBuckets.delete(id)
    let bucket = loginBuckets.get(key)
    if (!bucket) {
      bucket = { failures: 0, pending: 0, windowEnd: now + 60_000 }
      loginBuckets.set(key, bucket)
    }
    return bucket
  }
  return createServer(async (req, res) => {
    const requestId = randomUUID()
    function reply(status: number, body: unknown) {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-request-id': requestId })
      res.end(JSON.stringify(body))
    }
    const fail = (status: number, code: string) => reply(status, { error: { code }, request_id: requestId })
    const path = req.url?.split('?', 1)[0] ?? ''
    try {
      const accountRoute = matchAccountRoute(path)
      const settingsRoute = matchSettingsRoute(path)
      const resourceRoute = matchResourceRoute(path)
      const workRoute = matchWorkRoute(path)
      const receipt = submissionPath.exec(path)
      const botProfileId = botProfilePattern.exec(path)?.[1]
      const botAvatarId = botAvatarPattern.exec(path)?.[1]
      const trackingId = trackingItemPattern.exec(path)?.[1]
      const memoryEntryId = memoryEntryPattern.exec(path)?.[1]
      const pluginId = pluginItemPattern.exec(path)?.[1]
      const pluginIconId = pluginIconPattern.exec(path)?.[1]
      const pluginVerifyId = pluginVerifyPattern.exec(path)?.[1]
      const pluginOAuthStartId = pluginOAuthStartPattern.exec(path)?.[1]
      const pluginOAuthCallbackId = pluginOAuthCallbackPattern.exec(path)?.[1]
      const approvalDecisionId = approvalDecisionPattern.exec(path)?.[1]
      const method =
        accountRoute?.method ??
        settingsRoute?.method ??
        resourceRoute?.method ??
        workRoute?.method ??
        (approvalDecisionId || pluginVerifyId || pluginOAuthStartId
          ? 'POST'
          : pluginIconId || pluginOAuthCallbackId || receipt
            ? 'GET'
            : botProfileId
              ? 'GET, PUT'
              : botAvatarId
                ? 'GET, POST'
                : pluginId
                  ? 'PUT'
                  : memoryEntryId
                    ? 'PATCH, DELETE'
                    : trackingId
                      ? 'GET, PATCH, DELETE'
                      : routes.get(path))
      if (!method) return fail(404, 'not_found')
      if (!method.split(', ').includes(req.method ?? '')) {
        res.setHeader('Allow', method)
        return fail(405, 'method_not_allowed')
      }
      if (path === '/health/live') return reply(200, { status: 'live' })
      if (!isInitialized()) return fail(503, 'not_ready')
      if (path === '/oauth/callback' && routes === localRoutes) {
        await getDeepSeekAccountManager(root).handleOAuthCallback(req, res)
        return
      }
      if (pluginOAuthCallbackId) {
        const params = new URLSearchParams(req.url?.slice(path.length))
        const code = params.get('code') ?? ''
        const state = params.get('state') ?? ''
        const outcome =
          code && state
            ? await completePluginOAuthCallback(pluginOAuthCallbackId, code, state)
            : { ok: false, title: '授权未完成', detail: '未收到授权码，请返回应用重试。' }
        const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!)
        const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${escapeHtml(outcome.title)}</title><style>body{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif;display:grid;place-items:center;min-height:100vh;margin:0;background:#f5f5f7;color:#1d1d1f}.card{max-width:420px;padding:28px 32px;border-radius:16px;background:#fff;box-shadow:0 8px 30px rgba(0,0,0,.08);text-align:center}h1{margin:0 0 10px;font-size:18px}p{margin:0;font-size:14px;line-height:1.6;color:#6e6e73}</style></head><body><div class="card"><h1>${escapeHtml(outcome.title)}</h1><p>${escapeHtml(outcome.detail)}</p></div></body></html>`
        res.writeHead(outcome.ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'" })
        res.end(html)
        return
      }
      if (path === '/api/v1/login/password') {
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const credentials = await readCredentials(req)
        if (!credentials) return fail(400, 'invalid_request')
        const bucket = bucketFor(`password:${req.socket.remoteAddress}:${credentials.username}`)
        if (bucket.failures + bucket.pending >= 5) return fail(429, 'rate_limited')
        bucket.pending++
        try {
          using db = openIdentity(root)
          const login = await passwordLogin(db, credentials.username, credentials.password, credentials.deviceLabel)
          if (login) return reply(200, login)
          bucket.failures++
          return fail(401, 'unauthenticated')
        } finally { bucket.pending-- }
      }
      if (path === authRefreshPath) {
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const body = await readJsonBody(req, 4096) as { refresh_token?: unknown } | null
        const refreshToken = typeof body?.refresh_token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(body.refresh_token)
          ? body.refresh_token : ''
        if (!refreshToken) return fail(400, 'invalid_request')
        const bucket = bucketFor(`refresh:${req.socket.remoteAddress}`)
        if (bucket.failures + bucket.pending >= 20) return fail(429, 'rate_limited')
        bucket.pending++
        try {
          using db = openIdentity(root)
          const refreshed = refreshSession(db, refreshToken, routes === proxyRoutes)
          if (refreshed.ok) return reply(200, refreshed.session)
          bucket.failures++
          return fail(401, refreshed.code)
        } finally { bucket.pending-- }
      }
      let me
      let authToken = ''
      let authIsLocalToken = false
      {
        using db = openIdentity(root)
        if (path === '/health/ready') {
          if (db.prepare(defaultAccount).get()) {
            const health = queueHealth?.snapshot()
            return reply(health?.ready === false ? 503 : 200, { status: health?.ready === false ? 'not_ready' : 'ready', queue: health })
          }
          console.error(JSON.stringify({ event: 'gateway.identity_unavailable', request_id: requestId, path, code: 'NO_ACTIVE_DEFAULT_ACCOUNT' }))
          return fail(503, 'not_ready')
        }
        const token = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(req.headers.authorization ?? '')?.[1]
        if (!token) return fail(401, 'unauthenticated')
        const isLocalToken = routes === localRoutes && typeof localToken === 'string' && tokenEquals(token, localToken)
        authToken = token
        authIsLocalToken = isLocalToken
        if (path === '/api/v1/login/local') {
          if (isLocalToken) {
            const acc = db.prepare(defaultAccount).get()
            const login = typeof acc?.account_id === 'string' ? issueSession(db, acc.account_id, 'gateway') : undefined
            return login ? reply(200, login) : fail(401, 'unauthenticated')
          }
          const login = exchangeGrant(db, token)
          return login ? reply(200, login) : fail(401, 'unauthenticated')
        }
        me = isLocalToken ? resolveDefaultLocalAccount(db) : resolveCurrentAccount(db, token, routes === proxyRoutes)
      }
      if (!me) return fail(401, 'unauthenticated')
      const account = String(me.account_id)
      const botId = String(me.bot_id)
      const isAdmin = me.role === 'admin'
      const currentDeviceId = typeof me.device_id === 'string' ? me.device_id : null
      if (accountRoute) {
        await accountRoute.handle({ root, req, account, currentDeviceId, isAdmin, reply, fail })
        return
      }
      if (path === eventsStreamPath) {
        const isStreamAuthorized = () => {
          using db = openIdentity(root)
          const active = authIsLocalToken
            ? resolveDefaultLocalAccount(db)
            : resolveCurrentAccount(db, authToken, routes === proxyRoutes)
          return active?.account_id === account && active?.bot_id === botId
        }
        handleEventStream(req, res, root, account, botId, isStreamAuthorized)
        return
      }
      if (path === typingPath) {
        return reply(200, readTypingSnapshot(root, account, botId))
      }
      if (path === capabilitiesPath) {
        return reply(200, readGatewayCapabilities(queue.workerMode))
      }
      if (settingsRoute) {
        await settingsRoute.handle({ root, req, isAdmin, isLocalListener: routes === localRoutes, reply, fail })
        return
      }
      if (resourceRoute) {
        await resourceRoute.handle({ root, req, res, account, botId, readHistory, attachments, requestId, reply, fail })
        return
      }
      if (workRoute) {
        await workRoute.handle({ root, req, account, botId, queue, traceReader, reply, fail })
        return
      }
      if (path === profilePath || botProfileId) {
        if (botProfileId && botProfileId !== botId) return fail(403, 'forbidden')
        if (req.method === 'GET') return reply(200, readDotProfile(root, account, botId))
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const body = await readJsonBody(req, 16384)
        return reply(200, writeDotProfile(root, account, botId, body))
      }
      if (path === profileAvatarPath || botAvatarId) {
        if (botAvatarId && botAvatarId !== botId) return fail(403, 'forbidden')
        if (req.method === 'GET') {
          const avatar = readDotAvatarBinary(root, account, botId)
          if (!avatar) return fail(404, 'not_found')
          res.writeHead(200, { 'Content-Type': avatar.mediaType, 'Content-Length': avatar.bytes.length, 'Cache-Control': 'no-store', 'X-Request-Id': requestId })
          res.end(avatar.bytes)
          return
        }
        const mediaType = String(req.headers['content-type'] ?? '')
        const chunks: Buffer[] = []
        let total = 0
        for await (const chunk of req) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += buf.length
          if (total > 2 * 1024 * 1024) return fail(413, 'payload_too_large')
          chunks.push(buf)
        }
        return reply(200, uploadDotAvatar(root, account, botId, mediaType, Buffer.concat(chunks)))
      }
      if (path === approvalsPath || approvalDecisionId) {
        const accountDirectory = join(root, 'accounts', account)
        using inbox = new EventInbox({ accountDirectory, botDirectory: join(accountDirectory, 'bots', botId) })
        if (approvalDecisionId) {
          if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
          const body = (await readJsonBody(req, 8192)) as Record<string, unknown>
          const decision = body?.decision
          if (decision !== 'approved' && decision !== 'denied') return fail(400, 'invalid_request')
          const note = typeof body.note === 'string' ? body.note : undefined
          const resolved = inbox.approvals.resolve(approvalDecisionId, decision, note)
          if (resolved) queue.wake(botId)
          return resolved ? reply(200, resolved) : fail(404, 'not_found')
        }
        const status = (new URLSearchParams(req.url?.slice(path.length)).get('status') ?? 'pending') as 'pending' | 'approved' | 'denied' | 'expired' | 'all'
        return reply(200, { items: inbox.approvals.list(status) })
      }
      if (path === accountProactivePath) {
        if (req.method === 'GET') return reply(200, readAccountProactive(root, account))
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const body = await readJsonBody(req, 16384)
        return reply(200, writeAccountProactive(root, account, body))
      }
      if (path === accountPermissionPath) {
        const accountDirectory = join(root, 'accounts', account)
        if (req.method === 'GET') return reply(200, readAccountPermissionConfig(accountDirectory))
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const body = await readJsonBody(req, 4096)
        if (!isAdmin && ['auto', 'danger-full-access'].includes(String((body as { mode?: unknown })?.mode))) return fail(403, 'permission_ceiling')
        try {
          return reply(200, writeAccountPermissionConfig(accountDirectory, body))
        } catch (err) {
          const e = err as { status?: number; code?: string }
          return fail(e.status ?? 400, e.code ?? 'invalid_request')
        }
      }
      if (path === memoryPath || path === memoryEntriesPath || path === memoryRebuildPath || path === memoryAskPath || memoryEntryId) {
        const accountDirectory = join(root, 'accounts', account)
        const summaryLimit = Number(process.env.DS_DOT_BOT_MEMORY_LIMIT ?? 2200)
        const mem = botMemory(accountDirectory, botId, summaryLimit)
        const complete = (request: CompletionRequest) => {
          if (!completeModel) throw new Error('model_not_configured')
          return completeModel({ root, account, bot: botId }, request)
        }
        if (path === memoryPath) {
          if (req.method === 'GET') return reply(200, mem.read())
          if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
          const body = (await readJsonBody(req, 65536)) as { content?: unknown }
          if (typeof body?.content !== 'string') return fail(400, 'invalid_request')
          try {
            return reply(200, mem.set(body.content, `ui:${randomUUID()}`))
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'invalid_memory_edit'
            return fail(400, msg)
          }
        }
        if (path === memoryEntriesPath) {
          if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
          const body = (await readJsonBody(req, 16384)) as { text?: unknown; pinned?: unknown; client_operation_id?: unknown }
          if (typeof body?.text !== 'string') return fail(400, 'invalid_request')
          if (
            body.client_operation_id !== undefined &&
            (typeof body.client_operation_id !== 'string' ||
              !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(body.client_operation_id))
          ) {
            return fail(400, 'invalid_request')
          }
          try {
            const operation =
              typeof body.client_operation_id === 'string'
                ? `ui:client:${body.client_operation_id}`
                : `ui:${randomUUID()}`
            mem.addEntry({ text: body.text, pinned: Boolean(body.pinned), source: 'user' }, operation)
            return reply(201, mem.read())
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'invalid_memory_entry'
            return fail(400, msg)
          }
        }
        if (memoryEntryId) {
          if (req.method === 'DELETE') {
            try {
              return reply(200, mem.deleteEntry(memoryEntryId, `ui:${randomUUID()}`))
            } catch (err) {
              const msg = err instanceof Error ? err.message : 'invalid_memory_entry'
              return fail(msg === 'memory_entry_not_found' ? 404 : 400, msg)
            }
          }
          if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
          const body = (await readJsonBody(req, 16384)) as { text?: unknown; pinned?: unknown }
          const patch: { text?: string; pinned?: boolean } = {}
          if (typeof body?.text === 'string') patch.text = body.text
          if (typeof body?.pinned === 'boolean') patch.pinned = body.pinned
          try {
            return reply(200, mem.updateEntry(memoryEntryId, patch, `ui:${randomUUID()}`))
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'invalid_memory_entry'
            return fail(msg === 'memory_entry_not_found' ? 404 : 400, msg)
          }
        }
        if (path === memoryRebuildPath) {
          try {
            const current = mem.read()
            const llmSummary = await synthesizeLlmSummary({
              complete,
              entries: current.entries,
              summaryLimit,
            })
            return reply(200, mem.rebuildSummary(`ui:${randomUUID()}`, llmSummary, current.revision))
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'invalid_memory_edit'
            return fail(msg === 'version_conflict' ? 409 : 400, msg)
          }
        }
        if (path === memoryAskPath) {
          if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
          const body = (await readJsonBody(req, 16384)) as { instruction?: unknown }
          const instruction = typeof body?.instruction === 'string' ? body.instruction.trim() : ''
          if (!instruction || Array.from(instruction).length > 1000) return fail(400, 'invalid_request')
          try {
            const current = mem.read()
            const result = await askLlmMemoryUpdate({
              complete,
              instruction,
              entries: current.entries,
              currentSummary: current.content,
              summaryLimit,
            })
            const updated =
              result.operations.length > 0 || (result.summary !== undefined && result.summary !== current.content)
                ? mem.applyBatch(result.operations, result.summary, `llm:${randomUUID()}`, current.revision)
                : current
            return reply(200, { ...updated, reply: result.reply })
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'model_service_error'
            return fail(msg === 'version_conflict' ? 409 : msg === 'model_not_configured' ? 503 : 502, msg)
          }
        }
      }
      if (path === pluginsPath || pluginId || pluginIconId || pluginVerifyId || pluginOAuthStartId) {
        if (path === pluginsPath) {
          return reply(200, { items: listPlugins(root, account) })
        }
        if (pluginIconId) {
          const svg = readPluginIconSvg(root, account, pluginIconId)
          if (!svg) return fail(404, 'not_found')
          res.writeHead(200, {
            'Content-Type': 'image/svg+xml; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Request-Id': requestId,
          })
          res.end(svg)
          return
        }
        if (pluginVerifyId) {
          const result = await verifyPlugin(root, account, pluginVerifyId)
          return reply(result.ok ? 200 : 400, result)
        }
        if (pluginOAuthStartId) {
          try {
            const origin = routes === proxyRoutes
              ? process.env.DS_DOT_PUBLIC_ORIGIN
              : `http://127.0.0.1:${req.socket.localPort}`
            if (!origin || !/^https?:\/\//.test(origin)) return fail(400, 'oauth_origin_not_configured')
            const result = startPluginOAuth(root, account, pluginOAuthStartId, origin)
            return reply(200, result)
          } catch (err) {
            const msg = err instanceof Error ? err.message : 'oauth_unavailable'
            return fail(400, msg)
          }
        }
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const body = (await readJsonBody(req, 32768)) as {
          installed?: unknown
          enabled?: unknown
          config?: unknown
          clearSecrets?: unknown
        }
        const patch: { installed?: boolean; enabled?: boolean; config?: Record<string, string>; clearSecrets?: string[] } = {}
        if (typeof body?.installed === 'boolean') patch.installed = body.installed
        if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled
        if (body?.config && typeof body.config === 'object' && !Array.isArray(body.config)) {
          patch.config = body.config as Record<string, string>
        }
        if (Array.isArray(body?.clearSecrets)) patch.clearSecrets = body.clearSecrets.filter((key): key is string => typeof key === 'string')
        const updated = updatePlugin(root, account, pluginId!, patch)
        return updated ? reply(200, { item: updated }) : fail(404, 'not_found')
      }
      if (path === trackingPath || trackingId) {
        const accountDirectory = join(root, 'accounts', account)
        using inbox = new EventInbox({ accountDirectory, botDirectory: join(accountDirectory, 'bots', botId) })
        if (trackingId) {
          if (req.method === 'GET') {
            const item = inbox.tracking.get(trackingId)
            return item ? reply(200, item) : fail(404, 'not_found')
          }
          if (req.method === 'DELETE') {
            const deleted = inbox.tracking.delete(trackingId)
            return deleted ? reply(200, { id: trackingId, deleted: true }) : fail(404, 'not_found')
          }
          if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
          const body = await readJsonBody(req, 16384)
          const updated = inbox.tracking.update(trackingId, body as Record<string, unknown>)
          return updated ? reply(200, updated) : fail(404, 'not_found')
        }
        if (req.method === 'GET') {
          const status = new URLSearchParams(req.url?.slice(path.length)).get('status') ?? 'all'
          return reply(200, { items: inbox.tracking.list(status as 'all' | 'active' | 'paused' | 'resolved') })
        }
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const body = await readJsonBody(req, 16384)
        return reply(201, inbox.tracking.create(body as Parameters<typeof inbox.tracking.create>[0]))
      }
      const format=req.headers['x-ds-dot-format']
      if ((receipt || path===chatPath) && format!==undefined && format!=='grouped') return fail(400,'invalid_request')
      const grouped=format==='grouped'
      if (receipt) {
        const found = await submissions.lookup(readHistory, root, account, String(me.bot_id), receipt[1]!, grouped)
        return found ? reply(200, found) : fail(404, 'submission_not_found')
      }
      if (path === chatPath && req.method === 'GET') {
        const query = historyQuery(new URLSearchParams(req.url?.slice(path.length)))
        if (!query) return fail(400, 'invalid_request')
        try {
          const snapshot = await readHistory(root, String(me.account_id), String(me.bot_id))
          const page = historyPage(snapshot, String(me.instance_id), String(me.account_id), String(me.bot_id), query,grouped)
          if (!page) return fail(400, 'invalid_cursor')
          try {
            const acctDir = join(root, 'accounts', String(me.account_id))
            using inbox = new EventInbox({ accountDirectory: acctDir, botDirectory: join(acctDir, 'bots', String(me.bot_id)) })
            const reactionsByMsg = inbox.reactionsMap()
            if (reactionsByMsg.size > 0) {
              for (const msg of page.messages as Array<Record<string, unknown>>) {
                const topReactions = reactionsByMsg.get(String(msg.message_id))
                if (topReactions?.length) msg.reactions = topReactions
                const group = msg.output_group as { items?: Array<Record<string, unknown>> } | undefined
                if (group?.items) {
                  for (const item of group.items) {
                    const itemReactions = reactionsByMsg.get(String(item.message_id))
                    if (itemReactions?.length) item.reactions = itemReactions
                  }
                }
              }
            }
          } catch {
            // Non-fatal: reactions unavailable
          }
          return reply(200, page)
        } catch (error) {
          console.error(JSON.stringify({ event: 'gateway.history_unavailable', request_id: requestId, ...errorDetails(error) }))
          return fail(409, 'conversation_unavailable')
        }
      }
      if (path === '/api/v1/chat/reactions') {
        if (req.method !== 'POST') return fail(405, 'method_not_allowed')
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const body = (await readJsonBody(req, 4096)) as Record<string, unknown> | null
        const messageId = typeof body?.message_id === 'string' ? body.message_id.trim() : ''
        const emoji = typeof body?.emoji === 'string' ? body.emoji.trim() : ''
        const sender = body?.sender === 'bot' ? 'bot' : 'user'
        if (!messageId || messageId.length > 200 || !emoji || emoji.length > 32) {
          return fail(400, 'invalid_request')
        }
        const acctDir = join(root, 'accounts', account)
        using inbox = new EventInbox({ accountDirectory: acctDir, botDirectory: join(acctDir, 'bots', String(me.bot_id)) })
        const reactions = inbox.toggleReaction(messageId, emoji, sender)
        return reply(200, { message_id: messageId, reactions })
      }
      if (path === '/api/v1/onboarding/greeting') {
        const bot = String(me.bot_id)
        let attempt = 0
        let id = 'onboarding-greeting-0'
        for (;;) {
          const prior = await submissions.lookup(readHistory, root, account, bot, id, true)
          if (prior?.state !== 'failed') break
          id = 'onboarding-greeting-' + (++attempt)
        }
        queue.accept(bot, id, {text: 'The user has completed setup. Introduce yourself briefly using your configured name, warmly invite their first request. Do not claim any task or permission is already completed. Return one natural short greeting, at most 160 characters.', ids: [], tagged: false, onboarding: true}, 'gateway')
        queue.wake(bot)
        return reply(202, {client_message_id: id})
      }
      if (path === chatPath) {
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return fail(415, 'unsupported_media_type')
        const message = messageInput(await readJsonBody(req, 65536))
        if (!message) return fail(400, 'invalid_request')
        const files = await admittedAttachments(attachments,root,account,message.ids)
        const bot = String(me.bot_id)
        const asynchronous = String(req.headers.prefer ?? '').split(',').some(p => p.trim().toLowerCase() === 'respond-async')
        if (asynchronous && !message.key) return fail(400, 'client_message_id_required')
        const id = message.key ?? randomUUID()
        const admission = queue.accept(bot,id,{text:message.text, ids:message.ids, ...(files.length ? {attachments:files} : {}), ...(message.quote ? {quote:message.quote} : {}), tagged:!!message.key},'gateway')
        if (!admission.matches) return fail(409,'message_id_conflict')
        if (!admission.inserted) {
          const prior = await submissions.lookup(readHistory, root, account, bot, id, grouped)
          if (prior?.result) return reply(200, prior.result)
          if (prior?.state === 'failed') return fail(prior.error_code === 'conversation_unavailable' ? 409 : 502, String(prior.error_code))
          if (!asynchronous || !prior || prior.state === 'unconfirmed') return fail(409,'result_unconfirmed')
        }
        queue.wake(bot)
        if (asynchronous) {
          res.setHeader('Preference-Applied','respond-async')
          res.setHeader('Location','/api/v1/chat/submissions/'+id)
          return reply(202,{client_message_id:id,sequence:admission.sequence})
        }
        const outcome = await queue.wait(bot,id)
        if (outcome.result) {
          if (grouped) {
            const found=await submissions.lookup(readHistory,root,account,bot,id,true)
            return reply(200,found?.result ?? outcome.result)
          }
          return reply(200,outcome.result)
        }
        return fail(['result_unconfirmed','conversation_unavailable'].includes(outcome.error ?? '') ? 409 : 502,outcome.error ?? 'chat_failed')
      }
      const { bot_id, bot_name, bot_avatar, device_id: _deviceId, ...profile } = me
      return reply(200, { ...profile, bot: { id: bot_id, display_name: bot_name, avatar_url: bot_avatar } })
    } catch (error) {
      if (res.headersSent || res.destroyed) {
        res.destroy()
        return
      }
      if (error instanceof ScheduleError || error instanceof InboxError || error instanceof AttachmentError || error instanceof AdminAccountError) return fail(error.status, error.code)
      const details = errorDetails(error)
      const { reason } = details
      const event = reason ? 'gateway.identity_unavailable' : 'gateway.internal_error'
      console.error(JSON.stringify({ event, request_id: requestId, path, ...details }))
      return reason ? fail(503, 'not_ready') : fail(500, 'internal_error')
    }
  })
}

export async function startGateway(workers: import('../../runtime/lib/worker.js').RunWorkers, root: string, port: number, initializeProductState: (root: string) => Promise<unknown>, readHistory: HistoryReader, attachments: AttachmentService, proxyPort?: number,traceReader?:TraceReader, proxyHost = '127.0.0.1', completeModel?: ModelCompletion) {
  await migrateMobileVisionModel(root)
  let initialized = false
  const submissions = new Submissions()
  const queue = new BotQueue(root,workers)
  const queueHealth = new QueueHealth()
  const localToken = secret()
  const listeners = [
    { server: createGatewayListener(root, localRoutes, () => initialized, readHistory, attachments, submissions, queue,traceReader, localToken, completeModel, queueHealth), port, host: '127.0.0.1', name: 'gateway' },
  ]
  if (proxyPort !== undefined) {
    listeners.push({ server: createGatewayListener(root, proxyRoutes, () => initialized, readHistory, attachments, submissions, queue,traceReader, undefined, completeModel, queueHealth), port: proxyPort, host: proxyHost, name: 'gateway proxy' })
  }
  const cleanups: (() => void)[] = []
  try {
    for (const listener of listeners) {
      listener.server.listen(listener.port, listener.host)
      await once(listener.server, 'listening')
    }
    await initializeProductState(root)
    if (proxyPort !== undefined) {
      using db = openIdentity(root)
      if (!db.prepare(`SELECT 1 FROM accounts WHERE password_hash IS NOT NULL AND id IN (SELECT account_id FROM (${defaultAccount}))`).get()) {
        throw Object.assign(new Error('Set the default account password first'), { code: 'PASSWORD_REQUIRED' })
      }
    }
    const scan = () => {
      queueHealth.scan(() => queue.tick())
    }
    scan()
    const timer = setInterval(scan, 500)
    timer.unref()
    cleanups.push(() => clearInterval(timer))
    const stopDesktopIdle = monitorXfceIdle(root)
    listeners[0]!.server.once('close', stopDesktopIdle)
    cleanups.push(stopDesktopIdle)
    initialized = true
    const localAddress = listeners[0]?.server.address()
    const proxyAddress = listeners[1]?.server.address()
    if (localAddress && typeof localAddress === 'object') {
      const actualProxyPort = proxyAddress && typeof proxyAddress === 'object' ? proxyAddress.port : undefined
      writeGatewayDiscovery(root, {
        port: localAddress.port,
        ...(actualProxyPort !== undefined ? { proxy_port: actualProxyPort, proxy_host: proxyHost } : {}),
        pid: process.pid,
        local_token: localToken,
        started_at: new Date().toISOString(),
      })
      const cleanup = () => removeGatewayDiscoveryIfOwned(root, process.pid)
      process.once('exit', cleanup)
      const stop = () => { cleanup(); process.exit(0) }
      process.once('SIGINT', stop)
      process.once('SIGTERM', stop)
      cleanups.push(() => {
        cleanup()
        process.off('exit', cleanup)
        process.off('SIGINT', stop)
        process.off('SIGTERM', stop)
      })
    }
    for (const { server, host, name } of listeners) {
      const address = server.address()
      if (address && typeof address === 'object') console.log(`ds-dot ${name}: http://${host}:${address.port}`)
    }
    if (proxyPort !== undefined && proxyHost !== '127.0.0.1' && proxyHost !== '::1' && proxyHost !== 'localhost') {
      console.error(JSON.stringify({
        event: 'gateway.proxy_exposed',
        message: `Gateway proxy listening on non-loopback host ${proxyHost}; terminate TLS or restrict access via VPN/firewall.`,
      }))
    }
    return {
      async close() {
        initialized = false
        for (const cleanup of cleanups.splice(0)) cleanup()
        await Promise.all(listeners.map(({server}) => new Promise<void>((resolve, reject) => {
          if (!server.listening) return resolve()
          server.close(error => error ? reject(error) : resolve())
          server.closeAllConnections()
        })))
      },
    }
  } catch (error) {
    for (const cleanup of cleanups.splice(0)) cleanup()
    for (const { server } of listeners) {
      if (server.listening) {
        server.close()
        server.closeAllConnections()
      }
    }
    throw error
  }
}
