'use strict'

// Creates the project task card and its task work directory. A task is one
// canonical root; sub-work packages and sub-agent folders live inside it.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { parseFrontMatter } = require('./project-tasks.cjs')

const CARD_RE = /^T-(\d+)\.md$/
const FOLDER_RE = /^T-(\d+)$/

function now() { return new Date().toISOString() }
function cleanTitle(value) {
  const title = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (!title) throw new Error('任务名称不能为空')
  if (title.length > 160) throw new Error('任务名称过长')
  return title
}
function cleanDescription(value) {
  return String(value ?? '').trim().slice(0, 8000)
}
function cleanRequestId(value) {
  const id = String(value ?? '').trim()
  if (!id) throw new Error('缺少记录任务的请求标识')
  if (id.length > 120) throw new Error('记录请求标识过长')
  return id
}
function taskTitles(text) {
  const body = String(text || '').replace(/\r\n/g, '\n')
  const heading = body.match(/^#\s+(.+)$/m)
  return heading ? heading[1].trim() : ''
}
function listTaskCards(projectRoot) {
  const dir = path.join(projectRoot, 'tasks')
  let names = []
  try { names = fs.readdirSync(dir) } catch { return [] }
  return names
    .map(name => ({ name, match: name.match(CARD_RE) }))
    .filter(item => item.match && fs.statSync(path.join(dir, item.name)).isFile())
    .map(item => {
      const file = path.join(dir, item.name)
      const text = fs.readFileSync(file, 'utf8')
      const parsed = parseFrontMatter(text)
      return {
        id: parsed.fields.id || item.name.replace(/\.md$/, ''),
        cardPath: file,
        title: taskTitles(parsed.body),
        requestId: parsed.fields.requestId || null,
        fields: parsed.fields,
      }
    })
}
function findExistingByRequest(projectRoot, requestId) {
  return listTaskCards(projectRoot).find(card => card.requestId === requestId) || null
}
function nextTaskId(projectRoot) {
  const dir = path.join(projectRoot, 'tasks')
  let names = []
  try { names = fs.readdirSync(dir) } catch {}
  let max = 0
  for (const name of names) {
    const card = name.match(CARD_RE)
    const folder = name.match(FOLDER_RE)
    if (card) max = Math.max(max, Number(card[1]))
    if (folder) max = Math.max(max, Number(folder[1]))
  }
  return 'T-' + String(max + 1).padStart(4, '0')
}
function connectionSnapshot(connection) {
  return {
    connectionId: connection.id,
    platformId: connection.platformId,
    platformName: connection.platformName,
    adapterId: connection.adapterId,
    displayName: connection.displayName,
    accountLabel: connection.accountLabel ?? null,
    capabilities: { ...connection.capabilities },
    balanceSource: { ...connection.balanceSource },
  }
}
function buildTaskContext({ project, config, state, workspaceId }) {
  const workspace = (state.tasks || []).find(task => task.id === workspaceId)
  if (!workspace) throw new Error('找不到要记录的工作区')
  const mainPane = (workspace.panes || []).find(pane => pane.role === 'main')
  if (!mainPane) throw new Error('工作区没有主 Agent 窗格')
  const currentGroup = (config.platformGroups || []).find(group => group.id === config.currentGroupId)
  if (!currentGroup) throw new Error('项目还没有当前平台编组')
  if (currentGroup.disabledAt) throw new Error('当前平台编组已停用')
  const mainConnection = (config.platformConnections || []).find(connection => connection.id === currentGroup.mainConnectionId)
  if (!mainConnection) throw new Error('当前平台编组缺少主 Agent 连接')
  if (mainConnection.enabled === false) throw new Error('当前主 Agent 连接已停用')
  if (mainPane.platformId !== mainConnection.platformId) {
    throw new Error('工作区主 Agent 平台与项目编组主 Agent 不一致')
  }
  const workerConnections = currentGroup.workerConnectionIds
    .map(id => (config.platformConnections || []).find(connection => connection.id === id))
    .filter(Boolean)
  const sessionId = typeof mainPane.sessionId === 'string' && mainPane.sessionId ? mainPane.sessionId : null
  const groupSnapshot = {
    groupId: currentGroup.id,
    groupName: currentGroup.name,
    capturedAt: now(),
    main: connectionSnapshot(mainConnection),
    workers: workerConnections.map(connectionSnapshot),
  }
  return {
    workspace,
    mainPane,
    groupSnapshot,
    mainSession: {
      connectionId: mainConnection.id,
      platformId: mainConnection.platformId,
      platformName: mainConnection.platformName,
      sessionId,
      verified: Boolean(sessionId),
      paneTitle: mainPane.title || null,
    },
    assignee: mainConnection.platformId,
  }
}
function hashDirectory(dir) {
  const hash = crypto.createHash('sha256')
  function walk(current, relative) {
    const entries = fs.readdirSync(current, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const child = path.join(current, entry.name)
      const rel = relative ? relative + '/' + entry.name : entry.name
      if (entry.isDirectory()) walk(child, rel)
      else if (entry.isFile()) {
        hash.update(rel + '\0')
        hash.update(fs.readFileSync(child))
      }
    }
  }
  walk(dir, '')
  return hash.digest('hex')
}
function safeSkillName(value) {
  const name = String(value || '').trim()
  if (!name || name === '.' || name === '..' || path.basename(name) !== name) throw new Error('无效的技能名称')
  if (/[\\/:*?"<>|]/.test(name)) throw new Error('无效的技能名称：' + name)
  return name
}
function resolveSkillLibrary(projectRoot, explicit) {
  const candidates = []
  if (explicit) candidates.push(path.resolve(explicit))
  if (process.env.AGENTHUB_HOME) candidates.push(path.join(process.env.AGENTHUB_HOME, '通用', '技能'))
  candidates.push(path.resolve(projectRoot, '..', '..', '..', '..', '通用', '技能'))
  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) return candidate
  }
  return null
}
function distributeSkills(taskRoot, projectRoot, requested, skillLibrary) {
  const skills = []
  const names = Array.isArray(requested) ? requested : []
  if (names.length === 0) return skills
  const library = resolveSkillLibrary(projectRoot, skillLibrary)
  if (!library) throw new Error('找不到技能库')
  for (const value of names) {
    const name = safeSkillName(value)
    const source = path.join(library, name)
    if (!fs.existsSync(source) || !fs.statSync(source).isDirectory()) throw new Error('技能库中没有该技能：' + name)
    const target = path.join(taskRoot, 'skills', name)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    if (fs.existsSync(target)) {
      if (hashDirectory(target) !== hashDirectory(source)) throw new Error('任务内已有不同版本的技能：' + name)
    } else {
      fs.cpSync(source, target, { recursive: true, errorOnExist: false, force: false })
    }
    skills.push({
      name,
      source,
      copy: 'skills/' + name,
      sha256: hashDirectory(source),
    })
  }
  return skills
}

function listAvailableSkills(projectRoot, explicit) {
  const library = resolveSkillLibrary(projectRoot, explicit)
  if (!library) return []
  let entries = []
  try { entries = fs.readdirSync(library, { withFileTypes: true }) } catch { return [] }
  const skills = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const skillFile = path.join(library, entry.name, 'SKILL.md')
    if (!fs.existsSync(skillFile)) continue
    let description = ''
    try {
      const parsed = parseFrontMatter(fs.readFileSync(skillFile, 'utf8'))
      description = String(parsed.fields.description || '').trim().slice(0, 300)
    } catch {}
    skills.push({ name: entry.name, description })
  }
  return skills.sort((a, b) => a.name.localeCompare(b.name))
}

function manifestObject({ project, taskId, title, requestId, context, input, skills, created }) {
  return {
    schemaVersion: 1,
    taskId,
    projectId: project.id,
    projectTitle: project.title,
    title,
    status: 'open',
    source: 'user-confirmed',
    requestId,
    createdAt: created,
    updatedAt: created,
    workspaceId: input.workspaceId,
    mainPaneId: context.mainPane.id,
    group: context.groupSnapshot,
    mainSession: context.mainSession,
    taskCard: 'tasks/' + taskId + '.md',
    taskFolder: 'tasks/' + taskId,
    skills,
    workOrders: [],
    paths: {
      readme: 'README.md',
      task: 'TASK.md',
      skills: 'skills/',
      docs: 'docs/',
      work: 'work/',
      outputs: 'out/',
      evidence: 'evidence/',
    },
    cleanupPolicy: 'archive-process',
  }
}
function cardBody({ taskId, title, description, context, requestId }) {
  const warning = context.mainSession.verified ? '' : '\n> 注意：本次主 Agent 会话没有稳定会话 ID，属于用户确认记录；自动识别和准确恢复尚未完成。\n'
  return '# ' + title + '\n\n## 目标与依赖\n\n' + (description || '由主 Agent 会话记录，任务说明待补充。') + '\n\n任务工作目录：[README](T-' + taskId.replace(/^T-/, '') + '/README.md)\n\n## 任务来源\n\n项目：' + context.projectId + '；平台编组：' + context.groupSnapshot.groupName + '；主 Agent 平台：' + context.groupSnapshot.main.platformName + '；记录请求：' + requestId + '。\n' + warning + '\n## 输入与修改范围\n\n待主 Agent 补充。任务目录中的 manifest 保存允许的读写范围和技能。\n\n## 执行步骤\n\n待主 Agent 补充。\n\n## 完成判据\n\n待主 Agent 补充。\n\n## 产出位置\n\ntasks/' + taskId + '/out/ 与 evidence/。\n\n## 失败处理\n\n保留任务目录、过程文件和检查点；由主 Agent 或用户决定重新规划或清理。\n'
}
function readmeText({ taskId, title, project, context, skills }) {
  const skillsText = skills.length ? skills.map(skill => '- ' + skill.name + ' → ' + skill.copy).join('\n') : '- 尚未分发技能。主 Agent 在派工前从技能库补充并记录版本。'
  const session = context.mainSession.sessionId ? context.mainSession.sessionId : '未验证'
  return '# ' + taskId + ' ' + title + '\n\n这是任务 ' + taskId + ' 的工作目录。子 Agent 先读本文件，再读 TASK.md 和 manifest.json。\n\n## 任务上下文\n\n- 项目：' + project.title + '\n- 平台编组：' + context.groupSnapshot.groupName + '\n- 主 Agent：' + context.groupSnapshot.main.displayName + '（' + context.groupSnapshot.main.platformName + '）\n- 主会话：' + session + '\n- 任务卡：../' + taskId + '.md\n\n## 先读\n\n1. TASK.md\n2. manifest.json\n3. skills/ 下已分发的技能\n\n## 工作目录\n\n- docs/ 输入文档\n- work/ 过程文件\n- out/ 最终产物\n- evidence/ 验收证据\n- temp/ 可清理的临时文件\n- archive/ 归档\n\n## 当前权限\n\n主 Agent 尚未拆分子工作单；不得越过任务目录写入项目其他位置。派发后以 manifest 的 writeScope 为准。\n\n## 技能\n\n' + skillsText + '\n\n## 失败与停止\n\n遇到技能缺失、范围冲突、检查点无法恢复或需要删除任务外文件时停止，并通知主 Agent；不要直接改任务卡、manifest 或其他子 Agent 的目录。\n'
}
function taskText({ taskId, title, description, context }) {
  return '# ' + taskId + ' ' + title + '\n\n## 目标\n\n' + (description || '待主 Agent 补充任务目标。') + '\n\n## 来源与快照\n\n- 平台编组：' + context.groupSnapshot.groupName + '\n- 主 Agent：' + context.groupSnapshot.main.displayName + '\n- 主会话：' + (context.mainSession.sessionId || '用户确认记录，会话 ID 未验证') + '\n\n## 完成判据\n\n待主 Agent 补充。\n\n## 失败处理\n\n保留目录和检查点；由主 Agent 或用户决定重新规划。\n'
}
function ensureTaskScaffold({ projectRoot, taskId, title, description, context, input, requestId, created, skillLibrary }) {
  const taskRoot = path.join(projectRoot, 'tasks', taskId)
  fs.mkdirSync(taskRoot, { recursive: true })
  for (const sub of ['skills', 'docs', 'work', 'out', 'evidence', 'archive', 'temp']) {
    fs.mkdirSync(path.join(taskRoot, sub), { recursive: true })
  }
  const manifestPath = path.join(taskRoot, 'manifest.json')
  let manifest = null
  if (fs.existsSync(manifestPath)) {
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) } catch (error) { throw new Error('任务 manifest 无法解析：' + error.message) }
  } else {
    const skills = distributeSkills(taskRoot, projectRoot, input.skills, skillLibrary)
    manifest = manifestObject({ project: { id: input.projectId, title: input.projectTitle }, taskId, title, requestId, context, input, skills, created })
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
  }
  const writeNew = (name, text) => {
    const file = path.join(taskRoot, name)
    if (!fs.existsSync(file)) fs.writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' })
  }
  writeNew('README.md', readmeText({ taskId, title, project: { id: input.projectId, title: input.projectTitle }, context, skills: manifest.skills || [] }))
  writeNew('TASK.md', taskText({ taskId, title, description, context }))
  return { taskRoot, manifest }
}
function recordTask({ projectRoot, project, config, state, input, skillLibrary }) {
  const requestId = cleanRequestId(input && input.requestId)
  const workspaceId = String(input && input.workspaceId || '').trim()
  if (!workspaceId) throw new Error('缺少工作区标识')
  const title = cleanTitle(input && input.title)
  const description = cleanDescription(input && input.description)
  const context = buildTaskContext({ project, config, state, workspaceId })
  context.projectId = project.id
  const existing = findExistingByRequest(projectRoot, requestId)
  if (existing) {
    const created = existing.fields.created || now()
    const scaffold = ensureTaskScaffold({ projectRoot, taskId: existing.id, title: existing.title || title, description, context, input: { ...input, workspaceId, projectId: project.id, projectTitle: project.title }, requestId, created, skillLibrary })
    return { taskId: existing.id, alreadyRecorded: true, taskCard: 'tasks/' + existing.id + '.md', taskFolder: 'tasks/' + existing.id, manifest: scaffold.manifest }
  }
  fs.mkdirSync(path.join(projectRoot, 'tasks'), { recursive: true })
  let id = nextTaskId(projectRoot)
  let cardFile = null
  for (let attempts = 0; attempts < 50; attempts += 1) {
    const folder = path.join(projectRoot, 'tasks', id)
    if (fs.existsSync(folder)) { id = 'T-' + String(Number(id.slice(2)) + 1).padStart(4, '0'); continue }
    const card = path.join(projectRoot, 'tasks', id + '.md')
    const created = now()
    const body = cardBody({ taskId: id, title, description, context: { ...context, projectId: project.id }, requestId })
    const front = '---\nid: ' + id + '\nproject: ' + project.id + '\nassignee: ' + context.assignee + '\nstatus: open\ncreated: ' + created + '\nsource: desktop-record\nrequestId: ' + requestId + '\n---\n\n'
    try {
      fs.writeFileSync(card, front + body, { encoding: 'utf8', flag: 'wx' })
      cardFile = card
      break
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      id = 'T-' + String(Number(id.slice(2)) + 1).padStart(4, '0')
    }
  }
  if (!cardFile) throw new Error('无法分配任务编号')
  const created = parseFrontMatter(fs.readFileSync(cardFile, 'utf8')).fields.created || now()
  const scaffold = ensureTaskScaffold({ projectRoot, taskId: id, title, description, context: { ...context, projectId: project.id }, input: { ...input, workspaceId, projectId: project.id, projectTitle: project.title }, requestId, created, skillLibrary })
  return { taskId: id, alreadyRecorded: false, taskCard: 'tasks/' + id + '.md', taskFolder: 'tasks/' + id, manifest: scaffold.manifest }
}

module.exports = { recordTask, listAvailableSkills, listTaskCards, findExistingByRequest, nextTaskId, resolveSkillLibrary, hashDirectory }
