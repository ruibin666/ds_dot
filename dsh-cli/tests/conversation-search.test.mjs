import test from 'node:test'
import assert from 'node:assert/strict'
process.env.TZ = 'Asia/Shanghai'
const {searchConversation} = await import('../packages/personal-agent/lib/conversation-search.js')

test('conversation recall preserves speakers and searches literal text newest first',()=>{
  const history=[
    {role:'user',text:'Earlier [A+B]'},
    {role:'assistant',text:'Assistant said [a+b]'},
    {role:'user',text:'Later [a+b]',received_at:'2026-11-22T16:18:03.017Z'}
  ]
  const args={query:'[A+B]',role:'user',limit:1}
  assert.deepEqual(searchConversation(history,args),{matches:[{role:'user',excerpt:'Later [a+b]',received_at:'2026-11-22T16:18:03.017Z',received_local:'2026-11-23 00:18:03',time_zone:'Asia/Shanghai'}],more:true})
  assert.deepEqual(searchConversation(history,{query:'missing'}),{matches:[],more:false})
  assert.throws(()=>searchConversation(history,{query:' '}))
})
