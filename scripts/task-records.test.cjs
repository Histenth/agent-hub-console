'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { recordTask, listAvailableSkills, hashDirectory } = require('../src/electron/task-records.cjs')

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-task-records-'))
  const projectRoot = path.join(root, 'project')
  fs.mkdirSync(path.join(projectRoot, 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(projectRoot, 'tasks', 'T-0006.md'), '---\nid: T-0006\nproject: test-project\nstatus: open\n---\n\n# 已有任务\n', 'utf8')
  const skillLibrary = path.join(root, 'skills')
  fs.mkdirSync(path.join(skillLibrary, 'sample-skill'), { recursive: true })
  fs.writeFileSync(path.join(skillLibrary, 'sample-skill', 'SKILL.md'), '# Sample skill\n', 'utf8')
  const config = {
    schemaVersion: 1,
    projectId: 'test-project',
    platformConnections: [
      { id: 'conn-main', projectId: 'test-project', platformId: 'workbuddy', platformName: 'WorkBuddy', adapterId: 'workbuddy', displayName: 'WorkBuddy', accountLabel: 'main-account', dataDir: null, executablePath: null, automationState: 'available', capabilities: { read: true, send: true, readonly: false }, balanceSource: { kind: 'unknown', label: null }, enabled: true, createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z', secret: 'not-copied' },
      { id: 'conn-worker', projectId: 'test-project', platformId: 'dsh', platformName: 'DeepSeek Harness', adapterId: 'dsh', displayName: 'DSH', accountLabel: null, capabilities: { read: true, send: false, readonly: true }, balanceSource: { kind: 'unknown', label: null }, enabled: true },
    ],
    platformGroups: [{ id: 'group-1', projectId: 'test-project', name: '配置一', mainConnectionId: 'conn-main', workerConnectionIds: ['conn-worker'], disabledAt: null }],
    currentGroupId: 'group-1',
    updatedAt: '2026-12-28T00:00:00.000Z',
  }
  const state = {
    activeTaskId: 'ws-1',
    tasks: [{ id: 'ws-1', title: '测试工作区', status: 'doing', note: '说明', panes: [
      { id: 'pane-main', role: 'main', platformId: 'workbuddy', platformName: 'WorkBuddy', sessionId: null, title: 'WorkBuddy' },
      { id: 'pane-worker', role: 'worker', platformId: 'dsh', platformName: 'DeepSeek Harness', sessionId: 'dsh-session', title: 'DSH' },
    ] }],
  }
  return { root, projectRoot, skillLibrary, config, state, project: { id: 'test-project', title: '测试项目', root: projectRoot } }
}

test('records a task card, canonical folder, manifest and skill snapshot', () => {
  const f = fixture()
  try {
    const result = recordTask({
      projectRoot: f.projectRoot, project: f.project, config: f.config, state: f.state,
      input: { requestId: 'req-1', workspaceId: 'ws-1', title: '整理跨平台需求', description: '整理三平台需求并给出验收结论。', skills: ['sample-skill'] },
      skillLibrary: f.skillLibrary,
    })
    assert.equal(result.taskId, 'T-0007')
    assert.equal(result.alreadyRecorded, false)
    const card = fs.readFileSync(path.join(f.projectRoot, 'tasks', 'T-0007.md'), 'utf8')
    assert.match(card, /requestId: req-1/)
    assert.match(card, /# 整理跨平台需求/)
    assert.match(card, /\[README\]\(T-0007\/README\.md\)/)
    assert.match(card, /没有稳定会话 ID/)
    const taskRoot = path.join(f.projectRoot, 'tasks', 'T-0007')
    for (const file of ['README.md', 'TASK.md', 'manifest.json']) assert.equal(fs.existsSync(path.join(taskRoot, file)), true, file)
    const manifest = JSON.parse(fs.readFileSync(path.join(taskRoot, 'manifest.json'), 'utf8'))
    assert.equal(manifest.taskId, 'T-0007')
    assert.equal(manifest.source, 'user-confirmed')
    assert.equal(manifest.group.main.platformId, 'workbuddy')
    assert.equal(manifest.group.workers[0].platformId, 'dsh')
    assert.equal(manifest.mainSession.sessionId, null)
    assert.equal(manifest.mainSession.verified, false)
    assert.equal(manifest.skills[0].name, 'sample-skill')
    assert.equal(manifest.skills[0].sha256, hashDirectory(path.join(f.skillLibrary, 'sample-skill')))
    assert.equal(fs.existsSync(path.join(taskRoot, 'skills', 'sample-skill', 'SKILL.md')), true)
    assert.equal(JSON.stringify(manifest).includes('not-copied'), false)
    assert.equal(fs.existsSync(path.join(taskRoot, 'out')), true)
    assert.equal(fs.existsSync(path.join(taskRoot, 'evidence')), true)
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('lists skills from the skill library', () => {
  const f = fixture()
  try {
    const skills = listAvailableSkills(f.projectRoot, f.skillLibrary)
    assert.deepEqual(skills.map(skill => skill.name), ['sample-skill'])
    assert.equal(skills[0].description, '')
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('retries with the same request id without creating another task', () => {
  const f = fixture()
  try {
    const input = { requestId: 'req-same', workspaceId: 'ws-1', title: '幂等任务', skills: [] }
    const first = recordTask({ projectRoot: f.projectRoot, project: f.project, config: f.config, state: f.state, input, skillLibrary: f.skillLibrary })
    const second = recordTask({ projectRoot: f.projectRoot, project: f.project, config: f.config, state: f.state, input, skillLibrary: f.skillLibrary })
    assert.equal(second.taskId, first.taskId)
    assert.equal(second.alreadyRecorded, true)
    const cards = fs.readdirSync(path.join(f.projectRoot, 'tasks')).filter(name => /^T-\d{4}\.md$/.test(name))
    assert.equal(cards.length, 2)
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})

test('rejects a mismatched main platform or missing current group', () => {
  const f = fixture()
  try {
    const mismatched = { ...f.state, tasks: [{ ...f.state.tasks[0], panes: [{ ...f.state.tasks[0].panes[0], platformId: 'codex' }] }] }
    assert.throws(() => recordTask({ projectRoot: f.projectRoot, project: f.project, config: f.config, state: mismatched, input: { requestId: 'req-2', workspaceId: 'ws-1', title: '错配' }, skillLibrary: f.skillLibrary }), /不一致/)
    const noGroup = { ...f.config, currentGroupId: null }
    assert.throws(() => recordTask({ projectRoot: f.projectRoot, project: f.project, config: noGroup, state: f.state, input: { requestId: 'req-3', workspaceId: 'ws-1', title: '没有编组' }, skillLibrary: f.skillLibrary }), /当前平台编组/)
    assert.equal(fs.existsSync(path.join(f.projectRoot, 'tasks', 'T-0007.md')), false)
  } finally {
    fs.rmSync(f.root, { recursive: true, force: true })
  }
})
