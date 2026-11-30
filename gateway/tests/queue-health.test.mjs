import test from 'node:test'
import assert from 'node:assert/strict'
import { QueueHealth } from '../lib/queue-health.js'
test('queue readiness fails closed, throttles failure logs, recovers, and expires stale success', () => {
  const health = new QueueHealth(), events = []
  const log = event => events.push(event)
  assert.equal(health.snapshot(0).ready, false)
  health.scan(() => {}, 1, log)
  assert.equal(health.snapshot(2).ready, true)
  for (let now = 2; now <= 100; now++) health.scan(() => { throw Error('private content') }, now, log)
  assert.equal(health.snapshot(100).ready, false)
  assert.equal(health.failures, 99)
  assert.equal(events.length, 1)
  assert.equal(JSON.stringify(events).includes('private content'), false)
  health.scan(() => {}, 101, log)
  assert.equal(health.snapshot(102).ready, true)
  assert.equal(events.at(-1).event, 'gateway.queue_recovered')
  assert.equal(health.snapshot(10101).ready, false)
})
