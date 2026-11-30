export const proactiveTools = [
  {
    name: 'track_item',
    description:
      'Record an ongoing topic, deadline, or follow-up item to proactively keep an eye on for the user.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short descriptive title of what is being tracked.' },
        context: { type: 'string', description: 'Relevant details, goals, or check criteria.' },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] },
        next_check_at: { type: 'string', description: 'ISO-8601 timestamp for the next proactive check.' },
        interval_minutes: { type: 'integer', minimum: 1, description: 'Optional recurring check interval in minutes.' },
      },
      required: ['title'],
      additionalProperties: false,
    },
  },
  {
    name: 'list_tracked_items',
    description: 'List active, paused, or resolved proactive tracking items for this bot.',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['all', 'active', 'paused', 'resolved'] },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'update_tracked_item',
    description: 'Update status (active/paused/resolved), context, or next check schedule of a tracked item.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        title: { type: 'string' },
        context: { type: 'string' },
        status: { type: 'string', enum: ['active', 'paused', 'resolved'] },
        priority: { type: 'string', enum: ['low', 'normal', 'high'] },
        next_check_at: { type: ['string', 'null'] },
        interval_minutes: { type: ['integer', 'null'] },
        last_reported_summary: {
          type: ['string', 'null'],
          description: 'Concise summary of the latest update reported to the user, used to avoid repeating the same alert.',
        },
        last_reported_source_at: {
          type: ['string', 'null'],
          description: 'Timestamp or version marker of the underlying source data when last reported.',
        },
      },
      required: ['id'],
      additionalProperties: false,
    },
  },
]
