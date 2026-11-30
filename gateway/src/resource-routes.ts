import { parseSearchQuery, search } from './search.ts'
import { pipeline } from 'node:stream/promises'
import { Worker } from 'node:worker_threads'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { downloadPath, upload, uploadPath, type AttachmentService } from './attachments.ts'
import type { HistoryReader } from './history.ts'
import { LibraryLimitError, deleteWorkspaceFile, listLibraryFiles, readWorkspaceFile } from './library-files.ts'

const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024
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
        try {
          const items = await listLibraryFiles(root, account, botId, readHistory)
          return reply(200, { items })
        } catch (error) {
          if (error instanceof LibraryLimitError) return fail(413, 'library_too_large')
          throw error
        }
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
          if (found.size > MAX_DOCUMENT_BYTES) {
            found.stream.destroy()
            return fail(413, 'document_too_large')
          }
          const chunks: Buffer[] = []
          let size = 0
          for await (const chunk of found.stream) {
            size += chunk.length
            if (size > MAX_DOCUMENT_BYTES) {
              found.stream.destroy()
              return fail(413, 'document_too_large')
            }
            chunks.push(chunk as Buffer)
          }
          data = Buffer.concat(chunks)
        } else {
          const found = await attachments.download(root, account, query.get('attachment_id') ?? '')
          name = found.meta.name
          data = found.data
        }
        if (!/\.docx?$/i.test(name)) return fail(415, 'unsupported_document')
        try {
          if (data.length > MAX_DOCUMENT_BYTES) return fail(413, 'document_too_large')
          const worker = new Worker(new URL('./document-worker.js', import.meta.url), {
            workerData: data, resourceLimits: { maxOldGenerationSizeMb: 64 },
          })
          const text = await new Promise<string>((resolve, reject) => {
            const timer = setTimeout(() => { reject(Error('document_timeout')); void worker.terminate() }, 5000)
            worker.once('message', resolve)
            worker.once('error', reject)
            worker.once('exit', () => { clearTimeout(timer); reject(Error('document_unreadable')) })
          }).finally(() => worker.terminate())
          return reply(200, { text })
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
