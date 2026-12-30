'use strict'

// One-shot Codex worker adapter. AgentHub starts the official Codex CLI in
// the current project with a workspace-write sandbox. The CLI remains the
// execution surface; AgentHub only sends a task and reads its final answer.

const { spawn } = require('node:child_process')
const { findCodexExecutable } = require('./codex-quota.cjs')

function parseJsonLines(buffer, onMessage) {
  const lines = String(buffer || '').split(/\r?\n/)
  for (const line of lines) {
    const text = line.trim()
    if (!text) continue
    try { onMessage(JSON.parse(text)) } catch {}
  }
}

function readCodexEvents(raw) {
  const messages = []
  let sessionId = null
  let usage = null
  let failure = null
  for (const line of String(raw || '').split(/\r?\n/)) {
    const text = line.trim()
    if (!text) continue
    let event
    try { event = JSON.parse(text) } catch { continue }
    if (!event || typeof event !== 'object') continue
    if (event.type === 'thread.started' && event.thread_id) sessionId = String(event.thread_id)
    if (event.type === 'turn.completed') usage = event.usage || usage
    if (event.type === 'error' && event.message) failure = String(event.message)
    if (event.type === 'turn.failed') failure = String((event.error && event.error.message) || event.message || 'Codex turn failed')
    if (event.type === 'item.completed' && event.item && event.item.type === 'agent_message') {
      const value = String(event.item.text || '').trim()
      if (value) messages.push({ text: value, phase: String(event.item.phase || '') })
    }
  }
  const final = [...messages].reverse().find(message => message.phase === 'final_answer') || messages[messages.length - 1] || null
  return { text: final ? final.text : '', messages, sessionId, usage, failure }
}

function runCodexTask(options = {}) {
  return new Promise((resolve, reject) => {
    const text = String(options.text || '').trim()
    if (!text) { reject(new Error('text 不能为空')); return }
    const cwd = options.cwd ? String(options.cwd) : process.cwd()
    const exe = options.exe || findCodexExecutable()
    if (!exe) { reject(new Error('找不到 Codex CLI（codex.exe）')); return }
    const timeoutMs = Math.max(10000, Math.min(900000, Number(options.timeoutMs) || 600000))
    const spawnImpl = options.spawnImpl || spawn
    const args = [
      'exec', '--skip-git-repo-check', '--json', '--color', 'never',
      '-C', cwd, '--sandbox', String(options.sandbox || 'workspace-write'),
      '--config', 'approval_policy="never"',
      ...(options.modelSelection && options.modelSelection.model ? ['--model', String(options.modelSelection.model)] : []),
      ...(options.modelSelection && options.modelSelection.effort ? ['--effort', String(options.modelSelection.effort)] : []),
    ]
    const env = { ...process.env, ...(options.env || {}) }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.ELECTRON_NO_ATTACH_CONSOLE
    let child
    try { child = spawnImpl(exe, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true }) }
    catch (error) { reject(error); return }
    if (typeof options.onDispatched === 'function') { try { options.onDispatched({ sessionId: null }) } catch {} }
    const startedAt = Date.now()
    let stdout = ''
    let stderr = ''
    let settled = false
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      try { child.kill() } catch {}
    }, timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    function finish(error, value) {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) reject(error); else resolve(value)
    }
    let runningReported = false
    child.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8')
      if (!runningReported && /"type"\s*:\s*"(?:thread\.started|turn\.started|item\.started|item\.completed)"/.test(stdout)) {
        runningReported = true
        if (typeof options.onRunning === 'function') { try { options.onRunning({ sessionId: null }) } catch {} }
      }
    })
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); if (stderr.length > 12000) stderr = stderr.slice(-12000) })
    child.on('error', error => finish(error))
    child.on('close', (code, signal) => {
      if (settled) return
      const parsed = readCodexEvents(stdout)
      if (timedOut) {
        const error = new Error('等待 Codex 响应超时（' + Math.round(timeoutMs / 1000) + ' 秒）')
        error.uncertain = true
        error.sessionId = parsed.sessionId
        finish(error)
        return
      }
      if (code !== 0) {
        const details = [parsed.failure, stderr.trim().split(/\r?\n/).slice(-3).join(' ')].filter(Boolean).join('；')
        finish(new Error('Codex 执行失败（code=' + code + ', signal=' + signal + '）' + (details ? '：' + details.slice(-600) : '')))
        return
      }
      if (!parsed.text) { finish(new Error('Codex 已完成但没有返回文本结果' + (stderr.trim() ? '：' + stderr.trim().slice(-300) : ''))); return }
      finish(null, {
        text: parsed.text,
        sessionId: parsed.sessionId,
        usage: parsed.usage,
        durationMs: Date.now() - startedAt,
      })
    })
    try { child.stdin.end(text) } catch (error) { finish(error) }
  })
}

module.exports = { runCodexTask, readCodexEvents, parseJsonLines }
