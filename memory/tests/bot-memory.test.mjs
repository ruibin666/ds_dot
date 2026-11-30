import assert from 'node:assert/strict'
import { execFile,execFileSync } from 'node:child_process'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import test from 'node:test'
import { botMemory } from '../lib/index.js'

test('host-scoped Git snapshots, exact capacity and replay after a lost receipt',t=>{
  const root=mkdtempSync(join(tmpdir(),'bot-note-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const account=join(root,'A'),memory=botMemory(account,'Dot',5)
  const add={action:'add',text:'甲🙂\n# ',revision:'empty'}
  const first=memory.update(add,'1')
  assert.equal(first.characters,5)
  assert.deepEqual(botMemory(account,'Dot',5).update(add,'1'),first)
  assert.throws(()=>memory.update({...add,text:'x'},'1'),/operation_conflict/)
  assert.equal(botMemory(root+'/B','Dot').read().content,'')
  assert.equal(botMemory(account,'Other').read().content,'')
  assert.throws(()=>botMemory(account,'../Other'),/configuration/)
  assert.throws(()=>memory.update({...add,account:'B'},'forged'),/invalid_memory_edit/)
  assert.throws(()=>memory.update({...add,text:'!',revision:first.revision},'2'),/over_limit_by_2/)
  assert.deepEqual(memory.read(),first)
  const removed=memory.update({action:'remove',revision:first.revision,old_text:add.text},'3')
  assert.equal(removed.content,'')
  assert.equal(removed.state,'empty_after_removal')
  assert.equal(botMemory(root+'/B','Dot').read().state,'never_written')
  const restored=memory.update({...add,revision:removed.revision},'4')
  assert.notEqual(restored.revision,first.revision)
  assert.throws(()=>memory.update({action:'remove',revision:first.revision,old_text:add.text},'5'),/version_conflict/)
  assert.equal(execFileSync('git',['--git-dir',account+'/memory.git','rev-list','--count','main'],{encoding:'utf8'}).trim(),'3')
})

test('concurrent processes editing one version yield one successful commit',async t=>{
  const account=mkdtempSync(join(tmpdir(),'bot-note-race-'))
  t.after(()=>rmSync(account,{recursive:true,force:true}))
  const memory=botMemory(account,'Dot')
  const first=memory.update({action:'add',text:'original',revision:'empty'},'seed')
  const code="import {botMemory} from "+JSON.stringify(new URL('../lib/index.js',import.meta.url).href)+";const [dir,revision,text]=process.argv.slice(1);botMemory(dir,'Dot').update({action:'replace',revision,old_text:'original',text},text)"
  const edits=await Promise.allSettled(['first','second'].map(text=>promisify(execFile)(process.execPath,['--input-type=module','-e',code,account,first.revision,text])))
  assert.equal(edits.filter(e=>e.status==='fulfilled').length,1)
  assert.match(edits.find(e=>e.status==='rejected').reason.stderr,/version_conflict/)
  assert.ok(['first','second'].includes(memory.read().content))
})

test('default budget counts all 2200 Unicode code points',t=>{
  const account=mkdtempSync(join(tmpdir(),'bot-note-limit-'))
  t.after(()=>rmSync(account,{recursive:true,force:true}))
  const memory=botMemory(account,'Dot')
  const text='# '+ '🙂'.repeat(2197)+'\n'
  const first=memory.update({text,action:'add',revision:'empty'},'limit')
  assert.equal(first.characters,2200)
  assert.throws(()=>memory.update({action:'replace',old_text:text,text:text+'甲',revision:first.revision},'too-big'),/over_limit_by_1/)
  assert.deepEqual(botMemory(account,'Dot').read(),first)
})


test('model-generated edits reject stale revisions without overwriting concurrent memory', t => {
  const root = mkdtempSync(join(tmpdir(), 'bot-memory-generated-'))
  t.after(() => rmSync(root, {recursive: true, force: true}))
  const memory = botMemory(root, 'Dot')
  const first = memory.addEntry({text: 'Use metric units.'}, 'first')
  const next = memory.addEntry({text: 'Include the date.'}, 'second')
  assert.throws(() => memory.rebuildSummary('stale', first.content, first.revision), /version_conflict/)
  assert.throws(() => memory.applyBatch([], first.content, 'stale-batch', first.revision), /version_conflict/)
  assert.deepEqual(memory.read(), next)
  const rebuilt = memory.rebuildSummary('fresh', 'Use metric units and include the date.', next.revision)
  assert.equal(rebuilt.entries.length, 2)
  assert.equal(rebuilt.content, 'Use metric units and include the date.')
  assert.deepEqual(memory.rebuildSummary('fresh', rebuilt.content, next.revision), rebuilt)
})
