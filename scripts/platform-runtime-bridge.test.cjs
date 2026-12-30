'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const { startPlatformRuntimeServer, callPlatformRuntime, runtimeEndpointFromEnv, runtimeEnv } = require('../src/electron/platform-runtime-bridge.cjs')

function rawCall(url, token, payload) {
  return new Promise((resolve, reject) => {
    const target = new URL(url)
    const body = Buffer.from(payload)
    const request = http.request({ hostname: target.hostname, port: target.port, path: target.pathname, method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token, 'content-length': body.length } }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => { try { resolve({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }) } catch (error) { reject(error) } })
    })
    request.on('error', reject)
    request.end(body)
  })
}

test('bridge authenticates loopback RPC and dispatches registered methods', async () => {
  const server = await startPlatformRuntimeServer({ 'goal.get': async params => ({ id: params.id, events: 2 }) })
  try {
    const result = await callPlatformRuntime(server, 'goal.get', { id: 'g1' })
    assert.deepEqual(result, { id: 'g1', events: 2 })
    const bad = await rawCall(server.url, 'wrong', JSON.stringify({ method: 'goal.get', params: {} }))
    assert.equal(bad.status, 403)
    const unknown = await rawCall(server.url, server.token, JSON.stringify({ method: 'worker_send', params: {} }))
    assert.equal(unknown.status, 404)
    assert.match(unknown.body.error, /unknown method/)
  } finally { await server.close() }
})

test('handler failures become explicit RPC errors and later registration works', async () => {
  const server = await startPlatformRuntimeServer({ 'worker_send': async () => { throw new Error('额度不足，未发送') } })
  try {
    await assert.rejects(callPlatformRuntime(server, 'worker_send', {}), /额度不足，未发送/)
    server.register('goal.list', async () => [{ id: 'g1' }])
    assert.deepEqual(await callPlatformRuntime(server, 'goal.list', {}), [{ id: 'g1' }])
    server.unregister('goal.list')
    await assert.rejects(callPlatformRuntime(server, 'goal.list', {}), /unknown method/)
  } finally { await server.close() }
})

test('only loopback endpoints are accepted and env round-trips without leaking into non-loopback', async () => {
  const endpoint = { url: 'http://127.0.0.1:12345/rpc', token: 'secret' }
  const env = Object.fromEntries(runtimeEnv(endpoint).map(item => [item.name, item.value]))
  assert.deepEqual(runtimeEndpointFromEnv(env), endpoint)
  assert.equal(runtimeEndpointFromEnv({}), null)
  await assert.rejects(callPlatformRuntime('http://evil.example/rpc', 'goal.list', {}), /只允许本机|只允许/)
  await assert.rejects(callPlatformRuntime('https://127.0.0.1:1/rpc', 'goal.list', {}), /只允许本机/)
})
