import type {DatabaseSync} from 'node:sqlite'

export function cancelledScheduleNotice(db:DatabaseSync,bot:string,event:{id:string;type:string;source_event_id:string},scheduledWork:boolean,trusted:boolean){
    if(trusted && db.prepare(`SELECT 1 FROM schedule_action_runs x JOIN schedule_action_rules r USING(action)
      JOIN schedule_actions a ON a.id=x.action JOIN schedules s ON s.id=x.schedule LEFT JOIN schedule_period_items i USING(schedule,due)
      WHERE x.notice=? AND s.bot=? AND (x.state IN ('silent','skipped','cancelled','paused') OR s.state IN ('paused','cancelled') OR s.id IN (SELECT schedule FROM schedule_manual_ends)
        OR a.state='cancelled' OR (r.condition='if_incomplete' AND i.completion IN ('done','skipped')))`).get(event.id,bot)) return true
    if(scheduledWork && db.prepare(`SELECT 1 FROM schedule_work_periods p JOIN schedule_actions a ON a.id=p.action
      JOIN schedules s ON s.id=a.schedule LEFT JOIN schedule_checks c ON c.action=p.action
      WHERE p.event=? AND (s.state IN ('paused','cancelled') OR s.id IN (SELECT schedule FROM schedule_manual_ends) OR a.state='cancelled'
        OR (c.recheck_seconds IS NOT NULL AND (c.timer<>p.period OR c.settled=1 OR s.state='ended')))`).get(event.id)) return true
    if((!scheduledWork && event.type!=='schedule.notice') || !trusted) return false
    if(db.prepare(`SELECT 1 FROM schedule_periods p JOIN schedules s ON s.id=p.schedule
      WHERE p.notice=? AND s.bot=? AND (p.state IN ('cancelled','skipped') OR s.state IN ('paused','cancelled') OR s.id IN (SELECT schedule FROM schedule_manual_ends))`).get(event.id,bot)) return true
    // A one-time timer notice references the original timer event recorded by the check.
    if(!event.source_event_id.startsWith('reminder:')) return false
    return !!db.prepare(`SELECT 1 FROM schedule_observations o JOIN schedule_actions a ON a.id=o.action
      JOIN schedules s ON s.id=a.schedule LEFT JOIN schedule_start_offsets b ON b.action=a.id
      LEFT JOIN schedule_checks c ON c.action=a.id LEFT JOIN timers t ON t.id=c.timer
      WHERE o.event=? AND s.bot=? AND (s.state IN ('paused','cancelled') OR s.id IN (SELECT schedule FROM schedule_manual_ends) OR a.state='cancelled' OR o.reason IN ('paused_before_publication','ended_before_publication')
        OR (b.action IS NOT NULL AND t.fired_event_id IS NOT o.event))`)
      .get(event.source_event_id.slice('reminder:'.length),bot)
}
