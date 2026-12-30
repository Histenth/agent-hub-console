'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const pluginPath = path.join(__dirname, '..', 'integrations', 'dsh-account-balance-bridge', 'index.js')

test('DSH balance bridge writes only projected wallet balances from the account service', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-dsh-plugin-'))
  const file = path.join(root, 'dsh-account-balance.json')
  try {
    const plugin = await import(pathToFileURL(pluginPath).href + '?t=' + Date.now())
    let cleanup = null
    let metadata = null
    const ctx = {
      deepseekAccount: { getBalance: async input => { metadata = input; return { status: 'ready', value: [{ currency: 'CNY', balance: '3.40708696' }, { currency: 'USD', balance: '1' }], bonusWallets: [{ currency: 'CNY', balance: '0' }] } } },
      effect(fn) { cleanup = fn(); return cleanup },
    }
    plugin.apply(ctx, { outputFile: file, refreshIntervalMs: 60000 })
    await new Promise(resolve => setTimeout(resolve, 80))
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(data.schemaVersion, 1)
    assert.equal(data.source, 'dsh-account')
    assert.equal(data.status, 'ready')
    assert.deepEqual(data.value, [{ currency: 'CNY', balance: '3.40708696' }, { currency: 'USD', balance: '1' }])
    assert.deepEqual(data.bonusWallets, [{ currency: 'CNY', balance: '0' }])
    assert.equal(typeof metadata.version, 'string')
    assert.equal(metadata.locale, 'zh-CN')
    assert.equal(typeof metadata.timezoneOffsetSeconds, 'number')
    const text = fs.readFileSync(file, 'utf8')
    assert.equal(/token|secret|credential/i.test(text), false)
    if (cleanup) cleanup()
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('DSH balance bridge records signed-out and failed outcomes without inventing zero balances', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-dsh-plugin-state-'))
  try {
    const plugin = await import(pathToFileURL(pluginPath).href + '?t=' + Date.now())
    for (const [result, expected] of [[null, 'signed_out'], [{ status: 'failed' }, 'failed']]) {
      const file = path.join(root, expected + '.json')
      let cleanup = null
      plugin.apply({ deepseekAccount: { getBalance: async () => result }, effect(fn) { cleanup = fn(); return cleanup } }, { outputFile: file, refreshIntervalMs: 60000 })
      await new Promise(resolve => setTimeout(resolve, 80))
      const data = JSON.parse(fs.readFileSync(file, 'utf8'))
      assert.equal(data.status, expected)
      assert.deepEqual(data.value, [])
      assert.deepEqual(data.bonusWallets, [])
      if (cleanup) cleanup()
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('DSH bridge source never reads or stores account credentials', () => {
  const source = fs.readFileSync(pluginPath, 'utf8')
  assert.match(source, /deepseekAccount\.getBalance/)
  assert.match(source, /schemaVersion: 1/)
  assert.equal(/readFileSync\([^)]*credential|resolveRequestCredential|getPlatformSession|x-dsh-auth-token/i.test(source), false)
})
