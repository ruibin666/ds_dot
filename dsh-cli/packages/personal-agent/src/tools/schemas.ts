import { userInputTool } from './user-input.ts'
import { proactiveTools } from '../proactive/schemas.ts'
import { memoryTools } from '../memory/schemas.ts'
import type { ImmediateResponse, TaskSnapshot } from '../immediate-response.ts'
import { canReceiveInput } from './helpers.ts'

export const sendMessageTool = {
  name: 'send_message',
  description:
    'Send user-visible chat messages through the Outbox. Put your complete reply (1–16 bubbles) into `messages` in one call instead of splitting one sentence across turns. Pass `done: true` when this completes your reply for the turn.',
  parameters: {
    type: 'object',
    properties: {
      messages: {
        type: 'array',
        items: { type: 'string' },
        minItems: 1,
        maxItems: 16,
        description: 'Ordered chat bubbles to deliver to the user.',
      },
      done: {
        type: 'boolean',
        description: 'Set true when this completes your response for the current turn; omit or set false if you need further turns.',
      },
    },
    required: ['messages'],
    additionalProperties: false,
  },
}

// Legacy alias kept for quick-response compatibility
export const composeTool = sendMessageTool

const finishQuietlyTool = {
  name: 'finish_quietly',
  description: 'Close this internal callback or scheduled occurrence without notifying the user.',
  parameters: {
    type: 'object', properties: { reason: { type: 'string' } },
    required: ['reason'], additionalProperties: false,
  },
}

export function buildProductTools(response: ImmediateResponse) {
  const scheduleTools = (response.scheduleTools ?? []).filter(
    tool => !response.ongoingFollowup || tool.name === 'schedule_view' || tool.name === 'schedule_list',
  )
  const activeTaskIds = () => response.tasks().filter(canReceiveInput).map((task: TaskSnapshot) => task.task_id)

  return {
    scheduleTools,
    productTools: [
      sendMessageTool,
      ...(response.isInternalCallback && !response.scheduled ? [finishQuietlyTool] : []),
      ...(response.interactions ? [userInputTool] : []),
      ...(response.ongoingFollowup
        ? [
            {
              name: 'continue_followup',
              description:
                'Keep this recurring check active. Choose notify to deliver an update and schedule the next check, or silent to wait quietly.',
              parameters: {
                type: 'object',
                properties: {
                  delivery: { type: 'string', enum: ['notify', 'silent'] },
                  reason: { type: 'string', description: 'Basis for checking again.' },
                  after_seconds: { type: 'integer', minimum: 1 },
                  message: { type: 'string', description: 'Required for notify. Update text to deliver now.' },
                },
                required: ['delivery', 'reason', 'after_seconds'],
                additionalProperties: false,
              },
            },
          ]
        : []),
      ...(response.scheduled
        ? [
            {
              name: 'read_scheduled_version',
              description: 'Read text from this occurrence’s previous or current watched file snapshot starting at an offset.',
              parameters: {
                type: 'object',
                properties: { version: { type: 'string', enum: ['previous', 'current'] }, offset: { type: 'integer', minimum: 0 } },
                required: ['version', 'offset'],
                additionalProperties: false,
              },
            },
            response.ongoingFollowup
              ? {
                  name: 'finish_followup',
                  description: 'End this follow-up agreement. Choose notify to publish the result now, or silent to close quietly.',
                  parameters: {
                    type: 'object',
                    properties: {
                      delivery: { type: 'string', enum: ['notify', 'silent'] },
                      text: { type: 'string', description: 'Result text for notify, or closing reason for silent.' },
                    },
                    required: ['delivery', 'text'],
                    additionalProperties: false,
                  },
                }
              : finishQuietlyTool,
          ]
        : []),
      ...(response.memory ? memoryTools : []),
      ...scheduleTools,
      ...(response.tracking ? proactiveTools : []),
      ...(response.work
        ? [
            {
              name: 'resume_work',
              description: 'Load an earlier foreground work record by work_id or schedule_id.',
              parameters: {
                type: 'object',
                properties: {
                  work_id: { type: 'string' },
                  schedule_id: { type: 'string' },
                  occurrence_run: { type: 'string' },
                },
                additionalProperties: false,
              },
            },
            {
              name: 'read_work_observation',
              description: 'Read retained tool output for the current work by observation_id.',
              parameters: {
                type: 'object',
                properties: { observation_id: { type: 'integer' }, offset: { type: 'integer', minimum: 0 } },
                required: ['observation_id'],
                additionalProperties: false,
              },
            },
          ]
        : []),
      {
        name: 'search_conversation',
        description: 'Search earlier messages in this conversation by keyword or phrase.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', minLength: 1 },
            role: { type: 'string', enum: ['user', 'assistant'] },
            limit: { type: 'integer', minimum: 1, maximum: 20 },
          },
          required: ['query'],
          additionalProperties: false,
        },
      },
      {
        name: 'start_background_task',
        description:
          'Delegate long-running or asynchronous work to a background worker. When it finishes or needs user input, its result will return to you in this conversation.',
        parameters: {
          type: 'object',
          properties: {
            instruction: { type: 'string', description: 'Clear goal, constraints, and expected deliverables for the background worker.' },
            summary: { type: 'string', description: 'Short user-facing subject for this task.' },
            operation_key: { type: 'string', description: 'Optional stable key for idempotent retries.' },
            event_ids: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
            memory_ids: { type: 'array', items: { type: 'string' }, uniqueItems: true },
            candidate_ids: { type: 'array', items: { type: 'string' } },
            evidence_work_ids: { type: 'array', items: { type: 'string' } },
            review_conflict: { type: 'boolean' },
          },
          required: ['instruction'],
          additionalProperties: false,
        },
      },
      {
        name: 'update_background_task',
        description: 'Send additional instructions, corrections, or user-supplied answers to an active background task.',
        parameters: {
          type: 'object',
          get properties() {
            const active = activeTaskIds()
            return {
              task_id: active.length ? { type: 'string', enum: active } : { type: 'string' },
              instruction: { type: 'string', description: 'New guidance or user input for the running/waiting task.' },
              operation_key: { type: 'string' },
              event_ids: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
            }
          },
          required: ['task_id', 'instruction'],
          additionalProperties: false,
        },
      },
      {
        name: 'get_task_status',
        description:
          'Check background tasks. Pass task_ids for detailed status of specific tasks, or omit task_ids to list recent/active tasks.',
        parameters: {
          type: 'object',
          properties: {
            task_ids: { type: 'array', items: { type: 'string' }, uniqueItems: true },
            status: {
              type: 'string',
              enum: ['all', 'queued', 'running', 'waiting_user', 'completed', 'failed', 'unconfirmed', 'stopped'],
            },
            limit: { type: 'integer', minimum: 1, maximum: 50 },
            cursor: { type: 'string' },
            execution_id: { type: 'string' },
            step: { type: 'integer', minimum: 1 },
          },
          additionalProperties: false,
        },
      },
      {
        name: 'cancel_task',
        description: 'Stop an active background task.',
        parameters: {
          type: 'object',
          get properties() {
            const active = activeTaskIds()
            return {
              task_id: active.length ? { type: 'string', enum: active } : { type: 'string' },
              reason: { type: 'string', description: 'Brief reason for cancelling.' },
              event_ids: { type: 'array', items: { type: 'string' }, minItems: 1, uniqueItems: true },
            }
          },
          required: ['task_id'],
          additionalProperties: false,
        },
      },
    ],
  }
}
