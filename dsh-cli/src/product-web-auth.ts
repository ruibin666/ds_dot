import type { Context } from '@deepseek-ai/cordis'
import type { HostConnectionHandle } from '@deepseek-ai/dsh-client-connection'
import type { IncomingHttpHeaders } from 'node:http'
import { recordLocalWebSession } from './product-identity.ts'

/**
 * The native browser can carry cookies for several DSH ports. Ask Connection
 * to authenticate each candidate in isolation before using its signed dates.
 * API operator peers created by /connect are separate from browser logins.
 */
function browserCredential(connection: HostConnectionHandle, headers: IncomingHttpHeaders) {
  for (const part of headers.cookie?.split(';') ?? []) {
    const cookie = part.trim()
    if (!cookie.startsWith('dsh-auth-')) continue
    const admission = connection.admit({ headers: { ...headers, cookie } })
    if (!('peer' in admission) || admission.peer.id !== connection.browserPeer.id) continue

    const value = cookie.slice(cookie.indexOf('=') + 1)
    const [version, payload] = value.split('.')
    if (version !== 'v1' || !payload) throw new Error('Unsupported authenticated DSH browser cookie')
    const { issuedAt, expiresAt } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'))
    if (!Number.isSafeInteger(issuedAt) || !Number.isSafeInteger(expiresAt)) {
      throw new Error('Missing timestamps in authenticated DSH browser cookie')
    }
    return { value, issuedAt: Number(issuedAt), expiresAt: Number(expiresAt) }
  }
  return undefined
}

/** Bind the native WebUI's authenticated browser requests to the product account. */
export function installProductWebAuth(ctx: Context, root: string): void {
  ctx.inject(['connection', 'webServer'], scope => {
    scope.on('connection/request', async (req, res, next) => {
      const credential = browserCredential(scope.connection, req.headers)
      if (credential && !recordLocalWebSession(root, credential.value, credential.issuedAt, credential.expiresAt)) {
        res.writeHead(401, { 'cache-control': 'no-store' })
        res.end('unauthorized')
        return
      }
      await next()
    })
  })
}
