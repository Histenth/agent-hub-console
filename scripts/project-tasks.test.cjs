'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { readProjectTasks } = require('../src/electron/project-tasks.cjs')

test('reads real task cards without writing to the project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-project-tasks-'))
  const previous = process.env.AGENTHUB_PROJECT_DIR
  try {
    fs.mkdirSync(path.join(root, 'tasks'))
    fs.writeFileSync(path.join(root, 'PROJECT.md'), '# 测试项目\n\n> 项目 ID：\x60demo-project\x60｜状态：active\n')
    fs.writeFileSync(path.join(root, 'tasks', 'T-0002.md'), '---\nid: T-0002\nassignee: dsh\nstatus: doing\ncreated: 2026-12-28\n---\n\n# 第二个任务\n\n## 目标\n第二目标\n\n## 完成判据\n- 可以检查\n')
    fs.writeFileSync(path.join(root, 'tasks', 'T-0001.md'), '---\nid: T-0001\nassignee: codex\nstatus: open\n---\n\n# 第一个任务\n\n## 目标\n第一目标\n')
    process.env.AGENTHUB_PROJECT_DIR = root
    const result = readProjectTasks()
    assert.equal(result.available, true)
    assert.equal(result.projectId, 'demo-project')
    assert.equal(result.projectTitle, '测试项目')
    assert.deepEqual(result.tasks.map(task => task.id), ['T-0001', 'T-0002'])
    assert.equal(result.tasks[0].title, '第一个任务')
    assert.equal(result.tasks[0].assignee, 'codex')
    assert.equal(result.tasks[0].status, 'open')
    assert.equal(result.tasks[0].sections[0].heading, '目标')
    assert.equal(result.tasks[0].sections[0].body, '第一目标')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_PROJECT_DIR
    else process.env.AGENTHUB_PROJECT_DIR = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('reports an unavailable project instead of inventing task cards', () => {
  const previous = process.env.AGENTHUB_PROJECT_DIR
  process.env.AGENTHUB_PROJECT_DIR = path.join(os.tmpdir(), 'agenthub-project-does-not-exist')
  try {
    const result = readProjectTasks()
    assert.equal(result.available, false)
    assert.deepEqual(result.tasks, [])
    assert.ok(result.error)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_PROJECT_DIR
    else process.env.AGENTHUB_PROJECT_DIR = previous
  }
})
