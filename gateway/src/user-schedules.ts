import { randomUUID } from 'node:crypto'
import { resolveCalendarInstant } from '../../core/lib/index.js'
import { ScheduleError, type ScheduleUiMeta } from '../../calendar/lib/index.js'
import type { EventInbox } from './event-inbox.ts'

export type UserScheduleRepeat = 'once' | 'daily' | 'weekdays' | 'weekly' | 'monthly'

export type UserScheduleInput = {
  title: string
  kind?: ScheduleUiMeta['kind']
  date?: string
  time?: string | null
  end?: string | null
  all_day?: boolean
  time_zone?: string
  repeat?: UserScheduleRepeat
  weekday?: number
  day_of_month?: number
  recurrence?: string | null
  instruction?: string
  location?: string
  notes?: string
  alerts?: string[]
  mode?: 'notify' | 'execute'
}

export type UserScheduleUpdateInput = Partial<UserScheduleInput> & {
  state?: 'active' | 'paused' | 'ended' | 'cancelled'
  scope?: 'once' | 'series'
  original_at?: string
  to?: string
}

const DEFAULT_TZ = 'Asia/Shanghai'
const BYDAY = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'] as const

const ALERT_MINUTES: Record<string, number> = {
  '开始时': 0,
  '开始前 5 分钟': 5,
  '开始前 15 分钟': 15,
  '开始前 30 分钟': 30,
  '开始前 1 小时': 60,
}

function normalizeTimeZone(tz?: string): string {
  const candidate = typeof tz === 'string' && tz.trim() ? tz.trim() : DEFAULT_TZ
  try {
    return new Intl.DateTimeFormat('en', { timeZone: candidate }).resolvedOptions().timeZone
  } catch {
    throw new ScheduleError('invalid_schedule_time_zone', 400)
  }
}

function todayInZone(timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date())
  const get = (type: string) => parts.find(p => p.type === type)?.value ?? '01'
  return `${get('year')}-${get('month')}-${get('day')}`
}

function parseRepeat(input: UserScheduleInput): UserScheduleRepeat {
  if (input.repeat && ['once', 'daily', 'weekdays', 'weekly', 'monthly'].includes(input.repeat)) {
    return input.repeat
  }
  const rec = typeof input.recurrence === 'string' ? input.recurrence.trim() : ''
  if (!rec || rec === '不重复') return 'once'
  if (rec === '每天' || /FREQ=DAILY/i.test(rec)) return 'daily'
  if (rec === '每周一至周五' || /BYDAY=MO,TU,WE,TH,FR/i.test(rec)) return 'weekdays'
  if (rec.startsWith('每周') || /FREQ=WEEKLY/i.test(rec)) return 'weekly'
  if (rec.startsWith('每月') || /FREQ=MONTHLY/i.test(rec)) return 'monthly'
  return 'once'
}

function buildRRule(input: UserScheduleInput, timeZone: string): string | null {
  const raw = typeof input.recurrence === 'string' ? input.recurrence.trim() : ''
  if (raw.includes('DTSTART') && raw.includes('RRULE:')) return raw
  const repeat = parseRepeat(input)
  if (repeat === 'once') return null

  const date = input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : todayInZone(timeZone)
  const hhmm = input.time && /^([01]\d|2[0-3]):[0-5]\d$/.test(input.time) ? input.time : '09:00'
  const dtstart = `DTSTART;TZID=${timeZone}:${date.replace(/-/g, '')}T${hhmm.replace(':', '')}00`

  if (repeat === 'daily') return `${dtstart}\nRRULE:FREQ=DAILY`
  if (repeat === 'weekdays') return `${dtstart}\nRRULE:FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR`
  if (repeat === 'weekly') {
    let wd = input.weekday
    if (typeof wd !== 'number' || !Number.isInteger(wd) || wd < 0 || wd > 6) {
      wd = new Date(`${date}T12:00:00Z`).getUTCDay()
    }
    return `${dtstart}\nRRULE:FREQ=WEEKLY;BYDAY=${BYDAY[wd]}`
  }
  let dom = input.day_of_month
  if (typeof dom !== 'number' || !Number.isInteger(dom) || dom < 1 || dom > 31) {
    dom = Number(date.slice(8, 10)) || 1
  }
  return `${dtstart}\nRRULE:FREQ=MONTHLY;BYMONTHDAY=${dom}`
}

function buildOneShotTime(input: UserScheduleInput, timeZone: string) {
  const date = input.date && /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : todayInZone(timeZone)
  const isAllDay = input.all_day === true || (!input.time && input.kind !== 'task')
  if (isAllDay) {
    return { kind: 'point', start: date, precision: 'all_day' } as const
  }
  const startClock = input.time && /^([01]\d|2[0-3]):[0-5]\d$/.test(input.time) ? input.time : '09:00'
  const endClock = input.end && /^([01]\d|2[0-3]):[0-5]\d$/.test(input.end) ? input.end : null
  if (endClock && endClock > startClock) {
    return {
      kind: 'interval',
      start: `${date}T${startClock}`,
      end: `${date}T${endClock}`,
      precision: 'minute',
      time_zone: timeZone,
    } as const
  }
  return {
    kind: 'point',
    start: `${date}T${startClock}`,
    precision: 'minute',
    time_zone: timeZone,
  } as const
}

function alertMinutesFromList(alerts?: string[]): number[] {
  if (!Array.isArray(alerts)) return []
  const mins: number[] = []
  for (const label of alerts) {
    if (typeof label !== 'string') continue
    if (label in ALERT_MINUTES) {
      mins.push(ALERT_MINUTES[label]!)
    }
  }
  return [...new Set(mins)]
}

function resolveStartInstant(date: string, hhmm: string, timeZone: string): string {
  const [hStr, mStr] = hhmm.split(':')
  const resolved = resolveCalendarInstant({
    D: date,
    H: Number(hStr),
    M: Number(mStr),
    time_zone: timeZone,
  })
  return resolved.at
}

export function createUserSchedule(inbox: EventInbox, raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ScheduleError('invalid_schedule_object', 400)
  }
  const input = raw as UserScheduleInput
  const title = typeof input.title === 'string' ? input.title.trim() : ''
  if (!title) throw new ScheduleError('invalid_schedule_field: title', 400)

  const kind: ScheduleUiMeta['kind'] =
    input.kind === 'reminder' || input.kind === 'task' ? input.kind : 'event'
  const timeZone = normalizeTimeZone(input.time_zone)
  const runId = inbox.ensureUiScheduleRun()
  const rrule = buildRRule(input, timeZone)
  const alerts = Array.isArray(input.alerts) ? input.alerts.filter((v): v is string => typeof v === 'string') : []
  const instruction = (typeof input.instruction === 'string' && input.instruction.trim())
    ? input.instruction.trim()
    : (kind === 'task' ? title : `提醒：${title}`)

  let created: Record<string, unknown>

  if (rrule) {
    const args: Record<string, unknown> = {
      title,
      recurrence: rrule,
      reminder: {
        mode: input.mode ?? (kind === 'task' ? 'execute' : 'notify'),
        instruction,
        timing: input.time ? `${input.time} (${timeZone})` : '按循环计划',
      },
      operation: `ui:create:${randomUUID()}`,
    }
    created = inbox.schedules.call(runId, 'schedule_create', args) as Record<string, unknown>
  } else {
    const time = buildOneShotTime(input, timeZone)
    const args: Record<string, unknown> = {
      title,
      time,
      operation: `ui:create:${randomUUID()}`,
    }
    const alertMins = alertMinutesFromList(alerts)
    const isMinute = time.precision === 'minute'
    if (kind === 'task' && isMinute) {
      const dueIso = resolveStartInstant(time.start.slice(0, 10), time.start.slice(11, 16), timeZone)
      const isFuture = Date.parse(dueIso) > Date.now()
      args.reminder = {
        mode: input.mode ?? 'execute',
        instruction,
        timing: `${time.start} (${timeZone})`,
        ...(isFuture ? { trigger: { at: dueIso, time_zone: timeZone } } : {}),
      }
    } else if (isMinute && (alertMins.length > 0 || kind === 'reminder')) {
      const minutesBefore = alertMins.length > 0 ? alertMins[0]! : 0
      const startIso = resolveStartInstant(time.start.slice(0, 10), time.start.slice(11, 16), timeZone)
      const dueMs = Date.parse(startIso) - minutesBefore * 60_000
      args.reminder = {
        mode: 'notify',
        instruction,
        timing: alerts[0] ?? '开始时',
        ...(dueMs > Date.now() ? { trigger: { before_start_minutes: minutesBefore, time_zone: timeZone } } : {}),
      }
    }
    created = inbox.schedules.call(runId, 'schedule_create', args) as Record<string, unknown>

    // If a calendar entry has a second alert, attach it as an additional reminder action
    if (isMinute && alertMins.length > 1 && typeof created.id === 'string') {
      const extraMin = alertMins[1]!
      const startIso = resolveStartInstant(time.start.slice(0, 10), time.start.slice(11, 16), timeZone)
      if (Date.parse(startIso) - extraMin * 60_000 > Date.now()) {
        inbox.schedules.call(runId, 'schedule_edit', {
          id: created.id,
          version: Number(created.version ?? 1),
          operation: `ui:add-alert:${randomUUID()}`,
          add_reminder: {
            mode: 'notify',
            instruction,
            timing: alerts[1] ?? `开始前 ${extraMin} 分钟`,
            trigger: { before_start_minutes: extraMin, time_zone: timeZone },
          },
        })
      }
    }
  }

  const scheduleId = String(created.id)
  inbox.schedules.writeUiMeta(scheduleId, {
    kind,
    location: typeof input.location === 'string' ? input.location : '',
    notes: typeof input.notes === 'string' ? input.notes : '',
    alerts,
  })

  return inbox.schedules.call(null, 'schedule_view', { id: scheduleId })
}

export function updateUserSchedule(inbox: EventInbox, id: string, raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ScheduleError('invalid_schedule_object', 400)
  }
  const input = raw as UserScheduleUpdateInput
  const current = inbox.schedules.call(null, 'schedule_view', { id }) as Record<string, unknown>
  let version = Number(current.version ?? 1)
  const runId = inbox.ensureUiScheduleRun()
  const isRecurring = !!current.recurrence
  const existingUi = (current.ui as ScheduleUiMeta | undefined) ?? { kind: 'event', location: '', notes: '', alerts: [] }

  // Mode switches must precede any partial update and retain the same schedule ID.
  const repeatSpecified = input.repeat !== undefined || input.recurrence !== undefined
  const wantsRecurring = repeatSpecified ? parseRepeat(input as UserScheduleInput) !== 'once' : isRecurring
  if (repeatSpecified && wantsRecurring !== isRecurring) {
    if (input.scope === 'once') {
      throw new ScheduleError('mode_conversion_requires_series_scope')
    }
    const occurrence = Array.isArray(current.occurrences) ? (current.occurrences[0] as Record<string, unknown>) : undefined
    const effective = (occurrence?.effective as Record<string, unknown> | undefined) ?? {}
    const zone = normalizeTimeZone(input.time_zone ?? (effective.time_zone as string | undefined))
    const start = typeof effective.start === 'string' ? effective.start : ''
    const end = typeof effective.end === 'string' ? effective.end : ''
    const merged: UserScheduleInput = {
      ...input,
      title: typeof input.title === 'string' ? input.title.trim() : String(current.title),
      kind: input.kind ?? existingUi.kind,
      date: input.date ?? (start ? start.slice(0, 10) : todayInZone(zone)),
      time: input.time !== undefined ? input.time : start.length >= 16 ? start.slice(11, 16) : null,
      end: input.end !== undefined ? input.end : end.length >= 16 ? end.slice(11, 16) : null,
      all_day: input.all_day ?? (effective.precision === 'all_day' || effective.precision === 'date'),
      time_zone: zone,
      alerts: input.alerts ?? existingUi.alerts,
    }
    if (!merged.title) throw new ScheduleError('invalid_schedule_field: title')
    const instruction =
      typeof input.instruction === 'string' && input.instruction.trim()
        ? input.instruction.trim()
        : merged.kind === 'task'
          ? merged.title
          : `提醒：${merged.title}`
    const rule = wantsRecurring ? buildRRule(merged, zone) : null
    const time = rule ? undefined : buildOneShotTime(merged, zone)
    const actions: Record<string, unknown>[] = []
    if (rule) {
      actions.push({
        instruction,
        timing: merged.time ? `${merged.time} (${zone})` : '按循环计划',
        mode: input.mode ?? (merged.kind === 'task' ? 'execute' : 'notify'),
      })
    } else if (time?.precision === 'minute') {
      const instant = resolveStartInstant(time.start.slice(0, 10), time.start.slice(11, 16), zone)
      if (merged.kind === 'task') {
        actions.push({
          instruction,
          timing: time.start,
          mode: input.mode ?? 'execute',
          ...(Date.parse(instant) > Date.now() ? { trigger: { at: instant, time_zone: zone } } : {}),
        })
      } else {
        const minutes = alertMinutesFromList(merged.alerts ?? [])
        for (const before of minutes.length ? minutes : merged.kind === 'reminder' ? [0] : []) {
          actions.push({
            instruction,
            timing: before ? `开始前 ${before} 分钟` : '开始时',
            mode: 'notify',
            ...(Date.parse(instant) - before * 60000 > Date.now()
              ? { trigger: { before_start_minutes: before, time_zone: zone } }
              : {}),
          })
        }
      }
    }
    return inbox.schedules.convertUserMode(runId, id, version, {
      title: merged.title,
      ...(rule ? { recurrence: rule } : {}),
      ...(time ? { time } : {}),
      actions,
      ...(input.state ? { state: input.state } : {}),
      ui: {
        kind: merged.kind!,
        location: input.location ?? existingUi.location,
        notes: input.notes ?? existingUi.notes,
        alerts: merged.alerts ?? [],
      },
    })
  }

  // 1. State transition (must be its own edit call per Schedules invariants)
  if (input.state && input.state !== current.state) {
    const res = inbox.schedules.call(runId, 'schedule_edit', {
      id,
      version,
      operation: `ui:state:${randomUUID()}`,
      state: input.state,
    }) as Record<string, unknown>
    version = Number(res.version ?? version + 1)
  }

  // 2. One-off occurrence move on a recurring schedule
  if (isRecurring && input.scope === 'once' && input.original_at && input.to) {
    const res = inbox.schedules.call(runId, 'schedule_edit', {
      id,
      version,
      operation: `ui:move-once:${randomUUID()}`,
      period_exception: {
        action: 'move',
        original_at: input.original_at,
        to: input.to,
      },
    }) as Record<string, unknown>
    version = Number(res.version ?? version + 1)
    return inbox.schedules.call(null, 'schedule_view', { id })
  }

  // 3. Title / Time updates
  const currentOccurrence = Array.isArray(current.occurrences) ? (current.occurrences[0] as Record<string, unknown>) : undefined
  const currentTime = (currentOccurrence?.effective as Record<string, unknown> | undefined) ?? {}
  const currentRule = current.recurrence as Record<string, unknown> | undefined
  const timeZone = normalizeTimeZone(
    input.time_zone ?? (currentRule?.zone as string | undefined) ?? (currentTime.time_zone as string | undefined),
  )
  const titleChanged = typeof input.title === 'string' && input.title.trim() && input.title.trim() !== current.title
  const wantsTimeUpdate = !isRecurring && (input.date !== undefined || input.time !== undefined || input.end !== undefined || input.all_day !== undefined)

  if (titleChanged || wantsTimeUpdate) {
    const editArgs: Record<string, unknown> = {
      id,
      version,
      operation: `ui:edit:${randomUUID()}`,
    }
    if (titleChanged) editArgs.title = input.title!.trim()
    if (wantsTimeUpdate) {
      const occ = Array.isArray(current.occurrences) ? (current.occurrences[0] as Record<string, unknown> | undefined) : undefined
      const eff = (occ?.effective as Record<string, unknown> | undefined) ?? {}
      const effStart = typeof eff.start === 'string' ? eff.start : ''
      const effEnd = typeof eff.end === 'string' ? eff.end : ''
      const mergedInput: UserScheduleInput = {
        title: (input.title ?? String(current.title ?? '')).trim(),
        kind: input.kind ?? existingUi.kind,
        date: input.date ?? (effStart ? effStart.slice(0, 10) : todayInZone(timeZone)),
        time: input.time !== undefined ? input.time : (effStart.length >= 16 ? effStart.slice(11, 16) : null),
        end: input.end !== undefined ? input.end : (effEnd.length >= 16 ? effEnd.slice(11, 16) : null),
        ...(input.all_day !== undefined ? { all_day: input.all_day } : {}),
        time_zone: timeZone,
      }
      editArgs.time = buildOneShotTime(mergedInput, timeZone)
    }
    const res = inbox.schedules.call(runId, 'schedule_edit', editArgs) as Record<string, unknown>
    version = Number(res.version ?? version + 1)
  }

  // 4. Recurring rule change when editing series repeat/time
  if (isRecurring && (input.repeat !== undefined || input.recurrence !== undefined || input.time !== undefined || input.date !== undefined || input.weekday !== undefined || input.day_of_month !== undefined)) {
    const rec = current.recurrence as Record<string, unknown>
    const nextAt = typeof rec.next_at === 'string' ? rec.next_at : null
    const start = typeof currentTime.start === 'string' ? currentTime.start : ''
    const date = input.date ?? (start ? start.slice(0, 10) : todayInZone(timeZone))
    const time = input.time ?? (start.length >= 16 ? start.slice(11, 16) : '09:00')
    const priorRepeat = parseRepeat({ title: '', recurrence: String(rec.expression) })
    const samePattern =
      (!repeatSpecified || parseRepeat(input as UserScheduleInput) === priorRepeat) &&
      input.weekday === undefined &&
      input.day_of_month === undefined &&
      !(typeof input.recurrence === 'string' && input.recurrence.includes('RRULE:'))
    const unchangedTime = date === start.slice(0, 10) && time === start.slice(11, 16) && timeZone === rec.zone
    const nextRule = samePattern
      ? unchangedTime
        ? String(rec.expression)
        : String(rec.expression).replace(
            /^DTSTART[^\n]*/,
            `DTSTART;TZID=${timeZone}:${date.replace(/-/g, '')}T${time.replace(':', '')}00`,
          )
      : buildRRule(
          {
            title: String(input.title ?? current.title ?? ''),
            date,
            time,
            ...(input.repeat !== undefined ? { repeat: input.repeat } : {}),
            ...(input.recurrence !== undefined ? { recurrence: input.recurrence } : {}),
            ...(!repeatSpecified ? { repeat: priorRepeat } : {}),
            ...(input.weekday !== undefined ? { weekday: input.weekday } : {}),
            ...(input.day_of_month !== undefined ? { day_of_month: input.day_of_month } : {}),
          },
          timeZone,
        )
    if (nextAt && nextRule && nextRule !== rec.expression) {
      const res = inbox.schedules.call(runId, 'schedule_edit', {
        id,
        version,
        operation: `ui:rule:${randomUUID()}`,
        rule_change: {
          from: nextAt,
          recurrence: nextRule,
        },
      }) as Record<string, unknown>
      version = Number(res.version ?? version + 1)
    }
  }

  // 5. Update alerts or instruction on one-shot items by replacing recorded actions when changed
  const alertsProvided = Array.isArray(input.alerts)
  const instructionProvided = typeof input.instruction === 'string' && input.instruction.trim().length > 0
  if (!isRecurring && (alertsProvided || instructionProvided)) {
    const refreshed = inbox.schedules.call(null, 'schedule_view', { id }) as Record<string, unknown>
    const actions = Array.isArray(refreshed.actions) ? (refreshed.actions as Record<string, unknown>[]) : []
    const recorded = actions.filter(a => a.state === 'recorded' && typeof a.id === 'string')
    const occ = Array.isArray(refreshed.occurrences) ? (refreshed.occurrences[0] as Record<string, unknown> | undefined) : undefined
    const eff = (occ?.effective as Record<string, unknown> | undefined) ?? null
    const isMinute = eff && eff.precision === 'minute' && typeof eff.start === 'string' && eff.start.length >= 16

    for (const old of recorded) {
      const res = inbox.schedules.call(runId, 'schedule_edit', {
        id,
        version,
        operation: `ui:cancel-action:${randomUUID()}`,
        cancel_reminder: String(old.id),
      }) as Record<string, unknown>
      version = Number(res.version ?? version + 1)
    }

    const kind = input.kind ?? existingUi.kind
    const nextAlerts = alertsProvided ? input.alerts! : existingUi.alerts
    const instruction = instructionProvided ? input.instruction!.trim() : (kind === 'task' ? String(refreshed.title) : `提醒：${String(refreshed.title)}`)

    if (isMinute) {
      const startDate = String(eff.start).slice(0, 10)
      const startClock = String(eff.start).slice(11, 16)
      const tz = typeof eff.time_zone === 'string' ? eff.time_zone : timeZone
      const startIso = resolveStartInstant(startDate, startClock, tz)
      if (kind === 'task') {
        const res = inbox.schedules.call(runId, 'schedule_edit', {
          id,
          version,
          operation: `ui:add-task-action:${randomUUID()}`,
          add_reminder: {
            mode: input.mode ?? 'execute',
            instruction,
            timing: `${startDate}T${startClock} (${tz})`,
            ...(Date.parse(startIso) > Date.now() ? { trigger: { at: startIso, time_zone: tz } } : {}),
          },
        }) as Record<string, unknown>
        version = Number(res.version ?? version + 1)
      } else {
        const mins = alertMinutesFromList(nextAlerts)
        const targets = mins.length > 0 ? mins : (kind === 'reminder' ? [0] : [])
        for (const m of targets) {
          if (Date.parse(startIso) - m * 60_000 <= Date.now()) continue
          const res = inbox.schedules.call(runId, 'schedule_edit', {
            id,
            version,
            operation: `ui:add-alert:${randomUUID()}`,
            add_reminder: {
              mode: 'notify',
              instruction,
              timing: m === 0 ? '开始时' : `开始前 ${m} 分钟`,
              trigger: { before_start_minutes: m, time_zone: tz },
            },
          }) as Record<string, unknown>
          version = Number(res.version ?? version + 1)
        }
      }
    }
  }

  // 6. Persist UI metadata if any meta field was supplied
  if (input.kind !== undefined || input.location !== undefined || input.notes !== undefined || input.alerts !== undefined) {
    inbox.schedules.writeUiMeta(id, {
      ...(input.kind !== undefined ? { kind: input.kind } : {}),
      ...(input.location !== undefined ? { location: input.location } : {}),
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      ...(input.alerts !== undefined ? { alerts: input.alerts } : {}),
    })
  }

  return inbox.schedules.call(null, 'schedule_view', { id })
}

export function deleteUserSchedule(
  inbox: EventInbox,
  id: string,
  options?: { scope?: 'once' | 'series'; original_at?: string },
) {
  const current = inbox.schedules.call(null, 'schedule_view', { id }) as Record<string, unknown>
  const version = Number(current.version ?? 1)
  const runId = inbox.ensureUiScheduleRun()
  const isRecurring = !!current.recurrence

  if (isRecurring && options?.scope === 'once' && options.original_at) {
    inbox.schedules.call(runId, 'schedule_edit', {
      id,
      version,
      operation: `ui:skip-once:${randomUUID()}`,
      period_exception: {
        action: 'skip',
        original_at: options.original_at,
      },
    })
    return inbox.schedules.call(null, 'schedule_view', { id })
  }

  if (current.state !== 'cancelled') {
    inbox.schedules.call(runId, 'schedule_edit', {
      id,
      version,
      operation: `ui:delete:${randomUUID()}`,
      state: 'cancelled',
    })
  }
  return { id, state: 'cancelled' }
}
