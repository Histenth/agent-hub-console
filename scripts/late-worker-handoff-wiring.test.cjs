'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

test('the host late-worker watcher hands off auto-reconciled deliveries to the main agent', () => {
  const root = path.resolve(__dirname, '..')
  const main = fs.readFileSync(path.join(root, 'src/electron/main.cjs'), 'utf8')
  const ledger = fs.readFileSync(path.join(root, 'src/electron/dispatch-ledger.cjs'), 'utf8')
  const mcp = fs.readFileSync(path.join(root, 'src/electron/mcp-workbuddy-server.cjs'), 'utf8')
  // The authoritative hand-off lives in the ledger as a testable pure function.
  assert.match(ledger, /function findAutoReconciledDelivery/)
  assert.match(ledger, /item\.status !== 'delivered'/)
  assert.match(ledger, /item\.terminalSource !== 'auto-readback'/)
  assert.match(ledger, /notified\.has\(item\.id\)/)
  // The MCP worker's trusted read-back is the only writer of the marker.
  assert.match(mcp, /terminalSource: 'auto-readback'/)
  // The existing Electron startup watcher drives the real entry point.
  assert.match(main, /const startLateWorkerResultWatch = \(\) =>/)
  assert.match(main, /lateWorkerResult\.timer = setInterval\(\(\) => \{ void scanLateWorkerResults\(\) \}, 5000\)/)
  assert.match(main, /void scanLateWorkerResults\(\)/)
  // The scan itself consumes the hand-off when no active dispatch remains.
  assert.match(main, /findAutoReconciledDelivery\(project\.root, \{/)
  assert.match(main, /platformId: 'workbuddy', sessionId: bound\.sessionId/)
  assert.match(main, /notifiedIds: lateWorkerResult\.notified/)
  assert.match(main, /queueLateWorkerResult\(\{/)
  assert.match(main, /await deliverLateWorkerResult\(conversation\)/)
})

test('a failed main-agent handoff keeps the report pending instead of losing it', () => {
  const root = path.resolve(__dirname, '..')
  const main = fs.readFileSync(path.join(root, 'src/electron/main.cjs'), 'utf8')
  const start = main.indexOf('const deliverLateWorkerResult = async')
  assert.ok(start >= 0)
  const body = main.slice(start, main.indexOf('const scanLateWorkerResults', start))
  const sendAt = body.indexOf('await mainAgentSession.sendMessage(prompt, [])')
  const notifiedAt = body.indexOf('lateWorkerResult.notified.add(item.dispatchId)')
  assert.ok(sendAt >= 0 && notifiedAt > sendAt, 'notified is only written after the main agent accepts the report')
  assert.match(body, /catch \(error\)[\s\S]*?deliveryBlockedUntil = Date\.now\(\) \+ backoffMs/)
  assert.match(body, /deliveryFailureCount \+= 1/)
  assert.match(body, /late worker delivery failed \(report kept\)/)
  assert.match(body, /if \(!lateWorkerResult\.deliveryFailureNotified\)/)
})
