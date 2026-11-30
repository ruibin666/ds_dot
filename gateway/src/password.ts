import { argon2, randomBytes, timingSafeEqual } from 'node:crypto'
import { readJsonBody } from './request-body.ts'
import type { IncomingMessage } from 'node:http'

// The CLI's shared Node 22 typings predate the runtime's native Argon2 API.
declare module 'node:crypto' {
  function argon2(algorithm: 'argon2id', options: { message: string; nonce: Buffer; memory: number; passes: number; parallelism: number; tagLength: number },
    callback: (error: Error | null, result: Buffer) => void): void
}

const prefix = '$argon2id$v=19$m=19456,t=2,p=1$'
function derive(password: string, nonce: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    argon2('argon2id', { message: password, nonce, memory: 19456, passes: 2, parallelism: 1, tagLength: 32 },
      (error, key) => error ? reject(error) : resolve(key))
  })
}

export async function hashPassword(password: string) {
  if (!password || Buffer.byteLength(password) > 1024) throw new Error('Password must be 1–1024 bytes')
  const salt = randomBytes(16)
  const key = await derive(password, salt)
  return prefix + salt.toString('base64').replace(/=+$/, '') + '$' + key.toString('base64').replace(/=+$/, '')
}

export async function verifyPassword(password: string, stored: unknown) {
  const parts = typeof stored === 'string' && stored.startsWith(prefix)
    ? /^([A-Za-z0-9+/]{22})\$([A-Za-z0-9+/]{43})$/.exec(stored.slice(prefix.length)) : null
  // Perform the same KDF work when the account or verifier is missing.
  const key = await derive(password, parts ? Buffer.from(parts[1]!, 'base64') : Buffer.alloc(16))
  return !!parts && timingSafeEqual(key, Buffer.from(parts[2]!, 'base64'))
}

export async function readCredentials(req: IncomingMessage) {
  const value = await readJsonBody(req, 8192)
  if (value && typeof value === 'object' && 'username' in value && 'password' in value
    && typeof value.username === 'string' && typeof value.password === 'string'
    && value.username && value.password && Buffer.byteLength(value.password) <= 1024) {
    const rawLabel = 'device_label' in value && typeof value.device_label === 'string' ? value.device_label.trim() : ''
    const deviceLabel = rawLabel ? rawLabel.slice(0, 120) : undefined
    return { username: value.username, password: value.password, ...(deviceLabel ? { deviceLabel } : {}) }
  }
}
