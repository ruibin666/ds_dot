import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync,rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { accountMemory,botMemory } from '../lib/index.js'

test('account topics share one versioned entry and each accepted edit has a source',t=>{
  const root=mkdtempSync(join(tmpdir(),'account-memory-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  const directory=join(root,'a')
  const firstBot=accountMemory(directory), secondBot=accountMemory(directory)
  const source={event_id:'event-A',bot:'first',quote:'所有助手以后都单列'}
  const add={action:'add',revision:'empty',title:'未核实项',topics:['Hermes','研究报告协作'],text:'所有助手以后都单列'}
  const first=firstBot.update(add,'operation-A',source)
  assert.deepEqual(firstBot.update(add,'operation-A',source),first)
  assert.equal(secondBot.directory().length,2)
  for(const topic of secondBot.directory()) assert.deepEqual(secondBot.read(topic.id).entries,[first.id])
  assert.deepEqual(secondBot.read(first.id).source,source)
  assert.deepEqual(secondBot.search('单列').entries,[{id:first.id,title:add.title}])
  botMemory(directory,'first').update({action:'add',text:'short',revision:'empty'},'local')
  const replace={action:'replace',id:first.id,revision:first.revision,text:'所有助手以后都放在结论旁'}
  const nextSource={event_id:'event-B',bot:'second',quote:replace.text}
  const next=secondBot.update(replace,'operation-B',nextSource)
  assert.equal(firstBot.read(first.id).text,replace.text)
  assert.equal(execFileSync('git',['--git-dir',join(directory,'memory.git'),'diff-tree','--no-commit-id','--name-only','-r',next.revision],{encoding:'utf8'}).trim(),'global/entries/'+first.id+'.md')
  assert.throws(()=>secondBot.update(replace,'stale',nextSource),/version_conflict/)
  const other=accountMemory(join(root,'b'))
  assert.deepEqual(other.search('Hermes'),{topics:[],entries:[]})
  assert.throws(()=>other.read(first.id),/memory_not_found/)
  assert.throws(()=>other.read(secondBot.directory()[0].id),/memory_not_found/)
})

test('revocation and forgetting mask old references and prevent stale source or receipt replay after restart',t=>{
  const dir=mkdtempSync(join(tmpdir(),'account-memory-lifecycle-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const memory=accountMemory(dir)
  const source=(event_id,quote)=>({event_id,quote,bot:'dot'})
  const old=source('first','single out unverified claims')
  const add={action:'add',title:'Formatting',topics:['Hermes'],text:old.quote}
  const first=memory.update(add,'seed',old)
  const updated=memory.update({action:'replace',id:first.id,revision:first.revision,text:'mark unverified claims'},'edit',source('second','mark unverified claims'))
  const revoke={action:'revoke',id:first.id,revision:updated.revision}
  const denied=memory.update(revoke,'revoke',source('third','withdraw access'))
  assert.deepEqual(memory.read(first.id),{id:first.id,status:'revoked',revision:denied.revision})
  assert.deepEqual(memory.search('Hermes').entries,[{id:first.id,status:'revoked'}])
  assert.deepEqual(memory.search('unverified').entries,[])
  assert.deepEqual(memory.historical([first]),[{id:first.id,status:'revoked',revision:first.revision}])
  assert.deepEqual(memory.update(add,'seed',old),denied)
  const forget={action:'remove',id:first.id,revision:denied.revision}
  const request=source('fourth','forget')
  const removed=memory.update(forget,'forget',request)
  const restarted=accountMemory(dir)
  assert.deepEqual(restarted.update(forget,'forget',request),removed)
  assert.equal(execFileSync('git',['--git-dir',join(dir,'memory.git'),'rev-parse','main'],{encoding:'utf8'}).trim(),removed.revision)
  assert.deepEqual(restarted.search('Hermes'),{entries:[],topics:[]})
  assert.deepEqual(restarted.directory(),[])
  for(const event of [old,source('second','mark unverified claims')])
    assert.throws(()=>restarted.update({...add,text:'paraphrase'},'later extraction',event),/memory_source_inactive/)
  assert.notEqual(restarted.update(add,'new statement',source('fifth',old.quote)).id,first.id)
})

test('revocation hides dependent copies but preserves independently quoted facts in the same message',t=>{
  const dir=mkdtempSync(join(tmpdir(),'account-memory-sources-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const memory=accountMemory(dir)
  const source={event_id:'combined',bot:'dot',quote:'Put uncertainties last.'}
  const add={action:'add',title:'Format',topics:['reports'],text:source.quote}
  const first=memory.update(add,'format',source)
  const copy=memory.update({...add,title:'Summary',text:'End with unknowns.'},'derived',source)
  const separate=memory.update({...add,title:'Language',text:'Write in Chinese.'},'language',{...source,quote:'Write in Chinese.'})
  memory.update({action:'revoke',id:first.id,revision:first.revision},'revoke',{...source,event_id:'new',quote:'Revoke format.'})
  assert.equal(memory.read(copy.id).status,'revoked')
  assert.equal(memory.read(separate.id).text,'Write in Chinese.')
})

test('a candidate groups revisions, preserves contrary evidence and reuses the committed result',t=>{
  const dir=mkdtempSync(join(tmpdir(),'memory-candidate-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const memory=accountMemory(dir)
  const source=(event_id,work_id,quote)=>({event_id,work_id,quote,bot:'dot'})
  const draft=source('a','first','Give me a short progress note')
  const revision=source('b','revision','Shorten the same note')
  const contrary=source('c','audit','Explain the evidence in detail')
  const save=()=>memory.propose('Report length','Possibly prefers short progress notes','Progress reporting',
    [{subject:'Draft',support:[draft,revision],contrary:[]},{subject:'Audit',support:[],contrary:[contrary]}])
  const first=save()
  assert.deepEqual(first.candidate.commissions.map(group=>group.subject),['Draft','Audit'])
  assert.deepEqual(memory.read(first.id).candidate.commissions[1].contrary,[contrary])
  assert.deepEqual(save(),first)
  assert.throws(()=>memory.propose('Length','Tentative','Reports',[{subject:'Draft',support:[draft],contrary:[draft]}]),/group_each/)
  memory.update({action:'remove',id:first.id,revision:first.revision},'forget',source('d','delete','Forget this'))
  assert.equal(save().status,'forgotten')
})

test('a user correction supersedes pending candidate writes, retries and later reviews of the old evidence',t=>{
  const dir=mkdtempSync(join(tmpdir(),'memory-correction-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const memory=accountMemory(dir)
  const source=id=>({bot:'dot',work_id:id,event_id:id,quote:'short '+id})
  const commissions=[{subject:'Progress',support:[source('note')],contrary:[]},
    {subject:'Report',support:[source('report')],contrary:[]}]
  const old=memory.propose('Short reports','Short for reports','Hermes',commissions)
  const basis=memory.consolidationBasis(['note','report'])
  assert.equal(basis[0].revision,old.revision)
  const text='Only progress notifications should be brief. Report length depends on its contents.'
  const edit=memory.update({action:'replace',id:old.id,revision:old.revision,title:'Progress notifications',text:'Unconfirmed: short reports too'},
    'correct',{...source('correction'),quote:text})
  const repo=join(dir,'memory.git')
  const head=()=>execFileSync('git',['--git-dir',repo,'rev-parse','main'],{encoding:'utf8'}).trim()
  const retry=(sources,dependencies)=>memory.propose('Old inference','Previously inferred scope','Hermes',sources,dependencies)
  for(const result of [retry(commissions,basis),retry(commissions.slice(0,1),basis),
      retry(commissions.slice(1),accountMemory(dir).consolidationBasis(['report']))]){
    assert.equal(result.written,false)
    assert.equal(result.current.revision,edit.revision)
    assert.equal(result.current.text,text)
  }
  assert.equal(head(),edit.revision)
  assert.deepEqual(memory.consolidationBasis(['unrelated']),[])
})

test('in-place background revision replays once, and loses to an explicit correction on the same entry',t=>{
  const dir=mkdtempSync(join(tmpdir(),'candidate-revision-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const memory=accountMemory(dir)
  const source={event_id:'note',bot:'dot',work_id:'work',quote:'brief progress please'}
  const groups=[{subject:'Progress',support:[source],contrary:[]}]
  const candidate=memory.propose('Presentation','Possibly short','Progress',groups)
  const write=()=>memory.reviseCandidate(candidate,'Possibly concise','Progress','task-A')
  const saved=write()
  assert.equal(saved.outcome,'saved')
  assert.deepEqual(saved.current.candidate.commissions,groups)
  assert.equal(write().outcome,'already_written')
  assert.throws(()=>memory.reviseCandidate(candidate,'different','Progress','task-A'),/operation_conflict/)
  const edit=memory.update({action:'replace',id:candidate.id,revision:saved.current.revision,text:'Only status notifications'},
    'correct',{event_id:'clarification',bot:'dot',quote:'Only status notifications'})
  assert.equal(edit.title,'Only status notifications')
  for(const result of [write(),memory.reviseCandidate(saved.current,'Old conclusion','Reports','task-B')]){
    assert.equal(result.outcome,'superseded')
    assert.equal(result.written,false)
    assert.equal(result.current.revision,edit.revision)
  }
})

test('an evidence review extends the same candidate and a fresh review of the same sources leaves its version alone',t=>{
  const dir=mkdtempSync(join(tmpdir(),'candidate-increment-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const memory=accountMemory(dir)
  const source={event_id:'first',bot:'dot',work_id:'note',quote:'Brief progress please'}
  const groups=[{subject:'Progress',support:[source],contrary:[]}]
  const initial=memory.propose('Progress','Usually brief','Progress',groups)
  const contrary={...source,event_id:'second',work_id:'review',quote:'For this review explain the risks'}
  const more=[...groups,{subject:'Review',support:[],contrary:[contrary]}]
  const reason='The review audience requested risk detail on this occasion'
  const revise=(basis,operation,evidence)=>memory.reviseCandidate(basis,'Depends on the audience','Progress',operation,evidence,reason)
  assert.throws(()=>revise(initial,'incomplete',more.slice(1)),/include_previous_sources/)
  const saved=revise(initial,'review',more)
  assert.equal(saved.current.id,initial.id)
  assert.deepEqual(saved.current.candidate.commissions,more)
  assert.equal(saved.current.candidate.revision_reason,reason)
  assert.equal(revise(initial,'review',more).outcome,'already_written')
  assert.equal(revise(saved.current,'another task',more).outcome,'no_new_evidence')
  assert.equal(memory.read(initial.id).revision,saved.current.revision)
})
