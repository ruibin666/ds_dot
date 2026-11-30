import type { IncomingMessage } from 'node:http'

export type Attachment = { attachment_id: string; name: string; media_type: string; size: number; sha256: string }
export interface AttachmentService {
  upload(home: string, account: string, name: string, type: string, data: Buffer): Promise<Attachment>
  metadata(home: string, account: string, id: string): Promise<Attachment>
  download(home: string, account: string, id: string): Promise<{ meta: Attachment; data: Buffer }>
}
export const uploadPath = '/api/v1/attachments'
export const idPattern = /^[a-f0-9]{64}$/
export const downloadPath = /^\/api\/v1\/attachments\/([a-f0-9]{64})\/content$/
const maxBytes = 8 * 1024 * 1024
export class AttachmentError extends Error {
  constructor(readonly status: number, readonly code: string) { super(code) }
}

export async function admittedAttachments(service:AttachmentService,root:string,account:string,ids:string[]) {
  const files=await Promise.all(ids.map(id=>service.metadata(root,account,id)))
  if(files.reduce((total,file)=>total+file.size,0)>40*1024*1024) throw new AttachmentError(413,'attachments_too_large')
  return files
}

export async function upload(req: IncomingMessage, service: AttachmentService, root: string, account: string) {
  let name
  try { name = decodeURIComponent(String(req.headers['x-filename'] ?? '')) } catch { /* invalid encoding */ }
  if (!name?.trim() || name.length > 160 || /[\/\\\x00-\x1f\x7f]/.test(name) || name === '.' || name === '..') {
    throw new AttachmentError(400, 'invalid_filename')
  }
  const type = req.headers['content-type']?.split(';')[0]?.trim().toLowerCase()
  if (!type || !/^[a-z0-9][a-z0-9.+-]*\/[a-z0-9][a-z0-9.+-]*$/.test(type) ||
    (type.startsWith('image/') && !['image/png','image/jpeg','image/webp','image/gif'].includes(type))) {
    throw new AttachmentError(415, 'unsupported_media_type')
  }
  if (Number(req.headers['content-length']) > maxBytes) { req.resume(); throw new AttachmentError(413, 'attachment_too_large') }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > maxBytes) { req.resume(); throw new AttachmentError(413, 'attachment_too_large') }
    chunks.push(chunk)
  }
  return service.upload(root, account, name, type, Buffer.concat(chunks))
}

export type MessageQuote = {
  message_id: string
  role: 'user' | 'assistant'
  text: string
}

export function messageInput(value: unknown) {
  if (!value || typeof value !== 'object' || Object.keys(value).some(k => !['text','attachment_ids','client_message_id','quote'].includes(k))) return
  const key = 'client_message_id' in value ? value.client_message_id : undefined
  if (key !== undefined && (typeof key !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(key))) return
  const text = 'text' in value ? value.text : ''
  const ids = 'attachment_ids' in value ? value.attachment_ids : []
  if (typeof text !== 'string' || !Array.isArray(ids) || ids.length > 8 ||
      ids.some(id => typeof id !== 'string' || !idPattern.test(id)) || new Set(ids).size !== ids.length ||
      (!text.trim() && !ids.length)) return
  let quote: MessageQuote | undefined
  if ('quote' in value && value.quote !== undefined && value.quote !== null) {
    const raw = value.quote as Record<string, unknown>
    if (
      typeof raw !== 'object' ||
      typeof raw.message_id !== 'string' ||
      !raw.message_id.trim() ||
      raw.message_id.length > 200 ||
      (raw.role !== 'user' && raw.role !== 'assistant') ||
      typeof raw.text !== 'string'
    ) {
      return
    }
    quote = {
      message_id: raw.message_id.trim(),
      role: raw.role,
      text: raw.text.trim().slice(0, 600),
    }
  }
  return { text, key, ids: ids as string[], ...(quote ? { quote } : {}) }
}
