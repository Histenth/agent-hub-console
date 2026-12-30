'use strict'

// Loopback bridge between the Electron host (the only owner/writer of the
// platform Goal store and worker state) and AgentHub's MCP/session children.
// It mirrors the existing user-confirmation transport: localhost only, a
// random bearer token, bounded bodies, explicit JSON-RPC-like methods. No
// child process may open or write the Goal state file directly.

const http = require('node:http')
const crypto = require('node:crypto')

const MAX_BODY = 1024 * 1024

function startPlatformRuntimeServer(handlers, options = {}) {
  const registry = handlers instanceof Map ? handlers : new Map(Object.entries(handlers || {}))
  for (const [method, handler] of registry) {
    if (typeof handler !== 'function') throw new Error('平台运行时处理器必须是函数：' + method)
  }
  const token = String(options.token || crypto.randomBytes(24).toString('hex'))
  const server = http.createServer((request, response) => {
    const reply = (status, body) => {
      if (response.writableEnded) return
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    if (request.method !== 'POST' || request.url !== '/rpc') return reply(404, { ok: false, error: 'not found' })
    if (request.headers.authorization !== 'Bearer ' + token) return reply(403, { ok: false, error: 'forbidden' })
    const chunks = []
    let size = 0
    let tooLarge = false
    request.on('data', chunk => {
      if (tooLarge) return
      size += chunk.length
      if (size > MAX_BODY) { tooLarge = true; return }
      chunks.push(chunk)
    })
    request.on('end', async () => {
      if (tooLarge) return reply(413, { ok: false, error: 'request too large' })
      let input
      try { input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') }
      catch (error) { return reply(400, { ok: false, error: 'invalid JSON' }) }
      const method = String(input && input.method || '').trim()
      if (!method) return reply(400, { ok: false, error: 'method 不能为空' })
      const handler = registry.get(method)
      if (!handler) return reply(404, { ok: false, error: 'unknown method: ' + method })
      try {
        const result = await handler(input.params && typeof input.params === 'object' ? input.params : {})
        reply(200, { ok: true, result: result === undefined ? null : result })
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
        url: 'http://127.0.0.1:' + address.port + '/rpc',
        token,
        register(method, handler) {
          const key = String(method || '').trim()
          if (!key || typeof handler !== 'function') throw new Error('无效的平台运行时方法注册')
          registry.set(key, handler)
        },
        unregister(method) { registry.delete(String(method || '').trim()) },
        has(method) { return registry.has(String(method || '').trim()) },
        close: () => new Promise(done => server.close(() => done())),
      })
    })
  })
}

function callPlatformRuntime(endpoint, method, params = {}, options = {}) {
  const target = new URL(String(endpoint && endpoint.url ? endpoint.url : endpoint))
  if (target.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(target.hostname)) {
    return Promise.reject(new Error('平台运行时桥接只允许本机 HTTP 地址'))
  }
  const payload = Buffer.from(JSON.stringify({ method: String(method || ''), params: params || {} }), 'utf8')
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 120000)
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
        if (!parsed || parsed.ok !== true) return reject(new Error((parsed && parsed.error) || ('平台运行时桥接返回 ' + response.statusCode)))
        resolve(parsed.result)
      })
    })
    request.on('timeout', () => request.destroy(new Error('等待宿主响应超时')))
    request.on('error', reject)
    request.end(payload)
  })
}

function runtimeEndpointFromEnv(env = process.env) {
  const url = String(env.AGENTHUB_PLATFORM_RUNTIME_URL || '').trim()
  const token = String(env.AGENTHUB_PLATFORM_RUNTIME_TOKEN || '').trim()
  return url && token ? { url, token } : null
}

function runtimeEnv(endpoint) {
  if (!endpoint || !endpoint.url) return []
  return [
    { name: 'AGENTHUB_PLATFORM_RUNTIME_URL', value: String(endpoint.url) },
    { name: 'AGENTHUB_PLATFORM_RUNTIME_TOKEN', value: String(endpoint.token || '') },
  ]
}

module.exports = { MAX_BODY, startPlatformRuntimeServer, callPlatformRuntime, runtimeEndpointFromEnv, runtimeEnv }
