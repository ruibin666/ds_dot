import {resolveOccurrenceWork,readWorkOccurrence} from '../../calendar/lib/index.js'
import type { DatabaseSync } from 'node:sqlite'

export class WorkRecord {
  constructor(private db:DatabaseSync,private bot:string,private run:string){}

  start(preceding:unknown) {
    this.db.prepare('INSERT OR IGNORE INTO work_turns VALUES(?,?,?)').run(this.run,this.run,JSON.stringify(preceding))
  }

  private id(){
    return String(this.db.prepare('SELECT work_id FROM work_turns WHERE run_id=?').get(this.run)?.work_id??this.run)
  }

  recent(){
    return this.db.prepare(`SELECT w.work_id,substr(e.payload->>'text',1,300) AS request,max(w.rowid) AS activity
      FROM work_turns w JOIN runs r ON r.id=w.run_id JOIN run_events m ON m.run_id=w.work_id
      JOIN events e ON e.id=m.event_id WHERE r.bot_id=? AND w.work_id<>? AND w.run_id<>?
        AND NOT EXISTS(SELECT 1 FROM deferred_bash_calls d JOIN work_turns p ON p.run_id=d.run_id
          WHERE p.work_id=w.work_id AND d.consumed=0)
      GROUP BY w.work_id ORDER BY activity DESC LIMIT 6`).all(this.bot,this.id(),this.run)
  }

  resume(id?:string,schedule?:string,occurrenceRun?:string){
    if(occurrenceRun!==undefined && !schedule) throw Error('occurrence_run_requires_schedule_id')
    if(schedule!==undefined){
      if(id!==undefined) throw Error('for_calendar_work_send_schedule_id_alone_or_with_occurrence_run_from_history')
      id=resolveOccurrenceWork(this.db,this.bot,schedule,occurrenceRun)
    }else if(!id || (id!==this.id() && !this.recent().some(row=>row.work_id===id))) throw Error('unknown_work_record')
    if(id===this.id()) return this.snapshot()
    if(this.id()!==this.run) throw Error('work_already_selected')
    this.db.prepare('UPDATE work_turns SET work_id=? WHERE run_id=?').run(id,this.run)
    return this.snapshot()
  }

  beginStep(call:string,tool:string,reference:string){
    this.db.prepare('INSERT OR IGNORE INTO work_observations VALUES(?,?,?,?,?,?)')
      .run(this.run,call,tool,reference,'',-1)
  }

  observe(call:string,tool:string,reference:string,excerpt:string,failed:boolean){
    this.db.prepare('INSERT OR REPLACE INTO work_observations VALUES(?,?,?,?,?,?)')
      .run(this.run,call,tool,reference,excerpt,Number(failed))
  }

  readObservation(id:number,offset:number){
    if(!Number.isSafeInteger(id)||!Number.isSafeInteger(offset)||offset<0) throw Error('invalid_observation')
    const row=this.db.prepare(`SELECT o.tool,o.reference,substr(o.excerpt,?,4000) AS text,length(o.excerpt) AS total
      FROM work_observations o JOIN work_turns w USING(run_id) JOIN runs r ON r.id=w.run_id
      WHERE o.rowid=? AND w.work_id=? AND r.bot_id=?`).get(offset+1,id,this.id(),this.bot)
    if(!row) throw Error('unknown_observation')
    return row
  }

  handoffScope(events:string[]){
    const selected=new Set(events)
    const inputs=this.db.prepare('SELECT e.id,e.sequence FROM events e JOIN run_events m ON e.id=m.event_id WHERE m.run_id=? AND e.bot_id=?').all(this.run,this.bot)
    const sequences=new Set(inputs.filter(row=>selected.has(String(row.id))).map(row=>row.sequence))
    const completeTurn=inputs.length>0 && inputs.length===sequences.size
    // Explicitly resumed work may contribute earlier single-input turns.
    const earlier=this.db.prepare(`SELECT w.run_id,min(e.sequence) AS sequence FROM work_turns w
      JOIN run_events m USING(run_id) JOIN events e ON e.id=m.event_id
      WHERE w.work_id=? AND w.run_id<>? AND e.bot_id=? GROUP BY w.run_id HAVING count(*)=1`).all(this.id(),this.run,this.bot)
    const runs=new Set(completeTurn?[this.run]:[])
    if(completeTurn) for(const row of earlier){
      sequences.add(row.sequence)
      runs.add(String(row.run_id))
    }
    return {sequences,runs}
  }

  handoffEvidence(events:string[]){
    const work=this.describe(this.id())
    const {sequences,runs}=this.handoffScope(events)
    return {work_id:work.work_id,user_requests:work.user_requests.filter(row=>sequences.has(row.sequence)),
      observations:work.observations.filter(row=>runs.has(String(row.run_id))),
      ...(work.scheduled_occurrence?{scheduled_occurrence:work.scheduled_occurrence}:{})}
  }

  snapshot(){
    const id=this.id()
    const current=this.describe(id)
    // Preserve adjacency as evidence even if the model can answer without calling resume_work.
    // Only the model can declare that two requests are the same work.
    const row=this.db.prepare(`SELECT w.work_id,i.evidence->>'stop' AS stopped FROM work_turns w
      JOIN immediate_responses i USING(run_id) JOIN runs r ON r.id=w.run_id
      WHERE r.bot_id=? AND w.rowid<(SELECT rowid FROM work_turns WHERE run_id=?)
      ORDER BY w.rowid DESC LIMIT 1`).get(this.bot,this.run)
    if(row && row.work_id!==id && ['time_limit','round_limit','loop_error'].includes(String(row.stopped)))
      return {...current,previous_interrupted_work:this.describe(String(row.work_id))}
    return current
  }

  private describe(id:string){
    const turns=this.db.prepare(`SELECT w.run_id,w.preceding,r.result,i.evidence->>'stop' AS stop,i.evidence->>'action_outcome' AS action_outcome FROM work_turns w JOIN runs r ON r.id=w.run_id LEFT JOIN immediate_responses i ON i.run_id=r.id
      WHERE w.work_id=? AND r.bot_id=? ORDER BY w.rowid DESC LIMIT 6`).all(id,this.bot).reverse()
    const requests=this.db.prepare(`SELECT DISTINCT e.sequence,e.payload->>'text' AS text FROM events e
      JOIN run_events m ON m.event_id=e.id JOIN work_turns w ON w.run_id=m.run_id
      WHERE w.work_id=? AND e.bot_id=? ORDER BY e.sequence`).all(id,this.bot)
    const observations=this.db.prepare(`SELECT o.run_id,o.rowid AS observation_id,o.tool,o.reference,substr(o.excerpt,1,850) AS excerpt,length(o.excerpt) AS available_chars,o.failed FROM work_observations o
      JOIN work_turns w USING(run_id) JOIN runs r ON r.id=w.run_id WHERE w.work_id=? AND r.bot_id=? ORDER BY o.rowid DESC LIMIT 32`).all(id,this.bot).reverse()
    const tasks=this.db.prepare(`SELECT DISTINCT op.task_id,op.summary,t.status FROM response_operations op
      JOIN work_turns w USING(run_id) JOIN task_state t USING(task_id) JOIN runs r ON r.id=w.run_id WHERE w.work_id=? AND r.bot_id=?`).all(id,this.bot)
    const period=readWorkOccurrence(this.db,this.bot,id)
    return {work_id:id,...(period?{scheduled_occurrence:{schedule:period.schedule,period:period.period,event:period.event,
      agreement:JSON.parse(String(period.agreement)),observation:JSON.parse(String(period.observation))}}:{}),user_requests:requests,observations,tasks,turns:turns.map(row=>{
      const result=row.result && JSON.parse(String(row.result))
      return {...(row.stop?{stop:row.stop}:{}),...(row.action_outcome?{action_outcome:row.action_outcome}:{}),preceding_exchange:JSON.parse(String(row.preceding)),...(result?{published_reply:result.text,delivered_files:result.attachments??[]}:{})}
    })}
  }
}
