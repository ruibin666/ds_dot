import test from 'node:test'
import assert from 'node:assert/strict'
import {execFile,spawn} from 'node:child_process'
import {once} from 'node:events'
import {DatabaseSync} from 'node:sqlite'
import {createServer} from 'node:http'
import {createInterface} from 'node:readline'
import {mkdtemp,appendFile,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {promisify} from 'node:util'
import {setTimeout as delay} from 'node:timers/promises'
import {startMockLlmServer} from '@deepseek-ai/dsh-llm-mock-server'
import {initializeProductState} from '../lib/product-home.js'
import {EventInbox} from '../lib/event-inbox.js'
import {writeMultiToolSse} from './fixtures/tool-stream.mjs'

const cli=fileURLToPath(new URL('../bin/ds-dot',import.meta.url))
const A='调查公司背景', B='列出三份报告', extra='也调查创始人'
// This scenario starts many CLI processes and performs several model/tool turns.
// Keep per-command (45 s) and delivery (10 s) limits; allow their cumulative cost in CI.
for(const surface of ['CLI','Gateway']) for(const timing of ['after','before']) {
  test(surface+' routes two tasks '+timing+' first publication',{timeout:120000},async t=>{
    const home=await mkdtemp(join(tmpdir(),'dot-routing-'))
    const owner=await initializeProductState(home)
    using inbox=new EventInbox(owner)
    await appendFile(join(home,'cordis.patch.yml'),'\n- id: session-title-llm\n  disabled: true\n')
    const releaseDraft=Promise.withResolvers(),draftStarted=Promise.withResolvers()
    const releaseA=Promise.withResolvers(),startedA=Promise.withResolvers()
    const releaseB=Promise.withResolvers(),startedB=Promise.withResolvers()
    const models=[],seen=[],taskEfforts=[]
    let aStep=0
    let taskA
    const proxy=createServer(async(req,res)=>{
      try {
        const parts=[]
        for await(const part of req) parts.push(part)
        const body=Buffer.concat(parts),wire=JSON.parse(body)
        const schema=wire.tools?.find(tool=>tool.name==='start_background_task')
        const envelopes=wire.messages.flatMap(m=>m.content??[]).flatMap(block=>{
          try{return [JSON.parse(block.text)]}catch{return []}
        })
        const callback=envelopes.findLast(row=>row.internal_callback)?.internal_callback
        const inputs=envelopes.findLast(row=>row.events)?.events??[]
        const sendMessage=text=>({sequence:['tool_call_success'],toolName:'send_message',toolArguments:JSON.stringify({messages:[text],done:true})})
        if(inputs[0]?.text==='provider-failure') {
          res.writeHead(401,{'content-type':'application/json'})
          res.end(JSON.stringify({error:{message:'redaction-test'}}))
          return
        }
        let options
        if(schema && callback){
          options=sendMessage(callback.text)
        }else if(schema && wire.messages.some(m=>m.content?.some(block=>block.type==='tool_result'))){
          options=sendMessage('操作已处理。')
        }else if(schema) {
          assert.ok(inputs.length,'foreground request must carry current input events')
          if(timing==='before' && inputs.length===1 && inputs[0].text===A) {draftStarted.resolve();await releaseDraft.promise}
          if(inputs[0].text==='opinion') options={sequence:['success'],successText:'我的看法是从具体工作流切入。'}
          else if(inputs[0].text==='no-tool') options={sequence:['success'],successText:'raw model draft'}
          else {
            const calls=inputs.map(({text,event_id})=>({
              name:text===extra?'update_background_task':'start_background_task',
              arguments:JSON.stringify({instruction:text,event_ids:[text==='bad-reference'?'redaction-test':event_id],
                ...(text===A && timing==='after'?{review_conflict:true}:{}),...(text===extra?{task_id:taskA}:{})})
            }))
            calls.push({name:'send_message',arguments:JSON.stringify({messages:['已接办'],done:true})})
            writeMultiToolSse(res,calls)
            return
          }
        } else if(wire.tools?.length===1 && wire.tools[0].name==='send_message'){
          options=sendMessage('正在处理。')
        } else if (!wire.tools?.length && JSON.stringify(wire.system).includes('Review the disputed claim')) {
          taskEfforts.push(wire.output_config?.effort)
          options={sequence:['success'],successText:'Two signed measurements disagree; request the underlying records.'}
        } else {
          const transcript=JSON.stringify(wire.messages)
          seen.push(transcript)
          if(transcript.includes(A)){
            taskEfforts.push(wire.output_config?.effort)
            ++aStep
            if(aStep===1) {
              options={sequence:['tool_call_success'],toolName:'task_checkpoint',
                toolArguments:JSON.stringify({kind:'progress',text:'已收集第一份材料',next:'核对剩余材料'})}
            } else if(aStep===2) {
              startedA.resolve();await releaseA.promise
              options={sequence:['tool_call_success'],toolName:'bash',toolArguments:JSON.stringify({command:'pwd',description:'核对剩余材料'})}
            } else if(aStep===3 && timing==='after'){
              options={sequence:['tool_call_success'],toolName:'task_checkpoint',
                toolArguments:JSON.stringify({kind:'complete',text:'Premature conclusion'})}
            } else if(aStep===4 && timing==='after'){
              options={sequence:['tool_call_success'],toolName:'review_conflicting_evidence',
                toolArguments:JSON.stringify({question:'May we publish 36?',evidence_a:'Audit A reports 36.',evidence_b:'Audit B reports 29 for the same metric.'})}
            } else if(aStep===(timing==='after'?5:3)){
              options={sequence:['tool_call_success'],toolName:'task_checkpoint',
                toolArguments:JSON.stringify({kind:'complete',text:'A 完成'})}
            } else options={sequence:['success'],successText:'A 完成'}
          } else {
            startedB.resolve();await releaseB.promise
            options=transcript.includes('End this execution now.')
              ? {sequence:['success'],successText:'B 完成'}
              : {sequence:['tool_call_success'],toolName:'task_checkpoint',toolArguments:JSON.stringify({kind:'complete',text:'B 完成'})}
          }
        }
        const model=await startMockLlmServer(options)
        models.push(model)
        const upstream=await fetch(new URL(req.url,model.baseURL),{method:'POST',headers:{'content-type':'application/json'},body})
        res.writeHead(upstream.status,{'content-type':upstream.headers.get('content-type')})
        // Each mock server begins numbering at one; provider call IDs must remain unique in this conversation.
        res.end((await upstream.text()).replaceAll('mock-call-1',crypto.randomUUID()))
      } catch(err) {console.error(err);res.destroy()}
    })
    proxy.listen(0,'127.0.0.1');await once(proxy,'listening')
    const env={...process.env,DSH_HOME:home,DS_DOT_IMMEDIATE_RESPONSE:'1',DEEPSEEK_BASE_URL:'http://127.0.0.1:'+proxy.address().port,DEEPSEEK_API_KEY:'test',DSH_TELEMETRY_DISABLED:'1'}
    const command=args=>promisify(execFile)(process.execPath,[cli,...args],{env,timeout:45000})
    const server=spawn(process.execPath,[cli,'gateway','--port','0'],{env,stdio:['ignore','pipe','inherit']})
    t.after(async()=>{
      releaseDraft.resolve();releaseA.resolve();releaseB.resolve()
      if(server.exitCode===null && server.signalCode===null){const closed=once(server,'close');server.kill();await closed}
      proxy.closeAllConnections();proxy.close()
      await Promise.all(models.map(m=>m.close()))
      await rm(home,{recursive:true,force:true,maxRetries:8,retryDelay:100})
    })
    let base
    for await(const line of createInterface({input:server.stdout})) if(line.startsWith('ds-dot gateway: ')){base=line.split(' ').at(-1);break}
    const grant=(await command(['gateway','login'])).stdout.trim()
    const token=(await (await fetch(base+'/api/v1/login/local',{method:'POST',headers:{authorization:'Bearer '+grant}})).json()).access_token
    const headers={authorization:'Bearer '+token,'content-type':'application/json'}
    const get=async path=>(await fetch(base+path,{headers})).json()
    const send=async text=>{
      if(surface==='CLI') return JSON.parse((await command(['headless','--json',text])).stdout).output_group
      const res=await fetch(base+'/api/v1/chat/messages',{method:'POST',headers:{...headers,'x-ds-dot-format':'grouped'},body:JSON.stringify({text,client_message_id:crypto.randomUUID()})})
      assert.equal(res.status,200)
      return (await res.json()).output_group
    }
    const first=send(A)
    let second
    if(timing==='before'){
      await draftStarted.promise
      second=send(B)
      await second
      releaseDraft.resolve()
    } else {
      await first
      await startedA.promise
      second=send(B)
    }
    const [a,b]=await Promise.all([first,second])
    assert.equal(a.group_id===b.group_id,timing==='before')
    await startedA.promise
    const requests=()=>inbox.list().filter(e=>e.type==='task.request')
    taskA=requests().find(e=>e.payload.instruction===A).payload.task_id
    const taskB=requests().find(e=>e.payload.instruction===B).payload.task_id
    assert.notEqual(taskA,taskB)
    const history=()=>get('/api/v1/chat/messages')
    async function waitText(text){
      for(let i=0;i<100;i++){const page=await history();if(page.messages.some(m=>m.text===text)) return page;await delay(100)}
      assert.fail('missing '+text)
    }
    for(let i=0;i<100;i++){
      if((await history()).messages.some(m=>m.role==='assistant' && m.text.includes('已收集第一份材料'))) break
      if(i===99) assert.fail('missing intermediate Outbox delivery while A still runs')
      await delay(100)
    }
    const readTasks=async()=>surface==='CLI' ? JSON.parse((await command(['inbox','tasks'])).stdout) : get('/api/v1/inbox/tasks')
    const snapshot=(await readTasks()).find(row=>row.task_id===taskA)
    assert.equal(snapshot.status,'running')
    assert.equal(snapshot.text,'已收集第一份材料')
    assert.equal(snapshot.next,'核对剩余材料')
    await startedB.promise
    assert.deepEqual(new Set(inbox.activeTasks().map(row=>row.task_id)),new Set([taskA,taskB]))
    await send(extra)
    assert.equal(requests().at(-1).payload.task_id,taskA)
    releaseB.resolve()
    await waitText('B 完成')
    assert.equal(inbox.activeTasks()[0].task_id,taskA)
    releaseA.resolve()
    const page=await waitText('A 完成')
    assert.deepEqual(page.messages.filter(m=>m.text.endsWith(' 完成')).map(m=>m.text),['B 完成','A 完成'])
    assert.ok(seen.some(s=>s.includes(A)&&s.includes(extra)))
    assert.ok(seen.every(s=>!(s.includes(B)&&(s.includes(A)||s.includes(extra)))))
    const detail=async id=>surface==='CLI' ? JSON.parse((await command(['inbox','run',id])).stdout) : get('/api/v1/inbox/runs/'+id)
    const origin=await detail(a.run_id)
    assert.deepEqual(origin.tasks.map(t=>t.id),timing==='before'?[taskA,taskB]:[taskA])
    const ids=text=>inbox.list().find(e=>e.payload.text===text).id
    const sessions=[]
    for(const [task,sourceIds] of [[taskA,[ids(A),ids(extra)]],[taskB,[ids(B)]]]){
      const result=inbox.list().find(e=>e.type==='task.result' && e.payload.task_id===task)
      assert.deepEqual(result.payload.event_ids,sourceIds)
      for(const eventId of sourceIds) assert.deepEqual(inbox.receipt(eventId).task_ids,[task])
      const history=inbox.publishedCommissionHistory(inbox.receipt(result.id).run_id,task)
      const otherTask=task===taskA?taskB:taskA
      const otherGroup=page.messages.find(m=>m.text===(otherTask===taskB?'B 完成':'A 完成'))
      assert.ok(otherGroup)
      assert.ok(!history.some(g=>g.parts.some(p=>p.text===otherGroup.text)))
      if(timing==='before') assert.ok(!history.some(g=>g.group_id===a.group_id))
      const taskTrace=(await detail(inbox.receipt(result.id).run_id)).task
      assert.deepEqual(taskTrace.event_ids,sourceIds)
      assert.equal(taskTrace.executions[0].status,'completed')
      sessions.push(taskTrace.executions[0].session_id)
    }
    assert.notEqual(sessions[0],sessions[1])
    assert.equal(requests().length,3)
    if(timing==='after'){
      assert.deepEqual(taskEfforts.slice(0,6),['low','low','low','low','high','low'])
      assert.ok(seen.some(text=>text.includes('This task explicitly requires independent evidence review')))
      assert.ok(seen.some(text=>text.includes('Two signed measurements disagree')))
      using db=new DatabaseSync(join(owner.accountDirectory,'inbox','inbox.sqlite3'),{timeout:5000})
      assert.equal((await send('opinion')).items[0].parts[0].text,'我的看法是从具体工作流切入。')
      for(const [input,reason] of [['no-tool',null],['bad-reference','unknown_event_id']]){
        const group=await send(input)
        const runId=inbox.receipt(ids(input)).run_id
        const facts=JSON.parse(db.prepare('SELECT evidence FROM immediate_responses WHERE run_id=?').get(runId).evidence)
        assert.ok(group.group_id)
        if(reason)assert.ok(facts.errors.includes(reason))
        assert.equal(requests().length,3)
      }
      if(surface==='CLI'){
        await assert.rejects(command(['headless','--json','provider-failure']),error=>{
          assert.equal(error.code,1)
          assert.equal(error.killed,false)
          assert.doesNotMatch(error.stderr,/redaction-test/)
          return true
        })
      }else{
        const failure=await fetch(base+'/api/v1/chat/messages',{method:'POST',headers,body:JSON.stringify({text:'provider-failure',client_message_id:crypto.randomUUID()})})
        assert.equal(failure.status,502)
        assert.equal((await failure.json()).error.code,'chat_failed')
      }
      const failed=inbox.receipt(ids('provider-failure'))
      assert.equal(failed.error_code,'chat_failed')
      assert.equal(inbox.group(failed.run_id),null)
      assert.equal(requests().length,3)
      db.exec("CREATE TRIGGER reject_output BEFORE INSERT ON outbox_groups BEGIN SELECT RAISE(ABORT,'test'); END")
      const recovery=send('commit-failure')
      for(let i=0;i<100 && !db.prepare("SELECT 1 FROM runs WHERE error_code='outbox_pending'").get();i++)await delay(50)
      assert.ok(db.prepare("SELECT 1 FROM runs WHERE error_code='outbox_pending'").get())
      db.exec('DROP TRIGGER reject_output')
      assert.ok((await recovery).group_id)
      assert.equal(requests().length,4)
    }
  })
}
