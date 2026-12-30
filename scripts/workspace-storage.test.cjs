'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { prepareProjectWorkspace, projectWorkspacePath } = require('../src/electron/workspace-storage.cjs')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-workspace-storage-'))
test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))

function workspaceFile(projectName, tasks) {
  const userData = path.join(tempRoot, projectName, 'user-data')
  const projectRoot = path.join(tempRoot, projectName, 'project')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(projectRoot, { recursive: true })
  const localPath = path.join(userData, 'workspace.json')
  fs.writeFileSync(localPath, JSON.stringify({ tasks, activeTaskId: 'ws-1' }, null, 2), 'utf8')
  return { userData, projectRoot, localPath }
}

test('migrates a legacy local workspace into the project and leaves a timestamped backup', () => {
  const { projectRoot, localPath } = workspaceFile('migrate', [{ id: 'ws-1', title: '旧工作区', panes: [] }])
  const target = projectWorkspacePath(projectRoot)
  const result = prepareProjectWorkspace({ localPath, projectRoot, now: new Date('2026-12-28T14:00:00.000Z') })
  assert.equal(result.workspacePath, target)
  assert.equal(result.migrated, true)
  assert.ok(fs.existsSync(target))
  assert.equal(fs.existsSync(localPath), false)
  assert.ok(result.backupPath && fs.existsSync(result.backupPath))
  assert.match(path.basename(result.backupPath), /^workspace\.legacy-backup-/)
  const saved = JSON.parse(fs.readFileSync(target, 'utf8'))
  assert.equal(saved.tasks[0].title, '旧工作区')
})

test('does not overwrite an existing project workspace', () => {
  const { projectRoot, localPath } = workspaceFile('existing', [{ id: 'ws-1', title: '本地新内容', panes: [] }])
  const target = projectWorkspacePath(projectRoot)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, JSON.stringify({ tasks: [{ id: 'ws-project', title: '项目已有内容', panes: [] }], activeTaskId: null }), 'utf8')
  const before = fs.readFileSync(target, 'utf8')
  const result = prepareProjectWorkspace({ localPath, projectRoot })
  assert.equal(result.migrated, false)
  assert.equal(fs.readFileSync(target, 'utf8'), before)
  assert.equal(fs.existsSync(localPath), true)
})

test('keeps the legacy file untouched when it is corrupt', () => {
  const { projectRoot, localPath } = workspaceFile('corrupt', [])
  fs.writeFileSync(localPath, '{ this is not json', 'utf8')
  const result = prepareProjectWorkspace({ localPath, projectRoot })
  assert.equal(result.migrated, false)
  assert.equal(result.workspacePath, localPath)
  assert.ok(result.error)
  assert.equal(fs.existsSync(projectWorkspacePath(projectRoot)), false)
})

test('starts an empty project workspace when no legacy file exists', () => {
  const userData = path.join(tempRoot, 'empty', 'user-data')
  const projectRoot = path.join(tempRoot, 'empty', 'project')
  fs.mkdirSync(userData, { recursive: true })
  fs.mkdirSync(projectRoot, { recursive: true })
  const result = prepareProjectWorkspace({ localPath: path.join(userData, 'workspace.json'), projectRoot })
  assert.equal(result.migrated, false)
  assert.equal(result.workspacePath, projectWorkspacePath(projectRoot))
})
