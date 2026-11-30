import { mkdir } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { withFileLock } from '@deepseek-ai/dsh-atomic-write'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { initializeProductState, productDirectories } from './product-home.ts'
import { runProfile, type RunProfileOptions } from './profile-boot.ts'

/** Serialize from profile setup through session writer disposal, including across CLI processes. */
export async function runMainConversation(options: RunProfileOptions, owner?: { accountId: string; botId: string;taskId?:string }) {
  const root = resolve(resolveDshHome())
  process.env.DSH_HOME = root
  const directories = owner ? productDirectories(root, owner.accountId, owner.botId) : await initializeProductState(root)
  const file = join(directories.botDirectory,owner?.taskId ? 'task-'+owner.taskId+'.json' : 'main-conversation.json')
  const workspace = join(directories.accountDirectory, 'workspaces', 'default-workspace')
  await mkdir(directories.botDirectory, { recursive: true, mode: 0o700 })
  const patchFiles = options.patchFiles.map(path => resolve(path))
  await mkdir(workspace, { recursive: true, mode: 0o700 })
  await withFileLock(file, async () => {
    process.chdir(workspace)
    const disposed = Promise.withResolvers<void>()
    await runProfile({ ...options, patchFiles, mainConversation: { file, directories, onDisposed: disposed.resolve } })
    await disposed.promise
  }, { waitMs: 120_000 })
}
