'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const quotas = require('../src/electron/quotas.cjs')
const { READ_QUOTA } = require('../src/electron/doubao-quota.cjs')

test('normalizes WorkBuddy credits and Codex rate-limit windows', () => {
  const wb = quotas.normalizeWorkBuddyQuota({ credits: '4,777.09', plan: '标准版' })
  assert.equal(wb.status, 'ok')
  assert.equal(wb.credits, 4777.09)
  assert.match(wb.summary, /4,777.09 积分/)
  assert.match(wb.summary, /标准版/)
  const codex = quotas.normalizeCodexQuota({
    ordinaryUsageAllowed: true,
    rateLimits: {
      planType: 'plus',
      primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1800600000 },
    },
  })
  assert.equal(codex.windows.length, 2)
  assert.equal(codex.windows[0].label, '5 小时窗口')
  assert.equal(codex.windows[1].label, '周窗口')
  assert.equal(codex.status, 'empty')
  assert.match(codex.summary, /5 小时窗口 剩余 0%/)
})

test('manual quota computes remaining percentage and status', () => {
  const low = quotas.normalizeManualQuota('workbuddy', { remaining: 100, total: 1000, unit: '积分' })
  assert.equal(low.status, 'low')
  assert.equal(low.remainingPercent, 10)
  const ok = quotas.normalizeManualQuota('dsh', { remaining: 80, total: 100, unit: '%' })
  assert.equal(ok.status, 'ok')
  assert.equal(ok.remainingPercent, 80)
  const expired = quotas.withComputedStatus({ ...low, resetsAt: '2020-01-01T00:00:00.000Z' })
  assert.equal(expired.status, 'unknown')
  assert.equal(expired.stale, true)
})

test('manual quota persists in the AgentHub machine state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-'))
  const previous = process.env.AGENTHUB_HOME
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '通用', '规则'), { recursive: true })
    fs.mkdirSync(path.join(home, '通用', '技能'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    quotas.setQuotaMode(path.join(root, 'project'), 'workbuddy', 'manual', { remaining: 150, total: 1000, unit: '积分', note: '测试' })
    const snapshot = await quotas.getPlatformQuota(path.join(root, 'project'), 'workbuddy')
    assert.equal(snapshot.status, 'low')
    assert.equal(snapshot.source, 'manual')
    assert.match(snapshot.summary, /150 积分 \/ 1,000 积分/)
    assert.equal(fs.existsSync(path.join(home, '机器', 'state', 'agent-console', 'quotas.json')), true)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('160 / 2,000 shows a low 160-credit balance; a zero weekly window blocks even when the short window has room; unknown does not invent a number', () => {
  const manual = quotas.normalizeManualQuota('workbuddy', { remaining: 160, total: 2000, unit: '积分' })
  assert.equal(manual.status, 'low')
  assert.equal(manual.remaining, 160)
  assert.equal(manual.remainingPercent, 8)
  assert.match(manual.summary, /160 积分/)
  assert.match(manual.summary, /8%/)
  const codex = quotas.normalizeCodexQuota({
    ordinaryUsageAllowed: true,
    rateLimits: {
      planType: 'plus',
      primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1800600000 },
    },
  })
  assert.equal(codex.status, 'empty')
  assert.equal(codex.windows.find(window => window.label === '5 小时窗口').remainingPercent, 80)
  assert.equal(codex.windows.find(window => window.label === '周窗口').remainingPercent, 0)
  const unknown = quotas.unknownSnapshot('dsh')
  assert.equal(unknown.status, 'unknown')
  assert.equal(unknown.remaining, null)
  assert.equal(unknown.source, 'unknown')
  assert.doesNotMatch(unknown.summary, /积分/)
})

test('Codex quota refreshes a stale auto cache on visible read, and does not refresh a fresh cache', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-refresh-'))
  const previous = process.env.AGENTHUB_HOME
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '机器', 'state', 'agent-console'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    const project = path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    const file = quotas.quotaFilePath(project)
    const stale = new Date(Date.now() - 10 * 60 * 1000).toISOString()
    const cachedSnapshot = quotas.normalizeCodexQuota({ ordinaryUsageAllowed: true, rateLimits: { planType: 'plus', primary: { usedPercent: 80, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1800600000 } } })
    const store = {
      schemaVersion: 1,
      platforms: { codex: { mode: 'auto', manual: null } },
      auto: { codex: { snapshot: cachedSnapshot, updatedAt: stale, attemptedAt: stale } },
    }
    fs.writeFileSync(file, JSON.stringify(store), 'utf8')
    const freshSnapshot = quotas.normalizeCodexQuota({ ordinaryUsageAllowed: true, rateLimits: { planType: 'plus', primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1800600000 } } })
    let calls = 0
    const refreshed = await quotas.getPlatformQuota(project, 'codex', { autoRefresh: true, refreshQuota: async () => { calls += 1; return freshSnapshot } })
    assert.equal(calls, 1)
    assert.equal(refreshed.windows.find(window => window.label === '5 小时窗口').remainingPercent, 80)
    const fresh = new Date().toISOString()
    store.auto.codex.updatedAt = fresh
    store.auto.codex.attemptedAt = fresh
    fs.writeFileSync(file, JSON.stringify(store), 'utf8')
    calls = 0
    const cached = await quotas.getPlatformQuota(project, 'codex', { autoRefresh: true, refreshQuota: async () => { calls += 1; return freshSnapshot } })
    assert.equal(calls, 0)
    assert.equal(cached.stale, false)
    assert.equal(cached.windows.find(window => window.label === '5 小时窗口').remainingPercent, 20)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a pending Codex auto refresh cannot overwrite a DSH manual quota saved while the query waits', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-race-'))
  const previous = process.env.AGENTHUB_HOME
  let release
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '通用', '规则'), { recursive: true })
    fs.mkdirSync(path.join(home, '通用', '技能'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    let enteredResolve
    const entered = new Promise(resolve => { enteredResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const pending = quotas.getPlatformQuota(root, 'codex', {
      refresh: true,
      readCodexQuota: async () => {
        enteredResolve()
        await gate
        return {
          ordinaryUsageAllowed: true,
          rateLimits: {
            planType: 'plus',
            primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1800000000 },
            secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1800600000 },
          },
        }
      },
    })
    await entered
    quotas.setQuotaMode(root, 'dsh', 'manual', { remaining: 0, total: 100, unit: '%' })
    assert.equal((await quotas.getPlatformQuota(root, 'dsh')).status, 'empty')
    release()
    const codex = await pending
    assert.equal(codex.platformId, 'codex')
    assert.equal(codex.status, 'ok')
    const store = quotas.readStore(root)
    assert.equal(store.platforms.dsh.mode, 'manual')
    assert.equal(store.platforms.dsh.manual.remaining, 0)
    assert.ok(store.auto.codex && store.auto.codex.snapshot)
    assert.equal((await quotas.getPlatformQuota(root, 'dsh')).status, 'empty')
  } finally {
    if (release) release()
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('a failed auto refresh keeps the failure and stale marker until a later successful read', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-failure-'))
  const previous = process.env.AGENTHUB_HOME
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '机器', 'state', 'agent-console'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    const project = path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    const now = new Date().toISOString()
    const snapshot = quotas.normalizeCodexQuota({ ordinaryUsageAllowed: true, rateLimits: { planType: 'plus', primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 28, windowDurationMins: 10080, resetsAt: 1800600000 } } })
    fs.writeFileSync(quotas.quotaFilePath(project), JSON.stringify({ schemaVersion: 1, platforms: { codex: { mode: 'auto', manual: null } }, auto: { codex: { snapshot, updatedAt: now, attemptedAt: now } } }), 'utf8')
    const failed = await quotas.refreshPlatformQuota(project, 'codex', { readCodexQuota: async () => { throw new Error('网络断开') } })
    assert.equal(failed.stale, true)
    assert.equal(failed.error, '网络断开')
    assert.equal(failed.windows.find(window => window.label === '5 小时窗口').remainingPercent, 66)
    const reread = await quotas.getPlatformQuota(project, 'codex')
    assert.equal(reread.stale, true)
    assert.equal(reread.error, '网络断开')
    assert.equal(reread.statusLabel, '待核实')
    assert.equal(quotas.readStore(project).auto.codex.snapshot.error, '网络断开')
    const recovered = await quotas.refreshPlatformQuota(project, 'codex', { readCodexQuota: async () => ({ ordinaryUsageAllowed: true, rateLimits: { planType: 'plus', primary: { usedPercent: 20, windowDurationMins: 300, resetsAt: 1800000000 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1800600000 } } }) })
    assert.equal(recovered.error, null)
    const fresh = await quotas.getPlatformQuota(project, 'codex')
    assert.equal(fresh.stale, false)
    assert.equal(fresh.statusLabel, '充足')
    assert.equal(fresh.error, null)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('positive low credits are flagged and manual credits without a total use the absolute threshold', () => {
  const auto = quotas.normalizeWorkBuddyQuota({ credits: 1, plan: '标准版' })
  assert.equal(quotas.LOW_CREDITS_THRESHOLD, 10)
  assert.equal(auto.status, 'low')
  assert.equal(auto.statusLabel, '低')
  assert.equal(quotas.normalizeWorkBuddyQuota({ credits: 7 }).statusLabel, '偏低')
  const manualLow = quotas.normalizeManualQuota('workbuddy', { remaining: 1, unit: '积分' })
  assert.equal(manualLow.status, 'low')
  assert.match(manualLow.summary, /未填总额/)
  const manualOk = quotas.normalizeManualQuota('workbuddy', { remaining: 100, unit: '积分' })
  assert.equal(manualOk.status, 'ok')
  assert.equal(manualOk.remainingPercent, null)
  assert.match(manualOk.summary, /未填总额/)
  const manualExplicitTotal = quotas.normalizeManualQuota('dsh', { remaining: 100, total: 1000, unit: '积分' })
  assert.equal(manualExplicitTotal.status, 'low')
  assert.equal(manualExplicitTotal.remainingPercent, 10)
  assert.equal(quotas.normalizeWorkBuddyQuota({ credits: 0 }).status, 'empty')
})

function codexPayload(usedPercent) {
  return {
    ordinaryUsageAllowed: true,
    rateLimits: {
      planType: 'plus',
      primary: { usedPercent, windowDurationMins: 300, resetsAt: 1800000000 },
      secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: 1800600000 },
    },
  }
}

test('an older refresh that finishes last cannot overwrite a newer successful balance', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-order-'))
  const previous = process.env.AGENTHUB_HOME
  let release
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '机器', 'state', 'agent-console'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    const project = path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    let enteredResolve
    const entered = new Promise(resolve => { enteredResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const slow = quotas.refreshPlatformQuota(project, 'codex', {
      singleFlight: false,
      readCodexQuota: async () => {
        enteredResolve()
        await gate
        return codexPayload(90)
      },
    })
    await entered
    const fast = await quotas.refreshPlatformQuota(project, 'codex', {
      singleFlight: false,
      readCodexQuota: async () => codexPayload(10),
    })
    assert.equal(fast.windows.find(window => window.label === '5 小时窗口').remainingPercent, 90)
    release()
    const older = await slow
    assert.equal(older.windows.find(window => window.label === '5 小时窗口').remainingPercent, 90)
    const stored = quotas.readStore(project).auto.codex
    assert.equal(stored.snapshot.windows.find(window => window.label === '5 小时窗口').remainingPercent, 90)
    assert.equal(stored.requestSeq, stored.completedSeq)
  } finally {
    if (release) release()
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('an older failed refresh cannot mark a newer successful balance as error', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-order-fail-'))
  const previous = process.env.AGENTHUB_HOME
  let release
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '机器', 'state', 'agent-console'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    const project = path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    let enteredResolve
    const entered = new Promise(resolve => { enteredResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const slow = quotas.refreshPlatformQuota(project, 'codex', {
      singleFlight: false,
      readCodexQuota: async () => {
        enteredResolve()
        await gate
        throw new Error('旧请求失败')
      },
    })
    await entered
    const fast = await quotas.refreshPlatformQuota(project, 'codex', {
      singleFlight: false,
      readCodexQuota: async () => codexPayload(10),
    })
    assert.equal(fast.error, null)
    release()
    const older = await slow
    assert.equal(older.error, null)
    const stored = quotas.readStore(project).auto.codex
    assert.equal(stored.snapshot.error, null)
    assert.equal(stored.snapshot.windows.find(window => window.label === '5 小时窗口').remainingPercent, 90)
  } finally {
    if (release) release()
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('concurrent refreshes in one process share a single platform read', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-singleflight-'))
  const previous = process.env.AGENTHUB_HOME
  let release
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '机器', 'state', 'agent-console'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    const project = path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    let calls = 0
    let enteredResolve
    const entered = new Promise(resolve => { enteredResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const read = async () => {
      calls += 1
      enteredResolve()
      await gate
      return codexPayload(10)
    }
    const first = quotas.refreshPlatformQuota(project, 'codex', { readCodexQuota: read })
    await entered
    const second = quotas.refreshPlatformQuota(project, 'codex', { readCodexQuota: read })
    assert.equal(calls, 1)
    release()
    const [a, b] = await Promise.all([first, second])
    assert.equal(calls, 1)
    assert.equal(a.windows.find(window => window.label === '5 小时窗口').remainingPercent, 90)
    assert.equal(b.windows.find(window => window.label === '5 小时窗口').remainingPercent, 90)
  } finally {
    if (release) release()
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('Codex credits-only responses honor disabled and exhausted flags', () => {
  const payloads = [
    { ordinaryUsageAllowed: false, rateLimits: { credits: { balance: '100' } } },
    { rateLimits: { credits: { balance: '100' }, rateLimitReachedType: 'credits_exhausted' } },
    { rateLimits: { credits: { balance: '100' }, spendControlReached: true } },
  ]
  for (const payload of payloads) {
    const quota = quotas.normalizeCodexQuota(payload)
    assert.equal(quota.kind, 'credits')
    assert.equal(quota.status, 'empty')
    assert.match(quota.summary, /已触限或不可用/)
  }
  assert.equal(quotas.normalizeCodexQuota({ rateLimits: { credits: { balance: '100' } } }).status, 'ok')
})

test('Codex disabled with no numeric window or credit value is blocked, not unknown', () => {
  // No windows and no credits object: the disabled flag must still be honored
  // instead of falling through to unknown (which would let a caller confirm
  // and continue).
  const payloads = [
    { ordinaryUsageAllowed: false, rateLimits: {} },
    { ordinaryUsageAllowed: false },
    { rateLimits: { rateLimitReachedType: 'credits_exhausted' } },
    { rateLimits: { spendControlReached: true } },
  ]
  for (const payload of payloads) {
    const quota = quotas.normalizeCodexQuota(payload)
    assert.equal(quota.kind, 'unknown')
    assert.equal(quota.status, 'empty')
    assert.match(quota.summary, /已禁用或触限/)
  }
  // Truly no signal (no disabled flag, no values) stays unknown, not empty.
  const noSignal = quotas.normalizeCodexQuota({ rateLimits: {} })
  assert.equal(noSignal.kind, 'unknown')
  assert.equal(noSignal.status, 'unknown')
})

test('switching source while a refresh is in flight does not leave a phantom pending flag', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-quota-mode-pending-'))
  const previous = process.env.AGENTHUB_HOME
  let release
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '机器', 'state', 'agent-console'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    const project = path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    let enteredResolve
    const entered = new Promise(resolve => { enteredResolve = resolve })
    const gate = new Promise(resolve => { release = resolve })
    const pending = quotas.refreshPlatformQuota(project, 'codex', {
      readCodexQuota: async () => {
        enteredResolve()
        await gate
        return codexPayload(10)
      },
    })
    await entered
    quotas.setQuotaMode(project, 'codex', 'manual', { remaining: 50, total: 100, unit: '%' })
    release()
    const configured = await pending
    assert.equal(configured.source, 'manual')
    quotas.setQuotaMode(project, 'codex', 'auto')
    const store = quotas.readStore(project)
    assert.equal(store.auto.codex.requestSeq, store.auto.codex.completedSeq)
    const cached = await quotas.getPlatformQuota(project, 'codex')
    assert.notEqual(cached.stale, true)
  } finally {
    if (release) release()
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('manual balances older than the manual TTL become stale and require confirmation', () => {
  const snapshot = quotas.normalizeManualQuota('dsh', { remaining: 80, total: 100, unit: '%', resetsAt: '2030-01-01T00:00:00.000Z' })
  const updated = Date.parse('2026-01-01T00:00:00.000Z')
  const old = { ...snapshot, updatedAt: new Date(updated).toISOString() }
  const stale = quotas.withComputedStatus(old, updated + 25 * 60 * 60 * 1000)
  assert.equal(stale.stale, true)
  assert.equal(stale.status, 'unknown')
  assert.equal(stale.statusLabel, '待核实')
  assert.match(stale.note, /手动余额已超过时效未更新/)
  const fresh = quotas.withComputedStatus(old, updated + 23 * 60 * 60 * 1000)
  assert.notEqual(fresh.stale, true)
  assert.equal(fresh.status, 'ok')
  const missingTime = quotas.withComputedStatus({ ...old, updatedAt: null }, updated)
  assert.equal(missingTime.stale, true)
  assert.equal(missingTime.status, 'unknown')
  const previous = process.env.AGENTHUB_MANUAL_QUOTA_TTL_MS
  try {
    process.env.AGENTHUB_MANUAL_QUOTA_TTL_MS = String(2 * 60 * 60 * 1000)
    const shortTtl = quotas.withComputedStatus(old, updated + 3 * 60 * 60 * 1000)
    assert.equal(shortTtl.stale, true)
    assert.equal(shortTtl.status, 'unknown')
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_MANUAL_QUOTA_TTL_MS
    else process.env.AGENTHUB_MANUAL_QUOTA_TTL_MS = previous
  }
})

test('the quota panel enables DSH auto balance without repeating the bridge setup note', () => {
  const panel = fs.readFileSync(path.join(__dirname, '..', 'src', 'desktop', 'src', 'components', 'MvpQuotaPanel.tsx'), 'utf8')
  assert.match(panel, /AUTO_SUPPORTED: DesktopPlatformId\[\] = \['dsh', 'workbuddy', 'codex', 'doubao'\]/)
  assert.match(panel, /读取豆包设置中的可用额度/)
  assert.match(panel, /通过 DSH 自己的账户服务读取钱包余额/)
  assert.equal(panel.includes('DSH 自身余额通过 DSH 账户余额桥接读取'), false)
  assert.equal(panel.includes('integrations/dsh-account-balance-bridge'), false)
})

test('DSH account wallets become an auto quota snapshot, preserve wallet breakdown, and honor low/empty status', () => {
  const ready = quotas.normalizeDshQuota({
    fetchedAt: '2026-12-29T04:00:00.000Z',
    value: [{ currency: 'CNY', balance: '3.4070869600000000' }],
    bonusWallets: [{ currency: 'CNY', balance: '0' }],
  })
  assert.equal(ready.source, 'dsh-account-bridge')
  assert.equal(ready.mode, 'auto')
  assert.equal(ready.unit, 'CNY')
  assert.ok(Math.abs(ready.credits - 3.40708696) < 1e-9)
  assert.equal(ready.status, 'low')
  assert.match(ready.note, /充值 3\.41 CNY/)
  assert.match(ready.note, /赠金 0 CNY/)
  const empty = quotas.normalizeDshQuota({ fetchedAt: new Date().toISOString(), value: [{ currency: 'CNY', balance: '0' }], bonusWallets: [] })
  assert.equal(empty.status, 'empty')
  const ok = quotas.normalizeDshQuota({ fetchedAt: new Date().toISOString(), value: [{ currency: 'USD', balance: '100' }], bonusWallets: [{ currency: 'USD', balance: '5' }] })
  assert.equal(ok.unit, 'USD')
  assert.equal(ok.status, 'ok')
  assert.throws(() => quotas.normalizeDshQuota({ fetchedAt: new Date().toISOString(), value: [{ currency: 'CNY', balance: '1' }, { currency: 'USD', balance: '1' }], bonusWallets: [] }), /多个币种/)
})

test('DSH bridge data is read from the local file, rejects stale data, and updates the auto store through refresh', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-dsh-bridge-'))
  const home = path.join(root, 'agenthub')
  const project = path.join(root, 'project')
  const bridge = path.join(root, 'dsh-account-balance.json')
  const previousHome = process.env.AGENTHUB_HOME
  const previousFile = process.env.AGENTHUB_DSH_BALANCE_FILE
  const previousAge = process.env.AGENTHUB_DSH_BALANCE_MAX_AGE_MS
  try {
    fs.mkdirSync(path.join(home, '机器', 'state', 'agent-console'), { recursive: true })
    fs.mkdirSync(project, { recursive: true })
    process.env.AGENTHUB_HOME = home
    process.env.AGENTHUB_DSH_BALANCE_FILE = bridge
    delete process.env.AGENTHUB_DSH_BALANCE_MAX_AGE_MS
    fs.writeFileSync(bridge, JSON.stringify({ schemaVersion: 1, source: 'dsh-account', status: 'ready', fetchedAt: new Date(Date.now() - 4 * 60 * 1000).toISOString(), value: [{ currency: 'CNY', balance: '3' }], bonusWallets: [] }), 'utf8')
    assert.throws(() => quotas.readDshQuota(), /已过期/)
    fs.writeFileSync(bridge, JSON.stringify({ schemaVersion: 1, source: 'dsh-account', status: 'ready', fetchedAt: new Date().toISOString(), value: [{ currency: 'CNY', balance: '3.40708696' }], bonusWallets: [{ currency: 'CNY', balance: '0' }] }), 'utf8')
    quotas.setQuotaMode(project, 'dsh', 'auto')
    const snapshot = await quotas.getPlatformQuota(project, 'dsh', { refresh: true })
    assert.equal(snapshot.source, 'dsh-account-bridge')
    assert.equal(snapshot.status, 'low')
    assert.match(snapshot.summary, /CNY/)
    const stored = quotas.readStore(project).auto.dsh
    assert.equal(stored.snapshot.source, 'dsh-account-bridge')
    assert.equal(stored.snapshot.unit, 'CNY')
  } finally {
    if (previousHome === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = previousHome
    if (previousFile === undefined) delete process.env.AGENTHUB_DSH_BALANCE_FILE; else process.env.AGENTHUB_DSH_BALANCE_FILE = previousFile
    if (previousAge === undefined) delete process.env.AGENTHUB_DSH_BALANCE_MAX_AGE_MS; else process.env.AGENTHUB_DSH_BALANCE_MAX_AGE_MS = previousAge
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('normalizes Doubao available credits while preserving its plan label', () => {
  const quota = quotas.normalizeDoubaoQuota({ credits: '502', plan: '免费体验' })
  assert.equal(quota.platformId, 'doubao')
  assert.equal(quota.source, 'doubao-adapter')
  assert.equal(quota.mode, 'auto')
  assert.equal(quota.kind, 'credits')
  assert.equal(quota.unit, '额度')
  assert.equal(quota.credits, 502)
  assert.equal(quota.status, 'ok')
  assert.equal(quota.plan, '免费体验')
  assert.match(quota.summary, /502 额度/)
  const empty = quotas.normalizeDoubaoQuota({ credits: '0' })
  assert.equal(empty.status, 'empty')
  assert.equal(quotas.normalizeDoubaoQuota({ credits: '5' }).status, 'low')
})

test('Doubao quota parser handles concatenated innerText after the iframe is reused', () => {
  const parse = new Function('document', 'return ' + READ_QUOTA)
  const concatenated = parse({ body: { innerText: '免费体验订阅与额度管理可用额度502活动赠送额度2027年1月3日 14:18 到期已用 98/200' } })
  assert.deepEqual(concatenated, { credits: '502', plan: '免费体验' })
  const lineSeparated = parse({ body: { innerText: '免费体验\n订阅与额度管理\n可用额度\n1,234\n' } })
  assert.deepEqual(lineSeparated, { credits: '1234', plan: '免费体验' })
  assert.equal(parse({ body: { innerText: '订阅豆包享更多额度' } }), null)
})

test('Doubao quota reader uses a hidden background iframe when no quota page is loaded', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/electron/doubao-quota.cjs'), 'utf8')
  assert.match(source, /INJECT_HIDDEN_QUOTA_FRAME/)
  assert.match(source, /agenthubQuotaProbe/)
  assert.match(source, /REMOVE_HIDDEN_QUOTA_FRAME/)
  assert.equal(source.includes('CLICK_SETTINGS'), false)
  assert.equal(source.includes('CLICK_QUOTA_CATEGORY'), false)
  assert.equal(source.includes('订阅与额度管理'), true, 'the quota page label is still parsed')
})

test('quota labels distinguish low, low-ish, moderate and plenty', () => {
  const low = quotas.normalizeManualQuota('dsh', { remaining: 4, total: 100, unit: '%' })
  const lowish = quotas.normalizeManualQuota('dsh', { remaining: 10, total: 100, unit: '%' })
  const moderate = quotas.normalizeManualQuota('dsh', { remaining: 30, total: 100, unit: '%' })
  const plenty = quotas.normalizeManualQuota('dsh', { remaining: 80, total: 100, unit: '%' })
  assert.equal(low.status, 'low')
  assert.equal(low.statusLabel, '低')
  assert.equal(lowish.status, 'low')
  assert.equal(lowish.statusLabel, '偏低')
  assert.equal(moderate.status, 'ok')
  assert.equal(moderate.statusLabel, '较充足')
  assert.equal(plenty.status, 'ok')
  assert.equal(plenty.statusLabel, '充足')
})

test('WorkBuddy quota auto-refresh is silent and only an explicit manual refresh opens its account menu', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-workbuddy-quota-'))
  const previous = process.env.AGENTHUB_HOME
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '机器', 'state', 'agent-console'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    const project = path.join(root, 'project')
    fs.mkdirSync(project, { recursive: true })
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()
    const cached = quotas.normalizeWorkBuddyQuota({ credits: '100', plan: '标准版' })
    fs.writeFileSync(quotas.quotaFilePath(project), JSON.stringify({
      schemaVersion: 1,
      platforms: { workbuddy: { mode: 'auto', manual: null } },
      auto: { workbuddy: { snapshot: cached, updatedAt: old, attemptedAt: old } },
    }), 'utf8')
    let calls = 0
    const fresh = quotas.normalizeWorkBuddyQuota({ credits: '90', plan: '标准版' })
    const refreshQuota = async () => { calls += 1; return fresh }
    const auto = await quotas.getPlatformQuota(project, 'workbuddy', { autoRefresh: true, refreshQuota })
    assert.equal(calls, 0)
    assert.equal(auto.stale, true)
    const background = await quotas.getPlatformQuota(project, 'workbuddy', { refresh: true, refreshQuota })
    assert.equal(calls, 0, 'a background/MCP refresh must not operate the WorkBuddy account menu')
    assert.equal(background.credits, 100)
    const manual = await quotas.getPlatformQuota(project, 'workbuddy', { refresh: true, manualRefresh: true, refreshQuota })
    assert.equal(calls, 1, 'the explicit project-page refresh should still read the real menu')
    assert.equal(manual.credits, 90)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})
