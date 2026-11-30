import {RRule,parseOffsetInstant} from '@deepseek-ai/dsh-util-time'
import type {DatabaseSync} from 'node:sqlite'
import {PeriodActions,type PeriodNotify} from './period-actions.ts'
import type {CalendarClock,ScheduleTimers} from './ports.ts'
import {ScheduleError} from './schedules.ts'

function parse(expression:string){
  if(expression==='statutory_workdays'){
    throw new ScheduleError('statutory_calendar_unavailable',422,'statutory_calendar_unavailable: no verified calendar of holidays and make-up working days is configured. The reminder was not scheduled under this rule. Changing the weekday pattern cannot supply the missing calendar.')
  }
  if(!/^RRULE:FREQ=(?:DAILY|WEEKLY|MONTHLY)(?:;|$)/m.test(expression)) throw new Error('expected_daily_weekly_or_monthly_rrule')
  const result=RRule.parse(expression,{rejectIneffectiveSetPositions:true})
  if(result.kind==='rejected') throw new Error('invalid_recurrence: '+result.detail)
  return result.rule
}

function instant(value:unknown){
  const text=String(value).replace(/(T\d\d:\d\d)(Z|[+-]\d\d:\d\d)$/,'$1:00$2')
  const parsed=parseOffsetInstant(text)
  if(parsed.kind==='rejected') throw new Error('period_time_requires_valid_offset_timestamp')
  return new Date(parsed.epoch).toISOString()
}

export class RecurringReminders {
  constructor(private db:DatabaseSync,private timers:ScheduleTimers,private bot:string,localInstant:CalendarClock['localInstant']){
    this.actions=new PeriodActions(db,timers,localInstant)
  }
  readonly actions:PeriodActions
  mark(id:string,due:unknown,completion:string){this.actions.mark(id,instant(due),completion)}
  skipAction(id:string,due:unknown,action:string){
    this.actions.skip(id,instant(due),action)
    this.project(id)
  }
  private project(id:string){
    const row=this.db.prepare(`SELECT coalesce(e.effective,p.due) AS instant,r.zone FROM schedule_periods p
      JOIN schedule_period_versions v USING(schedule,due) JOIN schedule_rule_versions r USING(schedule,version) LEFT JOIN schedule_period_exceptions e USING(schedule,due)
      WHERE p.schedule=? AND p.state IN ('scheduled','paused') ORDER BY instant LIMIT 1`).get(id)
    if(!row){
      if(this.db.prepare("SELECT 1 FROM schedule_action_runs WHERE schedule=? AND state='scheduled' AND timer IS NOT NULL").get(id)) return
      this.db.prepare("UPDATE schedules SET state='ended' WHERE id=? AND state='active'").run(id)
      return
    }
    const zone=String(row.zone)
    const local=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(String(row.instant))).replace(' ','T')
    const time=JSON.stringify({kind:'point',start:local,time_zone:zone,precision:'minute'})
    this.db.prepare("UPDATE schedule_occurrences SET original=CASE WHEN original='null' THEN ? ELSE original END,effective=? WHERE schedule=?").run(time,time,id)
  }
  private arm(id:string,due:string,instruction:string,version:number,now:number,effective=due){
    const timer=this.timers.create({creation_key:'period:'+id+':'+due+':'+version,at:effective,instruction},now)
    this.db.prepare(`INSERT INTO schedule_periods(schedule,due,timer,state) VALUES(?,?,?,'scheduled')
      ON CONFLICT(schedule,due) DO UPDATE SET timer=excluded.timer,state='scheduled'`).run(id,due,timer.id)
    const zone=this.versionAt(id,due)!.zone
    this.actions.materialize(id,due,effective,String(zone),timer.id,now)
  }
  private nextRegular(id:string,rule:ReturnType<typeof parse>,after:number,ends:string|null){
    let next=rule.next(after)
    while(next && (!ends || next<ends) && this.db.prepare('SELECT 1 FROM schedule_periods WHERE schedule=? AND due=?').get(id,next)) next=rule.next(Date.parse(next))
    return next && (!ends || next<ends)?next:undefined
  }
  create(id:string,action:string,expression:string,instruction:string,policy:string,condition="always",file:string|null=null){
    const rule=parse(expression),now=Date.now(),due=rule.next(now)
    if(!due) throw new Error('recurrence_has_no_future_occurrence')
    this.db.prepare('INSERT INTO schedule_rules VALUES(?,?,?,?)').run(id,action,rule.expression,rule.timeZone)
    this.db.prepare("INSERT INTO schedule_rule_versions VALUES(?,1,'',NULL,?,?)").run(id,rule.expression,rule.timeZone)
    this.db.prepare('INSERT INTO schedule_catch_up VALUES(?,?)').run(id,policy)
    this.actions.define(id,action,null,condition,file)
    this.arm(id,due,instruction,1,now)
    this.project(id)
  }
  /** Retire future wakes while preserving processed periods and receipts. In edit transaction. */
  retire(id: string) {
    const timers = this.db.prepare(`SELECT timer FROM schedule_periods WHERE schedule=? AND state IN ('scheduled','paused')
     UNION SELECT timer FROM schedule_action_runs WHERE schedule=? AND state IN ('scheduled','paused')`).all(id, id)
    for (const row of timers) {
      if (row.timer) this.timers.cancel(String(row.timer))
    }
    this.db.prepare(`UPDATE schedule_periods AS p SET state='cancelled'
     WHERE schedule=? AND state IN ('scheduled','paused','queued') AND NOT EXISTS(
      SELECT 1 FROM run_events m JOIN outbox_groups g ON g.run_id=m.run_id WHERE m.event_id=p.notice)`).run(id)
    this.actions.sync(id)
    const now = new Date().toISOString()
    this.db.prepare('UPDATE schedule_rule_versions SET ends=max(?,starts) WHERE schedule=? AND (ends IS NULL OR ends>?)').run(now, id, now)
  }
  /** Restart recurrence under the same schedule ID, keeping all prior rule versions. */
  restart(id: string, action: string, expression: string, instruction: string) {
    const rule = parse(expression)
    const now = Date.now()
    const starts = new Date(now).toISOString()
    if (!rule.next(now)) throw new Error('recurrence_has_no_future_occurrence')
    const prior = this.db.prepare('SELECT 1 FROM schedule_rules WHERE schedule=?').get(id)
    if (!prior) {
      this.create(id, action, expression, instruction, 'latest')
      return
    }
    const version = Number(this.db.prepare('SELECT max(version) AS last FROM schedule_rule_versions WHERE schedule=?').get(id)!.last) + 1
    this.db.prepare('INSERT INTO schedule_rule_versions VALUES(?,?,?,NULL,?,?)').run(id, version, starts, rule.expression, rule.timeZone)
    // Only replace future periods without notices; historical receipts never move.
    const unused = this.db.prepare(`SELECT p.*,v.version,e.effective,e.due AS exception FROM schedule_periods p
     JOIN schedule_period_versions v USING(schedule,due) LEFT JOIN schedule_period_exceptions e USING(schedule,due)
     WHERE p.schedule=? AND p.due>? AND p.notice IS NULL AND NOT EXISTS(
      SELECT 1 FROM schedule_period_items i WHERE i.schedule=p.schedule AND i.due=p.due AND i.completion<>'open') AND NOT EXISTS(
      SELECT 1 FROM schedule_action_runs x WHERE x.schedule=p.schedule AND x.due=p.due AND x.notice IS NOT NULL)`).all(id, starts)
    for (const row of unused) {
      this.db.prepare('INSERT OR IGNORE INTO schedule_replaced_periods VALUES(?,?,?,?,?,?,?,?)')
        .run(id, row.due!, row.version!, row.timer!, row.state!, row.exception ? (row.effective ? 'move' : 'skip') : null, row.effective!, version)
      this.db.prepare('DELETE FROM schedule_period_exceptions WHERE schedule=? AND due=?').run(id, row.due!)
      this.db.prepare('DELETE FROM schedule_periods WHERE schedule=? AND due=?').run(id, row.due!)
    }
    this.db.prepare('UPDATE schedule_rules SET action=?,expression=?,zone=? WHERE schedule=?').run(action, rule.expression, rule.timeZone, id)
    this.actions.define(id, action, null, 'always', null)
    const due = this.nextRegular(id, rule, now, null)
    if (!due) throw new Error('recurrence_has_no_future_occurrence')
    const schedule = this.db.prepare('SELECT version FROM schedules WHERE id=?').get(id)!
    this.arm(id, due, instruction, Number(schedule.version), now)
    this.project(id)
  }
  addAction(id:string,key:string,clock:string,condition:string,file:string|null){
    this.actions.define(id,key,clock,condition,file)
    const rows=this.db.prepare(`SELECT p.due,p.timer,p.state,coalesce(x.effective,p.due) AS at,v.zone
      FROM schedule_periods p JOIN schedule_period_versions pv USING(schedule,due) JOIN schedule_rule_versions v USING(schedule,version)
      LEFT JOIN schedule_period_exceptions x USING(schedule,due) WHERE p.schedule=? AND p.state IN ('scheduled','paused')`).all(id)
    for(const p of rows) this.actions.materialize(id,String(p.due),String(p.at),String(p.zone),p.timer as string|null,Date.now(),p.state==='scheduled')
  }
  view(id:string,before?:string,limit=2,includeInactive=false){
    if(!includeInactive && this.db.prepare("SELECT 1 FROM schedule_modes WHERE schedule=? AND mode='once'").get(id)) return null
    const rule=this.db.prepare('SELECT expression,zone,policy AS catch_up FROM schedule_rules JOIN schedule_catch_up USING(schedule) WHERE schedule=?').get(id)
    if(!rule) return null
    const periods=this.db.prepare(`SELECT v.version AS rule_version,p.due,coalesce((SELECT completion FROM schedule_period_items i WHERE i.schedule=p.schedule AND i.due=p.due),'open') AS completion,coalesce(e.effective,p.due) AS effective_at,CASE WHEN e.due IS NULL THEN NULL WHEN e.effective IS NULL THEN 'skip' ELSE 'move' END AS exception,CASE WHEN g.group_id IS NOT NULL THEN 'published' WHEN (SELECT output_decision FROM runs WHERE id=m.run_id)='silent' THEN 'silent' ELSE p.state END AS state,p.notice,g.group_id,g.published_at,mx.reason AS missed_reason,mx.recognized_at FROM schedule_periods p JOIN schedule_period_versions v USING(schedule,due) LEFT JOIN schedule_period_exceptions e USING(schedule,due)
      LEFT JOIN schedule_missed_periods mx USING(schedule,due) LEFT JOIN run_events m ON m.event_id=p.notice LEFT JOIN outbox_groups g ON g.run_id=m.run_id
      WHERE p.schedule=? AND (? IS NULL OR p.due<?) ORDER BY p.due DESC LIMIT ?`).all(id,before??null,before??null,limit+1)
    const pending=this.db.prepare(`SELECT coalesce(e.effective,p.due) AS due,v.version FROM schedule_periods p
      JOIN schedule_period_versions v USING(schedule,due) LEFT JOIN schedule_period_exceptions e USING(schedule,due)
      WHERE schedule=? AND state='scheduled' ORDER BY 1,p.due LIMIT 1`).get(id)
    const versions=this.db.prepare('SELECT version,starts,ends,expression,zone FROM schedule_rule_versions WHERE schedule=? AND version=coalesce(?,(SELECT max(version) FROM schedule_rule_versions WHERE schedule=?))').all(id,pending?.version??null,id).map(v=>({...v}))
    const nextAction=this.db.prepare("SELECT min(at) AS at FROM schedule_action_runs WHERE schedule=? AND state='scheduled'").get(id)
    const nextRule=versions[0]
    return {...rule,expression:nextRule?.expression??rule.expression,zone:nextRule?.zone??rule.zone,versions,next_action_at:nextAction?.at??null,next_rule_version:pending?.version??null,next_at:pending?.due??null,periods:periods.slice(0,limit).map(row=>({...row})),older_before:periods.length>limit?periods[limit-1]!.due:null}
  }
  // Range reads include materialized exceptions and a read-only projection beyond the scheduler frontier.
  periodsInRange(id:string,from:string|null,through:string|null){
    const versions=this.db.prepare('SELECT version,expression,zone,starts,ends FROM schedule_rule_versions WHERE schedule=?').all(id)
    const entries=this.db.prepare(`SELECT p.due,coalesce(e.effective,p.due) AS effective_at,p.state,v.version
      FROM schedule_periods p JOIN schedule_period_versions v USING(schedule,due)
      LEFT JOIN schedule_period_exceptions e USING(schedule,due) WHERE p.schedule=?`).all(id)
    const periods=[]
    for(const version of versions){
      const local=new Intl.DateTimeFormat('sv-SE',{timeZone:String(version.zone),year:'numeric',month:'2-digit',day:'2-digit'})
      const inRange=(at:string)=>{const day=local.format(new Date(at));return (!from || day>=from) && (!through || day<=through)}
      const saved=entries.filter(p=>p.version===version.version)
      for(const p of saved) if(inRange(String(p.effective_at))) periods.push({due:p.due,effective_at:p.effective_at,state:p.state,version:p.version,zone:version.zone})
      const pending=saved.filter(p=>p.state==='scheduled'||p.state==='paused')
      if(!through || !pending.length) continue
      const floor=pending.map(p=>String(p.due)).sort()[0]!
      const existing=new Set(saved.map(p=>p.due))
      const rule=parse(String(version.expression))
      let after=Math.max(Date.parse(floor),from ? Date.parse(from)-86400000 : Date.parse(floor))
      const ceiling=Date.parse(through)+2*86400000
      while(after<ceiling){
        const due=rule.next(after)
        if(!due || (version.ends && due>=String(version.ends))) break
        after=Date.parse(due)
        if(!existing.has(due) && inRange(due)){
          if(periods.length>=512) throw new ScheduleError('calendar_range_too_large',400,'calendar_range_too_large: narrow the requested dates')
          periods.push({due,effective_at:due,version:version.version,state:'projected',zone:version.zone})
        }
      }
    }
    return periods.sort((a,b)=>String(a.effective_at).localeCompare(String(b.effective_at)))
  }
  private versionAt(id:string,due:string){
    return this.db.prepare(`SELECT v.* FROM schedule_rule_versions v JOIN schedules s ON s.id=v.schedule
      WHERE v.schedule=? AND s.bot=? AND starts<=? AND (ends IS NULL OR ends>?) ORDER BY v.version DESC LIMIT 1`)
      .get(id,this.bot,due,due)
  }
  revise(id:string,args:Record<string,unknown>){
    const from=instant(args.from),boundary=Date.parse(from),now=Date.now()
    const old=this.versionAt(id,from)
    const plan=this.db.prepare(`SELECT s.state,s.version,a.instruction FROM schedules s JOIN schedule_rules r ON r.schedule=s.id
      JOIN schedule_actions a ON a.id=r.action WHERE s.id=? AND s.bot=?`).get(id,this.bot)
    if(!old || !plan || !['active','paused'].includes(String(plan.state)) || boundary<=now ||
       parse(String(old.expression)).next(boundary-1)!==from) throw new Error('from_must_be_a_future_original_occurrence')
    const replacement=parse(String(args.recurrence))
    const existing=this.db.prepare(`SELECT p.*,v.version,e.effective,e.due AS exception FROM schedule_periods p
      JOIN schedule_period_versions v USING(schedule,due) LEFT JOIN schedule_period_exceptions e USING(schedule,due)
      WHERE p.schedule=? AND p.due>=? AND p.notice IS NULL AND NOT EXISTS(
        SELECT 1 FROM schedule_action_runs ax WHERE ax.schedule=p.schedule AND ax.due=p.due AND ax.notice IS NOT NULL)`).all(id,from)
    const version=Number(this.db.prepare('SELECT max(version) AS last FROM schedule_rule_versions WHERE schedule=?').get(id)!.last)+1
    this.db.prepare(`UPDATE schedule_rule_versions SET ends=max(?,starts) WHERE schedule=? AND (ends IS NULL OR ends>?)`).run(from,id,from)
    this.db.prepare('INSERT INTO schedule_rule_versions VALUES(?,?,?,NULL,?,?)').run(id,version,from,replacement.expression,replacement.timeZone)
    for(const row of existing){
      const wakes=this.db.prepare("SELECT timer FROM schedule_action_runs WHERE schedule=? AND due=? AND timer IS NOT NULL AND state='scheduled'").all(id,row.due!)
      for(const wake of wakes) this.timers.cancel(String(wake.timer))
      if(row.timer) this.timers.cancel(String(row.timer))
      this.db.prepare('INSERT INTO schedule_replaced_periods VALUES(?,?,?,?,?,?,?,?)')
        .run(id,row.due!,row.version!,row.timer!,row.state!,row.exception?(row.effective?'move':'skip'):null,row.effective!,version)
      this.db.prepare('DELETE FROM schedule_period_exceptions WHERE schedule=? AND due=?').run(id,row.due!)
      this.db.prepare('DELETE FROM schedule_periods WHERE schedule=? AND due=?').run(id,row.due!)
    }
    const next=this.nextRegular(id,replacement,boundary-1,null)
    if(!next) throw new Error('replacement_has_no_future_occurrence')
    this.db.prepare('UPDATE schedule_rules SET expression=?,zone=? WHERE schedule=?').run(replacement.expression,replacement.timeZone,id)
    if(plan.state==='paused') this.db.prepare("INSERT INTO schedule_periods(schedule,due,state) VALUES(?,?,'paused')").run(id,next)
    else this.arm(id,next,String(plan.instruction),Number(plan.version),now)
    this.project(id)
  }
  editPeriod(id:string,args:Record<string,unknown>){
    const plan=this.db.prepare(`SELECT r.expression,s.state,s.version,a.instruction FROM schedule_rules r JOIN schedules s ON s.id=r.schedule
      JOIN schedule_actions a ON a.id=r.action WHERE s.id=? AND s.bot=?`).get(id,this.bot)
    if(!plan || !['active','paused'].includes(String(plan.state))) throw new Error('expected_open_recurring_schedule')
    const due=instant(args.original_at),ms=Date.parse(due),now=Date.now()
    const revision=this.versionAt(id,due)
    if(!revision) throw new Error('expected_rule_occurrence')
    const rule=parse(String(revision.expression))
    const row=this.db.prepare(`SELECT p.*,e.due AS exception,e.effective FROM schedule_periods p LEFT JOIN schedule_period_exceptions e USING(schedule,due)
      WHERE p.schedule=? AND p.due=?`).get(id,due)
    if(rule.next(ms-1)!==due || (row && !['paused','scheduled'].includes(String(row.state))) || Date.parse(String(row?.effective??due))<=now) throw new Error('expected_unprocessed_rule_occurrence')
    if((args.action==='move')!==(args.to!==undefined)) throw new Error('move_requires_new_time_and_skip_takes_none')
    const effective=args.action==='move'?instant(args.to):null
    if(effective && Date.parse(effective)<=now) throw new Error('expected_future_replacement')
    if(row?.timer) this.timers.cancel(String(row.timer))
    const state=effective ? (plan.state==='paused'?'paused':'scheduled') : 'skipped'
    this.db.prepare(`INSERT INTO schedule_periods(schedule,due,state) VALUES(?,?,?)
      ON CONFLICT(schedule,due) DO UPDATE SET state=excluded.state`).run(id,due,state)
    this.db.prepare(`INSERT INTO schedule_period_exceptions VALUES(?,?,?)
      ON CONFLICT(schedule,due) DO UPDATE SET effective=excluded.effective`).run(id,due,effective)
    if(effective && plan.state==='active') this.arm(id,due,String(plan.instruction),Number(plan.version),now,effective)
    if(row && !row.exception){
      const next=this.nextRegular(id,rule,ms,revision.ends as string|null)
      if(next && plan.state==='active') this.arm(id,next,String(plan.instruction),Number(plan.version),now)
      else if(next) this.db.prepare("INSERT INTO schedule_periods(schedule,due,state) VALUES(?,?,'paused')").run(id,next)
    }
    this.actions.sync(id)
    this.project(id)
  }
  sync(id:string){
    if(this.db.prepare("SELECT 1 FROM schedule_modes WHERE schedule=? AND mode='once'").get(id)) return
    // Retain published receipts; retire outstanding notices under the same lock as publication.
    this.db.prepare(`UPDATE schedule_periods AS p SET state=CASE s.state WHEN 'paused' THEN 'skipped' ELSE 'cancelled' END
      FROM schedules s WHERE p.schedule=s.id AND s.id=? AND s.bot=? AND p.state='queued'
      AND (s.state='cancelled' OR ((s.state='paused' OR s.id IN (SELECT schedule FROM schedule_manual_ends)) AND EXISTS(
        SELECT 1 FROM events n LEFT JOIN run_events m ON m.event_id=n.id LEFT JOIN runs r ON r.id=m.run_id
        WHERE n.id=p.notice AND n.type='schedule.notice' AND (r.id IS NULL OR r.status IN ('claimed','running')))))
      AND NOT EXISTS(SELECT 1 FROM run_events m JOIN outbox_groups g ON g.run_id=m.run_id
        WHERE m.event_id=p.notice)`).run(id,this.bot)
    const rows=this.db.prepare(`SELECT e.effective,e.due AS exception,s.state,s.version,rev.expression,rev.ends,a.instruction,p.due,p.state AS period_state,p.timer
      FROM schedules s JOIN schedule_rules r ON r.schedule=s.id JOIN schedule_actions a ON a.id=r.action
      JOIN schedule_periods p ON p.schedule=s.id JOIN schedule_period_versions pv ON pv.schedule=p.schedule AND pv.due=p.due JOIN schedule_rule_versions rev ON rev.schedule=p.schedule AND rev.version=pv.version LEFT JOIN schedule_period_exceptions e USING(schedule,due) WHERE s.id=? AND s.bot=? AND p.state IN ('paused','scheduled')`).all(id,this.bot)
    for(const row of rows){
      const update=(state:string)=>this.db.prepare('UPDATE schedule_periods SET state=? WHERE schedule=? AND due=?').run(state,id,row.due!)
      if(row.state!=='active'){
        if(row.timer) this.timers.cancel(String(row.timer))
        update(row.state==='paused'?'paused':'cancelled')
      }else if(row.period_state==='paused'){
        const rule=parse(String(row.expression)),now=Date.now()
        if(row.exception){
          if(Date.parse(String(row.effective))<=now) update('skipped')
          else this.arm(id,String(row.due),String(row.instruction),Number(row.version),now,String(row.effective))
          continue
        }
        let due:string|undefined=String(row.due)
        while(due && Date.parse(due)<=now){
          if(due===row.due) update('skipped')
          else this.db.prepare("INSERT INTO schedule_periods(schedule,due,state) VALUES(?,?,'skipped')").run(id,due)
          due=this.nextRegular(id,rule,Date.parse(due),row.ends as string|null)
        }
        if(due) this.arm(id,due,String(row.instruction),Number(row.version),now)
      }
    }
    this.actions.sync(id)
    if(rows.length) this.project(id)
  }
  fire(timer:string,now:number,notify:PeriodNotify){
    if(this.actions.fire(timer,this.bot,now,notify)){
      const owner=this.db.prepare('SELECT schedule FROM schedule_action_runs WHERE timer=?').get(timer)
      if(owner) this.project(String(owner.schedule))
      return true
    }
    const owner=this.db.prepare(`SELECT p.schedule,p.state,s.version,a.id AS action,a.instruction,c.policy FROM schedule_periods p
      JOIN schedules s ON s.id=p.schedule JOIN schedule_rules r USING(schedule) JOIN schedule_catch_up c USING(schedule)
      JOIN schedule_actions a ON a.id=r.action WHERE p.timer=? AND s.bot=?`).get(timer,this.bot)
    if(!owner) return false
    // A second due timer can belong to a moved occurrence reconciled in the same scan.
    if(owner.state!=='scheduled') return true
    const id=String(owner.schedule),cutoff=new Date(now).toISOString()
    const cursors=this.db.prepare(`SELECT p.due,e.effective,r.expression,r.zone,r.ends FROM schedule_periods p
      JOIN schedule_period_versions v USING(schedule,due) JOIN schedule_rule_versions r USING(schedule,version)
      LEFT JOIN schedule_period_exceptions e USING(schedule,due)
      WHERE p.schedule=? AND p.state='scheduled' AND coalesce(e.effective,p.due)<=?`).all(id,cutoff)
    const periods:{due:string,at:string,zone:string}[]=[]
    for(const cursor of cursors){
      const zone=String(cursor.zone)
      if(cursor.effective){
        periods.push({due:String(cursor.due),at:String(cursor.effective),zone})
        continue
      }
      const rule=parse(String(cursor.expression))
      let due:string|undefined=String(cursor.due)
      while(due && due<=cutoff){
        periods.push({due,at:due,zone})
        due=this.nextRegular(id,rule,Date.parse(due),cursor.ends as string|null)
        if(due && due<=cutoff) this.db.prepare("INSERT INTO schedule_periods(schedule,due,state) VALUES(?,?,'scheduled')").run(id,due)
      }
      if(due) this.arm(id,due,String(owner.instruction),Number(owner.version),now)
    }
    periods.sort((a,b)=>a.at.localeCompare(b.at)||a.due.localeCompare(b.due))
    const latest=periods.at(-1)
    for(const period of periods){
      const calendar=new Intl.DateTimeFormat('en-CA',{timeZone:period.zone})
      const priorDay=calendar.format(new Date(period.at))!==calendar.format(now)
      const missed=owner.policy==='same_day' && priorDay ? 'expired_local_day'
        : owner.policy!=='each' && latest && period!==latest && (priorDay || period.at<latest.at) ? 'newer_period_due' : null
      const primaryTimer=this.db.prepare('SELECT timer FROM schedule_periods WHERE schedule=? AND due=?').get(id,period.due)?.timer
      this.actions.materialize(id,period.due,period.at,period.zone,primaryTimer as string|null,now)
      const notice=this.actions.dispatch(id,period.due,period.zone,now,notify,priorDay || periods.length>1,missed)
      this.db.prepare('UPDATE schedule_periods SET state=?,notice=? WHERE schedule=? AND due=?')
        .run(missed?'skipped':'queued',notice,id,period.due)
      if(missed) this.db.prepare('INSERT INTO schedule_missed_periods VALUES(?,?,?,?)').run(id,period.due,missed,cutoff)
    }
    this.project(id)
    return true
  }
}
