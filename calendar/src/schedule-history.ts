import type { DatabaseSync } from 'node:sqlite'
import {ScheduleError} from './schedules.ts'
import {scheduleClock,type ReadReceipt} from './ports.ts'

// Each check has its own source event, including silent observations. A recurring
// period keeps its original rule instant even when its effective time is moved.
export function scheduleHistory(db:DatabaseSync,bot:string,id:string,limit:number,before:string|null,key:string|null,readReceipt:ReadReceipt,period:string|null=null){
  let boundaryAt:string|null=null,boundaryKey:string|null=null
  if(before){
    try{
      const cursor=JSON.parse(Buffer.from(before,'base64url').toString())
      if(!Array.isArray(cursor) || cursor.length!==(period?4:3) || (period && cursor[3]!==period) || cursor[0]!==id || typeof cursor[1]!=='string' || typeof cursor[2]!=='string') throw Error()
      boundaryAt=cursor[1];boundaryKey=cursor[2]
    }catch{throw new ScheduleError('invalid_schedule_history_cursor')}
  }
  const rows=db.prepare(`WITH history AS (
    SELECT 'check:'||a.id||':'||o.event AS entry,o.checked_at AS at,a.id AS action,o.outcome,o.reason,coalesce(w.observation->>'sha256',o.digest) AS digest,w.observation->>'$.change.identical' AS material_unchanged,t.due_at AS scheduled_at,t.time_zone,t.fired_at,NULL AS rule_version,
      coalesce(w.event,n.id,CASE WHEN o.source='task' AND EXISTS(
        SELECT 1 FROM json_each(e.payload,'$.schedule_observations') j WHERE j.value->>'action'=a.id) THEN o.event END) AS notice
    FROM schedule_actions a JOIN schedule_observations o ON o.action=a.id JOIN events e ON e.id=o.event
    LEFT JOIN timers t ON t.fired_event_id=o.event
    LEFT JOIN schedule_work_periods w ON w.action=a.id AND (w.period=t.id OR (w.period='once' AND EXISTS(
      SELECT 1 FROM events we WHERE we.id=w.event AND
      (we.payload->>'$.facts.observation.checked_at'=o.checked_at OR (o.source='task' AND
      (we.id=o.event OR we.payload->>'$.facts.task_result.execution_run_id'=e.payload->>'execution_run_id'))))))
    LEFT JOIN events n ON n.source_id=(SELECT id FROM scheduler_agent_source WHERE singleton=1) AND n.bot_id=e.bot_id AND n.type='schedule.notice' AND n.source_event_id='reminder:'||o.event
      AND EXISTS(SELECT 1 FROM json_each(n.payload,'$.observations') j WHERE j.value->>'action'=a.id)
    WHERE a.schedule=? AND ? IS NULL
    UNION ALL
    SELECT 'period:'||p.due,p.due,r.action,coalesce(ax.state,p.state),coalesce(ax.reason,m.reason),pw.observation->>'sha256',pw.observation->>'$.change.identical',coalesce(x.effective,p.due),v.zone,t.fired_at,v.version,p.notice FROM schedule_periods p
      JOIN schedule_rules r USING(schedule) LEFT JOIN schedule_action_runs ax ON ax.schedule=p.schedule AND ax.due=p.due AND ax.action=r.action LEFT JOIN schedule_work_periods pw ON pw.event=p.notice AND pw.action=r.action JOIN schedule_period_versions pv USING(schedule,due)
      JOIN schedule_rule_versions v USING(schedule,version) LEFT JOIN schedule_period_exceptions x USING(schedule,due)
      LEFT JOIN timers t ON t.id=p.timer LEFT JOIN schedule_missed_periods m USING(schedule,due) WHERE p.schedule=? AND (? IS NULL OR p.due=?)
    UNION ALL
    SELECT 'action:'||x.due||':'||x.action,x.at,x.action,x.state,x.reason,NULL,NULL,x.at,v.zone,t.fired_at,v.version,x.notice
      FROM schedule_action_runs x JOIN schedule_action_rules ar USING(action) JOIN schedule_period_versions pv USING(schedule,due)
      JOIN schedule_rule_versions v USING(schedule,version) LEFT JOIN timers t ON t.id=x.timer
      WHERE x.schedule=? AND (? IS NULL OR x.due=?) AND ar.local_time IS NOT NULL
  )
  SELECT h.*,r.id AS run,r.status,r.error_code,r.output_decision,i.evidence->>'action_outcome' AS action_outcome,i.evidence->>'silent_reason' AS silent_reason,
    g.published_at FROM history h LEFT JOIN run_events re ON re.event_id=h.notice LEFT JOIN runs r ON r.id=re.run_id
    LEFT JOIN immediate_responses i ON i.run_id=r.id LEFT JOIN outbox_groups g ON g.run_id=r.id
    WHERE (? IS NULL OR h.entry=?) AND (? IS NULL OR (h.at,h.entry)<(?,?))
    ORDER BY h.at DESC,h.entry DESC LIMIT ?`).all(id,period,id,period,period,id,period,period,key,key,boundaryAt,boundaryAt,boundaryKey,limit+1)
  const items=rows.slice(0,limit).map(row=>{
    const receipt=row.published_at ? readReceipt(String(row.run)) : null
    const silent=row.output_decision==='silent' || (!row.notice && ['unchanged','awaiting_first_file','silent','inactive'].includes(String(row.outcome)))
    const clock=row.time_zone && row.fired_at && row.scheduled_at
      ? scheduleClock(String(row.scheduled_at),Date.parse(String(row.fired_at)),String(row.time_zone),receipt ? String(row.published_at) : undefined) : null
    const continuations=row.run ? db.prepare(`SELECT r.id AS run,r.status,g.published_at
      FROM work_turns origin JOIN work_turns later ON later.work_id=origin.work_id
      JOIN runs r ON r.id=later.run_id LEFT JOIN outbox_groups g ON g.run_id=r.id
      WHERE origin.run_id=? AND later.rowid>origin.rowid AND r.bot_id=? ORDER BY later.rowid`)
      .all(row.run,bot).map(turn=>({...turn,receipt:turn.published_at?readReceipt(String(turn.run)):null})) : []
    return {...row,...(continuations.length?{continuations}:{}),schedule_clock:clock,at:row.at,entry:row.entry,delivery:receipt?'published':silent?'silent':'unpublished',
      reason:row.silent_reason??row.reason??(silent?row.outcome:null),receipt}
  })
  return {items,next_before:rows.length>limit?Buffer.from(JSON.stringify([id,items.at(-1)!.at,items.at(-1)!.entry,...(period?[period]:[])])).toString('base64url'):null}
}
