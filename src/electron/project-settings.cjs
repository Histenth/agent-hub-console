'use strict'

// Project-scoped desktop configuration. The canonical file is
// <project>/desktop.json inside the AgentHub project library. Local
// workspace.json must not store project connections or platform groups.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { listProjects } = require('./project-library.cjs')

const CONFIG_FILE = 'desktop.json'
const SCHEMA_VERSION = 1
// Only this historical default is known to encode a fixed role assignment.
// Similar names (including a custom suffix) belong to the user.
const LEGACY_DEFAULT_NAME = '默认编组 · DSH 主 / WorkBuddy 子'

function nextDefaultName(groups) {
  const names = new Set(groups.map(group => String(group.name || '').trim()))
  let name = '默认编组'
  for (let i = 2; names.has(name); i++) name = '默认编组 ' + i
  return name
}

const AUTOMATION_STATES = new Set(['unknown', 'available', 'missing', 'error', 'disabled'])
const BALANCE_KINDS = new Set(['unknown', 'none', 'adapter', 'manual'])
const PLATFORM_IDS = new Set(['dsh', 'codex', 'workbuddy', 'doubao'])
const SECRET_KEY = /(^|_)(token|password|secret|api[-_]?key|credential|authorization)(_|$)/i

function now() { return new Date().toISOString() }
function requiredText(value, label, max = 500) {
  const text = String(value ?? '').trim()
  if (!text) throw new Error(label + '不能为空')
  if (text.length > max) throw new Error(label + '过长')
  return text
}
function optionalText(value, max = 1000) {
  if (value === null || value === undefined) return null
  const text = String(value).trim()
  if (!text) return null
  return text.slice(0, max)
}
function containsSecretKey(value) {
  if (!value || typeof value !== 'object') return false
  return Object.keys(value).some(key => SECRET_KEY.test(key)) ||
    Object.values(value).some(item => item && typeof item === 'object' && !Array.isArray(item) && containsSecretKey(item))
}
function cleanModelSelection(source) {
  if (!source || typeof source !== 'object') return null
  const text = (key, max) => {
    const value = source[key]
    if (value === undefined || value === null) return undefined
    const clean = String(value).trim()
    return clean ? clean.slice(0, max) : undefined
  }
  const model = text('model', 1200)
  const effort = text('effort', 200)
  if (model === undefined && effort === undefined) return null
  const modelLabel = text('modelLabel', 240)
  const effortLabel = text('effortLabel', 240)
  return {
    ...(model !== undefined ? { model } : {}),
    ...(model !== undefined && modelLabel !== undefined ? { modelLabel } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(effort !== undefined && effortLabel !== undefined ? { effortLabel } : {}),
  }
}
function sanitizeModelDefaults(source) {
  const result = {}
  if (!source || typeof source !== 'object' || Array.isArray(source)) return result
  if (containsSecretKey(source)) throw new Error('凭据不保存在项目配置中')
  for (const id of PLATFORM_IDS) {
    const selection = cleanModelSelection(source[id])
    if (selection) result[id] = selection
  }
  return result
}
function findProject(projectId) {
  const requested = String(projectId || '').trim()
  if (!requested) throw new Error('缺少项目标识')
  const project = listProjects().projects.find(item => item.id === requested)
  if (!project) throw new Error('找不到 AgentHub 项目：' + requested)
  return project
}
function configPath(project) { return path.join(project.root, CONFIG_FILE) }

function emptyConfig(projectId) {
  return {
    schemaVersion: SCHEMA_VERSION,
    projectId,
    platformConnections: [],
    platformGroups: [],
    currentGroupId: null,
    updatedAt: now(),
  }
}
function contentFromFile(project) {
  const file = configPath(project)
  if (!fs.existsSync(file)) return null
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')) }
  catch (error) { throw new Error('desktop.json 无法解析：' + error.message) }
  if (!parsed || typeof parsed !== 'object') throw new Error('desktop.json 格式无效')
  return parsed
}
function normalizeConfig(project, raw) {
  const source = raw && typeof raw === 'object' ? raw : emptyConfig(project.id)
  const schemaVersion = Number(source.schemaVersion) || SCHEMA_VERSION
  if (schemaVersion > SCHEMA_VERSION) throw new Error('desktop.json 版本较新，当前客户端不支持')
  const config = emptyConfig(project.id)
  config.updatedAt = typeof source.updatedAt === 'string' ? source.updatedAt : now()
  config.platformConnections = Array.isArray(source.platformConnections) ? source.platformConnections : []
  config.platformGroups = Array.isArray(source.platformGroups) ? source.platformGroups : []
  // Normalize in memory before panels, new conversations and task snapshots
  // see the name. Reading a project never writes a migration to disk.
  for (const group of config.platformGroups) {
    if (group.name === LEGACY_DEFAULT_NAME) group.name = nextDefaultName(config.platformGroups)
    group.modelDefaults = sanitizeModelDefaults(group.modelDefaults)
  }
  config.currentGroupId = typeof source.currentGroupId === 'string' ? source.currentGroupId : null
  if (config.currentGroupId && !config.platformGroups.some(group => group.id === config.currentGroupId)) config.currentGroupId = null
  return config
}
function readConfig(project) {
  const parsed = contentFromFile(project)
  return normalizeConfig(project, parsed)
}

function atomicWriteConfig(project, config) {
  const file = configPath(project)
  const temp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  const body = JSON.stringify(config, null, 2) + '\n'
  fs.writeFileSync(temp, body, 'utf8')
  let fd = null
  try { fd = fs.openSync(temp, 'r'); fs.fsyncSync(fd) } catch {}
  if (fd !== null) { try { fs.closeSync(fd) } catch {} }
  if (fs.existsSync(file)) {
    try { fs.copyFileSync(file, file + '.bak') } catch {}
  }
  try {
    fs.renameSync(temp, file)
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch {}
    throw new Error('无法保存项目配置：' + error.message)
  }
}

function saveConfig(project, config) {
  config.updatedAt = now()
  atomicWriteConfig(project, config)
  return config
}

function sanitizeConnection(project, input, existing) {
  if (!input || typeof input !== 'object') throw new Error('平台连接参数无效')
  if (containsSecretKey(input)) throw new Error('凭据不保存在项目配置中')
  const platformId = requiredText(input.platformId, '平台标识', 64)
  const platformName = requiredText(input.platformName || platformId, '平台名称', 120)
  const capabilities = input.capabilities && typeof input.capabilities === 'object' ? input.capabilities : {}
  const balance = input.balanceSource && typeof input.balanceSource === 'object' ? input.balanceSource : {}
  const balanceKind = BALANCE_KINDS.has(String(balance.kind)) ? String(balance.kind) : 'unknown'
  const automationState = AUTOMATION_STATES.has(String(input.automationState)) ? String(input.automationState) : 'unknown'
  return {
    id: existing?.id || crypto.randomUUID(),
    projectId: project.id,
    platformId,
    platformName,
    adapterId: optionalText(input.adapterId, 64) || platformId,
    displayName: requiredText(input.displayName || platformName, '显示名称', 120),
    accountLabel: optionalText(input.accountLabel, 160),
    dataDir: optionalText(input.dataDir, 1000),
    executablePath: optionalText(input.executablePath, 1000),
    automationState,
    capabilities: {
      read: Boolean(capabilities.read),
      send: Boolean(capabilities.send),
      readonly: Boolean(capabilities.readonly),
    },
    balanceSource: {
      kind: balanceKind,
      label: optionalText(balance.label, 200),
    },
    enabled: input.enabled !== false,
    createdAt: existing?.createdAt || now(),
    updatedAt: now(),
  }
}

function sanitizeGroup(project, input, existing, groups) {
  if (!input || typeof input !== 'object') throw new Error('平台编组参数无效')
  if (containsSecretKey(input)) throw new Error('凭据不保存在项目配置中')
  const rawWorkers = Array.isArray(input.workerConnectionIds)
    ? input.workerConnectionIds.filter(value => typeof value === 'string' && value.trim()).map(value => value.trim())
    : []
  if (new Set(rawWorkers).size !== rawWorkers.length) throw new Error('平台编组的执行者不能重复')
  const workerConnectionIds = rawWorkers
  // Role-only saves omit the name. Keep the latest custom name even if the
  // role editor was opened before another panel renamed this group.
  const name = input.name === undefined || input.name === LEGACY_DEFAULT_NAME
    ? existing?.name ?? nextDefaultName(groups)
    : requiredText(input.name, '编组名称', 80)
  // Role-only saves omit modelDefaults. Keep the defaults edited elsewhere,
  // while an explicit object (including {}) replaces them.
  const modelDefaults = input.modelDefaults === undefined
    ? sanitizeModelDefaults(existing?.modelDefaults)
    : sanitizeModelDefaults(input.modelDefaults)
  return {
    id: existing?.id || crypto.randomUUID(),
    projectId: project.id,
    name,
    mainConnectionId: optionalText(input.mainConnectionId, 80),
    workerConnectionIds,
    modelDefaults,
    disabledAt: existing?.disabledAt || null,
    createdAt: existing?.createdAt || now(),
    updatedAt: now(),
  }
}

function validateGroups(config) {
  const platforms = new Map(config.platformConnections.map(connection => [connection.id, connection.platformId]))
  const names = new Set()
  for (const group of config.platformGroups) {
    const name = String(group.name || '').trim().toLowerCase()
    if (!name) throw new Error('平台编组名称不能为空')
    if (names.has(name)) throw new Error('平台编组名称不能重复：' + group.name)
    names.add(name)
    if (!group.mainConnectionId || !platforms.has(group.mainConnectionId)) throw new Error('平台编组“' + group.name + '”缺少有效的主 Agent 连接')
    for (const connectionId of group.workerConnectionIds) {
      if (!platforms.has(connectionId)) throw new Error('平台编组“' + group.name + '”引用了不存在的执行者连接')
      if (platforms.get(connectionId) === platforms.get(group.mainConnectionId)) throw new Error('平台编组“' + group.name + '”的主 Agent 不能同时作为同一平台的执行者')
    }
  }
  if (config.currentGroupId && !config.platformGroups.some(group => group.id === config.currentGroupId)) {
    throw new Error('当前平台编组不存在')
  }
}

function getProjectConfig(projectId) {
  const project = findProject(projectId)
  return { project, config: readConfig(project) }
}
function savePlatformConnection(projectId, input) {
  const { project, config } = getProjectConfig(projectId)
  const id = input && typeof input.id === 'string' ? input.id : null
  const existing = id ? config.platformConnections.find(connection => connection.id === id) : null
  if (id && !existing) throw new Error('找不到要更新的平台连接')
  const connection = sanitizeConnection(project, input, existing)
  const index = existing ? config.platformConnections.findIndex(item => item.id === existing.id) : -1
  const duplicate = config.platformConnections.find(item =>
    item.id !== connection.id && item.platformId === connection.platformId &&
    (item.accountLabel || '') === (connection.accountLabel || '') &&
    (item.dataDir || '') === (connection.dataDir || ''))
  if (duplicate) throw new Error('相同平台、账号和数据目录的连接已存在')
  if (index >= 0) config.platformConnections[index] = connection
  else config.platformConnections.push(connection)
  validateGroups(config)
  return { project, config: saveConfig(project, config), connection }
}
function removePlatformConnection(projectId, connectionId) {
  const { project, config } = getProjectConfig(projectId)
  const id = String(connectionId || '')
  const references = config.platformGroups.filter(group => group.mainConnectionId === id || group.workerConnectionIds.includes(id))
  if (references.length) throw new Error('平台连接正被编组使用：' + references.map(group => group.name).join('、'))
  const next = config.platformConnections.filter(connection => connection.id !== id)
  if (next.length === config.platformConnections.length) throw new Error('找不到平台连接')
  config.platformConnections = next
  return { project, config: saveConfig(project, config) }
}
function savePlatformGroup(projectId, input) {
  const { project, config } = getProjectConfig(projectId)
  const id = input && typeof input.id === 'string' ? input.id : null
  const existing = id ? config.platformGroups.find(group => group.id === id) : null
  if (id && !existing) throw new Error('找不到要更新的平台编组')
  const group = sanitizeGroup(project, input, existing, config.platformGroups)
  const index = existing ? config.platformGroups.findIndex(item => item.id === existing.id) : -1
  if (index >= 0) config.platformGroups[index] = group
  else config.platformGroups.push(group)
  validateGroups(config)
  return { project, config: saveConfig(project, config), group }
}
function removePlatformGroup(projectId, groupId) {
  const { project, config } = getProjectConfig(projectId)
  const id = String(groupId || '')
  const next = config.platformGroups.filter(group => group.id !== id)
  if (next.length === config.platformGroups.length) throw new Error('找不到平台编组')
  config.platformGroups = next
  if (config.currentGroupId === id) config.currentGroupId = null
  return { project, config: saveConfig(project, config) }
}
function setCurrentPlatformGroup(projectId, groupId) {
  const { project, config } = getProjectConfig(projectId)
  const id = String(groupId || '')
  const group = config.platformGroups.find(item => item.id === id)
  if (!group) throw new Error('找不到平台编组')
  if (group.disabledAt) throw new Error('平台编组已停用')
  validateGroups({ ...config, currentGroupId: id })
  config.currentGroupId = id
  return { project, config: saveConfig(project, config) }
}

module.exports = {
  CONFIG_FILE, SCHEMA_VERSION,
  getProjectConfig, savePlatformConnection, removePlatformConnection,
  savePlatformGroup, removePlatformGroup, setCurrentPlatformGroup,
}
