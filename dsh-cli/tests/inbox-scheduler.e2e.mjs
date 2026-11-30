import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {promisify} from 'node:util'
import {once} from 'node:events'
import {createInterface} from 'node:readline'
import {mkdtemp,rm,appendFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {setTimeout as wait} from 'node:timers/promises'
import {startMockWithOutbox} from './mock-with-outbox.mjs'
import {initializeProductState} from '../lib/product-home.js'
import {EventInbox} from '../lib/event-inbox.js'

const cli=fileURLToPath(new URL('../bin/ds-dot',import.meta.url))
const exec=promisify(execFile)
for (const mode of ['immediate','batch','scheduled','delayed']) {
  test('live CLI and Gateway dispatch '+mode,{timeout:110000},async t=>{
    const home=await mkdtemp(join(tmpdir(),'dot-scheduler-'))
    const owner=await initializeProductState(home)
    await appendFile(join(home,'cordis.patch.yml'),'\n- id: session-title-llm\n  disabled: true\n')
    // Choose a future whole minute with enough time for the originating model turn.
    const target=new Date(Math.ceil((Date.now()+10000)/60000)*60000)
    const value=mode==='scheduled' ? {D:target.toISOString().slice(0,10),H:target.getUTCHours(),M:target.getUTCMinutes(),time_zone:'UTC'} : mode==='delayed' ? 6 : null
    const instruction='record follow-up '+mode
    const args={instruction,dispatch_mode:mode,...(value===null?{}:{dispatch_value:value})}
    const model=await startMockWithOutbox({sequence:['tool_call_success','success'],repeatLast:true,
      toolName:'create_inbox_event',toolArguments:JSON.stringify(args),successText:'ack'})
    const env={...process.env,DSH_HOME:home,DEEPSEEK_API_KEY:'test',DEEPSEEK_BASE_URL:model.baseURL,DSH_TELEMETRY_DISABLED:'1'}
    const command=(...args)=>exec(process.execPath,[cli,...args],{env})
    let child,base
    async function start() {
      child=spawn(process.execPath,[cli,'gateway','--port','0'],{env,stdio:['ignore','pipe','inherit']})
      for await(const line of createInterface({input:child.stdout})) {
        if(line.startsWith('ds-dot gateway: ')){base=line.split(' ').at(-1);return}
      }
      throw Error('Gateway failed to start')
    }
    async function stop() {
      if(child && child.exitCode===null && child.signalCode===null){const done=once(child,'exit');child.kill();await done}
    }
    t.after(async()=>{await stop();await model.close();await rm(home,{recursive:true,force:true})})
    await start()
    const grant=(await command('gateway','login')).stdout.trim()
    const token=(await (await fetch(base+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+grant}})).json()).access_token
    const headers={authorization:'Bearer '+token,'content-type':'application/json'}
    const get=async path=>{const r=await fetch(base+path,{headers});assert.equal(r.status,200);return r.json()}
    if(mode==='batch') await command('headless','--json','create a follow-up')
    else {
      const response=await fetch(base+'/api/v1/chat/messages',{method:'POST',headers,body:JSON.stringify({text:'create a follow-up'})})
      assert.equal(response.status,200)
    }
    const entries=await get('/api/v1/inbox/events?include=receipt')
    const event=entries.find(e=>e.type==='agent.event')
    assert.ok(event,JSON.stringify(entries))
    const origin=entries.find(e=>e.type==='chat.message')
    assert.equal(origin.receipt.dispatch.dispatch_mode,mode==='batch'?'batch':'immediate')
    assert.equal(event.payload.origin_run_id,origin.receipt.run_id)
    const decision=event.receipt.dispatch
    assert.equal(decision.dispatch_mode,mode)
    assert.deepEqual(decision.dispatch_value,value)
    if(mode==='scheduled') {
      assert.equal(decision.eligible_at,target.toISOString())
      assert.equal(event.receipt.run_id,null)
      const timer=exec(process.execPath,[cli,'timers','create'],{env})
      timer.child.stdin.end(JSON.stringify({instruction:'check timer input',creation_key:'same-bot',after:1}))
      const created=JSON.parse((await timer).stdout)
      let triggered
      for(let i=0;i<160;i++){
        const item=await get('/api/v1/timers/'+created.id)
        if(item.fired_event_id) triggered=await get('/api/v1/inbox/events/'+item.fired_event_id+'/progress')
        if(triggered?.finished_at) break
        await wait(100)
      }
      assert.equal(triggered.status,'completed')
      assert.equal(triggered.dispatch.dispatch_mode,'batch')
      assert.notEqual(triggered.event_id,event.id)
    }
    if(mode==='delayed') {
      assert.equal(Date.parse(decision.eligible_at)-Date.parse(event.received_at),6000)
      assert.equal(event.receipt.run_id,null)
      await stop()
      assert.equal(JSON.parse((await command('inbox','progress',event.id)).stdout).run_id,null)
      await start()
    }
    const path='/api/v1/inbox/events/'+event.id+'/progress'
    let receipt
    for(let step=0;step<900;step++){
      receipt=await get(path)
      if(receipt.finished_at) break
      await wait(100)
    }
    assert.equal(receipt.status,'completed',JSON.stringify(receipt))
    assert.ok(Date.parse(receipt.claimed_at)>=Date.parse(decision.eligible_at))
    assert.deepEqual(JSON.parse((await command('inbox','progress',event.id)).stdout),receipt)
    assert.match(JSON.stringify(model.requests.at(-1).body),/record follow-up/)
    const messages=(await get('/api/v1/chat/messages')).messages
    assert.ok(messages.some(m=>m.run_id===receipt.run_id && m.role==='assistant'))
    assert.ok(!messages.some(m=>m.run_id===receipt.run_id && m.role==='user'))
    using inbox=new EventInbox(owner)
    assert.equal(inbox.list().filter(e=>e.type==='agent.event').length,1)
    console.log(JSON.stringify({mode,event:event.id,run:receipt.run_id,eligible:decision.eligible_at,started:receipt.started_at,status:receipt.status}))
  })
}

test('deadlines, replay, windows, invalid dates and trusted ingress',async t=>{
  const home=await mkdtemp(join(tmpdir(),'dot-scheduler-clock-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const owner=await initializeProductState(home)
  const now=Date.parse('2030-01-01T00:00:00Z')
  t.mock.timers.enable({apis:['Date'],now})
  using inbox=new EventInbox(owner)
  inbox.registerSource({id:'fixture',kind:'local',display_name:'Fixture'})
  const put=(id,ingress)=>inbox.append({source_id:'fixture',source_event_id:id,type:'local.message',payload:{text:id}},ingress)
  put('origin','gateway')
  const run=inbox.claim()
  inbox.start(run)
  const create=(key,mode,value)=>inbox.createAgentEvent(run,key,'follow',{dispatch_mode:mode,dispatch_value:value})
  const calendar=(D,H,M,time_zone)=>({D,H,M,time_zone})
  for(const bad of [calendar('2030-02-30',10,10,'UTC'),calendar('2026-03-08',2,30,'America/New_York'),calendar('2026-11-01',1,30,'America/New_York')]) {
    assert.throws(()=>create('bad','scheduled',bad))
  }
  assert.throws(()=>create('bad','delayed',-1))
  assert.throws(()=>create('bad','scheduled'))
  const future=create('future','scheduled',calendar('2030-01-01',0,10,'UTC'))
  assert.deepEqual(create('future','scheduled',calendar('2030-01-01',0,10,'UTC')),future)
  assert.throws(()=>create('future','delayed',1),/Conflicting dispatch/)
  const delayed=create('later','delayed',600)
  assert.equal(future.dispatch.eligible_at,delayed.dispatch.eligible_at)
  t.mock.timers.tick(250)
  assert.deepEqual(create('later','delayed',600),delayed)
  const first=put('first'),second=put('second')
  assert.equal(inbox.receipt(first.id).dispatch.window_id,inbox.receipt(second.id).dispatch.window_id)
  t.mock.timers.setTime(Date.parse(inbox.receipt(first.id).dispatch.eligible_at))
  const third=put('new-window')
  assert.notEqual(inbox.receipt(third.id).dispatch.window_id,first.id)
  const immediate=put('seal','gateway')
  assert.equal(inbox.receipt(third.id).dispatch.eligible_at,immediate.received_at)
  assert.equal(inbox.receipt(future.event_id).dispatch.eligible_at,future.dispatch.eligible_at)
  inbox.finish(run,'completed',null,null)
  const drain=expected=>{
    const id=inbox.claim()
    assert.deepEqual(inbox.run(id).events.map(e=>e.id),expected)
    inbox.start(id);inbox.finish(id,'completed',null,null)
  }
  drain([first.id,second.id]);drain([third.id]);drain([immediate.id])
  assert.equal(inbox.claim(),undefined)
  t.mock.timers.setTime(now+600000)
  drain([future.event_id]);drain([delayed.event_id])
  assert.throws(()=>inbox.append({...first,source_id:'ds-dot.agent'}),/Reserved/)
  const burst=Array.from({length:17},(_,i)=>put('burst-'+i).id)
  t.mock.timers.tick(500)
  drain(burst.slice(0,16));drain(burst.slice(16))
})
