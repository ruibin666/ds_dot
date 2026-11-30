import { productWorkers } from '../lib/product-workers.js'
import { restoreV5Schema } from './inbox-v5-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn,execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { appendFile,mkdtemp,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { startMockWithOutbox } from './mock-with-outbox.mjs'
import { initializeProductState } from '../lib/product-home.js'
import { EventInbox } from '../lib/event-inbox.js'

const cli=fileURLToPath(new URL('../bin/ds-dot',import.meta.url))
const exec=promisify(execFile)
async function until(check) {
  for(let i=0;i<300;i++) {
    const value=await check()
    if(value) return value
    await delay(100)
  }
  assert.fail('Timed out waiting for durable result')
}

test('concurrent claim, frozen membership, restart and immediate Gateway replies across both listeners', {timeout:90000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),'dot-batch-'))
  const model=await startMockWithOutbox({sequence:['slow_success'],repeatLast:true,successText:'批次完成。',chunkSize:1,chunkDelayMs:180})
  const env={...process.env,DSH_HOME:home,DEEPSEEK_API_KEY:'local-test',DEEPSEEK_BASE_URL:model.baseURL,DSH_TELEMETRY_DISABLED:'1'}
  let gateway
  t.after(async()=>{
    if(gateway && gateway.exitCode===null && gateway.signalCode===null) {
      const exited=once(gateway,'exit');gateway.kill();await exited
    }
    await model.close()
    await rm(home,{recursive:true,force:true})
  })
  const owner=await initializeProductState(home)
  await appendFile(join(home,'cordis.patch.yml'),'\n- id: session-title-llm\n  disabled: true\n')
  const setter=spawn(process.execPath,[cli,'account','set-password'],{env})
  const exited=once(setter,'exit');setter.stdin.end('test-batch-password\n')
  assert.equal((await exited)[0],0)
  using inbox=new EventInbox(owner)
  inbox.registerSource({id:'fixture',kind:'local',display_name:'fixture'})
  const put=(key,type='local.message')=>inbox.append({source_id:'fixture',source_event_id:key,type,payload:{text:key}})
  const external=put('mail','email.received'), one=put('one'),two=put('two')
  const source=new URL('../lib/event-inbox.js',import.meta.url).href
  const script='import {EventInbox} from '+JSON.stringify(source)+'; using inbox=new EventInbox(JSON.parse(process.argv[1])); console.log(inbox.claim())'
  await delay(510)
  const [a,b]=await Promise.all([1,2].map(()=>exec(process.execPath,['--input-type=module','-e',script,JSON.stringify(owner)])))
  const first=a.stdout.trim()
  assert.equal(first,b.stdout.trim())
  assert.deepEqual(inbox.run(first).events.map(e=>e.id),[one.id,two.id])
  const third=put('three')
  assert.equal(inbox.progress(third.id),undefined)
  gateway=spawn(process.execPath,[cli,'gateway','--port','0','--proxy','0'],{env,stdio:['ignore','pipe','inherit']})
  let local,proxy
  for await(const line of createInterface({input:gateway.stdout})) {
    if(line.startsWith('ds-dot gateway: ')) local=line.split(' ').at(-1)
    if(line.startsWith('ds-dot gateway proxy: ')){proxy=line.split(' ').at(-1);break}
  }
  const grant=(await exec(process.execPath,[cli,'gateway','login'],{env})).stdout.trim()
  const token=(await (await fetch(local+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+grant}})).json()).access_token
  const remote=(await (await fetch(proxy+'/api/v1/login/password',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password:'test-batch-password'})})).json()).access_token
  const auth={authorization:'Bearer '+token}
  const get=async path=>(await fetch(local+path,{headers:auth})).json()
  const uploaded=await fetch(local+'/api/v1/attachments',{method:'POST',headers:{...auth,'content-type':'text/plain','x-filename':'note.txt'},body:'batch-file-content'})
  assert.equal(uploaded.status,201)
  const file=await uploaded.json()
  async function send(base,key,body) {
    const res=await fetch(base+'/api/v1/chat/messages',{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json',prefer:'respond-async'},body:JSON.stringify(body)})
    assert.equal(res.status,202)
    return res.json()
  }
  const tickets=[await send(local,token,{text:'第一段',client_message_id:'m1'}),await send(proxy,remote,{text:'第二段',client_message_id:'m2',attachment_ids:[file.attachment_id]})]
  const completed=id=>until(async()=>{const row=await get('/api/v1/chat/submissions/'+id);return row.state==='completed' && row})
  const [m1,m2]=await Promise.all([completed('m1'),completed('m2')])
  assert.notEqual(m1.run_id,m2.run_id)
  assert.notEqual(m1.assistant_message_id,m2.assistant_message_id)
  assert.notEqual(m1.user_message_id,m2.user_message_id)
  assert.equal(m1.session_id,m2.session_id)
  const history=await get('/api/v1/chat/messages')
  const groupedHistory=async(base,key)=>(await (await fetch(base+'/api/v1/chat/messages',{headers:{
    authorization:'Bearer '+key,'x-ds-dot-format':'grouped'
  }})).json()).messages.find(m=>m.run_id===m1.run_id && m.role==='assistant').output_group
  const [localGroup,proxyGroup]=await Promise.all([groupedHistory(local,token),groupedHistory(proxy,remote)])
  assert.deepEqual(localGroup,proxyGroup)
  assert.equal(localGroup.items[0].message_id,m1.assistant_message_id)
  const batch=history.messages.filter(m=>m.run_id===m1.run_id)
  assert.deepEqual(batch.map(m=>m.role),['user','assistant'])
  assert.deepEqual(history.messages.find(m=>m.run_id===m2.run_id && m.role==='user').attachments,[file])
  const calls=model.requests.filter(r=>r.path==='/v1/messages')
  assert.equal(calls.length,4)
  assert.match(JSON.stringify(calls.at(-1).body.messages),/第一段[\s\S]*第二段[\s\S]*note\.txt/)
  const result=await get('/api/v1/inbox/runs/'+first)
  assert.equal(result.run.status,'completed')
  assert.equal(result.run.session_id,m1.session_id)
  assert.notEqual(inbox.progress(third.id).id,first)
  const cliRun=await exec(process.execPath,[cli,'inbox','run',first],{env})
  assert.deepEqual(JSON.parse(cliRun.stdout),result)
  const progress=await get('/api/v1/inbox/events/'+external.id+'/progress')
  assert.equal(progress.status,'pending')
  assert.equal((await fetch(local+'/api/v1/inbox/runs')).status,401)
  using db=new DatabaseSync(join(home,'identity/identity.sqlite3'))
  db.exec("INSERT INTO accounts(id,username,display_name,status) VALUES('other','other','Other','active'); UPDATE instance SET admin_id='other'")
  const otherGrant=(await exec(process.execPath,[cli,'gateway','login'],{env})).stdout.trim()
  const other=(await (await fetch(local+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+otherGrant}})).json()).access_token
  for (const path of ['/api/v1/inbox/runs/'+first,'/api/v1/inbox/events/'+one.id+'/progress']) {
    assert.equal((await fetch(local+path,{headers:{authorization:'Bearer '+other}})).status,404)
  }
  console.log(JSON.stringify({firstRun:first,firstSequences:result.events.map(e=>e.sequence),lateRun:inbox.progress(third.id).id,tickets,chatRun:m1.run_id,session:m1.session_id,assistant:m1.assistant_message_id,modelCalls:calls.length}))
})

test('a live worker keeps exclusive execution after the scheduler that launched it disappears',async t=>{
  const home=await mkdtemp(join(tmpdir(),'dot-orphan-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const owner=await initializeProductState(home)
  using inbox=new EventInbox(owner)
  inbox.registerSource({id:'local',kind:'local',display_name:'local'})
  const first=inbox.append({source_id:'local',source_event_id:'1',type:'local.message',payload:{text:'first'}},'gateway')
  const id=inbox.claim()
  const queueModule=new URL('../../gateway/lib/queue.js',import.meta.url).href
  const workerScript=`import {executionLock} from ${JSON.stringify(queueModule)};
    import {EventInbox} from ${JSON.stringify(new URL('../lib/event-inbox.js',import.meta.url).href)};
    const owner=JSON.parse(process.argv[1]);using lock=executionLock(owner.botDirectory);
    using inbox=new EventInbox(owner);if(!lock || !inbox.start(process.argv[2]))process.exit(2);
    console.log('running');await new Promise(()=>{setInterval(()=>{},60000)})`
  const child=spawn(process.execPath,['--input-type=module','-e',workerScript,JSON.stringify(owner),id],{stdio:['ignore','pipe','inherit']})
  t.after(()=>child.kill('SIGKILL'))
  for await(const line of createInterface({input:child.stdout})) {assert.equal(line,'running');break}
  const {BotQueue}=await import(queueModule)
  const bot=first.bot_id
  const replacement=new BotQueue(home,productWorkers)
  await replacement.drain(bot)
  assert.equal(inbox.progress(first.id).status,'running')
  const stopped=once(child,'exit');child.kill('SIGKILL');await stopped
  await replacement.drain(bot)
  assert.equal(inbox.receipt(first.id).status,'unconfirmed')
  assert.equal(inbox.receipt(first.id).output_decision,null)
  assert.equal(inbox.claim(),undefined)
})
