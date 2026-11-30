import { readAccountProactiveConfig, writeAccountProactiveConfig, type AccountProactiveConfig } from '../../dsh-cli/packages/personal-agent/lib/proactive/account-proactive.js'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { join } from 'node:path'
import {
  readBotAvatar,
  readBotProfile,
  saveBotAvatar,
  writeBotProfile,
  type BotProfileConfig,
} from '../../core/lib/index.js'
import { pluginStateRevision } from './plugins.ts'
import { openIdentity } from './identity.ts'
import { chatSource, EventInbox } from './event-inbox.ts'

export type DotProfileConfig = BotProfileConfig

export function readDotProfile(root: string, account: string, bot: string): DotProfileConfig {
  const botDirectory = join(root, 'accounts', account, 'bots', bot)
  let fallbackName = ''
  try {
    using db = openIdentity(root)
    const row = db.prepare('SELECT display_name FROM bots WHERE id = ? AND account_id = ?').get(bot, account)
    if (typeof row?.display_name === 'string' && row.display_name.trim()) fallbackName = row.display_name.trim()
  } catch { /* ignore */ }
  const profile = readBotProfile(botDirectory, fallbackName)
  const avatar = readBotAvatar(botDirectory)
  return {
    ...profile,
    avatarUrl: avatar ? avatar.dataUrl : profile.avatarUrl,
  }
}

export function writeDotProfile(root: string, account: string, bot: string, input: unknown): DotProfileConfig {
  const botDirectory = join(root, 'accounts', account, 'bots', bot)
  const saved = writeBotProfile(botDirectory, input)
  try {
    using db = openIdentity(root)
    db.prepare('UPDATE bots SET display_name = ? WHERE id = ? AND account_id = ?').run(saved.name, bot, account)
  } catch { /* ignore */ }
  const avatar = readBotAvatar(botDirectory)
  return {
    ...saved,
    avatarUrl: avatar ? avatar.dataUrl : saved.avatarUrl,
  }
}

export function uploadDotAvatar(root: string, account: string, bot: string, mediaType: string, bytes: Buffer): DotProfileConfig {
  const botDirectory = join(root, 'accounts', account, 'bots', bot)
  const saved = saveBotAvatar(botDirectory, mediaType, bytes)
  const avatarRef = `/api/v1/bots/${bot}/avatar?v=${Date.now()}`
  try {
    using db = openIdentity(root)
    db.prepare('UPDATE bots SET avatar_url = ? WHERE id = ? AND account_id = ?').run(saved.dataUrl, bot, account)
  } catch { /* ignore */ }
  writeBotProfile(botDirectory, { avatarUrl: avatarRef })
  return readDotProfile(root, account, bot)
}

export function readDotAvatarBinary(root: string, account: string, bot: string) {
  return readBotAvatar(join(root, 'accounts', account, 'bots', bot))
}

export function readAccountProactive(root: string, account: string): AccountProactiveConfig {
  return readAccountProactiveConfig(join(root, 'accounts', account))
}

export function writeAccountProactive(root: string, account: string, input: unknown): AccountProactiveConfig {
  return writeAccountProactiveConfig(join(root, 'accounts', account), input)
}

export type TypingSnapshot = {
  bot_id: string
  active: boolean
  run_id: string | null
}

export function readTypingSnapshot(root: string, account: string, bot: string): TypingSnapshot {
  const accountDirectory = join(root, 'accounts', account)
  const botDirectory = join(accountDirectory, 'bots', bot)
  using inbox = new EventInbox({ accountDirectory, botDirectory })
  const runs = inbox.runs()
  const activeRun = runs.find(r => !r.task_id && r.error_code !== 'approval_pending' && (r.status === 'running' || r.status === 'claimed'))
  if (!activeRun || typeof activeRun.id !== 'string') return { bot_id: bot, active: false, run_id: null }
  const runId = activeRun.id
  try {
    const detail = inbox.run(runId)
    const first = detail.events[0]
    const isUserFacing =
      first &&
      ((first.source_id === chatSource && first.type === 'chat.message') ||
        inbox.isOutboxDelivery(first) ||
        inbox.isScheduleWork(first))
    if (!isUserFacing) return { bot_id: bot, active: false, run_id: null }
    return { bot_id: bot, active: true, run_id: runId }
  } catch {
    return { bot_id: bot, active: false, run_id: null }
  }
}

function writeSse(res: ServerResponse, event: string, data: unknown, id?: string) {
  if (res.writableEnded || res.destroyed) return
  if (res.writableLength > 256 * 1024) { res.destroy(); return }
  res.write(`${id ? `id: ${id}\n` : ''}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
}

export function handleEventStream(
  req: IncomingMessage,
  res: ServerResponse,
  root: string,
  account: string,
  bot: string,
  isAuthorized?: () => boolean,
) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.flushHeaders?.()

  const accountDirectory = join(root, 'accounts', account)
  const botDirectory = join(accountDirectory, 'bots', bot)

  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  const notificationsOnly = url.searchParams.get('mode') === 'notifications'
  let lastBusy = false
  const lastEventId = Number(req.headers['last-event-id'] ?? url.searchParams.get('after') ?? '0')

  let lastOutboxSeq = Number.isFinite(lastEventId) && lastEventId > 0 ? Math.floor(lastEventId) : 0
  let notificationReplayThrough = 0
  let lastTypingKey = ''
  let lastStepsDigest = ''
  let lastTaskDigest = ''
  let lastScheduleDigest = ''
  let lastTrackingDigest = ''
  let lastApprovalDigest = ''
  let lastPluginDigest = ''
  let lastPluginPoll = 0

  let poller: ReturnType<typeof setInterval> | undefined
  let heartbeat: ReturnType<typeof setInterval> | undefined
  const cleanup = () => {
    clearInterval(poller)
    clearInterval(heartbeat)
  }
  req.on('close', cleanup)
  res.on('close', cleanup)

  const pollOnce = (initial: boolean) => {
    if (res.writableEnded || res.destroyed) return
    if (isAuthorized) {
      let authorized = false
      try {
        authorized = isAuthorized()
      } catch {
        authorized = false
      }
      if (!authorized) {
        cleanup()
        res.end()
        return
      }
    }
    try {
      using inbox = new EventInbox({ accountDirectory, botDirectory })

      // 1. Typing indicator snapshot
      const runs = inbox.runs()
      const activeRun = runs.find(r => !r.task_id && r.error_code !== 'approval_pending' && (r.status === 'running' || r.status === 'claimed'))
      const busy = runs.some(r => r.status === 'running' || r.status === 'claimed')
      if (notificationsOnly && (initial || busy !== lastBusy)) {
        lastBusy = busy
        writeSse(res, 'runtime', { busy })
      }
      const activeRunId = typeof activeRun?.id === 'string' ? activeRun.id : null
      const typing: TypingSnapshot = activeRunId
        ? { bot_id: bot, active: true, run_id: activeRunId }
        : { bot_id: bot, active: false, run_id: null }
      const typingKey = `${typing.active}:${typing.run_id ?? ''}`
      const steps = activeRunId && !notificationsOnly ? inbox.runSteps(activeRunId) : []
      const stepsDigest = JSON.stringify([activeRunId, steps.map((s) => [s.call_id, s.tool, s.status])])

      // 2. Outbox groups
      const epoch = initial ? inbox.notificationEpoch() : ''
      const resetCursor = initial && (lastOutboxSeq > inbox.latestOutputSequence() || (notificationsOnly && (url.searchParams.get('cursor_bot') !== bot || url.searchParams.get('epoch') !== epoch)))
      if (resetCursor) lastOutboxSeq = 0
      const replayNotifications = initial && notificationsOnly && lastOutboxSeq === 0
      if (replayNotifications) {
        notificationReplayThrough = inbox.latestOutputSequence()
        lastOutboxSeq = inbox.notificationStartSequence()
      }
      const skipInitialOutputs = initial && !notificationsOnly && (lastOutboxSeq === 0 || resetCursor)
      const latestOutputs = skipInitialOutputs ? [] : inbox.outputs(lastOutboxSeq, 50).filter((g): g is NonNullable<typeof g> => g !== null)
      if (initial) {
        if (lastOutboxSeq === 0 && !notificationsOnly) lastOutboxSeq = inbox.latestOutputSequence()
        lastPluginDigest = notificationsOnly ? '' : pluginStateRevision(root, account)
        lastPluginPoll = Date.now()
        lastTypingKey = typingKey
        lastStepsDigest = stepsDigest
        const tasks = inbox.taskSnapshots()
        lastTaskDigest = JSON.stringify(tasks.map(t => [t.task_id, t.status, t.updated_at]))
        if (!notificationsOnly) lastTrackingDigest = JSON.stringify(inbox.tracking.list().map(i => [i.id, i.status, i.updated_at]))
        const pendingApprovals = inbox.approvals.list('pending')
        lastApprovalDigest = JSON.stringify(pendingApprovals.map(a => [a.id, a.status]))
        try {
          const sched = notificationsOnly ? { items: [] } : inbox.schedules.call(null, 'schedule_list', { limit: 50 }) as { items?: unknown[] }
          lastScheduleDigest = JSON.stringify(sched?.items ?? [])
        } catch {
          lastScheduleDigest = '[]'
        }
        writeSse(res, 'ready', {
          epoch,
          bot_id: bot,
          sequence: lastOutboxSeq,
          typing,
          steps,
          approvals: pendingApprovals,
          tasks,
        })
        if ((lastEventId > 0 && !resetCursor) || replayNotifications) {
          for (const group of latestOutputs) {
            lastOutboxSeq = Math.max(lastOutboxSeq, group.sequence)
            if (group.sequence > notificationReplayThrough || inbox.run(group.run_id).events.some(event => event.source_id !== chatSource)) writeSse(res, 'outbox', { bot_id: bot, ...group }, String(group.sequence))
          }
        }
        return
      }

      if (typingKey !== lastTypingKey) {
        lastTypingKey = typingKey
        writeSse(res, 'typing', typing)
      }

      if (stepsDigest !== lastStepsDigest) {
        lastStepsDigest = stepsDigest
        writeSse(res, 'steps', { bot_id: bot, run_id: activeRunId, steps })
      }

      for (const group of latestOutputs) {
        lastOutboxSeq = Math.max(lastOutboxSeq, group.sequence)
        if (group.sequence > notificationReplayThrough || inbox.run(group.run_id).events.some(event => event.source_id !== chatSource)) writeSse(res, 'outbox', { bot_id: bot, ...group }, String(group.sequence))
      }

      // 3. Background tasks digest
      const tasks = inbox.taskSnapshots()
      const taskDigest = JSON.stringify(tasks.map(t => [t.task_id, t.status, t.updated_at]))
      if (taskDigest !== lastTaskDigest) {
        lastTaskDigest = taskDigest
        writeSse(res, 'tasks', { bot_id: bot, tasks })
      }

      // 4.5. Pending approvals digest
      const pendingApprovals = inbox.approvals.list('pending')
      const approvalDigest = JSON.stringify(pendingApprovals.map(a => [a.id, a.status]))
      if (approvalDigest !== lastApprovalDigest) {
        lastApprovalDigest = approvalDigest
        writeSse(res, 'approvals', { bot_id: bot, items: pendingApprovals })
      }

      if (notificationsOnly) return

      // 4. Tracking items digest
      const trackingItems = inbox.tracking.list()
      const trackingDigest = JSON.stringify(trackingItems.map(i => [i.id, i.status, i.updated_at]))
      if (trackingDigest !== lastTrackingDigest) {
        lastTrackingDigest = trackingDigest
        writeSse(res, 'tracking', { bot_id: bot, items: trackingItems })
      }

      // Plugin changes only invalidate status; configuration values stay off SSE.
      if (Date.now() - lastPluginPoll >= 1000) {
        const pluginDigest = pluginStateRevision(root, account)
        lastPluginPoll = Date.now()
        if (pluginDigest !== lastPluginDigest) {
          lastPluginDigest = pluginDigest
          writeSse(res, 'plugins', { bot_id: bot })
        }
      }

      // 5. Schedules digest
      try {
        const sched = inbox.schedules.call(null, 'schedule_list', { limit: 50 }) as { items?: unknown[] }
        const scheduleDigest = JSON.stringify(sched?.items ?? [])
        if (scheduleDigest !== lastScheduleDigest) {
          lastScheduleDigest = scheduleDigest
          writeSse(res, 'schedules', { bot_id: bot, count: sched?.items?.length ?? 0 })
        }
      } catch {
        // Ignore transient calendar read failures
      }
    } catch {
      // Transient SQLite busy error; retry on next tick
    }
  }

  pollOnce(true)
  if (res.writableEnded || res.destroyed) return
  poller = setInterval(() => pollOnce(false), notificationsOnly ? 1000 : 500)
  heartbeat = setInterval(() => {
    if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n')
  }, 15_000)
  poller.unref?.()
  heartbeat.unref?.()
}
