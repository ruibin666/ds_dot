import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {fileURLToPath} from 'node:url'
const cli=fileURLToPath(new URL('../bin/ds-dot',import.meta.url))

test('account inbox accepts distinct events, deduplicates concurrent retries and resumes by sequence',async t=>{
  const home=await mkdtemp(join(tmpdir(),'dot-inbox-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  function run(args,body) {
    return new Promise((resolve,reject)=>{
      const child=spawn(process.execPath,[cli,'inbox',...args],{env:{...process.env,DSH_HOME:home}})
      let stdout='',stderr=''
      child.stdout.on('data',data=>stdout+=data)
      child.stderr.on('data',data=>stderr+=data)
      child.on('error',reject)
      child.on('close',code=>code===0?resolve(JSON.parse(stdout)):reject(new Error(stderr)))
      child.stdin.end(body?JSON.stringify(body):undefined)
    })
  }
  const examples=[['chat','chat.message'],['work-mail','email.received'],['repo','resource.changed'],['clock','timer.fired'],['calendar','calendar.reminder_due']]
  await Promise.all(examples.map(([id])=>run(['add-source'],{id,kind:id,display_name:id})))
  const event={source_id:'work-mail',source_event_id:'m1',type:'email.received',payload:{a:1,b:2}}
  const [one,two]=await Promise.all([run(['put'],event),run(['put'],{...event,payload:{b:2,a:1}})])
  assert.deepEqual(one,two)
  await assert.rejects(run(['put'],{...event,payload:{a:3}}),/conflict/)
  await assert.rejects(run(['put'],{...event,source_id:'missing'}),/FOREIGN KEY/)
  await Promise.all(examples.map(([source_id,type])=>run(['put'],{source_id,type,source_event_id:'second',payload:{},subject:'example'})))
  const page=await run(['list','1','5'])
  assert.deepEqual(page.map(e=>e.sequence),[2,3,4,5,6])
  assert.deepEqual(await run(['get',one.id]),one)
  using db=new DatabaseSync(join(home,'identity','identity.sqlite3'))
  db.exec("INSERT INTO accounts(id,username,display_name,status) VALUES('other','other','Other','active'); UPDATE instance SET admin_id='other'")
  assert.deepEqual(await run(['list']),[])
  await assert.rejects(run(['get',one.id]),/not found/)
  console.log(JSON.stringify({first:one.id,sequences:page.map(e=>e.sequence),types:page.map(e=>e.type),secondAccount:[]}))
})

test('storage API and CLI share receipts and versioned local events',async t=>{
  const {EventInbox}=await import('../lib/event-inbox.js')
  const {initializeProductState}=await import('../lib/product-home.js')
  const {execFileSync}=await import('node:child_process')
  const home=await mkdtemp(join(tmpdir(),'dot-inbox-contract-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const owner=await initializeProductState(home)
  using inbox=new EventInbox(owner)
  inbox.registerSource({id:'local',kind:'test',display_name:'Local fixture'})
  const input={source_id:'local',source_event_id:'one',subject:'item',type:'fixture.changed',schema_version:2,payload:{item:'a',revision:1}}
  const first=inbox.append(input)
  const retry=JSON.parse(execFileSync(process.execPath,[cli,'inbox','put'],{
    env:{...process.env,DSH_HOME:home},input:JSON.stringify({...input,payload:{revision:1,item:'a'}}),encoding:'utf8'
  }))
  assert.deepEqual(retry,first)
  assert.throws(()=>inbox.append({...input,schema_version:3}),/conflict/)
  assert.throws(()=>inbox.append({...input,payload:{revision:undefined}}),/JSON/)
  const next=inbox.append({...input,source_event_id:'two',payload:{item:'a',revision:2}})
  assert.deepEqual(inbox.list(first.sequence),[next])
  assert.deepEqual(inbox.get(first.id),first)
})
