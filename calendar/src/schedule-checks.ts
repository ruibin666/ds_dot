import {scheduleClock,type CalendarClock,type ScheduleTimers} from './ports.ts'
import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { basename, join, resolve, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'

export function readVersion(accountDirectory:string,path:string,keepBytes=false) {
  const root=join(realpathSync(accountDirectory),'workspaces','default-workspace')
  const target=resolve(root,path)
  if(!target.startsWith(root+sep) || realpathSync(target)!==target) throw new Error('outside_workspace_or_symbolic_link')
  const fd=openSync(target,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
  try {
    const info=fstatSync(fd)
    if(!info.isFile() || info.nlink!==1 || info.size>8*1024*1024) throw new Error('expected_regular_file_up_to_8_MiB')
    const hash=createHash('sha256'), buffer=Buffer.alloc(64*1024)
    const snapshot=keepBytes ? Buffer.alloc(info.size) : null
    let offset=0
    while(offset<info.size){
      const count=readSync(fd,buffer,0,Math.min(buffer.length,info.size-offset),offset)
      if(!count) break
      if(snapshot) buffer.copy(snapshot,offset,0,count)
      offset+=count
      hash.update(buffer.subarray(0,count))
    }
    const current=statSync(target)
    if(realpathSync(target)!==target || current.ino!==info.ino || current.dev!==info.dev || offset!==info.size || fstatSync(fd).ctimeMs!==info.ctimeMs) throw new Error('file_changed_during_read')
    return {digest:hash.digest('hex'),snapshot}
  } finally {closeSync(fd)}
}

// ENOENT may also mean a dangling symlink. Only accept genuine absence
// beneath the workspace and revalidate the path at every observation.
export function observeVersion(directory:string,path:string,keepBytes=false){
  try{return readVersion(directory,path,keepBytes)}
  catch(error){
    if(reason(error)!=='ENOENT') throw error
    const root=join(realpathSync(directory),'workspaces','default-workspace')
    const target=resolve(root,path)
    if(!target.startsWith(root+sep)) throw Error('outside_workspace_or_symbolic_link')
    let current=realpathSync(directory)
    for(const part of target.slice(current.length+1).split(sep)){
      current=join(current,part)
      try{if(lstatSync(current).isSymbolicLink()) throw Error('outside_workspace_or_symbolic_link')}
      catch(missing){if(reason(missing)==='ENOENT') return null;throw missing}
    }
    throw error
  }
}

export function reason(error:unknown) {
  if(error && typeof error==='object' && 'code' in error) return String(error.code)
  return error instanceof Error ? error.message : 'file_read_failed'
}

// A clock reminder has its own completion policy. Legacy checks still follow the occurrence lifecycle.
function occurrenceAllowsCheck(state:unknown,condition:unknown){
  return state==='open' || (state==='done' && (condition==='always' || condition==='if_incomplete'))
}

function beforeStart(time:Record<string,unknown>,minutes:number,clock:CalendarClock){
  if(time?.precision!=='minute' || typeof time.start!=='string' || !time.time_zone) throw Error('relative_reminder_requires_timed_start')
  const start=clock.localInstant({D:time.start.slice(0,10),H:Number(time.start.slice(11,13)),M:Number(time.start.slice(14,16)),time_zone:time.time_zone})
  return new Date(Date.parse(start.at)-minutes*60000).toISOString()
}

export class ScheduleChecks {
  constructor(private db:DatabaseSync,private directory:string,private bot:string,private timers:ScheduleTimers,private clock:CalendarClock){}
  triggerClock(action:string,timer:string,now:number){
    const schedule=this.db.prepare(`SELECT coalesce(o.effective->>'time_zone',t.time_zone) AS zone,t.due_at FROM timers t
          JOIN schedule_actions a ON a.id=? JOIN schedule_occurrences o ON o.schedule=a.schedule WHERE t.id=?`).get(action,timer)!
    return scheduleClock(String(schedule.due_at),now,String(schedule.zone))
  }
  arm(action:string,instruction:string,args:Record<string,unknown>,execute=false){
    const path=args.file===undefined?null:String(args.file)
    const task=args.task_id===undefined?null:String(args.task_id)
    const recheck=args.recheck_seconds===undefined?null:Number(args.recheck_seconds)
    const relative=args.before_start_minutes
    if(relative!==undefined){
      if(execute || path || task || recheck || args.at!==undefined || args.after!==undefined || args.delivery==='attach_file') throw Error('relative_reminder_requires_one_clock_trigger')
      const row=this.db.prepare('SELECT o.effective FROM schedule_occurrences o JOIN schedule_actions a USING(schedule) WHERE a.id=?').get(action)!
      args={...args,at:beforeStart(JSON.parse(String(row.effective)),Number(relative),this.clock)}
    }
    const timed=args.after!==undefined || args.at!==undefined
    if(args.condition && !(execute && args.condition==='always') && (!timed || path || task || recheck)) throw new Error('completion_condition_requires_one_time_clock_reminder')
    if(recheck!==null && ((!path && !execute) || task)) throw new Error('repeat_requires_independent_file_check')
    if(recheck && !Number.isFinite(new Date(Date.now()+recheck*1000).getTime())) throw new Error('invalid_recheck_interval')
    if(!timed && !task && !recheck) throw new Error('missing_schedule_wakeup')
    if(task && !this.db.prepare("SELECT 1 FROM task_state WHERE bot_id=? AND task_id=? AND status IN ('queued','running','waiting_user')").get(this.bot,task)) throw new Error('expected_active_owned_task_for_followup')
    if(args.delivery==='attach_file'){
      if(!path) throw new Error('file_required_for_attachment_delivery')
      const name=basename(path)
      if(!name.trim() || name.length>160 || /[\\\x00-\x1f\x7f]/.test(name)) throw new Error('invalid_attachment_filename')
    }
    let baseline:string|null=null
    if(path){try{baseline=observeVersion(this.directory,path)?.digest ?? null}catch(error){throw new Error('cannot_establish_report_baseline: '+reason(error))}}
    const occurrence=this.db.prepare(`SELECT o.effective->>'time_zone' AS zone FROM schedule_occurrences o
      JOIN schedule_actions a ON a.schedule=o.schedule WHERE a.id=?`).get(action)
    const offset=typeof args.at==='string' ? args.at.match(/([+-]\d\d:\d\d)$/)?.[1] : undefined
    const zone=occurrence?.zone ?? args.time_zone ?? offset ?? Intl.DateTimeFormat().resolvedOptions().timeZone
    const timer=timed || recheck ? this.timers.create({creation_key:'schedule:'+action,instruction,after:timed?args.after:recheck,at:args.at,time_zone:zone}) : null
    this.db.prepare('INSERT INTO schedule_checks(action,timer,path,baseline,task,recheck_seconds) VALUES(?,?,?,?,?,?)').run(action,timer?.id ?? null,path,baseline,task,recheck)
    if(args.valid_until!==undefined){
      const atStart=args.valid_until==='occurrence_start'
      const standingWatch=execute && recheck!==null && !atStart
      if(!timer || path || task || (!standingWatch && (execute || recheck!==null))) throw Error('expiry_requires_one_time_personal_reminder')
      const occurrence=this.db.prepare('SELECT o.effective FROM schedule_occurrences o JOIN schedule_actions a USING(schedule) WHERE a.id=?').get(action)!
      const raw=String(args.valid_until)
      const cutoff=atStart?beforeStart(JSON.parse(String(occurrence.effective)),0,this.clock):new Date(this.clock.offsetInstant(raw)).toISOString()
      if(cutoff<=timer.due_at) throw Error('reminder_must_precede_its_expiry')
      this.db.prepare('INSERT INTO schedule_reminder_expiry VALUES(?,?,?)').run(action,Number(atStart),cutoff)
    }
    if(relative!==undefined) this.db.prepare('INSERT INTO schedule_start_offsets VALUES(?,?)').run(action,Number(relative))
    if(timed && !path && !task && !recheck) this.db.prepare('INSERT INTO schedule_reminder_conditions VALUES(?,?)').run(action,String(args.condition??'always'))
    if(args.delivery==='attach_file') this.db.prepare('INSERT INTO schedule_file_deliveries(action) VALUES(?)').run(action)
  }
  moveRelative(schedule:string,time:Record<string,unknown>){
    const anchored=this.db.prepare(`SELECT x.action FROM schedule_reminder_expiry x JOIN schedule_actions a ON a.id=x.action
      JOIN schedule_checks c ON c.action=x.action JOIN timers t ON t.id=c.timer
      WHERE a.schedule=? AND x.at_start=1 AND a.state='recorded' AND (c.settled=0 OR EXISTS(
        SELECT 1 FROM events e LEFT JOIN run_events m ON m.event_id=e.id LEFT JOIN runs r ON r.id=m.run_id
        WHERE e.bot_id=t.bot_id AND e.source_event_id='reminder:'||t.fired_event_id AND r.output_decision IS NULL))`).all(schedule)
    for(const row of anchored) this.db.prepare('UPDATE schedule_reminder_expiry SET expires_at=? WHERE action=?').run(beforeStart(time,0,this.clock),row.action!)
    const rows=this.db.prepare(`SELECT b.minutes_before,a.id,a.instruction,c.settled,t.id AS timer,t.due_at,t.time_zone,t.fired_event_id
      FROM schedule_actions a JOIN schedule_start_offsets b ON b.action=a.id JOIN schedule_checks c ON c.action=a.id
      JOIN timers t ON t.id=c.timer WHERE a.schedule=? AND a.state='recorded' AND (c.settled=0 OR EXISTS(
        SELECT 1 FROM events e LEFT JOIN run_events m ON m.event_id=e.id LEFT JOIN runs r ON r.id=m.run_id
        WHERE e.source_event_id='reminder:'||t.fired_event_id AND e.bot_id=t.bot_id AND (r.id IS NULL OR r.output_decision IS NULL)
        AND e.type='schedule.notice'))`).all(schedule)
    for(const row of rows){
      const at=beforeStart(time,Number(row.minutes_before),this.clock)
      if(at===row.due_at && time.time_zone===row.time_zone) continue
      const next=this.timers.create({creation_key:'move:'+row.timer,instruction:row.instruction,at,time_zone:time.time_zone})
      this.timers.cancel(String(row.timer))
      this.db.prepare('UPDATE schedule_checks SET timer=?,settled=0 WHERE action=?').run(next.id,row.id!)
    }
  }
  expireFollowup(event:string,now:number){
    // Match the currently armed period, so a late Run cannot retire its replacement.
    const expired=this.db.prepare(`UPDATE schedule_checks AS c SET settled=1
      FROM schedule_work_periods p JOIN schedule_reminder_expiry x ON x.action=p.action
      WHERE p.event=? AND p.period=c.timer AND p.action=c.action AND c.recheck_seconds IS NOT NULL
        AND c.settled=0 AND x.expires_at<=?`).run(event,new Date(now).toISOString())
    return expired.changes>0
  }
  // Called in the transaction that commits the silent decision or Outbox receipt.
  finishFollowup(event:string,ended:boolean,nextSeconds?:number){
    const check=this.db.prepare(`SELECT c.action,c.recheck_seconds,a.instruction,t.time_zone,x.expires_at FROM schedule_work_periods p
      JOIN schedule_checks c ON c.action=p.action AND c.timer=p.period
      JOIN timers t ON t.id=c.timer JOIN schedule_actions a ON a.id=c.action JOIN schedules s ON s.id=a.schedule
      LEFT JOIN schedule_reminder_expiry x ON x.action=c.action
      WHERE p.event=? AND c.recheck_seconds IS NOT NULL AND c.settled=0
        AND s.bot=? AND s.state='active' AND a.state='recorded'`).get(event,this.bot)
    if(!check) return
    const now=Date.now()
    const cutoff=check.expires_at ? Date.parse(String(check.expires_at)) : Infinity
    if(ended || now>=cutoff){
      this.db.prepare('UPDATE schedule_checks SET settled=1 WHERE action=?').run(check.action!)
      return
    }
    const interval=nextSeconds ?? Number(check.recheck_seconds)
    const at=new Date(Math.min(cutoff,now+interval*1000)).toISOString()
    const next=this.timers.create({creation_key:'continue:'+event,instruction:check.instruction,at,time_zone:check.time_zone},now)
    this.db.prepare('UPDATE schedule_checks SET timer=? WHERE action=?').run(next.id,check.action!)
  }
  // Runs in the schedule edit transaction, sharing the write lock with timer dispatch.
  retireUnpublishedReminders(schedule:string,reason:'paused_before_publication'|'ended_before_publication'){
    this.db.prepare(`UPDATE schedule_observations AS o SET outcome='silent',reason=?
      WHERE o.source='timer' AND o.outcome='due' AND o.action IN (
        SELECT a.id FROM schedule_actions a JOIN schedules s ON s.id=a.schedule
        WHERE s.id=? AND s.bot=?)
      AND EXISTS (SELECT 1 FROM events n LEFT JOIN run_events m ON m.event_id=n.id LEFT JOIN runs r ON r.id=m.run_id
        WHERE n.source_event_id='reminder:'||o.event AND n.bot_id=? AND n.type='schedule.notice'
        AND n.source_id=(SELECT id FROM scheduler_agent_source WHERE singleton=1)
        AND (r.id IS NULL OR r.status IN ('claimed','running'))
        AND NOT EXISTS(SELECT 1 FROM outbox_groups g WHERE g.run_id=r.id))`).run(reason,schedule,this.bot,this.bot)
  }
  syncState(schedule:string,resuming:boolean){
    const rows=this.db.prepare(`SELECT x.expires_at,c.recheck_seconds,g.condition,c.action,c.timer,c.settled,a.instruction,a.state AS action_state,s.state,o.state AS occurrence,
      t.status,t.due_at,t.time_zone FROM schedules s JOIN schedule_actions a ON a.schedule=s.id JOIN schedule_checks c ON c.action=a.id
      LEFT JOIN schedule_reminder_expiry x ON x.action=c.action LEFT JOIN schedule_reminder_conditions g ON g.action=c.action JOIN schedule_occurrences o ON o.schedule=s.id LEFT JOIN timers t ON t.id=c.timer
      WHERE s.id=? AND s.bot=?`).all(schedule,this.bot)
    for(const row of rows){
      const terminal=row.action_state==='cancelled' || row.state==='cancelled' || row.state==='ended' || !occurrenceAllowsCheck(row.occurrence,row.condition)
      const expired=resuming && row.recheck_seconds!=null && row.expires_at!=null && Date.parse(String(row.expires_at))<=Date.now()
      if(terminal || expired || row.state==='paused'){
        if(row.status==='scheduled') this.timers.cancel(String(row.timer))
        if(terminal || expired) this.db.prepare('UPDATE schedule_checks SET settled=1 WHERE action=?').run(row.action!)
      }else if(resuming && row.timer){
        // Older paused watches could have fired once and recorded an inactive observation.
        const pendingExecution=!row.settled && row.status==='fired' && this.db.prepare('SELECT 1 FROM schedule_work_periods WHERE action=? AND period=?').get(row.action!,row.timer)
        const legacy=row.settled && row.status==='fired' && this.db.prepare(
          "SELECT outcome FROM schedule_observations WHERE action=? AND source='timer' ORDER BY rowid DESC LIMIT 1"
        ).get(row.action!)?.outcome==='inactive'
        if(!pendingExecution && !legacy && (row.settled || row.status!=='cancelled')) continue
        const due=String(row.due_at),now=Date.now()
        const timing=Date.parse(due)>now ? {at:due} : {after:1}
        const next=this.timers.create({creation_key:'resume:'+row.timer,instruction:row.instruction,time_zone:row.time_zone,...timing},now)
        this.db.prepare('UPDATE schedule_checks SET settled=0,timer=? WHERE action=?').run(next.id,row.action!)
      }
    }
  }
  async attachment<Attachment extends {sha256:string}>(action:string,upload:(path:string,data:Buffer)=>Promise<Attachment>){
    const row=this.db.prepare(`SELECT f.*,c.path FROM schedule_file_deliveries f JOIN schedule_checks c USING(action)
      JOIN schedule_actions a ON a.id=c.action JOIN schedules s ON s.id=a.schedule WHERE s.bot=? AND f.action=?`).get(this.bot,action)
    if(row?.attachment) return JSON.parse(String(row.attachment)) as Attachment
    if(!(row?.snapshot instanceof Uint8Array)) throw new Error('missing_observed_file_version')
    const meta=await upload(String(row.path),Buffer.from(row.snapshot))
    if(meta.sha256!==row.digest) throw new Error('attachment_version_mismatch')
    this.db.prepare('UPDATE schedule_file_deliveries SET attachment=?,snapshot=NULL WHERE action=? AND digest=?').run(JSON.stringify(meta),action,meta.sha256)
    return meta
  }
  expireBeforePublication(event:string,now:number){
    return !!this.db.prepare(`UPDATE schedule_observations AS o SET outcome='silent',reason='reminder_window_closed_at '||x.expires_at
      FROM schedule_reminder_expiry x WHERE x.action=o.action AND o.event=? AND o.outcome='due' AND x.expires_at<=?`)
      .run(event,new Date(now).toISOString()).changes
  }
  waitingForTask(task:string){
    return !!this.db.prepare("SELECT 1 FROM schedule_checks c JOIN schedule_actions a ON a.id=c.action JOIN schedules s ON s.id=a.schedule WHERE c.task=? AND c.settled=0 AND a.state='recorded' AND s.state='active' AND s.bot=?").get(task,this.bot)
  }
  reopenUnpublishedTask(task:string){
    const pending=this.db.prepare(`SELECT c.action FROM schedule_checks c JOIN schedule_actions a ON a.id=c.action
      JOIN schedules s ON s.id=a.schedule WHERE s.bot=? AND c.task=? AND c.settled=1 AND EXISTS(
        SELECT 1 FROM schedule_observations o JOIN task_notifications n ON n.event_id=o.event
        WHERE o.action=c.action AND o.source='task' AND n.status='pending' AND NOT EXISTS(
          SELECT 1 FROM run_events m JOIN foreground_actions f ON f.run_id=m.run_id WHERE m.event_id=o.event))`).all(this.bot,task)
    for(const row of pending){
      this.db.prepare('UPDATE schedule_checks SET settled=0 WHERE action=?').run(row.action!)
      this.db.prepare('UPDATE schedule_file_deliveries SET digest=NULL,snapshot=NULL,attachment=NULL WHERE action=?').run(row.action!)
    }
  }
  stopWaitingForTask(task:string,run:string){
    const rows=this.db.prepare(`SELECT c.action,c.timer FROM schedule_checks c JOIN schedule_actions a ON a.id=c.action
      JOIN schedules s ON s.id=a.schedule WHERE s.bot=? AND c.task=? AND c.settled=0`).all(this.bot,task)
    const event=this.db.prepare('SELECT event_id FROM run_events WHERE run_id=? ORDER BY rowid DESC LIMIT 1').get(run)
    for(const row of rows){
      if(row.timer) this.timers.cancel(String(row.timer))
      this.db.prepare('UPDATE schedule_checks SET settled=1 WHERE action=?').run(row.action!)
      this.db.prepare("INSERT OR IGNORE INTO schedule_observations VALUES(?,'task',?,'silent',NULL,'user_stopped',?)")
        .run(row.action!,new Date().toISOString(),event?.event_id??null)
    }
  }
  inspect(action:string){
    const check=this.db.prepare(`SELECT x.expires_at,b.minutes_before AS before_start_minutes,g.condition,c.path,c.task,c.baseline,c.settled,c.recheck_seconds,CASE WHEN f.action IS NULL THEN 'notify' ELSE 'attach_file' END AS delivery,t.due_at,t.status AS timer_state FROM schedule_checks c LEFT JOIN schedule_reminder_expiry x USING(action) LEFT JOIN schedule_start_offsets b USING(action) LEFT JOIN schedule_reminder_conditions g USING(action) LEFT JOIN timers t ON t.id=c.timer LEFT JOIN schedule_file_deliveries f USING(action) WHERE c.action=?`).get(action)
    if(!check) return null
    const observations=this.db.prepare('SELECT source,checked_at,outcome,digest,reason,event FROM schedule_observations WHERE action=? ORDER BY rowid DESC LIMIT 1').all(action)
    const wakeup=check.timer_state===null?'task_result':check.task?'task_result_and_timer':'timer'
    const lastValid=check.path && this.db.prepare('SELECT digest FROM schedule_observations WHERE action=? AND digest IS NOT NULL ORDER BY rowid DESC LIMIT 1').get(action) || undefined
    return {...check,before_start_minutes:check.before_start_minutes,...(check.path?{last_valid_digest:lastValid?.digest??check.baseline}:{}),condition:check.condition,settled:check.settled,wakeup,
      ...(check.path ? {reference_state:lastValid || check.baseline!==null?'observed':'awaiting_first_file',after_first_change:'stop',when_unchanged:check.recheck_seconds ? 'silent_then_recheck' : 'silent',when_changed:check.delivery==='attach_file' ? 'attach_observed_file' : 'notify_content_changed'} : {}),
      observations}
  }
  // Called within the transaction that records the wakeup. A linked task owns
  // delivery until it terminates so its real result and attachments stay together.
  observe(source:'timer'|'task',key:string,event:string,taskOutcome?:string,now=Date.now()){
    const rows=this.db.prepare(`SELECT c.*,x.expires_at,b.minutes_before,o.effective,g.condition,f.action AS file_delivery,a.instruction,a.state AS action_state,s.state,o.state AS occurrence,s.title
      FROM schedule_checks c LEFT JOIN schedule_reminder_expiry x USING(action) LEFT JOIN schedule_start_offsets b USING(action) LEFT JOIN schedule_reminder_conditions g USING(action) LEFT JOIN schedule_file_deliveries f USING(action) JOIN schedule_actions a ON a.id=c.action JOIN schedules s ON s.id=a.schedule
      JOIN schedule_occurrences o ON o.schedule=s.id WHERE s.bot=? AND c.${source==='timer'?'timer':'task'}=?`).all(this.bot,key)
    const notices=[]
    for(const row of rows){
      if(row.settled) continue
      if(source==='task' && row.timer) this.timers.fireIfDue(String(row.timer),now)
      if(row.state==='paused'){
        // A terminal background result already has its own delivery. Close the link quietly.
        if(source==='task') {
          this.db.prepare('INSERT OR IGNORE INTO schedule_observations VALUES(?,?,?,?,?,?,?)').run(
            row.action!,source,new Date().toISOString(),taskOutcome ?? 'complete',null,'task_finished_while_paused',event)
          this.db.prepare('UPDATE schedule_checks SET settled=1 WHERE action=?').run(row.action!)
        }
        continue
      }
      const path=row.path===null?null:String(row.path)
      let outcome=source==='task' && !path ? String(taskOutcome) : 'due',digest:string|null=null,observationReason:string|null=null
      let snapshot:Buffer|null=null
      if(row.action_state!=='recorded'||row.state!=='active'||!occurrenceAllowsCheck(row.occurrence,row.condition)) outcome='inactive'
      else if(row.condition==='if_incomplete' && row.occurrence==='done'){outcome='silent';observationReason='occurrence_marked_done'}
      else if(row.expires_at && now>=Date.parse(String(row.expires_at))){outcome='silent';observationReason='reminder_window_closed_at '+row.expires_at}
      else if(path){
        try{
          const version=observeVersion(this.directory,path,!!row.file_delivery && !(source==='timer' && row.task))
          if(!version){
            if(row.baseline===null) outcome='awaiting_first_file'
            else {outcome='read_failed';observationReason='ENOENT'}
          }else{
            digest=version.digest
            snapshot=version.snapshot
            outcome=row.baseline===null?'first_seen':digest===row.baseline?'unchanged':'changed'
          }
        }
        catch(error){outcome='read_failed';observationReason=reason(error)}
      }
      const stamp=new Date(now).toISOString()
      const priorFailure=outcome==='read_failed' && row.recheck_seconds
        ? this.db.prepare('SELECT outcome,reason FROM schedule_observations WHERE action=? ORDER BY rowid DESC LIMIT 1').get(row.action!) : null
      const inserted=this.db.prepare('INSERT OR IGNORE INTO schedule_observations VALUES(?,?,?,?,?,?,?)')
        .run(row.action!,source,stamp,outcome,digest,observationReason,event)
      if(!inserted.changes || source==='timer' && row.task && outcome!=='inactive') continue
      const ongoing=!!row.recheck_seconds && path===null && outcome==='due'
      const quiet=outcome==='unchanged' || outcome==='awaiting_first_file'
      if(row.recheck_seconds && (quiet || outcome==='read_failed')){
        const next=this.timers.create({creation_key:'recheck:'+row.action+':'+event,instruction:row.instruction,after:row.recheck_seconds,time_zone:this.timers.get(key).time_zone})
        this.db.prepare('UPDATE schedule_checks SET timer=? WHERE action=?').run(next.id,row.action!)
        if(quiet || (priorFailure?.outcome==='read_failed' && priorFailure.reason===observationReason)) continue
      }else if(!ongoing){
        this.db.prepare('UPDATE schedule_checks SET settled=1 WHERE action=?').run(row.action!)
        if(source==='task' && row.timer) this.timers.cancel(String(row.timer))
      }
      const attach=(outcome==='changed' || outcome==='first_seen') && snapshot!==null
      if(attach) this.db.prepare('UPDATE schedule_file_deliveries SET digest=?,snapshot=? WHERE action=?').run(digest,snapshot,row.action!)
      if(outcome!=='inactive' && !quiet && outcome!=='silent') notices.push({action:String(row.action),...(row.minutes_before!=null ? {occurrence_time:JSON.parse(String(row.effective)),before_start_minutes:Number(row.minutes_before)} : {}),...(ongoing ? {check_interval_seconds:Number(row.recheck_seconds)} : {}),...(attach ? {file_delivery:String(row.action)} : {}),title:row.title,instruction:row.instruction,outcome,file:path,reason:observationReason,checked_at:stamp})
    }
    return {linked:rows.length>0,notices}
  }
}
