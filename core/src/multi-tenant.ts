import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type AccountRole = 'admin' | 'member'

export type MultiTenantPolicy = {
  version: 1
  /** Default per-member concurrent background task cap (global setting). */
  memberMaxConcurrentTasks: number
  /** Global daily token budget (null = unlimited / reserved for future enforcement). */
  dailyTokenBudget: number | null
  /** Whether member accounts may invoke shell/bash tools (default false). */
  memberAllowBash: boolean
  /** Whether member accounts may use isolated headless browser tools (default true). */
  memberAllowHeadlessBrowser: boolean
}

export type MultiTenantPolicyPatch = Partial<Omit<MultiTenantPolicy, 'version'>>

export const DEFAULT_MULTI_TENANT_POLICY: Readonly<MultiTenantPolicy> = Object.freeze({
  version: 1,
  memberMaxConcurrentTasks: 3,
  dailyTokenBudget: null,
  memberAllowBash: false,
  memberAllowHeadlessBrowser: true,
})

const MIN_CONCURRENT_TASKS = 1
const MAX_CONCURRENT_TASKS = 20

function policyConfigPath(root: string): string {
  return join(root, 'config', 'multi-tenant.json')
}

function clampConcurrentTasks(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback
  return Math.min(MAX_CONCURRENT_TASKS, Math.max(MIN_CONCURRENT_TASKS, value))
}

function normalizeTokenBudget(value: unknown, fallback: number | null): number | null {
  if (value === null) return null
  if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  return fallback
}

export function readMultiTenantPolicy(root: string): MultiTenantPolicy {
  const file = policyConfigPath(root)
  const base: MultiTenantPolicy = { ...DEFAULT_MULTI_TENANT_POLICY }
  if (!existsSync(file)) return base
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<MultiTenantPolicy>
    return {
      version: 1,
      memberMaxConcurrentTasks: clampConcurrentTasks(raw.memberMaxConcurrentTasks, base.memberMaxConcurrentTasks),
      dailyTokenBudget: raw.dailyTokenBudget === undefined ? base.dailyTokenBudget : normalizeTokenBudget(raw.dailyTokenBudget, base.dailyTokenBudget),
      memberAllowBash: typeof raw.memberAllowBash === 'boolean' ? raw.memberAllowBash : base.memberAllowBash,
      memberAllowHeadlessBrowser: typeof raw.memberAllowHeadlessBrowser === 'boolean'
        ? raw.memberAllowHeadlessBrowser
        : base.memberAllowHeadlessBrowser,
    }
  } catch {
    return base
  }
}

export function writeMultiTenantPolicy(root: string, patch: MultiTenantPolicyPatch): MultiTenantPolicy {
  const current = readMultiTenantPolicy(root)
  const next: MultiTenantPolicy = {
    version: 1,
    memberMaxConcurrentTasks: patch.memberMaxConcurrentTasks !== undefined
      ? clampConcurrentTasks(patch.memberMaxConcurrentTasks, current.memberMaxConcurrentTasks)
      : current.memberMaxConcurrentTasks,
    dailyTokenBudget: patch.dailyTokenBudget !== undefined
      ? normalizeTokenBudget(patch.dailyTokenBudget, current.dailyTokenBudget)
      : current.dailyTokenBudget,
    memberAllowBash: typeof patch.memberAllowBash === 'boolean' ? patch.memberAllowBash : current.memberAllowBash,
    memberAllowHeadlessBrowser: typeof patch.memberAllowHeadlessBrowser === 'boolean'
      ? patch.memberAllowHeadlessBrowser
      : current.memberAllowHeadlessBrowser,
  }
  const file = policyConfigPath(root)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
  return next
}

export type TenantExecutionPolicy = {
  accountId: string
  role: AccountRole
  workspaceRoot: string
  allowDesktopControl: boolean
  allowHostBrowserCdp: boolean
  allowHeadlessBrowser: boolean
  allowBash: boolean
  maxConcurrentTasks: number
  dailyTokenBudget: number | null
}

export function resolveTenantExecutionPolicy(
  root: string,
  accountId: string,
  role: AccountRole,
): TenantExecutionPolicy {
  const policy = readMultiTenantPolicy(root)
  const workspaceRoot = resolve(root, 'accounts', accountId, 'workspaces')
  if (role === 'admin') {
    return {
      accountId,
      role: 'admin',
      workspaceRoot,
      allowDesktopControl: true,
      allowHostBrowserCdp: true,
      allowHeadlessBrowser: true,
      allowBash: true,
      maxConcurrentTasks: Number.MAX_SAFE_INTEGER,
      dailyTokenBudget: policy.dailyTokenBudget,
    }
  }
  return {
    accountId,
    role: 'member',
    workspaceRoot,
    allowDesktopControl: false,
    allowHostBrowserCdp: false,
    allowHeadlessBrowser: policy.memberAllowHeadlessBrowser,
    allowBash: policy.memberAllowBash,
    maxConcurrentTasks: policy.memberMaxConcurrentTasks,
    dailyTokenBudget: policy.dailyTokenBudget,
  }
}

const SHELL_TOOL_NAMES = new Set(['bash', 'shell', 'terminal', 'exec', 'run_command'])
const PATH_CONFINED_TOOL_NAMES = new Set([
  'read',
  'read_image',
  'write',
  'edit',
  'glob',
  'grep',
  'working_directory',
  'present',
])
const PATH_ARG_KEYS = [
  'path',
  'file_path',
  'filePath',
  'file',
  'directory',
  'dir',
  'cwd',
  'target',
  'source',
  'destination',
  'root',
]

export type TenantToolDecision =
  | { allowed: true }
  | { allowed: false; code: string; reason: string }

export function isToolAllowedForTenant(toolName: string, policy: TenantExecutionPolicy): TenantToolDecision {
  if (policy.role === 'admin') return { allowed: true }
  if (['desktop_', 'device_', 'phone_desktop_', 'xfce_desktop_'].some(prefix => toolName.startsWith(prefix))) {
    return {
      allowed: false,
      code: 'desktop_control_forbidden',
      reason: 'Desktop control tools are restricted to the host administrator.',
    }
  }
  if (toolName.startsWith('browser_') && !policy.allowHeadlessBrowser) {
    return {
      allowed: false,
      code: 'browser_forbidden',
      reason: 'Browser tools are disabled for member accounts by host policy.',
    }
  }
  if (SHELL_TOOL_NAMES.has(toolName) && !policy.allowBash) {
    return {
      allowed: false,
      code: 'shell_forbidden',
      reason: 'Shell execution tools are disabled for member accounts by host policy.',
    }
  }
  return { allowed: true }
}

/**
 * Resolve the canonical path of `targetPath` by applying `realpathSync` to the
 * deepest existing ancestor and re-appending non-existent trailing segments.
 */
function canonicalizePath(targetPath: string): string {
  const abs = resolve(targetPath)
  const trailing: string[] = []
  let cursor = abs
  while (true) {
    if (existsSync(cursor)) {
      const real = realpathSync(cursor)
      return trailing.length ? join(real, ...trailing.reverse()) : real
    }
    const parent = dirname(cursor)
    if (parent === cursor) return abs
    trailing.push(cursor.slice(parent.length).replace(/^[/\\]+/, ''))
    cursor = parent
  }
}

/**
 * Assert that `candidatePath` (relative to `cwd` or absolute) resolves strictly
 * inside `workspaceRoot`, defending against `..` traversal and symlink escapes.
 */
export function assertPathInsideWorkspace(
  workspaceRoot: string,
  candidatePath: string,
  cwd: string = join(workspaceRoot, 'default-workspace'),
): string {
  const canonicalRoot = canonicalizePath(workspaceRoot)
  const resolvedCandidate = isAbsolute(candidatePath) ? candidatePath : resolve(cwd, candidatePath)
  const canonicalTarget = canonicalizePath(resolvedCandidate)
  const rel = relative(canonicalRoot, canonicalTarget)
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw Object.assign(
      new Error(`Path escapes member workspace boundary: ${candidatePath}`),
      { code: 'workspace_escape_forbidden' },
    )
  }
  return canonicalTarget
}

export function checkToolArgsForTenant(
  toolName: string,
  args: Record<string, unknown>,
  policy: TenantExecutionPolicy,
  cwd?: string,
): TenantToolDecision {
  const toolDecision = isToolAllowedForTenant(toolName, policy)
  if (!toolDecision.allowed) return toolDecision
  if (policy.role === 'admin') return { allowed: true }

  if (PATH_CONFINED_TOOL_NAMES.has(toolName)) {
    for (const key of PATH_ARG_KEYS) {
      const value = args[key]
      if (typeof value !== 'string' || !value.trim()) continue
      try {
        assertPathInsideWorkspace(policy.workspaceRoot, value.trim(), cwd)
      } catch {
        return {
          allowed: false,
          code: 'workspace_escape_forbidden',
          reason: `Access denied: "${value}" is outside this member's workspace.`,
        }
      }
    }
  }
  return { allowed: true }
}

const SENSITIVE_ENV_KEY_PATTERNS = [
  /^DSH_HOME$/i,
  /^DS_DOT_/i,
  /_API_KEY$/i,
  /_SECRET$/i,
  /_TOKEN$/i,
  /_PASSWORD$/i,
  /_CREDENTIAL/i,
  /^DEEPSEEK_/i,
  /^OPENAI_/i,
  /^ANTHROPIC_/i,
  /^GEMINI_/i,
  /^GOOGLE_API_KEY$/i,
  /^AWS_SECRET/i,
  /^AWS_SESSION_TOKEN$/i,
  /^GITHUB_TOKEN$/i,
  /^NPM_TOKEN$/i,
]

/**
 * Strip host secrets and DSH_HOME from subprocess environments spawned on behalf
 * of non-admin member accounts (Hermes L2 defense-in-depth).
 */
export function buildSafeSubprocessEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  role: AccountRole = 'member',
): NodeJS.ProcessEnv {
  if (role === 'admin') return { ...baseEnv }
  const safe: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue
    if (SENSITIVE_ENV_KEY_PATTERNS.some(pattern => pattern.test(key))) continue
    safe[key] = value
  }
  return safe
}

/**
 * Select which pending tasks may start given currently running count and a
 * per-account concurrency ceiling.
 */
export function selectTasksWithinConcurrencyLimit<T>(
  pending: readonly T[],
  runningCount: number,
  maxConcurrent: number,
): T[] {
  const limit = Number.isFinite(maxConcurrent) ? Math.max(0, Math.floor(maxConcurrent)) : pending.length
  const available = Math.max(0, limit - Math.max(0, runningCount))
  return pending.slice(0, available)
}

/**
 * Thin L3 CommandExecutor abstraction: currently implemented by LocalCommandExecutor
 * (with L2 env sanitization), leaving a clean seam for a future DockerExecutor.
 */
export interface CommandExecutionRequest {
  command: string
  args?: string[]
  cwd: string
  env?: NodeJS.ProcessEnv
  role?: AccountRole
  timeoutMs?: number
  signal?: AbortSignal
}

export interface CommandExecutionResult {
  exitCode: number | null
  stdout: string
  stderr: string
  timedOut: boolean
}

export interface CommandExecutor {
  readonly kind: 'local' | 'docker'
  execute(req: CommandExecutionRequest): Promise<CommandExecutionResult>
}

export class LocalCommandExecutor implements CommandExecutor {
  readonly kind = 'local' as const

  execute(req: CommandExecutionRequest): Promise<CommandExecutionResult> {
    return new Promise((resolvePromise, rejectPromise) => {
      const env = buildSafeSubprocessEnv(req.env ?? process.env, req.role ?? 'member')
      const child = spawn(req.command, req.args ?? [], {
        cwd: req.cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let stdout = ''
      let stderr = ''
      let timedOut = false

      const timer = req.timeoutMs && req.timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true
            try { child.kill('SIGTERM') } catch { /* ignore */ }
          }, req.timeoutMs)
        : undefined

      const onAbort = () => {
        try { child.kill('SIGTERM') } catch { /* ignore */ }
      }
      req.signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', chunk => { stdout += chunk })
      child.stderr?.setEncoding('utf8')
      child.stderr?.on('data', chunk => { stderr += chunk })

      child.on('error', err => {
        if (timer) clearTimeout(timer)
        req.signal?.removeEventListener('abort', onAbort)
        rejectPromise(err)
      })
      child.on('close', exitCode => {
        if (timer) clearTimeout(timer)
        req.signal?.removeEventListener('abort', onAbort)
        resolvePromise({ exitCode, stdout, stderr, timedOut })
      })
    })
  }
}
