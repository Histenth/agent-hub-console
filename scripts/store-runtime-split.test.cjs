'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DesktopTaskStore } = require('../src/electron/store.cjs')

function tempFiles() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-store-split-'))
  return { dir, projectPath: path.join(dir, 'workspaces.json'), runtimePath: path.join(dir, 'workspace-runtime.json') }
}

test('moves window handles, sessions, sizing and active task out of the project file', () => {
  const { dir, projectPath, runtimePath } = tempFiles()
  try {
    fs.writeFileSync(projectPath, JSON.stringify({
      activeTaskId: 'task-1',
      tasks: [{
        id: 'task-1', title: '旧工作区', status: 'doing',
        panes: [{ id: 'pane-1', role: 'main', windowId: '0xabc', sessionId: 'session-1', title: 'WorkBuddy', platformId: 'workbuddy', platformName: 'WorkBuddy', width: 700, height: 800 }],
        workOrders: [], events: [], budget: {},
      }],
    }), 'utf8')
    const store = new DesktopTaskStore(projectPath, { runtimeFilePath: runtimePath })
    assert.equal(store.state.activeTaskId, 'task-1')
    const pane = store.state.tasks[0].panes[0]
    assert.equal(pane.windowId, '0xabc')
    assert.equal(pane.sessionId, 'session-1')
    assert.equal(pane.width, 700)
    const project = JSON.parse(fs.readFileSync(projectPath, 'utf8'))
    assert.equal(project.activeTaskId, undefined)
    assert.equal(project.tasks[0].panes[0].windowId, undefined)
    assert.equal(project.tasks[0].panes[0].sessionId, undefined)
    assert.equal(project.tasks[0].panes[0].width, undefined)
    assert.equal(fs.readFileSync(projectPath, 'utf8').includes('0xabc'), false)
    const runtime = JSON.parse(fs.readFileSync(runtimePath, 'utf8'))
    assert.equal(runtime.activeTaskId, 'task-1')
    assert.deepEqual(runtime.panes['pane-1'], { windowId: '0xabc', sessionId: 'session-1', width: 700, height: 800 })
    assert.equal(fs.existsSync(runtimePath + '.pre-runtime-split.bak'), true)
    assert.equal(store.state.tasks[0].panes[0].windowId, '0xabc')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('reloads runtime state from the local overlay and persists new handles there', () => {
  const { dir, projectPath, runtimePath } = tempFiles()
  try {
    const store = new DesktopTaskStore(projectPath, { runtimeFilePath: runtimePath })
    const state = store.createTask({ title: '运行态测试' })
    const task = state.tasks[0]
    const pane = task.panes[0]
    store.attachWindow(task.id, pane.id, { windowId: '0xdef', title: 'WorkBuddy', platformId: 'workbuddy', platformName: 'WorkBuddy' })
    store.setActiveTask(task.id)
    const reloaded = new DesktopTaskStore(projectPath, { runtimeFilePath: runtimePath })
    const restoredPane = reloaded.state.tasks[0].panes[0]
    assert.equal(restoredPane.windowId, '0xdef')
    assert.equal(restoredPane.sessionId, null)
    assert.equal(reloaded.state.activeTaskId, task.id)
    assert.equal(JSON.parse(fs.readFileSync(projectPath, 'utf8')).activeTaskId, undefined)
    assert.equal(fs.readFileSync(projectPath, 'utf8').includes('0xdef'), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
