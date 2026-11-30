import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { startMockWithOutbox } from './mock-with-outbox.mjs'

const cli = fileURLToPath(new URL('../bin/ds-dot', import.meta.url))
const chat = '/api/v1/chat/messages'
const uploads = '/api/v1/attachments'
test('Gateway file and image admission, model use, replay, download and isolation', {timeout: 100000}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'ds-dot-attachments-'))
  const bytes = Buffer.from('ATTACHMENT-CONTENT-73')
  const hash = createHash('sha256').update(bytes).digest('hex')
  const name = '笔记.txt'
  const saved = join(home,'accounts/default/attachments/v1/files',hash.slice(0,2),hash,name)
  const model = await startMockWithOutbox({ sequence: ['tool_call_success','success'], repeatLast:true,
    toolName:'read', toolArguments:JSON.stringify({file_path:saved}), successText:'附件已读取。' })
  const env = { ...process.env, DSH_HOME:home, DEEPSEEK_BASE_URL:model.baseURL, DEEPSEEK_API_KEY:'local-test-key', DSH_TELEMETRY_DISABLED:'1' }
  let server, local, proxy
  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode !== null) return
    const exited = once(server,'exit'); server.kill(); await exited
  }
  t.after(async () => { await stop(); await model.close(); await rm(home,{recursive:true,force:true}) })
  const setter = spawn(process.execPath,[cli,'account','set-password'],{env})
  const finished = once(setter,'exit')
  setter.stdin.end('attachment-test-password\n')
  assert.equal((await finished)[0],0)
  async function start() {
    server = spawn(process.execPath,[cli,'gateway','--port','0','--proxy','0'],{env,stdio:['ignore','pipe','inherit']})
    for await (const line of createInterface({input:server.stdout})) {
      if (line.startsWith('ds-dot gateway: ')) local=line.split(' ').at(-1)
      if (line.startsWith('ds-dot gateway proxy: ')) { proxy=line.split(' ').at(-1); return }
    }
    throw new Error('Gateway startup failed')
  }
  await start()
  async function request(base,path,status,token,options={}) {
    const r = await fetch(base+path,{...options,headers:{...(token ? {authorization:'Bearer '+token}:{}),...options.headers}})
    assert.equal(r.status,status, r.status === status ? undefined : await r.text())
    assert.ok(r.headers.get('x-request-id'))
    return r
  }
  const json = body => ({method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(body)})
  async function token() {
    const grant=(await promisify(execFile)(process.execPath,[cli,'gateway','login'],{env})).stdout.trim()
    return (await (await request(local,'/api/v1/login/local',200,grant,{method:'POST'})).json()).access_token
  }
  const user = await token()
  const remote = (await (await request(proxy,'/api/v1/login/password',200,null,json({username:'admin',password:'attachment-test-password'}))).json()).access_token
  const upload = (name,type,body) => ({method:'POST',headers:{'x-filename':encodeURIComponent(name),'content-type':type},body})
  const fileRequest = upload(name,'text/plain',bytes)
  await request(local,uploads,401,null,fileRequest)
  const file = await (await request(local,uploads,201,user,fileRequest)).json()
  assert.deepEqual(await (await request(proxy,uploads,201,remote,fileRequest)).json(),file)
  assert.equal(file.sha256,hash)
  await request(local,uploads,400,user,upload('../bad','text/plain',bytes))
  await request(local,uploads,400,user,upload('bad.png','image/png',bytes))
  await request(local,uploads,415,user,upload('x.svg','image/svg+xml',bytes))
  await request(local,uploads,413,user,upload('big','application/octet-stream',Buffer.alloc(8*1024*1024+1)))
  const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4x8AARAwQCgAfzgP5snPg0wAAAABJRU5ErkJggg==','base64')
  const picture=await (await request(proxy,uploads,201,remote,upload('pixel.png','image/png',png))).json()
  const empty=await (await request(local,chat,200,user)).json()
  assert.equal(empty.session_id,null)
  const submit={attachment_ids:[file.attachment_id],client_message_id:'first'}
  for (const invalid of [{}, {attachment_ids:[]}, {attachment_ids:Array(9).fill(file.attachment_id)},
    {attachment_ids:[file.attachment_id,file.attachment_id]}, {text:'hello',attachment_ids:['wrong']}]) {
    await request(local,chat,400,user,json(invalid))
  }
  const big = Buffer.alloc(8*1024*1024)
  const batch = []
  for (let i=0;i<6;i++) {
    const item = await (await request(local,uploads,201,user,upload('big-'+i,'application/octet-stream',big))).json()
    batch.push(item.attachment_id)
  }
  await request(local,chat,413,user,json({attachment_ids:batch}))
  const submitOnce = () => fetch(local+chat,{...json(submit),headers:{authorization:'Bearer '+user,'content-type':'application/json'}})
  const both = await Promise.all([submitOnce(),submitOnce()])
  assert.deepEqual(both.map(r=>r.status).sort(),[200,409])
  const first = await both.find(r=>r.status===200).json()
  assert.equal((await both.find(r=>r.status===409).json()).error.code,'result_unconfirmed')
  assert.ok(JSON.stringify(model.requests.at(-1).body.messages).includes(bytes.toString()), JSON.stringify(model.requests.at(-1).body.messages).slice(-3000))
  const mixed={text:'图和笔记',attachment_ids:[picture.attachment_id,file.attachment_id],client_message_id:'mixed'}
  const next=await (await request(proxy,chat,200,remote,json(mixed))).json()
  assert.equal(next.session_id,first.session_id)
  assert.ok(model.requests.at(-1).body.messages.some(m=>Array.isArray(m.content)&&m.content.some(b=>b.type==='image')))
  await stop(); await start()
  const calls=model.requests.length
  assert.deepEqual(await (await request(proxy,chat,200,remote,json(mixed))).json(),next)
  assert.equal(model.requests.length,calls)
  await request(local,chat,409,user,json({...mixed,text:'changed'}))
  const recent=await (await request(proxy,chat+'?limit=2',200,remote)).json()
  assert.deepEqual(recent.messages[0].attachments,[picture,file])
  const old=await (await request(local,chat+'?before='+recent.older_cursor,200,user)).json()
  assert.equal(old.messages[0].text,'')
  assert.deepEqual(old.messages[0].attachments,[file])
  const replay=await (await request(local,chat+'?after='+empty.resume_cursor,200,user)).json()
  assert.equal(replay.messages.length,4)
  for (const [meta,original] of [[file,bytes],[picture,png]]) {
    const r=await request(proxy,uploads+'/'+meta.attachment_id+'/content',200,remote)
    assert.deepEqual(Buffer.from(await r.arrayBuffer()),original)
  }
  using db=new DatabaseSync(join(home,'identity/identity.sqlite3'), { timeout: 5000 })
  db.exec("INSERT INTO accounts(id,username,display_name,status) VALUES ('other','other','Other','active'); UPDATE instance SET admin_id='other'")
  const other=await token()
  await request(local,uploads+'/'+file.attachment_id+'/content',404,other)
  await request(local,chat,404,other,json(submit))
  assert.equal((await (await request(local,chat,200,other)).json()).session_id,null)
  console.log(JSON.stringify({file:name, bytes:file.size, image:picture.media_type, history:replay.messages.length, session:first.session_id, retryModelCalls:model.requests.length-calls}))
})

test('assistant delivers an immutable workspace file through CLI, Gateway and recovered history', {timeout:60000}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dot-output-'))
  const name = '交付结果.txt'
  const content = '来自 Dot 的成品\n'
  const {appendFile,unlink,readFile,link,symlink,truncate,writeFile} = await import('node:fs/promises')
  const mock = (toolName, args, sequence=['tool_call_success','success']) => startMockWithOutbox({sequence, repeatLast:true,
    toolName, toolArguments:JSON.stringify(args), successText:'已完成。'})
  const writer = await mock('write',{file_path:name,content})
  const presenter = await mock('present',{files:[{path:name}]},['tool_call_success','success','tool_call_success','success'])
  const env = {...process.env, DSH_HOME:home, DEEPSEEK_API_KEY:'local-test', DEEPSEEK_BASE_URL:presenter.baseURL, DSH_TELEMETRY_DISABLED:'1'}
  const run = (args, extra={}) => promisify(execFile)(process.execPath,[cli,...args],{env:{...env,...extra}})
  let server, base
  async function stop() {
    if (!server || server.exitCode !== null || server.signalCode !== null) return
    const done=once(server,'exit'); server.kill(); await done
  }
  t.after(async () => {await stop(); await Promise.all([writer.close(),presenter.close()]); await rm(home,{recursive:true,force:true})})
  async function start() {
    server=spawn(process.execPath,[cli,'gateway','--port','0'],{env,stdio:['ignore','pipe','inherit']})
    for await (const line of createInterface({input:server.stdout})) {
      if (line.startsWith('ds-dot gateway: ')) {base=line.split(' ').at(-1); return}
    }
    throw new Error('Gateway startup failed')
  }
  await start()
  await appendFile(join(home,'cordis.patch.yml'),'\n- id: session-title-llm\n  disabled: true\n')
  async function login() {
    const grant=(await run(['gateway','login'])).stdout.trim()
    return (await (await fetch(base+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+grant}})).json()).access_token
  }
  const token=await login()
  const headers={authorization:'Bearer '+token,'content-type':'application/json'}
  const get=async path => (await fetch(base+path,{headers})).json()
  const origin=(await get(chat)).resume_cursor
  await run(['headless','--json','创建交付文件'],{DEEPSEEK_BASE_URL:writer.baseURL})
  const path=join(home,'accounts/default/workspaces/default-workspace',new Intl.DateTimeFormat('sv-SE').format(new Date()),name)
  assert.equal(await readFile(path,'utf8'),content)
  const post=()=>fetch(base+chat,{method:'POST',headers,body:JSON.stringify({text:'交付刚生成的文件',client_message_id:'output'})})
  const response=await post()
  const result=await response.json()
  assert.equal(response.status,200)
  assert.equal(result.attachments?.length,1,JSON.stringify({result,toolResult:presenter.requests.at(-1)?.body.messages.at(-1)}))
  const [file]=result.attachments
  assert.equal(file.name,name)
  assert.equal(file.sha256,createHash('sha256').update(content).digest('hex'))
  const cliModel=await mock('present',{files:[{path:name}]})
  try {
    const {stdout}=await run(['headless','--json','再交付一次'],{DEEPSEEK_BASE_URL:cliModel.baseURL})
    assert.deepEqual(JSON.parse(stdout.trim().split('\n').at(-1)).attachments,[file])
  } finally {await cliModel.close()}
  const accepted=await fetch(base+chat,{method:'POST',headers:{...headers,prefer:'respond-async'},
    body:JSON.stringify({text:'异步交付',client_message_id:'async-file'})})
  assert.equal(accepted.status,202)
  let receipt
  for (let i=0;i<100;i++) {
    receipt=await get(accepted.headers.get('location'))
    if (receipt.state==='completed') break
    await new Promise(resolve=>setTimeout(resolve,50))
  }
  assert.deepEqual(receipt.result?.attachments,[file])
  const {publishOutput}=await import('../lib/output-files.js')
  const output=filename=>publishOutput(home,'default',resolve(workspace,filename))
  const workspace=join(path,'..')
  const outside=join(home,'outside.txt')
  await writeFile(outside,'private')
  await symlink(outside,join(workspace,'symbolic'))
  await link(outside,join(workspace,'hard'))
  await writeFile(join(workspace,'large'),'')
  await truncate(join(workspace,'large'),8*1024*1024+1)
  for (const invalid of [outside,'symbolic','hard','.','large']) await assert.rejects(output(invalid))
  await unlink(path)
  await stop()
  using db=new DatabaseSync(join(home,'identity/identity.sqlite3'), { timeout: 5000 })
  using runs=new DatabaseSync(join(home,'accounts/default/inbox/inbox.sqlite3'))
  assert.equal(runs.prepare("UPDATE runs SET result=NULL WHERE id=(SELECT run_id FROM run_events JOIN events ON events.id=event_id WHERE source_event_id=?)").run('output').changes,1)
  await start()
  const replay=await get(chat+'?after='+origin)
  const assistant=replay.messages.find(m=>m.client_message_id==='output' && m.role==='assistant')
  assert.deepEqual(assistant.attachments,[file])
  assert.deepEqual((await get('/api/v1/chat/submissions/output')).result,result)
  assert.deepEqual(await (await post()).json(),result)
  const url=base+uploads+'/'+file.attachment_id+'/content'
  const download=await fetch(url,{headers})
  assert.equal(download.status,200)
  assert.equal(await download.text(),content)
  assert.equal((await fetch(url)).status,401)
  db.exec("INSERT INTO accounts(id,username,display_name,status) VALUES ('other','other','Other','active'); UPDATE instance SET admin_id='other'")
  assert.equal((await fetch(url,{headers:{authorization:'Bearer '+await login()}})).status,404)
  console.log(JSON.stringify({session:result.session_id,delivered:file,afterRestart:download.status,otherAccount:404}))
})
