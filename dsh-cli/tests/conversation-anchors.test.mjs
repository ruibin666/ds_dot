import test from 'node:test'
import assert from 'node:assert/strict'
import { conversationAnchors } from '../lib/conversation-history.js'

test('migrated log offsets cannot hide new responses before imported history', () => {
  const rows = [
    { id: 'old', run_order: 1, history_anchor: 1535 },
    { id: 'new', run_order: 2, history_anchor: 7 },
    { id: 'latest', run_order: 3, history_anchor: 15 },
  ]
  assert.deepEqual([...conversationAnchors(rows)], [['old', 0], ['new', 7], ['latest', 15]])
})

test('late execution of an older event does not look like a native log reset', () => {
  const rows = [
    { id: 'late-event', run_order: 3, history_anchor: 20 },
    { id: 'first', run_order: 1, history_anchor: 7 },
    { id: 'second', run_order: 2, history_anchor: 15 },
  ]
  assert.deepEqual([...conversationAnchors(rows)], [['first', 7], ['second', 15], ['late-event', 20]])
})
