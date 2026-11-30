import { productWorkers } from '../lib/product-workers.js'
import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {initializeProductState} from '../lib/product-home.js'
import {EventInbox} from '../lib/event-inbox.js'
import {BotQueue,executionLock} from '../../gateway/lib/queue.js'

async function fixture(t) {
  const home=await mkdtemp(join(tmpdir(),'dot-task-review-'))
  t.after(()=>rm(home,{recursive:true,force:true}))
  const owner=await initializeProductState(home)
  const now=Date.parse('2031-03-20T00:00:00Z')
  t.mock.timers.enable({apis:['Date'],now})
  const inbox=new EventInbox(owner)
  t.after(()=>inbox[Symbol.dispose]())
  const previous=process.env.DS_DOT_IMMEDIATE_RESPONSE
  process.env.DS_DOT_IMMEDIATE_RESPONSE='1'
  try { inbox.acceptChat('first',{text:'交办 A',ids:[],tagged:true},0,'gateway') }
  finally {
    if (previous===undefined) delete process.env.DS_DOT_IMMEDIATE_RESPONSE
    else process.env.DS_DOT_IMMEDIATE_RESPONSE=previous
  }
  const origin=inbox.claim()
  inbox.start(origin)
  inbox.bind(origin,'main')
  inbox.anchorResponse(origin,0)
  const event=inbox.chatEvent('first')
  inbox.publishResponse(origin,1,{session_id:'main',text:'接办 A'},{version:1,messages:['接办 A']},[{instruction:'A',event_ids:[event.id]}])
  const task=inbox.activeTasks()[0]
  const reviews=()=>inbox.list().filter(e=>e.type==='task.review' && e.source_id!== 'external')
  assert.equal(reviews().length,0)
  assert.equal(inbox.start(task.id),true)
  assert.equal(inbox.start(task.id),false)
  return {inbox,now,owner,home,task,reviews,bot:event.bot_id}
}

test('review survives downtime, stays outside the model queue and backs off from consumption',async t=>{
  const {inbox,now,owner,home,task,reviews,bot}=await fixture(t)
  const first=reviews()[0]
  const receipt=e=>inbox.receipt(e.id)
  assert.equal(receipt(first).dispatch.dispatch_value,300)
  assert.equal(inbox.nextEligible(),now+300000)
  t.mock.timers.tick(299999)
  assert.equal(inbox.reviews.consumeDue(()=>true),false)
  t.mock.timers.tick(1)
  assert.equal(inbox.claim(),undefined)
  inbox.registerSource({id:'external',kind:'test',display_name:'external'})
  const fake=inbox.append({source_id:'external',source_event_id:'one',type:'task.review',payload:first.payload})
  assert.equal(inbox.receipt(fake.id).dispatch,null)
  using other=new EventInbox({...owner,botDirectory:join(owner.accountDirectory,'bots','another')})
  assert.equal(other.reviews.consumeDue(()=>true),false)
  using lock=executionLock(join(owner.botDirectory,'tasks',task.task_id))
  t.mock.timers.tick(24*3600000)
  using restarted=new EventInbox(owner)
  const runCount=inbox.runs().length
  await new BotQueue(home,productWorkers).drain(bot)
  assert.equal(restarted.receipt(first.id).review_outcome,'no_new_progress')
  assert.equal(receipt(first).status,'consumed')
  assert.equal(receipt(first).dispatch.dispatch_value,300)
  assert.equal(restarted.reviews.consumeDue(()=>true),false)
  assert.equal(reviews().length,2)
  assert.equal(inbox.nextEligible(),Date.now()+600000)
  t.mock.timers.tick(600000)
  await new BotQueue(home,productWorkers).drain(bot)
  assert.equal(reviews().length,3)
  assert.equal(inbox.nextEligible(),Date.now()+1200000)
  assert.equal(inbox.runs().length,runCount)
  assert.equal(inbox.run(task.id).run.status,'running')
  assert.equal(inbox.outputs().length,1)
})

test('failed execution consumes its pending review without registering another notification',async t=>{
  const {inbox,task,reviews}=await fixture(t)
  const first=reviews()[0]
  inbox.settleTask(task.id,'failed',null,'known_failure')
  const eventCount=inbox.list().length
  t.mock.timers.tick(300000)
  assert.equal(inbox.reviews.consumeDue(()=>assert.fail('terminal task lock was probed')),true)
  assert.equal(inbox.receipt(first.id).review_outcome,'failed')
  assert.equal(inbox.reviews.consumeDue(()=>true),false)
  assert.equal(inbox.list().length,eventCount)
})

test('missing execution lock delegates reconciliation to session recovery',async t=>{
  const {inbox,task,reviews}=await fixture(t)
  t.mock.timers.tick(300000)
  assert.equal(inbox.reviews.consumeDue(taskId=>{assert.equal(taskId,task.task_id);return false}),true)
  assert.equal(inbox.receipt(reviews()[0].id).review_outcome,'awaiting_session_reconciliation')
  assert.equal(reviews().length,1)
  assert.equal(inbox.claim(),undefined)
})


test('a checkpoint is delivered once and a later final supersedes its unpublished progress',async t=>{
  const {inbox,task,reviews}=await fixture(t)
  const checkpoint=inbox.checkpoint(task.id,'mid','progress','中期稿','继续调查')
  t.mock.timers.tick(300000)
  assert.equal(inbox.reviews.consumeDue(()=>true),true)
  assert.equal(inbox.receipt(reviews()[0].id).review_outcome,'new_checkpoint')
  const progress=inbox.list().filter(e=>e.type==='task.progress')
  assert.equal(progress.length,1)
  assert.equal(progress[0].payload.version,checkpoint.version)
  assert.equal(reviews().length,2)
  inbox.checkpoint(task.id,'final','complete','调查终稿','')
  assert.equal(inbox.receipt(progress[0].id).notification_status,'superseded')
  t.mock.timers.tick(600000)
  assert.equal(inbox.reviews.consumeDue(()=>assert.fail('completed task lock was probed')),true)
  assert.equal(inbox.receipt(reviews()[1].id).review_outcome,'completed')
  assert.equal(reviews().length,2)
  assert.equal(inbox.list().filter(e=>e.type==='task.progress').length,1)
  assert.equal(inbox.list().filter(e=>e.type==='task.result').length,1)
})

test('worker receives one review prompt per checkpoint without skipping supplements or reopening a finished task',async t=>{
  const {inbox,task}=await fixture(t)
  let cursor=inbox.run(task.id).events.at(-1).sequence
  const take=()=>{
    const rows=inbox.taskUpdates(task.id,cursor,false)
    if (rows.length) cursor=rows.at(-1).sequence
    return rows.map(row=>row.instruction)
  }
  function supplement(key) {
    const previous=process.env.DS_DOT_IMMEDIATE_RESPONSE
    process.env.DS_DOT_IMMEDIATE_RESPONSE='1'
    try { inbox.acceptChat(key,{text:key,ids:[],tagged:true},0,'gateway') }
    finally {
      if (previous===undefined) delete process.env.DS_DOT_IMMEDIATE_RESPONSE
      else process.env.DS_DOT_IMMEDIATE_RESPONSE=previous
    }
    const run=inbox.claim()
    inbox.start(run)
    inbox.bind(run,'main')
    inbox.anchorResponse(run,0)
    inbox.publishResponse(run,1,{session_id:'main',text:key},{version:1,messages:[key]},[{instruction:key,event_ids:[inbox.chatEvent(key).id],task_id:task.task_id}])
  }
  supplement('审查前的追加')
  t.mock.timers.tick(300000)
  inbox.reviews.consumeDue(()=>true)
  supplement('审查后的追加')
  const first=take()
  assert.deepEqual(first.slice(0,2),['审查前的追加','审查后的追加'])
  assert.match(first[2],/安全点/)
  assert.deepEqual(take(),[])
  t.mock.timers.tick(600000)
  inbox.reviews.consumeDue(()=>true)
  assert.deepEqual(take(),[])
  inbox.checkpoint(task.id,'mid','progress','中期稿','继续调查')
  t.mock.timers.tick(1200000)
  inbox.reviews.consumeDue(()=>true)
  assert.deepEqual(take(),[])
  t.mock.timers.tick(600000)
  inbox.reviews.consumeDue(()=>true)
  assert.equal(take().length,1)
  inbox.checkpoint(task.id,'mid-2','progress','第二份中期稿','继续调查')
  t.mock.timers.tick(1200000)
  inbox.reviews.consumeDue(()=>true)
  t.mock.timers.tick(600000)
  inbox.reviews.consumeDue(()=>true)
  inbox.checkpoint(task.id,'final','complete','已交付','')
  assert.deepEqual(take(),[])
  assert.equal(inbox.list().filter(event=>event.type==='task.request').length,3)
})
