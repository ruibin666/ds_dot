import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn,execFile} from 'node:child_process'
import {once} from 'node:events'
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises'
import {createServer} from 'node:http'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {setTimeout as delay} from 'node:timers/promises'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {initializeProductState} from '../lib/product-home.js'
import {EventInbox} from '../lib/event-inbox.js'
import {startMockWithOutbox} from './mock-with-outbox.mjs'

const cli=fileURLToPath(new URL('../bin/ds-dot',import.meta.url))

test('Gateway exposes a pending progress receipt and both transports can stop an unpublished response', {timeout:90000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'gateway-progress-'))
  const owner=await initializeProductState(root)
  const config=join(root,'cordis.patch.yml')
  await writeFile(config,(await readFile(config,'utf8')).replace('timeoutMs: 15000','timeoutMs: 5000'))
  const mock=await startMockWithOutbox({sequence:['success'],repeatLast:true,successText:'完成'})
  let gate, calls=0
  const proxy=createServer(async(req,res)=>{
    try {
      const chunks=[]
      for await(const chunk of req) chunks.push(chunk)
      const body=Buffer.concat(chunks)
      const tools=JSON.parse(body).tools
      calls++
      const quick=tools?.length===1 && tools[0].name==='send_message'
      if(quick && gate){
        gate.quickStarted.resolve()
        if(gate.kind==='late')await gate.allowQuick.promise
        if(gate.kind==='invalid'){
          res.writeHead(400,{'content-type':'application/json'})
          res.end(JSON.stringify({error:{message:'injected fast-lane error'}}));return
        }
      }
      // Delay the foreground model; the holding-reply lane remains independent.
      if(tools?.some(tool=>tool.name==='start_background_task') && !quick && gate){
        gate.entered.resolve()
        await gate.release.promise
      }
      const upstream=await fetch(new URL(req.url,mock.baseURL),{method:'POST',headers:{'content-type':'application/json'},body})
      res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')})
      res.end(Buffer.from(await upstream.arrayBuffer()))
    }catch{res.destroy()}
  })
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening')
  const env={...process.env,DSH_HOME:root,DS_DOT_IMMEDIATE_RESPONSE:'1',DEEPSEEK_BASE_URL:'http://127.0.0.1:'+proxy.address().port,DEEPSEEK_API_KEY:'test',DSH_TELEMETRY_DISABLED:'1'}
  const invoke=args=>promisify(execFile)(process.execPath,[cli,...args],{env})
  const gateway=spawn(process.execPath,[cli,'gateway','--port','0'],{env,stdio:['ignore','pipe','inherit']})
  t.after(async()=>{
    gate?.release.resolve();gate?.allowQuick.resolve()
    if(gateway.exitCode===null && gateway.signalCode===null){const exit=once(gateway,'exit');gateway.kill();await exit}
    proxy.closeAllConnections();proxy.close();await mock.close();await rm(root,{recursive:true,force:true})
  })
  const lines=createInterface({input:gateway.stdout})
  const [line]=await once(lines,'line');lines.close()
  const url=line.split(' ').at(-1)
  const grant=(await invoke(['gateway','login'])).stdout.trim()
  const login=await fetch(url+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+grant}})
  const headers={authorization:'Bearer '+(await login.json()).access_token,'content-type':'application/json'}
  using inbox=new EventInbox(owner)
  async function poll(path,check){
    for(let i=0;i<500;i++){
      const r=await fetch(url+path,{headers})
      assert.equal(r.status,200)
      const row=await r.json()
      if(check(row))return row
      await delay(60)
    }
    throw Error('No matching submission receipt')
  }
  for(const kind of ['fast','slow','late','invalid','stop-http','stop-cli']){
    gate=kind==='fast'?undefined:{kind,entered:Promise.withResolvers(),release:Promise.withResolvers(),quickStarted:Promise.withResolvers(),allowQuick:Promise.withResolvers()}
    const r=await fetch(url+'/api/v1/chat/messages',{method:'POST',headers:{...headers,prefer:'respond-async'},body:JSON.stringify({client_message_id:kind,text:kind})})
    assert.equal(r.status,202)
    const path=r.headers.get('location')
    if(gate){
      await gate.entered.promise
      const row=await poll(path,r=>!!r.run_id)
      if(kind==='late'||kind==='invalid')await gate.quickStarted.promise
      if(kind==='slow')await poll('/api/v1/chat/messages?limit=20',page=>page.messages.some(m=>m.run_id===row.run_id && m.role==='assistant'))
      assert.equal(row.result,null)
      assert.notEqual(row.state,'completed')
      if(kind==='slow')assert.equal(inbox.group(row.run_id,'quick').items.length,1)
      if(kind==='stop-http'){
        const stop=await fetch(url+'/api/v1/inbox/runs/'+row.run_id+'/stop',{method:'POST',headers})
        assert.equal((await stop.json()).stopped,true)
      }
      if(kind==='stop-cli')assert.equal(JSON.parse((await invoke(['inbox','stop',row.run_id])).stdout).stopped,true)
      gate.release.resolve()
    }
    const stopped=kind.startsWith('stop-')
    const final=await poll(path,r=>r.state===(stopped?'failed':'completed'))
    gate?.allowQuick.resolve()
    if(stopped){
      assert.equal(final.error_code,'stopped_by_user')
      assert.equal(inbox.group(final.run_id),null)
    }else {
      assert.equal(final.result.text,'完成')
      const history=await poll('/api/v1/chat/messages?limit=20',page=>page.messages.some(m=>m.message_id===final.assistant_message_id))
      const replies=history.messages.filter(m=>m.run_id===final.run_id && m.role==='assistant')
      assert.equal(replies.length,kind==='slow'?2:1)
      assert.equal(replies.at(-1).message_id,final.assistant_message_id)
    }
    const before=inbox.progressReceipt(final.run_id)
    assert.equal(!!before,kind==='slow')
    inbox.publishProgress(final.run_id,1,"session-test","late")
    assert.deepEqual(inbox.progressReceipt(final.run_id),before)
  }
  assert.equal(inbox.outputs().length,5)
  assert.ok(calls >= 9 && calls <= 11, 'six foreground requests, three required holding replies, and at most two replies racing cancellation')
})
