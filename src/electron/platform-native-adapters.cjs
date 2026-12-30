'use strict'

// Native-session WorkerAdapter implementations for WorkBuddy and Doubao. They
// translate the real desktop conversation into the same send/observe contract
// as every other platform. There is no wait-until-final and no elapsed-time
// failure here: send confirms native receipt, observe reads the native state.

const crypto = require('node:crypto')
const platforms = require('./platforms.cjs')

function clean(value) { return String(value ?? '').trim() }
function normalize(value) { return clean(value).replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/[#*`_~]/g, '').replace(/\s+/g, ' ').trim() }
function matchKey(value) { return normalize(value).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '') }
function sha(value) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 16) }
function textSimilarity(left, right) {
  const a = String(left || '')
  const b = String(right || '')
  if (!a || !b) return 0
  if (a === b || a.includes(b) || b.includes(a)) return 1
  let prefix = 0
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix += 1
  let suffix = 0
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1
  return (prefix + suffix) / Math.max(a.length, b.length)
}
function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)) }
function countUsers(messages) { return (Array.isArray(messages) ? messages : []).filter(item => item && item.role === 'user').length }
// Native apps re-render Markdown: inline code can lose underscores and insert
// zero-width characters, so equality on raw text is not receipt evidence. Match
// on letters/numbers only; baseline fingerprints distinguish a new identical
// prompt from an old occurrence.
function findSubmittedUserIndex(messages, baselineUserCount, text, baselineUserHashes) {
  const wanted = matchKey(text)
  if (!wanted) return -1
  const list = Array.isArray(messages) ? messages : []
  const userEntries = []
  for (let index = 0; index < list.length; index += 1) {
    const message = list[index]
    if (!message || message.role !== 'user') continue
    const key = matchKey(message.text)
    const similar = key === wanted || key.includes(wanted) || wanted.includes(key) || textSimilarity(key, wanted) >= 0.9
    if (similar) userEntries.push({ index, key, hash: sha(key) })
  }
  if (Array.isArray(baselineUserHashes)) {
    const baselineCounts = new Map()
    for (const hash of baselineUserHashes) baselineCounts.set(hash, (baselineCounts.get(hash) || 0) + 1)
    const currentCounts = new Map()
    for (const message of list) {
      if (!message || message.role !== 'user') continue
      const hash = sha(matchKey(message.text))
      currentCounts.set(hash, (currentCounts.get(hash) || 0) + 1)
    }
    for (let index = userEntries.length - 1; index >= 0; index -= 1) {
      const entry = userEntries[index]
      if ((currentCounts.get(entry.hash) || 0) > (baselineCounts.get(entry.hash) || 0)) return entry.index
    }
    return -1
  }
  for (let index = userEntries.length - 1; index >= 0; index -= 1) {
    if (userEntries[index].index >= Math.max(0, Number(baselineUserCount) || 0)) return userEntries[index].index
  }
  return -1
}

class WorkBuddyWorkerAdapter {
  constructor(options = {}) {
    this.id = 'workbuddy'
    // Verified by an isolated real WorkBuddy handoff-package canary on 2026-12-30:
    // it read manifest.json/brief.md and wrote outbox/canary.txt + outbox/result.json.
    this.capabilities = { localFiles: true, executionUnit: { mode: 'single', internalActivityVisible: false, internalBudgetCovered: true, internalCancelCovered: true } }
    this.port = Number(options.port) || 9333
    this.readConversation = options.readConversation || platforms.readWorkBuddyConversation
    this.openConversation = options.openConversation || platforms.openWorkBuddyConversation
    this.startConversation = options.startConversation || platforms.startNewWorkBuddyConversation
    this.submitMessage = options.submitMessage || platforms.submitWorkBuddyMessage
    this.setModel = options.setModel || platforms.setWorkBuddyModel
    this.stopGeneration = options.stopGeneration || platforms.stopWorkBuddyGeneration
    this.sessionFor = typeof options.sessionFor === 'function' ? options.sessionFor : () => null
    this.bindSession = typeof options.bindSession === 'function' ? options.bindSession : () => {}
    this.confirmTimeoutMs = Math.max(10, Number(options.confirmTimeoutMs) || 40000)
    this.pollIntervalMs = Math.max(1, Number(options.pollIntervalMs) || 500)
    this.sessions = new Map()
  }

  async readState(nativeSessionId) {
    if (nativeSessionId) await this.openConversation(this.port, nativeSessionId)
    return this.readConversation(this.port)
  }

  async send(input = {}) {
    const dispatchId = clean(input.dispatchId)
    const text = clean(input.text)
    if (!dispatchId) throw new Error('WorkBuddy adapter send 需要 dispatchId')
    if (!text) throw new Error('WorkBuddy 派发文本不能为空')
    const projectRoot = clean(input.projectRoot)
    const explicitSessionId = clean(input.workerSessionId)
    const boundSessionId = clean(this.sessionFor(projectRoot, input.conversationId))
    const creatingNew = !explicitSessionId && !boundSessionId
    let nativeSessionId = explicitSessionId || boundSessionId
    if (nativeSessionId) {
      await this.openConversation(this.port, nativeSessionId)
    } else {
      await this.startConversation(this.port)
    }
    let baseline = await this.readConversation(this.port)
    if (!baseline) throw new Error('WorkBuddy 发送前未能读取原生会话')
    if (nativeSessionId && clean(baseline.sessionId) && clean(baseline.sessionId) !== nativeSessionId) throw new Error('WorkBuddy 打开的目标会话与绑定不一致，未发送')
    // A brand-new WorkBuddy task has no native session id until its first
    // message is submitted. It is still a confirmed blank task; allow the
    // first send and verify the newly created session + user message after.
    if (!nativeSessionId) nativeSessionId = clean(baseline.sessionId) || null
    if (input.modelSelection && input.modelSelection.model) {
      const applied = await this.setModel(this.port, { model: input.modelSelection.model })
      if (!applied || applied.ok === false) throw new Error((applied && applied.error) || '设置 WorkBuddy 模型失败')
    }
    const baselineUserCount = countUsers(baseline.messages)
    const baselineUserHashes = (Array.isArray(baseline.messages) ? baseline.messages : []).filter(message => message && message.role === 'user').map(message => sha(matchKey(message.text)))
    const submitted = await this.submitMessage(this.port, text, nativeSessionId
      ? { expectedSessionId: nativeSessionId }
      : { requireBlankConversation: true })
    if (!submitted || submitted.ok === false) throw new Error((submitted && submitted.error) || 'WorkBuddy 未接受消息')
    const shouldBind = creatingNew && !explicitSessionId && !boundSessionId
    const record = { dispatchId, nativeSessionId, projectRoot, conversationId: input.conversationId, baselineUserCount, baselineUserHashes, requestText: text, userIndex: -1, acceptedEmitted: false, progressKey: '', cancelRequested: false, cancelledEmitted: false, shouldBind }
    this.sessions.set(dispatchId, record)
    const bind = (title) => {
      if (!record.shouldBind || !record.nativeSessionId) return
      try { this.bindSession(projectRoot, { conversationId: input.conversationId, platformId: 'workbuddy', sessionId: record.nativeSessionId, title: title || baseline.title || null }); record.shouldBind = false } catch {}
    }
    // Binding is persisted ONLY after the new user message is observed below.
    const deadline = Date.now() + this.confirmTimeoutMs
    let state = baseline
    while (Date.now() <= deadline) {
      try { state = await this.readConversation(this.port) } catch { state = null }
      if (state) {
        if (nativeSessionId && state.sessionId && clean(state.sessionId) !== nativeSessionId) { state = null; break }
        if (!nativeSessionId && clean(state.sessionId)) {
          nativeSessionId = clean(state.sessionId)
          record.nativeSessionId = nativeSessionId
        }
        if (nativeSessionId) {
          const found = findSubmittedUserIndex(state.messages, baselineUserCount, text, baselineUserHashes)
          if (found >= 0) { record.userIndex = found; break }
        }
      }
      await sleep(this.pollIntervalMs)
    }
    if (record.userIndex >= 0) bind(state && state.title)
    // A click is not native receipt. When the session or new user message is not
    // yet observable, the host keeps this dispatch queued and observes the same
    // task; it must not mark the task failed or send it again.
    return { accepted: record.userIndex >= 0, nativeSessionId: nativeSessionId || null, state: record.userIndex >= 0 ? 'accepted' : 'queued' }
  }

  async observe(input = {}) {
    const record = this.sessions.get(clean(input.dispatchId))
    if (!record) throw new Error('WorkBuddy 没有该派发的原生发送记录：' + clean(input.dispatchId))
    let state
    if (record.nativeSessionId) {
      state = await this.readState(record.nativeSessionId)
      if (!state || clean(state.sessionId) !== record.nativeSessionId) throw new Error('WorkBuddy 当前原生会话与派发绑定不一致')
    } else {
      state = await this.readConversation(this.port)
      if (!state) return { nativeSessionId: null, state: 'queued', events: [] }
      const candidate = clean(state.sessionId)
      if (!candidate) return { nativeSessionId: null, state: 'queued', events: [] }
      if (findSubmittedUserIndex(state.messages, record.baselineUserCount, record.requestText, record.baselineUserHashes) < 0) return { nativeSessionId: null, state: 'queued', events: [] }
      record.nativeSessionId = candidate
      if (record.shouldBind) {
        try { this.bindSession(record.projectRoot, { conversationId: record.conversationId, platformId: 'workbuddy', sessionId: candidate, title: state.title || null }); record.shouldBind = false } catch {}
      }
    }
    const events = []
    const messages = Array.isArray(state.messages) ? state.messages : []
    let userIndex = record.userIndex
    if (userIndex < 0 || !messages[userIndex] || messages[userIndex].role !== 'user') {
      userIndex = findSubmittedUserIndex(messages, record.baselineUserCount, record.requestText, record.baselineUserHashes)
      if (userIndex >= 0) record.userIndex = userIndex
    }
    if (record.cancelRequested && !state.busy) {
      if (!record.cancelledEmitted) {
        record.cancelledEmitted = true
        events.push({ type: 'cancelled', nativeEventId: 'cancelled-' + sha(record.nativeSessionId + ':cancelled'), payload: { reason: 'native-session-stopped' }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, busy: false, cancelRequested: true } })
      }
      return { nativeSessionId: record.nativeSessionId, state: 'cancelled', events }
    }
    if (userIndex < 0) return { nativeSessionId: record.nativeSessionId, state: 'queued', events: [] }
    if (record.shouldBind && record.nativeSessionId) {
      try { this.bindSession(record.projectRoot, { conversationId: record.conversationId, platformId: 'workbuddy', sessionId: record.nativeSessionId, title: state.title || null }); record.shouldBind = false } catch {}
    }
    if (!record.acceptedEmitted) {
      record.acceptedEmitted = true
      events.push({ type: 'accepted', nativeEventId: 'accepted-' + userIndex, payload: { text: clean(messages[userIndex].text).slice(0, 500) }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, userIndex } })
    }
    const replies = messages.slice(userIndex + 1).filter(item => item && item.role === 'assistant' && clean(item.text))
    const reply = replies[replies.length - 1] || null
    if (reply && state.busy) {
      const key = sha(reply.text)
      if (key !== record.progressKey) {
        record.progressKey = key
        events.push({ type: 'progress', nativeEventId: 'progress-' + sha(record.nativeSessionId + ':' + userIndex + ':' + key), payload: { text: reply.text.slice(0, 2000) }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, busy: true } })
      }
      return { nativeSessionId: record.nativeSessionId, state: 'generating', events }
    }
    if (reply && !state.busy) {
      const replyIndex = messages.indexOf(reply)
      const replyStatus = clean(reply.status || state.lastAgentStatus || '')
      // A failure/stop/interrupt can render like an ordinary assistant bubble with
      // busy=false. Its native status must decide the terminal kind, never text alone.
      if (/失败|出错|\berror\b|\bfailed\b/i.test(replyStatus)) {
        events.push({ type: 'failed', nativeEventId: 'failed-' + sha(record.nativeSessionId + ':' + replyIndex + ':' + reply.text), payload: { error: reply.text || replyStatus, status: replyStatus }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, messageIndex: replyIndex, busy: false, status: replyStatus } })
        return { nativeSessionId: record.nativeSessionId, state: 'failed', events }
      }
      if (/停止|取消|中断|\bcancel/i.test(replyStatus)) {
        events.push({ type: 'cancelled', nativeEventId: 'cancelled-' + sha(record.nativeSessionId + ':' + replyIndex + ':' + reply.text), payload: { reason: replyStatus, text: reply.text }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, messageIndex: replyIndex, busy: false, status: replyStatus } })
        return { nativeSessionId: record.nativeSessionId, state: 'cancelled', events }
      }
      events.push({ type: 'final', nativeEventId: 'final-' + sha(record.nativeSessionId + ':' + replyIndex + ':' + reply.text), payload: { text: reply.text, status: replyStatus }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, messageIndex: replyIndex, busy: false } })
      return { nativeSessionId: record.nativeSessionId, state: 'completed', events }
    }
    return { nativeSessionId: record.nativeSessionId, state: state.busy ? 'generating' : 'accepted', events }
  }

  async cancel(input = {}) {
    const record = this.sessions.get(clean(input.dispatchId))
    if (!record) throw new Error('WorkBuddy 没有该派发记录')
    if (!record.nativeSessionId) throw new Error('WorkBuddy 原生会话尚未确认，不能安全取消')
    const state = await this.readState(record.nativeSessionId)
    if (!state || clean(state.sessionId) !== clean(record.nativeSessionId)) throw new Error('WorkBuddy 当前原生会话与派发不一致，未取消')
    // Native state says the session is idle: there is nothing to stop. The
    // verified target + busy=false is itself the native evidence for cancel;
    // no stop button is expected to exist on an idle/queued session.
    if (state.busy) {
      const stopped = await this.stopGeneration(this.port)
      if (stopped && stopped.ok === false) throw new Error(stopped.error || 'WorkBuddy 没有可停止的生成任务')
    }
    record.cancelRequested = true
    return { ok: true, cancelRequested: true, nativeSessionId: record.nativeSessionId }
  }

  exportState(dispatchId) {
    const record = this.sessions.get(clean(dispatchId))
    return record ? { ...record } : null
  }

  // Rehydrate only the observation cursor for the exact same native session.
  // The host never calls send again; the native app keeps the task.
  restore(snapshot = {}) {
    const record = snapshot.adapterState
    if (!record || clean(record.dispatchId) !== clean(snapshot.dispatchId) || clean(record.nativeSessionId) !== clean(snapshot.nativeSessionId)) return { supported: false, reason: '没有匹配的原生适配器观察记录' }
    this.sessions.set(clean(record.dispatchId), { ...record })
    return { supported: true, nativeSessionId: clean(record.nativeSessionId) }
  }

  async openNative(input = {}) {
    const record = this.sessions.get(clean(input.dispatchId))
    const sessionId = record ? record.nativeSessionId : clean(input.nativeSessionId || input.sessionId)
    if (!sessionId) throw new Error('没有可打开的原生 WorkBuddy 会话')
    await this.openConversation(this.port, sessionId)
    return { ok: true, sessionId }
  }
}

class DoubaoWorkerAdapter {
  constructor(options = {}) {
    this.id = 'doubao'
    // Verified by two isolated real Doubao local-computer canaries on 2026-12-30:
    // it read manifest.json/brief.md and wrote outbox/canary.txt + outbox/result.json.
    this.capabilities = { localFiles: true, executionUnit: { mode: 'single', internalActivityVisible: false, internalBudgetCovered: true, internalCancelCovered: true } }
    this.port = Number(options.port) || 9334
    this.readConversation = options.readConversation || platforms.readDoubaoConversation
    this.openConversation = options.openConversation || platforms.openDoubaoConversation
    this.startConversation = options.startConversation || platforms.startNewDoubaoConversation
    this.submitMessage = options.submitMessage || platforms.submitDoubaoMessage
    this.setModel = options.setModel || platforms.setDoubaoModel
    this.waitForReady = options.waitForReady || platforms.waitForDoubaoReady
    this.ensureLocalMode = options.ensureLocalMode || platforms.ensureDoubaoLocalMode
    this.stopGeneration = options.stopGeneration || platforms.stopDoubaoGeneration
    this.sessionFor = typeof options.sessionFor === 'function' ? options.sessionFor : () => null
    this.bindSession = typeof options.bindSession === 'function' ? options.bindSession : () => {}
    this.confirmTimeoutMs = Math.max(10, Number(options.confirmTimeoutMs) || 40000)
    this.pollIntervalMs = Math.max(1, Number(options.pollIntervalMs) || 500)
    this.sessions = new Map()
  }

  async send(input = {}) {
    const dispatchId = clean(input.dispatchId)
    const text = clean(input.text)
    if (!dispatchId) throw new Error('豆包 adapter send 需要 dispatchId')
    if (!text) throw new Error('豆包派发文本不能为空')
    const projectRoot = clean(input.projectRoot)
    let nativeSessionId = clean(input.workerSessionId) || clean(this.sessionFor(projectRoot, input.conversationId))
    const existing = Boolean(nativeSessionId)
    if (existing) await this.openConversation(this.port, nativeSessionId)
    else await this.startConversation(this.port)
    await this.waitForReady(this.port)
    // 豆包的交接包和 CLI 都要求执行体位于“本地电脑”模式。主会话路径早已
    // 强制切换；Worker 派发也必须做同一件事，否则模型在云电脑里看不到宿主
    // 生成的本机文件。切换失败时必须在发送前失败，不能静默降级成“已派发”。
    if (typeof this.ensureLocalMode === 'function') {
      const localMode = await this.ensureLocalMode(this.port)
      if (localMode && localMode.ok === false) throw new Error(localMode.error || '切换豆包本地电脑模式失败')
      await this.waitForReady(this.port)
    }
    let baseline = await this.readConversation(this.port)
    if (!baseline) throw new Error('豆包发送前未能读取原生会话')
    if (existing && clean(baseline.sessionId) !== nativeSessionId) throw new Error('豆包打开的目标会话与绑定不一致，未发送')
    if (input.modelSelection && input.modelSelection.model) {
      const applied = await this.setModel(this.port, input.modelSelection)
      if (!applied || applied.ok === false) throw new Error((applied && applied.error) || '设置豆包模型失败')
    }
    const baselineUserCount = countUsers(baseline.messages)
    const baselineUserHashes = (Array.isArray(baseline.messages) ? baseline.messages : []).filter(message => message && message.role === 'user').map(message => sha(matchKey(message.text)))
    const baselineConversationIds = (Array.isArray(baseline.conversations) ? baseline.conversations : []).map(item => clean(item && item.id)).filter(Boolean)
    // A freshly started Doubao chat may already have a /chat/<id> URL; do not
    // click "new chat" a second time. Always reuse the current chat, while the
    // first dispatch still verifies that it is blank.
    const submitted = await this.submitMessage(this.port, text, {
      reuseConversation: true,
      ...(existing ? { expectedSessionId: nativeSessionId } : { requireBlankConversation: true }),
    })
    if (!submitted || submitted.ok === false) throw new Error((submitted && submitted.error) || '豆包未接受消息')
    const record = { dispatchId, nativeSessionId: nativeSessionId || null, projectRoot, conversationId: input.conversationId, baselineUserCount, baselineUserHashes, baselineConversationIds, requestText: text, userIndex: -1, acceptedEmitted: false, progressKey: '', shouldBind: !existing }
    this.sessions.set(dispatchId, record)
    const deadline = Date.now() + this.confirmTimeoutMs
    let state = baseline
    while (Date.now() <= deadline) {
      try { state = await this.readConversation(this.port) } catch { state = null }
      if (state) {
        if (existing && state.sessionId && clean(state.sessionId) !== nativeSessionId) { state = null; break }
        if (!existing && record.nativeSessionId && clean(state.sessionId) && clean(state.sessionId) !== record.nativeSessionId) {
          // Before acceptance, a first-send candidate must stay the same native
          // session. Never bind A using a user message observed in B.
          record.nativeSessionId = null
          state = null
          break
        }
        if (!record.nativeSessionId && clean(state.sessionId)) record.nativeSessionId = clean(state.sessionId)
        if (!record.nativeSessionId) {
          const fresh = (Array.isArray(state.conversations) ? state.conversations : []).filter(item => item && item.id && !baselineConversationIds.includes(clean(item.id)))
          if (fresh.length === 1) record.nativeSessionId = clean(fresh[0].id)
        }
        const found = findSubmittedUserIndex(state.messages, baselineUserCount, text, baselineUserHashes)
        if (found >= 0) { record.userIndex = found; break }
      }
      await sleep(this.pollIntervalMs)
    }
    if (!existing && record.nativeSessionId && record.userIndex >= 0) {
      this.bindSession(projectRoot, { conversationId: input.conversationId, platformId: 'doubao', sessionId: record.nativeSessionId, title: baseline.title || null })
      record.shouldBind = false
    }
    return { accepted: record.userIndex >= 0, nativeSessionId: record.nativeSessionId, state: record.userIndex >= 0 ? 'accepted' : 'queued' }
  }

  async observe(input = {}) {
    const record = this.sessions.get(clean(input.dispatchId))
    if (!record) throw new Error('豆包没有该派发的原生发送记录：' + clean(input.dispatchId))
    if (record.nativeSessionId) await this.openConversation(this.port, record.nativeSessionId)
    // Reassigned below when a sidebar-discovered id must be reopened; const
    // made that recovery branch throw a TypeError on every run.
    let state = await this.readConversation(this.port)
    if (!state) throw new Error('无法读取豆包原生会话')
    if (!record.nativeSessionId) {
      if (clean(state.sessionId)) record.nativeSessionId = clean(state.sessionId)
      else {
        const fresh = (Array.isArray(state.conversations) ? state.conversations : []).filter(item => item && item.id && !(record.baselineConversationIds || []).includes(clean(item.id)))
        if (fresh.length === 1) record.nativeSessionId = clean(fresh[0].id)
      }
      if (record.nativeSessionId && clean(state.sessionId) !== record.nativeSessionId) {
        await this.openConversation(this.port, record.nativeSessionId)
        state = await this.readConversation(this.port)
        if (!state) throw new Error('无法读取豆包原生会话')
      }
    }
    if (record.nativeSessionId && clean(state.sessionId) && clean(state.sessionId) !== record.nativeSessionId) throw new Error('豆包当前原生会话与派发绑定不一致')
    const events = []
    if (record.cancelRequested && !state.busy) {
      if (!record.cancelledEmitted) {
        record.cancelledEmitted = true
        events.push({ type: 'cancelled', nativeEventId: 'cancelled-' + sha(record.nativeSessionId + ':cancelled'), payload: { reason: 'native-session-stopped' }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, busy: false, cancelRequested: true } })
      }
      return { nativeSessionId: record.nativeSessionId, state: 'cancelled', events }
    }
    const messages = Array.isArray(state.messages) ? state.messages : []
    let userIndex = record.userIndex
    if (userIndex < 0 || !messages[userIndex] || messages[userIndex].role !== 'user') {
      userIndex = findSubmittedUserIndex(messages, record.baselineUserCount, record.requestText, record.baselineUserHashes)
      if (userIndex >= 0) record.userIndex = userIndex
    }
    if (userIndex < 0) return { nativeSessionId: record.nativeSessionId, state: 'queued', events: [] }
    if (record.shouldBind && record.nativeSessionId) {
      try { this.bindSession(record.projectRoot, { conversationId: record.conversationId, platformId: 'doubao', sessionId: record.nativeSessionId, title: state.title || null }); record.shouldBind = false } catch {}
    }
    if (!record.acceptedEmitted) {
      record.acceptedEmitted = true
      events.push({ type: 'accepted', nativeEventId: 'accepted-' + userIndex, payload: { text: clean(messages[userIndex].text).slice(0, 500) }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, userIndex } })
    }
    const replies = messages.slice(userIndex + 1).filter(item => item && item.role === 'assistant' && clean(item.text))
    const reply = replies[replies.length - 1] || null
    if (!reply) return { nativeSessionId: record.nativeSessionId, state: 'accepted', events }
    if (reply.status === 'done') {
      if (!record.nativeSessionId) {
        const fresh = (Array.isArray(state.conversations) ? state.conversations : []).filter(item => item && item.id && !(record.baselineConversationIds || []).includes(clean(item.id)))
        if (fresh.length === 1) record.nativeSessionId = clean(fresh[0].id)
      }
      if (!record.nativeSessionId) throw new Error('豆包终态缺少原生会话 ID')
      const index = messages.indexOf(reply)
      events.push({ type: 'final', nativeEventId: 'final-' + sha(record.nativeSessionId + ':' + index + ':' + reply.text), payload: { text: reply.text, status: reply.status || 'done' }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, messageIndex: index, status: 'done' } })
      return { nativeSessionId: record.nativeSessionId, state: 'completed', events }
    }
    const key = sha(reply.text)
    if (key !== record.progressKey) {
      record.progressKey = key
      events.push({ type: 'progress', nativeEventId: 'progress-' + sha(record.nativeSessionId + ':' + userIndex + ':' + key), payload: { text: reply.text.slice(0, 2000) }, evidence: { source: 'native-session', sessionId: record.nativeSessionId, status: reply.status || '' } })
    }
    return { nativeSessionId: record.nativeSessionId, state: 'generating', events }
  }

  async cancel(input = {}) {
    const record = this.sessions.get(clean(input.dispatchId))
    if (!record) throw new Error('豆包没有该派发记录')
    if (!record.nativeSessionId) throw new Error('豆包原生会话尚未确认，不能安全取消')
    await this.openConversation(this.port, record.nativeSessionId)
    const state = await this.readConversation(this.port)
    if (!state || clean(state.sessionId) !== clean(record.nativeSessionId)) throw new Error('豆包当前原生会话与派发不一致，未取消')
    if (state.busy) {
      const stopped = await this.stopGeneration(this.port)
      if (stopped && stopped.ok === false) throw new Error(stopped.error || '豆包没有可停止的生成任务')
    }
    record.cancelRequested = true
    return { ok: true, cancelRequested: true, nativeSessionId: record.nativeSessionId || null }
  }

  exportState(dispatchId) {
    const record = this.sessions.get(clean(dispatchId))
    return record ? { ...record } : null
  }

  restore(snapshot = {}) {
    const record = snapshot.adapterState
    if (!record || clean(record.dispatchId) !== clean(snapshot.dispatchId) || clean(record.nativeSessionId) !== clean(snapshot.nativeSessionId)) return { supported: false, reason: '没有匹配的原生适配器观察记录' }
    this.sessions.set(clean(record.dispatchId), { ...record })
    return { supported: true, nativeSessionId: clean(record.nativeSessionId) }
  }

  async openNative(input = {}) {
    const record = this.sessions.get(clean(input.dispatchId))
    const sessionId = record ? record.nativeSessionId : clean(input.nativeSessionId || input.sessionId)
    if (!sessionId) throw new Error('没有可打开的原生豆包会话')
    await this.openConversation(this.port, sessionId)
    return { ok: true, sessionId }
  }
}

module.exports = { WorkBuddyWorkerAdapter, DoubaoWorkerAdapter, findSubmittedUserIndex, normalize, matchKey, textSimilarity }
