import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { basename, extname, join, relative, resolve, sep } from 'node:path'
import type { DeliveredFile } from '../present.ts'
type Upload = (home: string, account: string, name: string, type: string, data: Buffer) => Promise<DeliveredFile>
export function createFileDelivery(upload: Upload) {
  const media: Record<string, string> = {
    txt:'text/plain', md:'text/markdown', csv:'text/csv', json:'application/json', pdf:'application/pdf',
    png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif', webp:'image/webp', zip:'application/zip',
    docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  }

  function publishFileBytes(home:string,account:string,path:string,data:Buffer){
    const name=basename(path)
    const extension=extname(name).slice(1).toLowerCase()
    const type=Object.hasOwn(media,extension) ? media[extension]! : 'application/octet-stream'
    return upload(home,account,name,type,data)
  }

  async function publishOutput(home: string, account: string, path: string) {
    const workspace = join(home, 'accounts', account, 'workspaces', 'default-workspace')
    const canonicalWorkspace = join(await realpath(home), 'accounts', account, 'workspaces', 'default-workspace')
    const requested = resolve(workspace, path)
    const local = requested.startsWith(canonicalWorkspace + sep)
      ? relative(canonicalWorkspace, requested)
      : relative(workspace, requested)
    const name = basename(local)
    if (!name.trim() || local === '..' || local.startsWith('..'+sep) || name.length > 160 || /[\\\x00-\x1f\x7f]/.test(name)) {
      throw new Error('Choose a regular file in the default workspace.')
    }
    const target = join(canonicalWorkspace, local)
    if (await realpath(target) !== target) throw new Error('Choose a workspace file without symbolic links.')
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      const current = await stat(await realpath(target))
      if (!info.isFile() || info.nlink !== 1 || info.ino !== current.ino || info.dev !== current.dev || await realpath(target) !== target) {
        throw new Error('Choose a regular workspace file without links.')
      }
      const limit = 8 * 1024 * 1024
      if (info.size > limit) throw new Error('Delivery exceeds 8 MiB.')
      const data = Buffer.alloc(info.size)
      let size = 0
      while (size < data.length) {
        const { bytesRead } = await file.read(data, size, data.length - size, size)
        if (!bytesRead) break
        size += bytesRead
      }
      const after = await file.stat()
      if (after.ctimeMs !== info.ctimeMs || size !== info.size) throw new Error('Workspace file changed during delivery.')
      return await publishFileBytes(home,account,name,data)
    } finally { await file.close() }
  }

  return { publishFileBytes, publishOutput }
}
