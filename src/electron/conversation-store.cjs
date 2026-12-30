'use strict'

// Project conversations: the durable user/main-agent transcript plus a snapshot
// of the platform group used when the conversation was created. Subagent tool
// traffic is stored separately in per-conversation activity files.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const DEFAULT_TITLE = '新对话'
const ROLES = new Set(['user', 'assistant', 'system'])
const PLATFORM_IDS = new Set(['dsh', 'codex', 'workbuddy', 'doubao'])
const STORED_ATTACHMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const CACHE_BACKUP_LIMIT = 50
const CACHE_BACKUP_MAX_BYTES = 256 * 1024 * 1024

function nowIso(clock) { return new Date(clock()).toISOString() }

// Keep the newest backup unconditionally; limit the rest by count and total size.
function pruneCacheBackups(backupDir, currentFile, options = {}) {
  const limit = Number.isFinite(Number(options.limit)) ? Math.max(1, Math.floor(Number(options.limit))) : CACHE_BACKUP_LIMIT
  const maxBytes = Number.isFinite(Number(options.maxBytes)) ? Math.max(0, Math.floor(Number(options.maxBytes))) : CACHE_BACKUP_MAX_BYTES
  const entries = []
  for (const name of fs.readdirSync(backupDir)) {
    if (!name.startsWith('conversation-') || !name.endsWith('.json')) continue
    const full = path.join(backupDir, name)
    try {
      const stat = fs.statSync(full)
      if (!stat.isFile()) continue
      entries.push({ full, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {}
  }
  entries.sort((a, b) => b.mtimeMs - a.mtimeMs || b.full.localeCompare(a.full))
  const current = path.resolve(currentFile)
  let kept = 0
  let keptBytes = 0
  let removed = 0
  for (const entry of entries) {
    const isCurrent = path.resolve(entry.full) === current
    if (isCurrent) { kept += 1; keptBytes += entry.size; continue }
    if (kept < limit && keptBytes + entry.size <= maxBytes) {
      kept += 1
      keptBytes += entry.size
      continue
    }
    try { fs.rmSync(entry.full, { force: true }); removed += 1 } catch {}
  }
  return { kept, removed, keptBytes, limit, maxBytes }
}

function cleanTitle(value, fallback = DEFAULT_TITLE) {
  const text = String(value || '').replace(/\s+/g, ' ').trim()
  if (!text) return fallback
  return text.length > 28 ? text.slice(0, 28) + '…' : text
}

function cleanGroup(group) {
  const source = group && typeof group === 'object' ? group : {}
  const mainPlatformId = String(source.mainPlatformId || '').trim()
  if (!PLATFORM_IDS.has(mainPlatformId)) throw new Error('会话缺少有效的主 Agent 配置')
  const workerPlatformIds = [...new Set((Array.isArray(source.workerPlatformIds) ? source.workerPlatformIds : []).map(String).filter(id => PLATFORM_IDS.has(id) && id !== mainPlatformId))]
  return {
    id: source.id ? String(source.id) : null,
    name: String(source.name || '当前编组').trim() || '当前编组',
    mainPlatformId,
    workerPlatformIds,
  }
}

function publicConversation(record, includeMessages = false) {
  const base = {
    id: record.id,
    projectId: record.projectId,
    title: record.title,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    archivedAt: record.archivedAt || null,
    mainSessionId: record.mainSessionId || null,
    messageCount: Array.isArray(record.messages) ? record.messages.length : 0,
    group: { ...record.group, workerPlatformIds: [...(record.group.workerPlatformIds || [])] },
    mainModel: cleanModel(record.mainModel),
    workerModels: cleanWorkerModels(record.workerModels),
  }
  if (includeMessages) base.messages = (record.messages || []).map(message => ({
    ...message,
    ...(Array.isArray(message.attachments) ? { attachments: message.attachments.map(attachment => ({ ...attachment })) } : {}),
  }))
  return base
}

function cleanModel(source) {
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
  return {
    ...(model !== undefined ? { model } : {}),
    ...(model !== undefined && text('modelLabel', 240) !== undefined ? { modelLabel: text('modelLabel', 240) } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(effort !== undefined && text('effortLabel', 240) !== undefined ? { effortLabel: text('effortLabel', 240) } : {}),
  }
}

function cleanWorkerModels(source) {
  const result = {}
  if (!source || typeof source !== 'object') return result
  for (const id of PLATFORM_IDS) {
    const model = cleanModel(source[id])
    if (model) result[id] = model
  }
  return result
}

function cleanAttachments(source) {
  if (!Array.isArray(source)) return []
  const clean = []
  for (const item of source) {
    if (!item || typeof item !== 'object') continue
    const storedName = String(item.storedName || '')
    if (!STORED_ATTACHMENT.test(storedName)) continue
    const size = Number(item.size)
    clean.push({
      id: String(item.id || storedName).slice(0, 80),
      name: (String(item.name || '附件').replace(/\s+/g, ' ').trim() || '附件').slice(0, 180),
      mime: String(item.mime || 'application/octet-stream').slice(0, 120),
      kind: item.kind === 'image' ? 'image' : 'file',
      size: Number.isFinite(size) ? Math.max(0, Math.floor(size)) : 0,
      storedName,
    })
  }
  return clean
}

class ConversationStore {
  constructor(filePath, options = {}) {
    this.filePath = path.resolve(String(filePath))
    this.clock = typeof options.clock === 'function' ? options.clock : (() => Date.now())
  }

  readData() {
    if (!fs.existsSync(this.filePath)) return { version: 1, conversations: [] }
    let parsed = null
    try { parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) } catch (error) {
      const backup = this.filePath + '.corrupt-' + new Date().toISOString().replace(/[:.]/g, '-')
      try { fs.copyFileSync(this.filePath, backup) } catch {}
      throw new Error('会话数据无法读取：' + (error && error.message ? error.message : String(error)))
    }
    if (!parsed || !Array.isArray(parsed.conversations)) return { version: 1, conversations: [] }
    return { version: 1, conversations: parsed.conversations.filter(item => item && typeof item === 'object' && item.id) }
  }

  writeData(data) {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true })
    const temp = this.filePath + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
    fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', 'utf8')
    try { fs.renameSync(temp, this.filePath) } catch (error) { try { fs.rmSync(temp, { force: true }) } catch {}; throw error }
  }

  list() {
    return this.readData().conversations
      .map(record => publicConversation(record))
      .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
  }

  get(id) {
    const record = this.readData().conversations.find(item => item.id === id)
    return record ? publicConversation(record, true) : null
  }

  raw(id) {
    return this.readData().conversations.find(item => item.id === id) || null
  }

  create(input = {}) {
    const projectId = String(input.projectId || '').trim()
    if (!projectId) throw new Error('缺少项目标识')
    const group = cleanGroup(input.group)
    const created = nowIso(this.clock)
    const record = {
      id: crypto.randomUUID(),
      projectId,
      title: cleanTitle(input.title || '', DEFAULT_TITLE),
      createdAt: created,
      updatedAt: created,
      archivedAt: null,
      mainSessionId: null,
      group,
      mainModel: cleanModel(input.mainModel),
      workerModels: cleanWorkerModels(input.workerModels),
      messages: [],
    }
    const data = this.readData()
    data.conversations.push(record)
    this.writeData(data)
    return publicConversation(record, true)
  }

  remove(id) {
    const value = String(id || '')
    const data = this.readData()
    const index = data.conversations.findIndex(item => item.id === value)
    if (index < 0) throw new Error('找不到该对话')
    const [removed] = data.conversations.splice(index, 1)
    this.writeData(data)
    return publicConversation(removed, true)
  }

  removeByProject(projectId) {
    const value = String(projectId || '')
    const data = this.readData()
    const removed = data.conversations.filter(item => item.projectId === value)
    if (removed.length) {
      data.conversations = data.conversations.filter(item => item.projectId !== value)
      this.writeData(data)
    }
    return removed.map(record => publicConversation(record, true))
  }

  update(id, patch = {}) {
    const data = this.readData()
    const record = data.conversations.find(item => item.id === id)
    if (!record) throw new Error('找不到会话')
    if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
      const title = cleanTitle(patch.title, '')
      if (!title) throw new Error('会话名称不能为空')
      record.title = title
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'archived')) {
      record.archivedAt = patch.archived ? nowIso(this.clock) : null
    }
    // The group is immutable, including when the project reuses a group id.
    record.updatedAt = nowIso(this.clock)
    this.writeData(data)
    return publicConversation(record)
  }

  /** Change only the worker list of an existing conversation; the main platform stays fixed. */
  updateWorkers(id, workerPlatformIds) {
    if (!Array.isArray(workerPlatformIds)) throw new Error('子 Agent 列表格式无效')
    const data = this.readData()
    const record = data.conversations.find(item => item.id === id)
    if (!record) throw new Error('找不到会话')
    const mainPlatformId = record.group && record.group.mainPlatformId
    if (workerPlatformIds.some(value => String(value) === String(mainPlatformId))) {
      throw new Error('主 Agent 不能同时作为子 Agent')
    }
    const workers = [...new Set(workerPlatformIds.map(String).filter(value => PLATFORM_IDS.has(value) && value !== mainPlatformId))]
    record.group = { ...record.group, workerPlatformIds: workers }
    record.updatedAt = nowIso(this.clock)
    this.writeData(data)
    return publicConversation(record)
  }

  setMainSessionId(id, sessionId) {
    const data = this.readData()
    const record = data.conversations.find(item => item.id === id)
    if (!record) throw new Error('找不到会话')
    record.mainSessionId = sessionId ? String(sessionId) : null
    this.writeData(data)
    return publicConversation(record)
  }

  /** Persist model/effort override for one worker platform of this conversation. */
  updateWorkerModel(id, platformId, selection) {
    const platform = String(platformId || '')
    if (!PLATFORM_IDS.has(platform)) throw new Error('未知平台：' + platform)
    const data = this.readData()
    const record = data.conversations.find(item => item.id === id)
    if (!record) throw new Error('找不到会话')
    if (!record.group || !Array.isArray(record.group.workerPlatformIds) || !record.group.workerPlatformIds.includes(platform)) {
      throw new Error('该平台不是当前对话的子 Agent')
    }
    if (!record.workerModels || typeof record.workerModels !== 'object') record.workerModels = {}
    const model = cleanModel(selection)
    if (model) record.workerModels[platform] = model
    else delete record.workerModels[platform]
    record.updatedAt = nowIso(this.clock)
    this.writeData(data)
    return publicConversation(record)
  }

  /** Persist the model/effort override selected for this conversation. */
  updateModel(id, selection) {
    const data = this.readData()
    const record = data.conversations.find(item => item.id === id)
    if (!record) throw new Error('找不到会话')
    const model = cleanModel(selection)
    if (model) record.mainModel = model
    else delete record.mainModel
    record.updatedAt = nowIso(this.clock)
    this.writeData(data)
    return publicConversation(record)
  }

  /**
   * Rebuild the local display cache from the authoritative native platform
   * transcript. The previous cache is backed up first. Attachments and original
   * timestamps are retained only for messages that match by role and exact
   * normalized text; everything else remains available in the backup file.
   */
  rebuildMessagesFromNative(id, nativeMessages, meta = {}) {
    const data = this.readData()
    const record = data.conversations.find(item => item.id === id)
    if (!record) throw new Error('找不到会话')
    const previous = Array.isArray(record.messages) ? record.messages : []
    const source = Array.isArray(nativeMessages) ? nativeMessages : []
    if (meta && meta.sourceIncomplete) throw new Error('平台原生记录来源不完整，不能用来重建本地缓存')
    if (source.some(message => message && message.truncated)) throw new Error('平台原生记录包含被截断的消息，不能用来重建本地缓存')
    const keyOf = (role, text) => role + '\u0000' + String(text == null ? '' : text).replace(/\r\n/g, '\n').trim()
    const previousByKey = new Map()
    for (let index = 0; index < previous.length; index += 1) {
      const old = previous[index]
      if (!old || (old.role !== 'user' && old.role !== 'assistant')) continue
      const key = keyOf(old.role, old.text)
      const list = previousByKey.get(key)
      if (list) list.push(index)
      else previousByKey.set(key, [index])
    }
    const sourceKeyCounts = new Map()
    for (const message of source) {
      if (!message || typeof message !== 'object') continue
      const role = message.role === 'assistant' ? 'assistant' : message.role === 'user' ? 'user' : null
      if (!role) continue
      const text = String(message.text == null ? '' : message.text)
      if (!text.trim()) continue
      const key = keyOf(role, text)
      sourceKeyCounts.set(key, (sourceKeyCounts.get(key) || 0) + 1)
    }
    const used = new Set()
    const stamp = nowIso(this.clock)
    const rebuilt = []
    let preservedAttachments = 0
    let ambiguousMessages = 0
    for (const message of source) {
      if (!message || typeof message !== 'object') continue
      const role = message.role === 'assistant' ? 'assistant' : message.role === 'user' ? 'user' : null
      if (!role) continue
      const text = String(message.text == null ? '' : message.text)
      if (!text.trim()) continue
      const wanted = keyOf(role, text)
      const localCandidates = previousByKey.get(wanted) || []
      const ambiguous = localCandidates.length > 1 || (sourceKeyCounts.get(wanted) || 0) > 1
      if (ambiguous) ambiguousMessages += 1
      const matchIndex = !ambiguous && localCandidates.length === 1 ? localCandidates[0] : -1
      let match = null
      if (matchIndex >= 0 && !used.has(matchIndex)) { used.add(matchIndex); match = previous[matchIndex] }
      const attachments = cleanAttachments(match && match.attachments)
      if (attachments.length) preservedAttachments += attachments.length
      const entry = {
        id: String(message.id || (match && match.id) || crypto.randomUUID()),
        role,
        text,
        createdAt: String(message.createdAt || (match && match.createdAt) || stamp),
      }
      if (attachments.length) entry.attachments = attachments
      rebuilt.push(entry)
    }
    if (!rebuilt.length) throw new Error('平台原生记录里没有可重建的用户/助手消息，本地缓存未改动')
    const unmatched = previous.filter((_message, index) => !used.has(index))
    const unmatchedAttachments = unmatched.reduce((count, message) => count + cleanAttachments(message && message.attachments).length, 0)
    const backupDir = path.join(path.dirname(this.filePath), 'cache-backups')
    fs.mkdirSync(backupDir, { recursive: true })
    const safeId = String(record.id).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 120)
    const backupName = 'conversation-' + safeId + '-' + stamp.replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex') + '.json'
    const backupPath = path.join(backupDir, backupName)
    const backupTemp = backupPath + '.tmp-' + process.pid
    fs.writeFileSync(backupTemp, JSON.stringify({
      conversationId: record.id, projectId: record.projectId, platformId: meta.platformId || null, sessionId: meta.sessionId || null,
      createdAt: stamp, previousMessages: previous, rebuiltMessages: rebuilt,
    }, null, 2) + '\n', 'utf8')
    try { fs.renameSync(backupTemp, backupPath) } catch (error) { try { fs.rmSync(backupTemp, { force: true }) } catch {}; throw error }
    record.messages = rebuilt
    if ((!record.title || record.title === DEFAULT_TITLE) && rebuilt.length) {
      const firstUser = rebuilt.find(message => message.role === 'user')
      if (firstUser) record.title = cleanTitle(firstUser.text, record.title || DEFAULT_TITLE)
    }
    record.updatedAt = stamp
    this.writeData(data)
    let backupRetention
    try { backupRetention = pruneCacheBackups(backupDir, backupPath) } catch (error) {
      backupRetention = { kept: null, removed: 0, keptBytes: null, limit: CACHE_BACKUP_LIMIT, maxBytes: CACHE_BACKUP_MAX_BYTES, error: String(error && error.message ? error.message : error) }
    }
    return {
      conversation: publicConversation(record, true),
      previousCount: previous.length,
      rebuiltCount: rebuilt.length,
      preservedAttachments,
      unmatchedLocalMessages: unmatched.filter(message => message && message.role !== 'system').length,
      unmatchedSystemMessages: unmatched.filter(message => message && message.role === 'system').length,
      unmatchedAttachments,
      ambiguousMessages,
      backupFile: 'cache-backups/' + backupName,
      backupRetention,
    }
  }
  saveMessages(id, messages) {
    const data = this.readData()
    const record = data.conversations.find(item => item.id === id)
    if (!record) throw new Error('找不到会话')
    const stamp = nowIso(this.clock)
    const clean = []
    for (const message of Array.isArray(messages) ? messages : []) {
      if (!message || typeof message !== 'object') continue
      const role = String(message.role || '')
      if (!ROLES.has(role)) continue
      const text = String(message.text ?? '')
      const attachments = cleanAttachments(message.attachments)
      if (!text.trim() && !attachments.length) continue
      const entry = {
        id: String(message.id || crypto.randomUUID()),
        role,
        text,
        createdAt: String(message.createdAt || stamp),
      }
      if (attachments.length) entry.attachments = attachments
      clean.push(entry)
    }
    record.messages = clean
    if ((!record.title || record.title === DEFAULT_TITLE) && clean.length) {
      const firstUser = clean.find(message => message.role === 'user')
      if (firstUser) record.title = cleanTitle(firstUser.text, record.title || DEFAULT_TITLE)
    }
    record.updatedAt = stamp
    this.writeData(data)
    return publicConversation(record)
  }
}

module.exports = { ConversationStore, cleanGroup, cleanTitle, DEFAULT_TITLE, pruneCacheBackups }
