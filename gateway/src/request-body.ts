import type { IncomingMessage } from 'node:http'

export async function readJsonBody(req: IncomingMessage, limit: number): Promise<unknown> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > limit) {
      req.resume()
      return
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    /* Invalid JSON. */
  }
}

export async function readJsonObject(
  req: IncomingMessage,
  fail: (status: number, code: string) => void,
  limit: number,
): Promise<Record<string, unknown> | undefined> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    fail(415, 'unsupported_media_type')
    return undefined
  }
  const body = await readJsonBody(req, limit)
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    fail(400, 'invalid_request')
    return undefined
  }
  return body as Record<string, unknown>
}
