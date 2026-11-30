import { inboxOwner as productDirectories } from '../../runtime/lib/worker.js'
export { productDirectories }
import { ensureAccountProactiveConfig } from '@personal-agent/dsh-personal-agent/proactive/account-proactive'
import { openInbox } from './event-inbox.ts'
import { constants, copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { DatabaseSync } from 'node:sqlite'
import { initializeProductIdentity } from './product-identity.ts'

const PRODUCT_NAME = 'ds-dot'

/** Select the product's data directory before DSH loads profiles and environment files. */
export function initializeProductHome(): void {
  if (!process.env.DSH_HOME?.trim()) process.env.DSH_HOME = join(homedir(), `.${PRODUCT_NAME}`)
  mkdirSync(resolveDshHome(), { recursive: true, mode: 0o700 })
}

export function resolveAccountDirectories(root: string, accountId: string) {
  using db = new DatabaseSync(join(root, 'identity', 'identity.sqlite3'), { readOnly: true, timeout: 5000 })
  const bot = db.prepare('SELECT id FROM bots WHERE account_id=?').get(accountId)
  if (typeof bot?.id !== 'string') throw new Error('Account bot unavailable')
  return productDirectories(root, accountId, bot.id)
}

/** Ensure per-account directories, proactive config, and event inbox exist. */
export function provisionAccountState(root: string, accountId: string) {
  const directories = resolveAccountDirectories(root, accountId)
  ensureAccountProactiveConfig(directories.accountDirectory)
  mkdirSync(directories.botDirectory, { recursive: true, mode: 0o700 })
  mkdirSync(join(directories.accountDirectory, 'workspaces'), { recursive: true, mode: 0o700 })
  openInbox(directories.accountDirectory).close()
  return directories
}

export function initializeDefaultDirectories(root: string) {
  const accountId = initializeProductIdentity(root)
  return resolveAccountDirectories(root, accountId)
}

/** Initialize durable product state once, before any DSH plugin can write a user's data. */
export async function initializeProductState(root: string) {
  const accountId = initializeProductIdentity(root)
  const directories = provisionAccountState(root, accountId)
  const configDirectory=join(root,'config')
  mkdirSync(configDirectory,{recursive:true,mode:0o700})
  const quickConfig=join(configDirectory,'quick-response.json')
  const bundledQuick=new URL('../packages/personal-agent/config/quick-response.json',import.meta.url)
  await withFileLock(quickConfig,async()=>{
    if(!existsSync(quickConfig)){copyFileSync(bundledQuick,quickConfig,constants.COPYFILE_EXCL);return}
    try{
      const saved=JSON.parse(readFileSync(quickConfig,'utf8')) as {systemPrompt?:string}
      if(typeof saved.systemPrompt==='string' && saved.systemPrompt.startsWith('You are Dot')){
        copyFileSync(bundledQuick,quickConfig)
      }
    }catch{}
  })
  const config = join(root, 'cordis.patch.yml')
  if (!existsSync(config)) {
    await withFileLock(config, async () => {
      if (existsSync(config)) return
      // Leave existing profile-specific defaults effective on older installations.
      const defaultModel = existsSync(join(root, 'profiles')) ? '' : [
        '- id: agent-default-model',
        '  config:',
        '    provider: deepseek-official',
        '    model: deepseek-flash',
        '',
      ].join('\n')
      const contextBudget = '- id: headless-startup\n  config:\n    contextBudget:\n      chatHistoryTokens: 8192\n    responseLoop:\n      maxRounds: 16\n      timeoutMs: 45000\n'
      await writeFileAtomic(config, '# Instance-wide configuration. Store API keys in .credentials.yaml.\n' + defaultModel + contextBudget, { mode: 0o600 })
    })
  }
  return directories
}
