'use strict'

// Read-only Codex model catalog for the per-conversation model / effort picker.

const { spawn } = require('node:child_process')
const { findCodexExecutable } = require('./codex-quota.cjs')

let cache = null

function effortDisplayName(id) {
  return ({ low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high', max: 'Max', ultra: 'Ultra', persistent: 'Persistent' })[id] || id
}

function listCodexModels(options = {}) {
  const exe = options.exe || findCodexExecutable()
  if (!exe) return Promise.reject(new Error('找不到 Codex CLI（codex.exe）。请确认 Codex 已安装并已登录。'))
  const now = Date.now()
  if (!options.refresh && cache && now - cache.at < 60000) return Promise.resolve(cache.value)
  const timeoutMs = Math.max(4000, Math.min(60000, Number(options.timeoutMs) || 20000))
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(exe, ['app-server', '--listen', 'stdio://'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env },
        windowsHide: true,
      })
    } catch (error) { reject(error); return }
    let buffer = ''
    let stderr = ''
    let nextId = 1
    let settled = false
    const pending = new Map()
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end() } catch {}
      try { child.unref() } catch {}
      setTimeout(() => { try { child.kill() } catch {} }, 800).unref?.()
      if (error) reject(error); else resolve(value)
    }
    const timer = setTimeout(() => finish(new Error('读取 Codex 模型目录超时')), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', chunk => {
      buffer += chunk.toString('utf8')
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        let message
        try { message = JSON.parse(line) } catch { continue }
        if (message.id !== undefined && message.method === undefined) {
          const waiter = pending.get(message.id)
          if (waiter) {
            pending.delete(message.id)
            if (message.error) waiter.reject(new Error(message.error.message || JSON.stringify(message.error)))
            else waiter.resolve(message.result)
          }
        } else if (message.method && message.id !== undefined) {
          try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\n') } catch {}
        }
      }
    })
    child.stderr.on('data', chunk => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    child.on('error', error => finish(error))
    child.on('exit', (code, signal) => {
      if (!settled) finish(new Error('读取 Codex 模型目录失败（code=' + code + ', signal=' + signal + '）' + (stderr ? '：' + stderr.slice(-300) : '')))
    })
    const request = (method, params) => new Promise((resolveRequest, rejectRequest) => {
      const id = nextId++
      pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
      try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') }
      catch (error) { pending.delete(id); rejectRequest(error) }
    })
    ;(async () => {
      try {
        await request('initialize', {
          clientInfo: { name: 'agenthub-console-models', title: 'AgentHub Console models', version: '0.1.0' },
          capabilities: { experimentalApi: true, requestAttestation: false },
        })
        try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n') } catch {}
        const listed = await request('model/list', { includeHidden: false })
        const configResult = await request('config/read', { includeLayers: false })
        const list = Array.isArray(listed && listed.data) ? listed.data : []
        const config = configResult && configResult.config && typeof configResult.config === 'object' ? configResult.config : {}
        const value = {
          defaultModel: typeof config.model === 'string' ? config.model : null,
          defaultEffort: typeof config.model_reasoning_effort === 'string' ? config.model_reasoning_effort : null,
          models: list.filter(model => model && !model.hidden && typeof model.id === 'string').map(model => ({
            id: String(model.id),
            displayName: String(model.displayName || model.id),
            description: model.description ? String(model.description) : '',
            defaultReasoningEffort: model.defaultReasoningEffort ? String(model.defaultReasoningEffort) : '',
            supportedReasoningEfforts: Array.isArray(model.supportedReasoningEfforts) ? model.supportedReasoningEfforts.map(effort => ({
              id: String(effort.reasoningEffort || effort.id || ''),
              name: String(effort.name || effortDisplayName(effort.reasoningEffort || effort.id || '')),
              description: effort.description ? String(effort.description) : '',
            })).filter(effort => effort.id) : [],
            inputModalities: Array.isArray(model.inputModalities) ? model.inputModalities.map(String) : ['text'],
            isDefault: Boolean(model.isDefault),
          })),
        }
        cache = { at: now, value }
        finish(null, value)
      } catch (error) { finish(error) }
    })()
  })
}

module.exports = { listCodexModels }
