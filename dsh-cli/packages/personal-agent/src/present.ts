import { userInputPurpose, userInputTool } from './tools/user-input.ts'
import { resolve } from 'node:path'
import type {} from '@deepseek-ai/dsh-working-directory'
import { appendPluginRecord, pluginRecordOf, type SessionEvent } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, ToolArgsError } from '@deepseek-ai/dsh-tools'

export type DeliveredFile = { attachment_id: string; name: string; media_type: string; size: number; sha256: string }

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:ds-dot/files-delivered': { attachments: DeliveredFile[] }
  }
}

export function registerPresent(ctx: Context, publish: Context['publishOutput'], onPresent?:(id:string,files:DeliveredFile[])=>void) {
  ctx.tools.register(defineTool({
    name: 'present',
    description: 'Deliver finished files from the account workspace as downloadable snapshots in your reply. Use when the requested deliverable includes the file itself. Reading or editing a workspace file does not by itself request delivery.',
    parameters: { files: { type: 'array', required: true, items: {
      type: 'object', additionalProperties: false, properties: { path: { type: 'string', required: true, description: 'Absolute or relative to the current working directory.' } },
    } } },
    output: { schema: {type:'string'}, render: (_args, text) => [{type:'text',text}] },
    async execute({files}, exec) {
      if (!exec.agent || files.length < 1 || files.length > 8) throw new ToolArgsError(['Present 1 to 8 workspace files.'])
      const attachments = []
      for (const file of files) attachments.push(await publish(resolve(ctx.workingDirectory.get(exec.agent.session), file.path)))
      exec.signal.throwIfAborted()
      appendPluginRecord(exec.agent.session, 'plugin:ds-dot/files-delivered', {attachments})
      onPresent?.(exec.agent.id,attachments)
      return 'Delivered: ' + attachments.map(file => file.name).join(', ')
    },
  }))
}

export function deliveredFiles(event: SessionEvent): DeliveredFile[] {
  const record = pluginRecordOf(event)
  if (record?.type !== 'plugin:ds-dot/files-delivered') return []
  const data = record.data
  if (!data || typeof data !== 'object' || !('attachments' in data) || !Array.isArray(data.attachments)) return []
  return data.attachments.filter((file): file is DeliveredFile =>
    file && typeof file.name === 'string' && typeof file.media_type === 'string' && Number.isSafeInteger(file.size)
    && typeof file.attachment_id === 'string' && /^[a-f0-9]{64}$/.test(file.attachment_id)
    && typeof file.sha256 === 'string' && /^[a-f0-9]{64}$/.test(file.sha256))
}

export function registerReply(ctx:Context, sessionId:string, stage:(messages:string[])=>void) {
  ctx.tools.register(defineTool({
    name:'compose_reply',
    description:'Stage the final reply to the user. To send separate chat messages, supply them in order. To finish silently, pass an empty list. Submit user-visible content through this tool. Only the last staged decision is published after successful completion. In background task executions, first record task_checkpoint complete for verified completion or continue for unfinished work; composing a reply alone never completes the task.',
    parameters:{messages:{type:'array',required:true,items:{type:'string'}}},
    output:{schema:{type:'string'},render:(_args,text)=>[{type:'text',text}]},
    async execute({messages},exec) {
      if (exec.agent?.id!==sessionId || messages.length>16 || messages.some(text=>!text.trim()) ||
        Buffer.byteLength(messages.join('\n\n'))>65536) throw new ToolArgsError(['Expected up to 16 nonblank messages, 64 KiB total, from the main agent.'])
      stage([...messages])
      return 'Final output staged.'
    }
  }))
}

export function registerInboxEvent(ctx:Context,sessionId:string,run:Context['inboxRun']) {
  ctx.tools.register(defineTool({
    name:'create_inbox_event',
    description:'Queue a follow-up for this bot. scheduled uses a local calendar time; delayed counts seconds from acceptance. The follow-up will run in the same main conversation.',
    parameters:{
      instruction:{type:'string',required:true},
      dispatch_mode:{type:'string',enum:['immediate','batch','scheduled','delayed']},
      dispatch_value:{oneOf:[{type:'integer'},{type:'object',additionalProperties:false,properties:{
        D:{type:'string',required:true,description:'YYYY-MM-DD'},H:{type:'integer',required:true},M:{type:'integer',required:true},time_zone:{type:'string'}
      }}]}
    },
    output:{schema:{type:'string'},render:(_args,text)=>[{type:'text',text}]},
    async execute({instruction,dispatch_mode,dispatch_value},exec) {
      if (exec.agent?.id!==sessionId) throw new ToolArgsError(['Only the main agent can create a follow-up.'])
      return JSON.stringify(run.createEvent(exec.callId,instruction,{dispatch_mode,dispatch_value}))
    }
  }))
}

export function registerTaskCheckpoint(ctx:Context, sessionId:string,
  checkpoint:NonNullable<Context['inboxRun']['checkpoint']>, publish:Context['publishOutput'] | undefined,
  beforeComplete?: () => void, ask?: (question:string, snapshot:string)=>void) {
  if (ask) ctx.tools.register(defineTool({
    name:userInputTool.name,
    description:userInputPurpose,
    parameters:{operation:{type:'string',required:true,enum:['clarify']},question:{type:'string',required:true,description:'One natural question in the user’s language.'}},
    output:{schema:{type:'string'},render:(_args,text)=>[{type:'text',text}]},
    async execute({operation,question},exec) {
      if (!exec.agent || exec.agent.id!==sessionId || operation!=='clarify') throw new ToolArgsError(['Question belongs to another task'])
      ask(question,JSON.stringify({sessionId,cwd:ctx.workingDirectory.get(exec.agent.session),
        call:{type:'tool-call',id:exec.callId,name:'request_user_input',arguments:JSON.stringify({operation,question})}}))
      exec.agent.cancel({kind:'hook',reason:'Waiting for user input'})
      return 'Waiting for user input'
    }
  }))
  ctx.tools.register(defineTool({
    name:'task_checkpoint',
    description:'Record verified task progress. Call progress at meaningful milestones, then keep working. Use continue before ending this execution if more work remains, use request_user_input for an indispensable user decision, or complete with the actual final deliverable. For incomplete or waiting_user handoffs, state clearly: (1) completed steps, (2) verifiable evidence/files obtained, and (3) the exact decision or missing input needed in `next`. Files are optional immutable workspace snapshots sent with this update.',
    parameters:{
      kind:{type:'string',required:true,enum:['progress','continue','waiting_user','complete']},
      text:{type:'string',required:true,description:'User-visible verified results, or the precise question requiring a user answer.'},
      next:{type:'string',description:'Required for unfinished work. Give a concrete next action or the information needed from the user.'},
      files:{type:'array',items:{type:'string'},description:'Files requested as deliverables of the current commission. A report about past deliveries can identify those files in text.'}
    },
    output:{schema:{type:'string'},render:(_args,text)=>[{type:'text',text}]},
    async execute({kind,text,next,files},exec) {
      if (exec.agent?.id!==sessionId || !text.trim() || (kind!=='complete' && !next?.trim()) ||
          (files?.length ?? 0)>8 || Buffer.byteLength(text+(next ?? ''))>65536)
        throw new ToolArgsError(['Provide a checkpoint summary and a next action for unfinished work, with at most 8 files.'])
      if (kind === 'waiting_user' && ask) throw new ToolArgsError(['Ask the indispensable question with request_user_input'])
      if (kind === 'complete') beforeComplete?.()
      const attachments:DeliveredFile[]=[]
      for (const path of files ?? []) {
        if (!publish) throw new ToolArgsError(['Workspace attachment delivery is unavailable.'])
        attachments.push(await publish(resolve(ctx.workingDirectory.get(exec.agent.session), path)))
      }
      exec.signal.throwIfAborted()
      const record=checkpoint(exec.callId,kind,text.trim(),next?.trim() ?? '',attachments)
      return JSON.stringify({checkpoint:record,instruction:kind==='progress' ? 'Continue working on the original goal.' : 'End this execution now.'})
    }
  }))
}
