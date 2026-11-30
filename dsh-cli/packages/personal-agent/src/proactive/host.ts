import { TrackingStore } from './tracking-store.ts'
import { readAccountProactiveConfig, evaluateProactiveGate } from './account-proactive.ts'
import type { InboxStore } from '../../../../../core/lib/index.js'

/** Called only by the long-lived host queue, never by per-run Cordis apply. */
export function scanProactive(tracking: TrackingStore, inbox: InboxStore, accountDirectory: string, now = new Date()): number {
  const nowIso = now.toISOString()
  const due = tracking.dueItems(nowIso)
  if (!due.length) return 0
  const proactiveConfig = readAccountProactiveConfig(accountDirectory)
  const startOfDay = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString()
  let todayNotified = tracking.notifiedCountSince(startOfDay)
  let enqueued = 0
  for (const item of due) {
    const gate = evaluateProactiveGate(proactiveConfig, todayNotified, item.priority, now)
    if (!gate.allowed) {
      if (gate.deferMinutes) {
        const deferred = new Date(now.getTime() + gate.deferMinutes * 60_000).toISOString()
        tracking.update(item.id, { next_check_at: deferred })
      }
      continue
    }
    const nextCheckAt = item.interval_minutes
      ? new Date(now.getTime() + item.interval_minutes * 60_000).toISOString()
      : null
    tracking.transaction(() => {
    tracking.markChecked(item.id, nowIso, nextCheckAt)
    inbox.taskEvent(JSON.stringify(['proactive.check', item.id, item.next_check_at]), 'proactive.check', {
      kind: 'proactive_check',
      text: item.title,
      tracking_id: item.id,
      title: item.title,
      context: item.context,
      priority: item.priority,
      checked_at: nowIso,
    })
    })
    todayNotified++
    enqueued++
  }
  return enqueued
}
