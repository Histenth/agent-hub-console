'use strict'

// Codex CLI as a WorkerAdapter. The CLI's own JSONL stream is the native
// progress source: thread.started binds the native thread, item/tool events
// show real work, token_count is UI/progress, and only turn.failed/error
// evidence or a failed process exit can produce a failed terminal event.
// There is deliberately no elapsed-time failure in this adapter.

const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { findCodexExecutable } = require('./codex-quota.cjs')

const MAX_STDERR = 12000
function clean(value) { return String(value ?? '').trim() }
function nowIso() { return new Date().toISOString() }

// Restart recovery: the official CLI writes one rollout per native thread.
// Only a rollout filename containing the exact dispatch thread_id is opened;
// other user sessions are never read. task_complete is native final evidence.
function findCodexRolloutFile(threadId, options = {}) {
  const id = clean(threadId)
  if (!id) return null
  const home = clean(options.codexHome) || clean(process.env.CODEX_HOME) || path.join(os.homedir(), '.codex')
  const suffix = '-' + id + '.jsonl'
  const roots = [path.join(home, 'sessions'), path.join(home, 'archived_sessions')]
  const visit = (directory, depth) => {
    if (depth > 6) return null
    let entries
    try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch { return null }
    for (const entry of entries) {
      const full = path.join(directory, entry.name)
      if (entry.isFile() && entry.name.endsWith(suffix)) return full
      if (entry.isDirectory()) {
        const found = visit(full, depth + 1)
        if (found) return found
      }
    }
    return null
  }
  for (const root of roots) { const found = visit(root, 0); if (found) return found }
  return null
}

function readRolloutCompletion(file) {
  if (!file) return null
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch { return null }
  const lines = text.split(/\r?\n/)
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim()
    if (!line) continue
    let record
    try { record = JSON.parse(line) } catch { continue }
    const payload = record && record.payload
    if (record && record.type === 'event_msg' && payload && payload.type === 'task_complete') {
      return { text: String(payload.last_agent_message || ''), completedAt: payload.completed_at || record.timestamp || null, turnId: payload.turn_id || null }
    }
  }
  return null
}

function pickFinalMessage(session) {
  if (session.finalAnswer) return session.finalAnswer
  if (!session.lastAgentMessage) return null
  if (session.lastAgentMessage.phase === 'commentary') return null
  return session.lastAgentMessage
}

class CodexCliAdapter {
  constructor(options = {}) {
    this.id = 'codex'
    this.capabilities = { localFiles: true, executionUnit: { mode: 'single', internalActivityVisible: false, internalBudgetCovered: true, internalCancelCovered: true } }
    this.exe = options.exe || null
    this.spawnImpl = options.spawnImpl || spawn
    this.env = options.env && typeof options.env === 'object' ? { ...options.env } : {}
    this.codexHome = options.codexHome || null
    this.sessions = new Map()
  }

  find(dispatchId, nativeSessionId) {
    const key = clean(dispatchId)
    if (key && this.sessions.has(key)) return this.sessions.get(key)
    const native = clean(nativeSessionId)
    if (native) return [...this.sessions.values()].find(session => session.threadId === native) || null
    return null
  }

  createSession(input, child, cwd) {
    return {
      dispatchId: clean(input.dispatchId), conversationId: clean(input.conversationId), goalId: input.goalId || null,
      taskId: input.taskId || null, workOrderId: input.workOrderId || null,
      workOrderVersion: input.workOrderVersion === undefined ? null : input.workOrderVersion, stepId: input.stepId || null,
      cwd, child, threadId: null, state: 'queued', terminal: false, closed: false,
      events: [], rawSequence: 0, stdoutBuffer: '', stderr: '',
      activeTools: new Set(), lastAgentMessage: null, finalAnswer: null,
      cancelRequested: false, resolveStarted: null, rejectStarted: null, started: false,
    }
  }

  emit(session, type, payload, evidence, explicitId) {
    if (!session.threadId) return null
    const event = {
      nativeEventId: explicitId || ('codex:' + session.dispatchId + ':' + (++session.rawSequence)),
      nativeSessionId: session.threadId,
      type, at: nowIso(), payload: payload === undefined ? null : payload,
      ...(evidence === undefined ? {} : { evidence }),
    }
    session.events.push(event)
    return event
  }

  settleStart(session, error, threadId) {
    if (session.started) return
    session.started = true
    const resolve = session.resolveStarted, reject = session.rejectStarted
    session.resolveStarted = null; session.rejectStarted = null
    if (error) { if (reject) reject(error); return }
    if (resolve) resolve(threadId || session.threadId)
  }

  handleLine(session, line) {
    const text = clean(line)
    if (!text) return
    let raw
    try { raw = JSON.parse(text) } catch { return }
    if (!raw || typeof raw !== 'object') return
    if (raw.type === 'thread.started' && raw.thread_id) {
      if (session.threadId) return
      session.threadId = String(raw.thread_id)
      this.emit(session, 'accepted', { threadId: session.threadId }, { source: 'codex.cli.thread.started' }, 'codex:thread.started:' + session.threadId)
      if (!session.terminal) session.state = 'accepted'
      this.settleStart(session, null, session.threadId)
      return
    }
    if (!session.threadId || session.terminal) return
    const seq = ++session.rawSequence
    if (raw.type === 'turn.started') {
      session.state = session.activeTools.size ? 'tool_running' : 'generating'
      this.emit(session, 'progress', { kind: 'turn.started' }, undefined, 'codex:turn.started:' + seq)
      return
    }
    if (raw.type === 'item.started' || raw.type === 'item.completed') {
      const item = raw.item && typeof raw.item === 'object' ? raw.item : {}
      const itemType = clean(item.type) || 'unknown'
      const itemId = clean(item.id) || ('item-' + seq)
      const phase = clean(item.phase)
      const isTool = itemType !== 'agent_message' && itemType !== 'reasoning'
      if (raw.type === 'item.started') {
        if (isTool) session.activeTools.add(itemId)
        if (!session.terminal) session.state = session.activeTools.size ? 'tool_running' : 'generating'
        const kind = isTool ? 'tool_started' : (itemType === 'reasoning' ? 'reasoning.started' : 'agent_message.started')
        this.emit(session, isTool ? 'tool_started' : 'progress', { kind, itemType, itemId, tool: clean(item.name || item.tool || '') || null }, undefined, 'codex:item.started:' + itemId + ':' + seq)
        return
      }
      if (isTool) session.activeTools.delete(itemId)
      if (itemType === 'agent_message') {
        const message = { text: String(item.text || ''), phase: phase || (item.phase ? String(item.phase) : ''), itemId }
        session.lastAgentMessage = message
        if (phase === 'final_answer') session.finalAnswer = message
        if (!session.terminal) session.state = session.activeTools.size ? 'tool_running' : 'generating'
        this.emit(session, 'progress', { kind: 'agent_message', phase: message.phase, itemId, text: message.text }, undefined, 'codex:agent_message:' + itemId + ':' + seq)
        return
      }
      if (!session.terminal) session.state = session.activeTools.size ? 'tool_running' : 'generating'
      this.emit(session, isTool ? 'tool_completed' : 'progress', { kind: isTool ? 'tool_completed' : 'reasoning.completed', itemType, itemId, tool: clean(item.name || item.tool || '') || null }, undefined, 'codex:item.completed:' + itemId + ':' + seq)
      return
    }
    if (raw.type === 'token_count') {
      this.emit(session, 'progress', { kind: 'token_count', info: raw.info || null, usage: raw.usage || null }, undefined, 'codex:token_count:' + seq)
      return
    }
    if (raw.type === 'turn.completed') {
      session.activeTools.clear()
      const message = pickFinalMessage(session)
      if (message && String(message.text || '').trim()) {
        this.emit(session, 'final', { text: message.text, phase: message.phase || '', usage: raw.usage || null }, { source: 'codex.cli.turn.completed' }, 'codex:turn.completed:' + seq)
        session.terminal = true; session.state = 'completed'
      } else {
        this.emit(session, 'failed', { message: 'Codex 已完成但没有返回文本结果' }, { source: 'codex.cli.turn.completed', usage: raw.usage || null }, 'codex:turn.completed:empty:' + seq)
        session.terminal = true; session.state = 'failed'
      }
      return
    }
    if (raw.type === 'turn.failed') {
      const message = clean(raw.error && raw.error.message) || clean(raw.message) || 'Codex turn failed'
      this.emit(session, 'failed', { message }, { source: 'codex.cli.turn.failed', error: raw.error || null }, 'codex:turn.failed:' + seq)
      session.terminal = true; session.state = 'failed'
      return
    }
    if (raw.type === 'error') {
      this.emit(session, 'progress', { kind: 'error', message: clean(raw.message) || 'Codex error' }, undefined, 'codex:error:' + seq)
      return
    }
    this.emit(session, 'progress', { kind: 'unknown', rawType: clean(raw.type) || null }, undefined, 'codex:raw:' + seq)
  }

  attach(session, child) {
    child.stdout.on('data', chunk => {
      session.stdoutBuffer += chunk.toString('utf8')
      let index
      while ((index = session.stdoutBuffer.indexOf('\n')) >= 0) {
        const line = session.stdoutBuffer.slice(0, index)
        session.stdoutBuffer = session.stdoutBuffer.slice(index + 1)
        this.handleLine(session, line)
      }
    })
    child.stderr.on('data', chunk => {
      session.stderr += chunk.toString('utf8')
      if (session.stderr.length > MAX_STDERR) session.stderr = session.stderr.slice(-MAX_STDERR)
    })
    child.on('error', error => {
      if (!session.threadId) {
        this.settleStart(session, error)
        if (this.sessions.get(session.dispatchId) === session) this.sessions.delete(session.dispatchId)
      }
    })
    child.on('close', (code, signal) => this.handleClose(session, code, signal))
  }

  handleClose(session, code, signal) {
    session.closed = true
    if (!session.threadId) {
      const detail = session.stderr.trim().split(/\r?\n/).slice(-3).join(' ')
      const error = new Error('Codex CLI 在原生会话确认前退出（code=' + code + ', signal=' + signal + '）' + (detail ? '：' + detail : ''))
      this.settleStart(session, error)
      if (this.sessions.get(session.dispatchId) === session) this.sessions.delete(session.dispatchId)
      return
    }
    if (session.terminal) return
    session.activeTools.clear()
    if (session.cancelRequested) {
      this.emit(session, 'cancelled', { reason: 'host-requested' }, { source: 'host.cancel', code, signal }, 'codex:process.cancelled:' + session.threadId)
      session.terminal = true; session.state = 'cancelled'
      return
    }
    if (code !== 0 || signal) {
      const detail = session.stderr.trim().split(/\r?\n/).slice(-3).join(' ')
      this.emit(session, 'failed', { message: 'Codex 执行失败（code=' + code + ', signal=' + signal + '）' + (detail ? '：' + detail : '') }, { source: 'codex.cli.process', code, signal, stderr: session.stderr.trim().slice(-1200) }, 'codex:process.failed:' + session.threadId)
      session.terminal = true; session.state = 'failed'
      return
    }
    const message = pickFinalMessage(session)
    if (message && String(message.text || '').trim()) {
      this.emit(session, 'final', { text: message.text, phase: message.phase || '' }, { source: 'codex.cli.process', code, signal }, 'codex:process.completed:' + session.threadId)
      session.terminal = true; session.state = 'completed'
    } else {
      this.emit(session, 'failed', { message: 'Codex 已完成但没有返回文本结果' }, { source: 'codex.cli.process', code, signal, stderr: session.stderr.trim().slice(-1200) }, 'codex:process.empty:' + session.threadId)
      session.terminal = true; session.state = 'failed'
    }
  }

  async send(input = {}) {
    const dispatchId = clean(input.dispatchId)
    const text = clean(input.text)
    if (!dispatchId) throw new Error('CodexCliAdapter 需要 dispatchId')
    if (!text) throw new Error('CodexCliAdapter 的 text 不能为空')
    if (this.sessions.has(dispatchId)) throw new Error('该 dispatchId 已经有 Codex 会话：' + dispatchId)
    const exe = clean(input.exe) || this.exe || findCodexExecutable()
    if (!exe) throw new Error('找不到 Codex CLI（codex.exe）')
    const cwd = clean(input.cwd || input.projectRoot) || process.cwd()
    const args = [
      'exec', '--skip-git-repo-check', '--json', '--color', 'never',
      '-C', cwd, '--sandbox', String(input.sandbox || 'workspace-write'),
      '--config', 'approval_policy="never"',
      ...(input.modelSelection && input.modelSelection.model ? ['--model', String(input.modelSelection.model)] : []),
      ...(input.modelSelection && input.modelSelection.effort ? ['--effort', String(input.modelSelection.effort)] : []),
    ]
    const env = { ...process.env, ...this.env, ...(input.env || {}) }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_NO_ATTACH_CONSOLE
    const child = this.spawnImpl(exe, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    if (!child || !child.stdout || !child.stderr || !child.stdin || typeof child.on !== 'function') throw new Error('CodexCliAdapter 的 spawnImpl 未返回可用子进程')
    const session = this.createSession(input, child, cwd)
    this.sessions.set(dispatchId, session)
    this.attach(session, child)
    const started = new Promise((resolve, reject) => { session.resolveStarted = resolve; session.rejectStarted = reject })
    try { child.stdin.end(text) } catch (error) { this.settleStart(session, error) }
    try {
      const threadId = await started
      return { accepted: true, nativeSessionId: threadId, state: 'accepted' }
    } catch (error) {
      if (this.sessions.get(dispatchId) === session) this.sessions.delete(dispatchId)
      throw error
    }
  }

  async observe(input = {}) {
    const session = this.find(input.dispatchId, input.nativeSessionId)
    if (!session) throw new Error('找不到 Codex 会话：' + (input.dispatchId || input.nativeSessionId || ''))
    if (session.recovered) {
      const completion = readRolloutCompletion(session.rolloutPath)
      if (completion && String(completion.text || '').trim()) {
        const event = { nativeEventId: 'codex:rollout.task_complete:' + session.threadId, nativeSessionId: session.threadId, type: 'final', at: completion.completedAt || nowIso(), payload: { text: completion.text, phase: 'final_answer' }, evidence: { source: 'codex.rollout.task_complete', rolloutFile: path.basename(session.rolloutPath), turnId: completion.turnId || null } }
        session.terminal = true
        session.state = 'completed'
        return { nativeSessionId: session.threadId, state: 'completed', terminal: true, events: [event] }
      }
      // No task_complete yet. Absence of a new tool event is not a failure; the
      // host keeps observing the same thread and never re-sends it.
      return { nativeSessionId: session.threadId, state: session.state === 'accepted' ? 'accepted' : 'generating', terminal: false, events: [] }
    }
    const events = session.events.splice(0)
    return { nativeSessionId: session.threadId, state: session.state, terminal: session.terminal, events }
  }

  exportState(dispatchId) {
    const session = this.sessions.get(clean(dispatchId))
    if (!session || !session.threadId) return null
    return { threadId: session.threadId, rolloutPath: session.rolloutPath || null }
  }

  // Reattach to an in-flight Codex CLI thread without spawning a new turn.
  // The host recovery file identifies the dispatch; the adapter only finds the
  // rollout for that exact thread_id and reads its native task_complete result.
  restore(snapshot = {}) {
    const dispatchId = clean(snapshot.dispatchId)
    const threadId = clean(snapshot.nativeSessionId)
    if (!dispatchId || !threadId) return { supported: false, reason: '缺少 dispatchId 或原生 thread_id' }
    const recorded = snapshot.adapterState && clean(snapshot.adapterState.threadId)
    if (recorded && recorded !== threadId) return { supported: false, reason: '恢复材料的 thread_id 与派发不一致' }
    const rolloutPath = findCodexRolloutFile(threadId, { codexHome: this.codexHome })
    if (!rolloutPath) return { supported: false, reason: '找不到该 thread_id 的 Codex rollout，无法续读' }
    const state = clean(snapshot.state) || 'generating'
    this.sessions.set(dispatchId, {
      dispatchId, conversationId: clean(snapshot.conversationId), goalId: snapshot.goalId || null,
      taskId: snapshot.taskId || null, workOrderId: snapshot.workOrderId || null, stepId: snapshot.stepId || null,
      child: null, threadId, state: state === 'queued' ? 'accepted' : state, terminal: false, closed: false,
      events: [], rawSequence: 0, stdoutBuffer: '', stderr: '', activeTools: new Set(), lastAgentMessage: null, finalAnswer: null,
      cancelRequested: false, started: true, recovered: true, rolloutPath,
    })
    return { supported: true, nativeSessionId: threadId, rolloutPath }
  }

  async cancel(input = {}) {
    const session = this.find(input.dispatchId, input.nativeSessionId)
    if (!session) throw new Error('找不到 Codex 会话：' + (input.dispatchId || input.nativeSessionId || ''))
    if (session.terminal) return { ok: true, alreadyTerminal: true, nativeSessionId: session.threadId }
    session.cancelRequested = true
    try { session.child.kill() } catch { }
    return { ok: true, cancelRequested: true, nativeSessionId: session.threadId }
  }
}

module.exports = { CodexCliAdapter, findCodexRolloutFile, readRolloutCompletion }
