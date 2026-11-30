import type {DatabaseSync} from 'node:sqlite'
import {observeVersion,reason} from './schedule-checks.ts'

// Keep comparison factual. The model interprets whether an edit matters to the agreement.
function difference(previous:Buffer,current:Buffer) {
  const before=previous.toString('utf8'),after=current.toString('utf8')
  let first=0,left=before.length,right=after.length
  while(first<left && first<right && before[first]===after[first]) first++
  while(left>first && right>first && before[left-1]===after[right-1]) {left--;right--}
  const excerpt=(value:string,end:number)=>value.slice(Math.max(0,first-120),Math.min(end+120,first+3200))
  const truncated=Math.max(left,right)-first>3080
  const edits:{line:number;before:string;after:string}[]=[]
  if(truncated && Math.max(before.length,after.length)<=512*1024){
    const oldLines=before.slice(first,left).split('\n'),newLines=after.slice(first,right).split('\n')
    if(oldLines.length===newLines.length){
      const startLine=before.slice(0,first).split('\n').length
      for(let i=0;i<oldLines.length && edits.length<8;i++){
        if(oldLines[i]!==newLines[i]) edits.push({line:startLine+i,before:oldLines[i]!.slice(0,400),after:newLines[i]!.slice(0,400)})
      }
    }
  }
  return {identical:before===after,offset:first,before:excerpt(before,left),after:excerpt(after,right),
    excerpt_truncated:truncated,...(edits.length?{changed_line_excerpts:edits}:{})}
}

export class ScheduleWork {
  constructor(private db:DatabaseSync,private directory:string){}
  prepareWake(action:string,period:string,bot:string,chatSource:string,facts:Record<string,unknown>){
    const agreement=this.db.prepare(`SELECT s.origin_run,s.id AS schedule,a.instruction,w.material FROM schedule_work w
      JOIN schedule_actions a ON a.id=w.action JOIN schedules s ON s.id=a.schedule WHERE w.action=? AND s.bot=?`).get(action,bot)
    if(!agreement) return undefined
    const previous=this.db.prepare('SELECT event FROM schedule_work_periods WHERE action=? AND period=?').get(action,period)
    if(previous) return {previousEvent:String(previous.event)} as const
    // Use the run that added this action; later edits also include it in their receipts.
    const request=this.db.prepare(`SELECT e.payload->>'text' AS text FROM run_events m JOIN events e ON e.id=m.event_id
      WHERE m.run_id=(SELECT c.run FROM schedule_changes c WHERE c.schedule=? AND EXISTS(
        SELECT 1 FROM json_each(c.result,'$.actions') a WHERE a.value->>'id'=?)
        ORDER BY c.rowid LIMIT 1) AND e.bot_id=? AND e.source_id=? ORDER BY e.sequence`)
      .all(agreement.schedule!,action,bot,chatSource).map(row=>row.text)
    const execution={agreement:{...agreement,action,original_messages:request},period,facts}
    return {execution,text:request.length ? request.join('\n') : String(agreement.instruction)} as const
  }
  recordWake(action:string,period:string,event:string){
    this.db.prepare('INSERT INTO schedule_work_periods(action,period,event) VALUES(?,?,?)').run(action,period,event)
  }
  register(action:string,material?:string){
    const baseline=material ? observeVersion(this.directory,material,true)?.snapshot ?? null : null
    this.db.prepare('INSERT INTO schedule_work VALUES(?,?,?)').run(action,material??null,baseline)
  }
  history(action:string,limit=20){
    return this.db.prepare(`SELECT p.period,p.event,p.observation->>'read_error' AS read_error,p.observation->>'source_state' AS source_state,r.id AS run,r.status,r.output_decision,
      i.evidence->>'action_outcome' AS action_outcome,i.evidence->>'silent_reason' AS silent_reason,i.evidence->>'continuation_reason' AS continuation_reason,r.error_code,g.group_id,t.due_at AS next_check_at
      FROM schedule_work_periods p LEFT JOIN run_events m ON m.event_id=p.event
      LEFT JOIN runs r ON r.id=m.run_id LEFT JOIN immediate_responses i ON i.run_id=r.id
      LEFT JOIN outbox_groups g ON g.run_id=r.id LEFT JOIN timers t ON t.bot_id=r.bot_id AND t.creation_key='continue:'||p.event WHERE p.action=? ORDER BY p.rowid DESC LIMIT ?`).all(action,limit)
  }
  // The foreground worker already serializes runs per bot. Freeze this period's
  // observation across worker restarts; promote its baseline with the final receipt.
  observe(event:string){
    const row=this.db.prepare(`SELECT p.observation,w.material,w.baseline FROM schedule_work_periods p
      JOIN schedule_work w USING(action) WHERE p.event=?`).get(event)
    if(!row) return null
    if(row.observation) return JSON.parse(String(row.observation))
    let snapshot:Buffer|null=null,observation
    try {
      const file=row.material ? observeVersion(this.directory,String(row.material),true) : null
      if(!row.material) observation={source_state:'no_material_bound'}
      else if(!file) observation=row.baseline===null ? {file:row.material,source_state:'awaiting_first_file'} : {file:row.material,read_error:'ENOENT',previous_reference_available:true}
      else {
        snapshot=file.snapshot!
        observation={file:row.material,sha256:file.digest,...(row.baseline===null ? {source_state:'first_seen'} : {change:difference(Buffer.from(row.baseline as Uint8Array),snapshot)})}
      }
    }catch(error){observation={file:row.material,read_error:reason(error),previous_reference_available:row.baseline!==null}}
    this.db.prepare('UPDATE schedule_work_periods SET observation=?,snapshot=? WHERE event=?').run(JSON.stringify(observation),snapshot,event)
    return observation
  }
  read(event:string,version:string,offset:number){
    if(!['previous','current'].includes(version) || !Number.isSafeInteger(offset) || offset<0) throw Error('invalid_version_page')
    const row=this.db.prepare(`SELECT w.baseline,p.snapshot FROM schedule_work_periods p JOIN schedule_work w USING(action)
      WHERE p.event=?`).get(event)
    const data=version==='current'?row?.snapshot:row?.baseline
    if(!(data instanceof Uint8Array)) throw Error('version_unavailable')
    const text=Buffer.from(data).toString('utf8')
    return {offset,total:text.length,text:text.slice(offset,offset+5000)}
  }
  prior(event:string){
    const recent=this.db.prepare(`SELECT p.period,p.event,p.observation->>'sha256' AS sha256,p.observation->>'read_error' AS read_error,r.output_decision,
      i.evidence->>'action_outcome' AS action_outcome,i.evidence->>'silent_reason' AS silent_reason
      FROM schedule_work_periods p JOIN run_events m ON m.event_id=p.event JOIN runs r ON r.id=m.run_id
      JOIN immediate_responses i ON i.run_id=r.id
      WHERE p.action=(SELECT action FROM schedule_work_periods WHERE event=?) AND r.status='completed' AND p.event<>?
      ORDER BY p.rowid DESC LIMIT 3`).all(event,event)
    const last=this.db.prepare(`SELECT g.group_id,g.published_at,p.period,p.observation->>'sha256' AS sha256,p.observation->>'read_error' AS read_error
      FROM schedule_work_periods p JOIN run_events m ON m.event_id=p.event JOIN outbox_groups g ON g.run_id=m.run_id
      WHERE p.action=(SELECT action FROM schedule_work_periods WHERE event=?) AND g.output_key='final'
      ORDER BY g.sequence DESC LIMIT 1`).get(event)
    return {recent,last_delivery:last?{...last,parts:this.db.prepare('SELECT payload_json FROM outbox_items WHERE group_id=? ORDER BY position')
      .all(last.group_id!).flatMap(row=>JSON.parse(String(row.payload_json)))}:null}
  }
  settle(event:string,advance:boolean){
    if(advance) this.db.prepare(`UPDATE schedule_work SET baseline=p.snapshot FROM schedule_work_periods p
      WHERE schedule_work.action=p.action AND p.event=? AND p.snapshot IS NOT NULL
        AND NOT EXISTS(SELECT 1 FROM schedule_work_periods newer JOIN run_events m ON m.event_id=newer.event
          JOIN runs r ON r.id=m.run_id WHERE newer.action=p.action AND newer.rowid>p.rowid
          AND r.output_decision IS NOT NULL AND newer.observation->>'sha256' IS NOT NULL)`).run(event)
    this.db.prepare('UPDATE schedule_work_periods SET snapshot=NULL WHERE event=?').run(event)
  }
}

export function resolveOccurrenceWork(db:DatabaseSync,bot:string,schedule:string,occurrenceRun?:string){
  // A period's wake event is immutable. Resolve through the owning calendar
  // and execution, even after its work disappears from the recency window.
  const matches=db.prepare(`SELECT w.work_id FROM schedules s
    JOIN schedule_actions a ON a.schedule=s.id JOIN schedule_work_periods p ON p.action=a.id
    JOIN run_events m ON m.event_id=p.event JOIN runs r ON r.id=m.run_id
    JOIN work_turns w ON w.run_id=r.id
    WHERE s.id=? AND s.bot=? AND r.bot_id=? AND (? IS NULL OR r.id=?) LIMIT 2`)
    .all(schedule,bot,bot,occurrenceRun??null,occurrenceRun??null)
  if(matches.length>1) throw Error('select_occurrence_run_from_schedule_history')
  if(!matches.length) throw Error('unknown_work_record')
  return String(matches[0]!.work_id)
}

export function readWorkOccurrence(db:DatabaseSync,bot:string,id:string){
    return db.prepare(`SELECT a.schedule,p.period,p.event,e.payload->>'agreement' AS agreement,p.observation
      FROM schedule_work_periods p JOIN schedule_actions a ON a.id=p.action JOIN schedules s ON s.id=a.schedule
      JOIN events e ON e.id=p.event JOIN run_events m ON m.event_id=e.id
      WHERE m.run_id=? AND s.bot=? AND e.bot_id=?`).get(id,bot,bot)
}
