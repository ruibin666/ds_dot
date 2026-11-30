export const memoryTools = [
  {
    name: 'memory_search',
    description: 'Search shared account memory topics and entries by title, terms, or ID.',
    parameters: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'memory_read',
    description: 'Read a shared account memory entry by ID, or omit ID to read this bot’s short memory note.',
    parameters: { type: 'object', properties: { id: { type: 'string' } }, additionalProperties: false },
  },
  {
    name: 'memory_update',
    description:
      'Save or update durable facts and standing preferences. Use scope `this_bot` for this bot’s note or `account` for shared account memory.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: ['this_bot', 'account'] },
        revision: { type: 'string' },
        action: { type: 'string', enum: ['add', 'replace', 'remove', 'revoke'] },
        old_text: { type: 'string' },
        text: { type: 'string' },
        id: { type: 'string' },
        title: { type: 'string' },
        topics: { type: 'array', items: { type: 'string' } },
        source_event: { type: 'string' },
        quote: { type: 'string' },
        resolve_reference: { type: 'boolean' },
      },
      required: ['scope', 'action'],
      additionalProperties: false,
    },
  },
]
