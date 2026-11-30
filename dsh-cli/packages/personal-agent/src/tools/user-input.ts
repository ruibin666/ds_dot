export const userInputPurpose =
  'Ask one indispensable question through Outbox and wait for the user, or resolve an open user request based on the user’s natural-language reply.'

export const userInputGuidance = [
  'User interactions (`request_user_input`):',
  '- Use `clarify` only when missing information genuinely blocks progress. Speak naturally in the user’s language, usually one short question. Do not duplicate it with `send_message`.',
  '- System policy triggers approvals automatically; never create an approval yourself.',
  '- When `pending_user_requests` is non-empty, judge naturally from the conversation and any `quoted_message` whether the user is approving, denying, modifying scope, answering a clarification, asking for explanation, or changing the subject.',
  '- If the user switches topics or replies with a bare acknowledgement (e.g. "好" / "ok") after another topic, do NOT resolve a pending approval; answer the current topic normally or clarify naturally if unsure.',
  '- If the user denies an approval or changes its scope, call `resolve` with `decision: "denied"` and record their revised intent in `note` so the original task can re-propose.',
  '- After calling `resolve`, the original parked turn cannot start until your current turn finishes. Do NOT re-run the action or inspect its result yet—just reply briefly via `send_message` with `done: true` (unless the user also asked a separate unrelated question in the same message).',
].join('\n')

export const userInputTool = {
  name: 'request_user_input',
  description:
    userInputPurpose +
    ' Use `clarify` alone to park the current turn and wait for an answer. Use `resolve` to deliver the user’s decision or answer to an open request in `pending_user_requests`.',
  parameters: {
    type: 'object',
    properties: {
      operation: { type: 'string', enum: ['clarify', 'resolve'] },
      question: { type: 'string', description: 'For clarify: one concise question in the user’s language.' },
      request_id: { type: 'string', description: 'For resolve: id of the open request being answered.' },
      event_id: { type: 'string', description: 'For resolve: current user event_id containing the reply.' },
      decision: {
        type: 'string',
        enum: ['approved', 'denied'],
        description: 'For resolve on an approval: "approved" only for clear consent to the unchanged action; "denied" for rejection or scope changes.',
      },
      note: {
        type: 'string',
        description: 'For resolve: user’s answer, reason, or revised scope/constraints.',
      },
    },
    required: ['operation'],
    additionalProperties: false,
  },
}
