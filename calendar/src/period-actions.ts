import type {DatabaseSync} from 'node:sqlite'
import type {CalendarClock,ScheduleTimers} from './ports.ts'

export type PeriodNotify=(action:string,period:string,at:string,instruction:string,zone:string,late:boolean,file:string|null)=>string

export class PeriodActions {
  constructor(private db:DatabaseSync,private timers:ScheduleTimers,private localInstant:CalendarClock['localInstant']){}

  define(schedule:string,action:string,time:string|null,condition:string,file:string|null){
    if(time!==null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw Error('expected_local_time_HH_mm')
    this.db.prepare('INSERT INTO schedule_action_rules VALUES(?,?,?,?,?)').run(action,schedule,time,condition,file)
  }

  mark(schedule:string,due:string,completion:string){
    const changed=this.db.prepare('UPDATE schedule_period_items SET completion=? WHERE schedule=? AND due=?').run(completion,schedule,due)
    if(!changed.changes) throw Error('unknown_original_period')
  }

  skip(schedule:string,due:string,action:string){
    const row=this.db.prepare(`SELECT x.state,x.reason,x.timer,r.local_time,n.type,run.status,g.group_id
      FROM schedule_action_runs x JOIN schedule_action_rules r USING(action)
      LEFT JOIN events n ON n.id=x.notice LEFT JOIN run_events m ON m.event_id=x.notice
      LEFT JOIN runs run ON run.id=m.run_id LEFT JOIN outbox_groups g ON g.run_id=run.id
      WHERE x.schedule=? AND x.due=? AND x.action=?`).get(schedule,due,action)
    if(!row) throw Error('unknown_period_action')
    if(row.reason==='skipped_by_user') return
    if(!['scheduled','paused','queued'].includes(String(row.state)) || row.group_id ||
      (row.status && (row.type!=='schedule.notice' || !['claimed','running'].includes(String(row.status))))) throw Error('period_action_already_processed')
    // The primary timer also advances the recurrence and dispatches sibling actions.
    if(row.local_time && row.timer) this.timers.cancel(String(row.timer))
    this.db.prepare("UPDATE schedule_action_runs SET state='silent',reason='skipped_by_user' WHERE schedule=? AND due=? AND action=?")
      .run(schedule,due,action)
  }

  materialize(schedule:string,due:string,at:string,zone:string,timer:string|null,now:number,active=true){
    const rules=this.db.prepare(`SELECT r.*,a.instruction FROM schedule_action_rules r JOIN schedule_actions a ON a.id=r.action
      WHERE r.schedule=? AND a.state='recorded'`).all(schedule)
    for(const r of rules){
      let when=at
      if(r.local_time){
        const [H,M]=String(r.local_time).split(':').map(Number)
        const D=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(at))
        when=this.localInstant({D,H,M,time_zone:zone}).at
      }
      const prior=this.db.prepare('SELECT at,state,timer FROM schedule_action_runs WHERE schedule=? AND due=? AND action=?').get(schedule,due,r.action!)
      if(prior && !['scheduled','paused'].includes(String(prior.state))) continue
      let wake=timer
      if(r.local_time){
        wake=prior?.timer as string??null
        if(wake && (when!==prior?.at || prior?.state==='paused')){
          this.timers.cancel(wake)
          wake=null
        }
        if(active && !wake && when<at && Date.parse(when)>now){
          wake=this.timers.create({creation_key:JSON.stringify(['early-action',r.action,due,timer,when]),at:when,time_zone:zone,instruction:r.instruction},now).id
        }
      }
      this.db.prepare(`INSERT INTO schedule_action_runs(schedule,due,action,at,timer,state)
        VALUES(?,?,?,?,?,'scheduled') ON CONFLICT(schedule,due,action) DO UPDATE SET at=excluded.at,timer=excluded.timer
        WHERE schedule_action_runs.state IN ('scheduled','paused')`).run(schedule,due,r.action!,when,wake)
    }
  }

  dispatch(schedule:string,due:string,zone:string,now:number,notify:PeriodNotify,late:boolean,missed:string|null,only?:string){
    const rows=this.db.prepare(`SELECT x.*,a.instruction,a.state AS agreement,r.condition,r.file,r.local_time,i.completion
      FROM schedule_action_runs x JOIN schedule_action_rules r USING(action) JOIN schedule_actions a ON a.id=x.action
      LEFT JOIN schedule_period_items i USING(schedule,due) WHERE x.schedule=? AND x.due=? AND x.state='scheduled'
      AND (? IS NULL OR x.action=?)`).all(schedule,due,only??null,only??null)
    let primaryNotice:string|null=null
    for(const x of rows){
      let reason=missed
      if(!reason && x.agreement==='cancelled') reason='action_cancelled'
      if(!reason && Date.parse(String(x.at))>now){
        if(!x.timer){
          const timer=this.timers.create({creation_key:JSON.stringify(['period-action',x.action,due,x.at]),at:x.at,time_zone:zone,instruction:x.instruction},now)
          this.db.prepare('UPDATE schedule_action_runs SET timer=? WHERE schedule=? AND due=? AND action=?').run(timer.id,schedule,due,x.action!)
        }
        continue
      }
      if(!reason && x.condition==='if_incomplete' && x.completion && x.completion!=='open') reason='period_'+x.completion
      const notice=reason?null:notify(String(x.action),due,String(x.at),String(x.instruction),zone,late,x.file as string|null)
      this.db.prepare('UPDATE schedule_action_runs SET state=?,notice=?,reason=? WHERE schedule=? AND due=? AND action=?')
        .run(reason?'silent':'queued',notice,reason,schedule,due,x.action!)
      if(!x.local_time) primaryNotice=notice
    }
    return primaryNotice
  }

  sync(schedule:string,now=Date.now()){
    const rows=this.db.prepare(`SELECT x.*,s.id IN (SELECT schedule FROM schedule_manual_ends) AS manually_ended,s.state AS plan,p.state AS period,a.state AS agreement,r.local_time,a.instruction,v.zone
      FROM schedule_action_runs x JOIN schedule_actions a ON a.id=x.action JOIN schedule_action_rules r USING(action)
      JOIN schedule_periods p USING(schedule,due) JOIN schedules s ON s.id=x.schedule
      JOIN schedule_period_versions pv USING(schedule,due) JOIN schedule_rule_versions v ON v.schedule=x.schedule AND v.version=pv.version
      WHERE x.schedule=? AND x.state IN ('scheduled','paused','queued') AND NOT EXISTS(
        SELECT 1 FROM run_events m JOIN runs r ON r.id=m.run_id WHERE m.event_id=x.notice AND r.status NOT IN ('claimed','running')) AND NOT EXISTS(
        SELECT 1 FROM run_events m JOIN outbox_groups g ON g.run_id=m.run_id WHERE m.event_id=x.notice)`).all(schedule)
    for(const x of rows){
      const cancelled=x.manually_ended || x.plan==='cancelled' || x.period==='cancelled' || x.agreement==='cancelled'
      const paused=x.plan==='paused' || x.period==='paused'
      let state:string,reason:string|null=null,timer=x.timer
      if(cancelled || x.period==='skipped' || paused){
        if(x.local_time && timer) this.timers.cancel(String(timer))
        state=cancelled?'cancelled':paused && !x.notice?'paused':'skipped'
        reason=x.manually_ended?'manually_ended':cancelled?'cancelled':paused?'paused_before_publication':'period_skipped'
      }else if(x.state==='paused'){
        state=Date.parse(String(x.at))<=now?'skipped':'scheduled'
        if(state==='skipped') reason='elapsed_while_paused'
        else if(x.local_time && x.period==='queued') timer=this.timers.create({creation_key:'resume-period-action:'+x.action+':'+x.due+':'+(timer??''),at:x.at,time_zone:x.zone,instruction:x.instruction},now).id
      }else continue
      this.db.prepare('UPDATE schedule_action_runs SET state=?,reason=?,timer=? WHERE schedule=? AND due=? AND action=?').run(state,reason,timer!,schedule,x.due!,x.action!)
    }
  }

  fire(timer:string,bot:string,now:number,notify:PeriodNotify){
    const x=this.db.prepare(`SELECT x.*,v.zone,s.state AS plan FROM schedule_action_runs x JOIN schedules s ON s.id=x.schedule
      JOIN schedule_action_rules a USING(action) JOIN schedule_period_versions pv USING(schedule,due)
      JOIN schedule_rule_versions v ON v.schedule=x.schedule AND v.version=pv.version WHERE x.timer=? AND a.local_time IS NOT NULL AND s.bot=?`).get(timer,bot)
    if(!x) return false
    if(x.state==='scheduled') this.dispatch(String(x.schedule),String(x.due),String(x.zone),now,notify,false,
      ['paused','cancelled'].includes(String(x.plan))?'plan_'+x.plan:null,String(x.action))
    return true
  }
}
