'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { groupSubagentThreads } = require('../src/desktop/src/subagent-threads-model.ts')

function session(dispatchId, platformId, nativeSessionId, state, overrides = {}) {
  return { dispatchId, conversationId: 'conv-1', goalId: 'goal-1', taskId: null, status: state, state, terminal: state === 'completed' || state === 'failed' || state === 'cancelled', platformId, nativeSessionId, createdAt: '2026-12-30T00:00:00.000Z', lastObservedAt: null, ledger: null, ...overrides }
}

test('threads group by platform and native session, merge legacy feed and keep active threads first', () => {
  const workers = [
    session('d1', 'workbuddy', 'chat-1', 'completed', { ledger: { id: 'd1', dedupeKey: 'k1', status: 'delivered', requestExcerpt: 'request one' }, todoId: 'T1', createdAt: '2026-12-30T00:00:01.000Z' }),
    session('d2', 'workbuddy', 'chat-1', 'generating', { ledger: { id: 'd2', dedupeKey: 'k2', status: 'sent', requestExcerpt: 'request two' }, todoId: 'T2', createdAt: '2026-12-30T00:00:02.000Z' }),
    session('d3', 'codex', null, 'completed', { ledger: { id: 'd3', dedupeKey: 'k3', status: 'delivered', requestExcerpt: 'codex request' }, createdAt: '2026-12-30T00:00:03.000Z' }),
  ]
  const feed = [
    { at: '2026-12-30T00:00:01.000Z', dispatchId: 'd1', platformId: 'workbuddy', sessionId: 'chat-1', request: 'feed request one', response: 'feed response one', status: 'sent' },
    { at: '2026-12-30T00:00:04.000Z', dispatchId: 'd4', platformId: 'workbuddy', sessionId: 'chat-1', request: 'legacy on same chat', response: 'legacy response', status: 'delivered' },
    { at: '2026-12-30T00:00:05.000Z', dispatchId: 'd5', platformId: 'codex', sessionId: 'codex-thread', request: 'legacy codex', response: 'legacy codex reply', status: 'delivered' },
    { at: '2026-12-30T00:00:06.000Z', platformId: 'doubao', request: 'feed without dispatch' },
  ]
  const plan = { nodes: [], todos: [ { id: 'T1', nodeId: 'N1', title: '一', owner: 'workbuddy', status: 'done' }, { id: 'T2', nodeId: 'N1', title: '二', owner: 'workbuddy', status: 'in_progress' } ], complete: false, pendingTodoCount: 1, pendingNodeCount: 1, resolvedTodoCount: 1, readyTodoIds: [] }
  const threads = groupSubagentThreads(workers, feed, [], {}, plan)
  assert.equal(threads.length, 4)
  assert.equal(threads[0].platformId, 'workbuddy')
  assert.equal(threads[0].nativeSessionId, 'chat-1')
  assert.equal(threads[0].active, true)
  assert.equal(threads[0].sessions.length, 2)
  assert.equal(threads[0].dispatches.length, 3)
  assert.deepEqual(threads[0].dispatches.map(item => item.dispatchId), ['d1', 'd2', 'd4'])
  const first = threads[0].dispatches[0]
  assert.equal(first.request, 'feed request one')
  assert.equal(first.status, 'delivered')
  assert.equal(first.session.todoId, 'T1')
  assert.deepEqual(threads[0].todoIds, ['T1', 'T2'])
  const codexFeed = threads.find(thread => thread.platformId === 'codex' && thread.nativeSessionId === 'codex-thread')
  assert.ok(codexFeed)
  assert.equal(codexFeed.dispatches[0].request, 'legacy codex')
  assert.equal(codexFeed.dispatches[0].session, null)
  const noDispatch = threads.find(thread => thread.platformId === 'doubao')
  assert.ok(noDispatch)
  assert.equal(noDispatch.nativeSessionId, null)
})

test('plan-only dispatches become history threads and map their todo for two-area navigation', () => {
  const feed = [{ at: '2026-12-30T00:00:01.000Z', dispatchId: 'dfeed', platformId: 'workbuddy', sessionId: 'chat-1', request: 'feed task', response: 'ok', status: 'delivered' }]
  const plan = { nodes: [], todos: [
    { id: 'T-done', nodeId: 'N1', title: '已验收待办', owner: 'workbuddy', status: 'done', dispatchId: 'dsp-done', acceptedAt: '2026-12-30T01:00:00.000Z' },
    { id: 'T-blocked', nodeId: 'N1', title: '受阻待办', owner: 'workbuddy', status: 'blocked', dispatchId: 'dsp-blocked', supersededBy: 'T-done' },
    { id: 'T-feed', nodeId: 'N1', title: 'feed 待办', owner: 'workbuddy', status: 'in_progress', dispatchId: 'dfeed' },
  ], complete: false, pendingTodoCount: 2, pendingNodeCount: 1, resolvedTodoCount: 1, readyTodoIds: [] }
  const threads = groupSubagentThreads([], feed, [], {}, plan)
  const feedThread = threads.find(thread => thread.dispatches.some(dispatch => dispatch.dispatchId === 'dfeed'))
  assert.ok(feedThread)
  assert.deepEqual(feedThread.todoIds, ['T-feed'])
  const done = threads.find(thread => thread.dispatches.some(dispatch => dispatch.dispatchId === 'dsp-done'))
  assert.ok(done, 'plan-only dispatch must be visible as a thread')
  assert.equal(done.platformId, 'workbuddy')
  assert.equal(done.active, false)
  assert.equal(done.sessions.length, 0)
  assert.equal(done.nativeSessionId, null)
  assert.equal(done.dispatches[0].status, 'done')
  assert.equal(done.dispatches[0].request, '已验收待办')
  assert.equal(done.lastAt, '2026-12-30T01:00:00.000Z')
  assert.deepEqual(done.todoIds, ['T-done'])
  const blocked = threads.find(thread => thread.dispatches.some(dispatch => dispatch.dispatchId === 'dsp-blocked'))
  assert.ok(blocked)
  assert.equal(blocked.dispatches[0].status, 'blocked')
  assert.deepEqual(blocked.todoIds, ['T-blocked'])
  assert.equal(threads.filter(thread => thread.dispatches.some(dispatch => dispatch.dispatchId === 'dfeed')).length, 1)
  // The same plan todo dispatch already covered by a worker/session is not duplicated.
  const covered = [{ dispatchId: 'dsp-done', platformId: 'workbuddy', nativeSessionId: 'chat-9', state: 'completed', terminal: true, conversationId: 'conv-1', goalId: 'goal-1', todoId: 'T-done', createdAt: '2026-12-30T01:00:00.000Z', lastObservedAt: null, ledger: null }]
  const threads2 = groupSubagentThreads(covered, [], [], {}, plan)
  assert.equal(threads2.filter(thread => thread.dispatches.some(dispatch => dispatch.dispatchId === 'dsp-done')).length, 1)
  assert.equal(threads2.length, 3)
})


test('locating an active dispatch works before the feed arrives and after session binding', () => {
  const plan = { todos: [{ id: 'todo', title: '复核第一轮结果', owner: 'codex', activeDispatchId: 'current', status: 'in_progress' }] }
  const pending = groupSubagentThreads([], [], [], {}, plan)
  assert.equal(pending.length, 1)
  assert.equal(pending[0].dispatches[0].dispatchId, 'current')
  const bound = groupSubagentThreads([session('current', 'codex', 'native', 'generating')], [], [], {}, plan)
  assert.equal(bound.length, 1)
  assert.deepEqual(bound[0].todoIds, ['todo'])
  assert.equal(bound[0].nativeSessionId, 'native')
})

test('nine threads retain all twenty dispatches and the complete final response', () => {
  const long = '正文'.repeat(2200) + '回复末尾'
  const feed = Array.from({ length: 28 }, (_, i) => ({
    at: new Date(1800000000000 + i * 1000).toISOString(),
    dispatchId: 'item-' + i, sessionId: 'session-' + Math.min(8, i),
    platformId: 'workbuddy', request: '核对第 ' + i + ' 次', response: i === 27 ? long : '已核对',
  }))
  const threads = groupSubagentThreads([], feed, [])
  assert.equal(threads.length, 9)
  assert.equal(threads[0].dispatches.length, 20)
  assert.equal(threads[0].dispatches[0].dispatchId, 'item-8')
  assert.equal(threads[0].dispatches[19].response, long)
})
