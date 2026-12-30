'use strict'

// Multi-platform native AI launchers and (UI automation) CDP adapters.
// Nothing here sets API keys or mirrors platform chats: the actual platform
// app remains the conversation of record. We only launch it with a local
// automation port and, for known adapters, operate its native UI.

const fs = require('node:fs')
const path = require('node:path')
const { spawn } = require('node:child_process')

// Discover native installs from documented environment variables and common
// per-user / Program Files locations. Never hard-code a developer's drive or
// folder; users with custom installs can override the executable in .env.
function uniqueExistingCandidates(list) {
  return [...new Set(list.filter((item) => typeof item === 'string' && item.trim()))]
}
function commonInstallRoots(productNames) {
  const roots = []
  for (const name of productNames) {
    if (process.env.LOCALAPPDATA) {
      roots.push(path.join(process.env.LOCALAPPDATA, 'Programs', name))
      roots.push(path.join(process.env.LOCALAPPDATA, name))
    }
    for (const envName of ['ProgramFiles', 'ProgramFiles(x86)']) {
      if (process.env[envName]) roots.push(path.join(process.env[envName], name))
    }
  }
  return uniqueExistingCandidates(roots)
}

const PLATFORM_DEFINITIONS = [
  {
    id: 'dsh',
    name: 'DeepSeek Harness',
    port: 9336,
    envExe: 'AGENTHUB_DSH_EXE',
    candidates: () => uniqueExistingCandidates([
      process.env.DSH_DESKTOP_ROOT ? path.join(process.env.DSH_DESKTOP_ROOT, 'DeepSeek Harness.exe') : null,
      ...commonInstallRoots(['DeepSeek Harness']).map((root) => path.join(root, 'DeepSeek Harness.exe')),
    ]),
  },
  {
    id: 'codex',
    name: 'Codex',
    port: 9335,
    envExe: 'AGENTHUB_CODEX_EXE',
    candidates: () => {
      const list = []
      if (process.env.AGENTHUB_CODEX_EXE) list.push(process.env.AGENTHUB_CODEX_EXE)
      try {
        const root = 'C:\\Program Files\\WindowsApps'
        const packages = fs.readdirSync(root).filter((name) => name.startsWith('OpenAI.Codex_')).sort().reverse()
        for (const packageName of packages) list.push(path.join(root, packageName, 'app', 'ChatGPT.exe'))
      } catch {}
      return list
    },
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy',
    port: 9333,
    envExe: 'AGENTHUB_WORKBUDDY_EXE',
    candidates: () => {
      const list = []
      if (process.env.AGENTHUB_WORKBUDDY_EXE) list.push(process.env.AGENTHUB_WORKBUDDY_EXE)
      const roots = uniqueExistingCandidates([
        process.env.AGENTHUB_WORKBUDDY_ROOT,
        ...commonInstallRoots(['WorkBuddy']),
      ])
      for (const root of roots) {
        try {
          const versions = fs.readdirSync(path.join(root, 'versions'), { withFileTypes: true })
            .filter((entry) => entry.isDirectory())
            .map((entry) => entry.name)
            .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
          for (const version of versions) list.push(path.join(root, 'versions', version, 'WorkBuddy-app.exe'))
        } catch {}
        list.push(path.join(root, 'WorkBuddy.exe'))
      }
      return list
    },
  },
  {
    id: 'doubao',
    name: '豆包',
    port: 9334,
    envExe: 'AGENTHUB_DOUBAO_EXE',
    candidates: () => uniqueExistingCandidates([
      process.env.AGENTHUB_DOUBAO_EXE,
      ...commonInstallRoots(['Doubao', '豆包']).flatMap((root) => [path.join(root, 'app', 'Doubao.exe'), path.join(root, 'Doubao.exe')]),
    ]),
  },
]

// Roles AgentHub can execute. DSH (ACP) and Codex (official CLI) have
// programmatic main sessions with AgentHub MCP tools. WorkBuddy receives the
// same AgentHub MCP server from its own MCP Hub config; 豆包 runs the AgentHub
// CLI bridge from its local-computer terminal. A platform that can serve both
// roles is never a worker in the same group as its own main.
const ROLE_CAPABILITIES = {
  dsh: { main: true, worker: true, readOnly: false, dispatch: true },
  workbuddy: { main: true, worker: true, readOnly: false, dispatch: true },
  codex: { main: true, worker: true, readOnly: false, dispatch: true },
  doubao: { main: true, worker: true, readOnly: false, dispatch: true },
}

function roleCapabilities(platformId) {
  const capabilities = ROLE_CAPABILITIES[platformId]
  return capabilities ? { ...capabilities } : { main: false, worker: false, readOnly: true }
}

function definition(platformId) {
  return PLATFORM_DEFINITIONS.find((item) => item.id === platformId) || null
}

function resolveExecutable(def, manualPaths = {}) {
  const list = [manualPaths && manualPaths[def.id], process.env[def.envExe], ...def.candidates()].filter(Boolean)
  for (const candidate of list) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate
    } catch {}
  }
  return null
}

function launchEnvironment() {
  // These commands are often spawned from an Electron/DSH subprocess. Do not
  // let that environment turn the platform's Electron binary into plain Node.
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_NO_ATTACH_CONSOLE
  return env
}

async function isAutomationReady(platformId) {
  const def = definition(platformId)
  if (!def) return false
  try {
    const response = await fetch('http://127.0.0.1:' + def.port + '/json/version', {
      signal: AbortSignal.timeout(700),
    })
    if (!response.ok) return false
    const data = await response.json()
    return typeof data.webSocketDebuggerUrl === 'string'
  } catch {
    return false
  }
}

async function listPlatforms(windows = [], manualPaths = {}) {
  return Promise.all(PLATFORM_DEFINITIONS.map(async (def) => {
    const executablePath = resolveExecutable(def, manualPaths)
    const windowOpen = windows.some((item) => item.platformId === def.id)
    return {
      platformId: def.id,
      platformName: def.name,
      installed: Boolean(executablePath),
      executablePath,
      windowOpen,
      automationPort: def.port,
      automationReady: await isAutomationReady(def.id),
      roleCapabilities: roleCapabilities(def.id),
    }
  }))
}

async function launchPlatform(platformId, windows = [], manualPaths = {}) {
  const def = definition(platformId)
  if (!def) throw new Error('不支持的平台：' + platformId)
  const executablePath = resolveExecutable(def, manualPaths)
  if (!executablePath) return {
    platformId,
    launched: false,
    alreadyOpen: false,
    automationReady: false,
    message: '没有找到 ' + def.name + ' 的安装文件。',
  }
  if (await isAutomationReady(platformId)) return {
    platformId,
    launched: false,
    alreadyOpen: true,
    automationReady: true,
    message: def.name + ' 已在运行，自动化端口可用。',
  }
  if (windows.some((item) => item.platformId === platformId)) return {
    platformId,
    launched: false,
    alreadyOpen: true,
    automationReady: false,
    message: def.name + ' 已经打开，但没有启用自动化端口。请先关闭平台，再从这里启动。',
  }
  try {
    const child = spawn(
      executablePath,
      ['--remote-debugging-port=' + def.port, '--no-sandbox'],
      {
        cwd: path.dirname(executablePath),
        detached: true,
        stdio: 'ignore',
        env: launchEnvironment(),
        windowsHide: false,
      },
    )
    child.on('error', () => {})
    child.unref()
  } catch (error) {
    return {
      platformId,
      launched: false,
      alreadyOpen: false,
      automationReady: false,
      message: '启动 ' + def.name + ' 失败：' + error.message,
    }
  }
  return {
    platformId,
    launched: true,
    alreadyOpen: false,
    automationReady: false,
    message: def.name + ' 已启动，正在等待窗口出现。',
  }
}

// Minimal CDP client. It uses Node 22's built-in WebSocket and never writes to
// a platform's own conversation files. Everything happens through the native
// window's renderer, so the platform UI remains the visible working surface.
class CdpSession {
  constructor(ws) {
    this.ws = ws
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Map()
    ws.addEventListener('message', (event) => {
      let message
      try { message = JSON.parse(String(event.data)) } catch { return }
      if (!message.id) {
        if (!message.method) return
        const handlers = this.listeners.get(message.method)
        if (handlers) for (const handler of [...handlers]) {
          try { handler(message.params) } catch {}
        }
        return
      }
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(message.error.message || 'CDP error'))
      else pending.resolve(message.result)
    })
    ws.addEventListener('close', () => {
      for (const pending of this.pending.values()) pending.reject(new Error('CDP connection closed'))
      this.pending.clear()
    })
  }

  send(method, params = {}, timeoutMs = 15000) {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('CDP command timed out: ' + method))
      }, timeoutMs)
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value) },
        reject: (error) => { clearTimeout(timer); reject(error) },
      })
      this.ws.send(JSON.stringify({ id, method, params }))
    })
  }

  on(method, handler) {
    let handlers = this.listeners.get(method)
    if (!handlers) {
      handlers = new Set()
      this.listeners.set(method, handlers)
    }
    handlers.add(handler)
    return () => handlers.delete(handler)
  }

  async evaluate(expression, timeoutMs = 15000) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    }, timeoutMs)
    if (result.exceptionDetails) {
      const detail = result.exceptionDetails.exception && result.exceptionDetails.exception.description
      throw new Error(detail || result.exceptionDetails.text || 'Page evaluation failed')
    }
    return result.result ? result.result.value : undefined
  }

  close() {
    try { this.ws.close() } catch {}
  }
}


/**
 * Pick the page target that belongs to the user's chosen native window. CDP
 * lists utility/blank targets as pages too; never blindly take the first one.
 */
function chooseDoubaoPageTarget(targets) {
  const pages = (Array.isArray(targets) ? targets : [])
    .filter(item => item && item.type === 'page' && item.webSocketDebuggerUrl)
    .filter(item => !/^(data:|about:|devtools:|chrome-extension:)/i.test(String(item.url || '')))
  const byRoute = pages.filter(item => /^doubao:\/\/doubao-chat\//i.test(String(item.url || '')))
  if (byRoute.length === 1) return byRoute[0]
  const byTitle = pages.filter(item => /(^|-\s*)豆包$/.test(String(item.title || '').trim()))
  if (byTitle.length === 1) return byTitle[0]
  if (pages.length === 1) return pages[0]
  throw new Error('检测到 ' + pages.length + ' 个豆包候选页面，无法确定聊天窗口；请只保留一个豆包聊天窗口后重试')
}

function choosePageTarget(targets, preferredTitle = '') {
  const pages = (Array.isArray(targets) ? targets : [])
    .filter(item => item && item.type === 'page' && item.webSocketDebuggerUrl)
    .filter(item => !/^(data:|about:|devtools:|chrome-extension:)/i.test(String(item.url || '')))
  if (!pages.length) throw new Error('没有可用的平台页面目标')
  if (pages.length === 1) return pages[0]
  const wanted = String(preferredTitle || '').trim().toLowerCase()
  if (wanted) {
    const matches = pages.filter(item => String(item.title || '').trim().toLowerCase() === wanted)
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) throw new Error('检测到多个同名候选页面，无法确定目标；请只保留目标窗口后重试')
  }
  throw new Error('检测到 ' + pages.length + ' 个候选页面，无法确定目标；请只保留目标窗口后重试')
}

async function openPageSession(port, options = {}) {
  const response = await fetch('http://127.0.0.1:' + port + '/json/list', { signal: AbortSignal.timeout(2000) })
  if (!response.ok) throw new Error('CDP list failed: HTTP ' + response.status)
  const targets = await response.json()
  const target = typeof options.chooseTarget === 'function' ? options.chooseTarget(targets) : choosePageTarget(targets, options.preferredTitle)
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('打开 CDP 连接超时')), 4000)
    ws.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('打开 CDP 连接失败')) }, { once: true })
  })
  return new CdpSession(ws)
}

async function probeWorkBuddy(port = 9333) {
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    return await session.evaluate(`(() => {
      const input = document.querySelector('[contenteditable="true"][role="textbox"]')
      const send = document.querySelector('button[aria-label="发送"]')
      const route = (location.pathname + ' ' + location.hash).match(new RegExp('(?:^|/)(?:conversation|task)/([A-Za-z0-9_-]{1,128})'))
      const selectedConversation = document.querySelector('.conversation-agent-card[data-selected="true"]')
        || document.querySelector('[data-conversation-id][data-selected="true"]')
      const sessionId = selectedConversation ? selectedConversation.getAttribute('data-conversation-id') : (route ? route[1] : null)
      const responses = [...document.querySelectorAll('.cr-agent__content')]
      const last = responses[responses.length - 1]
      return {
        title: document.title,
        sessionId,
        hasInput: Boolean(input),
        hasSendButton: Boolean(send),
        responseCount: responses.length,
        lastResponse: last ? String(last.innerText || '').trim() : '',
      }
    })()`)
  } finally {
    session.close()
  }
}

async function readWorkBuddy(port = 9333) {
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    return await session.evaluate(`(() => {
      const responses = [...document.querySelectorAll('.cr-agent__content')].map(el => String(el.innerText || '').trim()).filter(Boolean)
      const selfMessages = [...document.querySelectorAll('.cr-self-message')].map(el => String(el.innerText || '').trim()).filter(Boolean)
      const agentElements = [...document.querySelectorAll('.cr-agent')]
      const lastAgent = agentElements[agentElements.length - 1]
      const input = document.querySelector('[contenteditable="true"][role="textbox"]')
      const route = (location.pathname + ' ' + location.hash).match(new RegExp('(?:^|/)(?:conversation|task)/([A-Za-z0-9_-]{1,128})'))
      const selectedConversation = document.querySelector('[data-conversation-id][data-selected="true"]')
      const sessionId = route ? route[1] : (selectedConversation ? selectedConversation.getAttribute('data-conversation-id') : null)
      return {
        title: document.title,
        sessionId,
        hasInput: Boolean(input),
        agentCount: responses.length,
        lastResponse: responses[responses.length - 1] || '',
        lastUserMessage: selfMessages[selfMessages.length - 1] || '',
        lastAgentStatus: lastAgent ? String(lastAgent.innerText || '') : '',
      }
    })()`)
  } finally {
    session.close()
  }
}


/**
 * Read the platform's real conversation in document order. This is a read-only
 * projection of the platform UI; nothing is copied into a second transcript
 * store. The platform remains the conversation of record.
 */
function workBuddySessionIdFromLocation(pathname, hash = '') {
  const match = String(pathname || '').concat(' ', String(hash || '')).match(/(?:^|\/)(?:conversation|task)\/([\w-]{1,128})/)
  return match ? match[1] : null
}

async function readWorkBuddyConversation(port = 9333) {
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    return await session.evaluate(String.raw`(() => {
      const clean = (value) => String(value || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/\ufeff/g, '')
        .trim()
      const completionStatus = (node) => {
        const statusEl = node.querySelector('.cr-agent__completion-status')
        let value = clean(statusEl ? statusEl.innerText : '')
        if (!value) {
          const content = node.querySelector('.cr-agent__content')
          const text = clean(content ? content.innerText : node.innerText)
          const firstLine = text.split('\n')[0] || ''
          if (/^(已完成|正在|失败|出错|已停止|已取消|已中断)/.test(firstLine)) value = firstLine
        }
        return value
      }
      const route = (location.pathname + ' ' + location.hash).match(new RegExp('(?:^|/)(?:conversation|task)/([A-Za-z0-9_-]{1,128})'))
      const selectedConversation = document.querySelector('[data-conversation-id][data-selected="true"]')
      const sessionId = route ? route[1] : (selectedConversation ? selectedConversation.getAttribute('data-conversation-id') : null)
      const messageNodes = [...document.querySelectorAll('.cr-agent, .cr-self-message')]
      const messages = []
      for (const node of messageNodes) {
        let role = 'user'
        let raw = ''
        let status = ''
        let id = node.getAttribute('data-message-id') || ''
        if (node.matches('.cr-self-message')) {
          const content = node.querySelector('.cr-self-message__content')
          raw = clean(content ? content.innerText : node.innerText)
        } else {
          role = 'assistant'
          const content = node.querySelector('.cr-agent__content')
          raw = clean(content ? content.innerText : node.innerText)
          id = node.getAttribute('data-message-id') || id
          status = completionStatus(node)
          const firstLine = raw.split('\n')[0] || ''
          if (/^(已完成|正在|失败|出错|已停止|已取消|已中断)(?:\s+\d+(?:\.\d+)?\s*s)?$/.test(firstLine)) {
            if (!status) status = firstLine
            raw = raw.slice(firstLine.length).replace(/^\n+/, '').trim()
          }
        }
        if (raw || status) {
          messages.push({ id: id || ('m-' + messages.length), role, text: raw, status: status || undefined })
        }
      }
      const agents = [...document.querySelectorAll('.cr-agent')]
      const lastAgent = agents[agents.length - 1] || null
      let lastStatus = ''
      if (lastAgent) lastStatus = completionStatus(lastAgent)
      const input = document.querySelector('[contenteditable="true"][role="textbox"]')
      return {
        title: document.title,
        sessionId,
        hasInput: Boolean(input),
        busy: Boolean(lastAgent) && !/^(已完成|失败|出错|已停止|已取消|已中断)/.test(lastStatus),
        lastAgentStatus: lastStatus,
        messages,
      }
    })()`)
  } finally {
    session.close()
  }
}

/**
 * Submit a message to WorkBuddy without waiting for the model response. The
 * unified view polls the platform's real conversation for the reply.
 */
async function submitWorkBuddyMessage(port, text, options = {}) {
  const value = String(text ?? '').trim()
  if (!value) return { ok: false, error: '消息不能为空' }
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    const ready = await session.evaluate(`(() => {
      const input = document.querySelector('[contenteditable="true"][role="textbox"]')
      if (!input) return { ok: false, error: '未找到 WorkBuddy 输入框' }
      const selected = document.querySelector('.conversation-agent-card[data-selected="true"]') || document.querySelector('[data-conversation-id][data-selected="true"]')
      const sessionId = selected ? selected.getAttribute('data-conversation-id') : null
      const userCount = document.querySelectorAll('.cr-self-message').length
      const agentCount = document.querySelectorAll('.cr-agent').length
      input.click()
      input.focus()
      return { ok: true, sessionId, userCount, agentCount }
    })()`)
    if (!ready.ok) return ready
    if (options.expectedSessionId && String(ready.sessionId || '') !== String(options.expectedSessionId)) {
      return { ok: false, error: 'WorkBuddy 当前会话与已绑定的会话不一致，未发送消息' }
    }
    if (options.requireBlankConversation && (ready.sessionId || ready.userCount > 0 || ready.agentCount > 0)) {
      return { ok: false, error: 'WorkBuddy 已不在本次新建的空白会话中，未发送消息；请回到 AgentHub 对话重新连接' }
    }
    await session.send('Input.insertText', { text: value }, 5000)
    await new Promise((resolve) => setTimeout(resolve, 200))
    const clicked = await session.evaluate(`(() => {
      const button = document.querySelector('button[aria-label="发送"]')
      if (!button) return { ok: false, error: '未找到 WorkBuddy 发送按钮' }
      if (button.disabled) return { ok: false, error: 'WorkBuddy 正在处理中，暂时不能发送' }
      button.click()
      return { ok: true }
    })()`)
    return { ...clicked, sessionId: ready.sessionId || null }
  } finally {
    session.close()
  }
}

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)) }

function throwIfAborted(signal) {
  if (!signal || !signal.aborted) return
  const error = new Error('已停止等待平台回复')
  error.name = 'AbortError'
  throw error
}

// A busy WorkBuddy conversation can hide the "new task" entry while it is
// generating, but the chat surface (input + send) is still usable for reading
// and opening the bound session. Requiring the new-task button here made
// workbuddy_read/status wait 30 seconds and fail whenever a reply was running.
function workBuddyChatSurfaceReady(state) {
  return Boolean(state && state.input && state.send)
}
async function waitForWorkBuddyReady(port = 9333, timeoutMs = 30000) {
  const deadline = Date.now() + Math.max(2000, Number(timeoutMs) || 30000)
  let lastError = null
  while (Date.now() < deadline) {
    let session = null
    try {
      session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
      const ready = await session.evaluate(`(() => ({
        input: Boolean(document.querySelector('[contenteditable="true"][role="textbox"]')),
        send: Boolean(document.querySelector('button[aria-label="发送"]')),
      }))()`)
      if (workBuddyChatSurfaceReady(ready)) return { ok: true }
      lastError = new Error('WorkBuddy 仍在加载')
    } catch (error) { lastError = error } finally { if (session) session.close() }
    await sleep(500)
  }
  throw new Error('等待 WorkBuddy 桌面端就绪超时（' + Math.round(timeoutMs / 1000) + ' 秒）' + (lastError && lastError.message ? '：' + lastError.message : '。请先启动 WorkBuddy 并登录'))
}

async function cdpPressKey(session, key, code, virtualKeyCode, modifiers = 0) {
  await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers })
  await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers })
}

async function startNewWorkBuddyConversation(port = 9333) {
  await waitForWorkBuddyReady(port, 30000)
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    const clicked = await session.evaluate(`(() => {
      const button = document.querySelector('.conversation-list-tab-button[data-track-id="agent_new_task_button_clicked"]')
      if (!button) return { ok: false, error: '未找到 WorkBuddy 新建任务按钮' }
      button.click()
      return { ok: true }
    })()`)
    if (!clicked.ok) throw new Error(clicked.error || '无法新建 WorkBuddy 任务')
  } finally { session.close() }
  const startedAt = Date.now()
  const deadline = startedAt + 20000
  let fallbackTried = false
  while (Date.now() < deadline) {
    await sleep(300)
    let current = null
    try {
      current = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
      const state = await current.evaluate(`(() => ({
        input: Boolean(document.querySelector('[contenteditable="true"][role="textbox"]')),
        messages: document.querySelectorAll('.cr-agent,.cr-self-message').length,
        selected: Boolean(document.querySelector('[data-conversation-id][data-selected="true"]')),
      }))()`)
      if (state.input && state.messages === 0 && !state.selected) return { ok: true }
      // WorkBuddy 5.13.2 can show an idle-capability promotion over the task view.
      // A DOM click on 新建任务 then has no effect. Only after a real miss, dismiss
      // the transient layer and use the platform's own new-task shortcut.
      if (!fallbackTried && Date.now() - startedAt >= 3000) {
        fallbackTried = true
        try {
          await cdpPressKey(current, 'Escape', 'Escape', 27)
          await current.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 2 })
          await cdpPressKey(current, 'n', 'KeyN', 78, 2)
          await current.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17 })
        } catch {}
      }
    } catch {} finally { if (current) current.close() }
  }
  throw new Error('等待 WorkBuddy 新任务界面超时')
}

async function openWorkBuddyConversation(port = 9333, sessionId) {
  const id = String(sessionId || '').trim()
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('WorkBuddy 会话 ID 无效')
  // Opening an existing conversation must work while a reply is generating.
  // In that state WorkBuddy hides the composer (input/send), so a composer
  // readiness gate makes read/status calls wait 30 seconds and fail even
  // though the selected conversation and its messages are already readable.
  // The loop below validates the selected conversation and loaded content.
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
    try {
      const step = await session.evaluate(`(() => {
        const id = ${JSON.stringify(id)}
        const current = document.querySelector('.conversation-agent-card[data-selected="true"]')
        if (current && current.getAttribute('data-conversation-id') === id) return { ok: true, selected: true }
        const target = [...document.querySelectorAll('.conversation-agent-card[data-conversation-id]')]
          .find(element => element.getAttribute('data-conversation-id') === id)
          || [...document.querySelectorAll('.conversation-item[data-conversation-id]')]
            .find(element => element.getAttribute('data-conversation-id') === id)
        if (target) { target.click(); return { ok: true, clicked: true } }
        const more = [...document.querySelectorAll('button')].find(button => button.offsetParent !== null && /查看更多/.test(String(button.innerText || '')))
        if (more) { more.click(); return { ok: false, moreClicked: true } }
        return { ok: false, missing: true }
      })()`)
      if (step.selected || step.ok) {
        const selectedDeadline = Date.now() + 12000
        let selectedId = null
        let contentLoaded = false
        while (Date.now() < selectedDeadline) {
          const state = await session.evaluate(`(() => {
            const current = document.querySelector('.conversation-agent-card[data-selected="true"]')
            return {
              id: current ? current.getAttribute('data-conversation-id') : null,
              messages: document.querySelectorAll('.cr-self-message,.cr-agent').length,
            }
          })()`)
          if (state.id === id) {
            selectedId = id
            if (state.messages > 0) { contentLoaded = true; break }
          }
          await sleep(250)
        }
        if (selectedId === id && contentLoaded) {
          await sleep(300)
          return { ok: true, sessionId: id }
        }
      }
      if (step.moreClicked) await sleep(800)
    } catch {} finally { session.close() }
    await sleep(350)
  }
  throw new Error('找不到或未能打开该 WorkBuddy 会话（' + id.slice(0, 12) + '）')
}

function cleanChatTitle(value, id) {
  const title = String(value || '').replace(/\s+/g, ' ').trim()
    .replace(/\s+(?:刚刚|\d+\s*(?:秒|分钟|小时|天)前|昨天(?:\s*\d{1,2}:\d{2})?|\d{4}[/-]\d{1,2}[/-]\d{1,2}(?:\s*\d{1,2}:\d{2})?|本地)$/, '')
    .trim()
  return title || ('会话 ' + String(id || '').slice(0, 8))
}

async function listWorkBuddyChats(port = 9333) {
  await waitForWorkBuddyReady(port, 30000)
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    const result = await session.evaluate(`(() => {
      const selected = document.querySelector('.conversation-agent-card[data-selected="true"]') || document.querySelector('[data-conversation-id][data-selected="true"]')
      const currentId = selected ? selected.getAttribute('data-conversation-id') : null
      const rows = [...document.querySelectorAll('.conversation-item[data-conversation-id]')]
      const elements = rows.length ? rows : [...document.querySelectorAll('.conversation-agent-card[data-conversation-id]')]
      const map = new Map()
      for (const element of elements) {
        const id = String(element.getAttribute('data-conversation-id') || '').trim()
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue
        const title = String(element.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 180)
        const selectedRow = id === currentId || element.getAttribute('data-selected') === 'true' || Boolean(element.querySelector('[data-selected="true"]'))
        const previous = map.get(id)
        if (!previous || (!previous.title && title)) map.set(id, { id, title, selected: selectedRow })
      }
      return { ok: true, currentId, items: [...map.values()].slice(0, 60) }
    })()`)
    return { ...result, items: (result.items || []).map(item => ({ ...item, title: cleanChatTitle(item.title, item.id) })) }
  } finally { session.close() }
}

async function listDoubaoChats(port = 9334) {
  await waitForDoubaoReady(port, 30000)
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  try {
    const result = await session.evaluate(String.raw`(() => {
      const route = String(location.pathname || '').match(/\/chat\/([A-Za-z0-9_-]{1,128})/)
      const currentId = route ? route[1] : null
      const map = new Map()
      for (const element of document.querySelectorAll('[data-testid="conversation-list-v2-item"][data-conversation-id]')) {
        const id = String(element.getAttribute('data-conversation-id') || '').trim()
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) continue
        const link = element.closest('a[href]')
        const title = String(element.innerText || (link && link.getAttribute('title')) || '').replace(/\s+/g, ' ').trim().slice(0, 180)
        const selected = id === currentId || Boolean(link && /selected|active/i.test(String(link.className || '')))
        const previous = map.get(id)
        if (!previous || (!previous.title && title)) map.set(id, { id, title, selected })
      }
      return { ok: true, currentId, items: [...map.values()].slice(0, 60) }
    })()`)
    return { ...result, items: (result.items || []).map(item => ({ ...item, title: cleanChatTitle(item.title, item.id) })) }
  } finally { session.close() }
}
async function stopWorkBuddyGeneration(port = 9333) {
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    return await session.evaluate(`(() => {
      const button = [...document.querySelectorAll('button')].find(item => item.offsetParent !== null && /停止|stop/i.test([item.getAttribute('aria-label'), item.getAttribute('title'), item.innerText].filter(Boolean).join(' ')))
      if (!button) return { ok: false, error: '没有可停止的 WorkBuddy 生成任务' }
      button.click()
      return { ok: true }
    })()`)
  } finally { session.close() }
}

/** Paste real files into a native composer (no OS file dialog needed). */
async function attachNativeFiles(session, platformId, attachments) {
  const files = (Array.isArray(attachments) ? attachments : []).filter(attachment => attachment && attachment.path)
  if (!files.length) return { ok: true, attached: 0 }
  const editorSelector = platformId === 'workbuddy' ? '[contenteditable="true"][role="textbox"]' : '.tiptap[contenteditable="true"]'
  const clean = await session.evaluate(`(() => {
    const editor = document.querySelector(${JSON.stringify(editorSelector)})
    if (!editor) return { ok: false, error: '找不到平台消息输入框' }
    const existing = ${platformId === 'workbuddy' ? "editor.querySelectorAll('[class*=\"_fileTag_\"]').length" : "document.querySelectorAll('.carousel-item [data-testid=\"attachment-image-card\"], .carousel-item [data-testid=\"attachment_file_item\"]').length"}
    return { ok: true, existing }
  })()`)
  if (!clean || !clean.ok) throw new Error(clean && clean.error ? clean.error : '找不到平台消息输入框')
  if (clean.existing > 0) throw new Error((platformId === 'workbuddy' ? 'WorkBuddy' : '豆包') + ' 输入框里还有未发送的附件，请先在平台里清空再发送。')
  if (platformId === 'doubao') {
    // Doubao cancels synthetic ClipboardEvent pastes without uploading them.
    // A trusted DevTools drag carrying the real file paths is accepted by its
    // composer and creates one attachment card per file (even when several
    // cards share a single carousel-item container).
    const point = await session.evaluate(`(() => {
      const editor = document.querySelector('.tiptap[contenteditable="true"]')
      if (!editor) return { ok: false, error: '找不到豆包消息输入框' }
      editor.scrollIntoView({ block: 'nearest' })
      editor.focus()
      const rect = editor.getBoundingClientRect()
      if (!rect.width || !rect.height) return { ok: false, error: '豆包消息输入框不在可操作区域' }
      return { ok: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
    })()`)
    if (!point || !point.ok) throw new Error(point && point.error ? point.error : '找不到豆包消息输入框')
    const data = {
      items: [{ mimeType: 'application/octet-stream', data: '', title: '', baseURL: '' }],
      files: files.map(file => path.resolve(String(file.path))),
      dragOperationsMask: 1,
    }
    for (const type of ['dragEnter', 'dragOver', 'drop']) {
      await session.send('Input.dispatchDragEvent', { type, x: point.x, y: point.y, data }, 8000)
    }
    let ready = false
    const deadline = Date.now() + 45000
    while (Date.now() < deadline) {
      await sleep(300)
      const state = await session.evaluate(`(() => { const cards = [...document.querySelectorAll('.carousel-item [data-testid="attachment-image-card"], .carousel-item [data-testid="attachment_file_item"]')].filter((element) => element.offsetParent !== null); const text = String(document.body.innerText || ''); return { count: cards.length, uploading: /上传中|正在上传/.test(text) } })()`)
      if (state && state.count >= files.length && !state.uploading) { ready = true; break }
    }
    if (!ready) throw new Error('等待豆包接收附件超时：' + files.map(file => String(file.name || '附件')).join('、'))
    return { ok: true, attached: files.length }
  }
  for (let index = 0; index < files.length; index += 1) {
    const file = files[index]
    const data = fs.readFileSync(file.path).toString('base64')
    const pasted = await session.evaluate(`(() => {
      const editor = document.querySelector(${JSON.stringify(editorSelector)})
      if (!editor) return { ok: false, error: '找不到平台消息输入框' }
      editor.focus()
      const bytes = Uint8Array.from(atob(${JSON.stringify(data)}), (char) => char.charCodeAt(0))
      const pastedFile = new File([bytes], ${JSON.stringify(String(file.name || '附件'))}, { type: ${JSON.stringify(String(file.mime || 'application/octet-stream'))} })
      const transfer = new DataTransfer()
      transfer.items.add(pastedFile)
      const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer })
      editor.dispatchEvent(event)
      return { ok: true }
    })()`)
    if (!pasted || !pasted.ok) throw new Error(pasted && pasted.error ? pasted.error : '附件没有进入平台输入框')
    let ready = false
    const deadline = Date.now() + 45000
    while (Date.now() < deadline) {
      await sleep(300)
      const state = await session.evaluate(platformId === 'workbuddy'
        ? `(() => { const editor = document.querySelector(${JSON.stringify(editorSelector)}); const text = String(document.body.innerText || ''); return { count: editor ? editor.querySelectorAll('[class*="_fileTag_"]').length : 0, uploading: /上传中|正在上传/.test(text) } })()`
        : `(() => { const cards = [...document.querySelectorAll('.carousel-item [data-testid="attachment-image-card"], .carousel-item [data-testid="attachment_file_item"]')].filter((element) => element.offsetParent !== null); const text = String(document.body.innerText || ''); return { count: cards.length, uploading: /上传中|正在上传/.test(text) } })()`)
      if (state && state.count >= index + 1 && !state.uploading) { ready = true; break }
    }
    if (!ready) throw new Error('等待' + (platformId === 'workbuddy' ? ' WorkBuddy ' : '豆包 ') + '接收附件超时：' + String(file.name || '附件'))
  }
  await session.evaluate(`(() => {
    const editor = document.querySelector(${JSON.stringify(editorSelector)})
    if (!editor) return { ok: false }
    editor.focus()
    const selection = window.getSelection()
    if (selection) { const range = document.createRange(); range.selectNodeContents(editor); range.collapse(false); selection.removeAllRanges(); selection.addRange(range) }
    return { ok: true }
  })()`)
  return { ok: true, attached: files.length }
}
function normalizeNativeText(text) {
  // Native chat views may render Markdown instead of storing the raw prompt: a leading
  // '#' heading and blank lines can disappear. Strip the common markers on BOTH sides
  // before comparing, so the reply waiter still recognizes the user's submitted turn.
  return String(text || '')
    .replace(/\u200b/g, '')
    .replace(/^[\s]*#{1,6}[\s]+/gm, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function findDoubaoUserIndex(messages, submittedText) {
  const probe = normalizeNativeText(submittedText).slice(0, 40)
  if (!probe) return -1
  const list = Array.isArray(messages) ? messages : []
  for (let index = list.length - 1; index >= 0; index--) {
    if (list[index] && list[index].role === 'user' && normalizeNativeText(list[index].text).includes(probe)) return index
  }
  return -1
}

/**
 * WorkBuddy virtualizes its timeline, so the pre-send DOM user count is not a
 * stable index: the oldest user node can disappear while a new turn arrives.
 * Find the last submitted user turn by text and accept only an assistant reply
 * whose id did not exist before the click.
 */
function matchWorkBuddyReply(messages, submittedText, knownAgentIds = []) {
  const list = Array.isArray(messages) ? messages : []
  const needle = normalizeNativeText(submittedText)
  if (!needle) return null
  let startIndex = -1
  for (let index = 0; index < list.length; index++) {
    const message = list[index]
    if (message && message.role === 'user' && normalizeNativeText(message.text).includes(needle)) startIndex = index
  }
  if (startIndex < 0) return null
  const known = new Set(Array.isArray(knownAgentIds) ? knownAgentIds.map(String) : [])
  const replies = list.slice(startIndex + 1).filter((message) => message && message.role === 'assistant' && message.text && !known.has(String(message.id || '')))
  return replies.length ? replies[replies.length - 1] : null
}

async function sendWorkBuddyMessage(port, text, options = {}) {
  const startedAt = Date.now()
  const timeoutMs = Math.max(10000, Number(options.timeoutMs) || 60000)
  const value = String(text ?? '').trim()
  const replyText = options.replyText !== undefined && String(options.replyText || '').trim() ? String(options.replyText).trim() : value
  if (!value) throw new Error('消息不能为空')
  throwIfAborted(options.signal)
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  let before
  try {
    before = await session.evaluate(`(() => {
      const input = document.querySelector('[contenteditable="true"][role="textbox"]')
      if (!input) return { ok: false, error: '未找到 WorkBuddy 输入框' }
      input.click()
      input.focus()
      const selected = document.querySelector('.conversation-agent-card[data-selected="true"]')
        || document.querySelector('[data-conversation-id][data-selected="true"]')
      return {
        ok: true,
        userCount: document.querySelectorAll('.cr-self-message').length,
        agentIds: [...document.querySelectorAll('.cr-agent')].map((node) => node.getAttribute('data-message-id')).filter(Boolean),
        sessionId: selected ? selected.getAttribute('data-conversation-id') : null,
      }
    })()`)
    if (!before.ok) throw new Error(before.error)
    if (options.expectedSessionId && String(before.sessionId || '') !== String(options.expectedSessionId)) throw new Error('WorkBuddy 当前会话与已绑定的会话不一致，未发送消息')
    if (options.requireBlankConversation && (before.sessionId || before.userCount > 0 || before.agentIds.length)) {
      throw new Error('WorkBuddy 已不在本次新建的空白会话中，未发送消息；请回到 AgentHub 对话重新连接')
    }
    if (Array.isArray(options.attachments) && options.attachments.length) await attachNativeFiles(session, 'workbuddy', options.attachments)
    await session.send('Input.insertText', { text: value }, 5000)
    await sleep(250)
    const clicked = await session.evaluate(`(() => {
      const expected = ${JSON.stringify(options.expectedSessionId ? String(options.expectedSessionId) : '')}
      const activeCard = document.querySelector('.conversation-agent-card[data-selected="true"]')
      if (expected && (!activeCard || activeCard.getAttribute('data-conversation-id') !== expected)) return { ok: false, error: 'WorkBuddy 当前会话与已绑定的会话不一致，未发送消息' }
      const button = document.querySelector('button[aria-label="发送"]')
      if (!button) return { ok: false, error: '未找到 WorkBuddy 发送按钮' }
      if (button.disabled) return { ok: false, error: 'WorkBuddy 发送按钮仍为禁用状态（可能正在处理中）' }
      button.click()
      return { ok: true }
    })()`)
    if (!clicked.ok) throw new Error(clicked.error)
    if (typeof options.onDispatched === 'function') { try { options.onDispatched({ sessionId: before.sessionId || null }) } catch {} }
  } finally {
    session.close()
  }

  // Poll the real conversation from Node instead of keeping a Runtime.evaluate
  // promise alive in the WorkBuddy renderer. Starting a chat from WorkBuddy's
  // home page can replace the renderer context, which used to turn an already
  // finished reply into 'Uncaught' or a request timeout.
  const deadline = Date.now() + timeoutMs
  let lastState = null
  let runningReported = false
  while (Date.now() < deadline) {
    throwIfAborted(options.signal)
    await sleep(600)
    try {
      lastState = await readWorkBuddyConversation(port)
    } catch {
      continue
    }
    if (!runningReported && lastState.busy) {
      runningReported = true
      if (typeof options.onRunning === 'function') { try { options.onRunning({ sessionId: lastState.sessionId || null }) } catch {} }
    }
    const last = matchWorkBuddyReply(lastState.messages || [], replyText, before.agentIds)
    if (!last || lastState.busy) continue
    // Report the sessionId only once the reply was matched to THIS send. A
    // foreground switch to another chat mid-poll reads the OTHER chat's
    // sessionId and messages; reporting it here would let the caller bind the
    // wrong session. The matched reply belongs to `before.agentIds`, so
    // `lastState.sessionId` is the conversation that actually received this send.
    if (lastState.sessionId && typeof options.onSessionId === 'function') { try { options.onSessionId(lastState.sessionId) } catch {} }
    return {
      ok: true,
      text: last.text,
      status: last.status || lastState.lastAgentStatus || '',
      // A reply matched without a read-back sessionId is NOT confirmed: never
      // backfill the pre-send session (A) into the result, otherwise a switched
      // foreground chat without a sessionId could still be reported as A.
      sessionId: lastState.sessionId || null,
      durationMs: Date.now() - startedAt,
    }
  }
  const detail = lastState && lastState.lastAgentStatus ? '；最后状态：' + String(lastState.lastAgentStatus).slice(0, 120) : ''
  const error = new Error('等待 WorkBuddy 响应超时（' + Math.round(timeoutMs / 1000) + ' 秒）' + detail)
  error.uncertain = true
  // Only the session that was in front BEFORE the click is a trusted candidate;
  // lastState.sessionId may be another foreground chat after a user switch.
  error.sessionId = before && before.sessionId ? String(before.sessionId) : null
  error.baselineUserCount = Number.isFinite(Number(before && before.userCount)) ? Number(before.userCount) : null
  error.baselineAgentIds = Array.isArray(before && before.agentIds) ? before.agentIds.map(String) : null
  throw error
}

async function probeDoubao(port = 9334) {
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  try {
    return await session.evaluate(String.raw`(() => {
      const input = document.querySelector('[contenteditable="true"]')
      const newChat = document.querySelector('button[aria-label="新对话"]')
      const nodes = [...document.querySelectorAll('[data-testid="send_message"], [data-testid="receive_message"]')]
      return {
        title: document.title,
        hasInput: Boolean(input),
        hasNewChat: Boolean(newChat),
        messageCount: nodes.length,
      }
    })()`)
  } finally {
    session.close()
  }
}

async function waitForDoubaoReady(port = 9334, timeoutMs = 30000) {
  const deadline = Date.now() + Math.max(2000, Number(timeoutMs) || 30000)
  let lastError = null
  while (Date.now() < deadline) {
    let session = null
    try {
      session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
      const ready = await session.evaluate(String.raw`(() => {
        const buttons = [...document.querySelectorAll('button, [role="button"]')]
        const hasNewChat = Boolean(document.querySelector('button[aria-label="新对话"]'))
          || buttons.some((item) => {
            const text = String(item.innerText || '').replace(/\s+/g, ' ').trim()
            const label = String(item.getAttribute('aria-label') || '')
            return /^新对话/.test(text) || /^新对话/.test(label) || /^新工作任务/.test(text) || /^新工作任务/.test(label)
          })
        return {
          title: document.title,
          href: location.href,
          hasInput: Boolean(document.querySelector('[contenteditable="true"]')),
          hasNewChat,
        }
      })()`)
      if (ready.hasInput && ready.hasNewChat && /豆包/.test(String(ready.title || '').trim()) && !/登录/.test(String(ready.title || ''))) return { ok: true }
      lastError = new Error('豆包窗口仍在加载（' + (ready.title || '无标题') + '）')
    } catch (error) {
      lastError = error
    } finally {
      if (session) session.close()
    }
    await sleep(500)
  }
  throw new Error('等待豆包桌面端就绪超时（' + Math.round(timeoutMs / 1000) + ' 秒）' + (lastError && lastError.message ? '：' + lastError.message : '。请先在 AgentHub 启动豆包并登录'))
}
async function startNewDoubaoConversation(port = 9334) {
  await waitForDoubaoReady(port, 30000)
  const clickNewChat = async () => {
    const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
    try {
      const target = await session.evaluate(String.raw`(() => {
        const button = document.querySelector('button[aria-label="新对话"]')
          || [...document.querySelectorAll('button, [role="button"]')].find((item) => {
            if (item.offsetParent === null) return false
            const text = String(item.innerText || '').replace(/\s+/g, ' ').trim()
            const label = String(item.getAttribute('aria-label') || '')
            return /^新(对话|工作任务)/.test(text) || /^新(对话|工作任务)/.test(label)
          })
        if (!button) return null
        const rect = button.getBoundingClientRect()
        if (!rect.width || !rect.height) return null
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
      })()`)
      if (!target) return false
      // Doubao 5.x ignores a synthetic DOM click on this control; use trusted
      // CDP mouse events so the platform sees a real user click.
      await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y }, 4000)
      await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 }, 4000)
      await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 }, 4000)
      return true
    } finally { session.close() }
  }
  const waitBlank = async (timeoutMs) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await sleep(300)
      try {
        const state = await readDoubaoConversation(port)
        if (!state.sessionId && (state.messages || []).length === 0 && state.hasInput) return true
      } catch {}
    }
    return false
  }
  await clickNewChat()
  if (await waitBlank(4000)) return { ok: true }
  // A bounded shortcut fallback covers a button that is visible but does not
  // change the route. Local-computer mode advertises Ctrl+N; the cloud chat
  // view advertises Ctrl+Shift+K. Only one of them is pressed on the happy path.
  const pressShortcut = async (key, code, virtualKeyCode, shift) => {
    const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
    try {
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 0 })
      if (shift) await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: 2 })
      await session.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers: shift ? 10 : 2 })
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers: shift ? 10 : 2 })
      if (shift) await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', windowsVirtualKeyCode: 16, nativeVirtualKeyCode: 16, modifiers: 2 })
      await session.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Control', code: 'ControlLeft', windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17, modifiers: 0 })
    } finally { session.close() }
  }
  await pressShortcut('n', 'KeyN', 78, false)
  if (await waitBlank(5000)) return { ok: true }
  await pressShortcut('K', 'KeyK', 75, true)
  if (await waitBlank(6000)) return { ok: true }
  throw new Error('等待豆包新对话界面超时')
}

async function openDoubaoConversation(port = 9334, sessionId) {
  const id = String(sessionId || '').trim()
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(id)) throw new Error('豆包会话 ID 无效')
  await waitForDoubaoReady(port, 30000)
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  try {
    const result = await session.evaluate(String.raw`(() => {
      const id = ${JSON.stringify(id)}
      const link = [...document.querySelectorAll('a[href]')].find(item => item.getAttribute('href') === '/chat/' + id)
      if (link) { link.click(); return { ok: true, clicked: true } }
      const current = String(location.pathname || '').match(/\/chat\/([A-Za-z0-9_-]{1,128})/)
      if (current && current[1] === id) return { ok: true, already: true }
      location.href = '/chat/' + encodeURIComponent(id)
      return { ok: true, navigated: true }
    })()`)
    if (!result.ok) throw new Error('无法打开该豆包会话')
  } finally { session.close() }
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    await sleep(350)
    try {
      const state = await readDoubaoConversation(port)
      if (state.sessionId === id && state.hasInput) return { ok: true, sessionId: id }
    } catch {}
  }
  throw new Error('等待豆包打开旧会话超时')
}

async function stopDoubaoGeneration(port = 9334) {
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  try {
    const target = await session.evaluate(String.raw`(() => {
      const button = [...document.querySelectorAll('button, [role="button"]')].find(item => item.offsetParent !== null && /停止|stop/i.test([item.getAttribute('aria-label'), item.getAttribute('title'), item.innerText].filter(Boolean).join(' ')))
      if (!button) return { ok: false, error: '没有可停止的豆包生成任务' }
      const rect = button.getBoundingClientRect()
      if (!rect.width || !rect.height) return { ok: false, error: '豆包停止按钮不在可操作区域' }
      return { ok: true, x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
    })()`)
    if (!target.ok) return target
    // Doubao ignores synthetic DOM clicks on critical composer controls in
    // local-computer mode; use trusted CDP mouse input for the stop control.
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: target.x, y: target.y }, 4000)
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: target.x, y: target.y, button: 'left', clickCount: 1 }, 4000)
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: target.x, y: target.y, button: 'left', clickCount: 1 }, 4000)
    return { ok: true, clicked: true }
  } finally { session.close() }
}

async function ensureDoubaoLocalMode(port = 9334, timeoutMs = 15000) {
  await waitForDoubaoReady(port, Math.min(30000, Math.max(5000, timeoutMs)))
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  const deadline = Date.now() + Math.max(3000, Number(timeoutMs) || 15000)
  const modeState = () => session.evaluate(String.raw`(() => {
    const button = document.querySelector('[data-testid="chat_input_action_mode"]')
    if (!button) return { ok: false, error: '未找到豆包模式按钮' }
    const rect = button.getBoundingClientRect()
    return { ok: true, text: String(button.innerText || '').trim(), x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) }
  })()`)
  const menuItem = () => session.evaluate(String.raw`(() => {
    const item = [...document.querySelectorAll('[role="menuitem"]')].find(element => element.offsetParent !== null && /本地电脑/.test(String(element.innerText || '')))
    if (!item) return null
    const rect = item.getBoundingClientRect()
    return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2), text: String(item.innerText || '').replace(/\s+/g, ' ').trim() }
  })()`)
  const click = async (point) => {
    await session.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, 4000)
    await session.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 }, 4000)
    await session.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 }, 4000)
  }
  try {
    for (;;) {
      const state = await modeState()
      if (!state || !state.ok) throw new Error(state && state.error ? state.error : '无法读取豆包输入模式')
      if (/本地电脑/.test(state.text)) return { ok: true, already: true, mode: '本地电脑' }
      let item = await menuItem()
      if (!item) {
        if (!state.x && !state.y) throw new Error('豆包模式按钮不在可操作区域')
        await click(state)
        for (let index = 0; index < 20 && !item; index++) { await sleep(150); item = await menuItem() }
      }
      if (!item) throw new Error('豆包模式菜单中没有“工作 · 本地电脑”选项')
      await click(item)
      let selected = false
      while (Date.now() < deadline) {
        await sleep(250)
        const next = await modeState()
        if (next && next.ok && /本地电脑/.test(next.text)) { selected = true; break }
      }
      if (!selected) throw new Error('切换豆包到本地电脑模式超时')
    }
  } finally { session.close() }
}
async function readDoubaoConversation(port = 9334) {
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  try {
    return await session.evaluate(String.raw`(() => {
      const clean = (value) => String(value || '')
        .replace(/\u00a0/g, ' ')
        .replace(/\r\n?/g, '\n')
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n{3,}/g, '\n\n')
        .replace(/\ufeff/g, '')
        .trim()
      const nodes = [...document.querySelectorAll('[data-testid="send_message"], [data-testid="receive_message"]')]
      const messages = []
      for (const node of nodes) {
        // A tool-using Doubao turn can render a progress text block and then
        // the final answer as additional message_text_content nodes inside the
        // same receive_message. The final answer is the last text block.
        const contents = [...node.querySelectorAll('[data-testid="message_text_content"]')]
        const content = contents[contents.length - 1]
        const raw = clean(content ? content.innerText : '')
        if (!raw) continue
        const role = node.getAttribute('data-message-role') === 'assistant' || node.getAttribute('data-testid') === 'receive_message' ? 'assistant' : 'user'
        const done = role === 'assistant' && Boolean(node.querySelector('[data-testid="message_action_regenerate"]'))
        messages.push({ id: node.getAttribute('data-message-id') || ('doubao-' + messages.length), role, text: raw, status: done ? 'done' : '' })
      }
      const route = String(location.pathname || '').match(/\/chat\/([A-Za-z0-9_-]{1,128})/)
      const routeId = route ? route[1] : null
      const transientRouteId = /^local_/i.test(String(routeId || '')) ? routeId : null
      const selected = document.querySelector('[aria-current="page"][data-conversation-id], [aria-current="page"] [data-conversation-id]')
      const selectedId = selected ? selected.getAttribute('data-conversation-id') : null
      const conversations = [...document.querySelectorAll('[data-testid="conversation-list-v2-item"][data-conversation-id]')]
        .map((item) => ({ id: item.getAttribute('data-conversation-id'), title: clean(item.innerText).slice(0, 120) }))
      // Local-computer tasks expose a transient local_<id> route while the
      // task is running. The durable conversation id is the selected sidebar
      // entry (or a non-transient /chat/<id> route). Binding the transient
      // route makes the dispatch impossible to reopen after the task ends.
      const sessionId = transientRouteId ? selectedId : (routeId || selectedId || null)
      const stopButton = [...document.querySelectorAll('button, [role="button"]')].find((item) => item.offsetParent !== null && /停止|stop/i.test([item.getAttribute('aria-label'), item.getAttribute('title'), item.innerText].filter(Boolean).join(' ')))
      return {
        title: document.title,
        sessionId,
        routeSessionId: routeId,
        transientSessionId: transientRouteId,
        selectedConversationId: selectedId,
        conversations,
        busy: Boolean(stopButton),
        hasInput: Boolean(document.querySelector('[contenteditable="true"]')),
        messages,
      }
    })()`)
  } finally {
    session.close()
  }
}

async function submitDoubaoMessage(port, text, options = {}) {
  const value = String(text ?? '').trim()
  if (!value) return { ok: false, error: '消息不能为空' }
  throwIfAborted(options.signal)
  const reuseConversation = Boolean(options && options.reuseConversation)
  const expectedSessionId = options && options.expectedSessionId ? String(options.expectedSessionId) : ''
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  try {
    const loginRequired = await session.evaluate(String.raw`(() => {
      const button = document.querySelector('[data-testid="to_login_button"]')
      if (button && button.offsetParent !== null && /登录/.test(String(button.innerText || ''))) return true
      return [...document.querySelectorAll('button, [role="button"]')].some((item) => item.offsetParent !== null && /^登录$/.test(String(item.innerText || '').trim()))
    })()`)
    if (loginRequired) return { ok: false, error: '豆包桌面端尚未登录，请先在豆包窗口完成登录，再回到 AgentHub 派发' }
    const started = await session.evaluate(String.raw`(() => {
      const input = document.querySelector('[contenteditable="true"]')
      if (!input) return { ok: false, error: '未找到豆包输入框' }
      const button = document.querySelector('button[aria-label="新对话"]')
      const count = document.querySelectorAll('[data-testid="send_message"], [data-testid="receive_message"]').length
      const path = String(location.pathname || '')
      const route = path.match(/\/chat\/([A-Za-z0-9_-]{1,128})/)
      const expected = ${JSON.stringify(expectedSessionId)}
      if (expected && (!route || route[1] !== expected)) return { ok: false, error: '豆包当前会话与已绑定的会话不一致，未发送消息' }
      if (${Boolean(options.requireBlankConversation) ? 'true' : 'false'} && (route || count > 0 || input.innerText.trim())) {
        return { ok: false, error: '豆包已不在本次新建的空白会话中，未发送消息；请回到 AgentHub 对话重新连接' }
      }
      if (${reuseConversation ? 'true' : 'false'}) {
        input.focus()
        return { ok: true, reusedBlankChat: true, keptConversation: true }
      }
      if (count === 0 && !input.innerText.trim() && (path === '/chat' || path === '/chat/')) {
        input.focus()
        return { ok: true, reusedBlankChat: true }
      }
      if (!button) return { ok: false, error: '未找到豆包“新对话”按钮' }
      button.click()
      return { ok: true, reusedBlankChat: false }
    })()`)
    if (!started.ok) return started
    if (!started.reusedBlankChat) {
      const ready = await session.evaluate(String.raw`(async () => {
        const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
        for (let index = 0; index < 40; index++) {
          const input = document.querySelector('[contenteditable="true"]')
          const count = document.querySelectorAll('[data-testid="send_message"], [data-testid="receive_message"]').length
          if (input && count === 0 && !input.innerText.trim()) {
            input.focus()
            return { ok: true }
          }
          await sleep(150)
        }
        return { ok: false, error: '豆包新会话没有准备好（输入框不为空或仍有旧消息）' }
      })()`, 9000)
      if (!ready.ok) return ready
    }
    // The desktop shell may still be swapping from its startup view into the
    // chat composer. Wait a beat, re-focus the live editor, then wait for the
    // send control to render after the text is inserted.
    await sleep(800)
    await session.evaluate(String.raw`(() => { const input = document.querySelector('[contenteditable="true"]'); if (input) input.focus(); return Boolean(input) })()`)
    if (typeof options.onReady === 'function') {
      await options.onReady()
      await session.evaluate(String.raw`(() => { const input = document.querySelector('[contenteditable="true"]'); if (input) input.focus(); return Boolean(input) })()`)
    }
    if (Array.isArray(options.attachments) && options.attachments.length) await attachNativeFiles(session, 'doubao', options.attachments)
    await session.send('Input.insertText', { text: value }, 5000)
    const waited = await session.evaluate(String.raw`(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      for (let index = 0; index < 60; index++) {
        const button = document.querySelector('button[data-testid="chat_input_send_button"]')
        if (button) return { ok: true, disabled: button.disabled }
        await sleep(150)
      }
      return { ok: false, notSent: true, error: '未找到豆包发送按钮（输入文字后按钮仍未出现）' }
    })()`, 12000)
    if (!waited.ok) return waited
    if (waited.disabled) return { ok: false, error: '豆包发送按钮为禁用状态，可能正在处理上一条消息' }
    return await session.evaluate(String.raw`(() => {
      const button = document.querySelector('button[data-testid="chat_input_send_button"]')
      if (!button) return { ok: false, notSent: true, error: '未找到豆包发送按钮' }
      if (button.disabled) return { ok: false, error: '豆包发送按钮为禁用状态，可能正在处理上一条消息' }
      button.click()
      return { ok: true }
    })()`)
  } finally {
    session.close()
  }
}

async function sendDoubaoMessage(port, text, options = {}) {
  const startedAt = Date.now()
  const timeoutMs = Math.max(10000, Math.min(900000, Number(options.timeoutMs) || 600000))
  const value = String(text ?? '').trim()
  const replyText = options.replyText !== undefined && String(options.replyText || '').trim() ? String(options.replyText).trim() : value
  if (!value) throw new Error('消息不能为空')
  throwIfAborted(options.signal)
  await waitForDoubaoReady(port, Math.min(30000, timeoutMs))
  if (options.requireLocalMode) await ensureDoubaoLocalMode(port, Math.min(20000, timeoutMs))
  const modelSelection = options.modelSelection && typeof options.modelSelection === 'object' ? options.modelSelection : null
  const onReady = modelSelection && (modelSelection.model || modelSelection.effort)
    ? async () => {
      const applied = await setDoubaoModel(port, modelSelection)
      if (!applied || applied.ok === false) throw new Error((applied && applied.error) || '设置豆包子 Agent 模型失败')
    }
    : null
  const sent = await submitDoubaoMessage(port, value, { ...options, signal: options.signal, ...(onReady ? { onReady } : {}) })
  if (!sent || sent.ok === false) throw new Error(sent && sent.error ? sent.error : '豆包未接受消息')
  if (typeof options.onDispatched === 'function') { try { options.onDispatched({ sessionId: (sent && sent.sessionId) || null }) } catch {} }
  const deadline = startedAt + timeoutMs
  let lastState = null
  let lastText = ''
  let stable = 0
  let runningReported = false
  while (Date.now() < deadline) {
    throwIfAborted(options.signal)
    await sleep(700)
    try { lastState = await readDoubaoConversation(port) } catch { continue }
    if (lastState.sessionId && typeof options.onSessionId === 'function') { try { options.onSessionId(lastState.sessionId) } catch {} }
    const messages = lastState.messages || []
    let userIndex = -1
    userIndex = findDoubaoUserIndex(messages, replyText)
    if (userIndex < 0) continue
    if (!runningReported) {
      runningReported = true
      if (typeof options.onRunning === 'function') { try { options.onRunning({ sessionId: lastState.sessionId || null }) } catch {} }
    }
    const replies = messages.slice(userIndex + 1).filter((message) => message.role === 'assistant' && message.text)
    const last = replies[replies.length - 1]
    if (!last || last.status !== 'done') { stable = 0; continue }
    if (last.text === lastText) stable += 1
    else { lastText = last.text; stable = 0 }
    if (stable >= 2) {
      return {
        ok: true,
        text: last.text,
        sessionId: lastState.sessionId || null,
        title: lastState.title || '豆包',
        durationMs: Date.now() - startedAt,
      }
    }
  }
  const error = new Error('等待豆包响应超时（' + Math.round(timeoutMs / 1000) + ' 秒）')
  error.uncertain = true
  throw error
}
/**
 * Read the real WorkBuddy credits balance from its account menu. The helper
 * opens the menu only when necessary and closes it again. It never changes the
 * balance or triggers a purchase.
 */
async function readWorkBuddyQuota(port = 9333) {
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    const result = await session.evaluate(String.raw`(async () => {
      const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
      let summary = document.querySelector('.user-menu-billing-summary')
      let opened = false
      if (!summary) {
        const trigger = document.querySelector('.user-menu-trigger')
        if (!trigger) return { ok: false, error: '未找到 WorkBuddy 账号菜单' }
        trigger.click()
        opened = true
        for (let index = 0; index < 25 && !document.querySelector('.user-menu-billing-summary'); index++) await sleep(100)
        summary = document.querySelector('.user-menu-billing-summary')
      }
      if (!summary) return { ok: false, error: 'WorkBuddy 账号余额菜单未出现' }
      const refresh = summary.querySelector('.user-menu-credits-refresh')
      if (refresh && refresh.getAttribute('aria-disabled') !== 'true') {
        refresh.click()
        await sleep(700)
      }
      summary = document.querySelector('.user-menu-billing-summary') || summary
      const cells = [...summary.querySelectorAll('.user-menu-billing-cell')].map((cell) => ({
        title: String(cell.querySelector('.user-menu-billing-cell-title')?.innerText || '').trim(),
        value: String(cell.querySelector('.user-menu-billing-cell-value-main')?.innerText || '').trim(),
      }))
      const plan = cells.find((cell) => /套餐|plan/i.test(cell.title))?.value || null
      const credits = cells.find((cell) => /积分|credit/i.test(cell.title))?.value || null
      if (opened) {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
        document.body.click()
      }
      if (!credits) return { ok: false, error: 'WorkBuddy 账号菜单中没有找到积分余额' }
      return { ok: true, credits, plan, cells, title: document.title }
    })()`, 14000)
    if (!result || !result.ok) throw new Error(result && result.error ? result.error : '读取 WorkBuddy 余额失败')
    return result
  } finally {
    session.close()
  }
}

/** Read WorkBuddy's real per-conversation model selector and the direct model choices it offers. */
async function listWorkBuddyModels(port = 9333) {
  await waitForWorkBuddyReady(port, 30000)
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    const initial = await session.evaluate(`(() => {
      const trigger = document.querySelector('button.cr-model-selector__trigger')
      if (!trigger) return { ok: false, error: '未找到 WorkBuddy 模型选择器' }
      const open = Boolean(document.querySelector('.cr-model-selector__menu'))
      if (!open) trigger.click()
      return { ok: true }
    })()`)
    if (!initial || !initial.ok) throw new Error(initial && initial.error ? initial.error : '无法打开 WorkBuddy 模型菜单')
    let opened = false
    for (let i = 0; i < 40; i += 1) {
      await sleep(100)
      opened = await session.evaluate("Boolean(document.querySelector('.cr-model-selector__menu'))")
      if (opened) break
    }
    if (!opened) throw new Error('WorkBuddy 模型菜单没有打开')
    const state = await session.evaluate(`(() => {
      const trigger = document.querySelector('button.cr-model-selector__trigger')
      const menu = document.querySelector('.cr-model-selector__menu')
      if (!trigger || !menu) return { ok: false, error: 'WorkBuddy 模型菜单没有打开' }
      const models = []
      for (const el of menu.querySelectorAll('[role=option]')) {
        if (el.getAttribute('aria-disabled') === 'true') continue
        const nameEl = el.querySelector('.cr-model-selector__item-name')
        const label = String(nameEl ? nameEl.textContent : el.textContent || '').replace(/\\s+/g, ' ').trim()
        if (!label || models.some((model) => model.value === label)) continue
        const full = String(el.innerText || '').replace(/\\s+/g, ' ').trim()
        const description = full.startsWith(label) ? full.slice(label.length).trim() : ''
        models.push({ value: label, label, ...(description ? { description } : {}) })
      }
      const currentLabel = String(trigger.innerText || '').trim()
      const match = models.find((model) => model.label === currentLabel)
      const result = {
        ok: true, source: 'workbuddy-ui',
        current: { model: match ? match.value : currentLabel, modelLabel: currentLabel },
        models, efforts: [],
      }
      try { trigger.click() } catch {}
      return result
    })()`)
    if (!state || state.ok === false) throw new Error(state && state.error ? state.error : '读取 WorkBuddy 模型失败')
    return state
  } finally { session.close() }
}

async function setWorkBuddyModel(port = 9333, selection = {}) {
  const desired = String(selection && selection.model || '').trim()
  if (!desired) throw new Error('请选择 WorkBuddy 模型')
  await waitForWorkBuddyReady(port, 30000)
  const session = await openPageSession(port, { preferredTitle: 'WorkBuddy' })
  try {
    const readCurrent = async () => await session.evaluate(`(() => { const trigger = document.querySelector('button.cr-model-selector__trigger'); return trigger ? { label: String(trigger.innerText || '').trim(), aria: String(trigger.getAttribute('aria-label') || '') } : null })()`)
    const current = await readCurrent()
    if (current && (current.label === desired || current.aria === 'Select model: ' + desired)) return { ok: true, current: current.label }
    const initial = await session.evaluate(`(() => {
      const trigger = document.querySelector('button.cr-model-selector__trigger')
      if (!trigger) return { ok: false, error: '未找到 WorkBuddy 模型选择器' }
      if (!document.querySelector('.cr-model-selector__menu')) trigger.click()
      return { ok: true }
    })()`)
    if (!initial || !initial.ok) throw new Error(initial && initial.error ? initial.error : '无法打开 WorkBuddy 模型菜单')
    let opened = false
    for (let i = 0; i < 40; i += 1) {
      await sleep(100)
      opened = await session.evaluate("Boolean(document.querySelector('.cr-model-selector__menu'))")
      if (opened) break
    }
    if (!opened) throw new Error('WorkBuddy 模型菜单没有打开')
    const selected = await session.evaluate(`(() => {
      const desired = ${JSON.stringify(desired)}
      const menu = document.querySelector('.cr-model-selector__menu')
      if (!menu) return { ok: false, error: 'WorkBuddy 模型菜单没有打开' }
      const option = [...menu.querySelectorAll('[role=option]')].find((el) => {
        if (el.getAttribute('aria-disabled') === 'true') return false
        const nameEl = el.querySelector('.cr-model-selector__item-name')
        return String(nameEl ? nameEl.textContent : el.textContent || '').replace(/\\s+/g, ' ').trim() === desired
      })
      if (!option) return { ok: false, error: 'WorkBuddy 模型菜单没有此选项：' + desired }
      option.click()
      return { ok: true }
    })()`)
    if (!selected || !selected.ok) throw new Error(selected && selected.error ? selected.error : '切换 WorkBuddy 模型失败')
    for (let i = 0; i < 40; i += 1) {
      await sleep(150)
      const now = await readCurrent()
      if (now && (now.label === desired || now.aria === 'Select model: ' + desired)) return { ok: true, current: now.label }
    }
    const now = await readCurrent()
    throw new Error('WorkBuddy 没有切换到所选模型（当前：' + (now ? now.label : '未知') + '）')
  } finally { session.close() }
}


/** Shared in-page helpers for Doubao's Radix menus. */
const DOUBAO_MENU_HELPERS = [
  'const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))',
  'const firePointer = (el, types) => {',
  '  const box = el.getBoundingClientRect()',
  '  const opts = { bubbles: true, cancelable: true, clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, button: 0, buttons: 1, pointerType: "mouse", isPrimary: true }',
  '  for (const type of types) {',
  '    if (type.startsWith("pointer")) el.dispatchEvent(new PointerEvent(type, opts))',
  '    else el.dispatchEvent(new MouseEvent(type, opts))',
  '  }',
  '}',
  'const clickEl = (el) => firePointer(el, ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])',
  'const hoverEl = (el) => firePointer(el, ["pointerover", "pointerenter", "mouseover", "mousemove"])',
  'const closeMenus = () => {',
  '  for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click"]) document.body.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, button: 0 }))',
  '}',
  'const modelButton = () => document.querySelector(`[data-testid="chat_input_action_model"]`)',
  'const openModelMenu = async () => {',
  '  const button = modelButton()',
  '  if (!button) return null',
  '  const existing = [...document.querySelectorAll("[role=menu]")].find((menu) => menu.offsetParent !== null && /推理强度/.test(String(menu.innerText || "")))',
  '  if (existing) return existing',
  '  clickEl(button)',
  '  for (let i = 0; i < 30; i += 1) {',
  '    await sleep(100)',
  '    const menu = [...document.querySelectorAll("[role=menu]")].find((node) => node.offsetParent !== null && /推理强度/.test(String(node.innerText || "")))',
  '    if (menu) return menu',
  '  }',
  '  return null',
  '}',
  'const modelValue = (el) => {',
  '  const title = el.querySelector("[title]")',
  '  const label = String((title && title.getAttribute("title")) || el.innerText || "").replace(/\\s+/g, " ").trim()',
  '  const key = el.getAttribute("data-selector-key")',
  '  return { value: key || ("label:" + label), label }',
  '}',
  'const modelItemsOf = (menu) => [...menu.querySelectorAll("[role=menuitem]")].filter((el) => el.offsetParent !== null && el.closest("[role=menu]") === menu && !el.hasAttribute("aria-haspopup") && el.getAttribute("aria-disabled") !== "true")',
].join('\n')

async function listDoubaoModels(port = 9334) {
  await waitForDoubaoReady(port, 30000)
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  try {
    const result = await session.evaluate(`(async () => {
      ${DOUBAO_MENU_HELPERS}
      try {
        closeMenus(); await sleep(150)
        const button = modelButton()
        if (!button) return { ok: false, error: '未找到豆包模型选择器' }
        const menu = await openModelMenu()
        if (!menu) return { ok: false, error: '豆包模型菜单没有打开' }
        const models = []
        let selectedModel = ''
        let selectedLabel = ''
        for (const el of modelItemsOf(menu)) {
          const info = modelValue(el)
          if (!info.label) continue
          const full = String(el.innerText || '').replace(/\\s+/g, ' ').trim()
          const description = full.startsWith(info.label) ? full.slice(info.label.length).trim() : full
          if (!models.some((model) => model.value === info.value)) models.push({ value: info.value, label: info.label, ...(description ? { description } : {}) })
          if (el.getAttribute('data-model-selected') === 'true') { selectedModel = info.value; selectedLabel = info.label }
        }
        const lines = String(button.innerText || '').split(/\\n+/).map((line) => line.trim()).filter(Boolean)
        if (!selectedModel) {
          const chosen = models.find((model) => model.label === lines[0]) || models[0]
          if (chosen) { selectedModel = chosen.value; selectedLabel = chosen.label }
        }
        const efforts = []
        const trigger = menu.querySelector('[data-slot="dropdown-menu-sub-trigger"]')
        if (trigger) {
          hoverEl(trigger)
          for (let i = 0; i < 25; i += 1) {
            await sleep(100)
            const controls = trigger.getAttribute('aria-controls')
            const submenu = controls ? document.getElementById(controls) : null
            if (!submenu || !submenu.querySelector('[role=menuitem]')) continue
            for (const el of submenu.querySelectorAll('[role=menuitem]')) {
              const label = String(el.innerText || '').replace(/\\s+/g, ' ').trim()
              if (label && !efforts.some((effort) => effort.value === label)) efforts.push({ value: label, label })
            }
            break
          }
        }
        const currentEffortLabel = efforts.map((effort) => effort.label).find((label) => lines.indexOf(label) >= 0) || ''
        const currentEffort = efforts.find((effort) => effort.label === currentEffortLabel)
        const current = { model: selectedModel || lines[0] || '', modelLabel: selectedLabel || lines[0] || '' }
        if (currentEffort) { current.effort = currentEffort.value; current.effortLabel = currentEffort.label }
        return { ok: true, source: 'doubao-ui', current, models, efforts }
      } finally { try { closeMenus() } catch {} }
    })()`)
    if (!result || result.ok === false) throw new Error(result && result.error ? result.error : '读取豆包模型失败')
    return result
  } finally { session.close() }
}

async function setDoubaoModel(port = 9334, selection = {}) {
  const desiredModel = selection && typeof selection.model === 'string' ? selection.model : ''
  const desiredEffort = selection && typeof selection.effort === 'string' ? selection.effort : ''
  await waitForDoubaoReady(port, 30000)
  const session = await openPageSession(port, { chooseTarget: chooseDoubaoPageTarget })
  try {
    const result = await session.evaluate(`(async () => {
      ${DOUBAO_MENU_HELPERS}
      const desiredModel = ${JSON.stringify(desiredModel)}
      const desiredEffort = ${JSON.stringify(desiredEffort)}
      try {
        closeMenus(); await sleep(150)
        const button = modelButton()
        if (!button) return { ok: false, error: '未找到豆包模型选择器' }
        const readLines = () => String(button.innerText || '').split(/\\n+/).map((line) => line.trim()).filter(Boolean)
        const waitFor = async (predicate, attempts = 30, delay = 150) => {
          for (let i = 0; i < attempts; i += 1) {
            if (predicate()) return true
            await sleep(delay)
          }
          return Boolean(predicate())
        }
        if (desiredModel) {
          const menu = await openModelMenu()
          if (!menu) return { ok: false, error: '豆包模型菜单没有打开' }
          const target = modelItemsOf(menu).map((el) => ({ el, info: modelValue(el) })).find((item) => item.info.value === desiredModel)
          if (!target) return { ok: false, error: '豆包模型菜单没有此选项' }
          const targetLabel = target.info.label
          clickEl(target.el)
          const menuClosed = await waitFor(() => ![...document.querySelectorAll('[role=menu]')].some((node) => node.offsetParent !== null && /推理强度/.test(String(node.innerText || ''))), 25, 150)
          if (!menuClosed) return { ok: false, error: '豆包没有切换到所选模型（菜单仍未关闭）' }
          let applied = await waitFor(() => readLines().includes(targetLabel), 25, 150)
          if (!applied) {
            closeMenus(); await sleep(150)
            const verifyMenu = await openModelMenu()
            if (verifyMenu) applied = Boolean(modelItemsOf(verifyMenu).map((el) => ({ el, info: modelValue(el) })).find((item) => item.el.getAttribute('data-model-selected') === 'true' && (item.info.value === desiredModel || item.info.label === targetLabel)))
          }
          if (!applied) return { ok: false, error: '豆包没有切换到所选模型（当前：' + readLines().join(' / ') + '）' }
        }
        if (desiredEffort) {
          closeMenus(); await sleep(150)
          const menu = await openModelMenu()
          if (!menu) return { ok: false, error: '豆包模型菜单没有打开' }
          const trigger = menu.querySelector('[data-slot="dropdown-menu-sub-trigger"]')
          if (!trigger) return { ok: false, error: '当前豆包模型没有推理强度选项' }
          hoverEl(trigger)
          let submenu = null
          for (let i = 0; i < 25; i += 1) {
            await sleep(100)
            const controls = trigger.getAttribute('aria-controls')
            const candidate = controls ? document.getElementById(controls) : null
            if (candidate && candidate.querySelector('[role=menuitem]')) { submenu = candidate; break }
          }
          if (!submenu) return { ok: false, error: '豆包推理强度菜单没有打开' }
          const effortItem = [...submenu.querySelectorAll('[role=menuitem]')].find((el) => String(el.innerText || '').replace(/\\s+/g, ' ').trim() === desiredEffort)
          if (!effortItem) return { ok: false, error: '豆包没有推理强度选项：' + desiredEffort }
          clickEl(effortItem)
          const effortApplied = await waitFor(() => readLines().includes(desiredEffort), 30, 150)
          if (!effortApplied) return { ok: false, error: '豆包没有应用所选推理强度（当前：' + readLines().join(' / ') + '）' }
        }
        const lines = readLines()
        return { ok: true, text: String(button.innerText || '').trim(), lines, applied: { model: desiredModel, effort: desiredEffort } }
      } finally { try { closeMenus() } catch {} }
    })()`)
    if (!result || result.ok === false) throw new Error(result && result.error ? result.error : '切换豆包模型失败')
    return result
  } finally { session.close() }
}
module.exports = {
  PLATFORM_DEFINITIONS,
  roleCapabilities,
  definition,
  resolveExecutable,
  listPlatforms,
  launchPlatform,
  isAutomationReady,
  choosePageTarget,
  openPageSession,
  probeWorkBuddy,
  readWorkBuddy,
  readWorkBuddyConversation,
  readWorkBuddyQuota,
  listWorkBuddyModels,
  setWorkBuddyModel,
  listDoubaoModels,
  setDoubaoModel,
  workBuddySessionIdFromLocation,
  matchWorkBuddyReply,
  findDoubaoUserIndex,
  attachNativeFiles,
  startNewWorkBuddyConversation,
  listWorkBuddyChats,
  listDoubaoChats,
  openWorkBuddyConversation,
  stopWorkBuddyGeneration,
  submitWorkBuddyMessage,
  sendWorkBuddyMessage,
  chooseDoubaoPageTarget,
  probeDoubao,
  waitForDoubaoReady,
  ensureDoubaoLocalMode,
  startNewDoubaoConversation,
  openDoubaoConversation,
  stopDoubaoGeneration,
  readDoubaoConversation,
  submitDoubaoMessage,
  sendDoubaoMessage,
  workBuddyChatSurfaceReady,
}
