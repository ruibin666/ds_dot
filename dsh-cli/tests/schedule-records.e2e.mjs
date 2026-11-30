import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import test from 'node:test'
import {EventInbox,openInbox} from '../../gateway/lib/event-inbox.js'

test('calendar management upgrades a v13 account and keeps edits atomic and bot-scoped',async t=>{
  const accountDirectory=await mkdtemp(join(tmpdir(),'dot-calendar-'))
  t.after(()=>rm(accountDirectory,{recursive:true,force:true}))
  using db=openInbox(accountDirectory)
  // A v13 fixture has no calendar tables, including the later reminder conditions.
  const tables=db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND (name='schedules' OR name GLOB 'schedule_*')").all()
  db.exec('PRAGMA foreign_keys=OFF')
  for(const {name} of tables) db.exec('DROP TABLE "'+name+'"')
  db.exec('PRAGMA user_version=13; PRAGMA foreign_keys=ON')
  const open=bot=>new EventInbox({accountDirectory,botDirectory:join(accountDirectory,'bots',bot)})
  using first=open('A'), second=open('B')
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,27)
  const run=bot=>{
    const id='test-run-'+bot
    db.prepare("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES(?,?,'running',?)").run(id,bot,new Date().toISOString())
    return id
  }
  const a=run('A'),b=run('B')
  const create={title:'还书',time:{kind:'deadline',start:'2028-02-29',precision:'date'},operation:'record'}
  const item=first.schedules.call(a,'schedule_create',create)
  assert.equal(item.delivery_enabled,false)
  assert.deepEqual(first.schedules.call(a,'schedule_create',create),item)
  const other=first.schedules.call(a,'schedule_create',{...create,operation:'second'})
  assert.notEqual(other.id,item.id)
  const edit={id:item.id,version:1,operation:'remind',add_reminder:{instruction:'带书',timing:'前一晚'}}
  const updated=first.schedules.call(a,'schedule_edit',edit)
  assert.equal(updated.version,2)
  assert.equal(first.schedules.call(a,'schedule_edit',edit).actions.length,1)
  assert.throws(()=>first.schedules.call(a,'schedule_edit',{...edit,operation:'stale'}),/version_conflict/)
  assert.throws(()=>first.schedules.call(a,'schedule_edit',{...edit,version:2,operation:'bad',cancel_reminder:'unknown'}),/action_not_found/)
  assert.equal(first.schedules.call(a,'schedule_view',{id:item.id}).version,2)
  assert.throws(()=>second.schedules.call(b,'schedule_view',{id:item.id}),/not_found_or_inaccessible/)
  assert.throws(()=>second.schedules.call(b,'schedule_edit',edit),/not_found_or_inaccessible/)
  assert.deepEqual(second.schedules.call(b,'schedule_list',{}).items,[])
  assert.throws(()=>second.schedules.call(a,'schedule_create',create),/owner/)
  assert.throws(()=>first.schedules.call(a,'schedule_create',{...create,bot:'B'}),/invalid_schedule_field/)
  assert.throws(()=>first.schedules.call(a,'schedule_create',{...create,time:{...create.time,start:'2027-02-29'}}),/date/)
  assert.equal(updated.actions[0].wakeup_bound,false)
  assert.equal(updated.pending_check,false)
  const intent=first.schedules.call(a,'schedule_create',{title:'Review report',operation:'intent',
    reminder:{mode:'execute',instruction:'Review the report',timing:'Undecided'}})
  assert.equal(intent.actions[0].wakeup_bound,false)
  assert.equal(first.schedules.call(a,'schedule_view',{id:intent.id}).delivery_enabled,false)
  assert.deepEqual(first.schedules.call(a,'schedule_list',{view:'automatic'}).items,[])
  const window=first.schedules.call(a,'schedule_create',{title:'取件',operation:'window',
    time:{kind:'window',start:'2027-02-04T14:00',end:'2027-02-04T17:00',precision:'minute',time_zone:'Asia/Shanghai'}})
  assert.deepEqual(first.schedules.call(a,'schedule_list',{from:'2027-02-04',through:'2027-02-04'}).items.map(row=>row.id),[window.id])
  assert.equal(db.prepare('SELECT count(*) AS n FROM timers').get().n,0)
  assert.equal(db.prepare('SELECT count(*) AS n FROM outbox_groups').get().n,0)
  const armed=first.schedules.call(a,'schedule_edit',{id:item.id,version:2,operation:'fixed',
    add_reminder:{instruction:'按时还书',timing:'稍后',trigger:{after:3600}}})
  assert.deepEqual(armed.actions.map(action=>action.wakeup_bound),[true])
  assert.equal(armed.other_action_count,1)
  assert.deepEqual(first.schedules.call(null,'schedule_view',{id:item.id}).actions.map(action=>action.wakeup_bound),[false,true])
  const automatic=first.schedules.call(a,'schedule_list',{view:'automatic'}).items
  assert.deepEqual(automatic.map(row=>row.id),[item.id])
  assert.deepEqual(automatic[0].actions.map(action=>action.id),[armed.actions[0].id])
})

for(const execute of [false,true]) for(const first of ['timer','task','both_due','concurrent']) test((execute?'execution':'report check')+' and task completion share delivery, '+first+' wins the write lock',async t=>{
  const {mkdir,writeFile}=await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'dot-followup-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const workspace=join(dir,'workspaces','default-workspace')
  await mkdir(workspace,{recursive:true})
  const path='Hermes.html'
  await writeFile(join(workspace,path),'original')
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','test')})
  using db=openInbox(dir)
  const previous=process.env.DS_DOT_IMMEDIATE_RESPONSE
  process.env.DS_DOT_IMMEDIATE_RESPONSE='1'
  try{inbox.acceptChat('original',{text:'update report',ids:[],tagged:true},0,'gateway')}
  finally{if(previous===undefined) delete process.env.DS_DOT_IMMEDIATE_RESPONSE;else process.env.DS_DOT_IMMEDIATE_RESPONSE=previous}
  const run=inbox.claim()
  inbox.start(run)
  inbox.bind(run,'main')
  inbox.publishResponse(run,1,{text:'ok',session_id:'main'},{version:1,messages:['ok']},[
    {instruction:'update Hermes',event_ids:inbox.run(run).events.map(e=>e.id)}])
  const [execution]=inbox.activeTasks()
  inbox.start(execution.id)
  inbox.bind(execution.id,'background')
  const args={title:'Hermes',time:{kind:'point',precision:'date',start:'2026-11-21'},operation:'watch',
    reminder:{instruction:'notify on change',timing:'upon completion or at check time',trigger:{after:1,file:path,task_id:execution.task_id}}}
  if(execute) args.reminder={mode:'execute',material:path,instruction:'Compare the report with the previous version',timing:'on task completion',trigger:{after:1,task_id:execution.task_id}}
  const record=inbox.schedules.call(run,'schedule_create',args)
  await writeFile(join(workspace,path),'updated')
  const timer=()=>inbox.timers.fireDue(Date.now()+2000)
  const finish=()=>inbox.checkpoint(execution.id,'final','complete','updated Hermes','')
  if(first==='both_due'){
    // The worker already owns the write lock when the scheduler's clock elapses.
    db.prepare("UPDATE timers SET due_at=? WHERE creation_key=?").run(new Date(Date.now()-1).toISOString(),'schedule:'+record.actions[0].id)
    finish()
  }else if(first==='concurrent'){
    const {Worker}=await import('node:worker_threads')
    const flag=new SharedArrayBuffer(4)
    const workers=['timer','task'].map(mode=>new Worker(new URL('data:text/javascript,'+encodeURIComponent(`
      import {parentPort,workerData} from 'node:worker_threads'
      const {EventInbox}=await import(workerData.module)
      using inbox=new EventInbox(workerData.owner)
      const gate=new Int32Array(workerData.flag)
      parentPort.postMessage('ready')
      Atomics.wait(gate,0,0)
      if(workerData.mode==='timer') inbox.timers.fireDue(Date.now()+2000)
      else inbox.checkpoint(workerData.execution,'final','complete','updated Hermes','')
    `)),{workerData:{mode,flag,module:new URL('../../gateway/lib/event-inbox.js',import.meta.url).href,
      owner:{accountDirectory:dir,botDirectory:join(dir,'bots','test')},execution:execution.id}}))
    const {once}=await import('node:events')
    const exits=workers.map(worker=>once(worker,'exit'))
    await Promise.all(workers.map(worker=>once(worker,'message')))
    Atomics.store(new Int32Array(flag),0,1)
    Atomics.notify(new Int32Array(flag),0)
    assert.deepEqual(await Promise.all(exits),[[0],[0]])
  }else if(first==='timer'){timer();finish()}else{finish();timer()}
  timer();finish()
  const detail=inbox.schedules.call(null,'schedule_view',{id:record.id})
  assert.equal(detail.delivery_enabled,true)
  assert.equal(detail.pending_check,false)
  const sources=db.prepare('SELECT source FROM schedule_observations WHERE action=? ORDER BY rowid').all(record.actions[0].id).map(o=>o.source)
  if(first==='concurrent') assert.ok(['task','timer,task'].includes(sources.join(',')))
  else assert.deepEqual(sources,first==='timer'||first==='both_due'?['timer','task']:['task'])
  const delivery=inbox.claim()
  const events=inbox.run(delivery).events
  assert.equal(events.length,1)
  if(execute){
    assert.equal(inbox.isScheduleWork(events[0]),true)
    assert.equal(events[0].payload.agreement.instruction,args.reminder.instruction)
    assert.deepEqual(events[0].payload.agreement.original_messages,['update report'])
    assert.equal(record.actions[0].reference_captured,true)
    assert.equal(inbox.scheduleWork.observe(events[0].id).change.before,'original')
    assert.equal(inbox.scheduleWork.read(events[0].id,'current',0).text,'updated')
    assert.equal(detail.actions[0].executions.length,1)
  }else assert.equal(events[0].payload.schedule_observations[0].outcome,'changed')
  assert.equal(events[0].payload.text,'updated Hermes')
  inbox.start(delivery);inbox.bind(delivery,'main')
  inbox.publishResponse(delivery,1,{text:'Hermes 已更新',session_id:'main'},{version:1,messages:['Hermes 已更新']})
  const history=inbox.schedules.call(null,'schedule_view',{id:record.id,history_limit:5}).history.items
  assert.equal(history.filter(entry=>entry.receipt).length,1)
  assert.equal(history.find(entry=>entry.receipt).receipt.run_id,delivery)
  assert.equal(inbox.claim(),undefined)
  assert.equal(db.prepare('SELECT count(*) n FROM task_state').get().n,1)
  assert.equal(db.prepare('SELECT count(*) n FROM outbox_groups WHERE run_id=?').get(delivery).n,1)
})

test('schedule history paginates past twenty observations while newer checks arrive',async t=>{
  const {mkdir,writeFile}=await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'schedule-history-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const ws=join(dir,'workspaces','default-workspace')
  await mkdir(ws,{recursive:true});await writeFile(join(ws,'Hermes.md'),'baseline')
  const {id}=inbox.schedules.call('origin','schedule_create',{title:'Hermes',operation:'watch',
    reminder:{instruction:'Send new version',timing:'every minute',trigger:{file:'Hermes.md',recheck_seconds:60}}})
  const fire=()=>inbox.timers.fireDue(Date.parse(db.prepare("SELECT due_at FROM timers WHERE status='scheduled'").get().due_at))
  for(let i=0;i<23;i++) assert.equal(fire(),1)
  const overview=inbox.schedules.call(null,'schedule_view',{id})
  assert.equal(overview.history,undefined)
  assert.equal(overview.actions[0].check.observations.length,1)
  const receipt=inbox.schedules.call('origin','schedule_edit',{id,operation:'rename',version:1,title:'Hermes follow-up'})
  assert.deepEqual(receipt.actions,[])
  assert.deepEqual(receipt.changes,{title:'Hermes follow-up'})
  assert.equal(receipt.history,undefined)
  const page=args=>inbox.schedules.call(null,'schedule_view',{id,...args}).history
  const full=page({history_limit:50}).items
  assert.equal(full.length,23)
  let slice=page({history_limit:7})
  const found=[...slice.items]
  assert.equal(fire(),1)
  while(slice.next_before){
    slice=page({history_before:slice.next_before,history_limit:7})
    found.push(...slice.items)
  }
  assert.deepEqual(found.map(i=>i.entry),full.map(i=>i.entry))
  assert.ok(found.every(i=>i.delivery==='silent' && i.receipt===null && i.reason==='unchanged'))
  assert.equal(page({entry:full[22].entry}).items.length,1)
  assert.throws(()=>page({history_before:'broken'}),/invalid_schedule_history_cursor/)
})

test('one-time file checks keep a silent receipt and distinguish disappearance from an unchanged version',async t=>{
  const {mkdir,writeFile,unlink,symlink}=await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'dot-checks-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','test')})
  using db=openInbox(dir)
  db.prepare("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','test','running',?)").run(new Date().toISOString())
  const ws=join(dir,'workspaces','default-workspace')
  await mkdir(ws,{recursive:true})
  const arm=(file,operation)=>inbox.schedules.call('origin','schedule_create',{title:operation,operation,time:{kind:'point',start:'2026-11-21',precision:'date'},
    reminder:{instruction:'检查报告',timing:'稍后',trigger:{after:1,file}}})
  await writeFile(join(ws,'report'),'same')
  await symlink(join(ws,'report'),join(ws,'alias'))
  assert.throws(()=>arm('alias','blocked'),/symbolic_link/)
  await symlink(join(ws,'missing'),join(ws,'dangling'))
  assert.throws(()=>arm('dangling','missing baseline'),/symbolic_link/)
  assert.equal(db.prepare('select count(*) n from schedules').get().n,0)
  const read=id=>inbox.schedules.call(null,'schedule_view',{id}).actions[0].check
  const quiet=arm('report','no change').id
  inbox.timers.fireDue(Date.now()+1500)
  assert.equal(read(quiet).observations[0].outcome,'unchanged')
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,0)
  const fail=arm('report','disappeared').id
  await unlink(join(ws,'report'))
  inbox.timers.fireDue(Date.now()+1500);inbox.timers.fireDue(Date.now()+3000)
  assert.equal(read(fail).observations.length,1)
  assert.equal(read(fail).observations[0].reason,'ENOENT')
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,1)
  assert.equal(db.prepare('select count(*) n from task_state').get().n,0)
})

test('known missing path waits quietly and publishes its first readable version exactly once, including an empty file',async t=>{
  const {mkdir,writeFile}=await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'first-file-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const ws=join(dir,'workspaces','default-workspace')
  await mkdir(ws,{recursive:true})
  const item=inbox.schedules.call('origin','schedule_create',{title:'Hermes',operation:'appearance',
    reminder:{instruction:'Tell me when Hermes arrives',timing:'until it appears',trigger:{file:'reports/Hermes.md',recheck_seconds:5}}})
  const scan=()=>inbox.timers.fireDue(Date.now()+6000)
  scan();scan()
  const view=()=>inbox.schedules.call(null,'schedule_view',{id:item.id})
  assert.ok(inbox.schedules.call(null,'schedule_view',{id:item.id,history_limit:5}).history.items.every(row=>row.reason==='awaiting_first_file' && row.delivery==='silent'))
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,0)
  await mkdir(join(ws,'reports'));await writeFile(join(ws,'reports','Hermes.md'),'')
  scan();scan()
  assert.deepEqual(db.prepare('SELECT outcome FROM schedule_observations WHERE action=? ORDER BY rowid').all(item.actions[0].id).map(o=>o.outcome),['awaiting_first_file','awaiting_first_file','first_seen'])
  assert.equal(view().actions[0].check.settled,1)
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,1)
})

test('only an attachment agreement preserves the observed bytes across file changes, failure and retry',async t=>{
  const {createHash}=await import('node:crypto')
  const {mkdir,writeFile}=await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'dot-file-delivery-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using db=openInbox(dir)
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','test')}
  using inbox=new EventInbox(owner)
  const ws=join(dir,'workspaces','default-workspace')
  await mkdir(ws,{recursive:true})
  db.prepare("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','test','running',?)").run(new Date().toISOString())
  const name='Hermes.html',path=join(ws,name)
  await writeFile(path,'v1')
  const create=delivery=>inbox.schedules.call('origin','schedule_create',{title:delivery,operation:delivery,
    time:{kind:'point',start:'2027-01-01',precision:'date'},reminder:{instruction:'检查 Hermes',timing:'稍后',trigger:{file:name,after:1,delivery}}}).actions[0].id
  const note=create('notify'),file=create('attach_file')
  await writeFile(path,'v2')
  inbox.timers.fireDue(Date.now()+2000)
  await writeFile(path,'v3')
  using reopened=new EventInbox(owner)
  using foreign=new EventInbox({...owner,botDirectory:join(dir,'bots','other')})
  const sha=createHash('sha256').update('v2').digest('hex')
  const meta={name,attachment_id:'a'.repeat(64),size:2,media_type:'application/octet-stream',sha256:sha}
  let calls=0
  const upload=async(filename,data)=>{calls++;assert.equal(filename,name);assert.equal(data.toString(),'v2');return meta}
  await assert.rejects(foreign.prepareScheduleAttachment(file,upload),/missing_observed/)
  await assert.rejects(reopened.prepareScheduleAttachment(note,upload),/missing_observed/)
  await assert.rejects(reopened.prepareScheduleAttachment(file,async()=>({...meta,sha256:'bad'})),/version_mismatch/)
  assert.deepEqual(await reopened.prepareScheduleAttachment(file,upload),meta)
  assert.deepEqual(await reopened.prepareScheduleAttachment(file,upload),meta)
  assert.equal(calls,1)
  assert.equal(db.prepare('SELECT snapshot FROM schedule_file_deliveries WHERE action=?').get(file).snapshot,null)
  assert.equal(reopened.timers.fireDue(Date.now()+3000),0)
  assert.equal(reopened.list().filter(e=>e.type==='schedule.notice').length,2)
})

test('undated standing check retains one owner, survives restart, and stops after one changed version',async t=>{
  const {mkdir,writeFile,unlink}=await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'dot-standing-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using inbox=new EventInbox(owner)
  using db=openInbox(dir)
  db.prepare("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running',?)").run(new Date().toISOString())
  const path=join(dir,'workspaces','default-workspace')
  await mkdir(path,{recursive:true});await writeFile(join(path,'Hermes.html'),'baseline')
  const input={title:'watch Hermes',operation:'watch',reminder:{instruction:'notify on change',timing:'until updated',trigger:{file:'Hermes.html',recheck_seconds:5}}}
  const item=inbox.schedules.call('origin','schedule_create',input)
  assert.equal(item.occurrences[0].effective,null)
  assert.deepEqual(inbox.schedules.call('origin','schedule_create',input),item)
  assert.throws(()=>inbox.schedules.call('origin','schedule_create',{title:'incomplete',operation:'bad'}),/time_or_wakeup/)
  using reopened=new EventInbox(owner)
  const scan=()=>reopened.timers.fireDue(Date.now()+6000)
  const detail=()=>reopened.schedules.call(null,'schedule_view',{id:item.id})
  scan();scan()
  assert.equal(detail().actions[0].check.observations.length,1)
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,0)
  assert.equal(db.prepare("select count(*) n from timers where status='scheduled'").get().n,1)
  await unlink(join(path,'Hermes.html'));scan();scan()
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,1)
  await writeFile(join(path,'Hermes.html'),'updated');scan();scan()
  assert.deepEqual(db.prepare('SELECT outcome FROM schedule_observations WHERE action=? ORDER BY rowid').all(item.actions[0].id).map(o=>o.outcome),['unchanged','unchanged','read_failed','read_failed','changed'])
  assert.equal(detail().pending_check,false)
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,2)
  assert.equal(db.prepare("select count(*) n from timers where status='scheduled'").get().n,0)
})

test('v16 migration preserves a pending changed-file delivery and its observation',async t=>{
  const {checkSchema,deliverySchema}=await import('../../calendar/lib/schedule-checks.js')
  const dir=await mkdtemp(join(tmpdir(),'dot-v16-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using db=openInbox(dir)
  db.exec('DROP TABLE schedule_file_deliveries; DROP TABLE schedule_observations; DROP TABLE schedule_checks;')
  db.exec(checkSchema+deliverySchema+'PRAGMA user_version=16;')
  db.prepare("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('legacy','A','running',?)").run(new Date().toISOString())
  db.exec("INSERT INTO schedules(id,account,bot,title,state,version,origin_run) VALUES('s','default','A','Hermes','active',1,'legacy')")
  db.exec("INSERT INTO schedule_actions VALUES('a','s','send report','later','recorded')")
  db.exec("INSERT INTO timers(id,account_id,bot_id,instruction,creation_key,timing,time_zone,due_at,status,created_at) VALUES('t','default','A','send','legacy','{}','UTC','then','scheduled','then')")
  db.exec("INSERT INTO schedule_checks VALUES('a','t','Hermes.html','older',null,1)")
  db.exec("INSERT INTO schedule_observations VALUES('a','timer','then','changed','newer',null,null)")
  db.prepare("INSERT INTO schedule_file_deliveries VALUES('a','newer',?,null)").run(Buffer.from('observed revision'))
  using reopened=new EventInbox(owner)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,27)
  assert.equal(db.prepare('SELECT outcome FROM schedule_observations').get().outcome,'changed')
  assert.equal(Buffer.from(db.prepare('SELECT snapshot FROM schedule_file_deliveries').get().snapshot).toString(),'observed revision')
  assert.equal(db.prepare('SELECT recheck_seconds FROM schedule_checks').get().recheck_seconds,null)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('paused file watch keeps its baseline and cancellation disarms only the intended action',async t=>{
  const {mkdir,writeFile}=await import('node:fs/promises')
  const dir=await mkdtemp(join(tmpdir(),'dot-followup-control-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using inbox=new EventInbox(owner)
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
  const workspace=join(dir,'workspaces','default-workspace')
  await mkdir(workspace,{recursive:true});await writeFile(join(workspace,'Hermes.html'),'A')
  const reminder={instruction:'notify on change',timing:'every minute',trigger:{file:'Hermes.html',recheck_seconds:60}}
  const item=inbox.schedules.call('origin','schedule_create',{title:'Hermes',operation:'create',reminder})
  const edit=(version,operation,patch)=>inbox.schedules.call('origin','schedule_edit',{id:item.id,version,operation,...patch})
  assert.throws(()=>edit(1,'ambiguous',{state:'paused',cancel_reminder:item.actions[0].id}),/change_state_alone/)
  const paused=edit(1,'pause',{state:'paused'})
  assert.equal(paused.pending_check,false)
  await writeFile(join(workspace,'Hermes.html'),'B')
  using restart=new EventInbox(owner)
  assert.equal(restart.timers.fireDue(Date.now()+120000),0)
  const resumed=edit(2,'resume',{state:'active'})
  assert.deepEqual(edit(2,'resume',{state:'active'}),resumed)
  assert.equal(inbox.schedules.call(null,'schedule_view',{id:item.id}).actions[0].check.baseline,item.actions[0].check.baseline)
  assert.equal(restart.timers.fireDue(Date.now()+120000),1)
  assert.equal(restart.timers.fireDue(Date.now()+180000),0)
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,1)
  const added=edit(3,'second',{add_reminder:reminder})
  const another=edit(4,'third',{add_reminder:reminder})
  edit(5,'cancel-action',{cancel_reminder:added.actions[0].id})
  const armed=()=>db.prepare("SELECT count(*) AS n FROM timers WHERE status='scheduled'").get().n
  assert.equal(armed(),1)
  edit(6,'pause-again',{state:'paused'})
  assert.equal(armed(),0)
  edit(7,'cancel-schedule',{state:'cancelled'})
  assert.throws(()=>edit(8,'reopen',{state:'active'}),/schedule_cancelled/)
  using reopened=new EventInbox(owner)
  assert.equal(reopened.timers.fireDue(Date.now()+200000),0)
  assert.equal(db.prepare('SELECT settled FROM schedule_checks WHERE action=?').get(another.actions[0].id).settled,1)
})

test('weekly reminders keep local time across DST and preserve skipped and finite periods',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-weekly-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
  const day=(s)=>Date.parse(s+'Z')
  t.mock.method(Date,'now',()=>day('2027-03-01T15:00:00'))
  const args={title:'Hermes Mondays',operation:'weekly',recurrence:'DTSTART;TZID=America/New_York:20270308T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=3',reminder:{instruction:'Read the report',timing:'Mondays at 9 AM'}}
  assert.throws(()=>inbox.schedules.call('origin','schedule_create',{...args,recurrence:'statutory_workdays'}),/statutory_calendar_unavailable/)
  for(const table of ['schedules','schedule_rules','schedule_periods','timers']){
    assert.equal(db.prepare('SELECT count(*) AS n FROM '+table).get().n,0)
  }
  const record=inbox.schedules.call('origin','schedule_create',args)
  const detail=()=>inbox.schedules.call(null,'schedule_view',{id:record.id,section:'periods'}).recurrence
  assert.deepEqual(inbox.schedules.call('origin','schedule_create',args),record)
  assert.equal(detail().next_at,'2027-03-08T14:00:00.000Z')
  const edit=(version,state)=>inbox.schedules.call('origin','schedule_edit',{id:record.id,operation:state,state,version})
  edit(1,'paused');edit(2,'active')
  assert.equal(detail().periods.length,1)
  assert.equal(inbox.timers.fireDue(day('2027-03-15T13:00:01')),1)
  assert.deepEqual(detail().periods.map(x=>[x.due,x.state]),[
    ['2027-03-22T13:00:00.000Z','scheduled'],['2027-03-15T13:00:00.000Z','queued'],['2027-03-08T14:00:00.000Z','skipped']])
  assert.equal(inbox.timers.fireDue(day('2027-03-22T13:00:01')),1)
  assert.equal(detail().next_at,null)
  assert.equal(inbox.schedules.call(null,'schedule_view',{id:record.id}).state,'ended')
  assert.equal(inbox.timers.fireDue(day('2027-03-29T13:00:01')),0)
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,2)
})

test('single-period exceptions keep original identities across other weeks, retries and pause',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-week-exception-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
  t.mock.method(Date,'now',()=>Date.parse('2026-11-20T12:00:00Z'))
  const at=day=>day+'T01:00:00.000Z'
  const item=inbox.schedules.call('origin','schedule_create',{title:'Hermes Mondays',operation:'create',
    recurrence:'DTSTART;TZID=Asia/Shanghai:20261123T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=4',reminder:{instruction:'Read Hermes',timing:'Mondays 9 AM'}})
  const edit=(version,operation,patch)=>inbox.schedules.call('origin','schedule_edit',{id:item.id,version,operation,...patch})
  const move={period_exception:{original_at:at('2026-11-23'),action:'move',to:at('2026-12-01')}}
  const moved=edit(1,'move',move)
  assert.equal(moved.recurrence.next_at,at('2026-11-30'))
  assert.deepEqual(edit(1,'move',move),moved)
  assert.throws(()=>edit(2,'off-rule',{period_exception:{original_at:at('2026-11-24'),action:'skip'}}),/unprocessed_rule_occurrence/)
  edit(2,'skip-future',{period_exception:{original_at:at('2026-12-07'),action:'skip'}})
  const listed=inbox.schedules.call(null,'schedule_list',{action:'remind',work_id:'origin',from:'2026-11-29',through:'2026-12-14'})
  assert.deepEqual(listed.items[0].periods.map(p=>[p.effective_at,p.state]),[
    [at('2026-11-30'),'scheduled'],[at('2026-12-01'),'scheduled'],[at('2026-12-07'),'skipped'],[at('2026-12-14'),'projected']])
  assert.equal(db.prepare('SELECT count(*) AS n FROM schedule_periods').get().n,3)
  edit(3,'pause',{state:'paused'});edit(4,'resume',{state:'active'})
  const fire=day=>inbox.timers.fireDue(Date.parse(at(day)))
  assert.equal(fire('2026-11-23'),0)
  assert.equal(fire('2026-11-30'),1)
  assert.equal(fire('2026-12-01'),1)
  assert.equal(fire('2026-12-01'),0)
  assert.equal(fire('2026-12-07'),0)
  assert.equal(fire('2026-12-14'),1)
  assert.throws(()=>edit(5,'already-done',move),/expected_open_recurring_schedule/)
  const r=inbox.schedules.call(null,'schedule_view',{id:item.id,section:'periods'}).recurrence
  assert.deepEqual(r.periods.map(p=>[p.due,p.effective_at,p.exception,p.state]),[
    [at('2026-12-14'),at('2026-12-14'),null,'queued'],[at('2026-12-07'),at('2026-12-07'),'skip','skipped'],
    [at('2026-11-30'),at('2026-11-30'),null,'queued'],[at('2026-11-23'),at('2026-12-01'),'move','queued']])
})

test('future rule revision preserves the pre-cutover cursor, archives replaced periods and rolls back invalid edits',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-rule-revision-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
  const at=day=>day+'T01:00:00.000Z'
  t.mock.method(Date,'now',()=>Date.parse(at('2026-11-20')))
  const plan=inbox.schedules.call('origin','schedule_create',{title:'Hermes',operation:'register',
    recurrence:'DTSTART;TZID=Asia/Shanghai:20261123T090000\nRRULE:FREQ=WEEKLY;BYDAY=MO',reminder:{instruction:'Read Hermes',timing:'Mondays 9 AM'}})
  const edit=(version,operation,patch)=>inbox.schedules.call('origin','schedule_edit',{id:plan.id,version,operation,...patch})
  const cut={rule_change:{from:at('2026-12-07'),recurrence:'DTSTART;TZID=Asia/Shanghai:20261208T090000\nRRULE:FREQ=WEEKLY;BYDAY=TU'}}
  edit(1,'move',{period_exception:{original_at:at('2026-12-14'),action:'move',to:at('2026-12-16')}})
  const revised=edit(2,'revise',cut)
  assert.deepEqual(edit(2,'revise',cut),revised)
  assert.equal(revised.recurrence.next_at,at('2026-11-23'))
  assert.equal(db.prepare('select exception from schedule_replaced_periods').get().exception,'move')
  assert.throws(()=>edit(3,'invalid',{rule_change:{from:at('2026-12-08'),recurrence:'DTSTART:20200101T000000Z\nRRULE:FREQ=DAILY;COUNT=1'}}),/no_future/)
  assert.equal(db.prepare('select count(*) n from schedule_rule_versions').get().n,2)
  for(const [day,expected] of [['2026-11-23',1],['2026-11-30',1],['2026-12-07',0],['2026-12-08',1],['2026-12-14',0],['2026-12-15',1],['2026-12-16',0]])
    assert.equal(inbox.timers.fireDue(Date.parse(at(day))),expected,day)
  const records=inbox.schedules.call(null,'schedule_view',{id:plan.id,section:'periods'}).recurrence
  assert.deepEqual(records.periods.filter(p=>p.notice).map(p=>p.rule_version),[2,2,1,1])
  assert.deepEqual(db.prepare('pragma foreign_key_check').all(),[])
})

test('v19 migration attaches existing periods to the original rule without rearming timers',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-rule-migrate-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using db=openInbox(dir)
  t.mock.method(Date,'now',()=>Date.parse('2026-11-20T01:00:00Z'))
  let id
  {
    using inbox=new EventInbox(owner)
    db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
    id=inbox.schedules.call('origin','schedule_create',{title:'Hermes',operation:'weekly',recurrence:'DTSTART:20261123T010000Z\nRRULE:FREQ=WEEKLY',
      reminder:{instruction:'Read report',timing:'Monday'}}).id
    assert.equal(inbox.timers.fireDue(Date.parse('2026-11-23T01:00:00Z')),1)
  }
  const select=()=>db.prepare('select * from schedule_periods order by due').all()
  const baseline=select()
  db.exec('DROP TRIGGER assign_period_version; DROP TABLE schedule_period_versions; DROP TABLE schedule_replaced_periods; DROP TABLE schedule_rule_versions; PRAGMA user_version=19')
  using resumed=new EventInbox(owner)
  assert.deepEqual(select(),baseline)
  const {versions,periods}=resumed.schedules.call(null,'schedule_view',{id,section:'periods'}).recurrence
  assert.equal(versions.length,1)
  assert.deepEqual(periods.map(p=>p.rule_version),[1,1])
  assert.equal(resumed.timers.fireDue(Date.parse('2026-11-23T01:00:00Z')),0)
})

test('Berlin month-end reminders keep local midnight-thirty through both DST transitions and leap February',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-calendar-boundaries-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using db=openInbox(dir)
  t.mock.method(Date,'now',()=>Date.parse('2027-02-20T12:00:00Z'))
  const id=(()=>{
    using inbox=new EventInbox(owner)
    db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
    return inbox.schedules.call('origin','schedule_create',{title:'Hermes',operation:'month-end',
      recurrence:'DTSTART;TZID=Europe/Berlin:20270228T003000\nRRULE:FREQ=MONTHLY;BYMONTHDAY=-1',
      reminder:{instruction:'Read Hermes',timing:'Last day of each month at 00:30 Berlin time'}}).id
  })()
  const utcInstants=[
    '2027-02-27T23:30','2027-03-30T22:30','2027-04-29T22:30','2027-05-30T22:30',
    '2027-06-29T22:30','2027-07-30T22:30','2027-08-30T22:30','2027-09-29T22:30',
    '2027-10-30T22:30','2027-11-29T23:30','2027-12-30T23:30','2028-01-30T23:30','2028-02-28T23:30'
  ]
  for(const utc of utcInstants){
    using inbox=new EventInbox(owner)
    const due=utc+':00.000Z',ms=Date.parse(due)
    assert.equal(inbox.schedules.call(null,'schedule_view',{id}).recurrence.next_at,due)
    assert.equal(inbox.timers.fireDue(ms-1),0)
    assert.equal(inbox.timers.fireDue(ms),1)
    assert.equal(inbox.timers.fireDue(ms),0)
  }
  assert.equal(db.prepare('SELECT count(distinct notice) AS total FROM schedule_periods WHERE schedule=?').get(id).total,utcInstants.length)
})

test('downtime reconciles moved and regular reminders together across a rule revision',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-catch-up-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using db=openInbox(dir)
  t.mock.method(Date,'now',()=>Date.parse('2026-11-21T01:00Z'))
  const plans=[]
  {
    using inbox=new EventInbox(owner)
    db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
    for(const policy of ['latest','each','same_day']){
      const plan=inbox.schedules.call('origin','schedule_create',{title:policy,operation:policy,
        ...(policy==='latest'?{}:{catch_up:policy}),
        recurrence:'DTSTART:20261123T010000Z\nRRULE:FREQ=WEEKLY;BYDAY=MO',
        reminder:{instruction:'Read Hermes',timing:'Monday'}})
      const edit=(version,patch)=>inbox.schedules.call('origin','schedule_edit',{id:plan.id,version,operation:policy+version,...patch})
      edit(1,{period_exception:{action:'move',original_at:'2026-11-23T01:00Z',to:'2026-12-02T01:00Z'}})
      edit(2,{rule_change:{from:'2026-12-07T01:00Z',recurrence:'DTSTART:20261208T010000Z\nRRULE:FREQ=WEEKLY;BYDAY=TU'}})
      plans.push(plan.id)
    }
  }
  const now=Date.parse('2026-12-09T01:00Z')
  using restarted=new EventInbox(owner)
  restarted.timers.fireDue(now)
  for(const [i,id] of plans.entries()){
    const info=restarted.schedules.call(null,'schedule_view',{id,section:'periods'}).recurrence
    assert.equal(info.next_at,'2026-12-15T01:00:00.000Z')
    const notices=info.periods.filter(p=>p.notice)
    assert.deepEqual(notices.map(p=>p.due.slice(0,10)),[['2026-12-08'],['2026-12-08','2026-11-30','2026-11-23'],[]][i])
    assert.equal(info.periods.filter(p=>p.missed_reason).length,3-notices.length)
  }
  assert.equal(restarted.timers.fireDue(now),0)
  assert.equal(restarted.list().filter(e=>e.type==='schedule.notice').length,4)
  assert.deepEqual(db.prepare('pragma foreign_key_check').all(),[])
})

test('v20 recurring reminders keep their local-day expiry and original timer on upgrade',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-catch-up-migration-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  t.mock.method(Date,'now',()=>Date.parse('2026-11-21T01:00Z'))
  using db=openInbox(dir)
  let id
  {
    using inbox=new EventInbox(owner)
    db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
    id=inbox.schedules.call('origin','schedule_create',{title:'Old reminder',operation:'legacy',
      recurrence:'DTSTART:20261123T010000Z\nRRULE:FREQ=WEEKLY',
      reminder:{instruction:'Read Hermes',timing:'Monday'}}).id
  }
  const before=db.prepare('SELECT * FROM schedule_periods WHERE schedule=?').all(id)
  db.exec('DROP TABLE schedule_missed_periods; DROP TABLE schedule_catch_up; PRAGMA user_version=20')
  using upgraded=new EventInbox(owner)
  assert.deepEqual(db.prepare('SELECT * FROM schedule_periods WHERE schedule=?').all(id),before)
  assert.equal(upgraded.schedules.call(null,'schedule_view',{id}).recurrence.catch_up,'same_day')
  upgraded.timers.fireDue(Date.parse('2026-12-09T01:00Z'))
  assert.equal(upgraded.list().filter(e=>e.type==='schedule.notice').length,0)
})

const stopReminderCases=[
  {edit:'cancelled',state:'cancelled'},
  {edit:'ended',state:'ended'},
  {edit:'paused',state:'paused'},
  {edit:'pause-then-resume',state:'paused',resume:true},
]
const oneTimeResumeCases=[
  {edit:'end-then-resume',state:'ended',resume:true},
  {edit:'legacy-end-then-resume',state:'ended',resume:true,legacy:true},
]
for(const kind of ['recurring','one-time']) for(const {edit,state,resume,legacy} of
  kind==='recurring'?stopReminderCases:[...stopReminderCases,...oneTimeResumeCases]) test(kind+' drafted reminder suppressed after '+edit,async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-cancel-before-publish-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using worker=new EventInbox(owner)
  using editor=new EventInbox(owner)
  using db=openInbox(dir)
  const now=Date.parse('2026-11-23T09:00:00Z')
  t.mock.method(Date,'now',()=>now-1000)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const reminder={instruction:'Read Hermes',timing:'09:00 UTC'}
  const timing=kind==='recurring'
    ? {recurrence:'DTSTART:20261123T090000Z\nRRULE:FREQ=WEEKLY;COUNT=2',reminder}
    : {reminder:{...reminder,trigger:{at:new Date(now).toISOString()}}}
  const item=editor.schedules.call('origin','schedule_create',{operation:'create',title:'Hermes',...timing})
  assert.equal(worker.timers.fireDue(now),1)
  const run=worker.claim()
  worker.start(run);worker.bind(run,'main')
  const draft={text:'Read Hermes',session_id:'main'}
  editor.schedules.call('origin','schedule_edit',{id:item.id,version:1,operation:'stop',state})
  if(legacy) db.exec("UPDATE schedule_observations SET outcome='due',reason=NULL WHERE reason='ended_before_publication'")
  if(resume) editor.schedules.call('origin','schedule_edit',{id:item.id,version:2,operation:'resume',state:'active'})
  assert.equal(worker.publishResponse(run,1,draft,{version:1,messages:[draft.text]}),true)
  assert.equal(worker.run(run).run.output_decision,'silent')
  assert.equal(worker.group(run),null)
  assert.equal(worker.claim(),undefined)
})

test('completion is evaluated per clock reminder at its deadline, including a reopened occurrence',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-if-incomplete-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using db=openInbox(dir)
  const now=Date.parse('2026-11-22T07:00:00Z')
  t.mock.method(Date,'now',()=>now)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const reminder=(hour,condition)=>({instruction:'Read Hermes',timing:'today',trigger:{at:`2026-11-22T${hour}:00:00Z`,condition}})
  let id
  {
    using inbox=new EventInbox(owner)
    const call=(tool,args)=>inbox.schedules.call('origin',tool,args)
    id=call('schedule_create',{title:'Hermes',operation:'create',reminder:reminder('08','if_incomplete')}).id
    call('schedule_edit',{id,version:1,operation:'add',add_reminder:reminder('09','always')})
    call('schedule_edit',{id,version:2,operation:'later',add_reminder:reminder('10','if_incomplete')})
    const marked=call('schedule_edit',{id,version:3,operation:'read',occurrence_state:'done'})
    assert.equal(marked.pending_check,true)
  }
  using inbox=new EventInbox(owner)
  const fire=hour=>inbox.timers.fireDue(Date.parse(`2026-11-22T${hour}:00:00Z`))
  assert.equal(fire('08'),1)
  assert.equal(inbox.claim(),undefined)
  assert.equal(fire('09'),1)
  inbox.schedules.call('origin','schedule_edit',{id,version:4,operation:'reopen',occurrence_state:'open'})
  assert.equal(fire('10'),1)
  assert.equal(fire('10'),0)
  assert.deepEqual(db.prepare('SELECT outcome,reason FROM schedule_observations ORDER BY rowid').all().map(r=>[r.outcome,r.reason]),
    [['silent','occurrence_marked_done'],['due',null],['due',null]])
  assert.equal(inbox.list().filter(e=>e.type==='schedule.notice').length,2)
})

test('a resumed standing execution ignores the pre-pause decision and re-arms only the current wake',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-standing-execution-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using inbox=new EventInbox(owner)
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const call=(tool,args)=>inbox.schedules.call('origin',tool,args)
  const {id}=call('schedule_create',{title:'Watch',operation:'create',reminder:{
    mode:'execute',timing:'until a substantive change',instruction:'Check the conclusion',trigger:{recheck_seconds:60}}})
  function wake(){
    const at=db.prepare("SELECT due_at FROM timers WHERE status='scheduled'").get()
    assert.equal(inbox.timers.fireDue(Date.parse(at.due_at)),1)
    const run=inbox.claim()
    inbox.start(run);inbox.bind(run,'main')
    return run
  }
  const old=wake()
  call('schedule_edit',{id,version:1,operation:'pause',state:'paused'})
  call('schedule_edit',{id,version:2,operation:'resume',state:'active'})
  const again=run=>{
    inbox.sealResponse(run,1,{stop:'model_finished',silent_reason:'needs another observation',next_check_seconds:73})
    inbox.publishResponse(run,1,{session_id:'main',text:''},{version:1,messages:[]})
  }
  again(old)
  const current=wake()
  again(current)
  const history=inbox.scheduleWork.history(call('schedule_view',{id}).actions[0].id)
  assert.equal(history.length,2)
  assert.equal(history[1].next_check_at,null)
  assert.ok(history[0].next_check_at)
  const last=wake()
  inbox.sealResponse(last,1,{stop:'model_finished',followup_finished:true})
  inbox.publishResponse(last,1,{session_id:'main',text:'Conclusion changed'},{version:1,messages:['Conclusion changed']})
  assert.equal(call('schedule_view',{id}).pending_check,false)
  assert.equal(inbox.timers.fireDue(Date.now()+86400000),0)
  assert.equal(inbox.outputs().length,1)
})

test('a late clock notice renders planned and actual times in the calendar zone',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'calendar-display-zone-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const year=new Date().getUTCFullYear()+1
  const due=year+'-07-10T05:00:00Z'
  inbox.schedules.call('origin','schedule_create',{title:'Report',operation:'report',
    time:{kind:'point',start:year+'-07-10T07:00',precision:'minute',time_zone:'Europe/Berlin'},
    reminder:{instruction:'Read report',timing:'07:00',trigger:{at:due}}})
  assert.equal(inbox.timers.fireDue(Date.parse(due)+62000),1)
  const notice=inbox.list().find(e=>e.type==='schedule.notice')
  assert.deepEqual(notice.payload.observations[0].schedule_clock,{
    time_zone:'Europe/Berlin',scheduled_local:year+'-07-10 07:00:00',triggered_local:year+'-07-10 07:01:02'})
})

test('moving a meeting supersedes an unpublished relative notice and preserves its published replacement',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'meeting-move-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const date=(new Date().getUTCFullYear()+1)+'-07-10'
  const point=hour=>({kind:'point',start:date+'T'+hour+':00',precision:'minute',time_zone:'Asia/Shanghai'})
  const fire=hour=>inbox.timers.fireDue(Date.parse(date+'T'+hour+':00+08:00'))
  const call=(tool,args)=>inbox.schedules.call('origin',tool,args)
  const {id}=call('schedule_create',{title:'Meeting',operation:'create',time:point('13'),
    reminder:{instruction:'Join meeting',timing:'Half an hour before',trigger:{before_start_minutes:30}}})
  const move=(hour,version)=>call('schedule_edit',{id,version,operation:'move-'+hour,time:point(hour)})
  function start(){
    const run=inbox.claim()
    inbox.start(run);inbox.bind(run,'main')
    return run
  }
  function publish(run){
    inbox.publishResponse(run,1,{text:'Join the meeting',session_id:'main'},{version:1,messages:['Join the meeting']})
  }
  assert.equal(fire('12:30'),1)
  const old=start()
  move('15',1)
  assert.throws(()=>move('16',1),/current version 2/)
  publish(old)
  assert.equal(inbox.group(old),null)
  assert.equal(fire('14:30'),1)
  const current=start()
  publish(current)
  assert.ok(inbox.group(current))
  move('17',2)
  assert.equal(fire('16:30'),0)
  assert.equal(inbox.outputs().length,1)
})

test('a departure reminder remains useful before the moved departure but expires at publication',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-departure-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const at=hour=>Date.parse('2027-03-01T'+hour+':00+08:00')
  let now=at('12:00')
  t.mock.method(Date,'now',()=>now)
  const point=hour=>({kind:'point',start:'2027-03-01T'+hour,precision:'minute',time_zone:'Asia/Shanghai'})
  const reminder={timing:'ten minutes before',instruction:'Bring ID',trigger:{before_start_minutes:10,valid_until:'occurrence_start'}}
  const create=operation=>inbox.schedules.call('origin','schedule_create',{title:operation,operation,time:point('13:00'),reminder})
  const one=create('departure'),two=create('other departure')
  const moved=inbox.schedules.call('origin','schedule_edit',{id:one.id,version:1,operation:'reschedule',time:point('14:00')})
  assert.equal(moved.actions[0].check.expires_at,'2027-03-01T06:00:00.000Z')
  now=at('13:00')
  assert.equal(inbox.timers.fireDue(now),1)
  const history=id=>inbox.schedules.call(null,'schedule_view',{id,history_limit:1}).history.items[0]
  assert.equal(history(two.id).delivery,'silent')
  assert.equal(inbox.claim(),undefined)
  now=at('13:55')
  assert.equal(inbox.timers.fireDue(now),1)
  const run=inbox.claim()
  inbox.start(run);inbox.bind(run,'main')
  now=at('14:00')
  inbox.publishResponse(run,1,{text:'Bring ID',session_id:'main'},{version:1,messages:['Bring ID']})
  assert.equal(inbox.group(run),null)
  assert.match(history(one.id).reason,/reminder_window_closed_at 2027-03-01T06:00/)
})

test('resume by calendar reference selects its own occurrence beyond recent work and denies another bot',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-period-resume-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const open=bot=>new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots',bot)})
  using inbox=open('A'),foreign=open('B')
  function chat(box,key){
    box.acceptChat(key,{text:key,ids:[],tagged:true},0,'gateway')
    return begin(box)
  }
  function begin(box){
    const id=box.claim()
    box.start(id);box.bind(id,'main')
    const work=box.workRecord(id)
    work.start([])
    return {id,work}
  }
  function publish(id,text){
    inbox.publishResponse(id,1,{session_id:'main',text},{version:1,messages:[text]})
  }
  const original=chat(inbox,'check Hermes against the supplement')
  const item=inbox.schedules.call(original.id,'schedule_create',{title:'Hermes',operation:'check',
    reminder:{mode:'execute',instruction:'check both documents',timing:'once',trigger:{after:1}}})
  publish(original.id,'scheduled')
  inbox.timers.fireDue(Date.now()+2000)
  const period=begin(inbox)
  period.work.observe('read','read','Hermes.md','batch HM-741',false)
  publish(period.id,'missing supplement')
  for(let i=0;i<7;i++) publish(chat(inbox,'other '+i).id,'done')
  const next=chat(inbox,'supplement ready')
  assert.equal(next.work.recent().length,6)
  assert.throws(()=>next.work.resume(period.id),/unknown_work_record/)
  assert.throws(()=>next.work.resume(undefined,item.id,original.id),/unknown_work_record/)
  const restored=next.work.resume(undefined,item.id)
  assert.equal(restored.work_id,period.id)
  assert.equal(restored.scheduled_occurrence.agreement.instruction,'check both documents')
  assert.equal(restored.observations[0].excerpt,'batch HM-741')
  assert.deepEqual(next.work.resume(undefined,item.id,period.id),restored)
  const outsider=chat(foreign,'continue a referenced calendar item')
  assert.throws(()=>outsider.work.resume(undefined,item.id),/unknown_work_record/)
  assert.throws(()=>outsider.work.resume(undefined,item.id,period.id),/unknown_work_record/)
  assert.throws(()=>outsider.work.readObservation(restored.observations[0].observation_id,0),/unknown_observation/)
  publish(next.id,'complete with supplement')
  const history=inbox.schedules.call(null,'schedule_view',{id:item.id,history_limit:5}).history.items
  assert.equal(history.length,1)
  assert.equal(history[0].receipt.run_id,period.id)
  assert.deepEqual(history[0].continuations.map(c=>c.receipt.run_id),[next.id])
})

test('weekly file delivery and conditional reminders follow the individual period after a plan version advances',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-period-actions-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','running','now')")
  const start=Date.parse('2026-11-23T00:00:00Z')
  t.mock.method(Date,'now',()=>start)
  const call=(tool,args)=>inbox.schedules.call('origin',tool,args)
  for(const [fields,error] of [[{file:'Hermes.html'},/file_requires_requested_attachment/],
    [{delivery:'notify',file:'Hermes.html'},/file_requires_requested_attachment/],
    [{delivery:'attach_file'},/attachment_delivery_requires_file/]]){
    assert.throws(()=>call('schedule_create',{title:'Read Hermes',operation:'weekly',
      recurrence:'DTSTART;TZID=Asia/Shanghai:20261123T090000\nRRULE:FREQ=WEEKLY;COUNT=2',
      period_actions:[{instruction:'Read report',local_time:'09:00',...fields}]}),error)
  }
  const plan=call('schedule_create',{title:'Read Hermes',operation:'weekly',
    recurrence:'DTSTART;TZID=Asia/Shanghai:20261123T090000\nRRULE:FREQ=WEEKLY;COUNT=2',
    period_actions:[{instruction:'Send report',delivery:'attach_file',file:'Hermes.html',local_time:'09:00'},{instruction:'Remind me to read',local_time:'16:00',condition:'if_incomplete'}]})
  call('schedule_edit',{id:plan.id,version:1,operation:'read',occurrence_state:'done',period_due:'2026-11-23T09:00+08:00'})
  for(const date of ['2026-11-23','2026-11-30']){
    for(const time of ['01:00','08:00']){
      const now=Date.parse(date+'T'+time+':05Z')
      assert.equal(inbox.timers.fireDue(now),1)
      assert.equal(inbox.timers.fireDue(now),0)
    }
  }
  const rows=db.prepare('SELECT x.state,x.reason,i.completion FROM schedule_action_runs x JOIN schedule_period_items i USING(schedule,due) ORDER BY x.at').all()
  assert.deepEqual(rows.map(r=>[r.state,r.reason,r.completion]),[
    ['queued',null,'done'],['silent','period_done','done'],['queued',null,'open'],['queued',null,'open']])
  assert.deepEqual(inbox.list().filter(e=>e.type==='schedule.notice').map(e=>e.payload.period_file??null),['Hermes.html','Hermes.html',null])
  const history=call('schedule_view',{id:plan.id,history_limit:20}).history.items
  assert.equal(history.filter(row=>row.delivery==='silent' && row.reason==='period_done').length,1)
  const period_due='2026-11-23T09:00:00+08:00'
  const read=args=>call('schedule_view',{id:plan.id,period_due,history_limit:1,...args}).history
  const byDate=call('schedule_view',{id:plan.id,period_date:'2026-11-23'})
  assert.deepEqual(byDate.history,read({history_limit:50}))
  assert.throws(()=>call('schedule_view',{id:plan.id,period_date:'2026-11-24'}),/history_entry_not_found/)
  assert.throws(()=>read({period_date:'2026-11-23'}),/conflicting_schedule_view_selectors/)
  const first=read({})
  assert.equal(first.items[0].reason,'period_done')
  const second=read({history_before:first.next_before})
  assert.equal(second.items[0].entry,'period:2026-11-23T01:00:00.000Z')
  assert.equal(second.next_before,null)
  assert.throws(()=>read({period_due:'2026-11-30T09:00:00+08:00',history_before:first.next_before}),/invalid_schedule_history_cursor/)
  assert.throws(()=>read({period_due:'2026-11-24T09:00:00+08:00'}),/history_entry_not_found/)
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length,0)
})

test('v26 upgrade distinguishes a manually ended schedule from its naturally ended peer',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-ended-upgrade-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  const now=Date.parse('2026-11-23T00:00:00Z')
  t.mock.method(Date,'now',()=>now)
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  let manual,natural
  {
    using inbox=new EventInbox(owner)
    const create=operation=>inbox.schedules.call('origin','schedule_create',{operation,title:operation,
      recurrence:'DTSTART;TZID=Asia/Shanghai:20261123T090000\nRRULE:FREQ=WEEKLY;COUNT=1',
      period_actions:[{instruction:'Read',local_time:'09:00'},{instruction:'Remind',local_time:'16:00'}]}).id
    manual=create('manual');natural=create('natural')
    assert.equal(inbox.timers.fireDue(now+3600000),2)
    // Reconstruct the v26 edit journal with the second action still armed.
    db.prepare("UPDATE schedules SET state='ended' WHERE id=?").run(manual)
    db.prepare('INSERT INTO schedule_changes VALUES(?,?,?,?,?)').run('origin','end',JSON.stringify(['schedule_edit',{state:'ended'}]),manual,'{}')
    db.exec('DROP TABLE schedule_manual_ends; PRAGMA user_version=26')
  }
  using resumed=new EventInbox(owner)
  assert.deepEqual(db.prepare('SELECT schedule FROM schedule_manual_ends').all().map(r=>r.schedule),[manual])
  assert.equal(db.prepare("SELECT t.status FROM schedule_action_runs x JOIN timers t ON t.id=x.timer WHERE x.schedule=? AND x.reason='manually_ended' AND t.status='cancelled'").get(manual).status,'cancelled')
  assert.equal(resumed.timers.fireDue(now+8*3600000),1)
  assert.equal(db.prepare('SELECT state FROM schedules WHERE id=?').get(natural).state,'ended')
  assert.equal(db.prepare("SELECT count(*) AS n FROM schedule_action_runs WHERE schedule=? AND notice IS NOT NULL").get(natural).n,2)
})

test('skipping the primary action retains the period wake and its sibling; a claimed reminder can still be skipped',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-skip-one-action-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  using inbox=new EventInbox({accountDirectory:dir,botDirectory:join(dir,'bots','A')})
  using db=openInbox(dir)
  db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
  const start=Date.parse('2026-11-23T00:00Z')
  t.mock.method(Date,'now',()=>start)
  const call=(name,args)=>inbox.schedules.call('origin',name,args)
  const plan=call('schedule_create',{operation:'create',title:'Hermes',
    recurrence:'DTSTART;TZID=Asia/Shanghai:20261123T090000\nRRULE:FREQ=WEEKLY;COUNT=2',
    period_actions:[{local_time:'09:00',instruction:'Morning'},{local_time:'16:00',instruction:'Afternoon'}]})
  const due='2026-11-23T09:00:00+08:00'
  const skip=(version,action,operation)=>call('schedule_edit',{id:plan.id,version,period_due:due,skip_period_action:action,operation})
  assert.throws(()=>skip(1,'unknown','bad'),/unknown_period_action/)
  const first=skip(1,plan.actions[0].id,'morning')
  assert.deepEqual(skip(1,plan.actions[0].id,'morning'),first)
  assert.equal(inbox.timers.fireDue(start+3600000),1)
  assert.equal(inbox.claim(),undefined)
  assert.equal(inbox.timers.fireDue(start+8*3600000),1)
  const run=inbox.claim()
  inbox.start(run);inbox.bind(run,'main')
  skip(2,plan.actions[1].id,'afternoon')
  inbox.publishResponse(run,1,{session_id:'main',text:'Afternoon'},{version:1,messages:['Afternoon']})
  assert.equal(inbox.group(run),null)
  const history=call('schedule_view',{id:plan.id,period_due:due}).history.items
  assert.deepEqual(history.map(r=>[r.reason,r.delivery]),Array(2).fill(['skipped_by_user','silent']))
  assert.equal(db.prepare("SELECT count(*) n FROM schedule_action_runs WHERE state='scheduled'").get().n,2)
})

test('an interrupted standing check survives restart and a time boundary retires its last wake',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-watch-cutoff-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
  using db=openInbox(dir)
  const cutoff=new Date(Date.now()+3600000).toISOString()
  {
    using inbox=new EventInbox(owner)
    db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
    inbox.schedules.call('origin','schedule_create',{title:'Hermes',operation:'watch',reminder:{
      mode:'execute',instruction:'Watch until the cutoff',timing:cutoff,trigger:{recheck_seconds:300,valid_until:cutoff}}})
  }
  for(const stop of ['round_limit','time_limit','loop_error']){
    using inbox=new EventInbox(owner)
    const timers=db.prepare("SELECT due_at FROM timers WHERE status='scheduled'").all()
    assert.equal(timers.length,1)
    assert.equal(inbox.timers.fireDue(Date.parse(timers[0].due_at)),1)
    const id=inbox.claim()
    inbox.start(id);inbox.bind(id,'session')
    inbox.sealResponse(id,1,{stop,followup_interrupted:true,silent_reason:'No decision reached'})
    inbox.publishResponse(id,1,{session_id:'session',text:''},{version:1,messages:[]})
    assert.equal(inbox.outputs().length,0)
    assert.equal(db.prepare('SELECT settled FROM schedule_checks').get().settled,0)
  }
  using inbox=new EventInbox(owner)
  assert.equal(inbox.timers.fireDue(Date.parse(cutoff)),1)
  assert.equal(inbox.claim(),undefined)
  assert.equal(db.prepare('SELECT settled FROM schedule_checks').get().settled,1)
  assert.equal(inbox.timers.fireDue(Date.parse(cutoff)+3600000),0)
})

for(const boundary of ['paused','cancelled','expired']){
  test('interrupted watch cannot rearm after '+boundary,async t=>{
    const dir=await mkdtemp(join(tmpdir(),'dot-watch-race-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const owner={accountDirectory:dir,botDirectory:join(dir,'bots','A')}
    using inbox=new EventInbox(owner)
    using db=openInbox(dir)
    db.exec("INSERT INTO runs(id,bot_id,status,claimed_at) VALUES('origin','A','completed','now')")
    const cutoff=new Date(Date.now()+3600000).toISOString()
    const {id}=inbox.schedules.call('origin','schedule_create',{title:'Hermes',operation:'watch',reminder:{
      mode:'execute',instruction:'Check stability',timing:cutoff,trigger:{recheck_seconds:300,valid_until:cutoff}}})
    const due=db.prepare("SELECT due_at FROM timers WHERE status='scheduled'").get()
    inbox.timers.fireDue(Date.parse(due.due_at))
    const run=inbox.claim()
    inbox.start(run);inbox.bind(run,'session')
    if(boundary==='expired')t.mock.method(Date,'now',()=>Date.parse(cutoff))
    else inbox.schedules.call('origin','schedule_edit',{id,version:1,operation:'update',state:boundary})
    inbox.sealResponse(run,1,{stop:'round_limit',followup_interrupted:true,silent_reason:'Round budget exhausted'})
    inbox.publishResponse(run,1,{session_id:'session',text:''},{version:1,messages:[]})
    using reopened=new EventInbox(owner)
    assert.equal(db.prepare("SELECT count(*) n FROM timers WHERE status='scheduled'").get().n,0)
    assert.equal(reopened.outputs().length,0)
  })
}
