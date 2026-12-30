'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { CodexCliAdapter, findCodexRolloutFile, readRolloutCompletion } = require('../src/electron/codex-cli-adapter.cjs')

class FakeChild extends EventEmitter {
  constructor() {
    super()
    this.stdout = new EventEmitter()
    this.stderr = new EventEmitter()
    this.stdin = { end: text => { this.prompt = text }, write() {} }
    this.killed = false
  }
  kill() {
    this.killed = true
    this.emit('close', null, 'SIGTERM')
  }
}

function harness() {
  const calls = []
  let child = null
  const adapter = new CodexCliAdapter({
    exe: 'fake-codex.exe',
    spawnImpl(command, args, options) { child = new FakeChild(); calls.push({ command, args, options }); return child },
  })
  return { adapter, calls, child: () => child }
}

function line(child, value) { child.stdout.emit('data', Buffer.from(JSON.stringify(value) + '\n')) }
async function start(adapter, harnessOrChild, input = {}) {
  const sending = adapter.send({ conversationId: 'conv-1', dispatchId: 'dsp-1', cwd: 'C:/project', text: '任务', ...input })
  await new Promise(resolve => setImmediate(resolve))
  const child = typeof harnessOrChild.child === 'function' ? harnessOrChild.child() : harnessOrChild
  line(child, { type: 'thread.started', thread_id: 'thread-1' })
  return await sending
}

test('send resolves on native thread.started without waiting for final; args and cwd are real CLI args', async () => {
  const h = harness()
  const sending = h.adapter.send({ conversationId: 'conv-1', dispatchId: 'dsp-1', cwd: 'C:/project', text: '执行任务' })
  await new Promise(resolve => setImmediate(resolve))
  line(h.child(), { type: 'thread.started', thread_id: 'thread-1' })
  const accepted = await sending
  assert.equal(accepted.accepted, true)
  assert.equal(accepted.nativeSessionId, 'thread-1')
  assert.equal(accepted.state, 'accepted')
  assert.equal(h.calls[0].args[0], 'exec')
  assert.ok(h.calls[0].args.includes('--json'))
  assert.equal(h.calls[0].options.cwd, 'C:/project')
  assert.equal(h.child().prompt, '执行任务')
  assert.equal(h.child().killed, false)
})

test('observe reports real progress and tool lifecycle, and only turn.completed makes a final', async () => {
  const h = harness()
  await start(h.adapter, h)
  let observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.state, 'accepted')
  assert.equal(observed.terminal, false)
  assert.equal(observed.events[0].type, 'accepted')
  assert.equal(observed.events[0].nativeSessionId, 'thread-1')
  line(h.child(), { type: 'turn.started' })
  line(h.child(), { type: 'item.started', item: { id: 'tool-1', type: 'command_execution' } })
  observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.state, 'tool_running')
  assert.equal(observed.events.some(event => event.type === 'tool_started'), true)
  line(h.child(), { type: 'item.completed', item: { id: 'tool-1', type: 'command_execution' } })
  observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.state, 'generating')
  assert.equal(observed.events.some(event => event.type === 'tool_completed'), true)
  line(h.child(), { type: 'item.completed', item: { id: 'm1', type: 'agent_message', phase: 'commentary', text: '中间消息' } })
  observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.events.some(event => event.type === 'final'), false, 'commentary is progress, not a final answer')
  line(h.child(), { type: 'item.completed', item: { id: 'm2', type: 'agent_message', phase: 'final_answer', text: '最终答复' } })
  line(h.child(), { type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 3 } })
  observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.state, 'completed')
  assert.equal(observed.terminal, true)
  const final = observed.events.find(event => event.type === 'final')
  assert.equal(final.payload.text, '最终答复')
  assert.equal(observed.events.at(-1).nativeSessionId, 'thread-1')
  const again = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(again.events.length, 0)
})

test('a commentary-only completed turn fails rather than being reported as success', async () => {
  const h = harness()
  await start(h.adapter, h)
  line(h.child(), { type: 'turn.started' })
  line(h.child(), { type: 'item.completed', item: { id: 'm1', type: 'agent_message', phase: 'commentary', text: '只是中间消息' } })
  line(h.child(), { type: 'turn.completed', usage: {} })
  const observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.state, 'failed')
  assert.equal(observed.terminal, true)
  assert.equal(observed.events.some(event => event.type === 'final'), false)
  assert.equal(observed.events.some(event => event.type === 'failed'), true)
})

test('transient error is progress; turn.failed is a real terminal failure', async () => {
  const h = harness()
  await start(h.adapter, h)
  line(h.child(), { type: 'error', message: 'temporary error' })
  let observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.terminal, false)
  assert.equal(observed.events.some(event => event.type === 'progress'), true)
  line(h.child(), { type: 'turn.failed', error: { message: 'fatal failure' } })
  observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.terminal, true)
  assert.equal(observed.state, 'failed')
  const failed = observed.events.find(event => event.type === 'failed')
  assert.match(failed.payload.message, /fatal failure/)
})

test('a non-zero process exit without a completed turn becomes failed with process evidence', async () => {
  const h = harness()
  await start(h.adapter, h)
  h.child().stderr.emit('data', Buffer.from('network unavailable\n'))
  h.child().emit('close', 1, null)
  const observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.terminal, true)
  assert.equal(observed.state, 'failed')
  const failed = observed.events.find(event => event.type === 'failed')
  assert.match(failed.payload.message, /code=1/)
  assert.match(failed.evidence.stderr, /network unavailable/)
})

test('a zero exit with no final text is failed, not completed', async () => {
  const h = harness()
  await start(h.adapter, h)
  h.child().emit('close', 0, null)
  const observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.state, 'failed')
  assert.equal(observed.terminal, true)
  assert.equal(observed.events.some(event => event.type === 'final'), false)
})

test('cancel is only cancelled after the child process closes; it is never a failed turn', async () => {
  const h = harness()
  await start(h.adapter, h)
  await h.adapter.cancel({ dispatchId: 'dsp-1' })
  assert.equal(h.child().killed, true)
  const observed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(observed.state, 'cancelled')
  assert.equal(observed.terminal, true)
  assert.equal(observed.events.some(event => event.type === 'cancelled'), true)
})

test('process exit before thread.started rejects send and leaves no phantom session', async () => {
  const h = harness()
  const sending = h.adapter.send({ conversationId: 'conv-1', dispatchId: 'dsp-1', cwd: 'C:/project', text: '任务' })
  await new Promise(resolve => setImmediate(resolve))
  h.child().emit('close', 1, null)
  await assert.rejects(() => sending, /原生会话确认前退出/)
  await assert.rejects(() => h.adapter.observe({ dispatchId: 'dsp-1' }), /找不到 Codex 会话/)
})

test('long silence with no events stays non-terminal; no timer turns it into failure', async () => {
  const h = harness()
  await start(h.adapter, h)
  line(h.child(), { type: 'turn.started' })
  await h.adapter.observe({ dispatchId: 'dsp-1' })
  for (let index = 0; index < 10; index += 1) {
    const current = await h.adapter.observe({ dispatchId: 'dsp-1' })
    assert.equal(current.terminal, false)
    assert.equal(current.state, 'generating')
    assert.equal(current.events.length, 0)
  }
  h.child().emit('close', 0, null)
  const closed = await h.adapter.observe({ dispatchId: 'dsp-1' })
  assert.equal(closed.terminal, true)
})

test('Codex restart recovery reads final only from the exact thread rollout and never starts a new turn', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-codex-rollout-'))
  const dir = path.join(home, 'sessions', '2026', '12', '29')
  fs.mkdirSync(dir, { recursive: true })
  const threadId = 'thread-recover-1'
  const file = path.join(dir, 'rollout-2026-12-29T23-00-00-' + threadId + '.jsonl')
  const lines = [
    { type: 'session_meta', payload: { id: threadId } },
    { type: 'event_msg', payload: { type: 'task_started', thread_id: threadId } },
    { type: 'event_msg', payload: { type: 'item_completed', thread_id: threadId, item: { type: 'AgentMessage', text: '中间状态' } } },
  ]
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n', 'utf8')
  const adapter = new CodexCliAdapter({ codexHome: home, spawnImpl: () => { throw new Error('restore must not spawn') } })
  const snapshot = { dispatchId: 'dsp-recover', conversationId: 'c', goalId: 'g', nativeSessionId: threadId, state: 'generating' }
  assert.equal(adapter.restore(snapshot).supported, true)
  const waiting = await adapter.observe({ dispatchId: 'dsp-recover' })
  assert.equal(waiting.terminal, false)
  assert.equal(waiting.events.length, 0)
  fs.appendFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', last_agent_message: 'Codex 恢复后的完整结果', turn_id: 'turn-r', completed_at: '2026-12-29T15:45:00.000Z' } }) + '\n', 'utf8')
  const completed = await adapter.observe({ dispatchId: 'dsp-recover' })
  assert.equal(completed.terminal, true)
  assert.equal(completed.state, 'completed')
  assert.equal(completed.events.length, 1)
  assert.equal(completed.events[0].type, 'final')
  assert.match(completed.events[0].payload.text, /Codex 恢复后的完整结果/)
  assert.equal(completed.events[0].evidence.source, 'codex.rollout.task_complete')
  assert.equal(adapter.exportState('dsp-recover').threadId, threadId)
  const other = new CodexCliAdapter({ codexHome: home, spawnImpl: () => { throw new Error('restore must not spawn') } })
  assert.equal(other.restore({ ...snapshot, dispatchId: 'dsp-other', nativeSessionId: 'thread-other' }).supported, false)
  fs.rmSync(home, { recursive: true, force: true })
})

test('rollout helpers are scoped to the exact thread id and only task_complete is final evidence', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-codex-rollout-'))
  try {
    const dir = path.join(home, 'sessions', '2026', '12', '29')
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'rollout-2026-12-29T23-00-00-thread-exact.jsonl')
    fs.writeFileSync(file, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage', text: 'commentary' } } }) + '\n', 'utf8')
    assert.equal(findCodexRolloutFile('thread-exact', { codexHome: home }), file)
    assert.equal(findCodexRolloutFile('thread-other', { codexHome: home }), null)
    assert.equal(readRolloutCompletion(file), null)
  } finally { fs.rmSync(home, { recursive: true, force: true }) }
})
