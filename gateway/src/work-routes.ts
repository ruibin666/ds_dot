import type { IncomingMessage } from 'node:http'
import { join } from 'node:path'
import { EventInbox, type EventInput, type SourceInput } from './event-inbox.ts'
import type { BotQueue } from './queue.ts'
import { readJsonBody } from './request-body.ts'
import { createUserSchedule, deleteUserSchedule, updateUserSchedule } from './user-schedules.ts'

export type TraceReader = (botDirectory: string, session: string | null, id: string, step?: number) => Promise<unknown>

export type WorkRouteContext = {
  root: string
  req: IncomingMessage
  account: string
  botId: string
  queue: BotQueue
  traceReader: TraceReader | undefined
  reply: (status: number, body: unknown) => void
  fail: (status: number, code: string) => void
}

const inboxSources = '/api/v1/inbox/sources'
const inboxEvents = '/api/v1/inbox/events'
const inboxItem = /^\/api\/v1\/inbox\/events\/([a-f0-9-]{36})$/

/** Authentication and HTTP method enforcement remain in the listener. */
export function matchWorkRoute(path: string) {
  const eventId = inboxItem.exec(path)?.[1]
  const runsPath = '/api/v1/inbox/runs'
  const runId = /^\/api\/v1\/inbox\/runs\/([a-f0-9-]{36})$/.exec(path)?.[1]
  const stopId = /^\/api\/v1\/inbox\/runs\/([a-f0-9-]{36})\/stop$/.exec(path)?.[1]
  const progressId = /^\/api\/v1\/inbox\/events\/([a-f0-9-]{36})\/progress$/.exec(path)?.[1]
  const scheduleList = path === '/api/v1/schedules'
  const scheduleId = /^\/api\/v1\/schedules\/([a-f0-9-]{36})$/.exec(path)?.[1]
  const listTimers = path === '/api/v1/timers'
  const timerId = /^\/api\/v1\/timers\/([a-f0-9-]{36})$/.exec(path)?.[1]
  const listTasks = path === '/api/v1/inbox/tasks'
  const taskId = /^\/api\/v1\/inbox\/tasks\/([a-f0-9-]{36})$/.exec(path)?.[1]
  const taskCancelId = /^\/api\/v1\/inbox\/tasks\/([a-f0-9-]{36})\/cancel$/.exec(path)?.[1]

  const diagnostic =
    !!stopId || scheduleList || !!scheduleId || !!taskId || !!taskCancelId || listTasks || listTimers || !!timerId || path === runsPath || !!runId || !!progressId
  const inboxCollection = path === inboxSources || path === inboxEvents
  const method =
    stopId || taskCancelId
      ? 'POST'
      : scheduleList
        ? 'GET, POST'
        : scheduleId
          ? 'GET, PATCH, DELETE'
          : inboxCollection
            ? 'GET, POST'
            : diagnostic || eventId
              ? 'GET'
              : undefined
  if (!method) return undefined

  return {
    method,
    async handle({ root, req, account, botId, queue, traceReader, reply, fail }: WorkRouteContext) {
      const bot = botId
      if (![account, bot].every(id => /^[a-zA-Z0-9_-]+$/.test(id))) {
        throw new Error('Invalid storage owner')
      }
      const accountDirectory = join(root, 'accounts', account)
      const params = new URLSearchParams(req.url?.slice(path.length))
      const listEvents = req.method === 'GET' && path === inboxEvents
      for (const [key, value] of params) {
        if (scheduleId && ['entry', 'history_before', 'history_limit', 'periods_before', 'section', 'period_due', 'period_date', 'versions_before', 'scope', 'original_at'].includes(key) && params.getAll(key).length === 1) continue
        if (scheduleList && ['cursor', 'limit', 'from', 'through', 'title', 'state', 'view', 'action', 'work_id'].includes(key) && params.getAll(key).length === 1) continue
        if (taskId && ['execution_id', 'step'].includes(key) && params.getAll(key).length === 1) continue
        if (listTasks && ['status', 'limit', 'cursor'].includes(key) && params.getAll(key).length === 1) continue
        if (listEvents && key === 'include' && value === 'receipt' && params.getAll(key).length === 1) continue
        if (!(listEvents || listTimers) || !['after', 'limit'].includes(key) || !/^\d+$/.test(value) || params.getAll(key).length !== 1) {
          return fail(400, 'invalid_request')
        }
      }

      let body: unknown
      if ((req.method === 'POST' || req.method === 'PATCH') && !stopId && !taskCancelId) {
        if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
          return fail(415, 'unsupported_media_type')
        }
        body = await readJsonBody(req, 65536)
      } else if (taskCancelId && req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'application/json') {
        body = await readJsonBody(req, 8192).catch(() => ({}))
      }

      using inbox = new EventInbox({ accountDirectory, botDirectory: join(accountDirectory, 'bots', bot) })
      if (stopId) return reply(200, inbox.stopResponse(stopId))
      if (taskCancelId) {
        const reason =
          body && typeof body === 'object' && 'reason' in body && typeof (body as { reason?: unknown }).reason === 'string'
            ? (body as { reason: string }).reason
            : undefined
        return reply(200, inbox.cancelTaskByUser(taskCancelId, reason))
      }
      if (scheduleId) {
        if (req.method === 'PATCH') {
          const updated = updateUserSchedule(inbox, scheduleId, body)
          queue.wake(bot)
          return reply(200, updated)
        }
        if (req.method === 'DELETE') {
          const scope = params.get('scope') === 'once' ? 'once' : 'series'
          const originalAt = params.get('original_at') ?? undefined
          const deleted = deleteUserSchedule(inbox, scheduleId, { scope, ...(originalAt ? { original_at: originalAt } : {}) })
          queue.wake(bot)
          return reply(200, deleted)
        }
        const args: Record<string, unknown> = { id: scheduleId, ...Object.fromEntries(params) }
        if (params.has('versions_before')) args.versions_before = Number(params.get('versions_before'))
        if (params.has('history_limit')) args.history_limit = Number(params.get('history_limit'))
        return reply(200, inbox.schedules.call(null, 'schedule_view', args))
      }
      if (scheduleList) {
        if (req.method === 'POST') {
          const created = createUserSchedule(inbox, body)
          queue.wake(bot)
          return reply(201, created)
        }
        const filters: Record<string, unknown> = Object.fromEntries(params)
        for (const key of ['cursor', 'limit']) {
          if (params.has(key)) {
            if (!/^\d+$/.test(params.get(key)!)) return fail(400, 'invalid_request')
            filters[key] = Number(params.get(key))
          }
        }
        return reply(200, inbox.schedules.call(null, 'schedule_list', filters))
      }
      if (listTimers) return reply(200, inbox.timers.list(Number(params.get('after') ?? 0), Number(params.get('limit') ?? 50)))
      if (timerId) return reply(200, inbox.timers.get(timerId))
      if (taskId) {
        return reply(
          200,
          await inbox.taskDetail(
            taskId,
            (session, id, step) => traceReader?.(join(accountDirectory, 'bots', bot), session, id, step) ?? Promise.resolve({ available: false }),
            params.get('execution_id') ?? undefined,
            params.has('step') ? Number(params.get('step')) : undefined,
          ),
        )
      }
      if (listTasks && params.size) {
        return reply(200, inbox.listTasks(params.get('status') ?? 'all', Number(params.get('limit') ?? 10), params.get('cursor') ?? ''))
      }
      if (listTasks) return reply(200, inbox.taskSnapshots())
      if (path === runsPath) return reply(200, inbox.runs())
      if (runId) return reply(200, inbox.describeRun(runId))
      if (progressId) return reply(200, inbox.receipt(progressId))
      if (eventId) return reply(200, inbox.get(eventId))
      if (path === inboxSources) return reply(200, req.method === 'POST' ? inbox.registerSource(body as SourceInput) : inbox.sources())
      if (listEvents) return reply(200, inbox.list(Number(params.get('after') ?? 0), Number(params.get('limit') ?? 50), params.has('include')))
      const event = inbox.append(body as EventInput, 'gateway')
      queue.wake(event.bot_id)
      return reply(200, event)
    },
  }
}
