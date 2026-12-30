'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')

// Offline behavioural test for the conversation feed's refresh guard — the
// pure logic the UI uses to keep its poll serial and to discard stale results
// after a conversation switch. Loaded via Node's native TS type-stripping, so
// these are real function calls, not static regex.
const { shouldStartRefresh, isRefreshStale, createRefreshGuard } = require(path.resolve(__dirname, '../src/desktop/src/refresh-guard.ts'))

test('a serial poll skips the tick while a refresh is still in flight', () => {
  assert.equal(shouldStartRefresh(false), true)
  assert.equal(shouldStartRefresh(true), false)
})

test('a stale result is dropped after the active conversation changes', () => {
  assert.equal(isRefreshStale('conv-a', 'conv-a'), false)
  assert.equal(isRefreshStale('conv-a', 'conv-b'), true)
  assert.equal(isRefreshStale('conv-a', null), true)
  assert.equal(isRefreshStale('conv-a', undefined), true)
})

test('the guard runs at most one refresh at a time and only commits a fresh result', async () => {
  const guard = createRefreshGuard()
  let active = 'conv-a'
  const committed = []
  let taskStarted = 0

  // A slow task that lets us observe overlap behaviour.
  let release
  const gate = new Promise(resolve => { release = resolve })
  const slowTask = async id => { taskStarted += 1; await gate; return 'result-' + id }
  const commit = (id, value) => { committed.push({ id, value }) }

  const first = guard.run('conv-a', () => active, slowTask, commit)
  // Second tick while the first is still in flight must be skipped.
  const second = await guard.run('conv-a', () => active, slowTask, commit)
  assert.equal(second, null, 'the overlapping tick must be skipped')

  release()
  const firstOutcome = await first
  assert.equal(firstOutcome.stale, false)
  assert.equal(taskStarted, 1, 'only one task may run at a time')
  assert.deepEqual(committed, [{ id: 'conv-a', value: 'result-conv-a' }])

  // A refresh started for conv-a that resolves after the user switches to
  // conv-b must be discarded, never committed.
  let release2
  const gate2 = new Promise(resolve => { release2 = resolve })
  const switchingTask = async () => { await gate2; return 'stale-result' }
  const started = guard.run('conv-a', () => active, switchingTask, commit)
  active = 'conv-b'
  release2()
  const staleOutcome = await started
  assert.equal(staleOutcome.stale, true, 'the switched-away result must be flagged stale')
  assert.equal(committed.length, 1, 'the stale result must not be committed')
})

test('the guard recovers and commits the next fresh tick after a skipped one', async () => {
  const guard = createRefreshGuard()
  const active = () => 'conv-a'
  const committed = []
  const run = () => guard.run('conv-a', active, async id => 'value-' + id, (id, value) => committed.push(value))
  assert.equal((await run()).stale, false)
  assert.equal((await run()).stale, false)
  assert.deepEqual(committed, ['value-conv-a', 'value-conv-a'])
})
