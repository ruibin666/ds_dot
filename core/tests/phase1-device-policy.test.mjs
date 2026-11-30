import test from 'node:test'
import assert from 'node:assert/strict'
import { isToolAllowedForTenant } from '../lib/multi-tenant.js'

const member = { role: 'member', allowBash: false, allowHeadlessBrowser: true, allowDesktopControl: false }
for (const tool of ['device_sms_list', 'device_calendar_create', 'phone_desktop_tap', 'xfce_desktop_key', 'desktop_screenshot']) {
  test(`member cannot execute host capability ${tool}`, () => {
    assert.equal(isToolAllowedForTenant(tool, member).allowed, false)
    assert.equal(isToolAllowedForTenant(tool, { ...member, role: 'admin' }).allowed, true)
  })
}
test('permitted member browser and ordinary tools remain available', () => {
  assert.equal(isToolAllowedForTenant('browser_open_tab', member).allowed, true)
  assert.equal(isToolAllowedForTenant('read_file', member).allowed, true)
  assert.equal(isToolAllowedForTenant('bash', member).allowed, false)
})
