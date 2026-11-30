import assert from 'node:assert/strict'
import test from 'node:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {basename,join} from 'node:path'
import {EventInbox,openInbox} from '../../gateway/lib/event-inbox.js'

import {InboxStore} from '../../core/lib/index.js'

import {accountMemory} from '../../memory/lib/index.js'

async function fixture(t,seed) {
  const accountDirectory=await mkdtemp(join(tmpdir(),'dot-task-ledger-'))
  t.after(()=>rm(accountDirectory,{recursive:true,force:true}))
  const owner={accountDirectory,botDirectory:join(accountDirectory,'bots','test')}
  const inbox=new EventInbox(owner)
  t.after(()=>inbox[Symbol.dispose]())
  function handoff(instruction,task_id,applied_memory,options={}) {
    const previous=process.env.DS_DOT_IMMEDIATE_RESPONSE
    process.env.DS_DOT_IMMEDIATE_RESPONSE='1'
    try { inbox.acceptChat(instruction,{text:instruction,ids:[],tagged:true},0,'gateway') }
    finally {
      if(previous===undefined) delete process.env.DS_DOT_IMMEDIATE_RESPONSE
      else process.env.DS_DOT_IMMEDIATE_RESPONSE=previous
    }
    const run=inbox.claim()
    assert.ok(inbox.start(run))
    inbox.bind(run,'main')
    if(options.quick) inbox.publishProgress(run,1,'main',options.quick)
    inbox.publishResponse(run,1,{text:instruction,session_id:'main'},{version:1,messages:[instruction]},[
      {...options,instruction,task_id,applied_memory,event_ids:inbox.run(run).events.map(e=>e.id)}])
    return run
  }
  const task=handoff('initial goal',undefined,seed?.(accountDirectory))
  function start() {
    const [run]=inbox.activeTasks()
    assert.ok(inbox.start(run.id))
    inbox.bind(run.id,'task-session')
    return run.id
  }
  const settle=(run)=>inbox.settleTask(run,'completed',{session_id:'task-session',text:'generic end'},null)
  return {inbox,owner,task,start,settle,handoff}
}

test('terminal checkpoint cannot close over a new instruction, and waiting resumes once in the same task',async t=>{
  const {inbox,task,handoff,start,settle}=await fixture(t)
  const run=start()
  const seen=inbox.run(run).events.at(-1).sequence
  handoff('additional requirement',task)
  assert.throws(()=>inbox.checkpoint(run,'final','complete','premature','',[],seen),/New task instructions/)
  const records=inbox.taskUpdates(run,seen,false)
  assert.equal(records[0].instruction,'additional requirement')
  const ask=()=>inbox.checkpoint(run,'question','waiting_user','Which city?','Supply a city',[],records[0].sequence)
  const receipt=ask()
  assert.deepEqual(ask(),receipt)
  settle(run)
  assert.equal(inbox.taskSnapshots()[0].status,'waiting_user')
  assert.equal(inbox.activeTasks().length,0)
  assert.equal(inbox.list().filter(e=>e.type==='task.progress').length,1)
  handoff('Shanghai',task)
  assert.equal(inbox.taskSnapshots()[0].status,'queued')
  const successor=start()
  assert.equal(inbox.run(successor).run.task_id,task)
  inbox.checkpoint(successor,'done','complete','Shanghai confirmed','')
  settle(successor)
  const delivery=inbox.claim()
  inbox.start(delivery)
  inbox.bind(delivery,'main')
  inbox.publishResponse(delivery,1,{session_id:'main',text:'Shanghai confirmed'},{version:1,messages:['Shanghai confirmed']})
  assert.throws(()=>handoff('obsolete supplement',task),/Unknown task/)
  assert.equal(inbox.activeTasks().length,0)
  assert.equal(inbox.taskSnapshots()[0].status,'completed')
})

test('different event IDs preserve one delivery decision per task version across restart',async t=>{
  const {inbox,owner,task,start}=await fixture(t)
  const worker=start()
  inbox.checkpoint(worker,'first','progress','22 records verified','continue')
  const publish=inbox.claim()
  inbox.start(publish)
  inbox.bind(publish,'main')
  const original=inbox.run(publish).events[0]
  inbox.publishResponse(publish,1,{session_id:'main',text:'22 verified'},{version:1,messages:['22 verified']})
  using replayDb=openInbox(owner.accountDirectory)
  const events=new InboxStore(replayDb,basename(owner.accountDirectory),basename(owner.botDirectory))
  const replay=events.taskEvent('replay-for-test',original.type,{...original.payload,text:'The count is 22'})
  using reopened=new EventInbox(owner)
  const run=reopened.claim()
  reopened.start(run)
  assert.notEqual(original.id,replay.id)
  assert.ok(reopened.stopReplayedDelivery(run))
  assert.equal(reopened.group(run),null)
  inbox.checkpoint(worker,'second','progress','Same evidence restated','continue')
  const update=reopened.claim()
  reopened.start(update)
  assert.equal(reopened.stopReplayedDelivery(update),false)
  const history=reopened.publishedCommissionHistory(update,task)
  assert.equal(history[0].group_id,inbox.group(publish).group_id)
  assert.equal(history[0].parts[0].text,'22 verified')
  assert.deepEqual(history.map(row=>row.channel),['background','foreground'])
  reopened.bind(update,'main')
  reopened.publishResponse(update,1,{session_id:'main',text:''},{version:1,messages:[]},[],'No new observation')
  const detail=await reopened.taskDetail(task,async()=>null)
  assert.ok(detail.silent_reports.some(row=>row.reason==='No new observation'))
  assert.equal(reopened.group(update),null)
  inbox.checkpoint(worker,'third','complete','A new sample changed the result','')
  const final=reopened.claim()
  reopened.start(final)
  assert.equal(reopened.stopReplayedDelivery(final),false)
  reopened.bind(final,'main')
  reopened.publishResponse(final,1,{session_id:'main',text:'Changed'},{version:1,messages:['Changed']})
  assert.ok(reopened.group(final))
  assert.equal(reopened.claim(),undefined)
})

test('a correction admitted before publication keeps the task and its original evidence',async t=>{
  const {inbox,owner,task,start,settle,handoff}=await fixture(t)
  const original=start()
  inbox.checkpoint(original,'draft','complete','verified 22 samples','')
  settle(original)
  const correction=handoff('use revised conclusion',task)
  const successor=start()
  const record=inbox.taskCommission(task,Number.MAX_SAFE_INTEGER)
  assert.equal(record.work_id,task)
  assert.deepEqual(record.messages.map(row=>row.text),['initial goal','use revised conclusion'])
  assert.equal(record.latest_checkpoint,'verified 22 samples')
  assert.equal(inbox.run(successor).run.task_id,task)
  assert.equal(inbox.group(correction).items.length,1)
  inbox.checkpoint(successor,'done','complete','revised result','')
  settle(successor)
  using reopened=new EventInbox(owner)
  const final=reopened.claim()
  const event=reopened.run(final).events[0]
  assert.equal(event.payload.work_id,task)
  assert.deepEqual(event.payload.event_ids,record.messages.map(row=>row.event_id))
  reopened.start(final)
  reopened.bind(final,'main')
  reopened.publishResponse(final,1,{session_id:'main',text:'revised result'},{version:1,messages:['revised result']})
  assert.ok(reopened.group(final))
  assert.equal(reopened.claim(),undefined)
  assert.equal(reopened.taskSnapshots().length,1)
})

test('a scheduled result under revision keeps both sources and publishes the revised period',async t=>{
  const {inbox,task,start,settle,handoff,owner}=await fixture(t)
  const first=start()
  const note=inbox.schedules.call(task,'schedule_create',{title:'Report',operation:'watch',
    reminder:{mode:'execute',instruction:'Check the background report',timing:'when ready',trigger:{task_id:task}}})
  inbox.checkpoint(first,'old','complete','first draft','')
  settle(first)
  handoff('new scope',task)
  const second=start()
  inbox.checkpoint(second,'new','complete','new draft','')
  settle(second)
  using recovered=new EventInbox(owner)
  const run=recovered.claim(),event=recovered.run(run).events[0]
  assert.equal(event.payload.agreement.instruction,'Check the background report')
  assert.equal(event.payload.text,'new draft')
  assert.equal(recovered.scheduleWork.history(note.actions[0].id).length,2)
  recovered.start(run)
  recovered.bind(run,'main')
  recovered.publishResponse(run,1,{session_id:'main',text:'new draft'},{version:1,messages:['new draft']})
  assert.ok(recovered.group(run))
  assert.equal(recovered.claim(),undefined)
})

test('a claimed result yields to a queued user correction before publication',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2032-01-01T00:00:00Z')})
  const {inbox,task,start,settle,owner}=await fixture(t)
  const execution=start()
  inbox.checkpoint(execution,'old','complete','previous result','')
  settle(execution)
  const stale=inbox.claim()
  inbox.start(stale)
  inbox.bind(stale,'main')
  const env=process.env.DS_DOT_IMMEDIATE_RESPONSE
  try{
    process.env.DS_DOT_IMMEDIATE_RESPONSE='1'
    inbox.acceptChat('correction',{text:'use the new report',ids:[],tagged:true},0,'gateway')
  }finally{if(env===undefined)delete process.env.DS_DOT_IMMEDIATE_RESPONSE;else process.env.DS_DOT_IMMEDIATE_RESPONSE=env}
  const publishOld=()=>inbox.publishResponse(stale,1,{session_id:'main',text:'old'},{version:1,messages:['old']})
  publishOld()
  assert.equal(inbox.group(stale),null)
  const edit=inbox.claim()
  inbox.start(edit)
  inbox.bind(edit,'main')
  inbox.publishResponse(edit,1,{session_id:'main',text:'updated'},{version:1,messages:['updated']},[
    {task_id:task,instruction:'use the new report',event_ids:[inbox.run(edit).events[0].id]}])
  t.mock.timers.tick(5001)
  using reopened=new EventInbox(owner)
  assert.equal(reopened.claim(),stale)
  publishOld()
  assert.equal(reopened.group(stale),null)
  assert.equal(reopened.activeTasks().length,1)
  assert.equal(reopened.activeTasks()[0].task_id,task)
})

test('a stopped commission preserves late evidence and cannot publish or restart',async t=>{
  const {inbox,owner,task,start,handoff}=await fixture(t)
  const execution=start()
  inbox.checkpoint(execution,'base','progress','22 samples verified','review')
  handoff('stop this review',task,undefined,{stop:true})
  assert.throws(()=>inbox.taskUpdates(execution,0,false),/stopped_by_user/)
  assert.throws(()=>inbox.checkpoint(execution,'late','complete','old verdict',''),/Inactive/)
  inbox.settleTask(execution,'completed',{session_id:'task-session',text:'old verdict'},null)
  using reopened=new EventInbox(owner)
  assert.ok(reopened.run(execution).run.result.includes('old verdict'))
  assert.equal(reopened.listTasks('stopped').items[0].task_id,task)
  assert.equal(reopened.taskSnapshots()[0].status,'stopped')
  assert.equal(reopened.activeTasks().length,0)
  assert.equal(reopened.claim(),undefined)
  assert.equal(reopened.list().filter(e=>e.type==='task.result').length,0)
})

test('continuation survives restart and a repeated automatic continuation stops as unconfirmed',async t=>{
  const {inbox,owner,task,start,settle}=await fixture(t)
  let run=start()
  const request=()=>inbox.checkpoint(run,'transfer','continue','partial','next action')
  const receipt=request()
  assert.deepEqual(request(),receipt)
  assert.equal(inbox.taskSnapshots()[0].status,'queued')
  settle(run)
  using restarted=new EventInbox(owner)
  assert.equal(restarted.activeTasks().length,1)
  run=start()
  assert.equal(inbox.run(run).run.task_id,task)
  inbox.checkpoint(run,'mid','progress','partial','follow up')
  settle(run)
  run=start()
  inbox.checkpoint(run,'mid','progress','partial','follow up')
  settle(run)
  assert.equal(restarted.activeTasks().length,0)
  assert.equal(restarted.taskSnapshots()[0].status,'unconfirmed')
  assert.equal(restarted.list().filter(e=>e.type==='task.request').length,3)
})

test('claimed progress is suppressed when a final wins, and an independent delivery retries after restart',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2032-01-01T00:00:00Z')})
  const {inbox,owner,start,settle}=await fixture(t)
  const run=start()
  inbox.checkpoint(run,'p','progress','draft','finish')
  const stale=inbox.claim()
  inbox.start(stale)
  inbox.bind(stale,'main')
  const file={attachment_id:'a'.repeat(64),name:'summary.txt',media_type:'text/plain',size:5,sha256:'b'.repeat(64)}
  inbox.checkpoint(run,'f','complete','summary','',[file])
  settle(run)
  inbox.publishResponse(stale,1,{session_id:'main',text:'draft'},{version:1,messages:['draft']})
  assert.equal(inbox.group(stale),null)
  const first=inbox.claim()
  inbox.start(first)
  inbox.failDelivery(first,'download_failed')
  assert.equal(inbox.taskSnapshots()[0].status,'completed')
  assert.deepEqual(inbox.taskSnapshots()[0].attachments,[])
  assert.equal(inbox.claim(),undefined)
  t.mock.timers.tick(5000)
  using restarted=new EventInbox(owner)
  const retry=restarted.claim()
  assert.notEqual(retry,first)
  assert.equal(restarted.run(retry).run.task_id,null)
  assert.deepEqual(restarted.taskDeliveryRequests(restarted.run(retry).events[0]),['initial goal'])
  restarted.start(retry)
  restarted.bind(retry,'main')
  restarted.publishResponse(retry,1,{session_id:'main',text:'summary',attachments:[file]},{version:1,messages:['summary']})
  assert.equal(restarted.outputs().length,2)
  assert.deepEqual(restarted.taskSnapshots()[0].attachments,[file])
})

test('unsupported v9 database fails closed without changing its schema or published receipt',async t=>{
  const {inbox,owner,start,settle}=await fixture(t)
  settle(start())
  const notification=inbox.claim()
  inbox.start(notification)
  inbox.bind(notification,'main')
  inbox.publishResponse(notification,1,{session_id:'main',text:'historical result'},{version:1,messages:['historical result']})
  const before=inbox.group(notification)
  using db=openInbox(owner.accountDirectory)
  db.exec('PRAGMA user_version=9')
  const schema=db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all()
  assert.throws(()=>new EventInbox(owner),/Unsupported inbox database version 9/)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,9)
  assert.deepEqual(db.prepare('SELECT type,name,sql FROM sqlite_master ORDER BY type,name').all(),schema)
  assert.deepEqual(inbox.group(notification),before)
})

test('an interim free-text terminal preserves its report and files without completing the goal',async t=>{
  const {inbox,start}=await fixture(t)
  const run=start()
  const attachment={attachment_id:'c'.repeat(64),sha256:'d'.repeat(64),name:'draft.txt',size:1,media_type:'text/plain'}
  const partial={session_id:'task-session',text:'First draft only.\n\nResearch continues.',attachments:[attachment]}
  const decision={version:1,messages:['First draft only.','Research continues.']}
  inbox.settleTask(run,'completed',partial,null,decision)
  assert.equal(inbox.run(run).run.status,'completed')
  assert.deepEqual(JSON.parse(inbox.run(run).run.result),partial)
  assert.equal(inbox.taskSnapshots()[0].status,'unconfirmed')
  const delivery=inbox.claim()
  const event=inbox.run(delivery).events[0]
  assert.equal(event.payload.kind,'final_unverified')
  assert.deepEqual(event.payload.messages,decision.messages)
  assert.equal(event.payload.text,partial.text)
  assert.deepEqual(event.payload.attachments,[attachment])
  inbox.start(delivery)
  inbox.bind(delivery,'main')
  inbox.publishResponse(delivery,1,{...partial,session_id:'main'},decision)
  assert.deepEqual(inbox.taskSnapshots()[0].attachments,[attachment])
  assert.equal(inbox.activeTasks().length,0)
})

test('worker failure publishes one immediately eligible result, including after delivery retry',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.parse('2032-01-01T00:00:00Z')})
  const {inbox,owner,start}=await fixture(t)
  const run=start()
  inbox.checkpoint(run,'progress','progress','collected sources','verify')
  const diagnosis={direct_reason:'第8步：HTTP 400 Content Exists Risk',last_success:'第7步：读取已有讨论'}
  inbox.settleTask(run,'failed',null,'chat_failed',undefined,diagnosis)
  using reopened=new EventInbox(owner)
  reopened.settleTask(run,'failed',null,'chat_failed')
  const results=()=>reopened.list().filter(e=>e.type==='task.result')
  const [event]=results()
  assert.equal(results().length,1)
  assert.equal(event.payload.kind,'failed')
  assert.equal(event.payload.execution_run_id,run)
  assert.deepEqual(event.payload.diagnosis,diagnosis)
  const page=reopened.listTasks('failed',1)
  assert.equal(page.items.length,1)
  const detail=await reopened.taskDetail(page.items[0].task_id,async()=>({available:false}))
  assert.deepEqual(detail.executions[0].diagnosis,diagnosis)
  assert.deepEqual(detail.delivered_files,[])
  const delivery=reopened.claim()
  assert.equal(reopened.run(delivery).events[0].id,event.id)
  reopened.start(delivery)
  reopened.bind(delivery,'main')
  reopened.failDelivery(delivery,'chat_failed')
  reopened.failDelivery(delivery,'chat_failed')
  assert.equal(reopened.claim(),undefined)
  t.mock.timers.tick(5000)
  assert.equal(reopened.claim(),delivery)
  reopened.publishResponse(delivery,1,{session_id:'main',text:'调查中断了。'},{version:1,messages:['调查中断了。']})
  assert.equal(results().length,1)
  assert.equal(reopened.receipt(event.id).output_decision,'published')
  assert.equal(reopened.claim(),undefined)
  assert.equal(reopened.taskSnapshots()[0].status,'failed')
})

test('an adopted agreement changed before publication resumes the same task and preserves its final receipt',async t=>{
  let memory,first
  const source={event_id:'first',bot:'test',quote:'list separately'}
  const {inbox,task,start,settle}=await fixture(t,dir=>{
    memory=accountMemory(dir)
    first=memory.update({action:'add',revision:'empty',title:'Report format',topics:['reports'],text:source.quote},'seed',source)
    return [{id:first.id,text:first.text,revision:first.revision}]
  })
  const original=start()
  inbox.checkpoint(original,'draft','complete','first draft','')
  settle(original)
  const stale=inbox.claim()
  inbox.start(stale)
  inbox.bind(stale,'main')
  const next=memory.update({action:'replace',id:first.id,revision:first.revision,text:'include inline'},'correct',
    {event_id:'second',bot:'another',quote:'include inline'})
  const publish=(id,text)=>inbox.publishResponse(id,1,{session_id:'main',text},{version:1,messages:[text]})
  publish(stale,'first draft')
  assert.equal(inbox.group(stale),null)
  const revised=start()
  const detail=inbox.run(revised)
  assert.equal(detail.run.task_id,task)
  assert.equal(detail.events[0].payload.applied_memory[0].revision,next.revision)
  inbox.checkpoint(revised,'done','complete','revised report','')
  settle(revised)
  const delivery=inbox.claim()
  inbox.start(delivery)
  inbox.bind(delivery,'main')
  publish(delivery,'revised report')
  const receipt=inbox.group(delivery)
  assert.ok(receipt)
  memory.update({action:'replace',id:first.id,revision:next.revision,text:source.quote},'future',source)
  assert.deepEqual(inbox.group(delivery),receipt)
  assert.equal(inbox.claim(),undefined)
})


test('composition sees published questions, quick replies and reports only for the linked commission',async t=>{
  const {inbox,task,handoff}=await fixture(t)
  const supplement=handoff('Which budget?',task,undefined,{quick:'Checking dates'})
  const unrelated=handoff('Separate commission')
  const text=run=>inbox.publishedCommissionHistory(run).map(row=>row.parts[0].text)
  assert.deepEqual(text(supplement),['Which budget?','Checking dates','initial goal'])
  assert.deepEqual(text(unrelated),['Separate commission'])
})
