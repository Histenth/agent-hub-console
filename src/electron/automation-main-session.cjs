'use strict'

// Main-agent sessions for native desktop apps that are driven through their
// real UI. WorkBuddy and Doubao keep their own conversation context; AgentHub
// sends the user turn, appends the project/worker context, and records the
// final reply. WorkBuddy gets AgentHub tools through its MCP Hub; Doubao runs
// the AgentHub CLI wrapper from its local-computer terminal.

const { buildNativeMainPreamble } = require('./native-main-bridge.cjs')
const {
  startNewWorkBuddyConversation,
  openWorkBuddyConversation,
  sendWorkBuddyMessage,
  stopWorkBuddyGeneration,
  startNewDoubaoConversation,
  openDoubaoConversation,
  sendDoubaoMessage,
  stopDoubaoGeneration,
  listWorkBuddyModels,
  setWorkBuddyModel,
  listDoubaoModels,
  setDoubaoModel,
} = require('./platforms.cjs')

const ADAPTERS = {
  workbuddy: {
    startNewConversation: startNewWorkBuddyConversation,
    openConversation: openWorkBuddyConversation,
    sendMessage: sendWorkBuddyMessage,
    stopGeneration: stopWorkBuddyGeneration,
    listModels: listWorkBuddyModels,
    setModel: setWorkBuddyModel,
    port: 9333,
  },
  doubao: {
    startNewConversation: startNewDoubaoConversation,
    openConversation: openDoubaoConversation,
    sendMessage: sendDoubaoMessage,
    stopGeneration: stopDoubaoGeneration,
    listModels: listDoubaoModels,
    setModel: setDoubaoModel,
    port: 9334,
  },
}

function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

class AutomationMainSession {
  constructor(options = {}) {
    this.platformId = String(options.platformId || '')
    this.adapter = options.adapter || ADAPTERS[this.platformId]
    if (!this.adapter) throw new Error('没有该平台的桌面会话适配器：' + this.platformId)
    this.port = Number(options.port) || this.adapter.port
    this.send = typeof options.send === 'function' ? options.send : () => {}
    this.resumeSessionId = options.resumeSessionId ? String(options.resumeSessionId) : null
    this.sessionId = this.resumeSessionId
    this.onSessionId = typeof options.onSessionId === 'function' ? options.onSessionId : null
    this.modelSelection = options.modelSelection && typeof options.modelSelection === 'object' ? { ...options.modelSelection } : null
    this.timeoutMs = Math.max(10000, Math.min(600000, Number(options.timeoutMs) || 300000))
    this.cwd = options.cwd ? String(options.cwd) : null
    this.conversationId = options.conversationId ? String(options.conversationId) : null
    this.workerPlatforms = Array.isArray(options.workerPlatforms) ? options.workerPlatforms.map(String) : []
    this.nativeCliPath = options.nativeCliPath ? String(options.nativeCliPath) : null
    this.running = false
    this.busy = false
    this.startPromise = null
    this.abortController = null
    this.freshConversation = false
  }

  emit(event) { try { this.send(event) } catch {} }
  status() { return { type: 'status', running: this.running, busy: this.busy, sessionId: this.sessionId } }

  async start() {
    if (this.running) return this.sessionId
    if (this.startPromise) return this.startPromise
    this.startPromise = (async () => {
      this.emit({ type: 'status', running: false, busy: false, sessionId: this.sessionId, starting: true })
      if (this.resumeSessionId) {
        const opened = await this.adapter.openConversation(this.port, this.resumeSessionId)
        if (opened && opened.sessionId && String(opened.sessionId) !== this.resumeSessionId) {
          throw new Error('平台打开的不是已绑定的会话，已停止连接')
        }
        this.freshConversation = false
      }
      else {
        await this.adapter.startNewConversation(this.port)
        this.freshConversation = true
      }
      this.running = true
      if (this.modelSelection && this.adapter.setModel) await this.adapter.setModel(this.port, this.modelSelection)
      this.emit({ type: 'status', running: true, busy: false, sessionId: this.sessionId })
      return this.sessionId
    })()
    try { return await this.startPromise }
    finally { this.startPromise = null }
  }

  async getModelOptions() {
    if (!this.running) await this.start()
    if (!this.adapter.listModels) throw new Error('当前平台没有模型目录接口')
    return this.adapter.listModels(this.port)
  }

  async setModelSelection(selection) {
    if (!selection || typeof selection !== 'object') {
      this.modelSelection = null
      return null
    }
    const previous = this.modelSelection || {}
    const next = { ...previous, ...selection }
    const hasEffort = Object.prototype.hasOwnProperty.call(selection, 'effort') && selection.effort !== undefined
    const modelChanged = Object.prototype.hasOwnProperty.call(selection, 'model')
      && selection.model !== undefined
      && String(selection.model) !== String(previous.model || '')
    // Reasoning efforts are model-specific. A model switch without an explicit
    // effort must not carry the old model's strength into the new model (which
    // can reject the whole switch after already changing the native model).
    if (modelChanged && !hasEffort) {
      delete next.effort
      delete next.effortLabel
    }
    if (hasEffort && !String(selection.effort || '').trim()) {
      delete next.effort
      delete next.effortLabel
    }
    for (const key of Object.keys(next)) {
      if (next[key] === undefined || next[key] === null || next[key] === '') delete next[key]
    }
    const normalized = Object.keys(next).length ? next : null
    if (this.running && this.adapter.setModel && normalized) await this.adapter.setModel(this.port, normalized)
    this.modelSelection = normalized
    return normalized ? { ...normalized } : null
  }

  async sendMessage(text, attachments = []) {
    const files = Array.isArray(attachments) ? attachments : []
    const value = String(text || '').trim() || (files.length ? '请查看附件。' : '')
    if (!value) throw new Error('消息不能为空')
    const outbound = this.conversationId
      ? value + '\n\n' + buildNativeMainPreamble({
        platformId: this.platformId, conversationId: this.conversationId, workerPlatforms: this.workerPlatforms,
        cwd: this.cwd, cliPath: this.nativeCliPath,
      })
      : value
    await this.start()
    if (this.busy) throw new Error('主 Agent 正在处理上一条消息')
    if (this.modelSelection && this.adapter.setModel) await this.adapter.setModel(this.port, this.modelSelection)
    this.busy = true
    const controller = new AbortController()
    this.abortController = controller
    this.emit({ type: 'status', running: true, busy: true, sessionId: this.sessionId })
    try {
      const boundSessionId = this.sessionId
      // Persist a newly discovered native session as soon as the adapter sees
      // it, not only after a complete reply. A timeout or app restart must not
      // make the next attempt create a second native conversation.
      const rememberSession = (id) => {
        const nextId = id ? String(id) : ''
        if (!nextId) return
        if (this.sessionId && this.sessionId !== nextId) return
        if (this.sessionId === nextId) return
        this.sessionId = nextId
        if (this.onSessionId) { try { this.onSessionId(nextId) } catch {} }
      }
      const result = await this.adapter.sendMessage(this.port, outbound, {
        timeoutMs: this.timeoutMs,
        signal: controller.signal,
        reuseConversation: true,
        expectedSessionId: boundSessionId,
        // A first turn has no native session id yet. Require the platform to
        // still be on the fresh blank chat created by start(), so a chat the
        // user opened in the native app cannot receive this project's prompt.
        requireBlankConversation: Boolean(this.freshConversation && !this.sessionId),
        replyText: value,
        requireLocalMode: this.platformId === 'doubao' && Boolean(this.conversationId),
        onSessionId: rememberSession,
        attachments: files.map(attachment => ({ name: String(attachment.name || '附件'), mime: String(attachment.mime || 'application/octet-stream'), path: attachment.path })).filter(attachment => attachment.path),
      })
      if (this.sessionId && result && result.sessionId && String(result.sessionId) !== this.sessionId) {
        // Never silently rebind one AgentHub conversation to a brand new
        // native conversation. The original binding stays intact and the
        // mismatch becomes visible instead of losing context on the next turn.
        throw new Error('平台当前会话与已绑定的会话不一致，本轮已停止；原会话绑定保持不变')
      }
      if (result && result.sessionId && !this.sessionId) {
        this.sessionId = String(result.sessionId)
        if (this.onSessionId) { try { this.onSessionId(this.sessionId) } catch {} }
      }
      this.freshConversation = false
      const reply = result && result.text ? String(result.text) : ''
      if (reply) this.emit({ type: 'update', sessionId: this.sessionId, sessionUpdate: 'agent_message_chunk', text: reply })
      return { stopReason: 'end_turn', text: reply, sessionId: this.sessionId }
    } catch (error) {
      if (error && error.name === 'AbortError') return { stopReason: 'cancelled', sessionId: this.sessionId }
      const message = '主 Agent 响应失败：' + messageOf(error)
      this.emit({ type: 'error', message })
      throw error
    } finally {
      this.busy = false
      this.abortController = null
      this.emit({ type: 'status', running: this.running, busy: false, sessionId: this.sessionId })
    }
  }

  async stop() {
    const controller = this.abortController
    if (controller) controller.abort()
    if (this.running) { try { await this.adapter.stopGeneration(this.port) } catch {} }
    this.running = false
    this.busy = false
    this.abortController = null
    this.emit({ type: 'status', running: false, busy: false, sessionId: this.sessionId, stopped: true })
  }
}

module.exports = { AutomationMainSession, AUTOMATION_ADAPTERS: ADAPTERS }
