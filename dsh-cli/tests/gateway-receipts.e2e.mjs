import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import { appendFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startMockWithOutbox } from './mock-with-outbox.mjs'

const cli = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))
const chat = '/api/v1/chat/messages'
const receiptPath = '/api/v1/chat/submissions/'
test('receipts recover a lost HTTP response and distinguish an interrupted worker', {timeout:90000}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dot-receipts-'))
  const model = await startMockWithOutbox({sequence:['slow_success'],repeatLast:true,successText:'回执验证完成。',chunkSize:1,chunkDelayMs:450},'回执验证完成。')
  const modelCalls = () => model.requests.filter(r => r.path === '/v1/messages').length
  const env = {...process.env, DSH_HOME:home, DEEPSEEK_API_KEY:'local-test', DEEPSEEK_BASE_URL:model.baseURL, DSH_TELEMETRY_DISABLED:'1'}
  let gateway, local, proxy
  async function stop() {
    if (!gateway || gateway.exitCode !== null || gateway.signalCode !== null) return
    const exited = once(gateway,'exit')
    gateway.kill('SIGKILL')
    await exited
  }
  t.after(async () => { await stop(); await model.close(); await rm(home,{force:true,recursive:true}) })
  async function start() {
    gateway = spawn(process.execPath,[cli,'gateway','--port','0','--proxy','0'],{env,stdio:['ignore','pipe','inherit']})
    for await (const line of createInterface({input:gateway.stdout})) {
      if (line.startsWith('ds-dot gateway: ')) local = line.split(' ').at(-1)
      if (line.startsWith('ds-dot gateway proxy: ')) { proxy = line.split(' ').at(-1); return }
    }
    throw new Error('Gateway failed to start')
  }
  const password = 'receipt-password-local'
  const setter = spawn(process.execPath,[cli,'account','set-password'],{env})
  const exited = once(setter,'exit')
  setter.stdin.end(password+'\n')
  assert.equal((await exited)[0],0)
  // Count only conversation inference; the default profile also generates a title.
  await appendFile(join(home, 'cordis.patch.yml'), '\n- id: session-title-llm\n  disabled: true\n')
  await start()
  async function localToken() {
    const {stdout} = await promisify(execFile)(process.execPath,[cli,'gateway','login'],{env})
    return (await (await fetch(local+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+stdout.trim()}})).json()).access_token
  }
  const token = await localToken()
  const remote = (await (await fetch(proxy+'/api/v1/login/password',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({username:'admin',password})})).json()).access_token
  async function get(path, auth=remote, origin=proxy) {
    const response=await fetch(origin+path,{headers:{authorization:'Bearer '+auth}})
    return {status:response.status,body:await response.json()}
  }
  function send(id,text,signal) {
    return fetch(local+chat,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({client_message_id:id,text}),signal})
  }
  async function waitFor(check) {
    for (let i=0;i<200;i++) { const result=await check(); if (result) return result; await delay(50) }
    throw new Error('condition did not settle')
  }
  assert.equal((await get(receiptPath+'missing')).status,404)
  assert.equal((await get(receiptPath+'lost',token)).status,401)
  using db=new DatabaseSync(join(home,'identity','identity.sqlite3'))
  // Force the precise gap between durable turn/end and recording the synchronous response.
  using runs=new DatabaseSync(join(home,'accounts/default/inbox/inbox.sqlite3'),{timeout:5000})
  runs.exec("CREATE TRIGGER skip_cached_result AFTER UPDATE OF result ON runs WHEN NEW.status='completed' AND NEW.result IS NOT NULL BEGIN UPDATE runs SET result=NULL WHERE id=NEW.id; END")
  const cancel = new AbortController()
  const lost = send('lost','同一段文字',cancel.signal).catch(e => e.name)
  const processing=await waitFor(async () => {
    const r=await get(receiptPath+'lost')
    return r.body.state==='processing' && r.body
  })
  cancel.abort()
  assert.equal(await lost,'AbortError')
  const logged=await waitFor(async () => {
    const {body}=await get(chat)
    return body.messages.find(m=>m.role==='assistant' && m.client_message_id==='lost')
  })
  await stop()
  assert.equal(runs.prepare("SELECT result FROM runs ORDER BY rowid LIMIT 1").get().result,null)
  runs.exec('DROP TRIGGER skip_cached_result')
  await start()
  const {body:found,status}=await get(receiptPath+'lost')
  assert.equal(status,200)
  assert.equal(found.state,'completed')
  assert.equal(found.assistant_message_id,logged.message_id)
  assert.equal(found.user_message_id,processing.user_message_id)
  assert.equal(found.result.text,logged.text)
  await waitFor(()=>runs.prepare("SELECT result FROM runs ORDER BY rowid LIMIT 1").get().result===JSON.stringify(found.result))
  assert.deepEqual(await (await send('lost','同一段文字')).json(),found.result)
  assert.equal((await send('lost','其他正文')).status,409)
  assert.equal(modelCalls(),1)
  async function enqueue(id,text,origin=local,auth=token) {
    return fetch(origin+chat,{method:'POST',headers:{authorization:'Bearer '+auth,'content-type':'application/json',prefer:'respond-async'},
      body:JSON.stringify({client_message_id:id,text})})
  }
  assert.equal((await enqueue(undefined,'需要请求编号')).status,400)
  const first=await enqueue('first','第一条')
  assert.equal(first.status,202)
  assert.equal(first.headers.get('location'),receiptPath+'first')
  assert.equal(first.headers.get('preference-applied'),'respond-async')
  const firstTicket=await first.json()
  await waitFor(async () => (await get(receiptPath+'first')).body.state==='processing')
  const middle=promisify(execFile)(process.execPath,[cli,'headless','--json','中间的 CLI 消息'],{env})
  const middleRow=await waitFor(() => runs.prepare("SELECT sequence FROM events WHERE json_type(payload,'$.cli') = 'object'").get())
  const last=await enqueue('last','第三条',proxy,remote)
  assert.equal(last.status,202)
  const lastTicket=await last.json()
  assert.equal(middleRow.sequence,firstTicket.sequence+1)
  assert.equal(lastTicket.sequence,middleRow.sequence+1)
  assert.equal((await get(receiptPath+'last')).body.state,'queued')
  assert.deepEqual(await (await enqueue('last','第三条')).json(),lastTicket)
  assert.equal((await enqueue('last','修改正文')).status,409)
  assert.match((await middle).stdout,/回执验证完成/)
  await waitFor(async () => (await get(receiptPath+'last')).body.state==='completed')
  const users=(await get(chat)).body.messages.filter(m=>m.role==='user').map(m=>m.text)
  assert.deepEqual(users.slice(-3),['第一条','中间的 CLI 消息','第三条'])
  assert.equal(modelCalls(),4)
  const interrupted = send('interrupted','同一段文字').catch(()=>null)
  await waitFor(async () => modelCalls()===5 && (await get(receiptPath+'interrupted')).body.state==='processing')
  const pending=await enqueue('pending','重启后继续')
  assert.equal(pending.status,202)
  const pendingTicket=await pending.json()
  assert.equal((await get(receiptPath+'pending')).body.state,'queued')
  await stop()
  await interrupted
  await start()
  const {body:unknown}=await get(receiptPath+'interrupted')
  assert.equal(unknown.state,'unconfirmed')
  assert.ok(unknown.sequence>found.sequence)
  assert.equal(unknown.assistant_message_id,null)
  assert.equal((await send('interrupted','同一段文字')).status,409)
  const resumed=await waitFor(async () => {
    const {body}=await get(receiptPath+'pending')
    return body.state==='completed' && body
  })
  assert.equal(resumed.sequence,pendingTicket.sequence)
  assert.equal(modelCalls(),6)
  console.log(JSON.stringify({firstTicket,cliSequence:middleRow.sequence,lastTicket,history:users.slice(-3),pendingTicket,resumed:resumed.state}))
  db.exec("INSERT INTO accounts(id,username,display_name,status) VALUES('other','other','Other','active'); UPDATE instance SET admin_id='other'")
  assert.equal((await get(receiptPath+'lost',await localToken(),local)).status,404)
  console.log(JSON.stringify({processing, recovered:found, interrupted:unknown, modelCalls:modelCalls()}))
})
