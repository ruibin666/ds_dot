import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export type QuietHours = {
  enabled: boolean
  start: string
  end: string
  timeZone: string
}

export type AccountProactiveConfig = {
  enabled: boolean
  maxDailyProactive: number
  quietHours: QuietHours
}

export const DEFAULT_ACCOUNT_PROACTIVE: AccountProactiveConfig = {
  enabled: true,
  maxDailyProactive: 5,
  quietHours: {
    enabled: true,
    start: '23:00',
    end: '07:00',
    timeZone: 'Asia/Shanghai',
  },
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/

function validTime(value: unknown, fallback: string): string {
  return typeof value === 'string' && HHMM.test(value) ? value : fallback
}

function validTimeZone(value: unknown, fallback: string): string {
  if (typeof value !== 'string' || !value.trim()) return fallback
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date())
    return value
  } catch {
    return fallback
  }
}

function normalizeProactive(
  raw: Record<string, unknown>,
  base: AccountProactiveConfig = DEFAULT_ACCOUNT_PROACTIVE,
): AccountProactiveConfig {
  const qh =
    raw.quietHours && typeof raw.quietHours === 'object' && !Array.isArray(raw.quietHours)
      ? (raw.quietHours as Record<string, unknown>)
      : {}
  return {
    enabled: typeof raw.enabled === 'boolean' ? raw.enabled : base.enabled,
    maxDailyProactive:
      typeof raw.maxDailyProactive === 'number' &&
      Number.isInteger(raw.maxDailyProactive) &&
      raw.maxDailyProactive >= 0 &&
      raw.maxDailyProactive <= 50
        ? raw.maxDailyProactive
        : base.maxDailyProactive,
    quietHours: {
      enabled: typeof qh.enabled === 'boolean' ? qh.enabled : base.quietHours.enabled,
      start: validTime(qh.start, base.quietHours.start),
      end: validTime(qh.end, base.quietHours.end),
      timeZone: validTimeZone(qh.timeZone, base.quietHours.timeZone),
    },
  }
}

/**
 * Read account-scoped proactive configuration from `accounts/<accountId>/proactive.json`.
 */
export function readAccountProactiveConfig(accountDirectory: string): AccountProactiveConfig {
  const file = join(accountDirectory, 'proactive.json')
  if (!existsSync(file)) return structuredClone(DEFAULT_ACCOUNT_PROACTIVE)
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8'))
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return structuredClone(DEFAULT_ACCOUNT_PROACTIVE)
    return normalizeProactive(raw as Record<string, unknown>)
  } catch {
    return structuredClone(DEFAULT_ACCOUNT_PROACTIVE)
  }
}

export function writeAccountProactiveConfig(accountDirectory: string, input: unknown): AccountProactiveConfig {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw Object.assign(new Error('Invalid proactive configuration'), { status: 400, code: 'invalid_request' })
  }
  const current = readAccountProactiveConfig(accountDirectory)
  const next = normalizeProactive(input as Record<string, unknown>, current)
  mkdirSync(accountDirectory, { recursive: true, mode: 0o700 })
  writeFileSync(join(accountDirectory, 'proactive.json'), JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
  return next
}

export function ensureAccountProactiveConfig(accountDirectory: string): AccountProactiveConfig {
  const file = join(accountDirectory, 'proactive.json')
  if (!existsSync(file)) {
    mkdirSync(accountDirectory, { recursive: true, mode: 0o700 })
    writeFileSync(file, JSON.stringify(DEFAULT_ACCOUNT_PROACTIVE, null, 2) + '\n', { mode: 0o600 })
  }
  return readAccountProactiveConfig(accountDirectory)
}

function parseMinutes(hhmm: string): number {
  const [h, m] = hhmm.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

function localMinutesInZone(now: Date, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(now)
  const h = Number(parts.find(p => p.type === 'hour')?.value ?? '0') % 24
  const m = Number(parts.find(p => p.type === 'minute')?.value ?? '0')
  return h * 60 + m
}

export function isInQuietHours(quietHours: QuietHours, now = new Date()): boolean {
  if (!quietHours.enabled) return false
  const start = parseMinutes(quietHours.start)
  const end = parseMinutes(quietHours.end)
  if (start === end) return false
  const current = localMinutesInZone(now, quietHours.timeZone)
  return start < end ? current >= start && current < end : current >= start || current < end
}

export type ProactiveGateDecision =
  | { allowed: true }
  | { allowed: false; reason: 'proactive_disabled' | 'quiet_hours' | 'daily_limit_reached'; deferMinutes?: number }

export function evaluateProactiveGate(
  config: AccountProactiveConfig,
  todayNotifiedCount: number,
  priority: 'low' | 'normal' | 'high' = 'normal',
  now = new Date(),
): ProactiveGateDecision {
  if (!config.enabled) {
    return { allowed: false, reason: 'proactive_disabled' }
  }
  if (priority === 'high') {
    return { allowed: true }
  }
  if (isInQuietHours(config.quietHours, now)) {
    return { allowed: false, reason: 'quiet_hours', deferMinutes: 30 }
  }
  if (todayNotifiedCount >= config.maxDailyProactive) {
    return { allowed: false, reason: 'daily_limit_reached', deferMinutes: 60 }
  }
  return { allowed: true }
}
