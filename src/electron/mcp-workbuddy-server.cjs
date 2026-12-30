'use strict'

// AgentHub MCP tool server. It exposes enabled subagent adapters (WorkBuddy,
// DSH, Codex, 豆包), the AgentHub skill catalog and quota reads to the main Agent
// (DSH over ACP, Codex over its CLI, WorkBuddy over its MCP Hub, or 豆包 through
// the CLI bridge) via stdio. DSH/Codex use a conversation snapshot in
// AGENTHUB_WORKER_PLATFORMS; native main sessions resolve the bound conversation
// on each call through contextResolver. stdout is JSON-RPC only.

const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const { isAutomationReady, definition, resolveExecutable, readWorkBuddyConversation, sendWorkBuddyMessage, submitWorkBuddyMessage, sendDoubaoMessage, setWorkBuddyModel, startNewWorkBuddyConversation, openWorkBuddyConversation, startNewDoubaoConversation, openDoubaoConversation } = require('./platforms.cjs')
const { parseFrontMatter, discoverSkillFiles } = require('./knowledge.cjs')
const { getPlatformQuota, getQuotas } = require('./quotas.cjs')
const { runCodexTask } = require('./codex-worker.cjs')
const { findCodexExecutable } = require('./codex-quota.cjs')
const { runDshTask } = require('./dsh-worker.cjs')
const dispatchLedger = require('./dispatch-ledger.cjs')
const orchestrationCapabilities = require('./orchestration-capabilities.cjs')
const { requestUserConfirmation } = require('./user-confirmation.cjs')
const { callPlatformRuntime, runtimeEndpointFromEnv } = require('./platform-runtime-bridge.cjs')
const platformArchive = require('./platform-archive.cjs')

const SERVER_INFO = { name: 'agenthub-workbuddy', version: '0.3.0' }
const LEGACY_DISPATCH_TOOLS = new Set(['workbuddy_send', 'workbuddy_read', 'workbuddy_status', 'codex_send', 'dsh_send', 'doubao_send'])
const MAX_SKILL_CHARS = 8000
const MAX_TOTAL_SKILL_CHARS = 24000

function truncate(value, max = 4000) {
  const text = String(value ?? '')
  return text.length > max ? text.slice(0, max) + '…' : text
}

function toolResult(text, isError = false) {
  return { content: [{ type: 'text', text: String(text ?? '') }], isError }
}

function existsFile(file) { try { return fs.statSync(file).isFile() } catch { return false } }
function existsDirectory(dir) { try { return fs.statSync(dir).isDirectory() } catch { return false } }

function safeSkillName(value) {
  const name = String(value || '').trim()
  if (!name || name === '.' || name === '..' || path.basename(name) !== name) throw new Error('无效的技能名称')
  if (/[\\/:*?"<>|]/.test(name)) throw new Error('无效的技能名称：' + name)
  return name
}

function resolveSkillLibrary(explicit) {
  const candidates = []
  if (explicit) candidates.push(path.resolve(explicit))
  if (process.env.AGENTHUB_SKILL_LIBRARY) candidates.push(path.resolve(process.env.AGENTHUB_SKILL_LIBRARY))
  if (process.env.AGENTHUB_HOME) candidates.push(path.join(path.resolve(process.env.AGENTHUB_HOME), '通用', '技能'))
  let dir = process.cwd()
  for (let depth = 0; depth < 8; depth++) {
    candidates.push(path.join(dir, '通用', '技能'))
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  return candidates.find(existsDirectory) || null
}

function skillIndex(library) {
  const index = new Map()
  if (!library) return index
  const entries = discoverSkillFiles(library)
  entries.sort((a, b) => (a.relativeDir.length - b.relativeDir.length) || a.relativeDir.localeCompare(b.relativeDir, 'zh-CN'))
  for (const entry of entries) {
    let raw = ''
    try { raw = fs.readFileSync(entry.file, 'utf8') } catch { continue }
    const parsed = parseFrontMatter(raw)
    const folder = path.basename(entry.dir)
    const name = String(parsed.fields.name || folder).trim() || folder
    if (index.has(name)) continue
    index.set(name, { entry, raw, parsed, name, folder })
  }
  return index
}

function listSkills(library) {
  return [...skillIndex(library).values()]
    .map(item => ({
      name: item.name,
      folder: item.folder,
      relativePath: item.entry.relativeDir + '/SKILL.md',
      description: String(item.parsed.fields.description || '').trim(),
      characters: item.raw.length,
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
}

function readSkillContents(library, names) {
  const wanted = []
  for (const value of Array.isArray(names) ? names : []) {
    const name = safeSkillName(value)
    if (!wanted.includes(name)) wanted.push(name)
  }
  if (!wanted.length) return []
  if (!library) throw new Error('找不到 AgentHub 技能库')
  const index = skillIndex(library)
  let remaining = MAX_TOTAL_SKILL_CHARS
  const selected = []
  for (const name of wanted) {
    const item = index.get(name)
    if (!item) throw new Error('技能库中没有该技能：' + name)
    let raw = item.raw
    const parsed = item.parsed
    const limit = Math.min(MAX_SKILL_CHARS, remaining)
    let truncated = false
    if (raw.length > limit) { raw = raw.slice(0, Math.max(0, limit)); truncated = true }
    remaining -= raw.length
    selected.push({
      name: String(parsed.fields.name || name).trim() || name,
      description: String(parsed.fields.description || '').trim(),
      content: raw,
      truncated,
    })
  }
  return selected
}

function buildSkillRequest(skills, text) {
  if (!skills.length) return text
  const blocks = skills.map(skill => '### 技能：' + skill.name + (skill.description ? '\n' + skill.description : '') + '\n\n' + skill.content + (skill.truncated ? '\n\n（技能内容因长度上限被截断）' : ''))
  return '【AgentHub 技能分配】主 Agent 指定以下技能用于本次交给 WorkBuddy 的任务，请按技能说明执行：\n\n' + blocks.join('\n\n---\n\n') + '\n\n---\n\n【任务】\n' + text
}

function appendAssignment(activityDir, record, conversationId = null, projectId = null) {
  if (!activityDir) return
  const payload = { at: new Date().toISOString(), ...record, ...(conversationId ? { conversationId: String(conversationId) } : {}), ...(projectId ? { projectId: String(projectId) } : {}) }
  const line = JSON.stringify(payload) + '\n'
  try {
    fs.mkdirSync(activityDir, { recursive: true })
    fs.appendFileSync(path.join(activityDir, 'skill-assignments.jsonl'), line, 'utf8')
  } catch {}
  if (conversationId) {
    const safe = String(conversationId)
    if (!/^[A-Za-z0-9_-]{1,120}$/.test(safe)) return
    try {
      const dir = path.join(activityDir, 'conversations')
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(path.join(dir, safe + '.jsonl'), line, 'utf8')
    } catch {}
  }
}

function cleanWorkerModelMap(source) {
  const result = {}
  if (!source || typeof source !== 'object') return result
  for (const id of ['dsh', 'codex', 'workbuddy', 'doubao']) {
    const value = source[id]
    if (!value || typeof value !== 'object') continue
    const model = typeof value.model === 'string' ? value.model.trim().slice(0, 1200) : ''
    const effort = typeof value.effort === 'string' ? value.effort.trim().slice(0, 200) : ''
    if (!model && !effort) continue
    result[id] = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) }
  }
  return result
}

// Normalize a native message body the same way the WorkBuddy reader does, so a
// freshly-submitted user message can be matched against the submitted text
// without whitespace/line-ending noise.
function normalizeNativeText(value) {
  return String(value ?? '')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/\ufeff/g, '')
    .trim()
}

// Given the pre-send baseline snapshot and a post-send read, decide whether the
// submitted text actually appeared as a NEW user message in the target native
// session. A click alone is NOT delivery: only a message that (a) belongs to the
// same bound / newly-confirmed session, and (b) is a user message beyond the
// baseline count whose normalized text equals the submitted text counts. An
// identical historical message that already existed in the baseline can never
// act as evidence.
//
//   baseline      — { sessionId, userCount, userTexts: string[] } before send
//   current       — { sessionId, messages: [{role, text}] } after send
//   submittedText — the text that was submitted (normalized for comparison)
//
// Returns { matched: true } or { matched: false, reason }.
function detectNewUserMessage(baseline, current, submittedText) {
  const wanted = normalizeNativeText(submittedText)
  if (!wanted) return { matched: false, reason: 'empty-submitted-text' }
  const baseSession = baseline && baseline.sessionId ? String(baseline.sessionId) : ''
  const curSession = current && current.sessionId ? String(current.sessionId) : ''
  // A read without a sessionId cannot prove which native chat received the
  // message, so it never counts as confirmation — even when the text matches.
  if (!curSession) return { matched: false, reason: 'missing-session-id' }
  // Same bound session, or a newly-confirmed session (baseline had none yet).
  if (baseSession && baseSession !== curSession) {
    return { matched: false, reason: 'session-mismatch' }
  }
  const messages = Array.isArray(current && current.messages) ? current.messages : []
  const userMessages = messages.filter(message => message && message.role === 'user')
  const rawCount = baseline ? baseline.userCount : undefined
  if (typeof rawCount !== 'number' || !Number.isFinite(rawCount) || rawCount < 0) {
    return { matched: false, reason: 'baseline-missing' }
  }
  const baseCount = Math.floor(rawCount)
  // Only messages beyond the baseline count are candidates — an identical
  // historical message sits at an index below baseCount and is ignored.
  if (userMessages.length <= baseCount) {
    return { matched: false, reason: 'no-new-user-message' }
  }
  for (let index = baseCount; index < userMessages.length; index += 1) {
    if (normalizeNativeText(userMessages[index] && userMessages[index].text) === wanted) {
      return { matched: true }
    }
  }
  return { matched: false, reason: 'new-user-message-text-mismatch' }
}

// A bound WorkBuddy conversation can take ~30 seconds to render a newly sent
// user message while it starts generating. Keep the confirmation window long
// enough for that without exceeding the 60-second MCP tool-call budget.
function workBuddyConfirmationBudget(timeoutMs) {
  const requested = Number(timeoutMs) || 12000
  return Math.max(5000, Math.min(40000, requested))
}
function createPlatformAdapter(port = 9333, dependencies = {}) {
  const automationReady = dependencies.isAutomationReady || isAutomationReady
  const openConversation = dependencies.openWorkBuddyConversation || openWorkBuddyConversation
  const startNewConversation = dependencies.startNewWorkBuddyConversation || startNewWorkBuddyConversation
  const setModel = dependencies.setWorkBuddyModel || setWorkBuddyModel
  const readConversation = dependencies.readWorkBuddyConversation || readWorkBuddyConversation
  const submitMessage = dependencies.submitWorkBuddyMessage || submitWorkBuddyMessage
  const sendMessage = dependencies.sendWorkBuddyMessage || sendWorkBuddyMessage
  return {
    async status(options = {}) {
      const available = await automationReady('workbuddy')
      if (!available) return { available: false, error: 'WorkBuddy 桌面未运行或未开启自动化端口' }
      if (options.workerSessionId) await openConversation(port, options.workerSessionId)
      const state = await readConversation(port)
      return { available: true, title: state.title, busy: Boolean(state.busy), sessionId: state.sessionId || null, lastAgentStatus: state.lastAgentStatus || '' }
    },
    async read({ limit = 20, workerSessionId = null } = {}) {
      const available = await automationReady('workbuddy')
      if (!available) throw new Error('WorkBuddy 桌面未运行或未开启自动化端口')
      if (workerSessionId) await openConversation(port, workerSessionId)
      const state = await readConversation(port)
      // Opening the bound conversation is not enough: if the foreground chat was
      // switched to another session while (or right after) opening, the read-back
      // would return the OTHER conversation's messages. Only a read whose
      // sessionId matches the bound session may be returned as that session.
      if (workerSessionId) {
        const bound = String(workerSessionId)
        const actual = state && state.sessionId ? String(state.sessionId) : ''
        if (!actual || actual !== bound) {
          const error = new Error('WorkBuddy 打开的目标会话与绑定不一致（绑定 ' + bound.slice(0, 12) + '，读到 ' + (actual ? actual.slice(0, 12) : '无 sessionId') + '），拒绝返回其他会话的消息')
          error.sessionMismatch = true
          error.sessionId = actual || bound
          throw error
        }
      }
      const count = Math.max(1, Math.min(40, Number(limit) || 20))
      return {
        title: state.title,
        busy: Boolean(state.busy),
        sessionId: state.sessionId || null,
        lastAgentStatus: state.lastAgentStatus || '',
        messages: (state.messages || []).slice(-count).map(message => ({ id: message.id || '', role: message.role, text: truncate(message.text, 16000), status: message.status || '' })),
      }
    },
    async send({ text, wait = true, timeoutMs = 120000, onDispatched, onRunning, onSessionId, modelSelection, workerSessionId = null, startNewWorkerConversation = false } = {}) {
      const available = await automationReady('workbuddy')
      if (!available) throw new Error('WorkBuddy 桌面未运行或未开启自动化端口')
      if (modelSelection && modelSelection.effort) throw new Error('WorkBuddy 子 Agent 当前不支持推理强度参数')
      const targetSessionId = workerSessionId ? String(workerSessionId) : null
      let reportedSessionId = null
      const earlySessionIds = new Set()
      const noteEarlySession = (sessionId) => { if (sessionId) earlySessionIds.add(String(sessionId)) }
      const reportSession = (sessionId) => {
        const id = sessionId ? String(sessionId) : ''
        if (!id || reportedSessionId === id) return
        reportedSessionId = id
        noteEarlySession(id)
        if (typeof onSessionId === 'function') { try { onSessionId(id) } catch {} }
      }
      const reportDispatched = (event = {}) => {
        noteEarlySession(event && event.sessionId)
        if (typeof onDispatched === 'function') { try { onDispatched(event) } catch {} }
      }
      const reportRunning = (event = {}) => {
        noteEarlySession(event && event.sessionId)
        if (typeof onRunning === 'function') { try { onRunning(event) } catch {} }
      }
      if (targetSessionId) reportSession(targetSessionId)
      // A dispatched worker never inherits whichever chat the user happens to
      // have open. Reopen the conversation's durable worker chat, or create a
      // fresh blank one for the first dispatch. WorkBuddy's model selector is
      // per-conversation, so the target chat MUST be open before setting it.
      if (targetSessionId) await openConversation(port, targetSessionId)
      else if (startNewWorkerConversation) await startNewConversation(port)
      if (modelSelection && modelSelection.model) {
        const applied = await setModel(port, { model: modelSelection.model })
        if (!applied || applied.ok === false) throw new Error((applied && applied.error) || '设置 WorkBuddy 子 Agent 模型失败')
      }
      if (wait === false) {
        // A click is not delivery. Capture the target conversation baseline
        // BEFORE submitting, then poll bounded for a NEW user message whose
        // normalized text equals the submitted text, bound to the same (or a
        // newly-confirmed) native session. Identical historical messages cannot
        // act as evidence; a baseline that cannot be read never falls back to a
        // zero count (which would let an old identical message look new). A
        // timeout, a session switch, or a read that never shows this round's
        // text all yield uncertain (never a false "sent").
        let baselineState = null
        try { baselineState = await readConversation(port) } catch {}
        if (!baselineState || !Array.isArray(baselineState.messages) ||
            (targetSessionId && String(baselineState.sessionId || '') !== targetSessionId)) {
          const error = new Error('WorkBuddy 发送前未能确认目标会话和消息基线，未提交消息')
          error.uncertain = true
          error.deliveryUnconfirmed = true
          error.notSubmitted = true
          error.sessionId = targetSessionId || (baselineState && baselineState.sessionId) || null
          throw error
        }
        const baseline = {
          sessionId: baselineState.sessionId || targetSessionId || null,
          userCount: baselineState.messages.filter(message => message && message.role === 'user').length,
        }
        const submittedText = text
        const sent = await submitMessage(port, text, targetSessionId ? { expectedSessionId: targetSessionId } : { requireBlankConversation: true })
        if (!sent || sent.ok === false) throw new Error(sent && sent.error ? sent.error : 'WorkBuddy 未接受消息')
        const deadline = Date.now() + workBuddyConfirmationBudget(timeoutMs)
        let observedSessionId = baseline.sessionId
        let confirmed = false
        while (Date.now() < deadline) {
          let lastState = null
          try { lastState = await readConversation(port) } catch {}
          const check = detectNewUserMessage(baseline, lastState, submittedText)
          if (check.matched) {
            observedSessionId = String(lastState.sessionId)
            confirmed = true
            break
          }
          await new Promise(resolve => setTimeout(resolve, 400))
        }
        if (!confirmed) {
          const error = new Error('WorkBuddy 已点击发送但未在本轮读到匹配的新用户消息，送达状态未确认')
          error.uncertain = true
          error.deliveryUnconfirmed = true
          error.sessionId = observedSessionId || null
          throw error
        }
        const sessionId = observedSessionId || null
        reportSession(sessionId)
        reportDispatched({ sessionId })
        return { accepted: true, sent: true, wait: false, sessionId }
      }
      const result = await sendMessage(port, text, {
        timeoutMs: Math.max(10000, Math.min(300000, Number(timeoutMs) || 120000)),
        expectedSessionId: targetSessionId || undefined,
        requireBlankConversation: !targetSessionId,
        onDispatched: reportDispatched, onRunning: reportRunning, onSessionId: reportSession,
      })
      // The synchronous send's own read-back is the only trusted session for
      // first-bind: it is taken at the moment the reply was matched to THIS
      // send (before.agentIds). A fresh foreground read here could race a
      // user switching chats and would attribute the other chat's sessionId.
      const confirmedSessionId = result && result.sessionId ? String(result.sessionId) : ''
      if (targetSessionId) {
        if (!confirmedSessionId) {
          const error = new Error('WorkBuddy 已绑定会话的本次回复未能核实原生会话 ID，送达状态未确认，保留原绑定')
          error.uncertain = true
          error.deliveryUnconfirmed = true
          error.sessionId = targetSessionId
          throw error
        }
        if (confirmedSessionId !== String(targetSessionId)) {
          const error = new Error('WorkBuddy 回复会话与已绑定的原生子 Agent 会话不一致，本轮结果未记账')
          error.sessionMismatch = true
          error.sessionId = targetSessionId
          throw error
        }
        reportSession(targetSessionId)
        return {
          accepted: true,
          sent: true,
          wait: true,
          text: truncate(result.text, 16000),
          status: result.status || '',
          sessionId: targetSessionId,
        }
      }
      // First dispatch: bind only to the session the send itself verified. If
      // the send could not confirm a sessionId, refuse to bind to whatever the
      // foreground happens to show and leave the binding unset.
      if (!confirmedSessionId) {
        const error = new Error('WorkBuddy 首次发送后未能核实本次回复的原生会话 ID，未绑定会话')
        error.uncertain = true
        error.deliveryUnconfirmed = true
        throw error
      }
      const conflictingEarly = [...earlySessionIds].filter(id => id !== confirmedSessionId)
      if (conflictingEarly.length) {
        const error = new Error('WorkBuddy 首次发送期间观察到的原生会话与最终回复确认的会话不一致，未绑定会话')
        error.sessionMismatch = true
        error.uncertain = true
        error.deliveryUnconfirmed = true
        error.sessionId = confirmedSessionId
        throw error
      }
      reportSession(confirmedSessionId)
      return {
        accepted: true,
        sent: true,
        wait: true,
        text: truncate(result.text, 16000),
        status: result.status || '',
        sessionId: confirmedSessionId,
      }
    },
  }
}

class WorkBuddyMcpServer {
  constructor(options = {}) {
    this.adapter = options.adapter || createPlatformAdapter(options.port)
    this.enabled = options.enabled !== undefined ? Boolean(options.enabled) : process.env.AGENTHUB_WORKBUDDY_WORKER !== '0'
    this.activityDir = options.activityDir || process.env.AGENTHUB_ACTIVITY_DIR || null
    this.conversationId = options.conversationId || process.env.AGENTHUB_CONVERSATION_ID || null
    this.skillLibrary = options.skillLibrary !== undefined ? options.skillLibrary : resolveSkillLibrary()
    this.projectRoot = options.projectRoot || process.env.AGENTHUB_PROJECT_DIR || null
    this.getQuota = typeof options.getQuota === 'function' ? options.getQuota : ((platformId, quotaOptions) => getPlatformQuota((quotaOptions && quotaOptions.projectRoot) || this.projectRoot, platformId, quotaOptions))
    this.listQuotas = typeof options.listQuotas === 'function' ? options.listQuotas : ((quotaOptions) => getQuotas((quotaOptions && quotaOptions.projectRoot) || this.projectRoot, quotaOptions))
    this.attempts = new Map()
    this.ledger = options.dispatchLedger === false ? null : (options.dispatchLedger || dispatchLedger)
    this.projectId = options.projectId || (this.projectRoot ? path.basename(this.projectRoot) : null)
    this.duplicateWindowMs = Number(options.duplicateWindowMs) || 10 * 60 * 1000
    this.maxWaitMs = Number(options.maxWaitMs) || 900000
    this.clock = options.clock || (() => Date.now())
    this.dshRequests = new Map()
    this.trackTimers = new Set()
    this.trackers = new Map()
    this.trackPollIntervalMs = Number(options.trackPollIntervalMs) || 5000
    this.trackMaxPolls = Number(options.trackMaxPolls) || 30
    this.closed = false
    this.platformRuntime = options.platformRuntime || runtimeEndpointFromEnv()
    const main = options.mainPlatformId ?? process.env.AGENTHUB_MAIN_PLATFORM ?? 'dsh'
    this.mainPlatformId = main
    const knownWorkers = ['workbuddy', 'codex', 'doubao', 'dsh']
    const envWorkers = String(process.env.AGENTHUB_WORKER_PLATFORMS || '').split(',').map(value => value.trim()).filter(value => knownWorkers.includes(value))
    const requestedWorkers = Array.isArray(options.workerPlatforms)
      ? options.workerPlatforms
      : (process.env.AGENTHUB_WORKER_PLATFORMS !== undefined ? envWorkers : (this.enabled ? ['workbuddy'] : []))
    this.workerPlatforms = process.env.AGENTHUB_WORKER_ONLY === '1' ? [] : [...new Set(requestedWorkers
      .filter(id => knownWorkers.includes(id) && id !== main))]
    // Native main sessions expose the union of AgentHub tools through one
    // long-lived HTTP/stdio MCP process. The current conversation decides which
    // worker calls are actually allowed on each tool invocation.
    this.toolWorkerPlatforms = Array.isArray(options.toolWorkerPlatforms)
      ? [...new Set(options.toolWorkerPlatforms.map(String).filter(id => knownWorkers.includes(id)))]
      : [...this.workerPlatforms]
    this.contextResolver = typeof options.contextResolver === 'function' ? options.contextResolver : null
    this.targetAvailability = typeof options.targetAvailability === 'function' ? options.targetAvailability : null
    // The confirmation channel is either injected by tests or resolved from a
    // loopback endpoint configured by the Electron parent process. A model's
    // own confirmed=true argument is never treated as the user's decision.
    this.confirmUserAction = typeof options.confirmUserAction === 'function' ? options.confirmUserAction : null
    this.userConfirmation = options.userConfirmation || null
    if (!this.userConfirmation && process.env.AGENTHUB_USER_CONFIRM_URL) {
      this.userConfirmation = {
        url: String(process.env.AGENTHUB_USER_CONFIRM_URL),
        token: String(process.env.AGENTHUB_USER_CONFIRM_TOKEN || ''),
      }
    }
    if (!this.workerPlatforms.includes('workbuddy')) this.enabled = false
    this.dshAdapter = options.dshAdapter || { send: input => runDshTask({ ...input, cwd: input.cwd || input.projectRoot || this.projectRoot }) }
    this.codexAdapter = options.codexAdapter || {
      send: (input) => {
        const root = input.cwd || input.projectRoot || this.projectRoot
        if (!root) throw new Error('当前没有项目目录，不能派发 Codex')
        return runCodexTask({ ...input, cwd: root })
      },
    }
    this.doubaoPort = Number(options.doubaoPort) || 9334
    this.doubaoAdapter = options.doubaoAdapter || {
      send: async (input) => {
        const targetSessionId = input.workerSessionId ? String(input.workerSessionId) : null
        if (targetSessionId) await openDoubaoConversation(this.doubaoPort, targetSessionId)
        else if (input.startNewWorkerConversation) await startNewDoubaoConversation(this.doubaoPort)
        return await sendDoubaoMessage(this.doubaoPort, input.text, {
          timeoutMs: input.timeoutMs, onDispatched: input.onDispatched, onRunning: input.onRunning, signal: input.signal, modelSelection: input.modelSelection,
          reuseConversation: true,
          ...(targetSessionId ? { expectedSessionId: targetSessionId } : { requireBlankConversation: true }),
        })
      },
    }
    let workerModelsSource = options.workerModels
    if (!workerModelsSource && process.env.AGENTHUB_WORKER_MODELS) {
      try { workerModelsSource = JSON.parse(process.env.AGENTHUB_WORKER_MODELS) } catch {} 
    }
    this.workerModels = cleanWorkerModelMap(workerModelsSource)
    // A dispatch is one attempt of a work item. Supplying a task card / work
    // order version / step makes deduplication durable across restarts; without
    // one, the conversation plus the request hash is the stable fallback key.
    const attemptContextProperties = {
      taskId: { type: 'string', description: 'Optional AgentHub task card id (for example T-0004) that this attempt belongs to.' },
      workOrderId: { type: 'string', description: 'Optional work-order id. Together with workOrderVersion and stepId it forms a durable idempotency key.' },
      workOrderVersion: { type: 'integer', description: 'Work-order version for this attempt. A revised version is a new dedupe key; omit only if no work order is used.' },
      stepId: { type: 'string', description: 'Optional step id inside the work order. Same order + version + step cannot be delivered twice without confirmRetry=true.' },
    }
    const workbuddyTools = [

      {
        name: 'workbuddy_send',
        description: 'Send a task/question to the WorkBuddy subagent running in the WorkBuddy desktop app and wait for its final response. Before dispatching, call agenthub_quota and consider the remaining WorkBuddy balance; low/unknown/expired quota requires quotaAcknowledged=true after telling the user, and exhausted quota is blocked. Use skills to attach selected AgentHub skills; the SKILL.md instructions are included with the task. timeoutMs bounds only this wait, not the task: on timeout the native session stays bound and the task may still be running. Call workbuddy_read to retrieve the late reply; do NOT automatically resend, and use confirmRetry=true only after read confirms the previous request was not received.',
        inputSchema: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The complete task or question for WorkBuddy.' },
            skills: {
              type: 'array',
              items: { type: 'string' },
              description: 'Optional AgentHub skill names (from workbuddy_skills) to distribute to WorkBuddy with this task. The main Agent chooses them; the subagent receives the skill instructions in the same message.',
            },
            ...attemptContextProperties,
            wait: { type: 'boolean', description: 'Wait for WorkBuddy to finish. Defaults to true.' },
            timeoutMs: { type: 'integer', description: 'Maximum wait for this call in milliseconds; capped at 300000. This is a wait budget, not a task deadline; a timeout keeps the native session bound and the task can be read later.' },
            confirmRetry: { type: 'boolean', description: 'Set true only after checking workbuddy_read and confirming the previous identical request was not received.' },
            quotaAcknowledged: { type: 'boolean', description: 'Set true only after reading agenthub_quota and telling the user that WorkBuddy quota is low/unknown/expired and they still want to dispatch. Exhausted quota cannot be overridden.' },
          },
          required: ['text'],
        },
      },
      {
        name: 'workbuddy_skills',
        description: 'List all AgentHub skills available for distribution to the WorkBuddy subagent. The AgentHub main process reads them read-only from the AgentHub home 通用/技能 directory. Pass selected names in workbuddy_send.skills.',
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'workbuddy_read',
        description: 'Read the latest messages and busy/session status from the WorkBuddy subagent. Does not send anything. A completed reply from the bound session is matched back to the original pending/timed-out dispatch and recorded as delivered, so late replies do not need a resend.',
        inputSchema: { type: 'object', properties: { limit: { type: 'integer', description: 'Number of recent messages, 1-40; default 20.' } } },
      },
      {
        name: 'workbuddy_status',
        description: 'Check whether the WorkBuddy desktop automation endpoint is available, busy and which stable session it is showing.',
        inputSchema: { type: 'object', properties: {} },
      },
    ]
    const codexTools = [
      {
        name: 'codex_send',
        description: 'Send a task to the Codex subagent through the official Codex CLI and wait for its final answer. It runs in the current project with a workspace-write sandbox and can create or edit files, so inspect the changed files before reporting completion. Use for implementation, review, debugging or tests. Before larger dispatches check agenthub_quota for codex; a cached low balance needs quotaAcknowledged=true, empty is blocked, unknown/error is allowed but returned as a warning. If a call times out, do not resend automatically; inspect files first and only retry with confirmRetry=true.',
        inputSchema: {
          type: 'object',
          properties: {
            ...attemptContextProperties,
            text: { type: 'string', description: 'The complete task or question for the Codex subagent. Include the acceptance criteria and relevant file paths.' },
            timeoutMs: { type: 'integer', description: 'Maximum wait in milliseconds; capped at 900000. Defaults to 600000; request more for long reviews.', default: 600000 },
            quotaAcknowledged: { type: 'boolean', description: 'Set true only after telling the user that the cached Codex quota is low and they still want to dispatch.' },
            confirmRetry: { type: 'boolean', description: 'Set true only after checking the project files and confirming a previous identical request did not complete.' },
          },
          required: ['text'],
        },
      },
    ]
    const dshTool = {
      name: 'dsh_send',
      description: 'Send one self-contained task to DSH via an independent ACP session in the project. No cross-task context or AgentHub delegation. Interactive permission requests are denied. Wait for the final text and sessionId. Unknown quota returns a warning, low needs user confirmation and empty is blocked. Do not automatically resend after timeout.',
      inputSchema: {
        type: 'object',
        properties: {
          ...attemptContextProperties,
          text: { type: 'string', description: 'Complete task, context and acceptance criteria for DSH.' },
          timeoutMs: { type: 'integer', minimum: 10000, maximum: 300000, default: 120000 },
          quotaAcknowledged: { type: 'boolean', description: 'True only after user confirmation of low DSH quota.' },
          confirmRetry: { type: 'boolean', description: 'True only after verifying an identical task did not complete.' },
        },
        required: ['text'],
      },
    }
    const doubaoTools = [
      {
        name: 'doubao_send',
        description: 'Send a task to the 豆包 (Doubao) desktop subagent and wait for its final answer. AgentHub switches Doubao to a fresh chat, sends the task and returns the reply. Doubao must be launched from AgentHub (automation port) and already logged in. Best for research, writing, brainstorming and second opinions; file side effects depend on Doubao\'s own local-computer capabilities and confirmation settings. Before larger dispatches check agenthub_quota for doubao; low manual balance needs quotaAcknowledged=true, empty is blocked, unknown is allowed but returned as a warning. If a call times out, do not resend automatically.',
        inputSchema: {
          type: 'object',
          properties: {
            ...attemptContextProperties,
            text: { type: 'string', description: 'The complete task or question for the 豆包 subagent.' },
            timeoutMs: { type: 'integer', description: 'Maximum wait in milliseconds; capped at 900000. Defaults to 600000 for long reviews.', default: 600000 },
            quotaAcknowledged: { type: 'boolean', description: 'Set true only after warning the user that the cached 豆包 balance is low and they still want to dispatch.' },
            confirmRetry: { type: 'boolean', description: 'Set true only after checking the Doubao chat and confirming a previous identical request was not delivered.' },
          },
          required: ['text'],
        },
      },
    ]
    const quotaTool = {
      name: 'agenthub_quota',
      description: 'Read remaining balances and quota for the platforms in the current AgentHub group. Call this before distributing work to a subagent and compare the remaining quota with the estimated task size. Returns status (ok/low/empty/unknown/error), source, freshness, windows/credits and reset time. WorkBuddy reads live from its account menu; Codex reads app-server rate limits; other platforms show manual values or unknown.',
      inputSchema: {
        type: 'object',
        properties: {
          platformId: { type: 'string', description: 'Optional platform id: dsh, codex, workbuddy or doubao.' },
          refresh: { type: 'boolean', description: 'Refresh live auto adapters when true. WorkBuddy may briefly open its account menu.' },
        },
      },
    }
    const orchestrationTool = {
      name: 'agenthub_orchestration',
      description: 'Orchestrate structured work in AgentHub: create versioned work orders, submit deliveries, accept or reject with a reason, and manage decision gates. Rejecting creates a new version; old versions are read-only. An open gate blocks dispatch and acceptance for its scope. A resume/freeze gate represents human takeover or a pause; resume requires confirmed=true only after explicit user confirmation, and restored quota or a clock change never resumes by itself. For a single-run continuation, resume-grant records the explicit user one-time authorization without clearing gates; resume-claim rechecks all gates, the current version, permissions and in-flight dispatches atomically, claims only the next unfinished step, and consumes the grant so it cannot run twice. Stopping and transferring are separate persistent states: order-stop-request records a pause request, order-stop-confirm must be approved by the user in AgentHub before it records a stop credential, and order-transfer requires that user-confirmed stop for the current platform and version. A stopConfirmed boolean from the caller is only a claim and never sufficient.',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['order-list', 'order-create', 'order-step', 'order-deliver', 'order-manual-deliver', 'order-accept', 'order-reject', 'order-stop-request', 'order-stop-confirm', 'order-stop-cancel', 'order-transfer-preview', 'order-transfer', 'gate-list', 'gate-create', 'gate-resolve', 'freeze', 'resume', 'resume-grant', 'resume-claim', 'dispatch-resolve', 'capability-list', 'project-summary'] },
          orderId: { type: 'string', description: 'Work order id for order-deliver / order-accept / order-reject.' },
          version: { type: 'integer', description: 'Optional version. Only the current version may receive a delivery or review.' },
          title: { type: 'string', description: 'Work-order title for order-create.' },
          brief: { type: 'string', description: 'Complete work-order brief for order-create.' },
          acceptance: { type: 'string', description: 'Acceptance criteria for order-create.' },
          taskId: { type: 'string', description: 'Optional project task card id such as T-0004.' },
          assignee: { type: 'string', description: 'Optional worker platform id for order-create.' },
          steps: { type: 'array', items: { type: 'string' }, description: 'Optional ordered step titles for order-create.' },
          description: { type: 'string', description: 'Delivery summary for order-deliver.' },
          artifacts: { type: 'array', items: { type: 'string' }, description: 'Artifact references for order-deliver.' },
          dispatchId: { type: 'string', description: 'Receipt id returned by a *_send tool for order-deliver.' },
          reason: { type: 'string', description: 'Reason for rejection, a gate or a freeze/resume decision.' },
          gateId: { type: 'string', description: 'Gate id for gate-resolve and resume.' },
          grantId: { type: 'string', description: 'Single-run resume grant id for resume-claim.' },
          kind: { type: 'string', enum: ['decision', 'design', 'freeze', 'human-takeover', 'human-resume'], description: 'Gate kind for gate-create (default: decision). 内部技术/设计选择不得创建用户门；这类选择用 design，由主 Agent 自行解决。decision 只给真实用户现场动作/真实取舍；freeze/human-takeover/human-resume 是受保护门。' },
          question: { type: 'string', description: 'Decision question for gate-create/freeze.' },
          options: { type: 'array', items: { type: 'string' }, description: 'Optional allowed answers for gate-create.' },
          resolution: { type: 'string', description: 'Chosen answer for gate-resolve.' },
          // gate-resolve: kind=design 的技术门由主 Agent 自行解决；decision/freeze/human-takeover/human-resume 一律由真实用户在 AgentHub 弹窗确认，模型传 confirmed 不算数。
          workOrderId: { type: 'string', description: 'Optional work-order scope for gate-create/freeze.' },
          confirmed: { type: 'boolean', description: 'Set true only after the user explicitly confirmed: resuming a freeze/human-takeover gate (including gate-resolve), transferring scheduling authority, granting a single-run resume, or finalizing an in-flight sent/running dispatch.' },
          toPlatform: { type: 'string', description: 'Target worker platform for order-transfer / order-transfer-preview.' },
          stopConfirmed: { type: 'boolean', description: 'Legacy caller claim only. order-transfer now requires a stop record confirmed by the user via order-stop-request followed by order-stop-confirm; this boolean never substitutes for it.' },
          stopRequestId: { type: 'string', description: 'Stop request id for order-stop-confirm, order-stop-cancel or order-transfer. Omit to use the latest active request for the current platform and version.' },
          stepId: { type: 'string', description: 'Step id for order-step. Also used by dispatch tools to avoid repeating a step already marked done.' },
          stepStatus: { type: 'string', enum: ['pending', 'in_progress', 'done', 'blocked'], description: 'New status for order-step.' },
          actor: { type: 'string', description: 'Who makes the decision; defaults to the current main platform.' },
        },
        required: ['action'],
      },
    }
    const unifiedWorkerTool = {
      name: 'agenthub_worker',
      description: 'AgentHub 统一子 Agent 工具（WorkBuddy/豆包/Codex 共用）。send 只把任务交给目标平台的原生会话并确认接收，不等待最终答案；宿主会持续读取原生进度，最终/失败/中途提问会作为平台事件自动回传给主 Agent。具备本机文件能力的平台由宿主生成业务交接包，只发送指向 manifest 的短触发；不支持本机文件的平台回退为内嵌文本。不要重复派发同一任务，不要按等待时长判定失败。status 查看真实进度和事件；reply 用于同一原生会话回复 needs_input；cancel 请求取消；reconcile 结清账本中结果不明且已无活动 Worker 的旧派发（仅 pending/uncertain/timedOut，必须提供 resolution 与理由，不能代替待办验收）；open-native 打开原生会话；skills 查看可随任务分发的技能。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['send', 'status', 'reply', 'cancel', 'open-native', 'skills', 'reconcile'], description: '统一动作。' },
          platformId: { type: 'string', enum: ['workbuddy', 'codex', 'doubao', 'dsh'], description: '子 Agent 平台；send 必填。' },
          text: { type: 'string', description: 'send 时的完整任务，或 reply 时的答复文本。' },
          dispatchId: { type: 'string', description: 'status/reply/cancel/open-native/reconcile 时的宿主派发 ID。' },
          resolution: { type: 'string', enum: ['delivered', 'not-delivered'], description: 'reconcile 的核实结论：delivered=旧派发已完成交付，not-delivered=旧派发未交付。' },
          reason: { type: 'string', description: 'reconcile 的核实理由或证据路径；宿主会以 main-agent 身份写入 dispatch.resolved。' },
          goalId: { type: 'string', description: '可选平台 Goal ID；默认当前会话的活动 Goal。' },
          taskId: { type: 'string', description: '可选任务卡 ID，例如 T-0004。' },
          todoId: { type: 'string', description: '可选宿主节点/待办 ID；带上后该派发会占用此待办并按其负责人/唯一活动派发校验。' },
          workOrderId: { type: 'string' }, workOrderVersion: { type: 'integer' }, stepId: { type: 'string' },
          skills: { type: 'array', items: { type: 'string' }, description: '可选技能名；宿主或 MCP 会把 SKILL.md 一并随任务发送。' },
          acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: '可选本次派发的验收标准；宿主会写入交接包的 acceptance.md，原生平台没有本机文件能力时随内嵌任务文本保留。' },
          confirmRetry: { type: 'boolean', description: '只有确认相同派发键的前一次未送达时才设为 true。' },
        },
        required: ['action'],
      },
    }
    const unifiedLearningTool = {
      name: 'agenthub_learning',
      description: '记录和读取 AgentHub 的最小事故/教训闭环：record-incident 先记录事实、证据和部分交付（根因默认为 unknown）；confirm-root-cause 只在有证据时确认根因；add-lesson 只在 verified=true 且根因已确认或有明确验证时创建教训，模拟事故不能晋升；list 按平台/工具/错误签名/项目读取 active 教训。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['record-incident', 'confirm-root-cause', 'add-lesson', 'list'] },
          goalId: { type: 'string' }, signature: { type: 'string' }, incidentId: { type: 'string' },
          facts: { type: 'object', description: '事故事实对象，例如 {summary, state, observedAt}' },
          summary: { type: 'string' }, evidence: { type: 'array', items: { type: 'string' } },
          partialDeliverables: { type: 'array', items: { type: 'string' } },
          dispatchId: { type: 'string' }, todoId: { type: 'string' }, platformId: { type: 'string' }, tool: { type: 'string' },
          disposition: { type: 'string' }, verification: { type: 'string' }, simulated: { type: 'boolean' },
          description: { type: 'string' }, rootCause: { type: 'string' }, confirmedBy: { type: 'string' },
          actionToTake: { type: 'string', description: 'add-lesson 的动作（与工具的 action 字段区分）' }, verified: { type: 'boolean' },
          projectId: { type: 'string' }, status: { type: 'string' },
        },
        required: ['action'],
      },
    }

    const unifiedPlanTool = {
      name: 'agenthub_plan',
      description: '维护 AgentHub 平台的节点/待办计划：get 读取宿主推导的节点和待办；set 写入节点、待办、依赖和唯一负责人；assign 指定负责人；accept/reject 由主 Agent 验收或退回已交付待办；close-continuation 在已验收续作覆盖失败/受阻父待办的全部剩余验收范围时，由主 Agent 明确确认后关闭父待办（保留父待办失败事实）。节点完成由宿主根据待办和依赖推导，不能直接标记。',
      inputSchema: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['get', 'set', 'add-todo', 'assign', 'accept', 'reject', 'close-continuation'] },
          goalId: { type: 'string' }, todoId: { type: 'string' }, parentTodoId: { type: 'string' }, nodeId: { type: 'string' }, title: { type: 'string' }, workOrderId: { type: 'string' }, workOrderVersion: { type: 'integer' }, stepId: { type: 'string' }, continuedFromTodoId: { type: 'string' }, inputs: { type: 'array', items: { type: 'string' } }, deliverables: { type: 'array', items: { type: 'string' } }, acceptanceCriteria: { type: 'array', items: { type: 'string' } }, dependsOn: { type: 'array', items: { type: 'string' } }, todo: { type: 'object', description: 'add-todo 可用完整待办对象 {id,nodeId,title,owner,continuedFromTodoId,...}' },
          owner: { type: 'string' }, platformId: { type: 'string' },
          actor: { type: 'string' }, reason: { type: 'string' },
          continuationTodoId: { type: 'string' }, confirmed: { type: 'boolean' }, confirmedBy: { type: 'string' },
          nodes: { type: 'array', items: { type: 'object' }, description: '节点：{id, title, dependsOn:[nodeId], acceptanceCriteria:[string]}' },
          todos: { type: 'array', items: { type: 'object' }, description: '待办：{id, nodeId, title, inputs, deliverables, acceptanceCriteria, dependsOn, owner, continuedFromTodoId, workOrderId, workOrderVersion, stepId}；status/dispatchId/验收结果由宿主写入。' },
        },
        required: ['action'],
      },
    }
    const unifiedGoalTool = {
      name: 'agenthub_goal',
      description: '查看或创建 AgentHub 平台 Goal（不是本会话模型的私有目标）。status 返回当前目标状态、任务要求、真实用户门和在途 Worker 事件；events 返回事件流水；list 列出本会话目标；create 在尚无平台 Goal 的会话创建接受统一 Worker 派发的目标（必须提供 objective，不能宣告完成）。主 Agent 不能自行宣布完成，宿主只在任务卡验收、无在途派发、无未处理事件、无真实用户门时写入完成。',
      inputSchema: {
        type: 'object', properties: {
          action: { type: 'string', enum: ['status', 'events', 'list', 'create'] },
          goalId: { type: 'string' }, dispatchId: { type: 'string' },
          objective: { type: 'string', description: 'create 的目标描述（必填）。' },
          constraints: { type: 'array', items: { type: 'string' }, description: 'create 的边界/约束。' },
          acceptanceCriteria: { type: 'array', items: { type: 'string' }, description: 'create 的验收标准。' },
          requiredTasks: { type: 'array', items: { type: 'string' }, description: 'create 的必需任务 ID；通常留空，仅供宿主完成校验。' },
          planReady: { type: 'boolean', description: 'create 时是否已有计划；默认 false。' },
        }, required: ['action'],
      },
    }
    const unifiedArchiveTool = {
      name: 'agenthub_archive',
      description: '检索和读取 AgentHub 已归档的平台会话（AGENTHUB_HOME/记忆/平台会话）。list 按平台/项目列出最近归档；search 按标题、会话ID、项目、平台检索并有限扫描 transcript 全文；read 读取一个会话的 manifest、transcript 和项目 artifacts 清单。归档是只读副本，不修改平台原生会话。',
      inputSchema: {
        type: 'object', properties: {
          action: { type: 'string', enum: ['list', 'search', 'read'] },
          query: { type: 'string', description: 'search 关键词。' }, platform: { type: 'string', description: 'dsh/codex/workbuddy/doubao' }, project: { type: 'string' },
          sessionId: { type: 'string' }, limit: { type: 'integer' }, includeTranscript: { type: 'boolean' }, maxChars: { type: 'integer' },
        }, required: ['action'],
      },
    }
    this.tools = [
      ...(this.toolWorkerPlatforms.includes('workbuddy') ? workbuddyTools : []),
      ...(this.toolWorkerPlatforms.includes('codex') ? codexTools : []),
      ...(this.toolWorkerPlatforms.includes('dsh') ? [dshTool] : []),
      ...(this.toolWorkerPlatforms.includes('doubao') ? doubaoTools : []),
      quotaTool,
    ]
    if (this.toolWorkerPlatforms.length > 0) this.tools.push(orchestrationTool)
    if (this.platformRuntime) {
      this.tools = this.tools.filter(tool => !LEGACY_DISPATCH_TOOLS.has(tool.name))
      this.tools.push(unifiedWorkerTool, unifiedGoalTool, unifiedPlanTool, unifiedLearningTool, unifiedArchiveTool)
    }
  }

  applyRuntimeContext(context = {}) {
    const knownWorkers = ['workbuddy', 'codex', 'doubao', 'dsh']
    const main = String(context.mainPlatformId || '')
    const workers = Array.isArray(context.workerPlatforms) ? context.workerPlatforms : this.workerPlatforms
    this.workerPlatforms = [...new Set(workers.map(String).filter(id => knownWorkers.includes(id) && id !== main))]
    this.enabled = this.workerPlatforms.includes('workbuddy')
    if (context.mainPlatformId) this.mainPlatformId = String(context.mainPlatformId)
    if (context.workerModels && typeof context.workerModels === 'object') this.workerModels = cleanWorkerModelMap(context.workerModels)
    if (context.conversationId !== undefined) this.conversationId = context.conversationId || null
    if (context.projectRoot !== undefined) this.projectRoot = context.projectRoot || null
    if (context.projectId) this.projectId = String(context.projectId)
    else if (!this.projectId && this.projectRoot) this.projectId = path.basename(this.projectRoot)
    if (context.activityDir !== undefined) this.activityDir = context.activityDir || null
    if (context.skillLibrary !== undefined) this.skillLibrary = context.skillLibrary || null
    return context
  }

  // Native main sessions share one long-lived process. Every tools/call gets its
  // own read-only view so concurrent chats/projects cannot rewrite each other's
  // project root, worker list, conversation or ledger target.
  scopeForContext(context = {}) {
    const knownWorkers = ['workbuddy', 'codex', 'doubao', 'dsh']
    const scope = Object.create(this)
    const main = String(context.mainPlatformId || this.mainPlatformId || 'dsh')
    const workers = Array.isArray(context.workerPlatforms) ? context.workerPlatforms : this.workerPlatforms
    scope.mainPlatformId = main
    scope.workerPlatforms = [...new Set((Array.isArray(workers) ? workers : []).map(String).filter(id => knownWorkers.includes(id) && id !== main))]
    scope.enabled = scope.workerPlatforms.includes('workbuddy')
    scope.workerModels = cleanWorkerModelMap(context.workerModels && typeof context.workerModels === 'object' ? context.workerModels : this.workerModels)
    scope.conversationId = context.conversationId !== undefined ? (context.conversationId || null) : this.conversationId
    scope.projectRoot = context.projectRoot !== undefined ? (context.projectRoot || null) : this.projectRoot
    scope.projectId = context.projectId ? String(context.projectId) : (scope.projectRoot ? path.basename(scope.projectRoot) : (this.projectId || null))
    scope.activityDir = context.activityDir !== undefined ? (context.activityDir || null) : this.activityDir
    scope.skillLibrary = context.skillLibrary !== undefined ? context.skillLibrary : this.skillLibrary
    return scope
  }

  listSkillCatalog() {
    const skills = listSkills(this.skillLibrary)
    return {
      library: this.skillLibrary,
      skills,
      hint: '将选中的技能名放入 agenthub_worker(send) 的 skills 数组；AgentHub 会把对应 SKILL.md 随任务一起交给子 Agent。',
    }
  }


  async quotaForWorker(platformId) {
    try {
      // A dispatch decision must not be made from a stale balance cache.
      return await this.getQuota(platformId, { refresh: true, autoRefresh: true, timeoutMs: 12000, projectRoot: this.projectRoot })
    } catch (error) {
      return { status: 'error', statusLabel: '读取失败', summary: '读取失败', error: error && error.message ? error.message : String(error) }
    }
  }

  async isTargetAvailable(platformId) {
    const id = String(platformId || '').trim()
    if (!id || !this.workerPlatforms.includes(id)) return false
    if (this.targetAvailability) { try { return Boolean(await this.targetAvailability(id)) } catch { return false } }
    if (id === 'workbuddy' || id === 'doubao') { try { return await isAutomationReady(id) } catch { return false } }
    if (id === 'codex') { try { return Boolean(findCodexExecutable()) } catch { return false } }
    if (id === 'dsh') { try { return Boolean(resolveExecutable(definition('dsh'))) } catch { return false } }
    return false
  }

  workerModelFor(platformId) {
    const value = this.workerModels && this.workerModels[platformId]
    return value ? { ...value } : null
  }

  boundWorkerSession(platformId) {
    if (!this.projectRoot || !this.ledger || !this.conversationId) return null
    if (!['workbuddy', 'doubao'].includes(platformId)) return null
    try {
      const binding = this.ledger.workerSessionFor(this.projectRoot, { conversationId: this.conversationId, platformId })
      return binding && binding.sessionId ? String(binding.sessionId) : null
    } catch { return null }
  }

  rememberWorkerSession(platformId, sessionId) {
    if (!sessionId || !this.projectRoot || !this.ledger || !this.conversationId) return
    if (!['workbuddy', 'doubao'].includes(platformId)) return
    const existing = this.boundWorkerSession(platformId)
    if (existing) return
    try {
      this.ledger.bindWorkerSession(this.projectRoot, {
        conversationId: this.conversationId, platformId, sessionId: String(sessionId),
        projectId: this.projectId || null, actor: 'adapter:' + platformId,
      })
    } catch {}
  }

  // A wait timeout ends only this tool call, never the WorkBuddy task. Once the
  // native session is known, a later read can match its final reply back to the
  // original dispatch instead of leaving it uncertain or sending it twice.
  // `dispatchId` must be given explicitly: reconciliation must attribute the
  // reply to the exact dispatch that requested it, never to whichever active
  // record happens to match first.
  reconcileWorkBuddyDispatch(state, dispatchId, sessionIdOverride = null, baseline = null) {
    if (!state || state.busy || !this.projectRoot || !this.ledger || !this.conversationId) return null
    const bound = sessionIdOverride ? String(sessionIdOverride) : this.boundWorkerSession('workbuddy')
    if (!bound || String(state.sessionId || '') !== String(bound)) return null
    if (!dispatchId) return null
    const active = new Set(['pending', 'sent', 'running', 'uncertain', 'timedOut'])
    const dispatch = this.ledger.listDispatches(this.projectRoot, { conversationId: this.conversationId, platformId: 'workbuddy', limit: 100 })
      .find(item => item.id === String(dispatchId))
    if (!dispatch || dispatch.recoveryBlocked === true || !active.has(dispatch.status)) return null
    if (dispatch.sessionId && String(dispatch.sessionId) !== String(bound)) return null
    const normalize = value => String(value || '').replace(/[#*`_~]/g, '').replace(/\s+/g, ' ').trim()
    const probe = normalize(dispatch.requestExcerpt).slice(0, 60)
    if (!probe) return null
    const messages = Array.isArray(state.messages) ? state.messages : []
    let userIndex = -1
    for (let index = 0; index < messages.length; index++) {
      if (messages[index] && messages[index].role === 'user' && normalize(messages[index].text).includes(probe)) userIndex = index
    }
    if (userIndex < 0) return null
    // Only an assistant reply that did not already exist before THIS send may
    // be claimed. Without a baseline keep the legacy behaviour; with a baseline
    // a historical reply is never evidence of this dispatch's completion.
    const knownReplyIds = new Set(Array.isArray(baseline && baseline.agentIds) ? baseline.agentIds.map(String) : [])
    const replies = messages.slice(userIndex + 1).filter(item => item && item.role === 'assistant' && item.text)
    const freshReplies = knownReplyIds.size ? replies.filter(item => !knownReplyIds.has(String(item.id || ''))) : replies
    if (knownReplyIds.size && !freshReplies.length) return null
    const reply = (knownReplyIds.size ? freshReplies : replies).slice(-1)[0]
    if (!reply) return null
    const baseAt = Date.parse(dispatch.sentAt || dispatch.createdAt || '')
    const durationMs = Number.isFinite(baseAt) ? Math.max(0, Date.now() - baseAt) : null
    if (['pending', 'uncertain', 'timedOut'].includes(dispatch.status)) {
      try { this.ledger.resolveDispatch(this.projectRoot, dispatch.id, 'delivered', { actor: 'adapter:workbuddy', reason: '读取原生会话确认本轮最终答复' }) } catch {}
    }
    try {
      this.ledger.finishDispatch(this.projectRoot, dispatch.id, { status: 'delivered', sessionId: bound, responseExcerpt: reply.text, durationMs, terminalSource: 'auto-readback' })
    } catch { return null }
    appendAssignment(this.activityDir, {
      platformId: 'workbuddy',
      dispatchId: dispatch.id,
      ...(dispatch.taskId ? { taskId: dispatch.taskId } : {}),
      ...(dispatch.workOrderId ? { workOrderId: dispatch.workOrderId } : {}),
      ...(dispatch.workOrderVersion !== null && dispatch.workOrderVersion !== undefined ? { workOrderVersion: dispatch.workOrderVersion } : {}),
      ...(dispatch.stepId ? { stepId: dispatch.stepId } : {}),
      target: 'WorkBuddy', skills: [], request: dispatch.requestExcerpt,
      response: reply.text, status: 'delivered', sessionId: bound,
      durationMs: Number.isFinite(durationMs) ? durationMs : null,
    }, this.conversationId, this.projectId)
    return { dispatchId: dispatch.id, status: 'delivered', response: reply.text, sessionId: bound }
  }

  // Bounded automatic tracking for one WorkBuddy dispatch. The host calls this
  // once after a wait timeout (or on turn exit with a pending dispatch) and the
  // returned handle is the only source of truth for progress. It polls the
  // bound native session up to a hard limit and idempotently reconciles a late
  // final reply back to the same dispatchId — never resending, never opening or
  // closing another session, and never fabricating a confirmation. It returns
  // null immediately when there is no bound session or no active dispatch to
  // track, so an unrelated busy desktop is never attributed to this dispatch.
  trackWorkBuddyDispatch(options = {}) {
    if (!this.projectRoot || !this.ledger || !this.conversationId) return null
    const explicitSessionId = options.sessionId ? String(options.sessionId) : null
    const boundFromConversation = this.boundWorkerSession('workbuddy')
    // A dispatchId is mandatory: tracking must attribute the reply to the exact
    // dispatch that requested it, never pick whichever active record matches.
    const dispatchId = options.dispatchId ? String(options.dispatchId) : null
    if (!dispatchId) return null
    const target = this.ledger.listDispatches(this.projectRoot, { conversationId: this.conversationId, platformId: 'workbuddy', limit: 100 })
      .find(item => item.id === dispatchId)
    if (!target) return null
    // Without an explicit session or a conversation binding, chase only the
    // session recorded on THIS dispatch record (never whichever chat is open).
    const bound = explicitSessionId || boundFromConversation || (target.sessionId ? String(target.sessionId) : null)
    if (!bound) return null
    if (target.sessionId && String(target.sessionId) !== String(bound)) return null
    if (target.recoveryBlocked === true) return null
    if (!['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(target.status)) return null
    const guardBinding = Boolean(boundFromConversation) && !explicitSessionId
    const baseline = options.baseline && typeof options.baseline === 'object'
      ? options.baseline
      : (target && Array.isArray(target.baselineAgentIds) && target.baselineAgentIds.length ? { agentIds: target.baselineAgentIds } : null)
    // One tracker per dispatch. A second call for the same dispatchId returns
    // the existing handle instead of starting a parallel poll.
    if (this.trackers.has(dispatchId)) return this.trackers.get(dispatchId)
    const maxPolls = Number(options.maxPolls) || 30
    const pollIntervalMs = Number(options.pollIntervalMs) || 5000
    const startProjectRoot = this.projectRoot
    const startContext = this.conversationId
    const startBound = bound
    let polls = 0
    let timer = null
    let stopped = false
    let inFlight = false
    // stop() is idempotent and tears down the timer + registry entry. It never
    // writes the ledger; only reconcile does, and it is guarded against a stale
    // process/context right before it writes.
    const stop = (reason) => {
      if (stopped) return
      stopped = true
      if (timer) { clearTimeout(timer); timer = null }
      this.trackTimers.delete(handle)
      this.trackers.delete(dispatchId)
    }
    // Serial poll: the next tick is only scheduled after the current read has
    // completed, so a slow read can never overlap the next one. A stale read
    // that resolves after close/cancel/context-switch is dropped before any
    // ledger write.
    const tick = async () => {
      if (stopped) return
      if (inFlight) return
      inFlight = true
      try {
        if (this.closed || this.projectRoot !== startProjectRoot || this.conversationId !== startContext) { stop('context'); return }
        polls += 1
        let state = null
        try {
          state = await this.adapter.read({ limit: 20, workerSessionId: bound })
        } catch {
          state = null
        }
        // Re-validate after the await: the process may have been closed or the
        // context/binding changed while the slow read was in flight. A stale
        // reply must never be written back to an old process or new context.
        if (stopped || this.closed) return
        if (this.projectRoot !== startProjectRoot || this.conversationId !== startContext) { stop('context'); return }
        const currentBinding = this.boundWorkerSession('workbuddy')
        if (guardBinding) {
          if (currentBinding !== startBound) { stop('rebound'); return }
        } else {
          // Explicit/dispatch-record tracking (a first-send timeout before the
          // conversation has any binding) is only valid while no other session
          // becomes bound and the dispatch record still names this session.
          if (currentBinding && String(currentBinding) !== String(bound)) { stop('rebound'); return }
          const current = this.ledger.listDispatches(this.projectRoot, { conversationId: this.conversationId, platformId: 'workbuddy', limit: 100 })
            .find(item => item.id === dispatchId)
          if (current && current.sessionId && String(current.sessionId) !== String(bound)) { stop('rebound'); return }
        }
        // A transient read failure (state == null) must NOT abort the loop
        // early: fall through so the poll limit is still enforced and the next
        // serial poll is still scheduled. Only a matching reply stops it.
        const reconciled = state && this.reconcileWorkBuddyDispatch(state, dispatchId, guardBinding ? null : bound, baseline)
        if (reconciled) { stop('delivered'); return }
        if (polls >= maxPolls) { stop('limit'); return }
        // Schedule the next serial poll only after this one fully completed.
        if (!stopped) {
          timer = setTimeout(tick, pollIntervalMs)
          if (timer.unref && typeof timer.unref === 'function') timer.unref()
        }
      } finally {
        inFlight = false
      }
    }
    const handle = { dispatchId, sessionId: bound, cancel: () => stop('cancelled') }
    this.trackTimers.add(handle)
    this.trackers.set(dispatchId, handle)
    tick()
    return handle
  }

  // Restart/context entry point: after a process restart (or a fresh context),
  // scan the ledger for active workbuddy dispatches owned by THIS conversation
  // and resume bounded tracking for each one whose sessionId is already the
  // verified bound session. Only a verified matching binding is resumed — never
  // a dispatch bound to another session, and never an unbound one. Tracking only
  // reads back and reconciles; it never resends.
  resumeWorkBuddyTracking(options = {}) {
    if (!this.projectRoot || !this.ledger || !this.conversationId) return []
    const bound = this.boundWorkerSession('workbuddy')
    const active = new Set(['pending', 'sent', 'running', 'uncertain', 'timedOut'])
    const dispatches = this.ledger.listDispatches(this.projectRoot, { conversationId: this.conversationId, platformId: 'workbuddy', limit: 100 })
      .filter(item => active.has(item.status) && item.recoveryBlocked !== true && item.sessionId && (!bound || String(item.sessionId) === String(bound)))
    const resumed = []
    for (const dispatch of dispatches) {
      if (this.closed) break
      // With a verified conversation binding only matching dispatches resume;
      // without one, an unbound first-send timeout resumes ONLY against its own
      // ledger-recorded sessionId — never a foreground chat, never a new bind.
      const handle = this.trackWorkBuddyDispatch({ dispatchId: dispatch.id, ...(bound ? {} : { sessionId: dispatch.sessionId }), pollIntervalMs: options.pollIntervalMs || this.trackPollIntervalMs, maxPolls: options.maxPolls || this.trackMaxPolls })
      if (handle) resumed.push(handle)
    }
    return resumed
  }

  auditDispatchResult(platformId, dispatchId, attempt, outcome, payload = {}) {
    this.lastAuditError = null
    if (!dispatchId || !this.projectRoot || !this.ledger) return null
    try {
      return this.ledger.auditExternalReceipt(this.projectRoot, {
        at: payload.at || new Date().toISOString(), dispatchId, outcome,
        workOrderId: attempt && attempt.workOrderId ? attempt.workOrderId : null,
        workOrderVersion: attempt ? attempt.workOrderVersion : null,
        stepId: attempt && attempt.stepId ? attempt.stepId : null,
        sessionId: payload.sessionId || null, message: payload.message || '',
        source: platformId + ':adapter', actor: 'adapter:' + platformId,
        recoveryBlocked: payload.recoveryBlocked === true,
        baselineAgentIds: Array.isArray(payload.baselineAgentIds) ? payload.baselineAgentIds : null,
      })
    } catch (error) { this.lastAuditError = error; return null }
  }

  async dispatchExternalWorker(platformId, args = {}, signal) {
    const target = { codex: 'Codex', doubao: '豆包', dsh: 'DSH' }[platformId]
    if (!this.workerPlatforms.includes(platformId)) return toolResult(target + ' 未在当前平台编组中启用为子 Agent。', true)
    const text = String(args.text || '').trim()
    if (!text) return toolResult('text 不能为空', true)
    const quota = await this.quotaForWorker(platformId) || { status: 'unknown' }
    if (quota && quota.status === 'empty') {
      return toolResult(target + ' 余额已耗尽，不能派发任务。' + (quota.summary ? '当前：' + quota.summary + '。' : '') + '请先在 AgentHub 的「平台余额」充值或更新余额，再重试。', true)
    }
    if (quota && (quota.status === 'low' || quota.status === 'unknown' || quota.status === 'error' || quota.stale) && args.quotaAcknowledged !== true) {
      return toolResult('派发前需要确认 ' + target + ' 额度：状态=' + (quota.statusLabel || quota.status) + (quota.stale ? '（余额可能已过期，需核实）' : '') + '，' + (quota.summary || '未知') + (quota.error ? '；' + quota.error : '') + '。请先调用 agenthub_quota 查看并告知用户；如果用户确认仍要派发，设置 quotaAcknowledged=true 后重试，重试时还需要你在 AgentHub 界面确认。', true)
    }
    if (quota && (quota.status === 'low' || quota.status === 'unknown' || quota.status === 'error' || quota.stale) && args.quotaAcknowledged === true) {
      const approved = await this.askUserConfirmation({
        action: 'quota-acknowledgement', title: '确认在额度提醒下继续派发',
        summary: '继续把任务发送给 ' + target,
        details: [
          '额度状态：' + (quota.statusLabel || quota.status) + (quota.stale ? '（余额可能已过期/待核实）' : ''),
          '余额：' + (quota.summary || '未知'),
          quota.error ? '错误：' + quota.error : '',
          '任务：' + truncate(text, 220),
          '只有你在 AgentHub 界面确认后才会真正发送。',
        ].filter(Boolean),
      })
      if (!approved) return toolResult('用户没有在 AgentHub 界面确认在额度提醒下继续派发，任务未发送。', true)
    }
    let quotaWarning = null
    if (quota && (quota.status === 'unknown' || quota.status === 'error')) quotaWarning = '未能读取 ' + target + ' 的可用余额，本次派发未阻断；请知悉。' + (quota.error ? truncate(quota.error, 160) : '')
    else if (quota && quota.stale) quotaWarning = target + ' 的余额缓存可能已过期，派发前请刷新或核实。'
    const attemptIdentity = [args.taskId, args.workOrderId, args.workOrderVersion, args.stepId].filter(value => value !== undefined && value !== null && value !== '').join('|')
    const memoryKey = [this.projectId || this.projectRoot || '', this.conversationId || '', platformId + ':' + text + (attemptIdentity ? '|' + attemptIdentity : '')].join('\n')
    const now = this.clock()
    const previous = this.attempts.get(memoryKey)
    if (previous && now - previous.at < this.duplicateWindowMs && args.confirmRetry !== true) {
      return toolResult('相同请求在近期已经发送，状态为 ' + previous.state + '。为避免重复执行，本次未发送。请先检查 ' + target + ' 的平台会话或项目文件；确认前一次未送达后，才可设置 confirmRetry=true 再发。', true)
    }
    const attempt = {
      taskId: args.taskId ? String(args.taskId) : null,
      workOrderId: args.workOrderId ? String(args.workOrderId) : null,
      workOrderVersion: args.workOrderVersion === undefined || args.workOrderVersion === null || args.workOrderVersion === '' || !Number.isFinite(Number(args.workOrderVersion)) ? null : Number(args.workOrderVersion),
      stepId: args.stepId ? String(args.stepId) : null,
    }
    const targetProblem = this.projectRoot && this.ledger
      ? this.ledger.assertOrderDispatchTarget(this.projectRoot, { workOrderId: attempt.workOrderId, workOrderVersion: attempt.workOrderVersion, platformId, stepId: attempt.stepId })
      : null
    if (targetProblem) return toolResult(targetProblem, true)
    const blockingGate = this.projectRoot && this.ledger
      ? this.ledger.findBlockingGate(this.projectRoot, { workOrderId: attempt.workOrderId, taskId: attempt.taskId })
      : null
    if (blockingGate) return toolResult('存在未解决的决策门（gateId=' + blockingGate.id + '）：' + (blockingGate.reason || blockingGate.question) + '。冻结/接管/待决策期间不能派发；请先在 AgentHub 解决后再试。', true)
    const requestHash = dispatchLedger.hashText(text)
    const dedupeKey = dispatchLedger.buildDedupeKey({
      projectId: this.projectId || this.projectRoot || '',
      conversationId: this.conversationId || '',
      platformId,
      requestHash,
      ...attempt,
    })
    const persisted = this.projectRoot && this.ledger
      ? this.ledger.findLatestByDedupeKey(this.projectRoot, dedupeKey)
      : null
    const strongIdentity = Boolean(attempt.workOrderId || attempt.taskId)
    const persistedAge = persisted ? now - Date.parse(persisted.updatedAt || persisted.createdAt || 0) : Infinity
    if (persisted && args.confirmRetry !== true && (
      strongIdentity ||
      ['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(persisted.status) ||
      persistedAge < this.duplicateWindowMs
    )) {
      const label = { pending: '发送中/未确认', delivered: '已收到回复', failed: '失败', uncertain: '结果不确定', timedOut: '超时', cancelled: '已取消' }[persisted.status] || persisted.status
      return toolResult('相同派发键已有记录（dispatchId=' + persisted.id + '，状态=' + label + '）。为避免重复执行，本次未发送。请先检查平台会话或项目文件；确认前一次未送达/未完成后，才可设置 confirmRetry=true 再发，或改用新的工作单版本。', true)
    }
    const longWorker = platformId === 'codex' || platformId === 'doubao'
    const platformCap = longWorker ? this.maxWaitMs : Math.min(this.maxWaitMs, 300000)
    const defaultWait = longWorker ? 600000 : 120000
    const timeoutMs = Math.min(platformCap, Math.max(10000, Number(args.timeoutMs) || defaultWait))
    let pendingDispatch = null
    if (this.projectRoot && this.ledger) {
      try {
        // Register under the ledger business lock so the stop/freeze/duplicate
        // guards are re-checked atomically with the pending registration — a
        // competing process cannot record a stop or the same dedupe key between
        // our earlier checks and this write.
        pendingDispatch = this.ledger.beginDispatchGuarded(this.projectRoot, {
          at: new Date(now).toISOString(),
          platformId,
          conversationId: this.conversationId || null,
          projectId: this.projectId || null,
          ...attempt,
          dedupeKey,
          requestHash,
          text,
          confirmRetry: args.confirmRetry === true,
          duplicateWindowMs: this.duplicateWindowMs,
          retryOf: persisted && args.confirmRetry === true ? persisted.id : null,
        })
      } catch (ledgerError) {
        return toolResult('无法写入派发记录，本次未发送：' + (ledgerError && ledgerError.message ? ledgerError.message : String(ledgerError)), true)
      }
    }
    const dispatchId = pendingDispatch ? pendingDispatch.id : null
    this.attempts.set(memoryKey, { at: now, state: 'sending' })
    const startedAt = Date.now()
    let sentRecorded = false
    const markSent = (event = {}) => {
      if (sentRecorded) return
      sentRecorded = true
      if (!pendingDispatch) return
      try { this.ledger.markDispatchSent(this.projectRoot, dispatchId, { at: new Date(now).toISOString(), sessionId: event && event.sessionId ? event.sessionId : null }) } catch {}
    }
    let runningRecorded = false
    const markRunning = (event = {}) => {
      if (runningRecorded) return
      runningRecorded = true
      if (!pendingDispatch) return
      try { this.ledger.markDispatchRunning(this.projectRoot, dispatchId, { at: new Date(now).toISOString(), sessionId: event && event.sessionId ? event.sessionId : null }) } catch {}
    }
    try {
      const adapter = { codex: this.codexAdapter, doubao: this.doubaoAdapter, dsh: this.dshAdapter }[platformId]
      const workerModel = this.workerModelFor(platformId)
      const targetWorkerSession = platformId === 'doubao' ? this.boundWorkerSession('doubao') : null
      const result = await adapter.send({ text, timeoutMs, projectRoot: this.projectRoot, ...(signal ? { signal } : {}), onDispatched: markSent, onRunning: markRunning, ...(workerModel ? { modelSelection: workerModel } : {}), ...(platformId === 'doubao' ? { workerSessionId: targetWorkerSession, startNewWorkerConversation: !targetWorkerSession } : {}) })
      if (platformId === 'doubao' && targetWorkerSession && result && result.sessionId && String(result.sessionId) !== String(targetWorkerSession)) {
        throw new Error('豆包当前会话与已绑定的原生子 Agent 会话不一致，本轮结果未记账')
      }
      if (platformId === 'doubao') this.rememberWorkerSession('doubao', result && result.sessionId)
      const durationMs = Number(result && result.durationMs) || (Date.now() - startedAt)
      const responseText = truncate(result && result.text ? result.text : '', 6000)
      this.attempts.set(memoryKey, { at: now, state: 'sent' })
      let auditResult = null
      if (pendingDispatch) auditResult = this.auditDispatchResult(platformId, dispatchId, attempt, 'delivered', { at: new Date(now).toISOString(), sessionId: result && result.sessionId ? result.sessionId : null, message: responseText })
      appendAssignment(this.activityDir, {
        platformId,
        ...(dispatchId ? { dispatchId } : {}),
        ...(attempt.taskId ? { taskId: attempt.taskId } : {}),
        ...(attempt.workOrderId ? { workOrderId: attempt.workOrderId } : {}),
        ...(attempt.workOrderVersion !== null ? { workOrderVersion: attempt.workOrderVersion } : {}),
        ...(attempt.stepId ? { stepId: attempt.stepId } : {}),
        target,
        skills: [],
        request: truncate(text, 4000),
        response: responseText,
        status: 'sent',
        sessionId: result && result.sessionId ? result.sessionId : null,
        durationMs,
      }, this.conversationId, this.projectId)
      return toolResult(JSON.stringify({
        ok: true,
        ...(dispatchId ? { dispatchId, attemptStatus: pendingDispatch ? (auditResult && auditResult.accepted ? 'delivered' : 'audit-only') : 'unrecorded' } : {}),
        platformId,
        target,
        ...(attempt.taskId ? { taskId: attempt.taskId } : {}),
        ...(attempt.workOrderId ? { workOrderId: attempt.workOrderId } : {}),
        ...(attempt.workOrderVersion !== null ? { workOrderVersion: attempt.workOrderVersion } : {}),
        ...(attempt.stepId ? { stepId: attempt.stepId } : {}),
        text: responseText,
        sessionId: result && result.sessionId ? result.sessionId : null,
        durationMs,
        usage: result && result.usage ? result.usage : null,
        quota: quota ? { status: quota.status, statusLabel: quota.statusLabel, summary: quota.summary, source: quota.source, updatedAt: quota.updatedAt, windows: quota.windows || [] } : null,
        quotaWarning,
      }))
    } catch (error) {
      const uncertain = Boolean(error && error.uncertain) || sentRecorded
      this.attempts.set(memoryKey, { at: now, state: uncertain ? 'uncertain' : 'failed' })
      if (pendingDispatch) this.auditDispatchResult(platformId, dispatchId, attempt, uncertain ? 'uncertain' : 'failed', { at: new Date(now).toISOString(), sessionId: error?.sessionId || null, message: error && error.message ? error.message : String(error) })
      appendAssignment(this.activityDir, {
        platformId,
        ...(dispatchId ? { dispatchId } : {}),
        ...(attempt.taskId ? { taskId: attempt.taskId } : {}),
        ...(attempt.workOrderId ? { workOrderId: attempt.workOrderId } : {}),
        ...(attempt.workOrderVersion !== null ? { workOrderVersion: attempt.workOrderVersion } : {}),
        ...(attempt.stepId ? { stepId: attempt.stepId } : {}),
        target,
        skills: [],
        request: truncate(text, 4000),
        status: uncertain ? 'uncertain' : 'failed',
        sessionId: error?.sessionId || null,
        durationMs: error?.durationMs ?? (Date.now() - startedAt),
        error: truncate(error && error.message ? error.message : String(error), 240),
      }, this.conversationId, this.projectId)
      const hint = uncertain ? '消息可能已送达，请先检查平台会话或项目文件，不要自动重发。'
        : platformId === 'dsh' ? '请检查 DSH 安装、账号登录和 ACP 权限。' : '请确认平台已安装、已登录并且自动化入口可用。'
      return toolResult(target + ' 请求未确认完成：' + (error?.message || String(error)) + (dispatchId ? '（dispatchId=' + dispatchId + '）' : '') + '。' + hint, true)
    }
  }
  async askUserConfirmation(request) {
    if (this.confirmUserAction) {
      try {
        const decision = await this.confirmUserAction(request)
        return Boolean(decision && (decision.approved === true || decision === true))
      } catch { return false }
    }
    if (!this.userConfirmation || !this.userConfirmation.url) return false
    try {
      const decision = await requestUserConfirmation(this.userConfirmation, request)
      return Boolean(decision && decision.approved === true)
    } catch { return false }
  }

  async handleOrchestration(args = {}) {
    const action = String(args.action || '')
    const projectRoot = this.projectRoot
    const actor = String(args.actor || this.mainPlatformId || 'main-agent')
    if (!projectRoot) return toolResult('当前没有项目目录，不能使用编排工具', true)
    if (!this.ledger) return toolResult('当前环境未启用编排账本', true)
    const orderId = args.orderId || args.workOrderId || null
    try {
      if (action === 'resume-grant') {
        if (!orderId) return toolResult('resume-grant 需要 orderId', true)
        if (args.confirmed !== true) return toolResult('单次续跑必须由用户明确开启，只有确认后才能设置 confirmed=true。', true)
        // Lock the version the user is authorizing. If the work order is revised
        // while the confirmation dialog is open, the grant must not silently land
        // on the newer version.
        const orderBefore = this.ledger.getOrder(projectRoot, orderId)
        if (!orderBefore) return toolResult('找不到工作单：' + orderId, true)
        const lockedVersion = Number(args.version) || orderBefore.currentVersion
        if (lockedVersion !== orderBefore.currentVersion) return toolResult('工作单当前版本是 v' + orderBefore.currentVersion + '，与请求续跑的版本 v' + lockedVersion + ' 不一致，请刷新后重新授权。', true)
        const approved = await this.askUserConfirmation({
          action: 'resume-grant', title: '授权单次续跑',
          summary: '为工作单 ' + orderId + '（当前版本 v' + lockedVersion + '）授权一次续跑（只会继续下一个未完成步骤）',
          details: ['目标版本：v' + lockedVersion, args.reason ? '说明：' + args.reason : '', '授权只能使用一次；条件不满足或版本变化时不会执行。'].filter(Boolean),
        })
        if (!approved) return toolResult('用户没有在 AgentHub 界面确认这次单次续跑授权，操作未执行。', true)
        const grant = this.ledger.grantSingleResume(projectRoot, { orderId, actor, reason: args.reason || '', confirmed: true, version: lockedVersion })
        return toolResult(JSON.stringify({ ok: true, grant }))
      }
      if (action === 'resume-claim') {
        if (!args.grantId) return toolResult('resume-claim 需要 grantId', true)
        const grant = this.ledger.claimSingleResume(projectRoot, args.grantId, {
          stepId: args.stepId || null, platformId: args.toPlatform || args.assignee || undefined,
          availablePlatforms: this.workerPlatforms, actor,
        })
        return toolResult(JSON.stringify({ ok: true, grant, nextStep: grant.stepId, platformId: grant.platformId }))
      }
      if (action === 'order-manual-deliver') {
        if (!orderId) return toolResult('order-manual-deliver 需要 orderId', true)
        if (args.confirmed !== true) return toolResult('人工投递必须有用户明确确认，只有确认后才能设置 confirmed=true。', true)
        // Lock the version being delivered. A manual delivery must land on the
        // version the user saw, not silently on a newer version if the order is
        // revised while the confirmation dialog is open. An order that does not
        // exist yet is left to the ledger to reject after confirmation, so the
        // user-confirmation gate still runs first (never skipped for a missing
        // order).
        const orderBefore = this.ledger.getOrder(projectRoot, orderId)
        const lockedVersion = orderBefore ? (args.version !== undefined && args.version !== null ? Number(args.version) : orderBefore.currentVersion) : null
        if (orderBefore && lockedVersion !== orderBefore.currentVersion) return toolResult('工作单当前版本是 v' + orderBefore.currentVersion + '，与请求投递的版本 v' + lockedVersion + ' 不一致，请刷新后重新投递。', true)
        const approved = await this.askUserConfirmation({
          action: 'order-manual-deliver', title: '登记人工投递',
          summary: '为工作单 ' + orderId + (lockedVersion !== null ? '（当前版本 v' + lockedVersion + '）' : '') + ' 登记一份不调用任何平台的人工交付',
          details: [(lockedVersion !== null ? '目标版本：v' + lockedVersion : ''), args.description ? '交付说明：' + args.description : '', ...(Array.isArray(args.artifacts) && args.artifacts.length ? ['产物引用：' + args.artifacts.join('、')] : []), '确认后会写入带人工凭据的交付记录。'].filter(Boolean),
        })
        if (!approved) return toolResult('用户没有在 AgentHub 界面确认这次人工投递，操作未执行。', true)
        const order = this.ledger.manualDelivery(projectRoot, orderId, {
          version: lockedVersion !== null ? lockedVersion : args.version, description: args.description, artifacts: args.artifacts, actor, confirmed: true,
        })
        return toolResult(JSON.stringify({ ok: true, order, manual: true }))
      }
      if (action === 'order-step') {
        if (!orderId) return toolResult('order-step 需要 orderId', true)
        if (!args.stepId) return toolResult('order-step 需要 stepId', true)
        const order = this.ledger.setOrderStep(projectRoot, orderId, { stepId: args.stepId, status: args.stepStatus, actor, ...(args.version !== undefined && args.version !== null ? { version: args.version } : {}) })
        return toolResult(JSON.stringify({ ok: true, order }))
      }
      if (action === 'order-stop-request') {
        if (!orderId) return toolResult('order-stop-request 需要 orderId', true)
        const stop = this.ledger.requestOrderStop(projectRoot, orderId, { actor, reason: args.reason || '', version: args.version })
        return toolResult(JSON.stringify({ ok: true, stop, reused: Boolean(stop && stop.reused) }))
      }
      if (action === 'order-stop-confirm') {
        if (!orderId) return toolResult('order-stop-confirm 需要 orderId', true)
        if (args.confirmed !== true) return toolResult('确认停止必须由用户在 AgentHub 界面明确确认，只有确认后才能设置 confirmed=true。', true)
        const order = this.ledger.getOrder(projectRoot, orderId)
        if (!order) return toolResult('找不到工作单：' + orderId, true)
        const stop = this.ledger.activeStopRequest(order, args.stopRequestId || null)
        if (!stop) return toolResult('没有与当前执行平台匹配的待确认停止请求；请先调用 order-stop-request。', true)
        if (stop.status === 'confirmed') return toolResult('该停止请求已由用户确认，可直接在用户确认后转交。', true)
        if (stop.status !== 'requested') return toolResult('该停止请求已失效，请重新请求。', true)
        const approved = await this.askUserConfirmation({
          action: 'order-stop-confirm', title: '确认原执行平台已停止',
          summary: '确认工作单《' + order.title + '》在 ' + stop.platformId + ' 上已停止执行',
          details: [
            '当前版本：v' + order.currentVersion,
            '停止请求：' + stop.id + (stop.reason ? '（' + stop.reason + '）' : ''),
            '请先在平台原生会话中核对：是否仍在执行、是否有未回传的交付或错误。',
            '该记录只暂停这张工作单的派发、单次续跑和转交；其他工作单或未绑定派发不会被它拦截。',
            '确认后记录用户确认的停止凭据并暂停这张工作单向该平台的新派发；不会自动转交，转交仍需单独确认。',
          ],
        })
        if (!approved) return toolResult('用户没有在 AgentHub 界面确认原执行平台已停止，停止凭据未写入。', true)
        const confirmed = this.ledger.confirmOrderStop(projectRoot, orderId, { requestId: stop.id, confirmed: true, actor: 'user', note: args.reason || '' })
        return toolResult(JSON.stringify({ ok: true, stop: confirmed }))
      }
      if (action === 'order-stop-cancel') {
        if (!orderId) return toolResult('order-stop-cancel 需要 orderId', true)
        if (args.confirmed !== true) return toolResult('取消停止请求必须由用户在 AgentHub 界面明确确认，只有确认后才能设置 confirmed=true。', true)
        const order = this.ledger.getOrder(projectRoot, orderId)
        if (!order) return toolResult('找不到工作单：' + orderId, true)
        const stop = this.ledger.activeStopRequest(order, args.stopRequestId || null)
        if (!stop) return toolResult('没有与当前执行平台匹配的停止请求，无法取消。', true)
        const approved = await this.askUserConfirmation({
          action: 'order-stop-cancel', title: '取消停止请求并恢复派发',
          summary: '取消工作单《' + order.title + '》在 ' + stop.platformId + ' 的停止请求',
          details: [
            '已确认停止后取消，会让该工作单重新允许向原执行平台派发。',
            '请确认原平台不再执行，或已能安全恢复后再取消。',
            args.reason ? '说明：' + args.reason : '',
          ].filter(Boolean),
        })
        if (!approved) return toolResult('用户没有在 AgentHub 界面确认取消停止请求，状态保持不变。', true)
        const cancelled = this.ledger.cancelOrderStop(projectRoot, orderId, { requestId: stop.id, confirmed: true, actor: 'user', reason: args.reason || '' })
        return toolResult(JSON.stringify({ ok: true, stop: cancelled }))
      }
      if (action === 'order-transfer-preview') {
        if (!orderId) return toolResult('order-transfer-preview 需要 orderId', true)
        const target = args.toPlatform || args.assignee
        return toolResult(JSON.stringify({ ok: true, preview: this.ledger.transferPreview(projectRoot, orderId, target), targetAvailable: await this.isTargetAvailable(target) }))
      }
      if (action === 'order-transfer') {
        if (!orderId) return toolResult('order-transfer 需要 orderId', true)
        const target = args.toPlatform || args.assignee
        if (!target) return toolResult('order-transfer 需要 toPlatform', true)
        if (args.confirmed !== true) return toolResult('转交主调度权必须由用户明确确认，只有确认后才能设置 confirmed=true。', true)
        const targetAvailable = await this.isTargetAvailable(String(target))
        const preview = this.ledger.transferPreview(projectRoot, orderId, target)
        if (preview.fromPlatform && !preview.stopConfirmed) {
          if (preview.stopRequest) return toolResult('停止请求尚未由用户在 AgentHub 确认（' + preview.stopRequest.id + '），不能转交；请先调用 order-stop-confirm。', true)
          return toolResult('转交前必须先由用户在 AgentHub 确认原执行平台（' + preview.fromPlatform + '）已停止：先调用 order-stop-request，再调用 order-stop-confirm。仅设置 stopConfirmed=true 是调用方声明，不足以转交。', true)
        }
        const approved = await this.askUserConfirmation({
          action: 'order-transfer', title: '转交工作单调度权',
          summary: '将工作单《' + preview.title + '》从 ' + (preview.fromPlatform || '未分配') + ' 转交给 ' + target,
          details: [
            '当前版本：v' + preview.currentVersion,
            '目标平台当前' + (targetAvailable ? '可用' : '不可用'),
            '在途或结果不明的派发：' + (preview.activeDispatches.length ? preview.activeDispatches.map(item => item.id + '(' + item.status + ')').join('、') : '无'),
            '停止确认：' + (preview.stopRequest ? preview.stopRequest.id + '（用户在 AgentHub 确认，' + (preview.stopRequest.confirmedAt || '时间未知') + '）' : '无需（工作单未分配原执行平台）'),
            args.reason ? '说明：' + args.reason : '',
          ].filter(Boolean),
        })
        if (!approved) return toolResult('用户没有在 AgentHub 界面确认这次转交，操作未执行。', true)
        const order = this.ledger.transferOrder(projectRoot, orderId, {
          toPlatform: target, stopRequestId: preview.stopRequest ? preview.stopRequest.id : null, targetAvailable,
          confirmed: true, actor, reason: args.reason || '',
        })
        return toolResult(JSON.stringify({ ok: true, order, preview }))
      }
      if (action === 'dispatch-resolve') {
        if (!args.dispatchId) return toolResult('dispatch-resolve 需要 dispatchId', true)
        const currentDispatch = this.ledger.snapshot(projectRoot).dispatches.find(item => item.id === args.dispatchId)
        if (currentDispatch && ['sent', 'running'].includes(currentDispatch.status) && args.confirmed !== true) {
          return toolResult('仍标记为 sent/running 的在途派发必须由用户确认平台已结束后，设置 confirmed=true 才能核实。', true)
        }
        const approved = await this.askUserConfirmation({
          action: 'dispatch-resolve', title: '人工核实派发结果',
          summary: '把派发 ' + args.dispatchId + ' 核实为 ' + (args.resolution === 'delivered' ? '已送达' : args.resolution === 'not-delivered' ? '未送达' : String(args.resolution || '未知结论')),
          details: [args.reason ? '核实说明：' + args.reason : '', '请先在平台原生会话或项目文件中核对实际结果。'].filter(Boolean),
        })
        if (!approved) return toolResult('用户没有在 AgentHub 界面确认这次派发核实，操作未执行。', true)
        const dispatch = this.ledger.resolveDispatch(projectRoot, args.dispatchId, args.resolution, { actor: args.actor || actor, reason: args.reason || '', confirmed: true })
        return toolResult(JSON.stringify({ ok: true, dispatch }))
      }
      if (action === 'capability-list') {
        return toolResult(JSON.stringify({ ok: true, stages: orchestrationCapabilities.stages, platforms: orchestrationCapabilities.listOrchestrationCapabilities() }))
      }
      if (action === 'project-summary') {
        return toolResult(JSON.stringify({ ok: true, summary: this.ledger.projectSummary(projectRoot) }))
      }
      if (action === 'order-list') {
        return toolResult(JSON.stringify({ ok: true, orders: this.ledger.listOrders(projectRoot, { taskId: args.taskId }) }))
      }
      if (action === 'order-create') {
        const order = this.ledger.createOrder(projectRoot, {
          title: args.title, brief: args.brief, acceptance: args.acceptance, taskId: args.taskId || null,
          steps: args.steps, assignee: args.assignee || null, platformId: args.assignee || null,
          conversationId: this.conversationId || null, createdBy: actor,
        })
        return toolResult(JSON.stringify({ ok: true, order }))
      }
      if (action === 'order-deliver') {
        if (!orderId) return toolResult('order-deliver 需要 orderId', true)
        const order = this.ledger.submitOrderDelivery(projectRoot, orderId, {
          version: args.version, description: args.description, artifacts: args.artifacts,
          dispatchId: args.dispatchId, submittedBy: actor,
        })
        return toolResult(JSON.stringify({ ok: true, order }))
      }
      if (action === 'order-accept' || action === 'order-reject') {
        if (!orderId) return toolResult(action + ' 需要 orderId', true)
        const order = this.ledger.reviewOrder(projectRoot, orderId, {
          version: args.version, decision: action === 'order-accept' ? 'accept' : 'reject',
          reason: args.reason, actor,
        })
        return toolResult(JSON.stringify({ ok: true, order }))
      }
      if (action === 'gate-list') {
        return toolResult(JSON.stringify({ ok: true, gates: this.ledger.listGates(projectRoot, { taskId: args.taskId, openOnly: args.openOnly === true }) }))
      }
      if (action === 'gate-create') {
        const gate = this.ledger.createGate(projectRoot, {
          kind: args.kind || 'decision', taskId: args.taskId || null, workOrderId: orderId,
          platformId: this.mainPlatformId || null, question: args.question || '需要作出决定',
          options: args.options, reason: args.reason, createdBy: actor,
        })
        return toolResult(JSON.stringify({ ok: true, gate }))
      }
      if (action === 'gate-resolve') {
        if (!args.gateId) return toolResult('gate-resolve 需要 gateId', true)
        const targetGate = this.ledger.snapshot(projectRoot).gates.find(gate => gate.id === String(args.gateId))
        if (!targetGate) return toolResult('找不到决策门：' + args.gateId, true)
        const technical = targetGate.kind === 'design'
        if (!technical) {
          // Every genuine user/protected gate requires the real AgentHub modal.
          // A model-supplied confirmed=false or confirmed=true is never trusted.
          const approved = await this.askUserConfirmation({
            action: 'gate-resolve', title: '确认解除决策门',
            summary: '把决策门 ' + args.gateId + ' 的结论设为“' + String(args.resolution || '') + '”',
            details: [args.reason ? '说明：' + args.reason : '', '只有真实用户在 AgentHub 窗口确认后才会解除这个决策门。'].filter(Boolean),
          })
          if (!approved) return toolResult('用户没有在 AgentHub 界面确认解除这个决策门，操作未执行。', true)
        }
        const gate = this.ledger.resolveGate(projectRoot, args.gateId, args.resolution, { actor: technical ? actor : 'user', reason: args.reason || '', confirmed: technical ? false : true })
        return toolResult(JSON.stringify({ ok: true, gate, technicalGate: technical }))
      }
      if (action === 'freeze') {
        const gate = this.ledger.createGate(projectRoot, {
          kind: args.kind || 'freeze', taskId: args.taskId || null, workOrderId: orderId,
          platformId: this.mainPlatformId || null, question: args.question || '暂停新的派发',
          reason: args.reason || '等待人工确认', createdBy: actor,
        })
        return toolResult(JSON.stringify({ ok: true, gate, frozen: true }))
      }
      if (action === 'resume') {
        if (!args.gateId) return toolResult('resume 需要 gateId', true)
        if (args.confirmed !== true) return toolResult('resume 必须由用户明确确认，只有确认后才能设置 confirmed=true。', true)
        const approved = await this.askUserConfirmation({
          action: 'resume', title: '解除冻结并恢复派发',
          summary: '把决策门 ' + args.gateId + ' 恢复为已解除',
          details: [args.reason ? '说明：' + args.reason : '', '恢复后主 Agent 可能继续处理被暂停的工作单。'].filter(Boolean),
        })
        if (!approved) return toolResult('用户没有在 AgentHub 界面确认恢复派发，操作未执行。', true)
        const gate = this.ledger.resolveGate(projectRoot, args.gateId, 'resumed', { actor, reason: args.reason || '用户确认恢复', confirmed: true })
        return toolResult(JSON.stringify({ ok: true, gate, resumed: true }))
      }
      return toolResult('未知编排动作：' + action, true)
    } catch (error) {
      return toolResult('编排操作失败：' + (error && error.message ? error.message : String(error)), true)
    }
  }

  async callHost(method, params = {}, options = {}) {
    if (!this.platformRuntime) throw new Error('AgentHub 平台宿主通道不可用')
    return callPlatformRuntime(this.platformRuntime, method, params, options)
  }

  async handleUnifiedLearning(args = {}) {
    try {
      const action = String(args.action || '').trim()
      const conversationId = this.conversationId
      if (!conversationId) return toolResult('当前会话没有 AgentHub conversationId，无法操作事故/教训。', true)
      const base = { conversationId, goalId: args.goalId || null }
      if (action === 'record-incident') return toolResult(JSON.stringify(await this.callHost('learning.record-incident', { ...base, signature: args.signature, facts: args.facts, summary: args.summary, evidence: args.evidence, partialDeliverables: args.partialDeliverables, dispatchId: args.dispatchId, todoId: args.todoId, platformId: args.platformId, tool: args.tool, disposition: args.disposition, verification: args.verification, simulated: args.simulated === true }, { timeoutMs: 30000 })))
      if (action === 'confirm-root-cause') return toolResult(JSON.stringify(await this.callHost('learning.confirm-root-cause', { ...base, incidentId: args.incidentId, description: args.description || args.rootCause, evidence: args.evidence, confirmedBy: args.confirmedBy || 'main-agent' }, { timeoutMs: 30000 })))
      if (action === 'add-lesson') return toolResult(JSON.stringify(await this.callHost('learning.add-lesson', { ...base, incidentId: args.incidentId, signature: args.signature, rootCause: args.rootCause, action: args.actionToTake, verification: args.verification, verified: args.verified === true, platformId: args.platformId, tool: args.tool, simulated: args.simulated === true, projectId: args.projectId }, { timeoutMs: 30000 })))
      if (action === 'list') return toolResult(JSON.stringify(await this.callHost('learning.list', { ...base, status: args.status, signature: args.signature, platformId: args.platformId, tool: args.tool, projectId: args.projectId }, { timeoutMs: 30000 })))
      return toolResult('未知事故/教训动作：' + action, true)
    } catch (error) { return toolResult('事故/教训操作失败：' + (error && error.message ? error.message : String(error)), true) }
  }

  async handleUnifiedPlan(args = {}) {
    try {
      const action = String(args.action || '').trim()
      const conversationId = this.conversationId
      if (!conversationId) return toolResult('当前会话没有 AgentHub conversationId，无法操作计划。', true)
      const base = { conversationId, goalId: args.goalId || null }
      if (action === 'get') return toolResult(JSON.stringify(await this.callHost('plan.get', base, { timeoutMs: 30000 })))
      if (action === 'set') return toolResult(JSON.stringify(await this.callHost('plan.set', { ...base, nodes: args.nodes, todos: args.todos }, { timeoutMs: 30000 })))
      if (action === 'add-todo') return toolResult(JSON.stringify(await this.callHost('plan.add-todo', { ...base, ...(args.todo && typeof args.todo === 'object' ? args.todo : { id: args.todoId, nodeId: args.nodeId, title: args.title, owner: args.owner || args.platformId, continuedFromTodoId: args.continuedFromTodoId, inputs: args.inputs, deliverables: args.deliverables, acceptanceCriteria: args.acceptanceCriteria, dependsOn: args.dependsOn }) }, { timeoutMs: 30000 })))
      if (action === 'assign') return toolResult(JSON.stringify(await this.callHost('todo.assign', { ...base, todoId: args.todoId, owner: args.owner || args.platformId }, { timeoutMs: 30000 })))
      if (action === 'accept') return toolResult(JSON.stringify(await this.callHost('todo.accept', { ...base, todoId: args.todoId, actor: args.actor || 'main-agent', reason: args.reason || '' }, { timeoutMs: 30000 })))
      if (action === 'reject') return toolResult(JSON.stringify(await this.callHost('todo.reject', { ...base, todoId: args.todoId, actor: args.actor || 'main-agent', reason: args.reason || '' }, { timeoutMs: 30000 })))
      if (action === 'close-continuation') return toolResult(JSON.stringify(await this.callHost('todo.close-continuation', { ...base, parentTodoId: args.parentTodoId || args.todoId, continuationTodoId: args.continuationTodoId, confirmed: args.confirmed === true, confirmedBy: args.confirmedBy || 'main-agent', reason: args.reason || '' }, { timeoutMs: 30000 })))
      return toolResult('未知计划动作：' + action, true)
    } catch (error) {
      return toolResult('计划操作失败：' + (error && error.message ? error.message : String(error)), true)
    }
  }

  async handleUnifiedWorker(args = {}) {
    try {
      const action = String(args.action || '').trim()
      if (action === 'skills') return toolResult(JSON.stringify(this.listSkillCatalog()))
      const conversationId = this.conversationId
      if (!conversationId) return toolResult('当前会话没有 AgentHub conversationId，无法调用统一 Worker。', true)
      if (action === 'send') {
        const platformId = String(args.platformId || '').trim()
        if (!['workbuddy', 'codex', 'doubao', 'dsh'].includes(platformId)) return toolResult('platformId 必须是 workbuddy、codex、doubao 或 dsh', true)
        const text = String(args.text || '').trim()
        if (!text) return toolResult('send 的 text 不能为空', true)
        let outbound = text
        if (Array.isArray(args.skills) && args.skills.length) {
          const selected = readSkillContents(this.skillLibrary, args.skills)
          if (selected.length) outbound = buildSkillRequest(selected, text)
        }
        const payload = {
          conversationId, platformId, text: outbound, goalId: args.goalId || null,
          taskId: args.taskId || null, workOrderId: args.workOrderId || null, workOrderVersion: args.workOrderVersion,
          stepId: args.stepId || null, todoId: args.todoId || null, skills: Array.isArray(args.skills) ? args.skills : [], confirmRetry: args.confirmRetry === true,
          acceptanceCriteria: Array.isArray(args.acceptanceCriteria) ? args.acceptanceCriteria : undefined,
        }
        const model = this.workerModelFor(platformId)
        if (model) payload.modelSelection = model
        const result = await this.callHost('worker.send', payload, { timeoutMs: 120000 })
        return toolResult(JSON.stringify(result))
      }
      if (action === 'status') {
        const result = await this.callHost('worker.status', { conversationId, goalId: args.goalId || null, dispatchId: args.dispatchId || null })
        return toolResult(JSON.stringify(result))
      }
      if (action === 'reply') {
        if (!args.dispatchId) return toolResult('reply 需要 dispatchId', true)
        const result = await this.callHost('worker.reply', { conversationId, dispatchId: args.dispatchId, text: args.text || '' })
        return toolResult(JSON.stringify(result))
      }
      if (action === 'cancel') {
        if (!args.dispatchId) return toolResult('cancel 需要 dispatchId', true)
        const result = await this.callHost('worker.cancel', { conversationId, dispatchId: args.dispatchId })
        return toolResult(JSON.stringify(result))
      }
      if (action === 'reconcile') {
        if (!args.dispatchId) return toolResult('reconcile 需要 dispatchId', true)
        const resolution = String(args.resolution || '').trim()
        if (!['delivered', 'not-delivered'].includes(resolution)) return toolResult('reconcile 的 resolution 必须是 delivered 或 not-delivered', true)
        const reason = String(args.reason || '').trim()
        if (!reason) return toolResult('reconcile 需要给出核实理由或证据', true)
        const result = await this.callHost('worker.reconcile', { conversationId, dispatchId: args.dispatchId, resolution, reason }, { timeoutMs: 30000 })
        return toolResult(JSON.stringify(result))
      }
      if (action === 'open-native') {
        if (!args.dispatchId) return toolResult('open-native 需要 dispatchId', true)
        const result = await this.callHost('worker.open-native', { conversationId, dispatchId: args.dispatchId })
        return toolResult(JSON.stringify(result))
      }
      return toolResult('未知的统一 Worker 动作：' + action, true)
    } catch (error) { return toolResult('统一 Worker 操作失败：' + (error && error.message ? error.message : String(error)), true) }
  }

  archiveHome() {
    if (process.env.AGENTHUB_HOME) return path.resolve(process.env.AGENTHUB_HOME)
    if (this.projectRoot) {
      const candidate = path.resolve(this.projectRoot, '..', '..', '..', '..')
      if (fs.existsSync(path.join(candidate, '协作', 'bus', 'projects'))) return candidate
    }
    return null
  }

  async handlePlatformArchive(args = {}) {
    try {
      const home = this.archiveHome()
      if (!home) return toolResult('当前进程没有 AGENTHUB_HOME，无法读取 AgentHub 归档。', true)
      const action = String(args.action || 'list').toLowerCase()
      if (action === 'list' || action === 'search') {
        const result = platformArchive.searchArchive(home, {
          query: action === 'list' ? '' : String(args.query || ''),
          platform: args.platform ? String(args.platform) : '',
          project: args.project ? String(args.project) : '',
          limit: args.limit, includeTranscript: args.includeTranscript !== false,
        })
        return toolResult(JSON.stringify(result))
      }
      if (action === 'read') {
        if (!args.sessionId) return toolResult('read 需要 sessionId。', true)
        const result = platformArchive.readArchiveSession(home, String(args.platform || ''), String(args.sessionId), { maxChars: args.maxChars })
        return toolResult(JSON.stringify(result), result.ok === false)
      }
      return toolResult('未知归档动作：' + action, true)
    } catch (error) { return toolResult('读取平台归档失败：' + (error && error.message ? error.message : String(error)), true) }
  }

  async handlePlatformGoal(args = {}) {
    try {
      const action = String(args.action || 'status').trim()
      const conversationId = this.conversationId
      if (!conversationId) return toolResult('当前会话没有 AgentHub conversationId，无法读取平台 Goal。', true)
      if (action === 'list') {
        const goals = await this.callHost('goal.list', { conversationId })
        return toolResult(JSON.stringify({ goals }))
      }
      if (action === 'create') {
        const objective = String(args.objective || '').trim()
        if (!objective) return toolResult('create 需要 objective', true)
        const existing = await this.callHost('goal.list', { conversationId })
        if (Array.isArray(existing) && existing.some(goal => goal && (goal.status === 'active' || goal.status === 'waiting_user'))) {
          return toolResult('当前会话已有平台 Goal，不能重复创建。', true)
        }
        const goal = await this.callHost('goal.create', {
          conversationId, objective,
          constraints: Array.isArray(args.constraints) ? args.constraints : [],
          acceptanceCriteria: Array.isArray(args.acceptanceCriteria) ? args.acceptanceCriteria : [],
          requiredTasks: Array.isArray(args.requiredTasks) ? args.requiredTasks : [],
          planReady: args.planReady === true,
        }, { timeoutMs: 30000 })
        return toolResult(JSON.stringify({ ok: true, goal }))
      }
      if (action === 'events') {
        const events = await this.callHost('goal.events', { conversationId, goalId: args.goalId || undefined, dispatchId: args.dispatchId || undefined })
        return toolResult(JSON.stringify({ events: events.slice(-100) }))
      }
      if (action === 'status') {
        const state = await this.callHost('goal.state', { conversationId, goalId: args.goalId || null })
        const goal = state.goal ? { id: state.goal.id, status: state.goal.status, objective: state.goal.objective, requiredTasks: state.goal.requiredTasks, waitingFor: state.goal.waitingFor, completionEvidence: state.goal.completionEvidence, autoContinueCount: state.goal.autoContinueCount } : null
        const workers = (state.workers || []).map(worker => ({ platformId: worker.platformId, dispatchId: worker.dispatchId, state: worker.state, nativeSessionId: worker.nativeSessionId, taskId: worker.taskId, lastObservedAt: worker.lastObservedAt, lastEvent: (worker.lastEvents || []).slice(-1)[0] || null }))
        const recentEvents = (state.events || []).filter(event => ['final', 'failed', 'cancelled', 'needs_input', 'progress', 'tool_started', 'tool_completed'].includes(event.type)).slice(-20).map(event => ({ seq: event.seq, type: event.type, platformId: event.platformId, dispatchId: event.dispatchId, taskId: event.taskId, createdAt: event.createdAt, deliveredAt: event.deliveredAt, payload: event.payload }))
        return toolResult(JSON.stringify({ goal, workers, recentEvents }))
      }
      return toolResult('未知的平台 Goal 动作：' + action, true)
    } catch (error) { return toolResult('读取平台 Goal 失败：' + (error && error.message ? error.message : String(error)), true) }
  }

  async callTool(name, args = {}, requestId = Symbol()) {
    if (this.platformRuntime && LEGACY_DISPATCH_TOOLS.has(name)) return toolResult('旧的平台专用派发/读取工具已停用。请统一使用 agenthub_worker（send/status/reply/cancel/open-native），并等待宿主平台事件，不要再按旧方式同步等待或重发。', true)
    if (name === 'agenthub_worker') return this.handleUnifiedWorker(args)
    if (name === 'agenthub_plan') return this.handleUnifiedPlan(args)
    if (name === 'agenthub_learning') return this.handleUnifiedLearning(args)
    if (name === 'agenthub_goal') return this.handlePlatformGoal(args)
    if (name === 'agenthub_archive') return this.handlePlatformArchive(args)
    if (name === 'dsh_send') {
      if (this.closed || this.dshRequests.has(requestId)) return toolResult('DSH 派发已关闭或请求 ID 重复', true)
      const controller = new AbortController()
      this.dshRequests.set(requestId, controller)
      try { return await this.dispatchExternalWorker('dsh', args, controller.signal) }
      finally { this.dshRequests.delete(requestId) }
    }
    if (name === 'agenthub_orchestration') return this.handleOrchestration(args)
    if (name === 'agenthub_quota') {
      try {
        const platformId = args.platformId ? String(args.platformId) : null
        if (platformId) {
          const quota = await this.getQuota(platformId, { refresh: args.refresh === true || (platformId === 'workbuddy' && args.refresh !== false), autoRefresh: true, projectRoot: this.projectRoot })
          return toolResult(JSON.stringify({ platformId, quota }))
        }
        const quotas = await this.listQuotas({ refresh: args.refresh === true, autoRefresh: true, projectRoot: this.projectRoot })
        return toolResult(JSON.stringify(quotas))
      } catch (error) {
        return toolResult('读取平台额度失败：' + (error && error.message ? error.message : String(error)), true)
      }
    }
    if (name === 'codex_send') return this.dispatchExternalWorker('codex', args)
    if (name === 'doubao_send') return this.dispatchExternalWorker('doubao', args)
    if (!this.enabled) return toolResult('WorkBuddy 未在当前平台编组中启用为子 Agent。', true)
    if (name === 'workbuddy_skills') {
      return toolResult(JSON.stringify(this.listSkillCatalog()))
    }
    if (name === 'workbuddy_status') {
      const bound = this.boundWorkerSession('workbuddy')
      const status = await this.adapter.status(bound ? { workerSessionId: bound } : undefined)
      let quota = null
      try { quota = await this.getQuota('workbuddy', { refresh: false, autoRefresh: true, projectRoot: this.projectRoot }) } catch {}
      return toolResult(JSON.stringify({ ...status, quota }))
    }
    if (name === 'workbuddy_read') {
      const bound = this.boundWorkerSession('workbuddy')
      if (this.conversationId && this.mainPlatformId !== 'workbuddy' && !bound) {
        return toolResult('当前对话还没有绑定 WorkBuddy 原生子 Agent 会话；请先在 AgentHub 派发任务并确认原生会话 ID，不能读取平台当前打开的其他聊天。', true)
      }
      const state = await this.adapter.read({ limit: args.limit, ...(bound ? { workerSessionId: bound } : {}) })
      // A manual read reconciles the exact dispatch owned by this bound session
      // (verified sessionId + active record), never whichever active record
      // happens to match first.
      let reconciled = null
      if (bound && this.projectRoot && this.ledger && this.conversationId) {
        const active = new Set(['pending', 'sent', 'running', 'uncertain', 'timedOut'])
        const owner = this.ledger.listDispatches(this.projectRoot, { conversationId: this.conversationId, platformId: 'workbuddy', limit: 100 })
          .find(item => active.has(item.status) && item.recoveryBlocked !== true && String(item.sessionId || '') === String(bound))
        if (owner) reconciled = this.reconcileWorkBuddyDispatch(state, owner.id)
      }
      return toolResult(JSON.stringify(reconciled ? { ...state, dispatch: reconciled } : state))
    }
    if (name === 'workbuddy_send') {
      const text = String(args.text || '').trim()
      if (!text) return toolResult('text 不能为空', true)
      let quota = null
      try { quota = await this.getQuota('workbuddy', { refresh: true, autoRefresh: true, projectRoot: this.projectRoot }) } catch (error) { quota = { status: 'error', summary: '读取失败', error: error && error.message ? error.message : String(error) } }
      if (quota && quota.status === 'empty') {
        return toolResult('WorkBuddy 余额已耗尽，不能派发任务。' + (quota.summary ? '当前：' + quota.summary + '。' : '') + '请先在 AgentHub 的「平台余额」充值或更新余额，再重试。', true)
      }
      if (quota && (quota.status === 'low' || quota.status === 'unknown' || quota.status === 'error' || quota.stale) && !args.quotaAcknowledged) {
        return toolResult('派发前需要确认 WorkBuddy 额度：状态=' + (quota.statusLabel || quota.status) + '，' + (quota.summary || '未知') + (quota.error ? '；' + quota.error : '') + '。请先调用 agenthub_quota 查看并告知用户；如果用户确认仍要派发，设置 quotaAcknowledged=true 后重试，重试时还需要你在 AgentHub 界面确认。', true)
      }
      if (quota && (quota.status === 'low' || quota.status === 'unknown' || quota.status === 'error' || quota.stale) && args.quotaAcknowledged) {
        const approved = await this.askUserConfirmation({
          action: 'quota-acknowledgement', title: '确认在额度提醒下继续派发',
          summary: '继续把任务发送给 WorkBuddy',
          details: [
            '额度状态：' + (quota.statusLabel || quota.status) + (quota.stale ? '（余额可能已过期/待核实）' : ''),
            '余额：' + (quota.summary || '未知'),
            quota.error ? '错误：' + quota.error : '',
            '任务：' + truncate(text, 220),
            '只有你在 AgentHub 界面确认后才会真正发送。',
          ].filter(Boolean),
        })
        if (!approved) return toolResult('用户没有在 AgentHub 界面确认在额度提醒下继续派发，任务未发送。', true)
      }
      const requestedSkills = Array.isArray(args.skills) ? args.skills.map(value => String(value || '').trim()).filter(Boolean) : []
      const attemptIdentity = [args.taskId, args.workOrderId, args.workOrderVersion, args.stepId].filter(value => value !== undefined && value !== null && value !== '').join('|')
      const requestKey = text + '\n' + requestedSkills.join('\n') + (attemptIdentity ? '\n' + attemptIdentity : '')
      const memoryKey = [this.projectId || this.projectRoot || '', this.conversationId || '', requestKey].join('\n')
      const now = this.clock()
      const previous = this.attempts.get(memoryKey)
      if (previous && now - previous.at < this.duplicateWindowMs && !args.confirmRetry) {
        const boundForDuplicate = this.boundWorkerSession('workbuddy')
        const state = await this.adapter.status(boundForDuplicate ? { workerSessionId: boundForDuplicate } : undefined).catch(() => null)
        return toolResult('相同请求在近期已经发送，状态为 ' + previous.state + '。为避免重复执行，本次未发送。请先调用 workbuddy_read 核对；确认前一次未送达后，才可设置 confirmRetry=true 再发。' + (state ? ' 当前状态：' + JSON.stringify(state) : ''), true)
      }
      const attempt = {
        taskId: args.taskId ? String(args.taskId) : null,
        workOrderId: args.workOrderId ? String(args.workOrderId) : null,
        workOrderVersion: args.workOrderVersion === undefined || args.workOrderVersion === null || args.workOrderVersion === '' || !Number.isFinite(Number(args.workOrderVersion)) ? null : Number(args.workOrderVersion),
        stepId: args.stepId ? String(args.stepId) : null,
      }
      const targetProblem = this.projectRoot && this.ledger
        ? this.ledger.assertOrderDispatchTarget(this.projectRoot, { workOrderId: attempt.workOrderId, workOrderVersion: attempt.workOrderVersion, platformId: 'workbuddy', stepId: attempt.stepId })
        : null
      if (targetProblem) return toolResult(targetProblem, true)
      const blockingGate = this.projectRoot && this.ledger
        ? this.ledger.findBlockingGate(this.projectRoot, { workOrderId: attempt.workOrderId, taskId: attempt.taskId })
        : null
      if (blockingGate) return toolResult('存在未解决的决策门（gateId=' + blockingGate.id + '）：' + (blockingGate.reason || blockingGate.question) + '。冻结/接管/待决策期间不能派发；请先在 AgentHub 解决后再试。', true)
      const requestHash = dispatchLedger.hashText(requestKey)
      const dedupeKey = dispatchLedger.buildDedupeKey({
        projectId: this.projectId || this.projectRoot || '',
        conversationId: this.conversationId || '',
        platformId: 'workbuddy',
        requestHash,
        ...attempt,
      })
      const persisted = this.projectRoot && this.ledger
        ? this.ledger.findLatestByDedupeKey(this.projectRoot, dedupeKey)
        : null
      const strongIdentity = Boolean(attempt.workOrderId || attempt.taskId)
      const persistedAge = persisted ? now - Date.parse(persisted.updatedAt || persisted.createdAt || 0) : Infinity
      if (persisted && !args.confirmRetry && (
        strongIdentity ||
        ['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(persisted.status) ||
        persistedAge < this.duplicateWindowMs
      )) {
        return toolResult('相同派发键已有记录（dispatchId=' + persisted.id + '，状态=' + persisted.status + '）。为避免重复执行，本次未发送。请先调用 workbuddy_read 核对；确认前一次未送达/未完成后，才可设置 confirmRetry=true 再发，或改用新的工作单版本。', true)
      }
      let selectedSkills = []
      try {
        selectedSkills = readSkillContents(this.skillLibrary, requestedSkills)
      } catch (error) {
        return toolResult('技能分配失败：' + (error && error.message ? error.message : String(error)), true)
      }
      let pendingDispatch = null
      if (this.projectRoot && this.ledger) {
        try {
          // Register under the ledger business lock (re-checks stop/freeze and
          // dedupe atomically with the pending write).
          pendingDispatch = this.ledger.beginDispatchGuarded(this.projectRoot, {
            at: new Date(now).toISOString(),
            platformId: 'workbuddy',
            conversationId: this.conversationId || null,
            projectId: this.projectId || null,
            ...attempt,
            dedupeKey,
            requestHash,
            text: requestKey,
            skills: selectedSkills.map(skill => skill.name),
            confirmRetry: args.confirmRetry === true,
            duplicateWindowMs: this.duplicateWindowMs,
            retryOf: persisted && args.confirmRetry ? persisted.id : null,
          })
        } catch (ledgerError) {
          return toolResult('无法写入派发记录，本次未发送：' + (ledgerError && ledgerError.message ? ledgerError.message : String(ledgerError)), true)
        }
      }
      const dispatchId = pendingDispatch ? pendingDispatch.id : null
      this.attempts.set(memoryKey, { at: now, state: 'sending' })
      let sentRecorded = false
      const markSent = (event = {}) => {
        if (sentRecorded) return
        sentRecorded = true
        if (!pendingDispatch) return
        try { this.ledger.markDispatchSent(this.projectRoot, dispatchId, { at: new Date(now).toISOString(), sessionId: event && event.sessionId ? event.sessionId : null }) } catch {}
      }
      let runningRecorded = false
      const markRunning = (event = {}) => {
        if (runningRecorded) return
        runningRecorded = true
        if (!pendingDispatch) return
        try { this.ledger.markDispatchRunning(this.projectRoot, dispatchId, { at: new Date(now).toISOString(), sessionId: event && event.sessionId ? event.sessionId : null }) } catch {}
      }
      const targetWorkerSession = this.boundWorkerSession('workbuddy')
      let observedSessionId = targetWorkerSession || null
      // Callbacks are progress hints only. They must never persist a binding: a
      // first send can briefly observe another foreground chat while polling, and
      // only the session confirmed by the final reply may become the binding.
      const recordObserved = (sessionId) => {
        const id = sessionId ? String(sessionId) : ''
        if (!id) return
        if (targetWorkerSession && id !== targetWorkerSession) return
        if (observedSessionId && observedSessionId !== id) return
        observedSessionId = id
      }
      const eventSessionId = (event = {}) => {
        const id = event && event.sessionId ? String(event.sessionId) : ''
        if (!id) return null
        if (targetWorkerSession && id !== targetWorkerSession) return null
        return id
      }
      const markDispatched = (event = {}) => { markSent({ sessionId: eventSessionId(event) }); recordObserved(event.sessionId) }
      const markRunningWithSession = (event = {}) => {
        // For an unbound first send, an onRunning sessionId is just the current
        // foreground chat (it may already be a switched conversation). Neither
        // the recovery candidate nor the ledger running event may record it.
        markRunning({ sessionId: targetWorkerSession ? eventSessionId(event) : null })
        if (targetWorkerSession) recordObserved(event.sessionId)
      }
      try {
        const outbound = buildSkillRequest(selectedSkills, text)
        const workerModel = this.workerModelFor('workbuddy')
        const result = await this.adapter.send({ text: outbound, wait: args.wait !== false, timeoutMs: Math.min(this.maxWaitMs, 300000, Number(args.timeoutMs) || 120000), projectRoot: this.projectRoot, onDispatched: markDispatched, onRunning: markRunningWithSession, onSessionId: recordObserved, ...(workerModel ? { modelSelection: workerModel } : {}), workerSessionId: targetWorkerSession, startNewWorkerConversation: !targetWorkerSession })
        const confirmedSessionId = result && result.sessionId ? String(result.sessionId) : ''
        if (!confirmedSessionId) {
          const error = new Error('WorkBuddy 本次发送未能核实最终回复的原生会话 ID，本轮结果未记账')
          error.uncertain = true
          error.deliveryUnconfirmed = true
          error.sessionId = targetWorkerSession || observedSessionId || null
          throw error
        }
        if (targetWorkerSession && confirmedSessionId !== String(targetWorkerSession)) {
          throw new Error('WorkBuddy 当前会话与已绑定的原生子 Agent 会话不一致，本轮结果未记账')
        }
        if (!targetWorkerSession) {
          if (observedSessionId && observedSessionId !== confirmedSessionId) {
            const error = new Error('WorkBuddy 首次发送期间观察到的原生会话与最终回复确认的会话不一致，未绑定会话')
            error.sessionMismatch = true
            error.uncertain = true
            error.deliveryUnconfirmed = true
            error.sessionId = confirmedSessionId
            throw error
          }
          this.rememberWorkerSession('workbuddy', confirmedSessionId)
        }
        observedSessionId = confirmedSessionId
        this.attempts.set(memoryKey, { at: now, state: 'sent' })
        const acceptedOnly = args.wait === false || Boolean(result && result.wait === false)
        if (!sentRecorded && acceptedOnly) markSent({ sessionId: result && result.sessionId ? result.sessionId : null })
        let auditResult = null
        if (pendingDispatch && !acceptedOnly) {
          auditResult = this.auditDispatchResult('workbuddy', dispatchId, attempt, 'delivered', { at: new Date(now).toISOString(), sessionId: result && result.sessionId ? result.sessionId : null, message: result && result.text ? result.text : '' })
          if (!auditResult && this.lastAuditError) throw new Error('无法写入派发结果回执：' + (this.lastAuditError.message || String(this.lastAuditError)))
        }
        // Accepted but not awaited (wait=false): the task is running in the
        // native session. With a trusted bound session and a recorded receipt,
        // start bounded tracking for this dispatchId so its eventual reply is
        // reconciled back to the same dispatch without a duplicate send.
        if (pendingDispatch && dispatchId && acceptedOnly && (targetWorkerSession || (result && result.sessionId))) {
          this.trackWorkBuddyDispatch({ dispatchId, pollIntervalMs: this.trackPollIntervalMs, maxPolls: this.trackMaxPolls })
        }
        const skillNames = selectedSkills.map(skill => skill.name)
        appendAssignment(this.activityDir, {
          platformId: 'workbuddy',
          ...(dispatchId ? { dispatchId } : {}),
          ...(attempt.taskId ? { taskId: attempt.taskId } : {}),
          ...(attempt.workOrderId ? { workOrderId: attempt.workOrderId } : {}),
          ...(attempt.workOrderVersion !== null ? { workOrderVersion: attempt.workOrderVersion } : {}),
          ...(attempt.stepId ? { stepId: attempt.stepId } : {}),
          target: 'WorkBuddy',
          skills: skillNames,
          request: truncate(text, 4000),
          response: truncate(result && result.text ? result.text : '', 6000),
          status: 'sent',
          sessionId: result && result.sessionId ? result.sessionId : null,
          durationMs: result && result.durationMs ? result.durationMs : null,
        }, this.conversationId, this.projectId)
        return toolResult(JSON.stringify({ ...result, ...(dispatchId ? { dispatchId, attemptStatus: pendingDispatch ? (acceptedOnly ? 'sent' : (auditResult && auditResult.accepted ? 'delivered' : 'audit-only')) : 'unrecorded' } : {}), ...(attempt.taskId ? { taskId: attempt.taskId } : {}), ...(attempt.workOrderId ? { workOrderId: attempt.workOrderId } : {}), ...(attempt.workOrderVersion !== null ? { workOrderVersion: attempt.workOrderVersion } : {}), ...(attempt.stepId ? { stepId: attempt.stepId } : {}), skills: skillNames, quota: quota ? { status: quota.status, summary: quota.summary, source: quota.source, updatedAt: quota.updatedAt, windows: quota.windows || [] } : null }))
      } catch (error) {
        const recoveredSessionId = (error && error.sessionId) || observedSessionId || this.boundWorkerSession('workbuddy') || null
        // A failed or tentative send must never persist a first-send binding.
        const deliveryUnconfirmed = Boolean(error && error.deliveryUnconfirmed)
        const notSubmitted = Boolean(error && error.notSubmitted)
        const initialUncertain = Boolean(error && error.uncertain) || sentRecorded
        const recoveryBlocked = Boolean(error && (error.sessionMismatch || error.notSubmitted))
        const baseline = {
          userCount: Number.isFinite(Number(error && error.baselineUserCount)) ? Number(error.baselineUserCount) : null,
          agentIds: Array.isArray(error && error.baselineAgentIds) ? error.baselineAgentIds.map(String) : null,
        }
        const errorMessage = error && error.message ? error.message : String(error)
        // Write a non-terminal receipt BEFORE any native read: a slow or hung
        // read must not leave the ledger stuck in pending/sent. The read below
        // may still upgrade this receipt to running when it proves the same
        // session is busy.
        this.attempts.set(memoryKey, { at: now, state: 'uncertain' })
        let receiptError = null
        if (pendingDispatch) {
          this.auditDispatchResult('workbuddy', dispatchId, attempt, 'uncertain', { at: new Date(now).toISOString(), sessionId: recoveredSessionId, message: errorMessage, recoveryBlocked, baselineAgentIds: baseline.agentIds })
          if (this.lastAuditError) receiptError = this.lastAuditError
        }
        const boundNow = this.boundWorkerSession('workbuddy')
        // Unbound first-send failures may still be tracked against the exact
        // dispatchId + observed sessionId recorded in the ledger, WITHOUT
        // persisting that observation as the conversation's binding.
        const trackingSessionId = boundNow || recoveredSessionId
        const canTrack = Boolean(pendingDispatch && dispatchId && trackingSessionId && !notSubmitted && !(error && error.sessionMismatch))
        const startTracking = () => {
          try { return Boolean(this.trackWorkBuddyDispatch({ dispatchId, pollIntervalMs: this.trackPollIntervalMs, maxPolls: this.trackMaxPolls, ...(boundNow ? {} : { sessionId: trackingSessionId }), ...(baseline.agentIds ? { baseline } : {}) })) } catch { return false }
        }
        let state = null
        try {
          const readPromise = this.adapter.read({ limit: 20, ...(recoveredSessionId ? { workerSessionId: recoveredSessionId } : {}) })
          if (readPromise && typeof readPromise.catch === 'function') readPromise.catch(() => {})
          state = await Promise.race([
            readPromise,
            new Promise(resolve => { const timer = setTimeout(() => resolve(null), 8000); if (timer.unref) timer.unref() }),
          ])
        } catch {}
        // A busy desktop is global, not evidence that THIS dispatch is still
        // running. Only a read-back whose sessionId matches the dispatch's
        // verified session may mark it running; otherwise it stays uncertain
        // (when the error itself is uncertain or a send was already recorded)
        // or fails. Never let an unmatched busy pretend the dispatch is live.
        const sessionMatches = Boolean(state && state.sessionId && recoveredSessionId && String(state.sessionId) === String(recoveredSessionId))
        // A busy desktop is a sign the task may still be live (uncertain), but
        // only a matching sessionId upgrades it to "this dispatch is running".
        const uncertain = initialUncertain || Boolean(state && state.busy && !sessionMatches)
        const stillRunning = Boolean(state && state.busy && sessionMatches && !deliveryUnconfirmed)
        const finalOutcome = stillRunning ? 'running' : (uncertain ? 'uncertain' : 'failed')
        this.attempts.set(memoryKey, { at: now, state: stillRunning ? 'sent' : (uncertain ? 'uncertain' : 'failed') })
        if (pendingDispatch && finalOutcome !== 'uncertain') {
          this.auditDispatchResult('workbuddy', dispatchId, attempt, finalOutcome, { at: new Date(now).toISOString(), sessionId: recoveredSessionId, message: errorMessage, recoveryBlocked, baselineAgentIds: baseline.agentIds })
          if (this.lastAuditError) receiptError = this.lastAuditError
        } else if (pendingDispatch && receiptError) {
          // Retry the same uncertain receipt once after the read; a lock-contention
          // failure earlier must not silently leave the ledger pending.
          this.auditDispatchResult('workbuddy', dispatchId, attempt, 'uncertain', { at: new Date(now).toISOString(), sessionId: recoveredSessionId, message: errorMessage, recoveryBlocked, baselineAgentIds: baseline.agentIds })
          if (!this.lastAuditError) receiptError = null
        }
        // On timeout (still running or uncertain) with a trusted session,
        // start bounded automatic tracking for this exact dispatchId so a late
        // final reply is reconciled back instead of being re-sent or lost.
        if (canTrack && (stillRunning || uncertain)) {
          startTracking()
        }
        const skillNames = selectedSkills.map(skill => skill.name)
        appendAssignment(this.activityDir, {
          platformId: 'workbuddy',
          ...(dispatchId ? { dispatchId } : {}),
          ...(attempt.taskId ? { taskId: attempt.taskId } : {}),
          ...(attempt.workOrderId ? { workOrderId: attempt.workOrderId } : {}),
          ...(attempt.workOrderVersion !== null ? { workOrderVersion: attempt.workOrderVersion } : {}),
          ...(attempt.stepId ? { stepId: attempt.stepId } : {}),
          target: 'WorkBuddy',
          skills: skillNames,
          request: truncate(text, 4000),
          status: stillRunning ? 'running' : (uncertain ? 'uncertain' : 'failed'),
          error: truncate(error && error.message ? error.message : String(error), 200),
          ...(recoveredSessionId ? { sessionId: recoveredSessionId } : {}),
        }, this.conversationId, this.projectId)
        if (deliveryUnconfirmed) {
          return toolResult(JSON.stringify({ ok: false, attemptStatus: 'uncertain', dispatchId, sessionId: recoveredSessionId, error: error.message, ...(notSubmitted ? { notSubmitted: true } : {}), ...(recoveryBlocked ? { recoveryBlocked: true } : {}), ...(receiptError ? { receiptWriteError: receiptError.message || String(receiptError) } : {}) }), true)
        }
        const boundAfter = this.boundWorkerSession('workbuddy')
        const sessionNote = recoveredSessionId
          ? (boundAfter && String(boundAfter) === String(recoveredSessionId)
            ? '（原生会话已绑定 sessionId=' + recoveredSessionId + '）'
            : '（原生会话 sessionId=' + recoveredSessionId + '，尚未绑定到本对话）')
          : ''
        const receiptNote = receiptError ? '。账本回执写入失败：' + (receiptError.message || String(receiptError)) + '（账本可能仍为 pending/sent，请重试写回或人工核实）' : ''
        return toolResult('WorkBuddy 请求未确认完成：' + errorMessage + (dispatchId ? '（dispatchId=' + dispatchId + '）' : '') + sessionNote + (uncertain ? '。任务可能仍在运行，请先调用 workbuddy_read 读取后续答复，不要自动重发。' : '。请先确认 WorkBuddy 已启动/自动化可用后再试。') + receiptNote + (recoveryBlocked ? '。该派发因会话冲突/未提交已标记为不可自动追踪。' : ''), true)
      }
    }
    return toolResult('未知工具：' + name, true)
  }

  async handleMessage(message) {
    if (!message || typeof message !== 'object') return null
    const id = message.id
    if (typeof message.method !== 'string') return null
    try {
      if (message.method === 'initialize') {
        return { jsonrpc: '2.0', id, result: { protocolVersion: message.params && message.params.protocolVersion ? message.params.protocolVersion : '2025-06-18', capabilities: { tools: {} }, serverInfo: SERVER_INFO } }
      }
      if (message.method === 'notifications/initialized') return null
      if (message.method === 'notifications/cancelled') {
        this.dshRequests.get(message.params?.requestId)?.abort()
        return null
      }
      if (message.method === 'tools/list') {
        return { jsonrpc: '2.0', id, result: { tools: this.tools } }
      }
      if (message.method === 'tools/call') {
        const name = message.params && message.params.name
        const args = (message.params && message.params.arguments) || {}
        const legacyGuidance = this.platformRuntime && LEGACY_DISPATCH_TOOLS.has(name)
        if (!this.tools.some(tool => tool.name === name) && !legacyGuidance) return { jsonrpc: '2.0', id, result: toolResult('未知工具：' + name, true) }
        let toolServer = this
        if (this.contextResolver) {
          try { toolServer = this.scopeForContext(await this.contextResolver({ name, args })) }
          catch (error) { return { jsonrpc: '2.0', id, result: toolResult('当前原生会话未接入可用的 AgentHub 主对话：' + (error && error.message ? error.message : String(error)), true) } }
        }
        try {
          const result = await toolServer.callTool(name, args, id)
          return { jsonrpc: '2.0', id, result }
        } catch (error) {
          return { jsonrpc: '2.0', id, result: toolResult('工具执行失败：' + (error && error.message ? error.message : String(error)), true) }
        }
      }
      if (id === undefined) return null
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + message.method } }
    } catch (error) {
      if (id === undefined) return null
      return { jsonrpc: '2.0', id, error: { code: -32603, message: '内部错误：' + (error && error.message ? error.message : String(error)) } }
    }
  }

  close() {
    this.closed = true
    for (const controller of this.dshRequests.values()) controller.abort()
    for (const handle of this.trackTimers) { try { handle.cancel() } catch {} }
    this.trackTimers.clear()
    this.trackers.clear()
  }

  attach(input, output) {
    const rl = readline.createInterface({ input, crlfDelay: Infinity })
    rl.once('close', () => this.close())
    rl.once('error', () => rl.close())
    input.once('close', () => rl.close())
    output.once('error', () => rl.close())
    output.once('close', () => rl.close())
    rl.on('line', async (line) => {
      const text = String(line || '').trim()
      if (!text) return
      let message
      try { message = JSON.parse(text) } catch {
        output.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n')
        return
      }
      const response = await this.handleMessage(message)
      if (response && !this.closed && !output.destroyed) output.write(JSON.stringify(response) + '\n')
    })
    return rl
  }
}

function createWorkBuddyMcpServer(options = {}) { return new WorkBuddyMcpServer(options) }

if (require.main === module) {
  console.log = (...args) => console.error(...args)
  const server = createWorkBuddyMcpServer()
  const reader = server.attach(process.stdin, process.stdout)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.once(signal, () => { reader.close(); process.stdin.destroy() })
  }
}

module.exports = { createWorkBuddyMcpServer, WorkBuddyMcpServer, createPlatformAdapter, toolResult, truncate, resolveSkillLibrary, listSkills, readSkillContents, buildSkillRequest, detectNewUserMessage, normalizeNativeText, workBuddyConfirmationBudget }
