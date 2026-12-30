'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DesktopTaskStore } = require('../src/electron/store.cjs')

test('detach keeps the pane and its work, then reattaches the same slot', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-detach-'))
  try {
    const store = new DesktopTaskStore(path.join(dir, 'workspace.json'))
    const initial = store.createTask({ title: 'Detach test' })
    const task = initial.tasks[0]
    const pane = task.panes[0]
    const orderState = store.createWorkOrder(task.id, { title: 'Keep me', paneId: pane.id })
    const attached = store.attachWindow(task.id, pane.id, {
      windowId: '0xabc', title: 'WorkBuddy', platformId: 'workbuddy', platformName: 'WorkBuddy',
    })
    const attachedPane = attached.tasks.find(item => item.id === task.id).panes.find(item => item.id === pane.id)
    assert.equal(attachedPane.windowId, '0xabc')

    const detached = store.detachPane(task.id, pane.id)
    const detachedTask = detached.tasks.find(item => item.id === task.id)
    const detachedPane = detachedTask.panes.find(item => item.id === pane.id)
    assert.equal(detachedPane.windowId, null)
    assert.ok(detachedPane.detachedAt)
    assert.equal(detachedPane.platformName, 'WorkBuddy')
    assert.equal(detachedPane.title, 'WorkBuddy')
    assert.equal(detachedPane.width, attachedPane.width)
    assert.equal(detachedTask.workOrders[0].paneId, pane.id)
    assert.ok(detachedTask.events.some(event => event.kind === 'detached'))
    assert.equal(orderState.tasks[0].workOrders.length, 1)

    const reattached = store.attachWindow(task.id, pane.id, {
      windowId: '0xabc', title: 'WorkBuddy', platformId: 'workbuddy', platformName: 'WorkBuddy',
    })
    const reattachedPane = reattached.tasks.find(item => item.id === task.id).panes.find(item => item.id === pane.id)
    assert.equal(reattachedPane.windowId, '0xabc')
    assert.equal(reattachedPane.detachedAt, null)
    assert.equal(reattachedPane.platformName, 'WorkBuddy')
    assert.ok(reattached.tasks.find(item => item.id === task.id).events.some(event => /重新接入/.test(event.text)))

    const detachedAgain = store.detachPane(task.id, pane.id)
    assert.equal(detachedAgain.tasks.find(item => item.id === task.id).panes.find(item => item.id === pane.id).windowId, null)
    assert.throws(() => store.detachPane(task.id, pane.id), /没有已接入的窗口/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
