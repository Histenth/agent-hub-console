'use strict'

// A persistent Codex main-agent conversation built on the official Codex CLI.
// Each user turn runs `codex exec` (or `codex exec resume <thread>`), and the
// CLI reaches enabled AgentHub subagents through the stdio MCP server passed
// with -c overrides. The process is one-shot per turn; the Codex thread id is
// the durable conversation. Codex never receives itself as a worker.

const path = require('node:path')
const { spawn } = require('node:child_process')
const { StringDecoder } = require('node:string_decoder')
const { findCodexExecutable } = require('./codex-quota.cjs')
const { listCodexModels } = require('./codex-models.cjs')
const { promptImage } = require('./attachments.cjs')

const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000
const MAX_TIMEOUT_MS = 2 * 60 * 60 * 1000
const STOP_WAIT_MS = 5000
const WORKER_TOOL_LIST = {
  dsh: 'dsh_send',
  workbuddy: 'workbuddy_send、workbuddy_skills、workbuddy_read、workbuddy_status',
  doubao: 'doubao_send',
}
const WORKER_NAMES = { dsh: 'DSH', workbuddy: 'WorkBuddy', doubao: '豆包' }

function configAssignment(key, value) {
  // JSON strings and arrays are also valid TOML literals for the values used
  // here (command, args, env, booleans and numbers).
  return ['-c', key + '=' + JSON.stringify(value)]
}

function errorMessage(error) {
  return error && error.message ? error.message : String(error)
}

function summarizeStderr(text) {
  return String(text || '').trim().split(/\r?\n/).slice(-4).join(' ').trim().slice(-800)
}

class CodexMainSession {
  constructor(options = {}) {
    this.send = typeof options.send === 'function' ? options.send : (() => {})
    this.cwd = options.cwd ? String(options.cwd) : process.cwd()
    this.mcpServerPath = options.mcpServerPath || path.join(__dirname, 'mcp-workbuddy-server.cjs')
    this.mcpCommand = options.mcpCommand || process.execPath
    this.workerPlatforms = [...new Set((Array.isArray(options.workerPlatforms) ? options.workerPlatforms : [])
      .map(value => String(value).trim())
      .filter(value => Object.hasOwn(WORKER_TOOL_LIST, value)))]
    this.activityDir = options.activityDir || null
    this.conversationId = options.conversationId ? String(options.conversationId) : null
    this.resumeSessionId = options.resumeSessionId ? String(options.resumeSessionId) : null
    this.sessionId = this.resumeSessionId
    this.modelSelection = options.modelSelection && typeof options.modelSelection === 'object' ? { ...options.modelSelection } : null
    this.workerModels = options.workerModels && typeof options.workerModels === 'object' ? { ...options.workerModels } : null
    this.userConfirmation = options.userConfirmation && options.userConfirmation.url ? { url: String(options.userConfirmation.url), token: String(options.userConfirmation.token || '') } : null
    this.platformRuntime = options.platformRuntime && options.platformRuntime.url ? { url: String(options.platformRuntime.url), token: String(options.platformRuntime.token || '') } : null
    this.onSessionId = typeof options.onSessionId === 'function' ? options.onSessionId : null
    this.exe = options.exe || null
    this.findExecutable = typeof options.findCodexExecutable === 'function' ? options.findCodexExecutable : findCodexExecutable
    this.listModels = typeof options.listCodexModels === 'function' ? options.listCodexModels : listCodexModels
    this.spawnImpl = options.spawnImpl || spawn
    this.env = options.env && typeof options.env === 'object' ? options.env : {}
    this.timeoutMs = Math.max(1000, Math.min(MAX_TIMEOUT_MS, Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS))
    this.running = false
    this.busy = false
    this.executablePath = null
    this.child = null
    this.currentRun = null
  }

  emit(event) { try { this.send(event) } catch {} }
  status() { return { type: 'status', running: this.running, busy: this.busy, sessionId: this.sessionId } }

  mcpServers() {
    const env = [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'AGENTHUB_MAIN_PLATFORM', value: 'codex' },
      { name: 'AGENTHUB_WORKBUDDY_WORKER', value: this.workerPlatforms.includes('workbuddy') ? '1' : '0' },
      { name: 'AGENTHUB_WORKER_PLATFORMS', value: this.workerPlatforms.join(',') },
    ]
    if (this.workerPlatforms.includes('dsh')) {
      // Codex forwards a restricted environment to stdio servers.
      for (const name of ['DSH_HOME', 'DSH_EXE', 'DSH_CLI', 'DSH_NEUTRAL_CWD', 'AGENTHUB_DSH_EXE', 'DSH_DESKTOP_ROOT']) {
        if (process.env[name]) env.push({ name, value: process.env[name] })
      }
    }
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
    return [{ name: 'agenthub', command: this.mcpCommand, args: [this.mcpServerPath], env }]
  }

  mcpConfigArgs() {
    const server = this.mcpServers()[0]
    const prefix = 'mcp_servers.' + server.name
    const args = [
      ...configAssignment(prefix + '.command', server.command),
      ...configAssignment(prefix + '.args', server.args),
    ]
    for (const item of server.env) args.push(...configAssignment(prefix + '.env.' + item.name, item.value))
    // Non-interactive exec still requires explicit MCP tool approval when
    // approval_policy is never. Worker dispatch can take up to 300 seconds per
    // tool, so allow a little more than the MCP adapters' own wait ceiling.
    args.push(...configAssignment(prefix + '.default_tools_approval_mode', 'approve'))
    args.push(...configAssignment(prefix + '.tool_timeout_sec', 330))
    args.push(...configAssignment(prefix + '.startup_timeout_sec', 30))
    return args
  }

  buildArgs(images = []) {
    const common = [
      '--json',
      '--skip-git-repo-check',
      ...configAssignment('approval_policy', 'never'),
      ...configAssignment('sandbox_mode', 'workspace-write'),
      ...(this.modelSelection && this.modelSelection.model ? ['--model', String(this.modelSelection.model)] : []),
      ...(this.modelSelection && this.modelSelection.effort ? ['--effort', String(this.modelSelection.effort)] : []),
      ...images.flatMap(file => ['--image', file]),
      ...this.mcpConfigArgs(),
    ]
    if (this.sessionId) return ['exec', 'resume', this.sessionId, ...common]
    return ['exec', '--color', 'never', '-C', this.cwd, '--sandbox', 'workspace-write', ...common]
  }

  attachmentArgs(attachments) {
    return (Array.isArray(attachments) ? attachments : [])
      .filter(attachment => attachment && attachment.path && promptImage(attachment))
      .map(attachment => String(attachment.path))
  }

  onboardingText() {
    const tools = ['agenthub_worker', 'agenthub_goal', 'agenthub_plan', 'agenthub_learning', 'agenthub_archive', 'agenthub_quota']
    const agents = []
    for (const platformId of this.workerPlatforms) {
      if (WORKER_NAMES[platformId]) agents.push(WORKER_NAMES[platformId])
    }
    const subagents = agents.length
      ? '本会话可以派发给这些子 Agent：' + agents.join('、') + '。需要它们协助时，用 agenthub_worker 的 send 动作交给宿主；send 只确认原生平台接收，不等待最终答复，宿主会持续读取原生进度并把最终/失败/提问作为平台事件自动回传。'
      : '本会话没有启用可供派发的子 Agent；请直接处理请求，不要声称已派发。'
    return [
      '【AgentHub 主 Agent 工作方式】',
      '你是 AgentHub 这次持久对话的主 Agent。请直接完成用户请求。需要子 Agent 时，必须实际调用 AgentHub 的统一 MCP 工具；不要按等待时长判失败，不要重复派发同一任务，不得声称调用了未调用的工具，也不得编造子 Agent 的回复。',
      '本会话可用的 AgentHub MCP 工具：' + tools.join('、') + '。所有平台都由 agenthub_worker 统一派发和查询。',
      subagents,
      '可以用 agenthub_goal 查看宿主维护的平台 Goal、任务要求和在途 Worker；用 agenthub_plan 维护节点、待办、负责人和验收，通过 accept/reject 验收或退回交付，通过 close-continuation 在续作已验收且覆盖剩余范围后关闭失败父待办；用 agenthub_learning 记录事故/证据、确认根因并写入已验证教训；用 agenthub_archive 检索/读取已归档的平台会话，与各平台共享历史对话和项目产物索引。目标完成由宿主校验任务卡、计划、无在途派发、无未处理事件和无真实用户门后写入，主 Agent 不能自行宣布平台目标完成。',
      'Codex 当前是主 Agent，不是子 Agent；不要用 agenthub_worker 把任务派给自己。',
      '当前项目目录：' + this.cwd + '。请在这个项目内完成用户授权的操作，不要修改无关文件。',
    ].join('\n')
  }

  buildPrompt(text, attachments = []) {
    const files = Array.isArray(attachments) ? attachments : []
    const refs = files.filter(attachment => attachment && attachment.path).map(attachment =>
      '- ' + (attachment.kind === 'image' ? '[图片] ' : '') + String(attachment.name || '附件') + '：' + attachment.path)
    const base = this.sessionId ? text : this.onboardingText() + '\n\n【用户请求】\n' + text
    if (!refs.length) return base
    return base + '\n\n【用户附件】\n' + refs.join('\n') + '\n请先读取或查看这些附件，再回答或行动。'
  }

  async getModelOptions() {
    const catalog = await this.listModels({ exe: this.exe || undefined })
    const selectedModel = this.modelSelection && this.modelSelection.model ? this.modelSelection.model : catalog.defaultModel
    const modelInfo = catalog.models.find(model => model.id === selectedModel) || catalog.models.find(model => model.isDefault) || catalog.models[0] || null
    if (!modelInfo) throw new Error('Codex 没有返回可用模型')
    const efforts = modelInfo.supportedReasoningEfforts || []
    const fallbackEffort = modelInfo.id === catalog.defaultModel && catalog.defaultEffort
      ? catalog.defaultEffort
      : (modelInfo.defaultReasoningEffort || catalog.defaultEffort || '')
    let selectedEffort = this.modelSelection && this.modelSelection.effort ? this.modelSelection.effort : fallbackEffort
    let effortInfo = efforts.find(effort => effort.id === selectedEffort)
    if (selectedEffort && !effortInfo) {
      selectedEffort = fallbackEffort
      effortInfo = efforts.find(effort => effort.id === selectedEffort)
    }
    if (!selectedEffort) {
      selectedEffort = fallbackEffort
      effortInfo = efforts.find(effort => effort.id === selectedEffort)
    }
    // Normalize the in-memory selection to what the CLI catalog can actually
    // use. This keeps buildArgs consistent after a saved model or effort
    // disappears, without silently writing a different value to the store.
    this.modelSelection = {
      model: modelInfo.id,
      modelLabel: modelInfo.displayName,
      ...(selectedEffort ? { effort: selectedEffort, effortLabel: effortInfo ? effortInfo.name : selectedEffort } : {}),
    }
    return {
      source: 'codex-cli',
      current: { ...this.modelSelection },
      models: catalog.models.map(model => ({
        value: model.id,
        label: model.displayName,
        ...(model.description ? { description: model.description } : {}),
      })),
      efforts: efforts.map(effort => ({
        value: effort.id,
        label: effort.name,
        ...(effort.description ? { description: effort.description } : {}),
      })),
    }
  }

  async setModelSelection(selection) {
    const catalog = await this.listModels({ exe: this.exe || undefined })
    const nextModel = selection && typeof selection.model === 'string' && selection.model
      ? selection.model
      : (this.modelSelection && this.modelSelection.model ? this.modelSelection.model : catalog.defaultModel)
    const modelInfo = catalog.models.find(model => model.id === nextModel)
    if (!modelInfo) throw new Error('Codex 模型不可用：' + String(nextModel || ''))
    const requestedEffort = selection && typeof selection.effort === 'string' && selection.effort ? selection.effort : null
    const previousEffort = this.modelSelection && this.modelSelection.effort ? this.modelSelection.effort : null
    const supported = modelInfo.supportedReasoningEfforts || []
    const fallbackEffort = nextModel === catalog.defaultModel && catalog.defaultEffort ? catalog.defaultEffort : modelInfo.defaultReasoningEffort
    let nextEffort = requestedEffort || previousEffort || fallbackEffort
    let effortInfo = supported.find(effort => effort.id === nextEffort)
    if (nextEffort && !effortInfo) {
      if (requestedEffort) throw new Error('Codex 模型 ' + modelInfo.displayName + ' 不支持推理强度：' + nextEffort)
      nextEffort = fallbackEffort
      effortInfo = supported.find(effort => effort.id === nextEffort)
    }
    this.modelSelection = {
      model: modelInfo.id,
      modelLabel: modelInfo.displayName,
      ...(nextEffort ? { effort: nextEffort, effortLabel: effortInfo ? effortInfo.name : nextEffort } : {}),
    }
    return { ...this.modelSelection }
  }

  async start() {
    if (this.running) return this.sessionId
    const exe = this.exe || this.findExecutable()
    if (!exe) throw new Error('找不到 Codex CLI（codex.exe）。请确认 Codex 已安装并已登录。')
    this.executablePath = String(exe)
    this.running = true
    this.emit({ type: 'status', running: true, busy: false, sessionId: this.sessionId })
    return this.sessionId
  }

  childEnv() {
    const env = { ...process.env, ...this.env }
    // The main process runs under Electron. Codex CLI and the MCP server are
    // Node scripts/executables; only the MCP child receives ELECTRON_RUN_AS_NODE.
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_NO_ATTACH_CONSOLE
    return env
  }

  persistSessionId() {
    if (!this.onSessionId || !this.sessionId) return
    try { Promise.resolve(this.onSessionId(this.sessionId)).catch(() => {}) } catch {}
  }

  handleItem(item, phase) {
    if (!item || typeof item !== 'object' || phase !== 'completed') return
    if (item.type === 'agent_message') {
      const text = String(item.text || '')
      if (!text.trim()) return
      if (item.id && this.currentRun && this.currentRun.agentItems.has(item.id)) return
      if (item.id && this.currentRun) this.currentRun.agentItems.add(item.id)
      if (this.currentRun) this.currentRun.messages.push({ text, phase: String(item.phase || '') })
      const prefix = this.currentRun && this.currentRun.assistantMessages > 0 ? '\n\n' : ''
      if (this.currentRun) this.currentRun.assistantMessages += 1
      this.emit({ type: 'update', sessionId: this.sessionId, sessionUpdate: 'agent_message_chunk', text: prefix + text })
      return
    }
    if (item.type === 'mcp_tool_call') {
      const title = item.server && item.tool ? 'mcp__' + item.server + '__' + item.tool : String(item.tool || 'MCP 工具')
      this.emit({ type: 'update', sessionId: this.sessionId, sessionUpdate: 'tool_call_update', update: { title, kind: 'mcp', status: item.status || 'completed' } })
      return
    }
    if (item.type === 'tool_call' || item.type === 'command_execution' || item.type === 'file_change' || item.type === 'web_search') {
      const title = String(item.tool || item.type)
      this.emit({ type: 'update', sessionId: this.sessionId, sessionUpdate: 'tool_call_update', update: { title, kind: String(item.type), status: item.status || 'completed' } })
    }
  }

  handleEvent(event) {
    if (!event || typeof event !== 'object') return
    if (event.type === 'thread.started' && event.thread_id) {
      const next = String(event.thread_id)
      const changed = next !== this.sessionId
      this.sessionId = next
      this.emit({ type: 'status', running: true, busy: this.busy, sessionId: this.sessionId })
      if (changed) this.persistSessionId()
      return
    }
    if (!this.currentRun) return
    if (event.type === 'turn.completed') {
      if (event.usage) this.currentRun.usage = event.usage
      return
    }
    if (event.type === 'error' && event.message) {
      this.currentRun.failure = String(event.message)
      return
    }
    if (event.type === 'turn.failed') {
      this.currentRun.failure = String((event.error && event.error.message) || event.message || 'Codex turn failed')
      return
    }
    if (event.type === 'item.started' && event.item && event.item.type === 'mcp_tool_call') {
      const item = event.item
      const title = item.server && item.tool ? 'mcp__' + item.server + '__' + item.tool : String(item.tool || 'MCP 工具')
      this.emit({ type: 'update', sessionId: this.sessionId, sessionUpdate: 'tool_call', update: { title, kind: 'mcp', status: item.status || 'in_progress' } })
      return
    }
    if (event.type === 'item.started' || event.type === 'item.completed') {
      this.handleItem(event.item, event.type === 'item.started' ? 'started' : 'completed')
    }
  }

  runTurn(prompt, run, attachments = []) {
    const args = this.buildArgs(this.attachmentArgs(attachments))
    return new Promise((resolve, reject) => {
      let child = null
      let settled = false
      let stdoutBuffer = ''
      let stderr = ''
      const stdoutDecoder = new StringDecoder('utf8')
      const stderrDecoder = new StringDecoder('utf8')

      const finish = (error, value) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.child === child) this.child = null
        run.child = null
        if (this.currentRun === run && typeof run.resolveDone === 'function') run.resolveDone()
        if (error) reject(error)
        else resolve(value)
      }
      const fail = (message, extra) => {
        this.emit({ type: 'error', message })
        const error = new Error(message)
        Object.assign(error, extra || {})
        finish(error)
      }
      const timer = setTimeout(() => {
        run.timedOut = true
        if (child) { try { child.kill() } catch {} }
      }, this.timeoutMs)
      if (typeof timer.unref === 'function') timer.unref()

      if (!this.executablePath) { fail('Codex 主 Agent 尚未准备就绪'); return }
      try {
        child = this.spawnImpl(this.executablePath, args, {
          cwd: this.cwd,
          env: this.childEnv(),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch (error) {
        fail('Codex 主 Agent 启动失败：' + errorMessage(error))
        return
      }
      run.child = child
      this.child = child

      const handleLine = (line) => {
        const text = String(line || '').trim()
        if (!text) return
        let event
        try { event = JSON.parse(text) } catch { return }
        this.handleEvent(event)
      }

      child.stdout.on('data', chunk => {
        stdoutBuffer += stdoutDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        let newline
        while ((newline = stdoutBuffer.indexOf('\n')) >= 0) {
          const line = stdoutBuffer.slice(0, newline)
          stdoutBuffer = stdoutBuffer.slice(newline + 1)
          handleLine(line)
        }
      })
      child.stderr.on('data', chunk => {
        stderr += stderrDecoder.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
        stderr = stderr.slice(-12000)
      })
      child.on('error', error => {
        if (settled) return
        fail('Codex 主 Agent 运行失败：' + errorMessage(error))
      })
      child.on('close', (code, signal) => {
        if (settled) return
        stdoutBuffer += stdoutDecoder.end()
        stderr += stderrDecoder.end()
        const lines = stdoutBuffer.split(/\r?\n/)
        stdoutBuffer = ''
        for (const line of lines) handleLine(line)
        if (run.stopRequested) {
          finish(null, { stopReason: 'cancelled', cancelled: true, sessionId: this.sessionId || null })
          return
        }
        if (run.timedOut) {
          fail('等待 Codex 主 Agent 响应超时（' + Math.round(this.timeoutMs / 1000) + ' 秒）', { uncertain: true, sessionId: this.sessionId || null })
          return
        }
        const details = [run.failure, summarizeStderr(stderr)].filter(Boolean).join('；')
        if (code !== 0 || run.failure) {
          fail('Codex 主 Agent 执行失败（code=' + code + ', signal=' + (signal || 'none') + '）' + (details ? '：' + details.slice(-900) : ''))
          return
        }
        if (!run.messages.length) {
          fail('Codex 主 Agent 已完成但没有返回文本结果' + (details ? '：' + details.slice(-500) : ''))
          return
        }
        const final = [...run.messages].reverse().find(message => message.phase === 'final_answer') || run.messages[run.messages.length - 1]
        finish(null, {
          stopReason: 'end_turn',
          sessionId: this.sessionId || null,
          text: final.text.trim(),
          usage: run.usage || null,
        })
      })
      try { child.stdin.end(prompt) } catch (error) { fail('无法向 Codex 发送消息：' + errorMessage(error)) }
    })
  }

  async sendMessage(text, attachments = []) {
    const files = Array.isArray(attachments) ? attachments : []
    const value = String(text || '').trim() || (files.length ? '请查看附件。' : '')
    if (!value) throw new Error('消息不能为空')
    if (this.busy) throw new Error('主 Agent 正在处理上一条消息')
    await this.start()
    if (this.busy) throw new Error('主 Agent 正在处理上一条消息')
    this.busy = true
    this.emit({ type: 'status', running: true, busy: true, sessionId: this.sessionId })
    const run = {
      stopRequested: false,
      timedOut: false,
      failure: null,
      usage: null,
      messages: [],
      assistantMessages: 0,
      agentItems: new Set(),
      child: null,
      done: null,
      resolveDone: null,
    }
    run.done = new Promise(resolve => { run.resolveDone = resolve })
    this.currentRun = run
    try {
      return await this.runTurn(this.buildPrompt(value, files), run, files)
    } finally {
      if (this.currentRun === run) this.currentRun = null
      if (this.child === run.child) this.child = null
      this.busy = false
      if (!run.stopRequested) this.emit({ type: 'status', running: this.running, busy: false, sessionId: this.sessionId })
    }
  }

  async stop() {
    this.running = false
    const run = this.currentRun
    if (run) {
      run.stopRequested = true
      if (run.child) { try { run.child.kill() } catch {} }
      if (run.done) {
        let timer = null
        await Promise.race([
          run.done,
          new Promise(resolve => { timer = setTimeout(resolve, STOP_WAIT_MS); if (typeof timer.unref === 'function') timer.unref() }),
        ])
        if (timer) clearTimeout(timer)
      }
    }
    this.busy = false
    this.emit({ type: 'status', running: false, busy: false, sessionId: this.sessionId, stopped: true })
  }
}

module.exports = { CodexMainSession }
