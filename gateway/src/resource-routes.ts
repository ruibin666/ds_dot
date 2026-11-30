import { parseSearchQuery, search } from './search.ts'
import { pipeline } from 'node:stream/promises'
import { createRequire } from 'node:module'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { downloadPath, upload, uploadPath, type AttachmentService } from './attachments.ts'
import type { HistoryReader } from './history.ts'
import { deleteWorkspaceFile, listLibraryFiles, readWorkspaceFile } from './library-files.ts'

const require = createRequire(new URL('../../dsh-cli/package.json', import.meta.url))
const libraryTextPath = '/api/v1/library/files/text'
const libraryFilesPath = '/api/v1/library/files'
const libraryFileContentPath = '/api/v1/library/files/content'

export type ResourceRouteContext = {
  root: string
  req: IncomingMessage
  res: ServerResponse
  account: string
  botId: string
  readHistory: HistoryReader
  attachments: AttachmentService
  requestId: string
  reply: (status: number, body: unknown) => void
  fail: (status: number, code: string) => void
}

export function matchResourceRoute(path: string) {
  const download = downloadPath.exec(path)
  const method =
    path === libraryFilesPath
      ? 'GET, DELETE'
      : path === '/api/v1/search' || path === libraryFileContentPath || path === libraryTextPath || download
        ? 'GET'
        : path === uploadPath
          ? 'POST'
          : undefined
  if (!method) return undefined
  return {
    method,
    async handle({ root, req, res, account, botId, readHistory, attachments, requestId, reply, fail }: ResourceRouteContext) {
      if (path === '/api/v1/search') {
        const query = parseSearchQuery(new URLSearchParams(req.url?.slice(path.length)))
        if (!query) return fail(400, 'invalid_search_query')
        const result = await search(root, account, botId, readHistory, query)
        return result ? reply(200, result) : fail(409, 'search_cursor_expired')
      }
      if (path === libraryFilesPath) {
        if (req.method === 'DELETE') {
          const relPath = new URLSearchParams(req.url?.slice(path.length)).get('path') ?? ''
          if (!relPath) return fail(400, 'invalid_request')
          const deleted = deleteWorkspaceFile(root, account, relPath)
          return deleted ? reply(200, { path: relPath, deleted: true }) : fail(404, 'not_found')
        }
        const items = await listLibraryFiles(root, account, botId, readHistory)
        return reply(200, { items })
      }
      if (path === libraryTextPath) {
        const query = new URLSearchParams(req.url?.slice(path.length))
        let data: Buffer
        let name: string
        if (query.get('source') === 'workspace') {
          const found = readWorkspaceFile(root, account, query.get('path') ?? '')
          if (!found) return fail(404, 'not_found')
          name = found.name
          if (!/\.docx?$/i.test(name)) {
            found.stream.destroy()
            return fail(415, 'unsupported_document')
          }
          const chunks: Buffer[] = []
          for await (const chunk of found.stream) chunks.push(chunk as Buffer)
          data = Buffer.concat(chunks)
        } else {
          const found = await attachments.download(root, account, query.get('attachment_id') ?? '')
          name = found.meta.name
          data = found.data
        }
        if (!/\.docx?$/i.test(name)) return fail(415, 'unsupported_document')
        try {
          const WordExtractor = require('word-extractor') as new () => {
            extract(data: Buffer): Promise<{ getBody(): string }>
          }
          const doc = await new WordExtractor().extract(data)
          return reply(200, { text: doc.getBody() })
        } catch {
          return fail(422, 'document_unreadable')
        }
      }
      if (path === libraryFileContentPath) {
        const relPath = new URLSearchParams(req.url?.slice(path.length)).get('path') ?? ''
        if (!relPath) return fail(400, 'invalid_request')
        const found = readWorkspaceFile(root, account, relPath)
        if (!found) return fail(404, 'not_found')
        res.writeHead(200, {
          'Content-Type': found.media_type,
          'Content-Length': found.size,
          'Content-Disposition':
            "inline; filename*=UTF-8''" + encodeURIComponent(found.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Request-Id': requestId,
        })
        await pipeline(found.stream, res)
        return
      }
      if (path === uploadPath) return reply(201, await upload(req, attachments, root, account))
      if (download) {
        const { meta, data } = await attachments.download(root, account, download[1]!)
        res.writeHead(200, {
          'Content-Type': meta.media_type,
          'Content-Length': data.length,
          'Content-Disposition':
            "attachment; filename*=UTF-8''" + encodeURIComponent(meta.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16)),
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
          'X-Request-Id': requestId,
        })
        res.end(data)
      }
    },
  }
}
