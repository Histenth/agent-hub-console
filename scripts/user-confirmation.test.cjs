'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { UserConfirmationBroker, startUserConfirmationServer, requestUserConfirmation } = require('../src/electron/user-confirmation.cjs')

test('a confirmation request waits for the user decision and cannot be resolved twice', async () => {
  let shown = null
  const broker = new UserConfirmationBroker({ notify: request => { shown = request }, timeoutMs: 2000 })
  const pending = broker.request({ action: 'order-transfer', title: '转交工作单调度权', summary: '把 A 转交给豆包', details: ['当前 v1', '目标平台可用'] })
  assert.equal(shown.action, 'order-transfer')
  assert.equal(shown.title, '转交工作单调度权')
  assert.deepEqual(shown.details, ['当前 v1', '目标平台可用'])
  assert.equal(broker.resolve(shown.requestId, false).ok, true)
  assert.equal(broker.resolve(shown.requestId, true).ok, false)
  assert.deepEqual(await pending, { approved: false, reason: 'user-rejected' })
})

test('an unanswered confirmation times out and the whole batch is cancelled on shutdown', async () => {
  const broker = new UserConfirmationBroker({ notify: () => {}, timeoutMs: 20 })
  assert.deepEqual(await broker.request({ action: 'resume', title: '解除冻结' }), { approved: false, reason: 'timeout' })
  const waiting = broker.request({ action: 'resume', title: '解除冻结' })
  broker.cancelAll('shutdown')
  assert.deepEqual(await waiting, { approved: false, reason: 'shutdown' })
})

test('the loopback endpoint can only ask the Electron window for a decision', async () => {
  let seen = null
  let broker = null
  broker = new UserConfirmationBroker({
    notify: request => { seen = request; setImmediate(() => broker.resolve(request.requestId, true)) },
    timeoutMs: 1000,
  })
  const server = await startUserConfirmationServer(broker)
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/confirm$/)
    const decision = await requestUserConfirmation(server, { action: 'resume-grant', title: '授权单次续跑', summary: '只继续下一步', details: ['可撤销？'] })
    assert.deepEqual(decision, { approved: true, reason: 'user-approved' })
    assert.equal(seen.action, 'resume-grant')
    assert.deepEqual(seen.details, ['可撤销？'])
  } finally { await server.close() }
})
