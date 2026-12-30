'use strict'

// ACP v1 stdio client for the Electron main process. Startup mirrors
// research/live-session/tools/dsh-acp-harness.mjs so a local DSH desktop
// installation can be driven without a terminal.

const { EventEmitter } = require('node:events')
const { spawn: spawnProcess } = require('node:child_process')
const { StringDecoder } = require('node:string_decoder')
const path = require('node:path')
const os = require('node:os')

const DEFAULT_EXE = 'DeepSeek Harness.exe'
const DEFAULT_DSH_HOME = path.join(os.homedir(), '.dsh')

const INITIALIZE_PARAMS = {
  protocolVersion: 1,
  clientCapabilities: {
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  },
  clientInfo: { name: 'agenthub-console-research-acp', version: '0.1.0' },
}

function chunkToText(chunk) {
  if (typeof chunk === 'string') return chunk
  if (Buffer.isBuffer(chunk)) return chunk.toString('utf8')
  if (chunk instanceof Uint8Array) return Buffer.from(chunk).toString('utf8')
  return String(chunk)
}

function contentText(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.map(contentText).join('')
  if (!content || typeof content !== 'object') return ''
  return typeof content.text === 'string' ? content.text : ''
}

function permissionOptionId(decision) {
  if (typeof decision === 'string') return decision || null
  if (!decision || typeof decision !== 'object') return null
  if (typeof decision.optionId === 'string' || typeof decision.optionId === 'number') {
    const optionId = String(decision.optionId)
    if (optionId) return optionId
  }
  const outcome = decision.outcome
  if (!outcome || typeof outcome !== 'object') return null
  if (outcome.outcome === 'cancelled') return null
  if (typeof outcome.optionId === 'string' || typeof outcome.optionId === 'number') {
    const optionId = String(outcome.optionId)
    if (optionId) return optionId
  }
  return null
}

function normalizeTimeout(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  return fallback
}

function stateFailure(message, code) {
  const error = new Error(message)
  error.code = code
  return error
}

function rpcFailure(method, rpcError) {
  const detail = typeof rpcError === 'string'
    ? rpcError
    : rpcError && typeof rpcError.message === 'string'
      ? rpcError.message
      : JSON.stringify(rpcError)
  const error = new Error('DSH ACP ' + method + ' failed: ' + detail)
  error.rpcError = rpcError
  if (rpcError && typeof rpcError === 'object' && rpcError.code !== undefined) error.code = rpcError.code
  return error
}

function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || !value) throw new TypeError(name + ' must be a non-empty string')
  return value
}

class DshAcpClient extends EventEmitter {
  constructor(options = {}) {
    super()
    const settings = options && typeof options === 'object' ? options : {}
    this.options = settings
    this.env = { ...(settings.env || {}) }
    const root = process.env.DSH_DESKTOP_ROOT
    this.exe = settings.exe || process.env.DSH_EXE || process.env.AGENTHUB_DSH_EXE || (root ? path.join(root, 'DeepSeek Harness.exe') : DEFAULT_EXE)
    const installPath = path.dirname(this.exe)
    this.cli = settings.cli || process.env.DSH_CLI || path.join(installPath, 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js')
    this.neutralCwd = settings.neutralCwd || process.env.DSH_NEUTRAL_CWD || path.join(installPath, 'resources/runtime/cli')
    this.dshHome = settings.dshHome || this.env.DSH_HOME || process.env.DSH_HOME || DEFAULT_DSH_HOME
    this.acpPatch = settings.acpPatch !== undefined ? settings.acpPatch : (process.env.DSH_ACP_PATCH || '')
    this.spawnImpl = typeof settings.spawnImpl === 'function' ? settings.spawnImpl : spawnProcess
    this.onPermissionRequest = settings.onPermissionRequest
    this.requestTimeoutMs = normalizeTimeout(settings.requestTimeoutMs, 180000)
    this.promptTimeoutMs = normalizeTimeout(settings.promptTimeoutMs, 300000)
    this.closeTimeoutMs = normalizeTimeout(settings.closeTimeoutMs, 3000)
    this._child = null
    this._nextId = 1
    this._pending = new Map()
    this._decoder = new StringDecoder('utf8')
    this._buffer = ''
    this._closed = false
    this._exited = false
    this._closePromise = null
  }

  get child() {
    return this._child
  }

  get closed() {
    return this._closed
  }

  start() {
    if (this._child) {
      if (this._exited) throw new Error('DSH ACP process has exited; create a new client')
      return this
    }
    if (this._closed) throw new Error('DSH ACP client has been closed')
    const args = ['--expose-internals', this.cli, '--profile', 'acp']
    if (this.acpPatch) args.push('--patch', this.acpPatch)
    const env = {
      ...process.env,
      ...this.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_HOME: this.dshHome,
    }
    const child = this.spawnImpl(this.exe, args, {
      cwd: this.neutralCwd,
      windowsHide: true,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    if (!child || typeof child.on !== 'function') {
      throw new TypeError('spawnImpl must return a ChildProcess-like object')
    }
    this._child = child
    this._closed = false
    this._exited = false
    this._buffer = ''
    this._attach(child)
    return this
  }

  async initialize() {
    return this._request('initialize', INITIALIZE_PARAMS)
  }

  async newSession({ cwd, mcpServers } = {}) {
    requireNonEmptyString(cwd, 'cwd')
    if (mcpServers !== undefined && !Array.isArray(mcpServers)) {
      throw new TypeError('mcpServers must be an array')
    }
    // Pass the ACP stdio MCP server objects through unchanged:
    // { name, command, args, env: [{ name, value }] }.
    return this._request('session/new', { cwd, mcpServers: mcpServers === undefined ? [] : mcpServers })
  }

  async resumeSession({ sessionId, cwd, mcpServers } = {}) {
    requireNonEmptyString(sessionId, 'sessionId')
    requireNonEmptyString(cwd, 'cwd')
    if (mcpServers !== undefined && !Array.isArray(mcpServers)) {
      throw new TypeError('mcpServers must be an array')
    }
    return this._request('session/resume', {
      sessionId,
      cwd,
      mcpServers: mcpServers === undefined ? [] : mcpServers,
    })
  }

  async prompt({ sessionId, text, blocks, timeoutMs } = {}) {
    requireNonEmptyString(sessionId, 'sessionId')
    const timeout = normalizeTimeout(timeoutMs, this.promptTimeoutMs)
    const prompt = Array.isArray(blocks)
      ? blocks
      : [{ type: 'text', text: text === undefined || text === null ? '' : String(text) }]
    return this._request(
      'session/prompt',
      { sessionId, prompt },
      timeout,
    )
  }

  /** Change one advertised ACP config option (model or reasoning effort). */
  async setConfigOption({ sessionId, configId, value, timeoutMs } = {}) {
    requireNonEmptyString(sessionId, 'sessionId')
    requireNonEmptyString(configId, 'configId')
    if (typeof value !== 'string') throw new TypeError('config value must be a string')
    return this._request(
      'session/set_config_option',
      { sessionId, configId, value },
      normalizeTimeout(timeoutMs, this.requestTimeoutMs),
    )
  }

  async cancel(sessionId) {
    requireNonEmptyString(sessionId, 'sessionId')
    if (this._closed) throw stateFailure('DSH ACP client is closed', 'ACP_CLOSED')
    if (!this._child || this._exited) throw stateFailure('DSH ACP client is not started', 'ACP_NOT_STARTED')
    // ACP defines session/cancel as a notification, not a request.
    if (!this._send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })) {
      throw stateFailure('DSH ACP stdin is unavailable', 'ACP_STDIN_UNAVAILABLE')
    }
  }

  async closeSession(sessionId, timeoutMs) {
    requireNonEmptyString(sessionId, 'sessionId')
    return this._request('session/close', { sessionId }, timeoutMs)
  }

  close() {
    if (this._closePromise) return this._closePromise
    this._closed = true
    this._rejectPending('DSH ACP client closed', 'ACP_CLIENT_CLOSED')
    const child = this._child
    if (!child || this._exited) {
      this._closePromise = Promise.resolve()
      return this._closePromise
    }
    this._closePromise = new Promise((resolve) => {
      let finished = false
      let timer = null
      const onExit = () => finish()
      const finish = () => {
        if (finished) return
        finished = true
        if (timer) clearTimeout(timer)
        if (typeof child.removeListener === 'function') child.removeListener('exit', onExit)
        resolve()
      }
      if (typeof child.once === 'function') child.once('exit', onExit)
      timer = setTimeout(() => {
        try {
          if (typeof child.kill === 'function') child.kill()
        } catch {}
        finish()
      }, this.closeTimeoutMs > 0 ? this.closeTimeoutMs : 3000)
      if (typeof timer.unref === 'function') timer.unref()
      try {
        if (child.stdin && typeof child.stdin.end === 'function') child.stdin.end()
      } catch {}
    })
    return this._closePromise
  }

  _attach(child) {
    if (child.stdout && typeof child.stdout.on === 'function') {
      child.stdout.on('data', (chunk) => this._handleStdout(chunk))
    }
    if (child.stderr && typeof child.stderr.on === 'function') {
      child.stderr.on('data', (chunk) => this.emit('stderr', chunkToText(chunk)))
    }
    child.on('error', (error) => {
      this._rejectPending('DSH ACP process error: ' + error.message, 'ACP_PROCESS_ERROR')
      this._emitError(error)
    })
    child.on('exit', (code, signal) => this._handleExit(code, signal))
    if (child.stdin && typeof child.stdin.on === 'function') {
      child.stdin.on('error', (error) => {
        this._rejectPending('DSH ACP stdin error: ' + error.message, 'ACP_STDIN_ERROR')
        this._emitError(error)
      })
    }
  }

  _handleStdout(chunk) {
    this._buffer += typeof chunk === 'string' ? chunk : this._decoder.write(chunk)
    let index
    while ((index = this._buffer.indexOf('\n')) >= 0) {
      const line = this._buffer.slice(0, index)
      this._buffer = this._buffer.slice(index + 1)
      if (!line.trim()) continue
      let message
      try {
        message = JSON.parse(line)
      } catch (error) {
        this.emit('protocol-error', { line, error })
        continue
      }
      try {
        this._handleMessage(message)
      } catch (error) {
        this._emitError(error)
      }
    }
  }

  _handleMessage(message) {
    if (!message || typeof message !== 'object') return
    const hasId = message.id !== undefined && message.id !== null
    if (hasId && (message.method === undefined || message.method === null)) {
      this._handleResponse(message)
      return
    }
    if (typeof message.method !== 'string') return
    if (hasId) {
      void this._handleServerRequest(message)
      return
    }
    this.emit('notification', message)
    if (message.method === 'session/update') {
      const params = message.params && typeof message.params === 'object' ? message.params : {}
      const update = params.update && typeof params.update === 'object' ? params.update : {}
      const text = contentText(update.content) || (typeof update.text === 'string' ? update.text : '')
      this.emit('update', {
        ...update,
        sessionId: params.sessionId === undefined ? null : params.sessionId,
        sessionUpdate: update.sessionUpdate === undefined ? null : update.sessionUpdate,
        text,
        update,
        params,
        raw: params,
      })
    }
  }

  _handleResponse(message) {
    const pending = this._pending.get(message.id)
    if (!pending) return
    this._pending.delete(message.id)
    if (pending.timer) clearTimeout(pending.timer)
    if (message.error !== undefined && message.error !== null) {
      pending.reject(rpcFailure(pending.method, message.error))
      return
    }
    pending.resolve(message.result)
  }

  async _handleServerRequest(message) {
    if (message.method === 'session/request_permission') {
      let optionId = null
      if (typeof this.onPermissionRequest === 'function') {
        try {
          optionId = permissionOptionId(await this.onPermissionRequest(message.params))
        } catch (error) {
          this._emitError(error)
        }
      }
      const result = optionId
        ? { outcome: { outcome: 'selected', optionId } }
        : { outcome: { outcome: 'cancelled' } }
      this._respond(message.id, result)
      return
    }
    this._respondError(message.id, -32601, 'Method not found: ' + message.method)
  }

  _request(method, params, timeoutMs = this.requestTimeoutMs) {
    if (this._closed) return Promise.reject(stateFailure('DSH ACP client is closed', 'ACP_CLOSED'))
    if (!this._child || this._exited) {
      return Promise.reject(stateFailure('DSH ACP client is not started', 'ACP_NOT_STARTED'))
    }
    const id = this._nextId++
    const timeout = normalizeTimeout(timeoutMs, 0)
    return new Promise((resolve, reject) => {
      const entry = { id, method, resolve, reject, timer: null }
      this._pending.set(id, entry)
      if (!this._send({ jsonrpc: '2.0', id, method, params })) {
        this._pending.delete(id)
        reject(stateFailure('DSH ACP stdin is unavailable', 'ACP_STDIN_UNAVAILABLE'))
        return
      }
      if (timeout > 0) {
        entry.timer = setTimeout(() => {
          if (!this._pending.has(id)) return
          this._pending.delete(id)
          const error = new Error('DSH ACP timed out waiting for ' + method + ' after ' + timeout + 'ms')
          error.code = 'ACP_TIMEOUT'
          reject(error)
        }, timeout)
        if (typeof entry.timer.unref === 'function') entry.timer.unref()
      }
    })
  }

  _send(message) {
    if (this._closed || this._exited) return false
    const child = this._child
    if (!child || !child.stdin || typeof child.stdin.write !== 'function') return false
    try {
      child.stdin.write(JSON.stringify(message) + '\n')
      return true
    } catch {
      return false
    }
  }

  _respond(id, result) {
    return this._send({ jsonrpc: '2.0', id, result })
  }

  _respondError(id, code, message) {
    return this._send({ jsonrpc: '2.0', id, error: { code, message } })
  }

  _rejectPending(message, code) {
    if (!this._pending.size) return
    const entries = [...this._pending.values()]
    this._pending.clear()
    for (const entry of entries) {
      if (entry.timer) clearTimeout(entry.timer)
      entry.reject(stateFailure(
        message + ' while waiting for ' + entry.method + ' (id=' + entry.id + ')',
        code,
      ))
    }
  }

  _handleExit(code, signal) {
    if (this._exited) return
    this._exited = true
    this._closed = true
    this._rejectPending(
      'DSH ACP process exited (code=' + code + ', signal=' + signal + ')',
      'ACP_PROCESS_EXITED',
    )
    this.emit('exit', { code, signal })
  }

  _emitError(error) {
    if (this.listenerCount('error') > 0) this.emit('error', error)
  }
}

module.exports = DshAcpClient
module.exports.DshAcpClient = DshAcpClient
