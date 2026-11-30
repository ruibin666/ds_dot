import type { DatabaseSync } from 'node:sqlite'
import { InboxError, type DispatchRequest, type Ingress } from './types.ts'

const BATCH_WINDOW_MS = 500

function invalid(message: string): never {
  throw new InboxError(400, 'invalid_dispatch', message)
}

export function resolveCalendarInstant(value: unknown, savedZone?: string) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    invalid('Expected {D,H,M,time_zone?}')
  }
  const { D, H, M, time_zone = savedZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone } =
    value as Record<string, unknown>
  if (
    Object.keys(value).some(key => !['D', 'H', 'M', 'time_zone'].includes(key)) ||
    typeof D !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}$/.test(D) ||
    typeof H !== 'number' ||
    !Number.isInteger(H) ||
    H < 0 ||
    H > 23 ||
    typeof M !== 'number' ||
    !Number.isInteger(M) ||
    M < 0 ||
    M > 59 ||
    typeof time_zone !== 'string'
  ) {
    invalid('Invalid calendar fields')
  }
  const wall = D + 'T' + String(H).padStart(2, '0') + ':' + String(M).padStart(2, '0') + ':00'
  const nominal = Date.parse(wall + 'Z')
  if (!Number.isFinite(nominal) || new Date(nominal).toISOString().slice(0, 19) !== wall) {
    invalid('Invalid calendar date')
  }
  let format: Intl.DateTimeFormat
  try {
    format = new Intl.DateTimeFormat('sv-SE', {
      timeZone: time_zone,
      dateStyle: 'short',
      timeStyle: 'medium',
      hourCycle: 'h23',
    })
  } catch {
    invalid('Invalid time_zone')
  }
  const local = (time: number) => format.format(time).replace(' ', 'T')
  const matches = new Set<number>()
  for (const probe of [nominal - 86400000, nominal, nominal + 86400000]) {
    const instant = nominal - (Date.parse(local(probe) + 'Z') - probe)
    if (Number.isFinite(instant) && local(instant) === wall) matches.add(instant)
  }
  if (matches.size !== 1) {
    invalid('Nonexistent or ambiguous local time; supply an explicit UTC calendar time')
  }
  return {
    value: JSON.stringify({ D, H, M, time_zone: format.resolvedOptions().timeZone }),
    at: new Date([...matches][0]!).toISOString(),
  }
}

export function assignDispatch(
  db: DatabaseSync,
  bot: string,
  eventId: string,
  received: string,
  ingress: Ingress,
  request: DispatchRequest,
  prior: boolean,
) {
  if (prior && request.dispatch_mode === undefined && request.dispatch_value === undefined) return
  const saved = prior
    ? db
        .prepare(
          `SELECT dispatch_mode, dispatch_value FROM harness_inputs WHERE event_id = ?
           UNION ALL SELECT dispatch_mode, dispatch_value FROM run_events WHERE event_id = ?`,
        )
        .get(eventId, eventId)
    : undefined
  const mode =
    request.dispatch_mode === undefined ? (ingress === 'gateway' ? 'immediate' : 'batch') : request.dispatch_mode
  let value: string | null = null
  let at = received
  let window: string | null = null

  if (mode === 'scheduled') {
    const stored = saved?.dispatch_value ? JSON.parse(String(saved.dispatch_value)) : null
    const result = resolveCalendarInstant(request.dispatch_value, stored?.time_zone)
    at = result.at
    value = result.value
  } else if (mode === 'delayed') {
    const seconds = request.dispatch_value
    if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds < 0) {
      invalid('Expected nonnegative seconds')
    }
    const date = new Date(Date.parse(received) + seconds * 1000)
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() > 9999) {
      invalid('Delay out of range')
    }
    at = date.toISOString()
    value = String(seconds)
  } else if ((mode !== 'batch' && mode !== 'immediate') || request.dispatch_value != null) {
    invalid('Invalid dispatch mode or value')
  }

  if (prior) {
    if (!saved || mode !== saved.dispatch_mode || value !== saved.dispatch_value) {
      throw new InboxError(409, 'event_conflict', 'Conflicting dispatch')
    }
    return
  }

  if (mode === 'batch') {
    const last = db
      .prepare(
        `SELECT h.window_id, h.eligible_at FROM events e JOIN harness_inputs h ON h.event_id = e.id
         WHERE e.bot_id = ? AND h.window_id IS NOT NULL AND h.eligible_at > ? ORDER BY e.sequence DESC LIMIT 1`,
      )
      .get(bot, received)
    window = last ? String(last.window_id) : eventId
    at = last ? String(last.eligible_at) : new Date(Date.parse(received) + BATCH_WINDOW_MS).toISOString()
  } else if (mode === 'immediate') {
    db.prepare(
      `UPDATE harness_inputs SET eligible_at = ? WHERE window_id IS NOT NULL AND eligible_at > ?
       AND event_id IN (SELECT id FROM events WHERE bot_id = ?)`,
    ).run(received, received, bot)
  }

  db.prepare(
    'INSERT INTO harness_inputs(event_id, dispatch_mode, dispatch_value, eligible_at, window_id) VALUES(?, ?, ?, ?, ?)',
  ).run(eventId, mode, value, at, window)
}

export function nextEligibleTimestamp(db: DatabaseSync, bot: string): number | undefined {
  const row = db
    .prepare(
      `SELECT min(h.eligible_at) AS next FROM harness_inputs h JOIN events e ON e.id = h.event_id
       WHERE e.bot_id = ?`,
    )
    .get(bot)
  const retry = db
    .prepare(
      `SELECT min(i.retry_at) AS at FROM immediate_responses i JOIN runs r ON r.id = i.run_id
       WHERE r.bot_id = ? AND r.status = 'running' AND r.error_code = 'outbox_pending'`,
    )
    .get(bot)
  const at = Math.min(
    row?.next ? Date.parse(String(row.next)) : Infinity,
    retry?.at ? Number(retry.at) : Infinity,
  )
  return Number.isFinite(at) ? at : undefined
}
