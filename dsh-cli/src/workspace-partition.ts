import { mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'

/** Use the instance's local calendar day, including after local midnight. */
export async function workspacePartition(root: string, date = new Date()) {
  const day = new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(date)
  await mkdir(root, { recursive: true, mode: 0o700 })
  const path = join(await realpath(root), day)
  await mkdir(path, { recursive: true, mode: 0o700 })
  if (await realpath(path) !== path) throw new Error('Workspace date directory must not be a symbolic link')
  return path
}
