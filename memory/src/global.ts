import { createHash } from 'node:crypto'
import { repository } from './repository.js'

export type AppliedMemory = {id:string; revision:string; text?:string|undefined;status?:'revoked'|'forgotten'}

type Source = {event_id:string;bot:string;quote:string}
export type WorkEvidence = Source & {work_id:string}
type Commission = {subject:string;support:WorkEvidence[];contrary:WorkEvidence[]}
type Candidate = {kind:'candidate';scope:string;commissions:Commission[];revision_reason?:string}
const candidateSources=(candidate:Candidate)=>candidate.commissions.flatMap(group=>[...group.support,...group.contrary])
type Card = {id:string;title:string;topics:string[];source:Source;candidate?:Candidate;corrected_from?:string}
const digest = (s:string)=>createHash('sha256').update(s).digest('hex')
const entryPath = (id:string)=>'global/entries/'+id+'.md'
const topicId = (title:string)=>'topic-'+digest(title).slice(0,24)
const topicPath = (id:string)=>'global/topics/'+id+'.md'
function label(value:unknown) {
  if(typeof value!=='string'||!value.trim()||value.length>160||/[\r\n]/.test(value)) throw Error('invalid_memory_label')
  return value.trim()
}
export function accountMemory(directory:string) {
  const store=repository(directory)
  function file(at:string|null,path:string) {
    if (!at) return ''
    const blob=store.git(['ls-tree','--format=%(objectname)',at,'--',path]).trim()
    return blob?store.git(['cat-file','blob',blob]):''
  }
  function directoryAt(at:string|null) {
    return file(at,'global/index.md').split('\n').filter(line=>line.startsWith('- ')).map(line=>{
      const title=line.slice(2)
      return {id:topicId(title),title}
    })
  }
  function topic(at:string|null,id:string) {
    if(!/^topic-[0-9a-f]{24}$/.test(id)) throw Error('memory_not_found')
    const body=file(at,topicPath(id))
    if(!body) throw Error('memory_not_found')
    return {id,title:body.split('\n')[0]!.slice(2),entries:[...body.matchAll(/^- \[\[(entry-[a-f0-9]{32})\]\]$/gm)].map(m=>m[1]!)}
  }
  function entry(at:string|null,id:string) {
    if(!/^entry-[0-9a-f]{32}$/.test(id)) throw Error('memory_not_found')
    const body=file(at,entryPath(id))
    if(!body) throw Error('memory_not_found')
    const lines=body.split('\n')
    const metadata=JSON.parse(lines[1]!) as Card
    return {...metadata,text:lines.slice(4).join('\n'),revision:store.git(['log','-1','--format=%H',at!,'--',entryPath(id)]).trim()}
  }
  type Status = 'revoked'|'forgotten'
  const sourcePath=(source:Source)=>'global/inactive-sources/'+digest(source.event_id)
  function reference(at:string|null,id:string) {
    if(!/^entry-[0-9a-f]{32}$/.test(id)) throw Error('memory_not_found')
    const body=file(at,entryPath(id))
    if(!body) throw Error('memory_not_found')
    const revision=store.git(['log','-1','--format=%H',at!,'--',entryPath(id)]).trim()
    if(body.startsWith('# Inactive memory reference\n')){
      return {id,revision,status:body.split('\n')[1] as Status}
    }
    const lines=body.split('\n')
    const card=JSON.parse(lines[1]!) as Card
    for(const source of card.candidate ? candidateSources(card.candidate) : [card.source]){
      const dependency=sourcePath(source)
      const blocked=file(at,dependency)
      if(!blocked) continue
      const states=JSON.parse(blocked) as Record<string,Status>
      // Candidates quote complete user events. A revoked excerpt can overlap that evidence.
      const state=states[digest(source.quote)] ?? (card.candidate ? Object.values(states)[0] : undefined)
      if(state) return {id,status:state,revision:store.git(['log','-1','--format=%H',at!,'--',dependency]).trim()}
    }
    return {...card,text:lines.slice(4).join('\n'),revision}
  }
  function visibleTopic(at:string|null,id:string) {
    const page=topic(at,id)
    return {...page,entries:page.entries.filter(key=>reference(at,key).status!=='forgotten')}
  }
  function directoryView(at:string|null) {
    return directoryAt(at).filter(t=>visibleTopic(at,t.id).entries.length)
  }
  function read(id:string) {
    const at=store.current()
    return id.startsWith('topic-')?visibleTopic(at,id):reference(at,id)
  }
  function search(query:string) {
    const at=store.current(),needle=query.trim().toLowerCase()
    if(!needle) throw Error('provide_search_text')
    const topics=directoryView(at).filter(t=>[t.id,t.title].some(v=>v.toLowerCase().includes(needle)))
    const members=new Set(topics.flatMap(t=>visibleTopic(at,t.id).entries))
    const paths=at?store.git(['ls-tree','-r','--name-only',at,'--','global/entries']).trim().split('\n').filter(Boolean):[]
    const entries=[]
    for(const path of paths){
      const e=reference(at,path.slice('global/entries/'.length,-3))
      if('status' in e){
        if(e.status==='revoked' && (e.id===needle || members.has(e.id))) entries.push({id:e.id,status:e.status})
      }else {
        const words=[e.id,e.title,e.text,...e.topics]
        if(e.candidate) words.push(e.candidate.scope,...candidateSources(e.candidate).map(source=>source.quote))
        const searchable=words.join(' ').toLowerCase()
        if(needle.split(/\s+/u).every(term=>searchable.includes(term))) entries.push({id:e.id,title:e.title,...(e.candidate?{kind:'candidate'}:{})})
      }
      if(entries.length===30) break
    }
    return {topics,entries}
  }
  type Basis = {id:string;revision:string}
  // Match work by its original messages, even when a later review selects fewer of them.
  function consolidationBasis(events:string[]) {
    const at=store.current()
    if(!at || !events.length) return []
    const keys=new Set(events)
    const paths=store.git(['ls-tree','-r','--name-only',at,'--','global/entries']).trim().split('\n').filter(Boolean)
    return paths.flatMap(path=>{
      const current=reference(at,path.slice('global/entries/'.length,-3))
      if('status' in current) return []
      // Only inspect the old provenance internally. Expose the current readable version.
      const candidate=current.candidate ?? (current.corrected_from ? entry(current.corrected_from,current.id).candidate : undefined)
      if(!candidate || !candidateSources(candidate).some(source=>keys.has(source.event_id))) return []
      return [{id:current.id,revision:current.revision,text:current.text,
        user_corrected:!!current.corrected_from}]
    })
  }
  function candidateEvidence(ids:string[]) {
    const at=store.current()
    return ids.flatMap(id=>{
      const current=reference(at,id)
      return 'candidate' in current && current.candidate ? candidateSources(current.candidate) : []
    })
  }
  function correction(at:string|null,basis:Basis[]) {
    for(const ref of basis){
      const current=reference(at,ref.id)
      if(current.revision!==ref.revision || 'corrected_from' in current || 'status' in current)
        return {outcome:'superseded',written:false,current}
    }
  }
  function update(args:Record<string,unknown>,operation:string,source:Source,candidate?:Candidate,basis:Basis[]=[]) {
    const {action,text}=args
    const restriction=action==='remove'?'forgotten':action==='revoke'?'revoked':undefined
    if(!operation||!source.event_id||!source.quote.trim()||(!restriction && (typeof text!=='string'||!text.trim()||!['add','replace'].includes(String(action))))) throw Error('invalid_account_memory_edit')
    store.init()
    const op='refs/operations/'+digest('global:'+operation)
    const message='Update account memory '+digest(JSON.stringify([operation,action,args.id,args.title,args.topics,text,args.revision,source,...(args.resolve_reference===true?[true]:[]),...(candidate?[candidate]:[])]))
    const id=action==='add'?'entry-'+digest(operation).slice(0,32):String(args.id)
    function replay(commit:string) {
      if(store.git(['show','-s','--format=%s',commit]).trim()!==message) throw Error('memory_operation_conflict')
      const current=store.current()
      const visible=reference(current,id)
      return visible.status?visible:entry(commit,id)
    }
    const existing=store.ref(op)
    if(existing) return replay(existing)
    const at=store.current()
    if(candidate && correction(at,basis)) throw Error('memory_version_conflict')
    if((candidate?candidateSources(candidate):[source]).some(item=>file(at,sourcePath(item)))) throw Error('memory_source_inactive')
    const previous=action==='add'?null:reference(at,id)
    if(previous ? args.revision!==previous.revision : args.revision && args.revision!=='empty') throw Error('memory_version_conflict')
    if(restriction && previous){
      if('status' in previous && (previous.status==='forgotten'||restriction==='revoked')) throw Error('memory_already_inactive')
      const files=new Map([[entryPath(id),'# Inactive memory reference\n'+restriction+'\n'+id]])
      // Include superseded source events from entries written before provenance tracking.
      for(const rev of store.git(['log','--format=%H',at!,'--',entryPath(id)]).trim().split('\n')){
        const body=file(rev,entryPath(id))
        if(!body.startsWith('---\n')) continue
        const historical=JSON.parse(body.split('\n')[1]!) as Card
        for(const prior of historical.candidate?candidateSources(historical.candidate):[historical.source]){
          const path=sourcePath(prior)
          const invalid=JSON.parse(files.get(path)??(file(at,path)||'{}')) as Record<string,Status>
          invalid[digest(prior.quote)]=restriction
          files.set(path,JSON.stringify(invalid))
        }
      }
      return replay(store.commitFiles(at,files,message,op))
    }
    if(previous && 'status' in previous) throw Error('memory_inactive')
    if(typeof text!=='string') throw Error('invalid_account_memory_edit')
    const raw=args.topics??previous?.topics
    if(!Array.isArray(raw)||!raw.length) throw Error('provide_related_topic_titles')
    const topics=[...new Set(raw.map(label))]
    const correctedFrom=!candidate && previous?.candidate ? previous.revision : previous?.corrected_from
    // A self-contained correction supplies its own authoritative wording. A reference
    // such as “use the second option” needs the resolved meaning alongside its source.
    const body=correctedFrom && !candidate && args.resolve_reference!==true ? source.quote.trim() : text.trim()
    const title=previous?.candidate && !candidate
      ? body.split(/\r?\n/)[0]!.slice(0,160).trim()
      : label(args.title??previous?.title)
    const card:Card={id,title,topics,source,...(correctedFrom?{corrected_from:correctedFrom}:{}),...(candidate?{candidate}:{})}
    const files=new Map([[entryPath(id),'---\n'+JSON.stringify(card)+'\n---\n\n'+body]])
    const titles=directoryAt(at).map(t=>t.title)
    for(const name of new Set([...(previous?.topics??[]),...topics])) {
      const tid=topicId(name),includes=topics.includes(name)
      if(includes===!!previous?.topics.includes(name)) continue
      let ids=titles.includes(name)?topic(at,tid).entries:[]
      ids=includes?[...ids,id]:ids.filter(i=>i!==id)
      files.set(topicPath(tid),'# '+name+'\n'+ids.map(i=>'- [['+i+']]').join('\n')+'\n')
      if(!titles.includes(name)) titles.push(name)
    }
    const index='# Topics\n'+titles.sort().map(t=>'- '+t).join('\n')+'\n'
    if(index!==file(at,'global/index.md')) files.set('global/index.md',index)
    return replay(store.commitFiles(at,files,message,op))
  }
  function propose(title:string,text:string,scope:string,commissions:Commission[],basis:Basis[]=[]){
    if(!scope.trim() || !commissions.some(group=>group.support.length)) throw Error('provide_scope_and_supporting_evidence')
    if(commissions.some(group=>!group.subject.trim() || !group.support.length && !group.contrary.length)) throw Error('provide_commission_and_evidence')
    const candidate:Candidate={kind:'candidate',scope,commissions}
    const sources=candidateSources(candidate)
    const ids=sources.map(source=>source.event_id)
    if(new Set(ids).size!==ids.length) throw Error('group_each_cited_event_into_one_commission')
    const operation='candidate:'+digest(JSON.stringify([sources[0]!.bot,...ids.sort()]))
    store.init()
    const superseded=correction(store.current(),basis)
    if(superseded) return superseded
    const existing=store.ref('refs/operations/'+digest('global:'+operation))
    if(existing) return reference(store.current(),'entry-'+digest(operation).slice(0,32))
    try {
      return update({action:'add',title,topics:['协作方式'],text},operation,sources[0]!,candidate,basis)
    } catch(error) {
      const changed=correction(store.current(),basis)
      if(changed) return changed
      throw error
    }
  }
  function reviseCandidate(basis:Basis,text:string,scope:string,operation:string,commissions?:Commission[],reason?:string) {
    if(!text.trim() || !scope.trim()) throw Error('provide_candidate_and_scope')
    const current=reference(store.current(),basis.id)
    const priorCommit=store.ref('refs/operations/'+digest('global:'+operation))
    if(priorCommit && priorCommit===current.revision){
      if(!('text' in current) || current.text!==text.trim() || current.candidate?.scope!==scope ||
        (commissions && (JSON.stringify(current.candidate.commissions)!==JSON.stringify(commissions) || current.candidate.revision_reason!==reason?.trim())))
        throw Error('memory_operation_conflict')
      return {outcome:'already_written',written:false,current}
    }
    if('status' in current || !current.candidate || current.revision!==basis.revision)
      return {outcome:'superseded',written:false,current}
    let candidate={...current.candidate,scope}
    if(commissions){
      const existing=new Set(candidateSources(current.candidate).map(row=>row.event_id))
      const items=commissions.flatMap(group=>[...group.support,...group.contrary])
      const ids=new Set(items.map(row=>row.event_id))
      if(items.length!==ids.size || commissions.some(group=>!group.subject.trim() || !(group.support.length+group.contrary.length)))
        throw Error('group_each_cited_event_into_one_commission')
      if(!items.some(row=>!existing.has(row.event_id))) return {outcome:'no_new_evidence',written:false,current}
      if([...existing].some(id=>!ids.has(id)) || !commissions.some(group=>group.support.length) || !reason?.trim())
        throw Error('include_previous_sources_and_explain_the_revision')
      candidate={...candidate,commissions,revision_reason:reason.trim()}
    } else if(current.candidate.revision_reason){
      return {outcome:'no_new_evidence',written:false,current}
    }
    try {
      const saved=update({action:'replace',id:basis.id,revision:basis.revision,text},operation,current.source,
        candidate,[basis])
      return {outcome:'saved',written:true,current:saved}
    } catch(error) {
      const changed=correction(store.current(),[basis])
      if(changed) return changed
      throw error
    }
  }
  function refresh(applied:AppliedMemory[]):AppliedMemory[] {
    const at=store.current()
    return applied.map(prior=>{
      const item=reference(at,prior.id)
      return 'status' in item?item:{id:item.id,revision:item.revision,text:item.text}
    })
  }
  function historical(refs:AppliedMemory[]) {
    const at=store.current()
    return refs.map(ref=>{
      const state=reference(at,ref.id).status
      return state?{id:ref.id,revision:ref.revision,status:state}:ref
    })
  }
  function listAll() {
    const at=store.current()
    if(!at) return []
    const paths=store.git(['ls-tree','-r','--name-only',at,'--','global/entries']).trim().split('\n').filter(Boolean)
    const items:Array<{id:string;title:string;topics:string[];text:string;revision:string;isCandidate:boolean}>=[]
    for(const p of paths){
      const id=p.slice('global/entries/'.length,-3)
      try {
        const ref=reference(at,id)
        if('status' in ref) continue
        items.push({
          id:ref.id,
          title:ref.title,
          topics:ref.topics,
          text:ref.text,
          revision:ref.revision,
          isCandidate:!!ref.candidate,
        })
      } catch { /* skip malformed */ }
    }
    return items
  }
  return {reviseCandidate,candidateEvidence,consolidationBasis,propose,historical,refresh,directory:()=>directoryView(store.current()),listAll,read,search,update}
}
