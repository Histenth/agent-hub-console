'use strict'

// Read-only Codex quota via the official app-server JSON-RPC endpoint.
// account/rateLimits/read does not consume model quota.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function existsFile(file) { try { return fs.statSync(file).isFile() } catch { return false } }

function findCodexExecutable() {
  const candidates = []
  if (process.env.AGENTHUB_CODEX_QUOTA_EXE) candidates.push(process.env.AGENTHUB_CODEX_QUOTA_EXE)
  if (process.env.CODEX_EXE) candidates.push(process.env.CODEX_EXE)
  let home = process.env.USERPROFILE || process.env.HOME || ''
  if (!home) { try { home = os.homedir() } catch {} }
  const local = process.env.LOCALAPPDATA || (home ? path.join(home, 'AppData', 'Local') : '')
  const root = local ? path.join(local, 'OpenAI', 'Codex', 'bin') : null
  if (root) {
    try {
      for (const name of fs.readdirSync(root)) {
        const exe = path.join(root, name, 'codex.exe')
        if (existsFile(exe)) candidates.push(exe)
      }
    } catch {}
  }
  const usable = candidates.filter(existsFile)
  usable.sort((a, b) => { try { return fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs } catch { return 0 } })
  return usable[0] || null
}

function readCodexQuota(options = {}) {
  return new Promise((resolve, reject) => {
    const exe = options.exe || findCodexExecutable()
    if (!exe) { reject(new Error('找不到 Codex CLI（codex.exe）')); return }
    const timeoutMs = Math.max(3000, Number(options.timeoutMs) || 20000)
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
    let settled = false
    let nextId = 1
    const pending = new Map()
    let timer = null
    function finish(error, value) {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      try { if (child.stdin && !child.stdin.destroyed) child.stdin.end() } catch {}
      try { child.unref() } catch {}
      setTimeout(() => { try { child.kill() } catch {} }, 800).unref?.()
      if (error) reject(error); else resolve(value)
    }
    timer = setTimeout(() => finish(new Error('读取 Codex 额度超时（' + Math.round(timeoutMs / 1000) + ' 秒）')), timeoutMs)
    if (typeof timer.unref === 'function') timer.unref()
    child.stdout.on('data', (chunk) => {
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
          // Server-initiated requests are not needed for a read-only quota probe.
          try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {} }) + '\n') } catch {}
        }
      }
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8')
      if (stderr.length > 4000) stderr = stderr.slice(-4000)
    })
    child.on('error', (error) => finish(error))
    child.on('exit', (code, signal) => {
      if (!settled) finish(new Error('Codex app-server 在读取额度前退出（code=' + code + ', signal=' + signal + '）' + (stderr ? '：' + stderr.slice(-300) : '')))
    })
    function request(method, params) {
      return new Promise((resolveRequest, rejectRequest) => {
        const id = nextId++
        pending.set(id, { resolve: resolveRequest, reject: rejectRequest })
        try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n') }
        catch (error) { pending.delete(id); rejectRequest(error) }
      })
    }
    ;(async () => {
      try {
        await request('initialize', {
          clientInfo: { name: 'agenthub-console-quota', title: 'AgentHub Console quota', version: '0.1.0' },
          capabilities: { experimentalApi: false, requestAttestation: false },
        })
        try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n') } catch {}
        const result = await request('account/rateLimits/read', {})
        finish(null, result)
      } catch (error) {
        finish(error)
      }
    })()
  })
}

module.exports = { readCodexQuota, findCodexExecutable }
