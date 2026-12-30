'use strict'

// Protected orchestration actions must be approved by the actual user in the
// AgentHub window. MCP child processes get a loopback-only endpoint; the
// endpoint can only *request* a decision, which is resolved by renderer IPC.
const http = require('node:http')
const crypto = require('node:crypto')

function cleanText(value, max = 400) {
  return String(value === undefined || value === null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, max)
}

class UserConfirmationBroker {
  constructor(options = {}) {
    this.notify = typeof options.notify === 'function' ? options.notify : null
    this.timeoutMs = Math.max(10, Number(options.timeoutMs) || 180000)
    this.pending = new Map()
    this.seq = 0
  }

  request(input = {}) {
    if (typeof this.notify !== 'function') return Promise.resolve({ approved: false, reason: 'no-ui' })
    const requestId = 'cfm_' + (++this.seq) + '_' + crypto.randomBytes(4).toString('hex')
    const payload = {
      requestId,
      action: cleanText(input.action, 80) || 'orchestration',
      title: cleanText(input.title, 160) || '确认操作',
      summary: cleanText(input.summary, 600),
      details: (Array.isArray(input.details) ? input.details : []).map(item => cleanText(item, 400)).filter(Boolean).slice(0, 12),
      requestedAt: new Date().toISOString(),
    }
    return new Promise(resolve => {
      const entry = {}
      const finish = (approved, reason) => {
        if (!this.pending.has(requestId)) return
        this.pending.delete(requestId)
        clearTimeout(entry.timer)
        resolve({ approved: Boolean(approved), reason: cleanText(reason, 80) || (approved ? 'user-approved' : 'user-rejected') })
      }
      entry.finish = finish
      entry.timer = setTimeout(() => finish(false, 'timeout'), this.timeoutMs)
      if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref()
      this.pending.set(requestId, entry)
      try { this.notify(payload) } catch { finish(false, 'notify-failed') }
    })
  }

  resolve(requestId, approved) {
    const entry = this.pending.get(String(requestId || ''))
    if (!entry) return { ok: false, error: '这个确认请求已经结束' }
    entry.finish(Boolean(approved), approved ? 'user-approved' : 'user-rejected')
    return { ok: true }
  }

  cancelAll(reason = 'cancelled') {
    for (const entry of [...this.pending.values()]) entry.finish(false, reason)
  }
}

function startUserConfirmationServer(broker, options = {}) {
  const token = String(options.token || crypto.randomBytes(24).toString('hex'))
  const server = http.createServer((request, response) => {
    const reply = (status, body) => {
      if (response.writableEnded) return
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    if (request.method !== 'POST' || request.url !== '/confirm') return reply(404, { ok: false, error: 'not found' })
    if (request.headers.authorization !== 'Bearer ' + token) return reply(403, { ok: false, error: 'forbidden' })
    const chunks = []
    let size = 0
    let tooLarge = false
    request.on('data', chunk => {
      if (tooLarge) return
      size += chunk.length
      if (size > 64 * 1024) { tooLarge = true; return }
      chunks.push(chunk)
    })
    request.on('end', async () => {
      if (tooLarge) return reply(413, { ok: false, error: 'request too large' })
      try {
        const input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
        const decision = await broker.request(input)
        reply(200, { ok: true, ...decision })
      } catch (error) {
        reply(400, { ok: false, error: error && error.message ? error.message : String(error) })
      }
    })
    request.on('error', () => reply(400, { ok: false, error: 'request failed' }))
  })
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      resolve({
        url: 'http://127.0.0.1:' + address.port + '/confirm',
        token,
        close: () => new Promise(done => server.close(() => done())),
      })
    })
  })
}

function requestUserConfirmation(endpoint, input = {}, options = {}) {
  const target = new URL(String(endpoint && endpoint.url ? endpoint.url : endpoint))
  if (target.protocol !== 'http:') return Promise.reject(new Error('确认代理只允许本机 HTTP 地址'))
  const payload = Buffer.from(JSON.stringify(input || {}), 'utf8')
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 240000)
  const token = endpoint && endpoint.token ? String(endpoint.token) : ''
  return new Promise((resolve, reject) => {
    const request = http.request({
      hostname: target.hostname, port: target.port || 80, path: target.pathname + target.search,
      method: 'POST', timeout: timeoutMs,
      headers: { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length, authorization: 'Bearer ' + token },
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        let parsed = null
        try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch {}
        if (!parsed || parsed.ok !== true) return reject(new Error((parsed && parsed.error) || ('确认代理返回 ' + response.statusCode)))
        resolve({ approved: parsed.approved === true, reason: parsed.reason || '' })
      })
    })
    request.on('timeout', () => request.destroy(new Error('等待用户确认超时')))
    request.on('error', reject)
    request.end(payload)
  })
}

module.exports = { UserConfirmationBroker, startUserConfirmationServer, requestUserConfirmation }
