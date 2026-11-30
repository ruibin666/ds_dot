import { restoreV5Schema } from './inbox-v5-fixture.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile,spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdtemp,appendFile,rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename,join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { startMockLlmServer } from '@deepseek-ai/dsh-llm-mock-server'
import { EventInbox } from '../lib/event-inbox.js'
import { initializeProductState } from '../lib/product-home.js'
import { readConversationHistory } from '../lib/conversation-history.js'

const cli=fileURLToPath(new URL('../bin/ds-dot',import.meta.url))
test('atomic split reply, terminal replay, independent readers and silent CLI', {timeout:90000}, async t=>{
  const home=await mkdtemp(join(tmpdir(),'dot-outbox-'))
  const texts=['第一条','第二条','第三条']
  const mock=messages=>startMockLlmServer({sequence:['tool_call_success','success'],repeatLast:true,
    toolName:'compose_reply',toolArguments:JSON.stringify({messages}),successText:'terminal fallback'})
  const model=await mock(texts),quiet=await mock([])
  const env={...process.env,DSH_HOME:home,DEEPSEEK_BASE_URL:model.baseURL,DEEPSEEK_API_KEY:'local-test',DSH_TELEMETRY_DISABLED:'1'}
  const command=(args,extra={})=>promisify(execFile)(process.execPath,[cli,...args],{env:{...env,...extra}})
  const owner=await initializeProductState(home)
  await appendFile(join(home,'cordis.patch.yml'),'\n- id: session-title-llm\n  disabled: true\n')
  using db=new DatabaseSync(join(owner.accountDirectory,'inbox/inbox.sqlite3'),{timeout:5000})
  let server,base
  async function stop() {
    if (server && server.exitCode===null && server.signalCode===null) {
      const closed=once(server,'exit');server.kill();await closed
    }
  }
  t.after(async()=>{await stop(); await Promise.all([model.close(),quiet.close()]);await rm(home,{recursive:true,force:true})})
  async function start() {
    server=spawn(process.execPath,[cli,'gateway','--port','0'],{env,stdio:['ignore','pipe','ignore']})
    for await(const line of createInterface({input:server.stdout})) if(line.startsWith('ds-dot gateway: ')){base=line.split(' ').at(-1);return}
    throw Error('Gateway startup failed')
  }
  await start()
  const grant=(await command(['gateway','login'])).stdout.trim()
  const token=(await (await fetch(base+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+grant}})).json()).access_token
  const headers={authorization:'Bearer '+token,'content-type':'application/json','x-ds-dot-format':'grouped'}
  const chat='/api/v1/chat/messages',receipt='/api/v1/chat/submissions/split'
  const get=async path=>(await fetch(base+path,{headers})).json()
  const origin=(await get(chat)).resume_cursor
  // Fail after the first INSERT, after the terminal snapshot was persisted.
  db.exec("CREATE TRIGGER abort_split BEFORE INSERT ON outbox_items WHEN NEW.position=1 BEGIN SELECT RAISE(ABORT,'injected'); END")
  const send=()=>fetch(base+chat,{method:'POST',headers:{...headers,prefer:'respond-async'},body:JSON.stringify({text:'分三条发',client_message_id:'split'})})
  await stop()
  using inbox=new EventInbox(owner)
  inbox.acceptChat('split',{text:'分三条发',ids:[],tagged:true},0)
  inbox.acceptChat('second',{text:'保持顺序',ids:[],tagged:true},0)
  const ids=inbox.list().map(event=>event.id)
  assert.equal(inbox.receipt(ids[0]).status,'pending')
  await delay(510)
  inbox.claim()
  assert.equal(inbox.receipt(ids[0]).status,'claimed')
  await start()
  let terminal
  for(let i=0;i<160;i++){
    const log=await readConversationHistory(home,basename(owner.accountDirectory),basename(owner.botDirectory),true).catch(()=>null)
    terminal=log?.messages.find(m=>m.output)
    if (terminal) break
    await delay(100)
  }
  assert.deepEqual(terminal?.output.messages,texts)
  assert.equal(db.prepare('SELECT count(*) n FROM outbox_groups').get().n,0)
  const pending=await get(chat+'?after='+encodeURIComponent(origin))
  assert.deepEqual(pending.messages.map(m=>m.role),['user','user'])
  assert.equal(inbox.receipt(ids[0]).status,'running')
  assert.equal(inbox.receipt(ids[0]).output_decision,null)
  await stop()
  db.exec('DROP TRIGGER abort_split')
  await start()
  let result
  for(let i=0;i<120;i++) {
    result=await get(receipt)
    if(result.state==='completed') break
    await delay(100)
  }
  assert.equal(result.state,'completed')
  const group=result.result.output_group
  assert.deepEqual(group.items.map(item=>item.parts[0].text),texts)
  assert.deepEqual(result.assistant_message_ids,group.items.map(item=>item.message_id))
  const eventsPath='/api/v1/inbox/events'
  const reverse=await get('/api/v1/inbox/runs/'+group.run_id)
  assert.deepEqual(reverse.events.map(e=>e.id),ids)
  assert.equal(reverse.run.output_decision,'published')
  for (const id of ids) {
    const progress=await get(eventsPath+'/'+id+'/progress')
    assert.deepEqual(progress,JSON.parse((await command(['inbox','progress',id])).stdout))
    assert.deepEqual(progress.event_ids,ids)
    assert.deepEqual(progress.message_ids,group.items.map(item=>item.message_id))
    assert.equal(progress.group_id,group.group_id)
    assert.equal(progress.output_decision,'published')
    assert.ok(Number.isInteger(progress.queue_ms) && Number.isInteger(progress.execution_ms))
  }
  const page=await get(eventsPath+'?include=receipt&limit=1&after=1')
  assert.deepEqual(page,JSON.parse((await command(['inbox','list','1','1','--receipt'])).stdout))
  assert.equal(page[0].receipt.group_id,group.group_id)
  assert.equal((await get(eventsPath))[0].receipt,undefined)
  const after=await get(chat+'?limit=1&after='+encodeURIComponent(pending.resume_cursor))
  assert.deepEqual(after.messages[0].output_group,group)
  assert.deepEqual((await (await send()).json()).output_group,group)
  assert.deepEqual((await get(chat)).messages.at(-1).output_group,group)
  assert.equal((await get(chat+'?after='+encodeURIComponent(after.resume_cursor))).messages.length,0)
  await stop()
  await start()
  assert.deepEqual((await get(receipt)).assistant_message_ids,result.assistant_message_ids)
  const legacy=await (await fetch(base+chat,{headers:{authorization:headers.authorization}})).json()
  assert.equal(legacy.messages.at(-1).text,texts.join('\n\n'))
  assert.equal(legacy.messages.at(-1).message_id,result.assistant_message_ids[0])
  assert.equal((await fetch(base+chat+'?after='+encodeURIComponent(legacy.resume_cursor),{headers})).status,400)
  assert.deepEqual(JSON.parse((await command(['inbox','run',group.run_id])).stdout).output_group,group)
  assert.deepEqual(JSON.parse((await command(['outbox','list'])).stdout),[group])
  assert.equal(JSON.parse((await command(['outbox','run',group.run_id])).stdout).status,'completed')
  assert.equal(model.requests.filter(req=>req.path==='/v1/messages').length,2)
  await stop()
  const silent=await command(['headless','--json','安静结束'],{DEEPSEEK_BASE_URL:quiet.baseURL})
  const final=JSON.parse(silent.stdout.trim().split('\n').at(-1))
  assert.equal(final.output_group,null)
  assert.equal(db.prepare('SELECT count(*) n FROM outbox_items').get().n,3)
  await start()
  assert.deepEqual((await get(chat+'?after='+encodeURIComponent(after.resume_cursor))).messages.map(m=>m.role),['user'])
  const silentPage=await get(eventsPath+'?include=receipt&after=2')
  assert.equal(silentPage[0].receipt.output_decision,'silent')
  const rejected=await startMockLlmServer({sequence:['auth_error'],repeatLast:true})
  try {
    await assert.rejects(command(['headless','--json','认证拒绝'],{DEEPSEEK_BASE_URL:rejected.baseURL}))
    const [failed]=await get(eventsPath+'?include=receipt&after=3')
    assert.equal(failed.receipt.status,'failed')
    assert.equal(failed.receipt.output_decision,null)
    assert.equal(failed.receipt.error_code,'provider_auth_rejected')
  } finally { await rejected.close() }
  console.log(JSON.stringify({receipt:inbox.receipt(ids[0]),run:group.run_id,group:group.group_id,items:result.assistant_message_ids,recovered:true,silent:final.output_group}))
})

test('attachment-only publication, duplicate evidence and Bot isolation',async t=>{
  const home=await mkdtemp(join(tmpdir(),'dot-outbox-store-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const owner=await initializeProductState(home)
  using inbox=new EventInbox(owner)
  using raw=new DatabaseSync(join(owner.accountDirectory,'inbox/inbox.sqlite3'))
  assert.equal(raw.prepare('PRAGMA user_version').get().user_version,1)
  inbox.acceptChat('file',{text:'file',ids:[],tagged:true},0,'gateway')
  const run=inbox.claim()
  inbox.start(run);inbox.bind(run,'session_1')
  const file={attachment_id:'a'.repeat(64),sha256:'a'.repeat(64),name:'note',size:1,media_type:'text/plain'}
  const result={session_id:'session_1',text:'',attachments:[file]}, decision={version:1,messages:['']}
  const group=inbox.publish(run,result,decision,7)
  assert.deepEqual(group.items[0].parts,[{type:'attachment',attachment:file}])
  assert.deepEqual(inbox.publish(run,result,decision,7),group)
  assert.throws(()=>inbox.publish(run,result,decision,8),/Conflicting/)
  using other=new EventInbox({...owner,botDirectory:join(owner.accountDirectory,'bots','other')})
  assert.deepEqual(other.outputs(),[])
  assert.equal(other.group(run),null)
  assert.deepEqual(inbox.outputs(group.sequence),[])
  const fileEvent=inbox.chatEvent('file').id
  assert.equal(inbox.receipt(fileEvent).output_decision,'published')
  assert.throws(()=>other.receipt(fileEvent),/not found/i)
  inbox.acceptChat('old',{text:'old',ids:[],tagged:true},0,'gateway')
  const old=inbox.claim()
  inbox.start(old)
  inbox.finish(old,'completed',{session_id:'session_1',text:''},null)
  assert.equal(inbox.receipt(fileEvent).output_decision,'published')
  assert.equal(inbox.receipt(inbox.chatEvent('old').id).output_decision,'unknown')
})
