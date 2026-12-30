'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

// The desktop UI already maps every dispatch ledger status to a Chinese label.
// This wiring test pins that mapping so a later refactor cannot silently drop
// the queue/wait/run/done/fail states, and confirms the ledger's terminalSource
// provenance is additive (read-only to the UI's status field), never a new
// required input to the existing mapping.
test('the desktop UI maps every dispatch status to a queue/wait/run/done/fail label', () => {
  const root = path.resolve(__dirname, '..')
  const panel = fs.readFileSync(path.join(root, 'src/desktop/src/components/MvpTaskPanel.tsx'), 'utf8')
  const threads = fs.readFileSync(path.join(root, 'src/desktop/src/components/MvpSubagentThreads.tsx'), 'utf8')
  const threadModel = fs.readFileSync(path.join(root, 'src/desktop/src/subagent-threads-model.ts'), 'utf8')
  const helpers = fs.readFileSync(path.join(root, 'src/desktop/src/mvp-helpers.ts'), 'utf8')
  const shared = fs.readFileSync(path.join(root, 'src/shared/desktop.ts'), 'utf8')

  // Full 8-state mapping in the task panel.
  assert.match(panel, /pending: '发送结果待核实'/)
  assert.match(panel, /sent: '平台已接受，等待结果'/)
  assert.match(panel, /running: '正在执行'/)
  assert.match(panel, /delivered: '已收到最终回复'/)
  assert.match(panel, /failed: '失败'/)
  assert.match(panel, /uncertain: '结果不明'/)
  assert.match(panel, /timedOut: '超时'/)
  assert.match(panel, /cancelled: '已取消'/)

// The conversation feed's labels now live in mvp-helpers (shared, tested
// behaviourally) and spell out the full lifecycle, so a `sent` (platform
// accepted) is never shown as done.
assert.match(helpers, /pending: '排队中'/)
assert.match(helpers, /sent: '平台已接受，等待结果'/)
assert.match(helpers, /running: '回复中'/)
assert.match(helpers, /delivered: '已完成'/)
assert.match(helpers, /failed: '失败'/)
assert.match(helpers, /uncertain: '结果不确定'/)
assert.match(helpers, /timedOut: '等待超时'/)
assert.match(helpers, /cancelled: '已取消'/)
// The grouped thread view consumes shared labels; the thread model prefers the
// durable ledger status over the send-time feed status.
assert.match(threads, /dispatchStatusLabel\(dispatch\.status\)/)
assert.match(threadModel, /session\.ledger && session\.ledger\.status/)
assert.match(threadModel, /ledgerStatus\[dispatchId\]/)

  // The shared type keeps the dispatch status union in lockstep with the
  // ledger, and the new terminalSource provenance is an optional additive field
  // the UI mapping never depends on (it reads only `status`).
  assert.match(shared, /status: 'pending' \| 'sent' \| 'running' \| 'delivered' \| 'failed' \| 'uncertain' \| 'timedOut' \| 'cancelled'/)
  assert.match(shared, /terminalSource\?: string \| null/)
})
