import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const name = 'agenthub-dsh-account-balance'
export const inject = ['deepseekAccount']

function outputFile(config) {
  const configured = config && config.outputFile ? String(config.outputFile) : (process.env.AGENTHUB_DSH_BALANCE_FILE || '')
  if (configured) return path.resolve(configured)
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'AgentHub Console', 'dsh-account-balance.json')
}

function installedVersion() {
  try {
    const manifest = path.join(process.env.DSH_INSTALL_DIR || '', 'package.json')
    const version = JSON.parse(fs.readFileSync(manifest, 'utf8')).version
    if (typeof version === 'string' && version.trim()) return version.trim()
  } catch {}
  return '0.4.0'
}

function wallets(list) {
  if (!Array.isArray(list)) return []
  return list.filter(item => item && typeof item === 'object' && (item.currency === 'CNY' || item.currency === 'USD') && typeof item.balance === 'string').map(item => ({ currency: item.currency, balance: item.balance }))
}

export function apply(ctx, config = {}) {
  const file = outputFile(config)
  const refreshMs = Math.max(10000, Math.min(60 * 60 * 1000, Number(config && config.refreshIntervalMs) || 60000))
  const version = installedVersion()
  let stopped = false
  let running = false
  const write = (payload) => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      const temp = file + '.tmp-' + process.pid + '-' + Date.now()
      fs.writeFileSync(temp, JSON.stringify(payload, null, 2) + '\n', 'utf8')
      fs.renameSync(temp, file)
    } catch {}
  }
  const refresh = async () => {
    if (stopped || running) return
    running = true
    const fetchedAt = new Date().toISOString()
    try {
      const balance = await ctx.deepseekAccount.getBalance({ version, locale: 'zh-CN', timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 })
      if (!balance) { write({ schemaVersion: 1, source: 'dsh-account', status: 'signed_out', fetchedAt, value: [], bonusWallets: [] }); return }
      if (balance.status === 'failed') { write({ schemaVersion: 1, source: 'dsh-account', status: 'failed', fetchedAt, value: [], bonusWallets: [] }); return }
      if (balance.status !== 'ready') { write({ schemaVersion: 1, source: 'dsh-account', status: 'failed', fetchedAt, value: [], bonusWallets: [] }); return }
      write({ schemaVersion: 1, source: 'dsh-account', status: 'ready', fetchedAt, value: wallets(balance.value), bonusWallets: wallets(balance.bonusWallets) })
    } catch {
      write({ schemaVersion: 1, source: 'dsh-account', status: 'failed', fetchedAt, value: [], bonusWallets: [] })
    } finally {
      running = false
    }
  }
  ctx.effect(() => {
    void refresh()
    const timer = setInterval(() => { void refresh() }, refreshMs)
    return () => { stopped = true; clearInterval(timer) }
  })
}
