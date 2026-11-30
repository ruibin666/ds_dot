import { restoreV5Schema } from './inbox-v5-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { EventInbox } from '../lib/event-inbox.js'
import { initializeProductState } from '../lib/product-home.js'

const cli=fileURLToPath(new URL('../bin/ds-dot',import.meta.url))
const storage=new URL('../lib/event-inbox.js',import.meta.url).href
const exec=promisify(execFile)

async function directory(t) {
  const home=await mkdtemp(join(tmpdir(),'dot-timers-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  return home
}

test('exact deadline, atomic rollback, concurrent delivery and cancellation',async t=>{
  const home=await directory(t)
  const owner=await initializeProductState(home)
  using inbox=new EventInbox(owner)
  using raw=new DatabaseSync(join(owner.accountDirectory,'inbox/inbox.sqlite3'))
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version,1)
  const clock=Date.parse('2030-01-05T01:00:00Z')
  const input={instruction:'核对报价',creation_key:'demo-1',after:600,time_zone:'Asia/Shanghai'}
  const timer=inbox.timers.create(input,clock)
  assert.deepEqual(inbox.timers.create(input,clock+600001),timer)
  assert.throws(()=>inbox.timers.create({...input,after:601},clock),/conflict/)
  for (const fields of [{after:0},{after:1.2},{at:'2030-01-05T09:30:00'},{at:'2030-02-30T09:00:00Z'},{at:'2029-01-01T00:00:00Z'},{after:1,time_zone:'unknown'}]) {
    assert.throws(()=>inbox.timers.create({instruction:'test',creation_key:'invalid',...fields},clock))
  }
  assert.equal(inbox.timers.fireDue(clock+599999),0)
  raw.exec("CREATE TRIGGER fail_mark BEFORE UPDATE OF status ON timers WHEN NEW.status='fired' BEGIN SELECT RAISE(ABORT,'fault'); END")
  assert.throws(()=>inbox.timers.fireDue(clock+600000),/fault/)
  assert.equal(inbox.timers.get(timer.id).status,'scheduled')
  assert.deepEqual(inbox.list(),[])
  raw.exec('DROP TRIGGER fail_mark')
  function contender(action) {
    const script=`import {EventInbox} from ${JSON.stringify(storage)};using inbox=new EventInbox(JSON.parse(process.argv[1]));console.log(JSON.stringify(${action}))`
    return exec(process.execPath,['--input-type=module','-e',script,JSON.stringify(owner)]).then(r=>JSON.parse(r.stdout))
  }
  const fire='inbox.timers.fireDue('+String(clock+600000)+')'
  const counts=await Promise.all([contender(fire),contender(fire)])
  assert.deepEqual(counts.sort(),[0,1])
  const fired=inbox.timers.cancel(timer.id)
  assert.equal(fired.status,'fired')
  const event=inbox.get(fired.fired_event_id)
  assert.equal(event.source_id,'ds-dot.timers')
  assert.equal(event.occurred_at,timer.due_at)
  assert.equal(event.received_at,fired.fired_at)
  assert.equal(inbox.receipt(event.id).dispatch.dispatch_mode,'batch')
  const race=inbox.timers.create({...input,creation_key:'race'},clock)
  await Promise.all([contender(fire),contender('inbox.timers.cancel('+JSON.stringify(race.id)+')')])
  const winner=inbox.timers.get(race.id)
  assert.equal(inbox.list().filter(e=>e.subject===race.id).length,winner.status==='cancelled'?0:1)
  console.log(JSON.stringify({scannerCounts:counts,raceOutcome:winner.status,rollback:'scheduled',harnessRuns:inbox.runs().length}))
})

test('CLI and Gateway register timed input, survive downtime and isolate accounts', {timeout:60000},async t=>{
  const home=await directory(t)
  const env={...process.env,DSH_HOME:home,DSH_TELEMETRY_DISABLED:'1'}
  async function invoke(args,input) {
    const promise=exec(process.execPath,[cli,...args],{env})
    promise.child.stdin.end(input)
    return (await promise).stdout.trim()
  }
  const timers=async(args,body)=>JSON.parse(await invoke(['timers',...args],body && JSON.stringify(body)))
  await invoke(['account','set-password'],'timer-local-password\n')
  let gateway,local,proxy
  async function start() {
    gateway=spawn(process.execPath,[cli,'gateway','--port','0','--proxy','0'],{env,stdio:['ignore','pipe','inherit']})
    for await(const line of createInterface({input:gateway.stdout})) {
      if(line.startsWith('ds-dot gateway: ')) local=line.split(' ').at(-1)
      if(line.startsWith('ds-dot gateway proxy: ')) {proxy=line.split(' ').at(-1);return}
    }
    throw new Error('Gateway startup failed')
  }
  async function stop() {
    if (!gateway || gateway.exitCode!==null || gateway.signalCode!==null) return
    const exited=once(gateway,'exit');gateway.kill('SIGKILL');await exited
  }
  t.after(stop)
  async function login() {
    const grant=await invoke(['gateway','login'])
    return (await (await fetch(local+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+grant}})).json()).access_token
  }
  await start()
  const token=await login()
  const remote=(await (await fetch(proxy+'/api/v1/login/password',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'timer-local-password'})})).json()).access_token
  const get=(path,key=token,base=local)=>fetch(base+path,{headers:{authorization:'Bearer '+key}})
  const path='/api/v1/timers'
  assert.equal((await fetch(local+path)).status,401)
  assert.equal((await fetch(local+path,{method:'POST'})).status,405)
  const live=await timers(['create'],{instruction:'在线触发',after:2,creation_key:'live'})
  const cancelled=await timers(['create'],{instruction:'取消这项',after:2,creation_key:'cancel'})
  assert.equal((await timers(['cancel',cancelled.id])).status,'cancelled')
  const read=id=>get(path+'/'+id).then(r=>r.json())
  async function waitFired(id) {
    for(let i=0;i<100;i++) {const row=await read(id);if(row.status==='fired') return row; await delay(100)}
    assert.fail('Timer did not fire')
  }
  assert.equal((await read(live.id)).status,'scheduled')
  await waitFired(live.id)
  await stop()
  const at=new Date(Date.now()+1800).toISOString()
  const missed=await timers(['create'],{instruction:'停机期间到期',creation_key:'offline',at})
  await delay(Math.max(0,Date.parse(at)-Date.now()+50))
  assert.equal((await timers(['get',missed.id])).status,'scheduled')
  await start()
  const fired=await waitFired(missed.id)
  assert.deepEqual(await (await get(path+'/'+missed.id,remote,proxy)).json(),fired)
  assert.deepEqual(await (await get(path+'?after='+cancelled.sequence+'&limit=1')).json(),[fired])
  assert.equal((await get(path+'?limit=0')).status,400)
  const event=await (await get('/api/v1/inbox/events/'+fired.fired_event_id)).json()
  assert.equal(event.type,'timer.fired')
  assert.equal(event.subject,missed.id)
  assert.equal(event.occurred_at,at)
  assert.equal(event.source_id,'ds-dot.timers')
  const fake=await fetch(local+'/api/v1/inbox/events',{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({source_id:event.source_id,source_event_id:'fake',type:'timer.fired',payload:{}})})
  assert.equal(fake.status,400)
  await stop();await start()
  const events=await (await get('/api/v1/inbox/events')).json()
  assert.deepEqual(events.map(e=>e.subject),[live.id,missed.id])
  assert.equal((await read(missed.id)).fired_event_id,event.id)
  assert.equal((await read(cancelled.id)).fired_event_id,null)
  const progress=await (await get('/api/v1/inbox/events/'+event.id+'/progress')).json()
  assert.equal(progress.event_id,event.id)
  assert.equal(progress.dispatch.dispatch_mode,'batch')
  using db=new DatabaseSync(join(home,'identity/identity.sqlite3'))
  db.exec("INSERT INTO accounts(id,username,display_name,status) VALUES('other','other','Other','active'); UPDATE instance SET admin_id='other'")
  const other=await login()
  assert.equal((await get(path+'/'+live.id,other)).status,404)
  assert.deepEqual(await (await get(path,other)).json(),[])
  await assert.rejects(timers(['cancel',live.id]),/Timer not found/)
  console.log(JSON.stringify({missed:missed.id,due_at:at,fired_at:fired.fired_at,event:event.id,progress,afterSecondRestart:events.length,otherAccount:404}))
})
