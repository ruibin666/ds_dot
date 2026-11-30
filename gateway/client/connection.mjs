import { setTimeout as delay } from 'node:timers/promises'

function networkCode(error) {
  if (error.name === 'TimeoutError') return 'timeout'
  const code = error.cause?.code ?? ''
  if (/CERT|TLS|SSL|SELF_SIGNED|ISSUER/.test(code)) return 'tls_error'
  if (['ENOTFOUND', 'EAI_AGAIN'].includes(code)) return 'dns_error'
  return 'network_error'
}

function invalidResponse() {
  return Object.assign(new Error('Unexpected Gateway response'), { apiCode: 'invalid_response' })
}

// A target owns its token, identity baseline and outstanding HTTP requests.
export class GatewayConnection {
  #target
  state = { state: 'disconnected' }

  select(mode, address, expected) {
    const url = new URL(address)
    const loopback = url.protocol === 'http:' && url.hostname === '127.0.0.1'
    if (!['local','remote'].includes(mode) || !(loopback || (mode === 'remote' && url.protocol === 'https:'))
      || url.href !== url.origin + '/') throw new Error('Expected a Gateway origin')
    this.disconnect()
    this.#target = { mode, origin: url.origin, expected: expected && { ...expected } }
    this.state = { state: 'connecting', origin: url.origin }
  }

  disconnect() {
    this.#target?.operation?.abort()
    this.#target = undefined
    this.state = { state: 'disconnected' }
  }

  async #run(action) {
    const t = this.#target
    if (!t || t.blocked) return this.state
    t.operation?.abort()
    const operation = new AbortController()
    t.operation = operation
    const current = () => this.#target === t && t.operation === operation
    let path, status, requestId
    const request = async (route, opts = {}) => {
      path = route
      status = requestId = undefined
      const res = await fetch(t.origin + path, { ...opts, redirect: 'manual',
        signal: AbortSignal.any([operation.signal, AbortSignal.timeout(5000)]) })
      status = res.status
      requestId = res.headers.get('x-request-id')
      if (!res.ok) {
        const body = await res.json().catch(() => null)
        throw Object.assign(new Error('Gateway response'), { http: status, apiCode: body?.error?.code })
      }
      const body = await res.json().catch(() => { throw invalidResponse() })
      if (!current()) throw new Error('Superseded')
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidResponse()
      return body
    }
    try {
      const state = await action(t, request)
      if (current()) this.state = { origin: t.origin, operation: path, status, request_id: requestId, time: new Date().toISOString(), ...state }
    } catch (error) {
      if (!current()) return this.state
      const code = error.apiCode ?? (error.http ? 'http_error' : networkCode(error))
      let state = 'offline'
      if (error.http === 401) { delete t.token; state = 'login_required' }
      else if (error.http === 503) state = 'not_ready'
      else if ([502, 504].includes(error.http)) state = 'offline'
      else if (error.http === 429) state = 'rate_limited'
      else if (error.http || ['invalid_response', 'tls_error'].includes(code)) state = 'connection_error'
      this.state = { state, origin: t.origin, operation: path, status, code, request_id: requestId, time: new Date().toISOString() }
    }
    return this.state
  }

  async #identify(t, request) {
    const { instance_id, account_id, username, display_name = username, avatar_url = null, bot } = await request('/api/v1/me', { headers: { Authorization: 'Bearer '+t.token } })
    if (![instance_id, account_id, username].every(v => typeof v === 'string' && v.length)) throw invalidResponse()
    if (typeof display_name !== 'string' || (avatar_url !== null && typeof avatar_url !== 'string')
      || !bot || typeof bot.id !== 'string' || !bot.id || typeof bot.display_name !== 'string'
      || (bot.avatar_url !== null && typeof bot.avatar_url !== 'string')) throw invalidResponse()
    if (t.expected && (instance_id !== t.expected.instance_id || account_id !== t.expected.account_id)) {
      delete t.token
      t.blocked = true
      return { state: 'identity_changed', instance_id, account_id }
    }
    t.expected = { instance_id, account_id }
    return { state: 'connected', instance_id, account_id, username, display_name, avatar_url, bot: { id: bot.id, display_name: bot.display_name, avatar_url: bot.avatar_url } }
  }

  probe() {
    return this.#run(async (t, request) => {
      if (t.mode === 'local') {
        if ((await request('/health/live')).status !== 'live') throw invalidResponse()
        if ((await request('/health/ready')).status !== 'ready') throw invalidResponse()
      }
      if (!t.token) {
        if (t.mode === 'remote') {
          await request('/api/v1/me')
          // An unauthenticated me must return 401 before we ask for a password.
          throw invalidResponse()
        }
        return { state: 'login_required' }
      }
      return this.#identify(t, request)
    })
  }

  login(credentials) {
    return this.#run(async (t, request) => {
      let result
      if (t.mode === 'local') {
        result = await request('/api/v1/login/local', { method: 'POST', headers: { Authorization: 'Bearer '+credentials.grant } })
      } else {
        result = await request('/api/v1/login/password', { method: 'POST', headers: { 'Content-Type':'application/json' },
          body: JSON.stringify({ username: credentials.username, password: credentials.password }) })
      }
      if (typeof result.access_token !== 'string' || !result.access_token) throw invalidResponse()
      t.token = result.access_token
      return this.#identify(t, request)
    })
  }

  async watch(signal, report) {
    const target = this.#target
    let interval = 500
    while (!signal.aborted && this.#target === target) {
      const snapshot = await this.probe()
      if (signal.aborted || this.#target !== target) return
      report(snapshot)
      if (!['connected','offline','not_ready'].includes(snapshot.state)) return
      interval = snapshot.state === 'connected' ? 1000 : Math.min(8000, interval * 2)
      await delay(interval, undefined, { signal }).catch(e => { if (!signal.aborted) throw e })
    }
  }
}
