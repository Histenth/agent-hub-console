'use strict'

const { isAutomationReady, openPageSession, chooseDoubaoPageTarget } = require('./platforms.cjs')

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const QUOTA_PAGE_URL = 'https://www.doubao.com/member/quota-management?hide_setting_root_back=1&setting_host_origin=chrome%3A%2F%2Fdoubao-chat&is_setting_iframe=1&locale=zh&platform=desktop'
const INJECT_HIDDEN_QUOTA_FRAME = "(() => { const old = document.querySelector('iframe[data-agenthub-quota-probe]'); if (old) old.remove(); const frame = document.createElement('iframe'); frame.dataset.agenthubQuotaProbe = '1'; frame.style.cssText = 'position:fixed;width:1px;height:1px;left:-10000px;top:-10000px;border:0;visibility:hidden;opacity:0;pointer-events:none'; frame.src = " + JSON.stringify(QUOTA_PAGE_URL) + "; document.body.appendChild(frame); return true; })()"
const REMOVE_HIDDEN_QUOTA_FRAME = "(() => { const frame = document.querySelector('iframe[data-agenthub-quota-probe]'); if (frame) frame.remove(); return true; })()"
const READ_QUOTA = "(() => {\n  const text = String(document.body && (document.body.innerText || document.body.textContent) || '').trim();\n  if (!text) return null;\n  const lines = text.split(String.fromCharCode(10)).map(line => line.trim()).filter(Boolean);\n  let credits = null;\n  const label = lines.indexOf('可用额度');\n  if (label >= 0) {\n    for (const line of lines.slice(label + 1)) {\n      const normalized = line.split(',').join('').trim();\n      if (normalized && Number.isFinite(Number(normalized))) { credits = normalized; break; }\n    }\n  }\n  if (!credits) {\n    const match = text.match(/可用额度[\\s:：]*([0-9][0-9,]*)/);\n    if (match) credits = match[1].split(',').join('');\n  }\n  if (!credits) return null;\n  const at = text.indexOf('可用额度');\n  let plan = at > 0 ? text.slice(0, at) : '';\n  const cut = plan.lastIndexOf('订阅与额度管理');\n  if (cut >= 0) plan = plan.slice(0, cut);\n  plan = plan.replace(/\\s+/g, ' ').trim();\n  if (plan.length > 40) plan = plan.slice(-40);\n  return { credits, plan: plan || null };\n})()"

async function listTargets(port) {
  const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })
  if (!response.ok) throw new Error('豆包调试端口列表读取失败：HTTP ' + response.status)
  const targets = await response.json()
  return Array.isArray(targets) ? targets : []
}

function quotaTarget(targets) {
  return (Array.isArray(targets) ? targets : []).find(item => item && item.webSocketDebuggerUrl && String(item.url || '').includes('/member/quota-management'))
}

async function waitForQuotaTarget(port, attempts = 60) {
  for (let index = 0; index < attempts; index += 1) {
    const found = quotaTarget(await listTargets(port))
    if (found) return found
    await sleep(200)
  }
  return null
}

/**
 * Read Doubao's available credit from its quota-management iframe.
 *
 * If the settings iframe is not already loaded, mount the same page in a
 * hidden background iframe. This never opens or clicks the settings UI, and
 * the temporary frame is removed immediately after the read.
 */
async function readDoubaoQuota(port = 9334) {
  if (!(await isAutomationReady('doubao'))) throw new Error('豆包未以自动化模式运行，无法读取额度')
  let target = quotaTarget(await listTargets(port))
  let main = null
  let createdFrame = false
  try {
    if (!target) {
      main = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
      await main.evaluate(INJECT_HIDDEN_QUOTA_FRAME)
      createdFrame = true
      target = await waitForQuotaTarget(port)
      if (!target) throw new Error('豆包额度页面未能在后台加载')
    }
    const iframe = await openPageSession(port, { chooseTarget: () => target })
    try {
      let value = null
      for (let index = 0; index < 40 && !value; index += 1) {
        value = await iframe.evaluate(READ_QUOTA)
        if (!value) await sleep(200)
      }
      if (!value) throw new Error('豆包额度页面没有显示可用额度')
      return { ok: true, credits: value.credits, plan: value.plan }
    } finally { iframe.close() }
  } finally {
    if (createdFrame && main) { try { await main.evaluate(REMOVE_HIDDEN_QUOTA_FRAME) } catch {} }
    if (main) main.close()
  }
}

module.exports = { readDoubaoQuota, READ_QUOTA, INJECT_HIDDEN_QUOTA_FRAME, REMOVE_HIDDEN_QUOTA_FRAME }
