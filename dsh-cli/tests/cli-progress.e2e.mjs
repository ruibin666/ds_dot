import test from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import {createServer} from 'node:http'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {startMockWithOutbox} from './mock-with-outbox.mjs'
import {initializeProductState} from '../lib/product-home.js'
import {EventInbox} from '../lib/event-inbox.js'

test('CLI publishes one interim receipt at the deadline and finishes the same foreground call', {timeout:85000}, async t=>{
  const root=await mkdtemp(join(tmpdir(),'dot-cli-progress-'))
  const owner=await initializeProductState(root)
  const mock=await startMockWithOutbox({sequence:['success'],repeatLast:true,successText:'完成'})
  let release=Promise.withResolvers()
  let requests=0
  const proxy=createServer(async(req,res)=>{
    try {
      const chunks=[]
      for await(const chunk of req) chunks.push(chunk)
      const body=Buffer.concat(chunks)
      if(JSON.parse(body).tools?.some(tool=>tool.name==='start_background_task')){
        requests++
        await release.promise
      }
      const upstream=await fetch(new URL(req.url,mock.baseURL),{method:'POST',headers:{'content-type':'application/json'},body})
      res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')})
      res.end(Buffer.from(await upstream.arrayBuffer()))
    } catch {res.destroy()}
  })
  proxy.listen(0,'127.0.0.1');await once(proxy,'listening')
  const env={...process.env,DSH_HOME:root,DS_DOT_IMMEDIATE_RESPONSE:'1',DEEPSEEK_BASE_URL:'http://127.0.0.1:'+proxy.address().port,DEEPSEEK_API_KEY:'test',DSH_TELEMETRY_DISABLED:'1'}
  const bin=process.env.DOT_PROGRESS_TEST_CLI ?? fileURLToPath(new URL('../bin/ds-dot',import.meta.url))
  const invoke=text=>spawn(bin,['headless','--json',text],{env})
  t.after(async()=>{release.resolve();proxy.closeAllConnections();proxy.close();await mock.close();await rm(root,{recursive:true,force:true})})
  const startedAt=Date.now()
  const child=invoke('慢请求')
  const closed=once(child,'close')
  let stdout='',stderr=''
  child.stdout.on('data',b=>{stdout+=b})
  child.stderr.on('data',b=>{
    stderr+=b
    if(stderr.includes('"type":"progress"')) release.resolve()
  })
  assert.equal((await closed)[0],0,stderr)
  const receipt=JSON.parse(stderr.split('\n').find(line=>line.startsWith('{"type":"progress"')))
  assert.equal(stderr.match(/"type":"progress"/g).length,1)
  const final=JSON.parse(stdout)
  assert.equal(final.output_group.run_id,receipt.run_id)
  assert.equal(final.text,'完成')
  using inbox=new EventInbox(owner)
  const slow=inbox.progressReceipt(receipt.run_id)
  assert.equal(slow.text,receipt.text)
  const state=inbox.loopState(receipt.run_id,8,30000)
  assert.equal(state.evidence.stop,'model_finished')
  assert.equal(state.rounds,1)
  assert.ok(Date.parse(slow.published_at) >= startedAt + 3000, 'holding reply must wait for the configured delay')
  const fast=invoke('快请求');let fastOut='',fastErr=''
  fast.stdout.on('data',b=>{fastOut+=b});fast.stderr.on('data',b=>{fastErr+=b})
  assert.equal((await once(fast,'close'))[0],0,fastErr)
  assert.equal(inbox.progressReceipt(JSON.parse(fastOut).output_group.run_id),undefined)
  assert.doesNotMatch(fastErr,/"type":"progress"/)
  assert.equal(requests,2)
  assert.equal(inbox.outputs().length,3)

  release=Promise.withResolvers()
  const stopped=invoke('请等我叫停')
  const closedStop=once(stopped,'close')
  const received=Promise.withResolvers()
  let output=''
  stopped.stdout.on('data',b=>{output+=b})
  let errors=''
  stopped.stderr.on('data',b=>{
    errors+=b
    const line=errors.split('\n').slice(0,-1).find(row=>row.startsWith('{"type":"progress"'))
    if(line) received.resolve(JSON.parse(line))
  })
  const notice=await received.promise
  const previous=inbox.progressReceipt(notice.run_id)
  const stop=spawn(bin,['inbox','stop',notice.run_id],{env})
  assert.equal((await once(stop,'close'))[0],0)
  release.resolve()
  assert.notEqual((await closedStop)[0],0)
  assert.doesNotMatch(output,/"type":"final"/)
  assert.equal(inbox.run(notice.run_id).run.error_code,'stopped_by_user')
  assert.deepEqual(inbox.progressReceipt(notice.run_id),previous)
  assert.equal(inbox.group(notice.run_id),null)
  assert.equal(inbox.outputs().length,4)
})
