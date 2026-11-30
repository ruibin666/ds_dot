import {ensureScheduleModes} from './migrations.ts'
import type {ReadReceipt} from './ports.ts'
import {scheduleHistory} from './schedule-history.ts'
import type {ScheduleWork} from './schedule-work.ts'
import type {RecurringReminders} from './recurring-reminders.ts'
import type { ScheduleChecks } from './schedule-checks.ts'
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export class ScheduleError extends Error {
  constructor(readonly code:string, readonly status=400,message=code){super(message)}
}

const textField = (description:string) => ({type:'string',description,minLength:1,maxLength:1000})
const choice = (...values:string[]) => ({type:'string',enum:values})
const timeFields = {
  kind:choice('point','deadline','interval','window'),
  start:textField('Local date YYYY-MM-DD or local date and time YYYY-MM-DDTHH:mm. For deadline, the due boundary.'),
  end:textField('Required for interval or window only. Inclusive last date for all-day intervals.'),
  precision:choice('date','all_day','minute'),
  time_zone:textField('IANA time zone. Required for minute precision.')
}
const timing = {type:'object',properties:timeFields,required:['kind','start','precision'],additionalProperties:false}
const statutoryWorkdays = 'For a recurrence defined by statutory working days, including holidays and make-up workdays, pass statutory_workdays as the complete recurrence value. A verified holiday and make-up calendar is unavailable. Explain that limitation to the user. Both weekday approximations and daily checks need a separate agreement.'
const recurringAction={type:'object',properties:{
  instruction:textField('Commission for this action alone.'),
  local_time:textField('HH:mm on the occurrence date in the rule time zone. Use the earliest action time as DTSTART.'),
  condition:choice('always','if_incomplete'),
  delivery:{...choice('notify','attach_file'),description:'The output the user requested. Default notify sends text. A reminder to view a named report uses notify. Select attach_file only when the user asks to receive the file itself.'},
  file:textField('Workspace-relative attachment path, required only for attach_file. In text reminders keep the report name in the instruction.')
},required:['instruction','local_time'],additionalProperties:false}
const reminder = {type:'object',description:'An action the user asks Dot to perform. Omit this entire object for a calendar entry with no requested action, including a request for no reminder. Include it without a trigger only when the user actually wants a future action recorded pending a wakeup.',properties:{mode:{...choice('notify','execute'),description:'Use notify with trigger.file for simple file availability and file-version alerts. Use execute with material when Dot must interpret a file. Use notify for a reminder addressed to the user.'},material:textField('Live source file that Dot should inspect on each wakeup, relative to the workspace. The service snapshots it at registration and compares that same path each period. Use the actual report path. No separate baseline file is required.'),instruction:textField('The user’s commission in their own terms, including who acts and when to notify or stop. Preserve any explicit limits; leave the method open. For a start-relative reminder, describe the activity and keep its changing clock times in the structured time and trigger fields.'),
  trigger:{type:'object',properties:{valid_until:textField('For a standing execute watch with a time boundary, record its exclusive end as a timestamp with UTC offset. Also accepts the usefulness deadline for a one-time personal reminder that only makes sense before an event. Use occurrence_start for a timed calendar item, otherwise the agreed timestamp with UTC offset. Choose from the user’s agreement. Omit for a check or delivery that should still run once after downtime. The reminder time itself is not its expiry.'),time_zone:textField('IANA display time zone for this wakeup when the calendar item has no time zone of its own.'),condition:{...choice('always','if_incomplete'),description:'For a one-time clock reminder: if the user says to remind only if the activity is still unfinished/unread, set if_incomplete. Completion is the recorded occurrence state. Independent reminders default to always.'},before_start_minutes:{type:'integer',minimum:0,description:'Clock reminder anchored to the start of this calendar item. Use 30 for half an hour before the meeting. Moves automatically with the item. Use at for an independent fixed reminder.'},after:{type:'integer',minimum:1,description:'Seconds from registration, exclusive with at.'},at:textField('ISO timestamp with UTC offset, exclusive with after.'),recheck_seconds:{type:'integer',minimum:1,description:'For a standing follow-up. In execute mode this interval schedules the first check; each wakeup can request a further check under the agreement. For a simple file-version alert it is the polling interval. Choose an appropriate interval if unspecified. Omit for a one-time check.'},file:textField('Exact workspace-relative path for first appearance or content updates. An absent file at a known path can be watched. Omit when the source is unknown.'),delivery:{...choice('notify','attach_file'),description:'For a changed file, use attach_file when the user requests the file itself. Use notify for a change alert. Defaults to notify.'},task_id:textField('Existing active task ID. Bind an existing task result. When the user requests a fallback time for the same result, place task_id and at/after together on this single trigger. A clock check while the task is pending records its observation and waits for the result.')},additionalProperties:false},
  timing:textField('Retain the user’s exact absolute/relative time and any condition.')},
  required:['instruction','timing'],additionalProperties:false}
const id=textField('Exact schedule ID from a tool receipt.')
const operation=textField('Stable operation key within this request; reuse when retrying the same change.')
function tool(name:string,description:string,properties:Record<string,unknown>,required:string[]) {
  return {name,description,parameters:{type:'object',properties,required,additionalProperties:false}}
}
export const scheduleTools=[
  tool('schedule_create','Record a calendar item or follow-up. For a calendar entry alone, supply title and time and omit reminder entirely. Put the wakeup inside reminder.trigger, alongside reminder.instruction and reminder.timing. For an activity-specific reminder that expires when the activity starts, store the activity start in time and set reminder.trigger.valid_until to occurrence_start plus the requested before_start_minutes. A durable one-time file-version check uses reminder.trigger with at, file and the agreed delivery; it runs once upon recovery. For “remind me if I have not done it” (including reading a named file), use reminder.trigger.condition=if_incomplete and the requested time. This checks the recorded completion of the occurrence; a file path trigger checks for changed contents. Omit time when the user specifies only an event, relative delay or check interval; an execution interval is itself a wakeup. Use separate records for distinct items, even with the same title. Include trigger to activate a one-time reminder or file check. When the action has no agreed wakeup yet, save the instruction and timing as a record-only agreement without a trigger. Do not invent a timer or background task.',
    {title:textField('User-facing title'),time:timing,recurrence:textField(statutoryWorkdays+' For recurring file delivery (even one action) or multiple independent actions use period_actions with ONE schedule and no reminder. The first action time matches DTSTART. For a recurring calendar reminder use two RFC 5545 lines: DTSTART;TZID=Area/City:YYYYMMDDTHHMMSS then RRULE:FREQ=WEEKLY;BYDAY=MO (also DAILY or MONTHLY). Include reminder instruction and timing only, without time or trigger. Ask for the reminder hour if unclear.'),catch_up:{...choice('latest','each','same_day'),description:'Optional override for downtime recovery. Omit for ordinary reminders including reading a report; the service then delivers the latest due period. Set each only if the user requests delivery of every missed period. Set same_day only if the request makes the reminder expire on its local date. A scheduled hour alone does not imply expiration.'},period_actions:{type:'array',items:recurringAction,description:'Actions on each occurrence, earliest first. A file delivery and a conditional reminder are separate actions.'},reminder,operation},['title','operation']),
  tool('schedule_list','For the automatic task list, use view=automatic. The default view=all is the full calendar, including entries without actions or wakeups. List current bot calendar records, optionally filter by exact title, effective local date range, or outstanding automatic actions. Each action includes its goal, last result and next wake or event dependency. Undated follow-ups are grouped separately. Use both date bounds to include projected recurring periods.',
    {title:textField('Exact title'),from:textField('First date inclusive'),through:textField('Last date inclusive'),
      action:choice('remind','follow_up','execute'),work_id:textField('Originating work record ID'),view:choice('all','automatic'),state:choice('active','paused','ended','cancelled'),cursor:{type:'integer',minimum:0},limit:{type:'integer',minimum:1,maximum:100}},[]),
  tool('schedule_view','By default read current calendar state and the next wake. To inspect one recurring occurrence and its independent deliveries, use period_date for the original local calendar date, or period_due for an exact instant. Either selector directly returns the occurrence receipts without listing adjacent weeks. A period_due result includes the published file identity and silence reason for that occurrence. Use unfiltered history_limit for requests spanning occurrences, or entry for a specific receipt. The recorded completion does not establish when the user actually read the file. For a page of period states use section=periods. Pagination and inspection are read-only.',{id,entry:textField('One history entry key from this schedule.'),section:choice('periods','rules'),versions_before:{type:'integer',minimum:1,description:'Exclusive older rule version cursor.'},period_date:textField('Original occurrence date YYYY-MM-DD in the schedule rule’s time zone. Sufficient by itself when the user names a date.'),period_due:textField('Original recurring instant including UTC offset. Reads only actions and receipts belonging to this occurrence.'),history_before:textField('Exclusive next_before cursor from a history page.'),history_limit:{type:'integer',minimum:1,maximum:50,description:'Page size in entries, or in occurrences when section=periods. To read the next older page, reuse that size and pass the preceding page’s next_before as history_before.'},periods_before:textField('For older recurring periods use the older_before cursor from the previous page.')},['id']),
  tool('schedule_edit','Manage an existing calendar item or follow-up by ID and version. A user reporting they finished the activity marks occurrence_state=done; this preserves independent reminders. Pause with state paused, resume the same item with active, end it early with ended, or cancel it with cancelled. For a lifecycle change, send state alone with id, version and operation. Existing actions and baselines are retained on pause and resume. A move of the meeting itself is a time-only edit. It automatically recalculates pending start-relative reminders in place and leaves fixed reminders alone. Set add_reminder or cancel_reminder only if the user also requested a change to the reminder itself. Supply fields to change only. Supply a trigger when the user wants actual delivery.',
    {id,version:{type:'integer',minimum:1},operation,title:textField('Replacement title'),time:timing,add_reminder:reminder,add_period_action:recurringAction,skip_period_action:textField('Skip only this action ID for the occurrence selected by period_due. Use this for a one-off opt-out from one reminder. Other actions, the activity completion state and later occurrences are preserved.'),period_due:textField('Original occurrence instant from recurrence.periods. Required with skip_period_action or occurrence_state on recurring items; select the week the user means.'),
      rule_change:{type:'object',description:'Change the recurring reminder from one original occurrence onwards. Retain the same schedule, prior periods and receipts.',properties:{from:textField('Original occurrence at the inclusive cutover, with UTC offset. For Monday changing to Tuesday use the original Monday instant.'),recurrence:textField(statutoryWorkdays+' For a regular replacement, supply DTSTART and RRULE on separate lines, with local zone and first intended new occurrence.')},required:['from','recurrence'],additionalProperties:false},
      period_exception:{type:'object',description:'Move or skip one recurring reminder only. Use the original occurrence instant from the calendar; the weekly rule stays unchanged.',properties:{action:choice('move','skip'),original_at:textField('Original rule occurrence timestamp with offset. For the next pending item use due from schedule_view.'),to:textField('Replacement instant with explicit UTC offset, move only.')},required:['action','original_at'],additionalProperties:false},cancel_reminder:textField('Exact action ID'),state:choice('active','paused','ended','cancelled'),occurrence_state:{...choice('open','done','skipped'),description:'Mark the activity done when the user reports completing it (including reading a report). Other independent reminders remain scheduled.'}},
    ['id','version','operation'])
]

type Fields = Record<string,unknown>
type FieldSchema = {items?:FieldSchema;type:string;enum?:string[];minimum?:number;maximum?:number;properties?:Record<string,unknown>;required?:string[];maxLength?:number}
function validate(value:unknown,schema:FieldSchema,path:string):void {
  const bad=()=>{throw new ScheduleError('invalid_schedule_field: '+path)}
  if(schema.type==='string'){
    if(typeof value!=='string'||!value.trim()||value.length>(schema.maxLength??1000)||schema.enum&&!schema.enum.includes(value)) bad()
  } else if(schema.type==='array'){
    if(!Array.isArray(value)||!value.length) throw new ScheduleError('expected_nonempty_actions')
    for(const item of value) validate(item,schema.items!,path)
  } else if(schema.type==='integer'){
    if(typeof value!=='number'||!Number.isSafeInteger(value)||value<(schema.minimum??0)||value>(schema.maximum??Number.MAX_SAFE_INTEGER)) bad()
  } else {
    if(!value||typeof value!=='object'||Array.isArray(value)) throw new ScheduleError('invalid_schedule_object: '+path)
    const obj=value as Fields
    for(const key of schema.required??[]){
      if(!(key in obj)) throw new ScheduleError('missing_schedule_field: '+path+'.'+key)
    }
    for(const [key,child] of Object.entries(obj)){
      if(!Object.hasOwn(schema.properties!,key)) throw new ScheduleError('invalid_schedule_field: '+path+'.'+key)
      validate(child,schema.properties![key] as FieldSchema,path+'.'+key)
    }
  }
}
function validDate(s:string){
  if(!/^\d{4}-\d\d-\d\d$/.test(s)) return false
  const epoch=Date.parse(s+'T00:00:00Z')
  return Number.isFinite(epoch)&&new Date(epoch).toISOString().slice(0,10)===s
}
function validateTime(time:Fields){
  const minute=time.precision==='minute'
  const span=time.kind==='interval'||time.kind==='window'
  if(span!==(time.end!==undefined)) throw new ScheduleError('invalid_schedule_end')
  if(minute&&!time.time_zone) throw new ScheduleError('schedule_time_zone_required')
  if(time.time_zone){
    try { new Intl.DateTimeFormat('en',{timeZone:String(time.time_zone)}) }
    catch { throw new ScheduleError('invalid_schedule_time_zone') }
  }
  for(const stamp of [time.start,...(span?[time.end]:[])].map(String)){
    if(!validDate(stamp.slice(0,10)) || (minute ? !/^.{10}T(?:[01]\d|2[0-3]):[0-5]\d$/.test(stamp) : stamp.length!==10)) throw new ScheduleError('invalid_schedule_date')
  }
  if(span&&(String(time.end)<String(time.start)||minute&&time.end===time.start)) throw new ScheduleError('invalid_schedule_range')
}

export type ScheduleUiMeta = {
  kind: 'event' | 'reminder' | 'task'
  location: string
  notes: string
  alerts: string[]
}

export class Schedules {
  constructor(private db:DatabaseSync,private account:string,private bot:string,private checks:ScheduleChecks,private recurring:RecurringReminders,private work:ScheduleWork,private readReceipt:ReadReceipt){
    ensureScheduleModes(this.db)
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schedule_ui_meta (
        schedule TEXT PRIMARY KEY REFERENCES schedules(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'event',
        location TEXT NOT NULL DEFAULT '',
        notes TEXT NOT NULL DEFAULT '',
        alerts_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      ) STRICT;
    `)
  }

  /** UI mode conversion is atomic across the old wakes, new plan, and UI metadata. */
  convertUserMode(
    run: string,
    id: string,
    version: number,
    target: {
      time?: Fields
      recurrence?: string
      actions: Fields[]
      ui: ScheduleUiMeta
      title: string
      state?: string
    },
  ) {
    if (target.time) validateTime(target.time)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const owned = this.db.prepare('SELECT state,version FROM schedules WHERE id=? AND account=? AND bot=?').get(id, this.account, this.bot)
      if (!owned) throw new ScheduleError('schedule_not_found_or_inaccessible', 404)
      if (Number(owned.version) !== version) throw new ScheduleError('schedule_version_conflict', 409)
      if (owned.state === 'cancelled') throw new ScheduleError('schedule_cancelled', 409)
      if (!this.db.prepare('SELECT 1 FROM runs WHERE id=? AND bot_id=?').get(run, this.bot)) {
        throw new ScheduleError('invalid_schedule_owner')
      }
      const state = target.state ?? (owned.state === 'paused' ? 'paused' : 'active')
      if (!['active', 'paused'].includes(state)) throw new ScheduleError('invalid_schedule_conversion_state')
      this.db.prepare("UPDATE schedule_actions SET state='cancelled' WHERE schedule=? AND state='recorded'").run(id)
      this.checks.retireUnpublishedReminders(id, 'ended_before_publication')
      this.checks.syncState(id, false)
      this.recurring.retire(id)
      this.db.prepare('UPDATE schedules SET title=?,state=?,version=version+1 WHERE id=?').run(target.title, state, id)
      this.db.prepare('DELETE FROM schedule_manual_ends WHERE schedule=?').run(id)
      this.db
        .prepare('INSERT INTO schedule_modes VALUES(?,?) ON CONFLICT(schedule) DO UPDATE SET mode=excluded.mode')
        .run(id, target.recurrence ? 'recurring' : 'once')
      if (target.time) {
        this.db.prepare("UPDATE schedule_occurrences SET effective=?,state='open' WHERE schedule=?").run(JSON.stringify(target.time), id)
      }
      for (const [index, action] of target.actions.entries()) {
        const key = randomUUID()
        this.db.prepare("INSERT INTO schedule_actions VALUES(?,?,?,?,'recorded')").run(key, id, String(action.instruction), String(action.timing))
        if (action.mode === 'execute') this.work.register(key, action.material as string | undefined)
        if (target.recurrence && index === 0) {
          this.recurring.restart(id, key, target.recurrence, String(action.instruction))
        } else if (action.trigger) {
          this.checks.arm(key, String(action.instruction), action.trigger as Fields, action.mode === 'execute')
        }
      }
      if (target.recurrence && !target.actions.length) throw new ScheduleError('recurrence_requires_action')
      this.checks.syncState(id, false)
      if (target.recurrence) this.recurring.sync(id)
      this.writeUiMeta(id, target.ui)
      const result = this.view(id)
      this.db
        .prepare('INSERT INTO schedule_changes VALUES(?,?,?,?,?)')
        .run(run, 'ui:mode:' + randomUUID(), JSON.stringify(target), id, JSON.stringify(result))
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  readUiMeta(id:string): ScheduleUiMeta | null {
    const row = this.db.prepare('SELECT kind, location, notes, alerts_json FROM schedule_ui_meta WHERE schedule = ?').get(id)
    if (!row) return null
    let alerts: string[] = []
    try {
      const parsed = JSON.parse(String(row.alerts_json))
      if (Array.isArray(parsed)) alerts = parsed.filter((v): v is string => typeof v === 'string')
    } catch { /* ignore */ }
    const rawKind = String(row.kind)
    const kind: ScheduleUiMeta['kind'] = rawKind === 'reminder' || rawKind === 'task' ? rawKind : 'event'
    return {
      kind,
      location: String(row.location ?? ''),
      notes: String(row.notes ?? ''),
      alerts,
    }
  }
  writeUiMeta(id:string, meta: Partial<ScheduleUiMeta>): ScheduleUiMeta {
    const existing = this.readUiMeta(id) ?? { kind: 'event' as const, location: '', notes: '', alerts: [] }
    const next: ScheduleUiMeta = {
      kind: meta.kind === 'reminder' || meta.kind === 'task' || meta.kind === 'event' ? meta.kind : existing.kind,
      location: typeof meta.location === 'string' ? meta.location.trim().slice(0, 500) : existing.location,
      notes: typeof meta.notes === 'string' ? meta.notes.trim().slice(0, 4000) : existing.notes,
      alerts: Array.isArray(meta.alerts) ? [...new Set(meta.alerts.filter((v): v is string => typeof v === 'string' && v.trim().length > 0))].slice(0, 4) : existing.alerts,
    }
    this.db.prepare(`
      INSERT INTO schedule_ui_meta(schedule, kind, location, notes, alerts_json, updated_at)
      VALUES(?, ?, ?, ?, ?, ?)
      ON CONFLICT(schedule) DO UPDATE SET
        kind = excluded.kind,
        location = excluded.location,
        notes = excluded.notes,
        alerts_json = excluded.alerts_json,
        updated_at = excluded.updated_at
    `).run(id, next.kind, next.location, next.notes, JSON.stringify(next.alerts), new Date().toISOString())
    return next
  }
  private listExceptions(id:string){
    return this.db.prepare('SELECT due, effective FROM schedule_period_exceptions WHERE schedule=? ORDER BY due').all(id)
      .map(r=>({due:String(r.due),effective:r.effective==null?null:String(r.effective)}))
  }
  private view(id:string){
    const item=this.db.prepare('SELECT * FROM schedules WHERE account=? AND bot=? AND id=?').get(this.account,this.bot,id)
    if(!item) throw new ScheduleError('schedule_not_found_or_inaccessible',404)
    const occurrences=this.db.prepare('SELECT id,original,effective,state FROM schedule_occurrences WHERE schedule=? ORDER BY rowid').all(id)
      .map(row=>({...row,state:row.state,original:JSON.parse(String(row.original)),effective:JSON.parse(String(row.effective))}))
    const actions=this.db.prepare('SELECT id,instruction,timing,state FROM schedule_actions WHERE schedule=? ORDER BY rowid').all(id)
    const recurrence=this.recurring.view(id)

    const details=actions.map(a=>{
      const key=String(a.id)
      const agreement=this.db.prepare('SELECT material, baseline IS NOT NULL AS has_reference FROM schedule_work WHERE action=?').get(key)
      const check=this.checks.inspect(key)
      const rule=this.db.prepare('SELECT local_time,condition,file FROM schedule_action_rules WHERE action=?').get(key)
      const wakeup_bound=!!check || !!rule
      return {...a,id:a.id,wakeup_bound,...(rule?{period_action:{...rule,last_result:{...this.lastRecurringAction(key)}}}:{}),...(rule && !rule.local_time && recurrence && Number(recurrence.next_rule_version)>1?{original_timing:a.timing,timing:recurrence.expression}:{}),
        ...(agreement?{mode:'execute',material:agreement.material,reference_captured:!!agreement.has_reference,executions:this.work.history(key,1)}:{}),state:a.state,check}
    })
    const enabled=item.state==='active' && (occurrences.some(o=>o.state==='open') || details.some(a=>a.check?.condition && !a.check.settled && a.state==='recorded'))
    const ui = this.readUiMeta(id)
    const exceptions = recurrence ? this.listExceptions(id) : []
    return {...item,version:item.version,state:item.state,...(ui?{ui}:{}),...(recurrence?{recurrence:{...recurrence,exceptions}}:{}),occurrences,actions:details,
      delivery_enabled:enabled && (!!recurrence?.next_action_at || !!recurrence?.next_at || details.some(a=>a.state==='recorded' && a.check)),
      pending_check:enabled && (!!recurrence?.next_action_at || !!recurrence?.next_at || details.some(a=>a.state==='recorded' && a.check && !a.check.settled))}
  }
  private lastRecurringAction(action:string){
    return this.db.prepare(`SELECT x.due,x.state,g.published_at,x.reason FROM schedule_action_runs x
        LEFT JOIN run_events m ON m.event_id=x.notice LEFT JOIN outbox_groups g ON g.run_id=m.run_id
        WHERE x.action=? AND x.state NOT IN ('paused','scheduled') ORDER BY x.due DESC LIMIT 1`).get(action)
  }
  private actionSummaries(id:string){
    const rows=this.db.prepare(`SELECT a.id,a.instruction,a.state,c.task,c.path,c.recheck_seconds,c.settled,
      w.material,w.action AS work, r.action AS recurring, (c.timer IS NOT NULL OR c.task IS NOT NULL OR r.action IS NOT NULL) AS wakeup_bound,
      CASE WHEN t.status='scheduled' THEN t.due_at ELSE
       (SELECT min(x.at) FROM schedule_action_runs x WHERE x.action=a.id AND x.state='scheduled') END AS next_at,
      o.outcome,o.checked_at,o.reason FROM schedule_actions a LEFT JOIN schedule_checks c ON c.action=a.id
      LEFT JOIN timers t ON t.id=c.timer LEFT JOIN schedule_work w ON w.action=a.id LEFT JOIN schedule_action_rules r ON r.action=a.id
      LEFT JOIN schedule_observations o ON o.rowid=(SELECT max(ob.rowid) FROM schedule_observations ob WHERE ob.action=a.id)
      WHERE a.schedule=? ORDER BY a.rowid`).all(id)
    return rows.map(row=>{
      const kind=row.task || row.path || row.recheck_seconds ? 'follow_up' : row.work ? 'execute' : 'remind'
      const execution=row.work ? this.work.history(String(row.id),1)[0] : null
      const period=row.recurring ? this.lastRecurringAction(String(row.id)) : null
      return {id:row.id,goal:row.instruction,kind,state:row.state,wakeup_bound:!!row.wakeup_bound,settled:!!row.settled,next_at:row.next_at,
        waits_for_task:row.settled?null:row.task,material:row.material??row.path,last_result:execution??period??(row.outcome?{outcome:row.outcome,at:row.checked_at,reason:row.reason}:null)}
    })
  }

  private list(args:Fields){
    for(const date of [args.from,args.through]) if(date!==undefined&&!validDate(String(date))) throw new ScheduleError('invalid_schedule_date')
    if(args.from&&args.through&&String(args.from)>String(args.through)) throw new ScheduleError('invalid_schedule_range')
    const limit=Number(args.limit??25)
    const title=args.title===undefined?null:String(args.title)
    const state=args.state===undefined?null:String(args.state)
    const from=args.from===undefined?null:String(args.from)
    const through=args.through===undefined?null:String(args.through)
    const automatic=args.view==='automatic'
    const work=args.work_id===undefined?null:String(args.work_id)
    const items=[]
    const undated:string[]=[]
    let nextCursor=null
    const candidates=this.db.prepare(`SELECT s.seq,s.id,s.title,s.version,s.state,o.effective,r.action AS recurring_action,
      coalesce(w.work_id,s.origin_run) AS work_id FROM schedules s JOIN schedule_occurrences o ON o.schedule=s.id
      LEFT JOIN schedule_rules r ON r.schedule=s.id AND NOT EXISTS(SELECT 1 FROM schedule_modes m WHERE m.schedule=s.id AND m.mode='once') LEFT JOIN work_turns w ON w.run_id=s.origin_run
      WHERE s.account=? AND s.bot=? AND s.seq>? AND (? IS NULL OR s.title=?) AND (? IS NULL OR s.state=?)
      AND (? IS NULL OR coalesce(w.work_id,s.origin_run)=?) ORDER BY s.seq`)
    for(const row of candidates.iterate(this.account,this.bot,Number(args.cursor??0),title,title,state,state,work,work)){
      const id=String(row.id),effective=JSON.parse(String(row.effective))
      const periods=row.recurring_action && (from || through) ? this.recurring.periodsInRange(id,from,through) : undefined
      if(from || through){
        if(periods ? !periods.length : !effective || (from && (effective.end??effective.start).slice(0,10)<from) || (through && effective.start.slice(0,10)>through)) continue
      }
      const actions=this.actionSummaries(id).filter(a=>(!args.action || a.kind===args.action) &&
        (!automatic || (a.wakeup_bound && a.state==='recorded' && !a.settled && (row.state==='active' || state==='paused'))))
      if((automatic || args.action) && !actions.length) continue
      if(items.length===limit){nextCursor=items[items.length-1]!.seq;break}
      const {recurring_action,...base}=row
      const group=!effective && actions.some(a=>a.kind==='follow_up' && a.wakeup_bound && !a.settled && a.state==='recorded')?'undated_follow_up':'calendar'
      if(group==='undated_follow_up') undated.push(id)
      const ui = this.readUiMeta(id)
      const recurrenceView = recurring_action ? this.recurring.view(id, undefined, 2) : null
      const recurrence = recurrenceView ? {
        expression: recurrenceView.expression,
        zone: recurrenceView.zone,
        next_at: recurrenceView.next_at,
        next_action_at: recurrenceView.next_action_at,
        exceptions: this.listExceptions(id),
      } : undefined
      items.push({...base,seq:row.seq,effective,group,actions,...(ui?{ui}:{}),...(recurrence?{recurrence}:{}),...(periods?{periods}:{})})
    }
    return {view:automatic?'automatic':'all',items,undated_follow_up_ids:undated,next_cursor:nextCursor}

  }
  call(run:string|null,name:string,args:Fields){
    const spec=scheduleTools.find(tool=>tool.name===name)
    if(!spec) throw new ScheduleError('unknown_schedule_tool')
    validate(args,spec.parameters,name)
    if(name==='schedule_list') return this.list(args)
    if(name==='schedule_view'){
      const id=String(args.id)
      if(!this.db.prepare('SELECT 1 FROM schedules WHERE id=? AND account=? AND bot=?').get(id,this.account,this.bot)) throw new ScheduleError('schedule_not_found_or_inaccessible',404)
      if(args.section==='rules' || args.versions_before){
        if(args.periods_before || args.period_due || args.period_date || args.entry || args.history_before || args.history_limit || args.section==='periods') throw new ScheduleError('conflicting_schedule_view_selectors')
        const versions=this.db.prepare('SELECT version,starts,ends,expression,zone FROM schedule_rule_versions WHERE schedule=? AND version<? ORDER BY version DESC LIMIT 33').all(id,Number(args.versions_before??Number.MAX_SAFE_INTEGER))
        return {id,versions:versions.slice(0,32),versions_before:versions.length>32?versions[31]!.version:null}
      }
      if(args.section || args.periods_before){
        if(args.entry || args.history_before || args.period_due || args.period_date) throw new ScheduleError('conflicting_schedule_view_selectors')
        return {id,recurrence:this.recurring.view(id,args.periods_before as string|undefined,Number(args.history_limit??32),true)}
      }
      if(args.entry || args.history_before || args.history_limit || args.period_due || args.period_date){
        let period:string|null=null
        if(args.period_date){
          if(args.period_due) throw new ScheduleError('conflicting_schedule_view_selectors')
          const day=String(args.period_date)
          if(!validDate(day)) throw new ScheduleError('invalid_schedule_date')
          const midnight=Date.parse(day+'T00:00:00Z')
          // A local day at any UTC offset fits in this indexed UTC interval.
          const candidates=this.db.prepare(`SELECT p.due,v.zone FROM schedule_period_versions p
            JOIN schedule_rule_versions v USING(schedule,version)
            WHERE p.schedule=? AND p.due>=? AND p.due<? ORDER BY p.due`).all(id,
              new Date(midnight-86400000).toISOString(),new Date(midnight+172800000).toISOString())
          const matches=candidates.filter(row=>new Intl.DateTimeFormat('sv-SE',{timeZone:String(row.zone),
            year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(String(row.due)))===day)
          if(!matches.length) throw new ScheduleError('schedule_history_entry_not_found',404)
          if(matches.length>1) return {id,period_date:day,matching_periods:matches}
          period=String(matches[0]!.due)
        }
        if(args.period_due){
          const input=String(args.period_due)
          if(!/(Z|[+-]\d{2}:\d{2})$/i.test(input) || !Number.isFinite(Date.parse(input))) throw new ScheduleError('invalid_period_due')
          period=new Date(input).toISOString()
        }
        const history=scheduleHistory(this.db,this.bot,id,Number(args.history_limit??(period?50:5)),args.history_before as string??null,args.entry as string??null,this.readReceipt,period)
        if((args.entry || period) && !history.items.length) throw new ScheduleError('schedule_history_entry_not_found',404)
        return {id,...(period?{period_due:period}:{}),history}
      }
      return this.view(id)
    }
    if(!run) throw new ScheduleError('invalid_schedule_owner')
    if(args.time) validateTime(args.time as Fields)
    const fingerprint=JSON.stringify([name,args],(_k,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.entries(v).sort(([a],[b])=>a.localeCompare(b))):v)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if(!this.db.prepare('SELECT 1 FROM runs WHERE id=? AND bot_id=?').get(run,this.bot)) throw new ScheduleError('invalid_schedule_owner')
      const prior=this.db.prepare('SELECT fingerprint,result FROM schedule_changes WHERE run=? AND operation=?').get(run,String(args.operation))
      let result
      if(prior){
        if(prior.fingerprint!==fingerprint) throw new ScheduleError('schedule_operation_conflict',409)
        result=JSON.parse(String(prior.result))
      }else{
        const id=name==='schedule_create'?randomUUID():String(args.id)
        let resuming=false
        if(name==='schedule_create'){
          this.db.prepare("INSERT INTO schedules(id,account,bot,title,state,version,origin_run) VALUES(?,?,?,?,'active',1,?)").run(id,this.account,this.bot,String(args.title),run)
          const trigger=(args.reminder as Fields|undefined)?.trigger as Fields|undefined
          if(args.catch_up && !args.recurrence) throw new ScheduleError('catch_up_requires_recurrence')
          if(args.period_actions && (!args.recurrence || args.reminder)) throw new ScheduleError('period_actions_require_one_recurrence')
          if(args.recurrence && ((!args.reminder && !args.period_actions) || args.time || trigger)) throw new ScheduleError('recurrence_requires_reminder_without_separate_trigger_or_time')
          if(!args.time && !args.reminder && !args.recurrence) throw new ScheduleError('schedule_time_or_wakeup_required')
          const time=JSON.stringify(args.time??null)
          this.db.prepare("INSERT INTO schedule_occurrences VALUES(?,?,?,?,'open')").run(randomUUID(),id,time,time)
        }else{
          const before=this.db.prepare(`SELECT state,version,EXISTS(SELECT 1 FROM schedule_rules WHERE schedule=s.id) AND NOT EXISTS(SELECT 1 FROM schedule_modes WHERE schedule=s.id AND mode='once') AS recurrence FROM schedules s WHERE id=? AND account=? AND bot=?`).get(id,this.account,this.bot)
          if(!before) throw new ScheduleError('schedule_not_found_or_inaccessible',404)
          if(args.skip_period_action && (!args.period_due || Object.keys(args).some(k=>!['id','version','operation','period_due','skip_period_action'].includes(k)))) throw new ScheduleError('skip_one_action_with_original_period')
          if(args.rule_change && Object.keys(args).some(k=>!['id','version','operation','rule_change'].includes(k))) throw new ScheduleError('edit_rule_separately')
          if(args.period_exception && Object.keys(args).some(k=>!['id','version','operation','period_exception'].includes(k))) throw new ScheduleError('edit_one_period_separately')
          if(before.recurrence && before.state==='ended' && args.state && args.state!=='ended' && args.state!=='cancelled') throw new ScheduleError('recurrence_has_ended')
          if(before.recurrence && (args.add_reminder || args.time)) throw new ScheduleError('use_plan_state_for_recurring_reminder')
          if((args.add_period_action || args.period_due) && !before.recurrence) throw new ScheduleError('recurring_item_required')
          if(before.recurrence && args.occurrence_state) this.recurring.mark(id,args.period_due,String(args.occurrence_state))
          if(args.state && (args.cancel_reminder || args.add_reminder || args.add_period_action)) throw new ScheduleError('change_state_alone_to_preserve_existing_actions')
          if(before.state==='cancelled' && (args.add_period_action || args.add_reminder || args.state && args.state!=='cancelled')) throw new ScheduleError('schedule_cancelled',409)
          resuming=before.state==='paused' && args.state==='active'
          if(!['title','time','state','occurrence_state','add_reminder','cancel_reminder','add_period_action','skip_period_action','period_exception','rule_change'].some(k=>args[k]!==undefined)) throw new ScheduleError('empty_schedule_edit')
          const changes=this.db.prepare('UPDATE schedules SET version=version+1,title=coalesce(?,title),state=coalesce(?,state) WHERE id=? AND version=?')
            .run(args.title===undefined?null:String(args.title),args.state===undefined?null:String(args.state),id,Number(args.version)).changes
          if(!changes) throw new ScheduleError('schedule_version_conflict',409,'schedule_version_conflict: current version '+before.version)
          // Older versions only marked the schedule. Retire its outstanding notice before clearing that marker on resume.
          if(args.state==='ended' || (args.state && before.state==='ended' && this.db.prepare('SELECT 1 FROM schedule_manual_ends WHERE schedule=?').get(id))){
            this.checks.retireUnpublishedReminders(id,'ended_before_publication')
          }else if(args.state==='paused') this.checks.retireUnpublishedReminders(id,'paused_before_publication')
          if(args.state==='ended') this.db.prepare('INSERT OR IGNORE INTO schedule_manual_ends VALUES(?)').run(id)
          else if(args.state) this.db.prepare('DELETE FROM schedule_manual_ends WHERE schedule=?').run(id)
          if(args.time||(!before.recurrence && args.occurrence_state)) this.db.prepare('UPDATE schedule_occurrences SET effective=coalesce(?,effective),state=coalesce(?,state) WHERE schedule=?')
            .run(args.time?JSON.stringify(args.time):null,args.occurrence_state?String(args.occurrence_state):null,id)
          if(args.cancel_reminder&&!this.db.prepare("UPDATE schedule_actions SET state='cancelled' WHERE schedule=? AND id=? AND state='recorded'").run(id,String(args.cancel_reminder)).changes) throw new ScheduleError('schedule_action_not_found')
        }
        if(name==='schedule_edit' && args.time) this.checks.moveRelative(id,args.time as Fields)
        const action=(args.reminder??args.add_reminder) as Fields|undefined
        if(action){
          const key=randomUUID()
          this.db.prepare("INSERT INTO schedule_actions VALUES(?,?,?,?,'recorded')").run(key,id,String(action.instruction),String(action.timing))
          if(action.mode==='execute'){
            const trigger=action.trigger as Fields|undefined
            if(trigger && (trigger.file || trigger.delivery || (trigger.condition && trigger.condition!=='always'))) throw new ScheduleError('execution_uses_material_and_time_or_task_trigger')
            this.work.register(key,action.material as string|undefined)
          }else if(action.material) throw new ScheduleError('material_requires_execution')
          if(args.recurrence) this.recurring.create(id,key,String(args.recurrence),String(action.instruction),String(args.catch_up??'latest'))
          if(action.trigger) this.checks.arm(key,String(action.instruction),action.trigger as Fields,action.mode==='execute')
        }
        const definitions=(args.period_actions??(args.add_period_action?[args.add_period_action]:[])) as Fields[]
        for(const [index,definition] of definitions.entries()){
          const key=randomUUID(),clock=String(definition.local_time),instruction=String(definition.instruction)
          const condition=String(definition.condition??'always'),file=definition.file as string??null
          if(definition.delivery==='attach_file' && !file) throw new ScheduleError('attachment_delivery_requires_file')
          if(file && definition.delivery!=='attach_file') throw new ScheduleError('text_reminder_uses_instruction_only_file_requires_requested_attachment_delivery')
          this.db.prepare("INSERT INTO schedule_actions VALUES(?,?,?,?,'recorded')").run(key,id,instruction,clock)
          if(args.period_actions && index===0){
            this.recurring.create(id,key,String(args.recurrence),instruction,String(args.catch_up??'latest'),condition,file)
            const rule=this.recurring.view(id)!
            const due=rule.next_at,zone=String(rule.zone)
            const hour=new Intl.DateTimeFormat('sv-SE',{timeZone:zone,hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(String(due)))
            if(hour!==clock) throw new ScheduleError('first_action_time_must_match_DTSTART')
          }else this.recurring.addAction(id,key,clock,condition,file)
        }
        if(args.skip_period_action) this.recurring.skipAction(id,args.period_due,String(args.skip_period_action))
        else if(args.rule_change) this.recurring.revise(id,args.rule_change as Fields)
        else if(args.period_exception) this.recurring.editPeriod(id,args.period_exception as Fields)
        else if(name==='schedule_edit'){this.checks.syncState(id,resuming);this.recurring.sync(id)}
        const current=this.view(id)
        if(name==='schedule_create') result=current
        else {
          const {occurrences,actions,recurrence,...status}=current
          const changes=Object.fromEntries(Object.entries(args).filter(([key])=>!['operation','version','id'].includes(key)))
          const affected=actions.filter(a=>a.id===args.cancel_reminder ||
            ((args.add_reminder || args.add_period_action) && a.id===actions.at(-1)?.id) ||
            (args.time && a.check?.before_start_minutes!=null))
          result={...status,changes,actions:affected,other_action_count:actions.length-affected.length,
            ...(recurrence?{recurrence:{next_at:recurrence.next_at,next_action_at:recurrence.next_action_at,next_rule_version:recurrence.next_rule_version}}:{})}
        }
        this.db.prepare('INSERT INTO schedule_changes VALUES(?,?,?,?,?)').run(run,String(args.operation),fingerprint,id,JSON.stringify(result))
      }
      this.db.exec('COMMIT')
      return result
    }catch(error){this.db.exec('ROLLBACK');throw error}
  }
}
