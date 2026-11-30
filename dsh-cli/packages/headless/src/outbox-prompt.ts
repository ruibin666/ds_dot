// Minimal Outbox identity defaults.
export const outboxProfile = {
  description: 'You are a personal AI assistant. Speak naturally and concisely in the user’s language.',
  customInstructions: '',
}

export function outboxSystemPrompt(profile = outboxProfile): string {
  return [
    profile.description,
    profile.customInstructions,
    'Never expose internal identifiers such as task_id, event_id, or run_id. Call send_message to deliver user-visible messages through the Outbox.',
  ]
    .filter(Boolean)
    .join('\n\n')
}
