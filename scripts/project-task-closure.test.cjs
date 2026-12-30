'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { parseProjectTask, resolveTaskClosures, readProjectTasks } = require('../src/electron/project-tasks.cjs')

function card(id, status, supersededBy = null) {
  return { id, status, supersededBy: supersededBy || '' }
}

test('project task parser keeps the declared superseded_by successor', () => {
  const text = ['---', 'id: T-1', 'status: superseded', 'superseded_by: T-2', '---', '', '# 旧任务'].join('\n')
  const parsed = parseProjectTask(text)
  assert.equal(parsed.status, 'superseded')
  assert.equal(parsed.supersededBy, 'T-2')
  assert.equal(parseProjectTask(text.replace('superseded_by:', 'supersededBy:')).supersededBy, 'T-2')
})

test('a superseded task card resolves only when its successor chain ends at done', () => {
  const tasks = [
    card('T-1', 'superseded', 'T-2'),
    card('T-6', 'superseded', 'T-7'),
    card('T-7', 'superseded', 'T-8'),
    card('T-8', 'done'),
    card('T-2', 'done'),
    card('T-3', 'done'),
  ]
  const result = resolveTaskClosures(tasks)
  assert.deepEqual(result.resolved['T-1'], {
    resolution: 'superseded_by_continuation', supersededBy: 'T-2', resolvedBy: 'T-2', chain: ['T-1', 'T-2'], rawStatus: 'superseded',
  })
  assert.equal(result.resolved['T-6'].supersededBy, 'T-7')
  assert.equal(result.resolved['T-6'].resolvedBy, 'T-8')
  assert.deepEqual(result.resolved['T-6'].chain, ['T-6', 'T-7', 'T-8'])
  assert.equal(result.resolved['T-3'], undefined, 'a done task needs no closure')
})

test('missing, non-done, cyclic and incomplete successor chains never resolve', () => {
  const result = resolveTaskClosures([
    card('T-1', 'superseded'),
    card('T-2', 'superseded', 'T-404'),
    card('T-3', 'superseded', 'T-4'),
    card('T-4', 'superseded', 'T-5'),
    card('T-5', 'review'),
    card('T-6', 'superseded', 'T-7'),
    card('T-7', 'superseded', 'T-6'),
    card('T-8', 'superseded', 'T-9'),
    card('T-9', 'superseded'),
  ])
  assert.deepEqual(result.resolved, {})
  assert.equal(result.unresolved['T-1'].reason, 'successor-missing')
  assert.equal(result.unresolved['T-2'].reason, 'successor-missing')
  assert.equal(result.unresolved['T-3'].reason, 'successor-not-done')
  assert.equal(result.unresolved['T-4'].reason, 'successor-not-done')
  assert.equal(result.unresolved['T-6'].reason, 'successor-cycle')
  assert.equal(result.unresolved['T-8'].reason, 'successor-chain-unresolved')
})

test('project task scan exposes validated closure without rewriting the superseded card', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-task-closure-'))
  const previous = process.env.AGENTHUB_PROJECT_DIR
  try {
    fs.writeFileSync(path.join(root, 'PROJECT.md'), '# 闭环测试\n\n项目 ID：`project-test`\n')
    fs.mkdirSync(path.join(root, 'tasks'))
    fs.writeFileSync(path.join(root, 'tasks', 'T-1.md'), ['---', 'id: T-1', 'status: superseded', 'superseded_by: T-2', '---', '', '# 已取代的任务'].join('\n'))
    fs.writeFileSync(path.join(root, 'tasks', 'T-2.md'), ['---', 'id: T-2', 'status: done', '---', '', '# 已验收续作'].join('\n'))
    process.env.AGENTHUB_PROJECT_DIR = root
    const scan = readProjectTasks()
    assert.equal(scan.available, true)
    const old = scan.tasks.find(task => task.id === 'T-1')
    assert.equal(old.status, 'superseded')
    assert.equal(old.closure.resolution, 'superseded_by_continuation')
    assert.equal(old.closure.resolvedBy, 'T-2')
    assert.equal(old.closure.rawStatus, 'superseded')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_PROJECT_DIR
    else process.env.AGENTHUB_PROJECT_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})
