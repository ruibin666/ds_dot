import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {fileURLToPath} from 'node:url'
import {join,basename} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {initializeProductState} from '../lib/product-home.js'
import {EventInbox} from '../lib/event-inbox.js'
import {QuickResponse} from '../packages/personal-agent/lib/quick-response.js'
import {assertReleasedV4Relationships} from '@deepseek-ai/dsh-session-format-v3-to-v4'
import {respond} from '../packages/personal-agent/lib/immediate-response.js'

process.env.DS_DOT_IMMEDIATE_RESPONSE='1'

for(const scenario of ['recover','round_limit','default_limit','deadline_exhausted','outbox_restart','route_switch','native_effect_repeat']) {
  test('foreground loop with real ledger: '+scenario,async t=>{
    const dir=await mkdtemp(join(tmpdir(),'dot-response-loop-test-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const owner=await initializeProductState(dir)
    using inbox=new EventInbox(owner)
    using db=new DatabaseSync(join(owner.accountDirectory,'inbox','inbox.sqlite3'))
    const job={text:'核对这份资料',ids:[],tagged:true}
    const accept=()=>inbox.acceptChat('same-message',job,0,'gateway')
    accept()
    const id=inbox.claim()
    inbox.start(id);inbox.bind(id,'session')
    const event=inbox.run(id).events[0].id
    const valid={operation_key:'research',instruction:'核对资料',event_ids:[event]}
    const response={
      history:async()=>[],inputs:()=>[{event_id:event,text:job.text}],tasks:()=>inbox.taskSnapshots(),
      version:()=>inbox.responseVersion(id),loopState:(n,ms)=>inbox.loopState(id,n,ms),
      reserveRound:()=>{
        if(scenario==='deadline_exhausted' && inbox.loopState(id,8,30000).rounds===1)
          db.prepare('UPDATE immediate_responses SET loop_deadline=? WHERE run_id=?').run(Date.now()-1,id)
        return inbox.reserveRound(id)
      },receipts:()=>inbox.loopReceipts(id),
      register:(version,key,op,summary)=>inbox.registerOperation(id,version,key,op,summary),
      seal:(v,facts)=>inbox.sealResponse(id,v,facts),save:m=>inbox.saveComposition(id,m),defer:()=>inbox.deferComposition(id),
      beginAction:(key,name)=>inbox.beginAction(id,key,name),finishAction:(key,result)=>inbox.finishAction(id,key,result),
      publish:(v,s,m)=>inbox.publishResponse(id,v,{session_id:s,text:m.join('\n\n')},{version:1,messages:m})
    }
    let rounds=0,wrapups=0
    const tool=(index,name,args)=>({type:'block-end',index,block:{type:'tool-call',id:'c'+rounds+index,name,arguments:JSON.stringify(args)}})
    const reply='我来核对这份资料。'
    const llm={providerRetryPolicy:()=>({mode:'normal',maxRetries:0,retryableCodes:[],maxDelayMs:0,initialDelayMs:0,jitterRatio:0}),async *stream(req){
      const names=req.tools.map(t=>t.name)
      if(names.length===1){
        assert.deepEqual(names,['send_message'])
        ++wrapups
        yield tool(0,'send_message',{messages:[reply],done:true})
      }else{
        assert.ok(names.includes('start_background_task'))
        ++rounds
        if(rounds===1 || scenario==='default_limit'){
          yield tool(0,'start_background_task',valid)
          if(scenario==='route_switch')yield tool(2,'read_image',{file_path:'screenshot.png'})
          if(scenario==='native_effect_repeat') {
            yield tool(2,'phone_desktop_key',{key:'A'})
            yield tool(3,'phone_desktop_key',{key:'A'})
          }
          yield tool(1,'get_task_status',{task_ids:['bad-reference']})
        }else if(rounds===2){
          assert.match(JSON.stringify(req.messages),/unknown_task_id/)
          yield tool(0,'start_background_task',valid)
        }else{
          yield tool(0,'send_message',{messages:[reply],done:true})
        }
      }
      yield {type:'finish',reason:{kind:'tool-calls'}}
    }}
    const selection={provider:'current-api',model:'vision'}
    let header={config:{provider:'removed-api',model:'old'}}
    let imageCalls=0
    const nativeEvents=[]
    let lastTurn=0
    const ctx={llm,get:()=>undefined}
    let native
    if(scenario==='route_switch'||scenario==='native_effect_repeat'){
      native={agent:{session:{header:{cwd:'/tmp'},requestHeader:()=>header,append:(type,data)=>{nativeEvents.push({type,data,seq:nativeEvents.length,time:Date.now()});if(type==='request/header')header=data.header;if(type==='turn/start')lastTurn=data.turn}}},presented:new Map()}
      ctx.agents={turnBoundaryOf:()=>({lastTurn})}
      ctx.productTools={foreground:new Set(['phone_desktop_key']),mutating:new Set(['phone_desktop_key'])}
      ctx.workingDirectory={get:()=>'/tmp'}
      ctx.tools={resolve:async()=>({dispose(){}}),schemas:()=>[{name:scenario==='native_effect_repeat'?'phone_desktop_key':'read_image',description:'Read image',parameters:{type:'object',properties:{}}}],
        execute:async()=>{
          assert.equal(native.agent.session.requestHeader().config.provider,selection.provider,'image tools must see this request route, not the resumed session route')
          assert.equal(native.agent.session.requestHeader().config.model,selection.model)
          ++imageCalls
          return {results:[{result:{isError:false,content:[{type:'text',text:'image accepted'}]}}]}
        }}
    }
    const run=(target=response)=>respond(ctx,target,'session',selection,8192,scenario==='default_limit'?undefined:{maxRounds:scenario==='round_limit'?1:8,timeoutMs:30000},native)
    if(scenario==='outbox_restart'){
      db.exec("CREATE TRIGGER reject_output BEFORE INSERT ON outbox_groups BEGIN SELECT RAISE(ABORT,'test publication failure'); END")
      await run()
      assert.equal(inbox.run(id).run.error_code,'outbox_pending')
      assert.equal(inbox.group(id),null)
      const before=rounds
      db.exec('DROP TRIGGER reject_output')
      using reopened=new EventInbox(owner)
      await run({...response,
        loopState:(n,ms)=>reopened.loopState(id,n,ms),
        publish:(v,s,m)=>reopened.publishResponse(id,v,{session_id:s,text:m.join('\n\n')},{version:1,messages:m})})
      assert.equal(rounds,before,'retry must publish saved output without another model call')
    }else await run()
    accept()
    const state=inbox.loopState(id,8,30000)
    assert.equal(state.evidence.stop,['recover','outbox_restart','route_switch','native_effect_repeat'].includes(scenario)?'model_finished':'round_limit')
    assert.equal(state.rounds,rounds)
    assert.equal(rounds,scenario==='default_limit'?16:['round_limit','deadline_exhausted'].includes(scenario)?1:3)
    if(scenario==='default_limit')assert.equal(state.limit,16)
    assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type='task.request'").get().n,1)
    if(scenario==='route_switch'){
      assert.equal(imageCalls,1)
      assertReleasedV4Relationships({events:nativeEvents},new Set(nativeEvents.map(e=>e.type)))
    }
    if(scenario==='native_effect_repeat') {
      assert.equal(imageCalls,2,'identical intentional key presses must both execute')
      assert.equal(inbox.actionReceipts(id).filter(a=>a.name==='phone_desktop_key').length,2)
    }
    assert.equal(inbox.outputs().length,1)
    assert.equal(inbox.group(id).items.length,1)
    assert.deepEqual(state.composed,[reply])
    assert.equal(wrapups,['recover','outbox_restart','route_switch','native_effect_repeat'].includes(scenario)?0:1)
  })
}

test('foreground action receipts survive retries and preserve uncertain outcomes',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-foreground-actions-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner=await initializeProductState(dir)
  using inbox=new EventInbox(owner)
  inbox.acceptChat('edit-report',{text:'改报告',ids:[],tagged:true},0,'gateway')
  const id=inbox.claim()
  inbox.start(id)
  assert.equal(inbox.beginAction(id,'first-edit','edit'),undefined)
  using reopened=new EventInbox(owner)
  assert.equal(reopened.beginAction(id,'first-edit','edit').isError,true)
  const success={isError:false,content:[{type:'text',text:'Edited report.md'}]}
  inbox.finishAction(id,'first-edit',success)
  assert.deepEqual(reopened.beginAction(id,'first-edit','edit'),success)
  assert.equal(reopened.actionReceipts(id).length,1)
})

test('work retains read ranges, an unpublished write and registered handoffs across a restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'dot-work-continuity-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  const owner=await initializeProductState(dir)
  using inbox=new EventInbox(owner)
  const start=(key,text,preceding=[])=>{
    inbox.acceptChat(key,{text,ids:[],tagged:true},0,'gateway')
    const id=inbox.claim()
    inbox.start(id);inbox.bind(id,'session')
    inbox.loopState(id,8,30000)
    const work=inbox.workRecord(id)
    work.start(preceding)
    return {id,work,event:inbox.run(id).events[0].id}
  }
  const first=start('report','整理五份资料，保留全部章节')
  const source='材料'.repeat(1000)
  first.work.observe('read-1','read','{"file_path":"材料.md","offset":12}',source,false)
  first.work.observe('write-1','write','{"file_path":"报告.html"}','File created',false)
  inbox.sealResponse(first.id,1,{stop:'time_limit',work_record:first.work.snapshot()})
  inbox.publishResponse(first.id,1,{session_id:'session',text:'文件已写入，尚未发送。'},{version:1,messages:['文件已写入，尚未发送。']})
  const preceding=[{role:'assistant',text:'是否把报告的全部章节一起发回来？'}]
  const second=start('continue','全都需要',preceding)
  using reopened=new EventInbox(owner)
  const work=reopened.workRecord(second.id)
  assert.equal(work.snapshot().previous_interrupted_work.observations.length,2)
  assert.equal(work.snapshot().previous_interrupted_work.turns[0].stop,'time_limit')
  const record=work.resume(first.id)
  assert.deepEqual(record.user_requests.map(r=>r.text),['整理五份资料，保留全部章节','全都需要'])
  assert.deepEqual(record.turns[0].delivered_files,[])
  assert.equal(work.readObservation(record.observations[0].observation_id,1000).text,source.slice(1000))
  const op={instruction:'把已有报告发回来',event_ids:[second.event]}
  const result=reopened.registerOperation(second.id,1,'deliver',op,'交付报告')
  assert.deepEqual(reopened.registerOperation(second.id,1,'deliver',op,'交付报告'),result)
  using db=new DatabaseSync(join(owner.accountDirectory,'inbox/inbox.sqlite3'))
  const rows=db.prepare("SELECT payload FROM events WHERE type='task.request'").all()
  assert.equal(rows.length,1)
  assert.equal(reopened.taskSnapshots(true).find(t=>t.task_id===result.task_id)?.subject,'交付报告')
  assert.equal(JSON.parse(rows[0].payload).work_record.observations[1].tool,'write')
  assert.equal(JSON.parse(rows[0].payload).work_record.preceding_exchange,undefined)
  assert.deepEqual(JSON.parse(rows[0].payload).work_record.user_requests.map(row=>row.text),['整理五份资料，保留全部章节','全都需要'])
  const payload=JSON.parse(rows[0].payload)
  const legacy={...payload,work_record:{...payload.work_record,preceding_exchange:['unrelated'],
    user_requests:[...payload.work_record.user_requests,{sequence:-1,text:'unrelated'}]}}
  assert.deepEqual(reopened.workerEvidence(legacy).user_requests,payload.work_record.user_requests)
  assert.deepEqual(reopened.workerEvidence(legacy).observations,payload.work_record.observations)
  assert.doesNotMatch(JSON.stringify(reopened.workerEvidence(legacy)),/unrelated/)
})

test('interrupted calendar action keeps its unknown outcome through an Outbox retry',async t=>{
  const root=await mkdtemp(join(tmpdir(),'dot-calendar-action-recovery-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const owner=await initializeProductState(root)
  using inbox=new EventInbox(owner)
  inbox.acceptChat('register',{text:'submit once',ids:[],tagged:true},0,'gateway')
  const source=inbox.claim()
  inbox.start(source);inbox.bind(source,'main')
  const item=inbox.schedules.call(source,'schedule_create',{title:'archive',operation:'create',
    reminder:{mode:'execute',timing:'once',instruction:'submit once',trigger:{after:1}}})
  inbox.publishResponse(source,1,{session_id:'main',text:'scheduled'},{version:1,messages:['scheduled']})
  inbox.timers.fireDue(Date.now()+2000)
  const run=inbox.claim()
  inbox.start(run);inbox.bind(run,'main')
  inbox.beginAction(run,'external-call','bash')
  using reopened=new EventInbox(owner)
  const event=reopened.run(run).events[0]
  const response={scheduled:event.payload.agreement,inputs:()=>[{event_id:event.id,text:'submit once'}],
    history:async()=>[],tasks:()=>reopened.taskSnapshots(),receipts:()=>reopened.loopReceipts(run),
    version:()=>reopened.responseVersion(run),reserveRound:()=>reopened.reserveRound(run),
    loopState:(n,ms)=>reopened.loopState(run,n,ms),actionReceipts:()=>reopened.actionReceipts(run),
    seal:(v,e)=>reopened.sealResponse(run,v,e),save:m=>reopened.saveComposition(run,m),defer:()=>reopened.deferComposition(run),
    publish:(v,session_id,m)=>reopened.publishResponse(run,v,{session_id,text:m.join('\n\n')},{version:1,messages:m})}
  const requests=[]
  const llm={providerRetryPolicy:()=>({mode:'normal',maxRetries:0,retryableCodes:[],maxDelayMs:0,initialDelayMs:0,jitterRatio:0}),async *stream(req){
    requests.push(req)
    assert.match(JSON.stringify(req.messages),/unknown/)
    yield {type:'block-end',index:0,block:{type:'tool-call',id:'out',name:'send_message',arguments:JSON.stringify({messages:['结果待核实。'],done:true})}}
    yield {type:'finish',reason:{kind:'tool-calls'}}
  }}
  using db=new DatabaseSync(join(owner.accountDirectory,'inbox','inbox.sqlite3'))
  db.exec("CREATE TRIGGER reject_output BEFORE INSERT ON outbox_groups BEGIN SELECT RAISE(ABORT,'test publication failure'); END")
  for(let i=0;i<2;i++)await respond({llm,get:()=>undefined},response,'main',{})
  assert.equal(reopened.run(run).run.error_code,'outbox_pending')
  assert.equal(reopened.group(run),null)
  db.exec('DROP TRIGGER reject_output')
  await respond({llm,get:()=>undefined},response,'main',{})
  assert.equal(requests.length,1,'publication retries must not repeat model or external action')
  assert.equal(reopened.loopState(run,8,30000).rounds,1)
  assert.equal(reopened.actionReceipts(run)[0].status,'unknown')
  const history=reopened.schedules.call(null,'schedule_view',{id:item.id,history_limit:5}).history.items
  assert.equal(history.length,1)
  assert.equal(history[0].action_outcome,'unknown')
  assert.equal(history[0].receipt.items.length,1)
})

test('CLI can continue and register one handoff after its progress notice',async t=>{
  const root=await mkdtemp(join(tmpdir(),'dot-cli-late-handoff-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const owner=await initializeProductState(root)
  using inbox=new EventInbox(owner)
  inbox.acceptChat('late-handoff',{text:'整理报告',ids:[],tagged:true,cli:{args:['整理报告'],patches:[]}},0,'internal')
  const event=inbox.chatEvent('late-handoff')
  const run=inbox.claim()
  inbox.start(run)
  inbox.loopState(run,8,30000)
  using db=new DatabaseSync(join(owner.accountDirectory,'inbox','inbox.sqlite3'))
  db.prepare('UPDATE immediate_responses SET loop_deadline=? WHERE run_id=?').run(Date.now()-100,run)
  inbox.publishProgress(run,1,"session-test","正在核对报告。")
  const notice=inbox.progressReceipt(run)
  inbox.publishProgress(run,1,"session-test","正在核对报告。")
  assert.deepEqual(inbox.progressReceipt(run),notice)
  assert.equal(inbox.reserveRound(run,true),true)
  const operation={event_ids:[event.id],instruction:'整理报告'}
  const send=()=>inbox.registerOperation(run,1,'report',operation,'整理报告',true)
  assert.deepEqual(send(),send())
  assert.equal(db.prepare("SELECT count(*) AS n FROM events WHERE type='task.request'").get().n,1)
})


test('quick acknowledgement keeps the opening context while foreground tools advance', async () => {
  const opening={system:'foreground',messages:[]}
  const later={system:'foreground',messages:[{role:'tool',content:'tool output'}]}
  const calls=[]
  const quick=new QuickResponse(Date.now()+60000,async (snapshot,signal)=>{
    calls.push(snapshot)
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
  })
  try {
    quick.observe(opening)
    quick.observe(later)
    quick.trigger()
    quick.trigger()
    assert.deepEqual(calls,[opening])
  } finally {
    quick.close()
  }
  quick.trigger()
  assert.deepEqual(calls,[opening])
})

for (const stage of ['read_only', 'started_effect', 'finished_effect', 'sealed']) {
  test('interrupted response recovery gate: '+stage, async t => {
    const dir=await mkdtemp(join(tmpdir(),'dot-recovery-gate-'))
    t.after(()=>rm(dir,{recursive:true,force:true}))
    const owner=await initializeProductState(dir)
    using inbox=new EventInbox(owner)
    inbox.acceptChat('recover',{text:'once',ids:[],tagged:true},0,'gateway')
    const id=inbox.claim()
    inbox.start(id); inbox.bind(id,'session'); inbox.loopState(id,8,30000)
    if(stage!=='read_only') inbox.beginAction(id,'effect','phone_tap')
    if(stage==='finished_effect'||stage==='sealed') inbox.finishAction(id,'effect',{isError:false,content:[]})
    if(stage==='sealed') inbox.sealResponse(id,inbox.responseVersion(id),{text:'done'})
    using reopened=new EventInbox(owner)
    assert.equal(reopened.canResumeResponse(id),stage==='read_only'||stage==='sealed')
    if(stage==='started_effect'||stage==='finished_effect') {
      const worker=fileURLToPath(new URL('../lib/run-worker.js',import.meta.url))
      await promisify(execFile)(process.execPath,[worker,basename(owner.accountDirectory),basename(owner.botDirectory),id],{
        env:{...process.env,DSH_HOME:dir},timeout:10000})
      assert.equal(reopened.run(id).run.status,'unconfirmed')
      assert.equal(reopened.run(id).run.error_code,'result_unconfirmed')
      assert.equal(reopened.actionReceipts(id).length,1)
    }
  })
}
