import { fork, spawn } from 'node:child_process'
import { once } from 'node:events'
import { closeSync, mkdirSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'

export type WorkerExecutionMode = 'process' | 'worker_threads'

export function resolveWorkerExecutionMode(env: NodeJS.ProcessEnv = process.env): WorkerExecutionMode {
  return env.DS_DOT_WORKER_MODE?.trim().toLowerCase() === 'worker_threads' ? 'worker_threads' : 'process'
}

export function inboxOwner(root: string, account: string, bot: string) {
  if (![account, bot].every(id => /^[a-zA-Z0-9_-]+$/.test(id))) {
    throw new Error('Invalid storage owner')
  }
  const accountDirectory = join(root, 'accounts', account)
  return { accountDirectory, botDirectory: join(accountDirectory, 'bots', bot) }
}

// The child owns this OS-backed lock through inference and durable completion.
// Process death releases it even when the scheduler and worker die independently.
export function executionLock(botDirectory: string) {
  mkdirSync(botDirectory, { recursive: true, mode: 0o700 })
  return tryLock(join(botDirectory, 'run-lock.sqlite3'))
}

// Read the authoritative Run again under its execution lock. A competing worker
// may have finished it between the scheduler's claim and process startup.
export function acquireRun<T extends { run: { task_id: string | null } }>(
  botDirectory: string,
  read: () => T,
) {
  const task = read().run.task_id
  const lock = executionLock(task ? join(botDirectory, 'tasks', task) : botDirectory)
  if (!lock) return
  try {
    return { current: read(), [Symbol.dispose]: () => lock.close() }
  } catch (error) {
    lock.close()
    throw error
  }
}

export function tryLock(file: string) {
  closeSync(openSync(file, 'a', 0o600))
  const db = new DatabaseSync(file, { timeout: 0 })
  try {
    db.exec('BEGIN IMMEDIATE')
    return db
  } catch (error) {
    db.close()
    if ((error as { errcode?: number }).errcode === 5) return
    throw error
  }
}

// The product composition root supplies its worker entry point.
export class RunWorkers {
  readonly mode: WorkerExecutionMode

  constructor(readonly run: URL, options?: { mode?: WorkerExecutionMode }) {
    this.mode = options?.mode ?? resolveWorkerExecutionMode()
  }

  startBackground(root: string, account: string, bot: string, id: string) {
    if (this.mode === 'worker_threads') {
      const worker = new Worker(this.run, {
        argv: [account, bot, id, 'background'],
        env: { ...process.env, DSH_HOME: root },
      })
      worker.once('error', () => console.error(JSON.stringify({ event: 'task.worker_unavailable' })))
      worker.unref()
      return
    }
    const child = spawn(process.execPath, [fileURLToPath(this.run), account, bot, id, 'background'], {
      detached: true,
      env: { ...process.env, DSH_HOME: root },
      stdio: 'ignore',
    })
    child.once('error', () => console.error(JSON.stringify({ event: 'task.worker_unavailable' })))
    child.unref()
  }

  async waitForRun(root: string, account: string, bot: string, id: string, foreground: boolean) {
    if (this.mode === 'worker_threads') {
      const worker = new Worker(this.run, {
        argv: [account, bot, id],
        env: { ...process.env, DSH_HOME: root },
      })
      const [code] = await once(worker, 'exit')
      return code
    }
    const output = foreground ? 'inherit' : 'ignore'
    const child = fork(this.run, [account, bot, id], {
      execArgv: [],
      env: { ...process.env, DSH_HOME: root },
      stdio: ['ignore', output, output, 'ipc'],
    })
    const [code] = await once(child, 'close')
    return code
  }
}

export function acquireBackgroundSlot(root: string, account: string, accountLimit = Number.MAX_SAFE_INTEGER) {
  const dir = join(root, 'accounts', account, 'background-slots')
  const hostDir = join(root, 'background-slots')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  mkdirSync(hostDir, { recursive: true, mode: 0o700 })
  const configured = Number(process.env.DS_DOT_MAX_BACKGROUND_RUNS)
  const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : resolveWorkerExecutionMode() === 'worker_threads' ? 2 : 4
  for (let i = 0; i < Math.min(limit, accountLimit); i++) {
    const accountLock = tryLock(join(dir, `${i}.sqlite3`))
    if (!accountLock) continue
    try {
      for (let j = 0; j < limit; j++) {
        const hostLock = tryLock(join(hostDir, `${j}.sqlite3`))
        if (hostLock) return { [Symbol.dispose]: () => { try { hostLock.close() } finally { accountLock.close() } } }
      }
    } catch (error) {
      accountLock.close()
      throw error
    }
    accountLock.close()
    return
  }
}
