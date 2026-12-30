'use strict'

// Quota snapshots shared by the desktop UI and the main Agent's MCP tools.
// Manual values and cached adapter reads live in the AgentHub machine state, so
// they are shared across projects while raw platform credentials stay in the
// platform itself.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { resolveAgentHubHome } = require('./knowledge.cjs')
const { isAutomationReady, readWorkBuddyQuota } = require('./platforms.cjs')
const { readCodexQuota } = require('./codex-quota.cjs')
const { readDoubaoQuota } = require('./doubao-quota.cjs')
const { assertTempProjectStorageIsolation } = require('./qa-isolation.cjs')

const PLATFORM_IDS = ['dsh', 'codex', 'workbuddy', 'doubao']
const PLATFORM_NAMES = { dsh: 'DeepSeek Harness', codex: 'Codex', workbuddy: 'WorkBuddy', doubao: '豆包' }
const DEFAULT_MODES = { dsh: 'unknown', codex: 'auto', workbuddy: 'auto', doubao: 'unknown' }
// WorkBuddy needs to open and click its account menu to read credits. Keep its
// cache fresh for a day and never refresh it from background timers; only the
// explicit project-page refresh may operate that UI. Doubao reads a hidden
// iframe and is safe to refresh automatically.
const AUTO_TTL_MS = { dsh: 60 * 1000, workbuddy: 24 * 60 * 60 * 1000, codex: 5 * 60 * 1000, doubao: 90 * 1000 }
const LOW_THRESHOLD = 15
const LOW_CREDITS_THRESHOLD = 10
const inFlightRefreshes = new Map()
const MANUAL_TTL_DEFAULT_MS = 24 * 60 * 60 * 1000
function manualTtlMs() {
  const value = Number(process.env.AGENTHUB_MANUAL_QUOTA_TTL_MS)
  return Number.isFinite(value) && value > 0 ? Math.min(value, 365 * 24 * 60 * 60 * 1000) : MANUAL_TTL_DEFAULT_MS
}
const STATUS_LABELS = { ok: '充足', low: '偏低', empty: '耗尽', unknown: '未知', error: '读取失败' }
const LOW_CRITICAL_CREDITS = LOW_CREDITS_THRESHOLD / 2
const LOW_CRITICAL_PERCENT = 5
const PLENTY_PERCENT = 50
const PLENTY_CREDITS = 50

function nowIso() { return new Date().toISOString() }
function finiteNumber(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(String(value).replace(/,/g, ''))
  return Number.isFinite(number) ? number : null
}
function clampPercent(value) {
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  return Math.max(0, Math.min(100, number))
}
function formatNumber(value, digits = 2) {
  const number = Number(value)
  if (!Number.isFinite(number)) return ''
  return number.toLocaleString('zh-CN', { maximumFractionDigits: digits, minimumFractionDigits: 0 })
}
function toIso(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  const date = Number.isFinite(number) ? new Date(number < 1e12 ? number * 1000 : number) : new Date(value)
  return Number.isFinite(date.getTime()) ? date.toISOString() : null
}
function quotaFilePath(projectRoot) {
  const home = resolveAgentHubHome(projectRoot)
  if (!home) throw new Error('找不到 AgentHub 目录，无法保存平台余额')
  assertTempProjectStorageIsolation(projectRoot, home, '平台额度状态目录')
  return path.join(home, '机器', 'state', 'agent-console', 'quotas.json')
}
function defaultStore() {
  return {
    schemaVersion: 1,
    platforms: Object.fromEntries(PLATFORM_IDS.map(id => [id, { mode: DEFAULT_MODES[id], manual: null }])),
    auto: {},
  }
}
function readStore(projectRoot) {
  const file = quotaFilePath(projectRoot)
  if (!fs.existsSync(file)) return defaultStore()
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) { throw new Error('余额文件无法解析：' + error.message) }
  const store = defaultStore()
  for (const id of PLATFORM_IDS) {
    const item = parsed && parsed.platforms && parsed.platforms[id]
    if (item && typeof item === 'object') {
      store.platforms[id].mode = ['auto', 'manual', 'unknown'].includes(item.mode) ? item.mode : DEFAULT_MODES[id]
      store.platforms[id].manual = item.manual && typeof item.manual === 'object' ? item.manual : null
    }
  }
  if (parsed && parsed.auto && typeof parsed.auto === 'object') store.auto = parsed.auto
  return store
}
function writeStore(projectRoot, store) {
  const file = quotaFilePath(projectRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(temp, JSON.stringify(store, null, 2) + '\n', 'utf8')
  try { fs.renameSync(temp, file) } catch (error) { try { fs.rmSync(temp, { force: true }) } catch {}; throw error }
}

function quotaLockFile(projectRoot) { return quotaFilePath(projectRoot) + '.lock' }
function withQuotaLock(projectRoot, work) {
  const file = quotaFilePath(projectRoot)
  const lockFile = quotaLockFile(projectRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const started = Date.now()
  let fd = null
  while (fd === null) {
    try { fd = fs.openSync(lockFile, 'wx') } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 30000) { fs.rmSync(lockFile, { force: true }); continue } } catch {}
      if (Date.now() - started > 2000) throw new Error('平台余额正被另一个操作更新，请稍后重试')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    try { fs.writeFileSync(fd, String(process.pid)) } catch {}
    return work()
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.rmSync(lockFile, { force: true }) } catch {}
  }
}
function quotaForConfiguredMode(platformId, entry) {
  if (entry && entry.mode === 'manual') return entry.manual ? withComputedStatus({ ...entry.manual, mode: 'manual' }) : unknownSnapshot(platformId, '尚未填写手动余额')
  if (entry && entry.mode === 'unknown') return unknownSnapshot(platformId, entry.manual ? '当前来源设为未知（手动值与自动值均未启用）' : '未配置余额来源')
  return null
}
function statusLabel(status) { return STATUS_LABELS[status] || '未知' }

function quotaAvailablePercent(snapshot) {
  const direct = finiteNumber(snapshot && snapshot.remainingPercent)
  if (direct !== null) return clampPercent(direct)
  const windows = snapshot && Array.isArray(snapshot.windows) ? snapshot.windows : []
  const values = windows.map(window => finiteNumber(window && window.remainingPercent)).filter(value => value !== null)
  return values.length ? clampPercent(Math.min(...values)) : null
}

function quotaAvailableAbsolute(snapshot) {
  const credits = finiteNumber(snapshot && snapshot.credits)
  if (credits !== null) return credits
  return finiteNumber(snapshot && snapshot.remaining)
}

/** Keep the gate status (ok/low/empty) but show four readable balance levels. */
function amountStatusLabel(snapshot, status) {
  const percent = quotaAvailablePercent(snapshot)
  const absolute = quotaAvailableAbsolute(snapshot)
  if (status === 'low') {
    if (percent !== null) return percent <= LOW_CRITICAL_PERCENT ? '低' : '偏低'
    if (absolute !== null) return absolute <= LOW_CRITICAL_CREDITS ? '低' : '偏低'
    return '偏低'
  }
  if (status === 'ok') {
    if (percent !== null) return percent < PLENTY_PERCENT ? '较充足' : '充足'
    if (absolute !== null) return absolute < PLENTY_CREDITS ? '较充足' : '充足'
    return '充足'
  }
  return statusLabel(status)
}

function windowLabel(durationMins, fallback) {
  const minutes = Number(durationMins)
  if (!Number.isFinite(minutes) || minutes <= 0) return fallback
  if (minutes === 300) return '5 小时窗口'
  if (minutes === 10080) return '周窗口'
  if (minutes < 60) return Math.round(minutes) + ' 分钟窗口'
  return Math.round(minutes / 60) + ' 小时窗口'
}

function dshBalanceFilePath() {
  const configured = process.env.AGENTHUB_DSH_BALANCE_FILE
  if (configured) return path.resolve(configured)
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'AgentHub Console', 'dsh-account-balance.json')
}

function dshWalletSum(list, currency) {
  let total = 0
  for (const wallet of Array.isArray(list) ? list : []) {
    if (!wallet || wallet.currency !== currency) continue
    const value = finiteNumber(wallet.balance)
    if (value === null) return null
    total += value
  }
  return total
}

function normalizeDshQuota(data) {
  const fetchedAt = Date.parse(data && data.fetchedAt ? data.fetchedAt : '')
  const currencies = [...new Set([...(Array.isArray(data && data.value) ? data.value : []), ...(Array.isArray(data && data.bonusWallets) ? data.bonusWallets : [])]
    .map(wallet => wallet && wallet.currency)
    .filter(currency => currency === 'CNY' || currency === 'USD'))]
  if (!currencies.length) throw new Error('DSH 余额桥接没有可显示的钱包')
  if (currencies.length > 1) throw new Error('DSH 钱包包含多个币种，暂不能自动合并显示')
  const currency = currencies[0]
  const recharged = dshWalletSum(data.value, currency)
  const bonus = dshWalletSum(data.bonusWallets, currency)
  if (recharged === null || bonus === null) throw new Error('DSH 余额桥接包含无效金额')
  const credits = recharged + bonus
  return withComputedStatus({
    platformId: 'dsh', source: 'dsh-account-bridge', sourceLabel: '自动读取 · DSH 账户钱包', mode: 'auto', kind: 'credits', unit: currency,
    credits, remaining: credits, total: null, remainingPercent: null, plan: null, windows: [], resetsAt: null,
    updatedAt: Number.isFinite(fetchedAt) ? new Date(fetchedAt).toISOString() : nowIso(),
    error: null,
    note: '充值 ' + formatNumber(recharged) + ' ' + currency + '；赠金 ' + formatNumber(bonus) + ' ' + currency,
  })
}

function readDshQuota(options = {}) {
  const file = options.file || dshBalanceFilePath()
  let raw
  try { raw = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error('尚未收到 DSH 账户余额桥接数据；请确认 DSH 正在运行并已安装余额桥接插件')
    throw new Error('无法读取 DSH 余额桥接数据：' + (error && error.message ? error.message : String(error)))
  }
  let data
  try { data = JSON.parse(raw) } catch { throw new Error('DSH 余额桥接文件无法解析') }
  if (!data || data.schemaVersion !== 1 || data.source !== 'dsh-account') throw new Error('DSH 余额桥接文件格式无效')
  if (data.status === 'signed_out') throw new Error('DSH 当前未登录，无法读取账户余额')
  if (data.status === 'failed') throw new Error('DSH 账户余额读取失败')
  if (data.status !== 'ready') throw new Error('DSH 余额桥接状态未知')
  const fetchedAt = Date.parse(data.fetchedAt || '')
  if (!Number.isFinite(fetchedAt)) throw new Error('DSH 余额桥接文件缺少读取时间')
  const configured = Number(process.env.AGENTHUB_DSH_BALANCE_MAX_AGE_MS)
  const maxAge = Number.isFinite(configured) && configured > 0 ? configured : 3 * 60 * 1000
  if (Date.now() - fetchedAt > maxAge) throw new Error('DSH 余额桥接数据已过期；请确认 DSH 正在运行且桥接插件已加载')
  return normalizeDshQuota(data)
}

function withComputedStatus(snapshot, now = Date.now()) {
  const next = { ...snapshot }
  const stale = Boolean(next.stale)
  let status = 'unknown'
  let summary = '未知'
  if (next.source === 'manual') {
    const resetPassed = next.resetsAt ? Date.parse(next.resetsAt) <= now : false
    const updatedMs = Date.parse(next.updatedAt || '')
    const tooOld = !Number.isFinite(updatedMs) || now - updatedMs > manualTtlMs()
    if (resetPassed) {
      status = 'unknown'
      next.stale = true
      next.note = next.note ? next.note + '（已过重置时间，请核实）' : '已过重置时间，请核实余额'
    } else if (tooOld) {
      status = 'unknown'
      next.stale = true
      next.note = next.note ? next.note + '（手动余额已超过时效未更新，请核实）' : '手动余额已超过时效未更新，请核实余额'
    } else if (next.remaining === null || next.remaining === undefined) {
      status = 'unknown'
    } else if (next.remaining <= 0) {
      status = 'empty'
    } else {
      const creditsLike = next.unit !== '%' && /积分|credit/i.test(String(next.unit || ''))
      const percentLow = next.remainingPercent !== null && next.remainingPercent !== undefined && next.remainingPercent <= LOW_THRESHOLD
      const absoluteLow = creditsLike && next.remaining !== null && next.remaining !== undefined && next.remaining <= LOW_CREDITS_THRESHOLD
      status = percentLow || absoluteLow ? 'low' : 'ok'
    }
    if (next.remaining === null || next.remaining === undefined) summary = '未填写'
    else {
      summary = formatNumber(next.remaining) + ' ' + (next.unit || '')
      if (next.total !== null && next.total !== undefined) summary += ' / ' + formatNumber(next.total) + ' ' + (next.unit || '')
      if (next.remainingPercent !== null && next.remainingPercent !== undefined) summary += '（剩余 ' + Math.round(next.remainingPercent) + '%）'
      else if ((next.total === null || next.total === undefined) && next.unit !== '%' && /积分|credit/i.test(String(next.unit || ''))) summary += '（未填总额，按 ≤' + LOW_CREDITS_THRESHOLD + ' 积分预警）'
    }
  } else if (next.kind === 'windows' && Array.isArray(next.windows) && next.windows.length) {
    if (next.ordinaryUsageAllowed === false || next.rateLimitReachedType || next.spendControlReached === true) status = 'empty'
    else if (next.windows.some(window => window.remainingPercent <= 0)) status = 'empty'
    else if (next.windows.some(window => window.remainingPercent <= LOW_THRESHOLD)) status = 'low'
    else status = 'ok'
    summary = next.windows.map(window => window.label + ' 剩余 ' + Math.round(window.remainingPercent) + '%').join(' · ')
  } else if (next.kind === 'credits') {
    const credits = finiteNumber(next.credits)
    const blocked = next.ordinaryUsageAllowed === false || Boolean(next.rateLimitReachedType) || next.spendControlReached === true
    if (blocked) status = 'empty'
    else if (credits === null) status = next.error ? 'error' : 'unknown'
    else if (credits <= 0) status = 'empty'
    else if (credits <= LOW_CREDITS_THRESHOLD) status = 'low'
    else status = 'ok'
    summary = credits === null ? (next.error ? '读取失败' : '未知') : formatNumber(credits) + ' ' + (next.unit || '积分')
    if (next.plan) summary += ' · ' + next.plan
    if (blocked) summary += ' · 已触限或不可用'
  } else {
    // No windows and no credits numbers. An explicitly-disabled platform must
    // still be treated as blocked, not "unknown": the disabled flag is
    // authoritative even when there is no numeric window/credit value to show.
    const blocked = next.ordinaryUsageAllowed === false || Boolean(next.rateLimitReachedType) || next.spendControlReached === true
    if (blocked) status = 'empty'
    else status = next.error ? 'error' : 'unknown'
    summary = blocked ? '已禁用或触限' : (next.error ? '读取失败' : '未知')
  }
  if (next.error && status !== 'empty') next.stale = true
  next.status = status
  next.statusLabel = next.stale && status !== 'error' && status !== 'empty' ? '待核实' : amountStatusLabel(next, status)
  next.summary = summary
  if (stale) next.stale = true
  return next
}

function normalizeWorkBuddyQuota(raw) {
  const credits = finiteNumber(raw && raw.credits)
  return withComputedStatus({
    platformId: 'workbuddy',
    source: 'workbuddy-adapter',
    sourceLabel: '自动读取 · WorkBuddy 账号菜单',
    mode: 'auto',
    kind: 'credits',
    unit: '积分',
    credits,
    remaining: credits,
    total: null,
    remainingPercent: null,
    plan: raw && raw.plan ? String(raw.plan) : null,
    windows: [],
    resetsAt: null,
    updatedAt: nowIso(),
    error: null,
  })
}

function normalizeCodexQuota(payload) {
  const rate = payload && payload.rateLimits && typeof payload.rateLimits === 'object' ? payload.rateLimits : {}
  const windows = []
  for (const [key, fallback] of [['primary', '主窗口'], ['secondary', '次窗口']]) {
    const item = rate[key]
    if (!item || !Number.isFinite(Number(item.usedPercent))) continue
    const used = clampPercent(item.usedPercent)
    windows.push({
      id: key,
      label: windowLabel(item.windowDurationMins, fallback),
      usedPercent: used,
      remainingPercent: clampPercent(100 - used),
      resetsAt: toIso(item.resetsAt),
      durationMins: Number.isFinite(Number(item.windowDurationMins)) ? Number(item.windowDurationMins) : null,
    })
  }
  const creditsRaw = rate.credits && typeof rate.credits === 'object' ? rate.credits : null
  const credits = creditsRaw ? finiteNumber(creditsRaw.balance) : null
  const kinds = windows.length ? 'windows' : (creditsRaw ? 'credits' : 'unknown')
  return withComputedStatus({
    platformId: 'codex',
    source: 'codex-adapter',
    sourceLabel: '自动读取 · Codex app-server',
    mode: 'auto',
    kind: kinds,
    unit: windows.length ? '%' : 'credits',
    credits,
    remaining: windows.length ? Math.min(...windows.map(window => window.remainingPercent)) : credits,
    remainingPercent: windows.length ? Math.min(...windows.map(window => window.remainingPercent)) : null,
    total: null,
    plan: rate.planType ? String(rate.planType) : null,
    windows,
    resetsAt: windows.map(window => window.resetsAt).filter(Boolean).sort()[0] || null,
    ordinaryUsageAllowed: payload && payload.ordinaryUsageAllowed !== undefined ? payload.ordinaryUsageAllowed : null,
    rateLimitReachedType: rate.rateLimitReachedType || null,
    spendControlReached: rate.spendControlReached === true,
    updatedAt: nowIso(),
    error: null,
  })
}

function normalizeDoubaoQuota(raw) {
  const credits = finiteNumber(raw && raw.credits)
  return withComputedStatus({
    platformId: 'doubao', source: 'doubao-adapter', sourceLabel: '自动读取 · 豆包额度管理', mode: 'auto', kind: 'credits', unit: '额度',
    credits, remaining: credits, total: null, remainingPercent: null, plan: raw && raw.plan ? String(raw.plan) : null,
    windows: [], resetsAt: null, updatedAt: nowIso(), error: null,
  })
}

function normalizeManualQuota(platformId, input = {}) {
  const remaining = finiteNumber(input.remaining)
  const total = finiteNumber(input.total)
  const unit = String(input.unit || '积分').trim().slice(0, 24) || '积分'
  const resetsAt = input.resetsAt ? toIso(input.resetsAt) : null
  if (input.resetsAt && !resetsAt) throw new Error('重置时间格式无效')
  const remainingPercent = unit === '%' ? clampPercent(remaining) : (remaining !== null && total !== null && total > 0 ? clampPercent(remaining / total * 100) : null)
  return withComputedStatus({
    platformId,
    source: 'manual',
    sourceLabel: '手动录入',
    mode: 'manual',
    kind: 'manual',
    unit,
    remaining,
    total,
    remainingPercent,
    credits: null,
    plan: null,
    windows: [],
    resetsAt,
    note: input.note ? String(input.note).trim().slice(0, 300) : null,
    updatedAt: nowIso(),
    error: null,
  })
}

function unknownSnapshot(platformId, reason) {
  return withComputedStatus({
    platformId,
    source: 'unknown',
    sourceLabel: '未配置',
    mode: 'unknown',
    kind: 'unknown',
    unit: '',
    credits: null,
    remaining: null,
    total: null,
    remainingPercent: null,
    plan: null,
    windows: [],
    resetsAt: null,
    note: reason || null,
    updatedAt: nowIso(),
    error: null,
  })
}

function supersededRefreshSnapshot(store, platformId) {
  const prior = store.auto[platformId] && typeof store.auto[platformId] === 'object' ? store.auto[platformId] : {}
  const cached = prior.snapshot || null
  if (cached) {
    const ttl = AUTO_TTL_MS[platformId] || 0
    const completed = Number(prior.requestSeq) === Number(prior.completedSeq)
    const age = Date.now() - Date.parse(prior.updatedAt || 0)
    return withComputedStatus({ ...cached, mode: 'auto', stale: Boolean(cached.stale) || !completed || age > ttl })
  }
  return withComputedStatus({
    platformId,
    source: platformId + '-adapter',
    sourceLabel: '自动读取',
    mode: 'auto',
    kind: 'unknown',
    unit: '',
    credits: null,
    remaining: null,
    total: null,
    remainingPercent: null,
    plan: null,
    windows: [],
    resetsAt: null,
    updatedAt: null,
    note: '余额正在更新，请稍后重试',
    error: null,
  })
}

async function refreshPlatformQuotaInner(projectRoot, platformId, options = {}) {
  // Reserve a durable request sequence under the lock. Platform queries never
  // run under the lock; they must not hold up manual edits or other platforms.
  const request = withQuotaLock(projectRoot, () => {
    const store = readStore(projectRoot)
    const entry = store.platforms[platformId] || { mode: DEFAULT_MODES[platformId] || 'unknown', manual: null }
    const configured = quotaForConfiguredMode(platformId, entry)
    if (configured) return { configured }
    const prior = store.auto[platformId] && typeof store.auto[platformId] === 'object' ? store.auto[platformId] : {}
    const requestSeq = (Number(prior.requestSeq) || 0) + 1
    store.auto[platformId] = { ...prior, requestSeq, requestedAt: nowIso() }
    writeStore(projectRoot, store)
    return { requestSeq }
  })
  if (request.configured) return request.configured
  const requestSeq = request.requestSeq
  const loadDsh = typeof options.readDshQuota === 'function' ? options.readDshQuota : readDshQuota
  const loadDoubao = typeof options.readDoubaoQuota === 'function' ? options.readDoubaoQuota : readDoubaoQuota
  const loadWorkBuddy = typeof options.readWorkBuddyQuota === 'function' ? options.readWorkBuddyQuota : readWorkBuddyQuota
  const loadCodex = typeof options.readCodexQuota === 'function' ? options.readCodexQuota : readCodexQuota
  try {
    let snapshot
    if (platformId === 'dsh') {
      snapshot = loadDsh()
    } else if (platformId === 'workbuddy') {
      if (!(await isAutomationReady('workbuddy'))) throw new Error('WorkBuddy 未以自动化模式运行，无法读取积分余额')
      snapshot = normalizeWorkBuddyQuota(await loadWorkBuddy(9333))
    } else if (platformId === 'doubao') {
      if (!(await isAutomationReady('doubao'))) throw new Error('豆包未以自动化模式运行，无法读取额度')
      snapshot = normalizeDoubaoQuota(await loadDoubao(9334))
    } else if (platformId === 'codex') {
      snapshot = normalizeCodexQuota(await loadCodex({ timeoutMs: options.timeoutMs || 18000 }))
    } else {
      throw new Error('该平台尚未接入自动余额适配器')
    }
    return withQuotaLock(projectRoot, () => {
      const latest = readStore(projectRoot)
      const current = latest.platforms[platformId] || { mode: DEFAULT_MODES[platformId] || 'unknown', manual: null }
      // If the user switched this platform to manual/unknown while the query
      // was running, discard the stale auto snapshot and honor the new mode.
      const configuredNow = quotaForConfiguredMode(platformId, current)
      const prior = latest.auto[platformId] && typeof latest.auto[platformId] === 'object' ? latest.auto[platformId] : {}
      if (configuredNow) {
        // The user switched to manual/unknown while this query was in flight.
        // Do not store the stale auto result, but do clear this request's pending
        // marker so switching back to auto does not show a phantom refresh.
        if (Number(prior.requestSeq) === requestSeq) {
          latest.auto[platformId] = { ...prior, completedSeq: requestSeq }
          writeStore(projectRoot, latest)
        }
        return configuredNow
      }
      // A newer refresh started while this query was in flight. The older
      // result must never overwrite the newer request or its completed value.
      if (Number(prior.requestSeq) !== requestSeq) return supersededRefreshSnapshot(latest, platformId)
      latest.auto[platformId] = { ...prior, snapshot, updatedAt: nowIso(), attemptedAt: nowIso(), requestSeq, completedSeq: requestSeq }
      writeStore(projectRoot, latest)
      return snapshot
    })
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    return withQuotaLock(projectRoot, () => {
      const latest = readStore(projectRoot)
      const current = latest.platforms[platformId] || { mode: DEFAULT_MODES[platformId] || 'unknown', manual: null }
      const configuredNow = quotaForConfiguredMode(platformId, current)
      const prior = latest.auto[platformId] && typeof latest.auto[platformId] === 'object' ? latest.auto[platformId] : {}
      if (configuredNow) {
        if (Number(prior.requestSeq) === requestSeq) {
          latest.auto[platformId] = { ...prior, completedSeq: requestSeq }
          writeStore(projectRoot, latest)
        }
        return configuredNow
      }
      if (Number(prior.requestSeq) !== requestSeq) return supersededRefreshSnapshot(latest, platformId)
      const cached = prior && prior.snapshot ? prior.snapshot : null
      // Preserve the last successful numbers for reference, but persist the
      // failure with them. A later read must not turn the failed refresh back
      // into a fresh-looking 'ok' balance just because updatedAt is still young.
      const failed = withComputedStatus(cached
        ? { ...cached, mode: 'auto', stale: true, error: message }
        : {
          platformId,
          source: platformId + '-adapter',
          sourceLabel: '自动读取失败',
          mode: 'auto',
          kind: 'unknown',
          unit: '',
          credits: null,
          remaining: null,
          total: null,
          remainingPercent: null,
          plan: null,
          windows: [],
          resetsAt: null,
          updatedAt: null,
          error: message,
        })
      latest.auto[platformId] = { ...(prior || {}), attemptedAt: nowIso(), snapshot: failed, requestSeq, completedSeq: requestSeq }
      writeStore(projectRoot, latest)
      return failed
    })
  }
}

async function refreshPlatformQuota(projectRoot, platformId, options = {}) {
  // In one process, coalesce refreshes of the same file and platform so two
  // callers cannot operate WorkBuddy's shared account menu at the same time.
  // The durable ordering guard below still protects separate refresh cycles
  // (and other processes); tests can opt out to exercise it deterministically.
  const singleFlight = options.singleFlight !== false
  if (!singleFlight) return refreshPlatformQuotaInner(projectRoot, platformId, options)
  const key = quotaFilePath(projectRoot) + '|' + platformId
  const pending = inFlightRefreshes.get(key)
  if (pending) return pending
  const promise = refreshPlatformQuotaInner(projectRoot, platformId, options)
  inFlightRefreshes.set(key, promise)
  try { return await promise } finally { if (inFlightRefreshes.get(key) === promise) inFlightRefreshes.delete(key) }
}

async function getPlatformQuota(projectRoot, platformId, options = {}) {
  if (!PLATFORM_IDS.includes(platformId)) throw new Error('未知平台：' + platformId)
  const store = readStore(projectRoot)
  const entry = store.platforms[platformId] || { mode: DEFAULT_MODES[platformId], manual: null }
  if (entry.mode === 'manual') return entry.manual ? withComputedStatus({ ...entry.manual, mode: 'manual' }) : unknownSnapshot(platformId, '尚未填写手动余额')
  if (entry.mode === 'unknown') return unknownSnapshot(platformId, entry.manual ? '当前来源设为未知（手动值与自动值均未启用）' : '未配置余额来源')
  const refreshQuota = typeof options.refreshQuota === 'function' ? options.refreshQuota : refreshPlatformQuota
  if (platformId === 'workbuddy' && options.refresh === true && options.manualRefresh !== true) {
    options = { ...options, refresh: false, autoRefresh: false }
  }
  if (options.refresh === true) return refreshQuota(projectRoot, platformId, options)
  const cache = store.auto[platformId] || null
  const age = cache ? Date.now() - Date.parse(cache.updatedAt || 0) : Infinity
  const attemptedAge = cache ? Date.now() - Date.parse(cache.attemptedAt || cache.updatedAt || 0) : Infinity
  const ttl = AUTO_TTL_MS[platformId] || 0
  const autoRefreshable = platformId === 'dsh' || platformId === 'codex' || platformId === 'doubao'
  if (options.autoRefresh && autoRefreshable && ttl > 0 && (!cache || (age > ttl && attemptedAge > ttl))) {
    if (platformId === 'dsh' || platformId === 'codex') return refreshQuota(projectRoot, platformId, options)
    try { if (await isAutomationReady(platformId)) return refreshQuota(projectRoot, platformId, options) } catch {}
  }
  const pending = cache && Number(cache.requestSeq) > Number(cache.completedSeq || 0)
  if (cache && cache.snapshot) return withComputedStatus({ ...cache.snapshot, mode: 'auto', stale: Boolean(cache.snapshot.stale) || age > ttl || pending })
  return withComputedStatus({
    platformId,
    source: platformId + '-adapter',
    sourceLabel: '自动读取',
    mode: 'auto',
    kind: 'unknown',
    unit: '',
    credits: null,
    remaining: null,
    total: null,
    remainingPercent: null,
    plan: null,
    windows: [],
    resetsAt: null,
    updatedAt: null,
    error: null,
  })
}

async function getQuotas(projectRoot, options = {}) {
  const ids = Array.isArray(options.platformIds) && options.platformIds.length ? options.platformIds.filter(id => PLATFORM_IDS.includes(id)) : PLATFORM_IDS
  const platforms = []
  for (const id of ids) {
    try {
      platforms.push(await getPlatformQuota(projectRoot, id, {
        refresh: options.refresh === true,
        autoRefresh: options.autoRefresh !== false,
        ...(options.manualRefresh === true ? { manualRefresh: true } : {}),
      }))
    } catch (error) {
      platforms.push(withComputedStatus({
        platformId: id, source: 'unknown', sourceLabel: '读取失败', mode: 'unknown', kind: 'unknown', unit: '', credits: null, remaining: null, total: null, remainingPercent: null, plan: null, windows: [], resetsAt: null, updatedAt: nowIso(), error: error && error.message ? error.message : String(error),
      }))
    }
  }
  return { projectRoot, storePath: quotaFilePath(projectRoot), updatedAt: nowIso(), platforms }
}

function setQuotaMode(projectRoot, platformId, mode, manualInput) {
  if (!PLATFORM_IDS.includes(platformId)) throw new Error('未知平台：' + platformId)
  if (!['auto', 'manual', 'unknown'].includes(mode)) throw new Error('无效的余额来源模式：' + mode)
  return withQuotaLock(projectRoot, () => {
    const store = readStore(projectRoot)
    const entry = store.platforms[platformId] || (store.platforms[platformId] = { mode: DEFAULT_MODES[platformId], manual: null })
    if (mode === 'manual') {
      const snapshot = normalizeManualQuota(platformId, manualInput || entry.manual || {})
      if (snapshot.remaining === null || (snapshot.unit !== '%' && snapshot.remaining === undefined)) {
        throw new Error('手动余额至少需要填写剩余额度')
      }
      entry.manual = snapshot
    }
    entry.mode = mode
    writeStore(projectRoot, store)
    return entry
  })
}
module.exports = {
  PLATFORM_IDS, PLATFORM_NAMES, DEFAULT_MODES, LOW_THRESHOLD, LOW_CREDITS_THRESHOLD, MANUAL_TTL_DEFAULT_MS, STATUS_LABELS, AUTO_TTL_MS,
  quotaFilePath, defaultStore, readStore, writeStore,
  withComputedStatus, normalizeWorkBuddyQuota, normalizeCodexQuota, normalizeDshQuota, normalizeDoubaoQuota, normalizeManualQuota, readDshQuota, dshBalanceFilePath,
  unknownSnapshot, refreshPlatformQuota, getPlatformQuota, getQuotas, setQuotaMode, statusLabel,
}
