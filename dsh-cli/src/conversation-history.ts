import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { deliveredFiles, readBinding } from '@personal-agent/dsh-personal-agent/main-conversation'
import { pluginRecordOf, type SessionEvent, type SessionId } from '@deepseek-ai/dsh-session'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import { EventInbox } from './event-inbox.ts'
import { productDirectories } from './product-home.ts'

import type { Snapshot } from '../../gateway/lib/history.js'

function visibleMessages(events: readonly SessionEvent[]) {
  const messages: Snapshot['messages'] = []
  const failedIds = new Set<string>()
  const failedRuns=new Map<string,string>()
  let memberIds:string[]=[]
  let runId:string|undefined
  let clientId: string | undefined
  const delivered = new Map<string, NonNullable<Snapshot['messages'][number]['attachments']>[number]>()
  let answer = ''
  for (const e of events) {
    const record=pluginRecordOf(e)
    if (record?.type==='plugin:ds-dot/run-terminal') {
      const terminal=record.data as import('@personal-agent/dsh-personal-agent/main-conversation').RunTerminal
      if (terminal.run_id!==runId || terminal.event_ids.length!==memberIds.length || terminal.event_ids.some((id,i)=>id!==memberIds[i])) continue
      if (terminal.status==='completed') {
        messages.push({received_at:new Date(e.time).toISOString(),seq:e.seq,role:'assistant',run_id:terminal.run_id,text:terminal.text, ...(terminal.output ? {output:terminal.output} : {}),
          ...(terminal.attachments?.length ? {attachments:terminal.attachments} : {}),
          ...(clientId ? {client_message_id:clientId} : {})})
      } else failedRuns.set(terminal.run_id,terminal.failure_code ?? 'chat_failed')
      runId=undefined
      clientId=undefined
      continue
    }
    for (const file of deliveredFiles(e)) delivered.set(file.attachment_id, file)
    if (e.type === 'user/message' && e.surfaceOp === 'append' && (e.data.source.kind === 'user' || e.data.source.kind === 'ds-dot.inbox')) {
      const text = e.data.content.filter(b => b.type === 'text').map(b => b.text).join('')
      const source = e.data.source as { client_message_id?: string; attachments?: Snapshot['messages'][number]['attachments'] }
      const batch=e.data.source as {run_id?:string;inputs?:{event_id:string;client_message_id?:string;text:string;attachments?:typeof source.attachments}[]}
      if (e.data.source.kind==='ds-dot.inbox' && !batch.run_id) continue
      memberIds=batch.inputs?.map(input=>input.event_id) ?? []
      runId=batch.run_id
      clientId = source.client_message_id
      if (e.data.source.kind==='ds-dot.inbox') continue
      if (runId && batch.inputs?.length) {
        clientId=batch.inputs.length===1 ? batch.inputs[0]!.client_message_id : undefined
        for (const [index,input] of batch.inputs.entries()) messages.push({
          received_at:new Date(e.time).toISOString(),seq:index ? e.seq+'.'+index : e.seq, role:'user',run_id:runId,event_id:input.event_id,text:input.text,
          ...(input.client_message_id ? {client_message_id:input.client_message_id} : {}),
          ...(input.attachments?.length ? {attachments:input.attachments} : {})
        })
        continue
      }
      const attachments = source.attachments
      if (text || attachments?.length) messages.push({ received_at:new Date(e.time).toISOString(), seq: e.seq, role: 'user', text, ...(clientId ? {client_message_id: clientId} : {}), ...(attachments ? { attachments } : {}) })
    } else if (e.type === 'turn/start') {
      delivered.clear()
      answer = ''

    } else if (e.type === 'assistant/message' && e.surfaceOp === 'append') {
      const text = e.data.message.content.filter(b => b.type === 'text').map(b => b.text).join('')
      if (text) answer = text
    } else if (e.type === 'turn/end' && !runId) {
      if (e.data.reason?.kind === 'completed' && (answer.trim() || delivered.size)) messages.push({ received_at:new Date(e.time).toISOString(), seq: e.seq, role: 'assistant', text: answer, ...(runId?{run_id:runId}:{}), ...(delivered.size ? {attachments:[...delivered.values()]} : {}), ...(clientId ? {client_message_id: clientId} : {}) })
      if (clientId && e.data.reason?.kind === 'error') failedIds.add(clientId)
      runId=undefined
      clientId = undefined
      answer = ''
    }
  }
  return { messages, failedIds, failedRuns }
}

async function readLog<T>(root: string, id: SessionId, compression: jsonl.JsonlCompression, project:(events:readonly SessionEvent[])=>T) {
  const ctx = new Context()
  try {
    await ctx.plugin(jsonl, { root, compression }).await()
    await using handle = await ctx.get('sessionPersistence')!.open(id, 'read')
    return project((await handle.read()).events)
  } finally { await ctx.fiber.dispose() }
}

export async function readSessionProjection<T>(root:string,id:SessionId,project:(events:readonly SessionEvent[])=>T) {
  try { return await readLog(root,id,'zstd',project) } catch (error) {
    if (!(error instanceof Error) || !error.message.includes('backend is configured for compression')) throw error
    return readLog(root,id,'none',project)
  }
}

export async function readRunHistory(botDirectory: string, sessionId: string): Promise<Snapshot> {
  const messages = await readSessionProjection(join(botDirectory, 'sessions'), sessionId as SessionId, visibleMessages)
  return { sessionId, ...messages }
}

/** A replaced/imported native log restarts its offsets. Prior log epochs must
 * precede the current log, rather than sorting new replies into old history.
 * Run creation order distinguishes a reset from late dispatch of an older event.
 */
export function conversationAnchors(rows: readonly Record<string, unknown>[]) {
  const runs = [...new Map(rows.map(row => [String(row.id), row])).values()]
    .sort((a, b) => Number(a.run_order) - Number(b.run_order))
  let previous = 0
  let epochStart = -Infinity
  for (const row of runs) {
    const anchor = Number(row.history_anchor)
    if (anchor < previous) epochStart = Number(row.run_order)
    previous = anchor
  }
  return new Map(runs.map(row => [String(row.id),
    Number(row.run_order) < epochStart ? 0 : Number(row.history_anchor)]))
}

export async function readConversationHistory(root: string, accountId: string, botId: string, recovery=false,taskId?:string) {
  const { botDirectory } = productDirectories(root, accountId, botId)
  const binding = await readBinding(join(botDirectory, taskId ? 'task-'+taskId+'.json' : 'main-conversation.json'))
  if (!binding) return { sessionId: null, messages: [] }
  const storage = join(botDirectory, 'sessions')
  const id = binding.sessionId as SessionId
  try {
    const messages=await readSessionProjection(storage,id,visibleMessages)
    if (!recovery) {
      using inbox=new EventInbox(productDirectories(root,accountId,botId))
      const visible:Snapshot['messages']=[]
      for (const message of messages.messages) {
        if (!message.output || !message.run_id) { visible.push(message); continue }
        const group=inbox.group(message.run_id)
        if (group) visible.push({...message,group})
        else if (inbox.run(message.run_id).run.status!=='completed' || message.output.messages.length) break
      }
      // Drafts never enter the Harness log. Interleave durable response turns at their
      // captured log offsets, retaining old message IDs and cursor positions.
      const entries:{anchor:number;order:number;reply:boolean;message:Snapshot['messages'][number]}[]=[]
      const published=new Set<string>()
      const quickSeen=new Set<string>()
      const historyRows = inbox.immediateHistory()
      const anchors = conversationAnchors(historyRows)
      for (const row of historyRows) {
        const runId=String(row.id),anchor=anchors.get(runId)!
        if (row.type==='chat.message') entries.push({anchor,order:Number(row.sequence),reply:false,message:{
          seq:'user.'+row.sequence,role:'user',run_id:runId,event_id:String(row.event_id),received_at:String(row.received_at),
          ...(row.attachments ? {attachments:JSON.parse(String(row.attachments))} : {}),
          ...(row.quote ? {quote:JSON.parse(String(row.quote))} : {}),
          text:String(row.text),...(row.tagged ? {client_message_id:String(row.source_event_id)} : {})
        }})
        if(row.quick_group && !quickSeen.has(runId)){
          quickSeen.add(runId)
          const quick=inbox.group(runId,'quick')
          if(quick){
            const item=quick.items[0]!,part=item.parts[0]!
            entries.push({anchor,order:Number(item.message_id.split('.').at(-1)),reply:true,message:{
              seq:item.message_id.slice(id.length+1),role:'assistant',run_id:runId,group:quick,text:part.type==='text'?part.text:''
            }})
          }
        }
        if (!row.result || published.has(runId)) continue
        const group=inbox.group(runId)
        if (!group) continue
        published.add(runId)
        const item=group.items[0]!
        const attachments=group.items.flatMap(i=>i.parts).flatMap(p=>p.type==='attachment'?[p.attachment]:[])
        entries.push({anchor,order:Number(row.published_after ?? row.sequence),reply:true,message:{
          seq:item.message_id.slice(id.length+1),role:'assistant',run_id:runId,group,
          text:group.items.map(i=>i.parts.map(p=>p.type==='text' ? p.text : '').join('')).join('\n\n'),...(attachments.length?{attachments}:{})
        }})
      }
      for (const row of inbox.interactions.history()) {
        const run = String(row.run_id), order = Number(row.after_sequence)
        const group = inbox.group(run, String(row.output_key))
        if (!group) continue
        const part = group.items[0]!.parts[0]!
        const anchor = anchors.get(run) ?? entries.findLast(entry => entry.order <= order)?.anchor ?? 0
        entries.push({anchor,order,reply:true,message:{seq:String(row.output_key),role:'assistant',run_id:run,group,
          received_at:String(row.published_at),text:part.type==='text' ? part.text : ''}})
      }
      entries.sort((a,b)=>a.anchor-b.anchor || a.order-b.order || Number(a.reply)-Number(b.reply) || (a.message.group?.sequence ?? 0)-(b.message.group?.sequence ?? 0))
      let index=0
      messages.messages=[]
      for (const entry of entries) {
        while (index<visible.length && Number(String(visible[index]!.seq).split('.')[0])<entry.anchor) messages.messages.push(visible[index++]!)
        messages.messages.push(entry.message)
      }
      for (;index<visible.length;index++) messages.messages.push(visible[index]!)
    }
    return { sessionId: id, ...messages }
  } catch (error) {
    if (binding.state === 'creating' && error instanceof SessionPersistenceNotFoundError) return { sessionId: id, messages: [] }
    throw error
  }
}
