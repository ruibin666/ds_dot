import type {} from '@personal-agent/dsh-native-capabilities'
import type { Context } from '@deepseek-ai/cordis'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'

export interface BashApprovalHooks {
  mode: 'ask' | 'deny' | 'allow'
  suspend(summary: string, detail: string, snapshot: string, inputCount?: number, toolName?: string): void
  resume?: { snapshot: string; decision: 'approved' | 'denied' | 'expired' | 'answered'; note: string }
  consume(): boolean
}

export function receiptFailure(code: string) {
  switch (code) {
    case 'MISSING_CREDENTIAL':
    case 'ACCOUNT_SIGN_IN_REQUIRED':
      return 'provider_credential_missing'
    case 'AUTH': case 'INVALID_CREDENTIAL': return 'provider_auth_rejected'
    case 'QUOTA': return 'provider_quota'
    case 'RATE_LIMIT': return 'provider_rate_limited'
    default: return 'chat_failed'
  }
}

export type RunTerminal = {
  failure_code?:ReturnType<typeof receiptFailure>
  output?:{version:1;messages:string[]}
  run_id:string
  event_ids:string[]
  status:'completed'|'failed'
  text:string
  attachments?:import('./present.ts').DeliveredFile[]
}
declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    'plugin:ds-dot/run-terminal': RunTerminal
  }
}

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'ds-dot.inbox': {kind:'ds-dot.inbox'}
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    mainConversationFile: string
    workspacePartition: () => Promise<string>
    publishOutput: (path: string) => Promise<import('./present.ts').DeliveredFile>
    reportChatResult: (session: string, text: string, attachments?: import('./present.ts').DeliveredFile[]) => void
    inboxRun: {
      claimedAt?: string
      reviseCandidate?:(id:string,text:string,scope:string,commissions:{subject:string;support:number[];contrary:number[]}[]|undefined,reason:string|undefined)=>unknown
      proposeCandidate?:(title:string,text:string,scope:string,commissions:{subject:string;support:number[];contrary:number[]}[])=>unknown
      reviewRequired?:()=>boolean
      checkpoint?:(callId:string, kind:'progress'|'continue'|'waiting_user'|'complete',text:string,next:string,files:import('./present.ts').DeliveredFile[])=>unknown
      taskUpdates?:(seal:boolean)=>string[]
      askUser?:(question:string,snapshot:string)=>void
      bashApproval?: BashApprovalHooks
      response?: import('./immediate-response.ts').ImmediateResponse
      id:string
      createEvent:(callId:string,instruction:string,request:{dispatch_mode?:unknown;dispatch_value?:unknown})=>unknown
      inputs: {internal?:boolean;event_id:string; client_message_id?:string; text:string; attachments: Context['gatewayAttachments']}[]
      beginTerminal:()=>void
      publish:(session:string,text:string,attachments:import('./present.ts').DeliveredFile[]|undefined,decision:NonNullable<RunTerminal['output']>,seq:number)=>unknown
      bind: (session:string)=>void
      fail: (code:string,terminalFlushed?:boolean)=>void
    }
    gatewayClientId: string
    gatewayAttachments: readonly {
      part: Exclude<import('@deepseek-ai/dsh-attachment').AdmittedPromptContentPart, {type: 'text'}>
      meta: { attachment_id: string; name: string; media_type: string; size: number; sha256: string }
    }[]
  }
}

interface Binding { sessionId: string; state: 'creating' | 'ready' }

export async function saveBinding(file: string, binding: Binding) {
  await writeFileAtomic(file, JSON.stringify(binding) + '\n', { mode: 0o600 })
}

export async function readBinding(file: string): Promise<Binding | undefined> {
  let contents
  try { contents = await readFile(file, 'utf8') } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    return undefined
  }
  const binding = JSON.parse(contents)
  if (!binding || typeof binding.sessionId !== 'string' || !/^session-[0-9a-f-]{36}$/.test(binding.sessionId)
      || !['creating', 'ready'].includes(binding.state)) throw new Error('Invalid main conversation binding: ' + file)
  return binding
}

/** Caller holds the account lock. Reserve the ID before creating any session files. */
export async function mainBinding(file: string, requested?: string): Promise<Binding> {
  const binding = await readBinding(file)
  if (!binding) {
    if (requested !== undefined) throw new Error('No main conversation is bound yet; omit --session-id on first use')
    const binding = { sessionId: 'session-' + randomUUID(), state: 'creating' } as const
    await saveBinding(file, binding)
    return binding
  }
  if (requested !== undefined && requested !== binding.sessionId) throw new Error('Requested session is not the account main conversation')
  return binding
}

export { deliveredFiles } from './present.ts'
