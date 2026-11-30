import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { openIdentity } from '../../gateway/lib/identity.js'
import { readModelProviders } from '../../gateway/lib/model-providers.js'

interface DiscoveryRecord {
  port?: number
  proxy_port?: number
  proxy_host?: string
  pid?: number
  started_at?: string
}

function readDiscovery(root: string): DiscoveryRecord | null {
  const file = join(root, 'runtime', 'gateway.json')
  if (!existsSync(file)) return null
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as DiscoveryRecord
  } catch {
    return null
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'EPERM'
  }
}

async function probeEndpoint(url: string): Promise<boolean> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1500)
  try {
    const res = await fetch(url, { signal: controller.signal })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

function readIdentitySummary(root: string) {
  const file = join(root, 'identity', 'identity.sqlite3')
  if (!existsSync(file)) return null
  using db = openIdentity(root)
  const inst = db.prepare('SELECT id, admin_id, multi_account_enabled FROM instance WHERE singleton = 1').get() as {
    id: string
    admin_id: string
    multi_account_enabled: number
  } | undefined
  if (!inst) return null
  const counts = db.prepare(`
    SELECT COUNT(*) AS total,
      SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active
    FROM accounts
  `).get() as { total: number; active: number }
  const admin = db.prepare('SELECT username, status, (password_hash IS NOT NULL) AS has_password FROM accounts WHERE id = ?').get(inst.admin_id) as {
    username: string
    status: string
    has_password: number
  } | undefined
  return {
    instance_id: inst.id,
    multi_account_enabled: inst.multi_account_enabled === 1,
    accounts_total: Number(counts?.total ?? 0),
    accounts_active: Number(counts?.active ?? 0),
    admin_username: admin?.username ?? null,
    admin_active: admin?.status === 'active',
    admin_has_password: Boolean(admin?.has_password),
  }
}

export async function runStatusCli(root: string, options: { json: boolean }): Promise<void> {
  const discovery = readDiscovery(root)
  const pidAlive = discovery?.pid ? isPidAlive(discovery.pid) : false
  const localOrigin = discovery?.port ? `http://127.0.0.1:${discovery.port}` : null
  const [live, ready] = localOrigin
    ? await Promise.all([probeEndpoint(`${localOrigin}/health/live`), probeEndpoint(`${localOrigin}/health/ready`)])
    : [false, false]

  const state = live ? 'running' : discovery ? (pidAlive ? 'starting' : 'stale') : 'stopped'
  let identity: ReturnType<typeof readIdentitySummary> = null
  try {
    identity = readIdentitySummary(root)
  } catch {
    identity = null
  }
  const providers = readModelProviders(root)
  const activeProvider = providers.items.find(item => item.active) ?? null

  const payload = {
    home: root,
    gateway: {
      state,
      live,
      ready,
      pid: discovery?.pid ?? null,
      pid_alive: pidAlive,
      started_at: discovery?.started_at ?? null,
      local_origin: localOrigin,
      proxy_origin: discovery?.proxy_port ? `http://${discovery.proxy_host ?? '127.0.0.1'}:${discovery.proxy_port}` : null,
    },
    identity,
    model_provider: activeProvider
      ? {
          id: activeProvider.id,
          model: activeProvider.model,
          configured: activeProvider.configured,
        }
      : null,
  }

  if (options.json) {
    console.log(JSON.stringify(payload, null, 2))
    return
  }

  console.log(`Home: ${root}`)
  console.log(`Gateway: ${state}${discovery?.pid ? ` (pid=${discovery.pid})` : ''}`)
  if (localOrigin) console.log(`  Local: ${localOrigin} (live=${live}, ready=${ready})`)
  if (payload.gateway.proxy_origin) console.log(`  Proxy: ${payload.gateway.proxy_origin}`)
  if (discovery?.started_at) console.log(`  Started: ${discovery.started_at}`)
  if (identity) {
    console.log(
      `Accounts: ${identity.accounts_active}/${identity.accounts_total} active`
      + ` | admin=${identity.admin_username ?? '-'} (password=${identity.admin_has_password ? 'set' : 'unset'})`
      + ` | multi-account=${identity.multi_account_enabled ? 'enabled' : 'disabled'}`,
    )
  } else {
    console.log('Accounts: not initialized (run `ds-dot init`)')
  }
  if (activeProvider) {
    console.log(`Model: ${activeProvider.id} / ${activeProvider.model} (api_key=${activeProvider.configured ? 'configured' : 'missing'})`)
  }
}

export interface DoctorCheck {
  id: string
  status: 'ok' | 'warn' | 'fail'
  message: string
  hint?: string
}

export async function runDoctorCli(root: string, options: { json: boolean }): Promise<void> {
  const checks: DoctorCheck[] = []

  // 1. Node runtime
  const major = Number(process.versions.node.split('.')[0] ?? 0)
  const cryptoMod = await import('node:crypto')
  const hasArgon2 = typeof (cryptoMod as Record<string, unknown>).argon2 === 'function'
  if (major >= 24 && hasArgon2) {
    checks.push({ id: 'node_runtime', status: 'ok', message: `Node.js v${process.versions.node} (native sqlite & argon2 available)` })
  } else {
    checks.push({
      id: 'node_runtime',
      status: 'fail',
      message: `Node.js v${process.versions.node} lacks required native argon2 support`,
      hint: 'Use Node.js 26+ (e.g. /opt/homebrew/opt/node@26/bin/node)',
    })
  }

  // 2. DSH_HOME permissions
  if (!existsSync(root)) {
    checks.push({ id: 'dsh_home', status: 'warn', message: `Data directory does not exist yet: ${root}`, hint: 'Run `ds-dot init`' })
  } else {
    const mode = statSync(root).mode & 0o777
    if (process.platform !== 'win32' && (mode & 0o077) !== 0) {
      checks.push({
        id: 'dsh_home',
        status: 'warn',
        message: `Data directory ${root} permissions are 0${mode.toString(8)} (broader than 0700)`,
        hint: `chmod 700 ${root}`,
      })
    } else {
      checks.push({ id: 'dsh_home', status: 'ok', message: `Data directory ready: ${root}` })
    }
  }

  // 3. Identity DB
  let identity: ReturnType<typeof readIdentitySummary> = null
  try {
    identity = readIdentitySummary(root)
    if (!identity) {
      checks.push({ id: 'identity_db', status: 'warn', message: 'Identity store not initialized yet', hint: 'Run `ds-dot init`' })
    } else if (!identity.admin_active) {
      checks.push({ id: 'identity_db', status: 'fail', message: 'Default admin account is missing or disabled' })
    } else {
      checks.push({
        id: 'identity_db',
        status: 'ok',
        message: `Identity healthy (${identity.accounts_active}/${identity.accounts_total} active accounts, admin=${identity.admin_username})`,
      })
    }
  } catch (error) {
    checks.push({
      id: 'identity_db',
      status: 'fail',
      message: `Identity store unreadable: ${error instanceof Error ? error.message : 'unknown error'}`,
    })
  }

  // 4. Admin password (needed for remote --proxy)
  if (identity) {
    if (identity.admin_has_password) {
      checks.push({ id: 'admin_password', status: 'ok', message: 'Admin password is set (remote --proxy ready)' })
    } else {
      checks.push({
        id: 'admin_password',
        status: 'warn',
        message: 'Admin password is not set (remote --proxy cannot start)',
        hint: 'Run `ds-dot account passwd` or `ds-dot init`',
      })
    }
  }

  // 5. Model provider API key
  try {
    const providers = readModelProviders(root)
    const active = providers.items.find(item => item.active)
    const anyConfigured = providers.items.some(item => item.configured)
    if (active?.configured) {
      checks.push({ id: 'model_provider', status: 'ok', message: `Active provider ${active.id} (${active.model}) configured` })
    } else if (anyConfigured) {
      checks.push({
        id: 'model_provider',
        status: 'warn',
        message: `Active provider ${active?.id ?? 'unknown'} has no API key (another provider is configured)`,
        hint: 'Run `ds-dot init` or configure in Settings -> Providers',
      })
    } else {
      checks.push({
        id: 'model_provider',
        status: 'warn',
        message: 'No model provider API key configured',
        hint: 'Run `ds-dot init` to configure an API key',
      })
    }
  } catch (error) {
    checks.push({
      id: 'model_provider',
      status: 'fail',
      message: `Failed to read provider config: ${error instanceof Error ? error.message : 'unknown error'}`,
    })
  }

  // 6. Gateway runtime discovery
  const discovery = readDiscovery(root)
  if (!discovery) {
    checks.push({ id: 'gateway_runtime', status: 'ok', message: 'Gateway is not currently running' })
  } else {
    const alive = discovery.pid ? isPidAlive(discovery.pid) : false
    const live = discovery.port ? await probeEndpoint(`http://127.0.0.1:${discovery.port}/health/live`) : false
    if (alive && live) {
      checks.push({
        id: 'gateway_runtime',
        status: 'ok',
        message: `Gateway running (pid=${discovery.pid}, local=127.0.0.1:${discovery.port}${discovery.proxy_port ? `, proxy=${discovery.proxy_host ?? '127.0.0.1'}:${discovery.proxy_port}` : ''})`,
      })
    } else {
      checks.push({
        id: 'gateway_runtime',
        status: 'warn',
        message: `Stale gateway discovery file found (pid=${discovery.pid ?? '-'}, alive=${alive}, live=${live})`,
        hint: 'Restart Gateway with `ds-dot gateway`',
      })
    }
  }

  const hasFail = checks.some(c => c.status === 'fail')
  if (hasFail) process.exitCode = 1

  if (options.json) {
    console.log(JSON.stringify({ ok: !hasFail, checks }, null, 2))
    return
  }

  for (const check of checks) {
    const tag = check.status === 'ok' ? '[OK]  ' : check.status === 'warn' ? '[WARN]' : '[FAIL]'
    console.log(`${tag} ${check.id}: ${check.message}`)
    if (check.hint) console.log(`       -> ${check.hint}`)
  }
}
