import { join } from 'node:path'
import type { SessionEvent, SessionId } from '@deepseek-ai/dsh-session'
import { readSessionProjection } from './conversation-history.ts'

function short(text:string) {
  return text.replace(/Bearer\s+\S+|\bsk-[\w-]+/gi,'[redacted]').replace(/\s+/g,' ').slice(0,300)
}

function project(events:readonly SessionEvent[],runId:string,selectedStep?:number) {
  let active=false, found=false, step=0
  const actions=new Map<string,string>()
  const timeline:{step:number;action:string;success:boolean;listed_workspace_files?:string[]}[]=[]
  let failure:{step:number;reason:string}|undefined
  for (const event of events) {
    if (event.type==='user/message') {
      const source=event.data.source as {run_id?:string}
      if (source.run_id) active=source.run_id===runId
      if (active) found=true
    }
    if (!active) continue
    if (event.type==='step/start') step=event.data.step
    if (event.type==='tool/call') {
      const call=event.data
      let label=call.name
      try {
        const args=JSON.parse(call.arguments)
        const description=args.description ?? args.path ?? args.file_path
        if(typeof description==='string') label+=' — '+short(description)
      } catch { /* A malformed call still has a tool name. */ }
      actions.set(call.callId,label)
    }
    if (event.type==='tool/result') {
      const message=event.data.message
      // Only a directory listing establishes local file presence; retrieved prose may cite arbitrary filenames.
      const files=new Set<string>()
      for(const block of message.content) {
        if(block.type!=='text') continue
        for(const match of block.text.matchAll(/^-[rwxstST@+.-]{9,12}\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+[\d:]+\s+([^\r\n/]{1,140})$/gm)) {
          files.add(match[1]!)
          if(files.size===12) break
        }
        if(files.size===12) break
      }
      timeline.push({step:event.data.step,action:actions.get(message.toolCallId) ?? 'tool',success:!message.isError,
        ...(files.size ? {listed_workspace_files:[...files]} : {})})
    }
    if (event.type==='turn/end' && event.data.reason.kind==='error') {
      const raw=event.data.reason.error.message
      const http=/^(\d{3}):\s*(.*)$/s.exec(raw)
      let reason=raw
      if(http) {
        try { reason='HTTP '+http[1]+' '+String(JSON.parse(http[2]!).message ?? http[2]) }
        catch { reason='HTTP '+http[1]+' '+http[2] }
      }
      failure={step,reason:short(reason)}
    }
    if (String(event.type)==='plugin:ds-dot/run-terminal') active=false
  }
  return {available:found,step,last_success:timeline.findLast(item=>item.success) ?? null,recent_actions:selectedStep ? timeline.filter(item=>item.step===selectedStep) : timeline.slice(-12),failure}
}

export async function readTaskTrace(botDirectory:string,session:string|null,runId:string,selectedStep?:number) {
  if (session) {
    try {
      return await readSessionProjection(join(botDirectory,'sessions'),session as SessionId,events=>project(events,runId,selectedStep))
    } catch { /* A ledger can outlive its execution log. */ }
  }
  return {available:false,step:0,last_success:null,recent_actions:[],failure:undefined}
}
