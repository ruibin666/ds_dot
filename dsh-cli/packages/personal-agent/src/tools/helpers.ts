import type { Context } from '@deepseek-ai/cordis'
import type { AppliedMemory } from '../../../../../memory/lib/global.js'
import type { ImmediateResponse, ResponseInput, TaskOperation, TaskSnapshot } from '../immediate-response.ts'

export class HandoffValidationError extends Error {}

export const nativeNames = new Set([
  'glob',
  'grep',
  'read',
  'read_image',
  'write',
  'edit',
  'bash',
  'working_directory',
  'web_search',
  'web_fetch',
  'present',
])

export const recordedNames = new Set(['write', 'edit', 'bash', 'present'])

export const canReceiveInput = (task: TaskSnapshot) =>
  ['queued', 'running', 'waiting_user'].includes(task.status) || (task.status === 'completed' && !!task.final_pending)

const statusLabels: Record<string, string> = {
  stopped: '用户已叫停',
  queued: '排队中',
  running: '执行中',
  waiting_user: '等待你回复',
  completed: '已完成',
  failed: '失败',
  unconfirmed: '结果待核实',
}

export function describeTasks(tasks: TaskSnapshot[], ids: string[]) {
  if (!ids.length) return '当前没有进行中的任务。'
  return ids
    .map(id => {
      const task = tasks.find(row => row.task_id === id)
      if (!task) return '无法读取任务 ' + id + ' 的当前状态。'
      return [
        task.task_id + '（' + (statusLabels[task.status] ?? '状态待核实') + '）',
        task.text && '最近记录：' + task.text,
        task.next && '下一步：' + task.next,
        task.attachments?.length && '已交付附件：' + task.attachments.map(a => a.name + '（' + a.attachment_id + '）').join('、'),
        task.updated_at && '更新时间：' + task.updated_at,
      ]
        .filter(Boolean)
        .join('\n')
    })
    .join('\n\n')
}

export function statusFor(response: ImmediateResponse, ids: unknown) {
  const tasks = response.tasks()
  if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !tasks.some(t => t.task_id === id))) {
    throw new HandoffValidationError('unknown_task_id')
  }
  return describeTasks(tasks, ids.length ? [...new Set<string>(ids)] : tasks.filter(canReceiveInput).map(t => t.task_id))
}

// Some provider adapters serialize tool requests as text on a text-only route.
export function containsToolEnvelope(text: string) {
  return /<\/?[|｜]+\s*DSML[|｜]+\s*(?:calls|invoke|parameter)\b/i.test(text)
}

export function readComposition(raw: string): string[] {
  const messages = JSON.parse(raw)?.messages
  if (
    !Array.isArray(messages) ||
    !messages.length ||
    messages.length > 16 ||
    messages.some(text => typeof text !== 'string' || !text.trim() || containsToolEnvelope(text)) ||
    Buffer.byteLength(messages.join('\n\n')) > 65536
  ) {
    throw new HandoffValidationError('invalid_reply')
  }
  return messages.map(m => m.trim())
}

export function errorReason(error: unknown) {
  if (error instanceof HandoffValidationError || (error instanceof Error && error.name === 'InteractionError')) return error.message
  if (error instanceof Error && error.message === 'Unknown task') return 'unknown_task_id'
  if (error instanceof Error && ['operation_key_already_used', 'unknown_task_id', 'response_changed_or_expired'].includes(error.message)) {
    return error.message
  }
  if (error instanceof Error && error.constructor.name === 'ScheduleError') return error.message
  if (
    error instanceof Error &&
    /^(?:memory_[a-z_0-9]+(?:: read the current note before editing)?|provide_related_topic_titles|invalid_account_memory_edit|invalid_memory_label)$/.test(
      error.message,
    )
  ) {
    return error.message
  }
  if (error instanceof Error && error.message === 'invalid_memory_edit') {
    return 'For this_bot use action and the snapshot revision, plus text for add/replace and old_text for replace/remove.'
  }
  if (error instanceof SyntaxError) return 'invalid_json'
  const code = (error as { code?: unknown })?.code
  return typeof code === 'string' && /^[A-Z_0-9]{1,64}$/.test(code) ? code : 'operation_failed'
}

export function submitOperation(
  response: ImmediateResponse,
  inputs: ResponseInput[],
  raw: TaskOperation & { operation_key?: string; summary?: string; memory_ids?: string[] },
  observed: Map<string, AppliedMemory>,
  candidates: Set<string>,
) {
  if (!raw || typeof raw.instruction !== 'string' || !raw.instruction.trim()) {
    throw new HandoffValidationError('invalid_instruction')
  }
  const eventIds =
    Array.isArray(raw.event_ids) && raw.event_ids.length ? raw.event_ids : inputs.map(e => e.event_id)
  if (!eventIds.length || eventIds.some(id => !inputs.some(e => e.event_id === id))) {
    throw new HandoffValidationError('unknown_event_id')
  }
  if (new Set(eventIds).size !== eventIds.length) throw new HandoffValidationError('duplicate_event_id')
  if (raw.operation_key !== undefined && (typeof raw.operation_key !== 'string' || !raw.operation_key.trim())) {
    throw new HandoffValidationError('invalid_operation_key')
  }
  const requested = Array.isArray(raw.memory_ids) ? raw.memory_ids : []
  const candidateIds = [
    ...new Set([
      ...(Array.isArray(raw.candidate_ids) ? raw.candidate_ids.filter(id => candidates.has(id)) : []),
      ...requested.filter(id => candidates.has(id)),
      ...[...candidates].filter(id => raw.instruction.includes(id)),
    ]),
  ]
  const applied = [...new Set(requested.filter(id => observed.has(id)))].map(id => observed.get(id)!)
  const op: TaskOperation = {
    ...(raw.stop === true ? { stop: true } : {}),
    ...(candidateIds.length ? { candidate_ids: candidateIds } : {}),
    ...(raw.evidence_work_ids ? { evidence_work_ids: raw.evidence_work_ids } : {}),
    ...(applied.length ? { applied_memory: applied } : {}),
    instruction: raw.instruction.trim(),
    event_ids: eventIds,
    ...(raw.task_id !== undefined ? { task_id: raw.task_id } : {}),
    ...(raw.review_conflict === true ? { review_conflict: true } : {}),
  }
  const summary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim()
      : inputs
          .filter(e => op.event_ids.includes(e.event_id))
          .map(e => e.text)
          .join(' ')
  const key = raw.operation_key?.trim() ?? JSON.stringify([op.task_id ?? null, [...op.event_ids].sort(), op.instruction])
  return response.register(inputs.length, key, op, summary)
}

export type ToolList = NonNullable<Parameters<Context['llm']['stream']>[0]['tools']>
