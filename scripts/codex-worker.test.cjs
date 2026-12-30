'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { runCodexTask, readCodexEvents } = require('../src/electron/codex-worker.cjs')

function fakeChild(stdout, stderr, code) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = () => {}
  child.stdin = {
    end(text) {
      child.stdinText = text
      setImmediate(() => {
        if (stdout) child.stdout.emit('data', Buffer.from(stdout))
        if (stderr) child.stderr.emit('data', Buffer.from(stderr))
        child.emit('close', code, null)
      })
    },
  }
  return child
}

test('reads final answers, thread id and usage from Codex JSONL', () => {
  const events = [
    { type: 'thread.started', thread_id: 'thread-1' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'working', phase: 'commentary' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'DONE', phase: 'final_answer' } },
    { type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } },
  ].map(item => JSON.stringify(item)).join('\n')
  const parsed = readCodexEvents(events)
  assert.equal(parsed.text, 'DONE')
  assert.equal(parsed.sessionId, 'thread-1')
  assert.deepEqual(parsed.usage, { input_tokens: 10, output_tokens: 2 })
})

test('sends the prompt on stdin and uses the workspace-write sandbox', async () => {
  const calls = []
  const stdout = [
    { type: 'thread.started', thread_id: 'thread-2' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'CODEX_TEST_OK', phase: 'final_answer' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
  ].map(item => JSON.stringify(item)).join('\n')
  const child = fakeChild(stdout + '\n', '', 0)
  const result = await runCodexTask({
    text: '只回复 CODEX_TEST_OK',
    cwd: 'C:/project',
    exe: 'C:/fake/codex.exe',
    timeoutMs: 30000,
    spawnImpl(command, args, options) { calls.push({ command, args, options }); return child },
  })
  assert.equal(result.text, 'CODEX_TEST_OK')
  assert.equal(result.sessionId, 'thread-2')
  assert.equal(child.stdinText, '只回复 CODEX_TEST_OK')
  assert.equal(calls[0].command, 'C:/fake/codex.exe')
  assert.equal(calls[0].args[0], 'exec')
  assert.equal(calls[0].args[calls[0].args.indexOf('--sandbox') + 1], 'workspace-write')
  assert.equal(calls[0].options.cwd, 'C:/project')
})

test('reports a non-zero Codex exit with its stderr', async () => {
  const child = fakeChild('', 'not logged in', 1)
  await assert.rejects(() => runCodexTask({
    text: 'hello',
    cwd: 'C:/project',
    exe: 'C:/fake/codex.exe',
    timeoutMs: 30000,
    spawnImpl() { return child },
  }), /Codex 执行失败[\s\S]*not logged in/)
})

test('passes saved worker model and effort to the Codex exec command', async () => {
  const calls = []
  const stdout = [
    { type: 'thread.started', thread_id: 'thread-model' },
    { type: 'item.completed', item: { type: 'agent_message', text: 'MODEL_OK', phase: 'final_answer' } },
    { type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } },
  ].map(item => JSON.stringify(item)).join('\n')
  const child = fakeChild(stdout + '\n', '', 0)
  const result = await runCodexTask({
    text: '使用指定模型', cwd: 'C:/project', exe: 'C:/fake/codex.exe', timeoutMs: 30000,
    modelSelection: { model: 'gpt-worker', effort: 'high' },
    spawnImpl(command, args) { calls.push({ command, args }); return child },
  })
  assert.equal(result.text, 'MODEL_OK')
  assert.equal(calls[0].args[calls[0].args.indexOf('--model') + 1], 'gpt-worker')
  assert.equal(calls[0].args[calls[0].args.indexOf('--effort') + 1], 'high')
})
