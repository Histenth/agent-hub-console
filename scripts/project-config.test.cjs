'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const { listProjects, createProject } = require('../src/electron/project-library.cjs')
const { ConversationStore } = require('../src/electron/conversation-store.cjs')
const { recordTask } = require('../src/electron/task-records.cjs')
const {
  getProjectConfig, savePlatformConnection, removePlatformConnection,
  savePlatformGroup, removePlatformGroup, setCurrentPlatformGroup,
} = require('../src/electron/project-settings.cjs')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-project-config-'))
const projectsRoot = path.join(tempRoot, 'projects')
const currentRoot = path.join(projectsRoot, 'demo-project')
const otherRoot = path.join(projectsRoot, 'other-project')
function makeProject(root, id, title) {
  fs.mkdirSync(path.join(root, 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(root, 'PROJECT.md'), '# ' + title + '\n\n> 项目 ID：`' + id + '`\n\n## 状态\n\nactive\n', 'utf8')
  fs.writeFileSync(path.join(root, 'tasks', 'T-0001.md'), '---\nid: T-0001\nstatus: open\n---\n\n# 示例任务\n', 'utf8')
}
makeProject(currentRoot, 'demo-project', '演示项目')
makeProject(otherRoot, 'other-project', '其它项目')
process.env.AGENTHUB_PROJECT_DIR = currentRoot

test.after(() => {
  delete process.env.AGENTHUB_PROJECT_DIR
  fs.rmSync(tempRoot, { recursive: true, force: true })
})

test('lists AgentHub projects from the library and marks the current one', () => {
  const result = listProjects()
  assert.equal(result.available, true)
  assert.equal(result.currentProjectId, 'demo-project')
  assert.deepEqual(result.projects.map(project => project.id).sort(), ['demo-project', 'other-project'])
  assert.equal(result.projects.find(project => project.current).title, '演示项目')
})

test('writes platform connections and groups into the AgentHub project directory', () => {
  const empty = getProjectConfig('demo-project')
  assert.equal(empty.config.platformConnections.length, 0)
  assert.equal(empty.config.platformGroups.length, 0)
  const connection = savePlatformConnection('demo-project', {
    platformId: 'workbuddy', platformName: 'WorkBuddy', displayName: 'WorkBuddy 主号',
    accountLabel: 'primary', capabilities: { read: true, send: true }, automationState: 'available',
    balanceSource: { kind: 'unknown', label: null },
  }).connection
  const second = savePlatformConnection('demo-project', {
    platformId: 'codex', platformName: 'Codex', displayName: 'Codex 辅助', accountLabel: 'team',
  }).connection
  assert.ok(fs.existsSync(path.join(currentRoot, 'desktop.json')))
  assert.equal(getProjectConfig('demo-project').config.platformConnections.length, 2)
  const saved = savePlatformGroup('demo-project', {
    name: '配置一', mainConnectionId: connection.id, workerConnectionIds: [second.id],
  })
  assert.ok(saved.group.id)
  assert.throws(() => savePlatformGroup('demo-project', {
    name: '缺少主 Agent', mainConnectionId: null, workerConnectionIds: [],
  }), /主 Agent/)
  assert.throws(() => savePlatformGroup('demo-project', {
    name: '重复执行者', mainConnectionId: connection.id, workerConnectionIds: [second.id, second.id],
  }), /主 Agent|不存在|执行者/) 
  setCurrentPlatformGroup('demo-project', saved.group.id)
  assert.equal(getProjectConfig('demo-project').config.currentGroupId, saved.group.id)
  assert.throws(() => removePlatformConnection('demo-project', connection.id), /编组/)
  assert.throws(() => savePlatformConnection('demo-project', {
    id: connection.id, platformId: 'workbuddy', platformName: 'WorkBuddy', displayName: '改名',
    accountLabel: 'primary', token: 'must-not-write',
  }), /凭据/)
  assert.equal(fs.readFileSync(path.join(currentRoot, 'desktop.json'), 'utf8').includes('must-not-write'), false)
  removePlatformGroup('demo-project', saved.group.id)
  assert.equal(getProjectConfig('demo-project').config.currentGroupId, null)
  removePlatformConnection('demo-project', connection.id)
  assert.equal(getProjectConfig('demo-project').config.platformConnections.length, 1)
})

test('creates a canonical project folder with a project name and unique id', () => {
  const created = createProject({ name: '新项目测试', description: '自动创建项目' })
  assert.ok(created.id.startsWith('project-'))
  assert.ok(fs.existsSync(path.join(created.root, 'PROJECT.md')))
  assert.ok(fs.existsSync(path.join(created.root, 'tasks')))
  const listed = listProjects()
  assert.ok(listed.projects.some(project => project.id === created.id && project.title === '新项目测试'))
  assert.throws(() => createProject({ name: '新项目测试' }), /已存在/)
})

test('rejects writes for unknown projects and requires a valid current group', () => {
  assert.throws(() => getProjectConfig('missing-project'), /找不到/)
  assert.throws(() => savePlatformGroup('demo-project', {
    name: '没有主 Agent', mainConnectionId: 'nope', workerConnectionIds: [],
  }), /主 Agent/)
  assert.throws(() => setCurrentPlatformGroup('demo-project', 'nope'), /找不到/)
})

test('a second account cannot make the same platform both main and worker', () => {
  const ids = ['a', 'b'].map(accountLabel => savePlatformConnection('other-project', {
    platformId: 'dsh', platformName: 'DSH', displayName: 'DSH ' + accountLabel, accountLabel,
  }).connection.id)
  assert.throws(() => savePlatformGroup('other-project', {
    name: '冲突', mainConnectionId: ids[0], workerConnectionIds: [ids[1]],
  }), /同一平台/)
  assert.equal(getProjectConfig('other-project').config.platformGroups.length, 0)
})

const legacyName = '默认编组 · DSH 主 / WorkBuddy 子'

function groupFixture(projectId, names) {
  const root = path.join(projectsRoot, projectId)
  makeProject(root, projectId, '临时编组测试')
  const file = path.join(root, 'desktop.json')
  const raw = JSON.stringify({
    schemaVersion: 1, projectId, currentGroupId: 'g0',
    platformConnections: ['codex', 'workbuddy', 'doubao', 'dsh'].map(platformId => ({
      id: platformId, platformId, displayName: platformId, platformName: platformId,
    })),
    platformGroups: names.map((name, index) => ({
      id: 'g' + index, name, mainConnectionId: 'codex', workerConnectionIds: ['workbuddy', 'doubao', 'dsh'],
    })),
  })
  fs.writeFileSync(file, raw)
  return { file, raw, root }
}

test('legacy default resolves in memory for new conversations and recorded tasks without rewriting the project', () => {
  const projectId = 'legacy-roles'
  const { root, file, raw } = groupFixture(projectId, [legacyName])
  const { config, project } = getProjectConfig(projectId)
  const group = config.platformGroups.find(item => item.id === config.currentGroupId)
  assert.equal(group.name, '默认编组')
  const history = new ConversationStore(path.join(tempRoot, 'fixture-history.json'))
  const snapshot = history.create({ projectId, group: {
    id: group.id, name: group.name, mainPlatformId: group.mainConnectionId, workerPlatformIds: group.workerConnectionIds,
  } })
  assert.equal(snapshot.group.name, '默认编组')
  assert.equal(snapshot.group.mainPlatformId, 'codex')
  assert.deepEqual(snapshot.group.workerPlatformIds, ['workbuddy', 'doubao', 'dsh'])
  const skillLibrary = path.join(tempRoot, 'fixture-skills')
  fs.mkdirSync(skillLibrary)
  const result = recordTask({
    projectRoot: root, project, config, skillLibrary,
    state: { tasks: [{ id: 'ws', panes: [{ role: 'main', platformId: 'codex' }] }] },
    input: { workspaceId: 'ws', requestId: 'test-record', title: '编组名称回归', skills: [] },
  })
  assert.equal(result.manifest.group.groupName, '默认编组')
  for (const part of [result.taskCard, result.taskFolder + '/README.md', result.taskFolder + '/TASK.md']) {
    const body = fs.readFileSync(path.join(root, part), 'utf8')
    assert.match(body, /平台编组：默认编组/)
    assert.ok(!body.includes(legacyName))
  }
  assert.equal(fs.readFileSync(file, 'utf8'), raw)
  assert.equal(fs.existsSync(file + '.bak'), false)

  const changed = savePlatformGroup(projectId, { id: group.id, mainConnectionId: 'dsh', workerConnectionIds: ['codex'] })
  assert.equal(changed.group.name, '默认编组')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).platformGroups[0].name, '默认编组')
  assert.deepEqual(history.get(snapshot.id).group, snapshot.group)
})

test('automatic names avoid collisions, and role edits preserve similar custom names and explicit renames', () => {
  const projectId = 'custom-roles'
  const custom = legacyName + '（产品组）'
  groupFixture(projectId, [legacyName, '默认编组', custom])
  const names = () => getProjectConfig(projectId).config.platformGroups.map(group => group.name)
  assert.deepEqual(names(), ['默认编组 2', '默认编组', custom])
  const roles = { mainConnectionId: 'dsh', workerConnectionIds: ['codex'] }
  assert.equal(savePlatformGroup(projectId, { id: 'g0', name: legacyName, ...roles }).group.name, '默认编组 2')
  assert.equal(savePlatformGroup(projectId, { id: 'g2', ...roles }).group.name, custom)
  assert.equal(savePlatformGroup(projectId, roles).group.name, '默认编组 3')
  savePlatformGroup(projectId, { id: 'g0', name: '交付团队', ...roles })
  savePlatformGroup(projectId, { id: 'g0', mainConnectionId: 'codex', workerConnectionIds: ['dsh'] })
  assert.deepEqual(names(), ['交付团队', '默认编组', custom, '默认编组 3'])
  assert.throws(() => savePlatformGroup(projectId, { id: 'g0', name: ' ', ...roles }), /编组名称不能为空/)
})

test('project groups keep sanitized model defaults and role-only edits do not erase them', () => {
  const projectId = 'model-defaults'
  groupFixture(projectId, ['模型默认值回归'])
  const defaults = {
    codex: { model: 'gpt-5.6', modelLabel: 'GPT-5.6', effort: 'high', effortLabel: '高' },
    dsh: { model: 'deepseek-v4', effort: 'max' },
    unknown: { model: 'must-not-store' },
    workbuddy: { model: 'ignored' },
  }
  const saved = savePlatformGroup(projectId, {
    id: 'g0', mainConnectionId: 'codex', workerConnectionIds: ['dsh'], modelDefaults: defaults,
  })
  assert.deepEqual(saved.group.modelDefaults, {
    codex: defaults.codex,
    dsh: defaults.dsh,
    workbuddy: { model: 'ignored' },
  })
  const roleOnly = savePlatformGroup(projectId, {
    id: 'g0', mainConnectionId: 'codex', workerConnectionIds: ['dsh'],
  })
  assert.deepEqual(roleOnly.group.modelDefaults, saved.group.modelDefaults)
  assert.throws(() => savePlatformGroup(projectId, {
    id: 'g0', mainConnectionId: 'codex', workerConnectionIds: ['dsh'],
    modelDefaults: { codex: { model: 'x', token: 'must-not-write' } },
  }), /凭据/)
  const cleared = savePlatformGroup(projectId, {
    id: 'g0', mainConnectionId: 'codex', workerConnectionIds: ['dsh'], modelDefaults: {},
  })
  assert.deepEqual(cleared.group.modelDefaults, {})
  const stored = JSON.parse(fs.readFileSync(path.join(projectsRoot, projectId, 'desktop.json'), 'utf8'))
  assert.deepEqual(stored.platformGroups[0].modelDefaults, {})
})
