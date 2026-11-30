import { createInterface } from 'node:readline/promises'
import { Writable } from 'node:stream'

export async function readNewPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of process.stdin) {
      size += chunk.length
      if (size > 1026) throw new Error('Password too long')
      chunks.push(chunk)
    }
    const password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '')
    if (/[\r\n]/.test(password)) throw new Error('Expected one password line')
    return password
  }
  const silent = new Writable({ write(_chunk, _encoding, done) { done() } })
  const rl = createInterface({ input: process.stdin, output: silent, terminal: true })
  const abort = new AbortController()
  rl.once('SIGINT', () => abort.abort())
  rl.once('close', () => abort.abort())
  try {
    process.stderr.write('New password: ')
    const password = await rl.question('', { signal: abort.signal })
    process.stderr.write('\nConfirm password: ')
    if (await rl.question('', { signal: abort.signal }) !== password) throw new Error('Passwords do not match')
    return password
  } finally { rl.close(); process.stderr.write('\n') }
}
