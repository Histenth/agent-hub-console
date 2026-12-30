'use strict'

// A dedicated DSH ACP main session. The user's input enters here; enabled
// subagents (WorkBuddy, Codex, 豆包) are reachable through the AgentHub stdio
// MCP server declared in the session.

const path = require('node:path')
const fs = require('node:fs')
const { pathToFileURL } = require('node:url')
const { DshAcpClient } = require('./dsh-acp-client.cjs')
const { promptImage } = require('./attachments.cjs')

class MainAgentSession {
  constructor(options) {
    this.send = options.send
    this.cwd = options.cwd
    this.mcpServerPath = options.mcpServerPath || path.join(__dirname, 'mcp-workbuddy-server.cjs')
    this.patchPath = options.patchPath || path.join(__dirname, 'dsh-acp-account.patch.yml')
    this.workerPlatforms = (Array.isArray(options.workerPlatforms) ? options.workerPlatforms : ['workbuddy'])
      .filter(id => ['workbuddy', 'codex', 'doubao'].includes(id))
    this.activityDir = options.activityDir || null
    this.conversationId = options.conversationId ? String(options.conversationId) : null
    this.resumeSessionId = options.resumeSessionId || null
    this.modelSelection = options.modelSelection && typeof options.modelSelection === 'object' ? { ...options.modelSelection } : null
    // DSH main turns can legitimately include long worker tool calls. The ACP
    // client defaults to five minutes, which cut off a still-running management
    // turn and made the host resend a delayed report while the first prompt was
    // still in flight. Give the main session a longer prompt budget; stalled
    // work is still surfaced by the host progress/guard rails.
    const promptTimeoutMs = Number(options.promptTimeoutMs)
    this.promptTimeoutMs = Number.isFinite(promptTimeoutMs) && promptTimeoutMs > 0 ? promptTimeoutMs : 15 * 60 * 1000
    this.workerModels = options.workerModels && typeof options.workerModels === 'object' ? { ...options.workerModels } : null
    this.userConfirmation = options.userConfirmation && options.userConfirmation.url ? { url: String(options.userConfirmation.url), token: String(options.userConfirmation.token || '') } : null
    this.platformRuntime = options.platformRuntime && options.platformRuntime.url ? { url: String(options.platformRuntime.url), token: String(options.platformRuntime.token || '') } : null
    this.configOptions = []
    this.createClient = options.createClient || ((settings) => new DshAcpClient(settings))
    this.client = null
    this.sessionId = null
    this.busy = false
    this.startPromise = null
    this.pendingPermissions = new Map()
    this.permissionRequest = null
    this.permissionSeq = 0
  }

  emit(event) { try { this.send(event) } catch {} }
  status() { return { type: 'status', running: Boolean(this.client), busy: this.busy, sessionId: this.sessionId } }

  pendingPermission() {
    const current = this.permissionRequest
    return current && this.pendingPermissions.has(current.requestId) ? current : null
  }

  resolvePermission(requestId, optionId) {
    const entry = this.pendingPermissions.get(String(requestId || ''))
    if (!entry) return { ok: false, error: '该授权请求已经结束' }
    let choice = null
    if (optionId !== null && optionId !== undefined && String(optionId) !== '') {
      choice = String(optionId)
      if (!entry.options.some(option => option.optionId === choice)) return { ok: false, error: '无效的授权选项' }
    }
    entry.resolve(choice, 'user')
    return { ok: true }
  }

  // DSH permission prompts must be answered by an explicit user choice. Never
  // silently select allow_once / allow_always on behalf of the user. Closing,
  // stopping the session or leaving the prompt unanswered cancels the request.
  requestPermission(params) {
    const rawOptions = Array.isArray(params && params.options) ? params.options : []
    const options = rawOptions
      .filter(option => option && (typeof option.optionId === 'string' || typeof option.optionId === 'number'))
      .map(option => ({
        optionId: String(option.optionId),
        name: String(option.name || option.optionId),
        ...(option.kind ? { kind: String(option.kind) } : {}),
      }))
    if (!options.length) return Promise.resolve(null)
    const requestId = 'permission-' + (++this.permissionSeq)
    const toolCall = params && typeof params.toolCall === 'object' ? params.toolCall : null
    let detail = ''
    try {
      const rawInput = toolCall && toolCall.rawInput
      if (rawInput !== undefined && rawInput !== null) detail = typeof rawInput === 'string' ? rawInput : JSON.stringify(rawInput)
      if (!detail && toolCall && Array.isArray(toolCall.content)) {
        detail = toolCall.content.map(block => block && (block.text || block.content && block.content.text) ? String(block.text || block.content.text) : '').filter(Boolean).join('\n')
      }
    } catch {}
    const permission = {
      type: 'permission-request',
      requestId,
      title: String((toolCall && toolCall.title) || (params && params.title) || '主 Agent 请求执行工具操作'),
      ...(detail ? { detail: String(detail).slice(0, 1500) } : {}),
      options,
      autoAllowed: false,
    }
    return new Promise(resolve => {
      const entry = { options, resolve: null, timer: null }
      const finish = (choice, reason) => {
        if (!this.pendingPermissions.has(requestId)) return
        this.pendingPermissions.delete(requestId)
        if (entry.timer) clearTimeout(entry.timer)
        if (this.permissionRequest && this.permissionRequest.requestId === requestId) this.permissionRequest = null
        this.emit({ type: 'permission-resolved', requestId, optionId: choice || null, reason: reason || 'user' })
        resolve(choice || null)
      }
      entry.resolve = finish
      entry.timer = setTimeout(() => finish(null, 'timeout'), 5 * 60 * 1000)
      if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref()
      this.pendingPermissions.set(requestId, entry)
      this.permissionRequest = permission
      this.emit(permission)
    })
  }

  cancelPendingPermissions(reason = 'cancelled') {
    for (const entry of [...this.pendingPermissions.values()]) entry.resolve(null, reason)
    this.pendingPermissions.clear()
    this.permissionRequest = null
  }

  mcpServers() {
    const command = process.execPath
    const env = [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'AGENTHUB_MAIN_PLATFORM', value: 'dsh' },
      // Only workers in the active group are exposed. The MCP server uses
      // AGENTHUB_WORKER_PLATFORMS to list WorkBuddy, Codex and 豆包 adapters.
      { name: 'AGENTHUB_WORKBUDDY_WORKER', value: this.workerPlatforms.includes('workbuddy') ? '1' : '0' },
      { name: 'AGENTHUB_WORKER_PLATFORMS', value: this.workerPlatforms.join(',') },
    ]
    if (this.activityDir) env.push({ name: 'AGENTHUB_ACTIVITY_DIR', value: this.activityDir })
    if (this.conversationId) env.push({ name: 'AGENTHUB_CONVERSATION_ID', value: this.conversationId })
    if (this.workerModels) env.push({ name: 'AGENTHUB_WORKER_MODELS', value: JSON.stringify(this.workerModels) })
    if (this.userConfirmation) {
      env.push({ name: 'AGENTHUB_USER_CONFIRM_URL', value: this.userConfirmation.url })
      env.push({ name: 'AGENTHUB_USER_CONFIRM_TOKEN', value: this.userConfirmation.token })
    }
    if (this.platformRuntime) {
      env.push({ name: 'AGENTHUB_PLATFORM_RUNTIME_URL', value: this.platformRuntime.url })
      env.push({ name: 'AGENTHUB_PLATFORM_RUNTIME_TOKEN', value: this.platformRuntime.token })
    }
    if (this.cwd) env.push({ name: 'AGENTHUB_PROJECT_DIR', value: this.cwd })
    if (process.env.AGENTHUB_HOME) env.push({ name: 'AGENTHUB_HOME', value: process.env.AGENTHUB_HOME })
    if (process.env.AGENTHUB_ORCHESTRATION_DIR) env.push({ name: 'AGENTHUB_ORCHESTRATION_DIR', value: process.env.AGENTHUB_ORCHESTRATION_DIR })
    if (process.env.AGENTHUB_SKILL_LIBRARY) env.push({ name: 'AGENTHUB_SKILL_LIBRARY', value: process.env.AGENTHUB_SKILL_LIBRARY })
    return [{
      name: 'agenthub',
      command,
      args: [this.mcpServerPath],
      env,
    }]
  }

  configOption(id) {
    return this.configOptions.find(option => option && option.id === id) || null
  }

  selectChoices(option) {
    const choices = []
    for (const entry of option && Array.isArray(option.options) ? option.options : []) {
      if (entry && Array.isArray(entry.options)) {
        for (const choice of entry.options) {
          if (!choice || choice.value === undefined || String(choice.value) === '') continue
          choices.push({ value: String(choice.value), label: String(choice.name || choice.value), ...(choice.description ? { description: String(choice.description) } : {}) })
        }
      } else if (entry && entry.value !== undefined && String(entry.value) !== '') {
        choices.push({ value: String(entry.value), label: String(entry.name || entry.value), ...(entry.description ? { description: String(entry.description) } : {}) })
      }
    }
    return choices
  }

  modelOptionsState() {
    const model = this.configOption('model')
    const reasoning = this.configOption('reasoning_effort')
    const models = this.selectChoices(model)
    const efforts = this.selectChoices(reasoning)
    const label = (list, value) => list.find(item => item.value === value)?.label || String(value || '')
    const current = {}
    if (model && model.currentValue !== undefined && String(model.currentValue) !== '') {
      current.model = String(model.currentValue)
      current.modelLabel = label(models, current.model)
    }
    if (reasoning && reasoning.currentValue !== undefined && String(reasoning.currentValue) !== '') {
      current.effort = String(reasoning.currentValue)
      current.effortLabel = label(efforts, current.effort)
    }
    return { source: 'dsh-acp', current, models, efforts }
  }

  async getModelOptions() {
    if (!this.client || !this.sessionId) await this.start()
    return this.modelOptionsState()
  }

  async applyModelSelection(selection) {
    if (!selection || typeof selection !== 'object') { this.modelSelection = null; return this.modelOptionsState() }
    if (!this.client || !this.sessionId) { this.modelSelection = { ...selection }; return this.modelSelection }
    const nextModel = typeof selection.model === 'string' ? selection.model : undefined
    const nextEffort = typeof selection.effort === 'string' ? selection.effort : undefined
    if (nextModel !== undefined) {
      if (!this.configOption('model')) throw new Error('当前 DSH 会话没有模型选择项')
      if (this.configOption('model').currentValue !== nextModel) {
        const result = await this.client.setConfigOption({ sessionId: this.sessionId, configId: 'model', value: nextModel })
        this.configOptions = Array.isArray(result && result.configOptions) ? result.configOptions : this.configOptions
      }
    }
    if (nextEffort !== undefined) {
      if (!this.configOption('reasoning_effort')) throw new Error('当前 DSH 模型没有推理强度选择项')
      if (this.configOption('reasoning_effort').currentValue !== nextEffort) {
        const result = await this.client.setConfigOption({ sessionId: this.sessionId, configId: 'reasoning_effort', value: nextEffort })
        this.configOptions = Array.isArray(result && result.configOptions) ? result.configOptions : this.configOptions
      }
    }
    const state = this.modelOptionsState()
    this.modelSelection = Object.keys(state.current).length ? { ...state.current } : null
    return state
  }

  async setModelSelection(selection) {
    const state = await this.applyModelSelection(selection)
    return state && state.current ? state.current : null
  }
  async start() {
    if (this.client && this.sessionId) return this.sessionId
    if (this.startPromise) return this.startPromise
    this.startPromise = (async () => {
      const client = this.createClient({
        acpPatch: this.patchPath,
        onPermissionRequest: (params) => this.requestPermission(params),
        promptTimeoutMs: this.promptTimeoutMs,
      })
      this.client = client
      client.on('update', (event) => this.emit({
        type: 'update',
        sessionId: event.sessionId,
        sessionUpdate: event.sessionUpdate,
        text: event.text,
        content: event.content,
        update: event.update,
      }))
      client.on('stderr', text => this.emit({ type: 'stderr', text: String(text).slice(-2000) }))
      client.on('exit', (info) => {
        this.cancelPendingPermissions('disconnected')
        this.client = null
        this.sessionId = null
        this.busy = false
        this.emit({ type: 'status', running: false, busy: false, sessionId: null, exited: true, code: info && info.code, signal: info && info.signal })
      })
      client.on('error', (error) => this.emit({ type: 'error', message: error && error.message ? error.message : String(error) }))
      client.start()
      this.emit({ type: 'status', running: false, busy: false, sessionId: null, starting: true })
      await client.initialize()
      const opened = this.resumeSessionId
        ? await client.resumeSession({ sessionId: this.resumeSessionId, cwd: this.cwd, mcpServers: this.mcpServers() })
        : await client.newSession({ cwd: this.cwd, mcpServers: this.mcpServers() })
      this.sessionId = (opened && opened.sessionId) || this.resumeSessionId
      this.configOptions = Array.isArray(opened && opened.configOptions) ? opened.configOptions : []
      if (this.modelSelection) await this.applyModelSelection(this.modelSelection)
      this.emit({ type: 'status', running: true, busy: false, sessionId: this.sessionId })
      return this.sessionId
    })()
    try { return await this.startPromise }
    finally { this.startPromise = null }
  }

  async sendMessage(text, attachments = []) {
    const value = String(text || '').trim()
    const files = Array.isArray(attachments) ? attachments : []
    if (!value && !files.length) throw new Error('消息不能为空')
    await this.start()
    if (this.busy) throw new Error('主 Agent 正在处理上一条消息')
    this.busy = true
    this.emit({ type: 'status', running: true, busy: true, sessionId: this.sessionId })
    try {
      let result
      if (!files.length) {
        result = await this.client.prompt({ sessionId: this.sessionId, text: value })
      } else {
        const buildBlocks = (imagesAsLinks) => {
          const blocks = []
          if (value) blocks.push({ type: 'text', text: value })
          for (const attachment of files) {
            if (!attachment || !attachment.path) continue
            if (!imagesAsLinks && promptImage(attachment)) {
              blocks.push({ type: 'image', data: fs.readFileSync(attachment.path).toString('base64'), mimeType: attachment.mime })
              continue
            }
            const link = { type: 'resource_link', name: String(attachment.name || '附件'), uri: pathToFileURL(attachment.path).href, mimeType: attachment.mime }
            if (Number.isFinite(Number(attachment.size))) link.size = Number(attachment.size)
            blocks.push(link)
          }
          if (!value) blocks.unshift({ type: 'text', text: '请查看以下附件。' })
          return blocks
        }
        try {
          result = await this.client.prompt({ sessionId: this.sessionId, blocks: buildBlocks(false) })
        } catch (error) {
          const message = error && error.message ? error.message : String(error)
          if (!files.some(promptImage) || !/does not declare image input|inline image prompts|image.*not supported/i.test(message)) throw error
          result = await this.client.prompt({ sessionId: this.sessionId, blocks: buildBlocks(true) })
          this.emit({ type: 'notice', message: '当前 DSH 模型不支持直接图片输入，已将图片作为文件附件发送。' })
        }
      }
      return result
    } catch (error) {
      this.emit({ type: 'error', message: '主 Agent 响应失败：' + (error && error.message ? error.message : String(error)) })
      throw error
    } finally {
      this.busy = false
      this.emit({ type: 'status', running: Boolean(this.client), busy: false, sessionId: this.sessionId })
    }
  }

  async stop() {
    const client = this.client
    this.cancelPendingPermissions('stopped')
    this.client = null
    this.sessionId = null
    this.busy = false
    if (client) {
      try { await client.close() } catch {}
    }
    this.emit({ type: 'status', running: false, busy: false, sessionId: null, stopped: true })
  }
}

module.exports = { MainAgentSession }
