export const chatSource = 'ds-dot.chat'

export class InboxError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export type Fields = Record<string, unknown>

export type Attachment = {
  attachment_id: string
  name: string
  media_type: string
  size: number
  sha256: string
}

export type AppliedMemoryRef = {
  id: string
  revision: string
  text?: string | undefined
  status?: 'revoked' | 'forgotten'
}

export type Handoff = {
  stop?: boolean
  candidate_ids?: string[]
  evidence_work_ids?: string[]
  applied_memory?: AppliedMemoryRef[]
  instruction: string
  event_ids: string[]
  task_id?: string
  review_conflict?: boolean
}

export type Run = {
  task_id: string | null
  output_decision: 'silent' | 'published' | null
  id: string
  bot_id: string
  session_id: string | null
  status: string
  claimed_at: string
  started_at: string | null
  finished_at: string | null
  error_code: string | null
  result: string | null
  worker_pid: number | null
}

export type InboxOwner = {
  accountDirectory: string
  botDirectory: string
}

export type SourceInput = {
  id: string
  kind: string
  display_name: string
  external_ref?: string | null
}

export type EventInput = {
  source_id: string
  source_event_id: string
  type: string
  payload: Record<string, unknown>
  schema_version?: number
  occurred_at?: string | null
  subject?: string | null
}

export type InboxEvent = Required<EventInput> & {
  id: string
  sequence: number
  bot_id: string
  account_id: string
  received_at: string
}

export type DispatchRequest = {
  dispatch_mode?: unknown
  dispatch_value?: unknown
}

export type Ingress = 'gateway' | 'internal'

export type Decision = {
  version: 1
  messages: string[]
}

export type Result = {
  session_id: string
  text: string
  attachments?: Attachment[]
}

export type OutboxPart =
  | { type: 'text'; text: string }
  | { type: 'attachment'; attachment: Attachment }

export type OutboxGroup = {
  created_at?: string
  group_id: string
  run_id: string
  sequence: number
  items: {
    message_id: string
    position: number
    kind: 'message'
    parts: OutboxPart[]
  }[]
}

export type CheckpointKind = 'progress' | 'continue' | 'waiting_user' | 'complete'
export type TaskStatus = 'queued' | 'running' | 'waiting_user' | 'completed' | 'failed' | 'unconfirmed'

export type TaskState = {
  task_id: string
  bot_id: string
  goal: string
  status: TaskStatus
  version: number
  execution_run_id: string
  text: string
  next: string
  updated_at: string
}

export function object(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InboxError(400, 'invalid_request', 'Expected a JSON object')
  }
  return value as Fields
}

export function label(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new InboxError(400, 'invalid_request', 'Invalid ' + name)
  }
  return value
}

// Object member order is insignificant for idempotency. Array order is significant.
export function normalized(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) {
    return value
  }
  if (Array.isArray(value)) return Array.from(value, normalized)
  if (typeof value === 'object' && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map(key => [key, normalized((value as Fields)[key])]),
    )
  }
  throw new InboxError(400, 'invalid_request', 'Expected JSON data in payload')
}

export function fields(body: Fields, allowed: string[]) {
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) {
      throw new InboxError(400, 'invalid_request', 'Unexpected field: ' + key)
    }
  }
}

export function decodeEvent(row: Fields): InboxEvent {
  return { ...row, payload: JSON.parse(String(row.payload)) } as InboxEvent
}
