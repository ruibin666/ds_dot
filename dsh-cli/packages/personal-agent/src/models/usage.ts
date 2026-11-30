import type { Context } from '@deepseek-ai/cordis'
import type {} from '@personal-agent/dsh-native-capabilities'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'

/** One account ledger for all native and product model requests, including retries. */
export function installUsageAccounting(ctx: Context): void {
  const policy = ctx.get('tenantPolicy')
  if (!policy) return
  const directory = dirname(policy.workspaceRoot)
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(join(directory, 'model-usage.sqlite3'), { timeout: 5000 })
  db.exec('PRAGMA journal_mode = WAL')
  db.exec(`CREATE TABLE IF NOT EXISTS attempts (
    id TEXT PRIMARY KEY, day TEXT NOT NULL, session TEXT NOT NULL, provider TEXT NOT NULL,
    reserved INTEGER NOT NULL, actual INTEGER, status TEXT NOT NULL
  ); CREATE INDEX IF NOT EXISTS attempts_day ON attempts(day)`)
  ctx.effect(() => () => db.close())
  ctx.on('llm/stream', (options, next) => (async function* () {
    const id = randomUUID()
    const day = new Date().toISOString().slice(0, 10)
    const inputChars = JSON.stringify(options.messages, (key, value) => key === 'data' && typeof value === 'string' && value.length > 256 ? '' : value).length
    const reserved = Math.ceil(inputChars / 4) + (options.maxTokens ?? 4096)
    db.exec('BEGIN IMMEDIATE')
    try {
      const used = Number(db.prepare('SELECT coalesce(sum(coalesce(actual, reserved)),0) AS n FROM attempts WHERE day=?').get(day)!.n)
      if (policy.dailyTokenBudget !== null && used + reserved > policy.dailyTokenBudget) throw Object.assign(new Error('今日模型预算不足，任务已停止新增请求。'), { code: 'DAILY_TOKEN_BUDGET' })
      db.prepare('INSERT INTO attempts VALUES(?,?,?,?,?,NULL,?)').run(id, day, options.sessionId ?? 'auxiliary', options.provider, reserved, 'running')
      db.exec('COMMIT')
    } catch (error) { db.exec('ROLLBACK'); throw error }
    let usage: TokenUsage | undefined
    let status = 'interrupted'
    try {
      for await (const chunk of next()) {
        if (chunk.type === 'usage') usage = chunk.usage
        if (chunk.type === 'finish') status = chunk.reason.kind
        yield chunk
      }
    } finally {
      const actual = usage ? (usage.totalTokens ?? usage.inputTokens + usage.outputTokens) : null
      db.prepare('UPDATE attempts SET actual=?, status=? WHERE id=?').run(actual, status, id)
    }
  })())
}
