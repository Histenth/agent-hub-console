'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

// Static wiring + real module behavior: prove the observe-and-decide guard is
// wired into the host's real runtime entry points, and that the pure functions
// it relies on actually behave (loaded via require, not regex).
test('managed-work guard is wired into real host entry points and behaves', () => {
  const root = path.resolve(__dirname, '..')
  const main = fs.readFileSync(path.join(root, 'src/electron/main.cjs'), 'utf8')

  // The guard module is required by the host.
  assert.match(main, /require\('\.\/managed-work-guard\.cjs'\)/)
  // The assess-and-alert helper is defined and calls the pure assessor.
  assert.match(main, /const assessManagedWorkAndAlert = /)
  assert.match(main, /assessManagedWorkState\(\{ orders, dispatches: snapshot\.dispatches \|\| \[\] \}/)
  // It surfaces alerts through the existing main-agent event channel.
  assert.match(main, /state: 'alert'/)
  // Real runtime entry points call it: the late-worker tick and the turn end.
  assert.match(main, /assessManagedWorkAndAlert\(conversation, project\.root\)/)
  assert.match(main, /assessManagedWorkAndAlert\(current, projectRoot\)/)

  // Behavior: the pure module, loaded for real.
  const guard = require(path.join(root, 'src/electron/managed-work-guard.cjs'))
  const now = Date.now()
  const snapshot = {
    orders: [{ id: 'wo-1', taskId: 't1', title: 'x', status: 'open', currentVersion: 1, assignee: 'workbuddy', conversationId: 'c1', versions: [] }],
    dispatches: [{ id: 'dsp-1', workOrderId: 'wo-1', status: 'failed', responseExcerpt: '', createdAt: new Date(now - 1000).toISOString() }],
  }
  const decisions = guard.assessManagedWorkState(snapshot, { now })
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].action, 'alert')
  assert.equal(decisions[0].reason, 'missing-delivery-evidence')
})
