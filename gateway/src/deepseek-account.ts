/** DeepSeek official website OAuth PKCE flow and account queries for Gateway. */
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { arch, platform, release } from 'node:os'
import {
  editSharedModels,
  ensureCredentialRecord,
  readCredentialRecord,
  readSharedModels,
  setModelFields,
  clearModelReasoning,
  writeCredentialRecord,
} from '../../dsh-cli/packages/config-editor/lib/shared-models.js'

const ACCOUNT_RECORD_KEY = 'deepseek-account-platform/default'
const DEVICE_RECORD_KEY = 'deepseek-account-platform/device'
const DEFAULT_PLATFORM_ORIGIN = 'https://platform.deepseek.com'
const DEFAULT_ACCOUNT_MODEL = 'deepseek-flash'
const ATTEMPT_TIMEOUT_MS = 10 * 60 * 1000
const REQUEST_TIMEOUT_MS = 20_000

export type SignInPhase =
  | 'initializing'
  | 'waiting-browser'
  | 'exchanging'
  | 'committing'
  | 'succeeded'
  | 'cancelled'
  | 'expired'
  | 'failed'

export type SignInErrorCode = 'no-response' | 'network' | 'protocol' | 'expired' | 'storage'

export type AccountClientMeta = {
  version?: string
  locale?: string
  timezoneOffsetSeconds?: number
}

export type SignInAttemptView = {
  id: string
  phase: SignInPhase
  authorizeUrl?: string
  expiresAt?: number
  errorCode?: SignInErrorCode
}

export type DeepSeekAccountView = {
  status: 'signed-out' | 'credential-stored'
  active: boolean
  activeModel: string
  links: { usageUrl: string; topUpUrl: string }
  attempt: SignInAttemptView | null
}

export type DeepSeekProfile = {
  id: string | null
  name: string | null
  contact: string | null
  avatarUrl: string | null
}

export type DeepSeekWallet = {
  currency: string
  balance: string
}

export type DeepSeekBalance = {
  recharge: DeepSeekWallet[]
  bonus: DeepSeekWallet[]
}

class PlatformAuthError extends Error {
  constructor(readonly code: SignInErrorCode) {
    super(`deepseek_account:${code}`)
  }
}

class AccountUnauthorizedError extends PlatformAuthError {
  constructor() {
    super('expired')
  }
}

type StoredGrant = {
  version: 1
  token: string
  issuer: string
}

type ActiveAttempt = {
  id: string
  state: string
  verifier: string
  redirectUri: string
  authorizeId?: string | undefined
  locale: 'zh_CN' | 'en_US'
  clientHeaders: Record<string, string>
  view: SignInAttemptView
  controller: AbortController
  timer?: ReturnType<typeof setTimeout> | undefined
  initialProfile?: { token: string; value: DeepSeekProfile } | undefined
}

function configuredPlatformOrigin(): string {
  const raw = process.env.DSH_PLATFORM_ORIGIN?.trim() || DEFAULT_PLATFORM_ORIGIN
  const url = new URL(raw)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) {
    throw new PlatformAuthError('protocol')
  }
  return url.origin
}

function normalizeCallbackOrigin(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new PlatformAuthError('protocol')
  }
  const explicitPort = /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):([0-9]+)\/?$/i.exec(raw)?.[1]
  if (
    !explicitPort ||
    Number(explicitPort) === 0 ||
    url.protocol !== 'http:' ||
    !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new PlatformAuthError('protocol')
  }
  return `${url.protocol}//${url.hostname}:${Number(explicitPort)}`
}

function validateBrowserUrl(value: string, origin: string, expectedPath: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new PlatformAuthError('protocol')
  }
  if (url.origin !== origin || url.pathname !== expectedPath || url.username || url.password || url.hash) {
    throw new PlatformAuthError('protocol')
  }
  return url.href
}

function wireLocale(locale?: string): 'zh_CN' | 'en_US' {
  return (locale ?? 'zh-CN').toLowerCase().split(/[-_]/)[0] === 'zh' ? 'zh_CN' : 'en_US'
}

function buildClientHeaders(meta?: AccountClientMeta): Record<string, string> {
  return {
    'x-client-bundle-id': '',
    'x-client-platform': 'web',
    'x-client-version': meta?.version?.trim() || '1.0.0',
    'x-client-locale': wireLocale(meta?.locale),
    'x-client-timezone-offset': String(meta?.timezoneOffsetSeconds ?? -new Date().getTimezoneOffset() * 60),
  }
}

function readStoredGrant(root: string, expectedIssuer: string): StoredGrant | null {
  const value = readCredentialRecord(root, ACCOUNT_RECORD_KEY)
  if (!value || typeof value !== 'object') return null
  const rec = value as { kind?: unknown; payload?: { version?: unknown; token?: unknown; issuer?: unknown } }
  if (rec.kind !== 'grant' || !rec.payload) return null
  if (rec.payload.version !== 1 || typeof rec.payload.token !== 'string' || !rec.payload.token) return null
  if (typeof rec.payload.issuer !== 'string' || rec.payload.issuer !== expectedIssuer) return null
  return { version: 1, token: rec.payload.token, issuer: rec.payload.issuer }
}

async function ensureDeviceId(root: string): Promise<string> {
  return ensureCredentialRecord<string>(root, DEVICE_RECORD_KEY, existing => {
    const id = (existing as { kind?: string; payload?: { id?: string } } | null)?.payload?.id
    if (typeof id === 'string' && id.length > 0) {
      return { write: false, value: id }
    }
    const created = randomUUID()
    return { write: true, record: { kind: 'grant', payload: { id: created } }, value: created }
  })
}

async function platformRequest(url: string, init: RequestInit, signal?: AbortSignal): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout
  let response: Response
  try {
    response = await fetch(url, { ...init, redirect: 'error', signal: combined })
  } catch {
    throw new PlatformAuthError('no-response')
  }
  const hasToken = new Headers(init.headers).has('x-dsh-auth-token')
  if (response.status === 401 && hasToken) {
    await response.body?.cancel().catch(() => undefined)
    throw new AccountUnauthorizedError()
  }
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined)
    throw new PlatformAuthError('network')
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > 65_536) {
    throw new PlatformAuthError('protocol')
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new PlatformAuthError('protocol')
  }
  const obj = parsed as { code?: unknown; data?: { biz_code?: unknown; biz_data?: unknown } }
  if (obj.code === 40003 && hasToken) {
    throw new AccountUnauthorizedError()
  }
  if (obj.code !== 0 || !obj.data || obj.data.biz_code !== 0) {
    throw new PlatformAuthError('protocol')
  }
  return obj.data.biz_data
}

function projectProfile(raw: unknown): DeepSeekProfile | null {
  if (!raw || typeof raw !== 'object') return null
  const u = raw as {
    id?: unknown
    email?: unknown
    mobile?: unknown
    mobile_number?: unknown
    id_profile?: { name?: unknown; picture?: unknown } | null
  }
  const contact =
    (typeof u.mobile === 'string' && u.mobile.trim()) ||
    (typeof u.mobile_number === 'string' && u.mobile_number.trim()) ||
    (typeof u.email === 'string' && u.email.trim()) ||
    null
  const name = typeof u.id_profile?.name === 'string' && u.id_profile.name.trim() ? u.id_profile.name.trim() : null
  const avatarUrl =
    typeof u.id_profile?.picture === 'string' && u.id_profile.picture.trim() ? u.id_profile.picture.trim() : null
  return {
    id: typeof u.id === 'string' && u.id.trim() ? u.id.trim() : null,
    name,
    contact,
    avatarUrl,
  }
}

function sendCallbackErrorHtml(res: ServerResponse, locale: 'zh_CN' | 'en_US') {
  const nonce = randomBytes(16).toString('base64url')
  const message =
    locale === 'zh_CN'
      ? '登录失败，请关闭此标签页并在原应用中重试。'
      : 'Sign-in failed. Close this tab and try again in the app.'
  res.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; frame-ancestors 'none'`,
    'referrer-policy': 'no-referrer',
  })
  res.end(
    `<!doctype html><html lang="${locale === 'zh_CN' ? 'zh-CN' : 'en'}"><meta charset="utf-8"><title>${message}</title>` +
      `<body style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;padding:32px;text-align:center"><p>${message}</p><script nonce="${nonce}">window.close()</script></body></html>`,
  )
}

export class DeepSeekAccountManager {
  private attempt: ActiveAttempt | undefined

  constructor(private readonly root: string) {}

  getState(): DeepSeekAccountView {
    const origin = configuredPlatformOrigin()
    const stored = readStoredGrant(this.root, origin)
    const shared = readSharedModels(this.root)
    const active = shared.provider === 'deepseek-account' && stored !== null
    const attemptView = this.attempt?.view ?? null
    return {
      status: stored ? 'credential-stored' : 'signed-out',
      active,
      activeModel: active ? shared.model : DEFAULT_ACCOUNT_MODEL,
      links: {
        usageUrl: new URL('/usage', origin).href,
        topUpUrl: new URL('/top_up', origin).href,
      },
      attempt: stored === null && attemptView?.phase === 'succeeded' ? null : attemptView,
    }
  }

  async startSignIn(input: { callbackOrigin: string; client?: AccountClientMeta | undefined }): Promise<DeepSeekAccountView> {
    const origin = configuredPlatformOrigin()
    const callbackOrigin = normalizeCallbackOrigin(input.callbackOrigin)
    if (
      this.attempt &&
      ['initializing', 'waiting-browser', 'exchanging', 'committing'].includes(this.attempt.view.phase)
    ) {
      return this.getState()
    }

    const verifier = randomBytes(32).toString('base64url')
    const state = randomBytes(32).toString('base64url')
    const challenge = createHash('sha256').update(verifier).digest('base64url')
    const redirectUri = `${callbackOrigin}/oauth/callback`
    const locale = wireLocale(input.client?.locale)
    const clientHeaders = buildClientHeaders(input.client)

    const attempt: ActiveAttempt = {
      id: randomUUID(),
      state,
      verifier,
      redirectUri,
      locale,
      clientHeaders,
      controller: new AbortController(),
      view: { id: '', phase: 'initializing' },
    }
    attempt.view.id = attempt.id
    this.attempt = attempt

    try {
      const bizData = (await platformRequest(
        `${origin}/auth-api/v0/dsh/auth_init`,
        {
          method: 'POST',
          headers: { ...clientHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            code_challenge: challenge,
            code_challenge_method: 'S256',
            state,
            redirect_uri: redirectUri,
            locale,
            login_source: 'web',
          }),
        },
        attempt.controller.signal,
      )) as { authorize_url?: unknown; authorize_id?: unknown; expires_in?: unknown }

      if (
        typeof bizData?.authorize_url !== 'string' ||
        typeof bizData?.authorize_id !== 'string' ||
        typeof bizData?.expires_in !== 'number' ||
        bizData.expires_in <= 0
      ) {
        throw new PlatformAuthError('protocol')
      }

      const authorizeUrl = validateBrowserUrl(bizData.authorize_url, origin, '/dsh/authorize')
      const ttlMs = Math.min(ATTEMPT_TIMEOUT_MS, Math.max(1000, bizData.expires_in * 1000))
      const expiresAt = Date.now() + ttlMs
      attempt.authorizeId = bizData.authorize_id
      attempt.view = { id: attempt.id, phase: 'waiting-browser', authorizeUrl, expiresAt }
      attempt.timer = setTimeout(() => {
        if (this.attempt !== attempt || attempt.view.phase !== 'waiting-browser') return
        attempt.controller.abort()
        attempt.view = { id: attempt.id, phase: 'expired', errorCode: 'expired' }
      }, ttlMs)
      return this.getState()
    } catch (error) {
      const code: SignInErrorCode = error instanceof PlatformAuthError ? error.code : 'protocol'
      attempt.view = { id: attempt.id, phase: code === 'expired' ? 'expired' : 'failed', errorCode: code }
      return this.getState()
    }
  }

  async handleOAuthCallback(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const attempt = this.attempt
    let url: URL
    try {
      url = new URL(req.url ?? '/', 'http://127.0.0.1')
    } catch {
      res.writeHead(400, { 'cache-control': 'no-store' }).end()
      return
    }
    const receivedCode = url.searchParams.get('code') ?? ''
    const receivedState = url.searchParams.get('state') ?? ''
    if (
      !attempt ||
      req.method !== 'GET' ||
      url.pathname !== '/oauth/callback' ||
      !receivedCode ||
      url.searchParams.getAll('code').length !== 1 ||
      url.searchParams.getAll('state').length !== 1
    ) {
      res.writeHead(400, { 'cache-control': 'no-store' }).end()
      return
    }
    const expectedBuf = Buffer.from(attempt.state)
    const receivedBuf = Buffer.from(receivedState)
    if (expectedBuf.length !== receivedBuf.length || !timingSafeEqual(expectedBuf, receivedBuf)) {
      res.writeHead(400, { 'cache-control': 'no-store' }).end()
      return
    }
    if (attempt.view.phase !== 'waiting-browser' || attempt.controller.signal.aborted) {
      res.writeHead(410, { 'cache-control': 'no-store' }).end()
      return
    }

    const origin = configuredPlatformOrigin()
    attempt.view = { id: attempt.id, phase: 'exchanging' }
    if (attempt.timer) {
      clearTimeout(attempt.timer)
      attempt.timer = undefined
    }

    try {
      const deviceId = await ensureDeviceId(this.root)
      const exchanged = (await platformRequest(
        `${origin}/auth-api/v0/dsh/auth_exchange`,
        {
          method: 'POST',
          headers: { ...attempt.clientHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            code: receivedCode,
            code_verifier: attempt.verifier,
            redirect_uri: attempt.redirectUri,
            device_id: deviceId,
            device_model: `${platform()}-${arch()}`,
            os_version: `${platform()} ${release()}`,
          }),
        },
        attempt.controller.signal,
      )) as { token?: unknown; authorized_url?: unknown; user?: unknown }

      if (
        typeof exchanged?.token !== 'string' ||
        !/^[\x21-\x7e]+$/.test(exchanged.token) ||
        typeof exchanged?.authorized_url !== 'string'
      ) {
        throw new PlatformAuthError('protocol')
      }

      const completionUrl = new URL(validateBrowserUrl(exchanged.authorized_url, origin, '/dsh/authorized'))
      completionUrl.searchParams.set('login_source', 'web')

      const initialProfile = projectProfile(exchanged.user)
      if (initialProfile) {
        attempt.initialProfile = { token: exchanged.token, value: initialProfile }
      }

      attempt.view = { id: attempt.id, phase: 'committing' }
      await writeCredentialRecord(this.root, ACCOUNT_RECORD_KEY, {
        kind: 'grant',
        payload: { version: 1, token: exchanged.token, issuer: origin },
      })

      attempt.view = { id: attempt.id, phase: 'succeeded' }
      res.writeHead(302, { location: completionUrl.href, 'cache-control': 'no-store' }).end()
    } catch (error) {
      const code: SignInErrorCode = error instanceof PlatformAuthError ? error.code : 'protocol'
      attempt.view = { id: attempt.id, phase: code === 'expired' ? 'expired' : 'failed', errorCode: code }
      sendCallbackErrorHtml(res, attempt.locale)
    }
  }

  async cancelSignIn(attemptId?: string): Promise<DeepSeekAccountView> {
    const attempt = this.attempt
    if (attempt && (!attemptId || attempt.id === attemptId) && attempt.view.phase !== 'committing') {
      if (attempt.timer) {
        clearTimeout(attempt.timer)
        attempt.timer = undefined
      }
      attempt.controller.abort()
      attempt.view = { id: attempt.id, phase: 'cancelled' }
      if (attempt.authorizeId) {
        const origin = configuredPlatformOrigin()
        void platformRequest(`${origin}/auth-api/v0/dsh/auth_cancel`, {
          method: 'POST',
          headers: { ...attempt.clientHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({ authorize_id: attempt.authorizeId, code_verifier: attempt.verifier }),
        }).catch(() => undefined)
      }
    }
    return this.getState()
  }

  async signOut(client?: AccountClientMeta): Promise<DeepSeekAccountView> {
    const origin = configuredPlatformOrigin()
    if (this.attempt) {
      await this.cancelSignIn(this.attempt.id)
    }
    const stored = readStoredGrant(this.root, origin)
    if (stored) {
      await writeCredentialRecord(this.root, ACCOUNT_RECORD_KEY, undefined)
      void platformRequest(`${origin}/auth-api/v0/users/logout`, {
        method: 'POST',
        headers: { ...buildClientHeaders(client), 'x-dsh-auth-token': stored.token },
      }).catch(() => undefined)
    }
    this.attempt = undefined
    return this.getState()
  }

  async getProfile(client?: AccountClientMeta): Promise<{ status: 'ready'; value: DeepSeekProfile } | { status: 'failed' } | null> {
    const origin = configuredPlatformOrigin()
    const stored = readStoredGrant(this.root, origin)
    if (!stored) return null
    if (this.attempt?.initialProfile?.token === stored.token) {
      const cached = this.attempt.initialProfile.value
      delete this.attempt.initialProfile
      return { status: 'ready', value: cached }
    }
    try {
      const raw = await platformRequest(`${origin}/auth-api/v0/users/current`, {
        method: 'GET',
        headers: { ...buildClientHeaders(client), 'x-dsh-auth-token': stored.token },
      })
      const projected = projectProfile(raw)
      return projected ? { status: 'ready', value: projected } : { status: 'failed' }
    } catch (error) {
      if (error instanceof AccountUnauthorizedError) {
        await writeCredentialRecord(this.root, ACCOUNT_RECORD_KEY, undefined)
        return null
      }
      return { status: 'failed' }
    }
  }

  async getBalance(client?: AccountClientMeta): Promise<{ status: 'ready'; value: DeepSeekBalance } | { status: 'failed' } | null> {
    const origin = configuredPlatformOrigin()
    const stored = readStoredGrant(this.root, origin)
    if (!stored) return null
    try {
      const raw = (await platformRequest(`${origin}/api/v0/users/get_user_summary`, {
        method: 'GET',
        headers: { ...buildClientHeaders(client), 'x-dsh-auth-token': stored.token },
      })) as { normal_wallets?: unknown; bonus_wallets?: unknown }
      const parseWallets = (list: unknown): DeepSeekWallet[] =>
        Array.isArray(list)
          ? list
              .filter(
                (w): w is { currency: string; balance: string } =>
                  Boolean(w && typeof w === 'object' && typeof (w as { currency?: unknown }).currency === 'string' && typeof (w as { balance?: unknown }).balance === 'string'),
              )
              .map(w => ({ currency: w.currency, balance: w.balance }))
          : []
      return {
        status: 'ready',
        value: {
          recharge: parseWallets(raw?.normal_wallets),
          bonus: parseWallets(raw?.bonus_wallets),
        },
      }
    } catch (error) {
      if (error instanceof AccountUnauthorizedError) {
        await writeCredentialRecord(this.root, ACCOUNT_RECORD_KEY, undefined)
        return null
      }
      return { status: 'failed' }
    }
  }

  async activateModel(model?: string): Promise<DeepSeekAccountView> {
    const origin = configuredPlatformOrigin()
    const stored = readStoredGrant(this.root, origin)
    if (!stored) {
      throw Object.assign(new Error('DeepSeek account not signed in'), { status: 400, code: 'account_not_signed_in' })
    }
    const targetModel = typeof model === 'string' && model.trim() ? model.trim() : DEFAULT_ACCOUNT_MODEL
    await editSharedModels(this.root, doc => {
      clearModelReasoning(doc)
      setModelFields(doc, 'agent-default-model', {
        provider: 'deepseek-account',
        model: targetModel,
      })
    })
    return this.getState()
  }
}

const managers = new Map<string, DeepSeekAccountManager>()

export function getDeepSeekAccountManager(root: string): DeepSeekAccountManager {
  let manager = managers.get(root)
  if (!manager) {
    manager = new DeepSeekAccountManager(root)
    managers.set(root, manager)
  }
  return manager
}

/** Upgrade the retired mobile default; preserve explicitly selected models/providers. */
export async function migrateMobileVisionModel(root: string) {
  if (!process.env.DS_DOT_RUNTIME?.startsWith('android')) return
  const selected = readSharedModels(root)
  if (selected.provider !== 'deepseek-account' || selected.model !== 'deepseek-chat') return
  await editSharedModels(root, document => {
    setModelFields(document, 'agent-default-model', { provider: 'deepseek-account', model: DEFAULT_ACCOUNT_MODEL })
  })
}
