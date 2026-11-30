import { createHash } from 'node:crypto'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'
import { isImageAdmissionError, type FileAttachmentRef, type ImageMediaType, type AdmittedPromptContentPart } from '@deepseek-ai/dsh-attachment'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { AttachmentError, idPattern, type Attachment, type AttachmentService } from '../../gateway/lib/attachments.js'

type Receipt = { meta: Attachment; original: FileAttachmentRef; part: Exclude<AdmittedPromptContentPart, { type: 'text' }> }
function directory(home: string, account: string) {
  return join(home, 'accounts', account, 'attachments', 'receipts')
}
async function storeOperation<T>(home: string, account: string, run: (store: LocalAttachmentStore) => Promise<T>) {
  const ctx = new Context()
  try {
    await ctx.plugin(LocalAttachmentStore, { dshHome: join(home, 'accounts', account) }).await()
    return await run(ctx.get('attachments') as LocalAttachmentStore)
  } finally { await ctx.fiber.dispose() }
}
export async function receipt(home: string, account: string, id: string): Promise<Receipt> {
  if (!idPattern.test(id)) throw new AttachmentError(400, 'invalid_attachment_id')
  try { return JSON.parse(await readFile(join(directory(home, account), id + '.json'), 'utf8')) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new AttachmentError(404, 'attachment_not_found')
    throw error
  }
}

export const attachmentService: AttachmentService = {
  async upload(home, account, name, type, data) {
    const sha256 = createHash('sha256').update(data).digest('hex')
    const id = createHash('sha256').update(JSON.stringify([account, name, type, sha256])).digest('hex')
    const meta = { attachment_id: id, name, media_type: type, size: data.length, sha256 }
    return storeOperation(home, account, async store => {
      let image
      if (type.startsWith('image/')) {
        try { image = await store.saveImage({ name, mediaType: type as ImageMediaType, data }) }
        catch (error) {
          if (isImageAdmissionError(error)) throw new AttachmentError(400, 'invalid_image')
          throw error
        }
      }
      const original = await store.saveFile({ name, data })
      const record: Receipt = { meta, original, part: image ? { type: 'image', attachment: image } : { type: 'file', attachment: original } }
      const dir = directory(home, account)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      await writeFileAtomic(join(dir, id + '.json'), JSON.stringify(record), { mode: 0o600 })
      return meta
    })
  },
  async metadata(home, account, id) { return (await receipt(home, account, id)).meta },
  async download(home, account, id) {
    const { meta, original } = await receipt(home, account, id)
    return storeOperation(home, account, async store => {
      const chunks = []
      for await (const chunk of store.readFileStream(original)) chunks.push(chunk)
      return { meta, data: Buffer.concat(chunks) }
    })
  },
}
