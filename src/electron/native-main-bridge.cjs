'use strict'

// AgentHub integration for native desktop main sessions. WorkBuddy receives the
// AgentHub stdio MCP server through its own MCP Hub config; Doubao runs the
// AgentHub CLI wrapper from its local-computer terminal. Both resolve their
// AgentHub conversation from the native chat that is currently selected, so a
// long-lived MCP process always follows the correct project and worker list.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { definition, readWorkBuddyConversation, readDoubaoConversation, roleCapabilities } = require('./platforms.cjs')
const { ConversationStore } = require('./conversation-store.cjs')
const { listProjects } = require('./project-library.cjs')

const MCP_SERVER_NAME = 'agenthub'
const KNOWN_WORKERS = ['workbuddy', 'codex', 'doubao', 'dsh']
const WORKER_LABELS = { workbuddy: 'WorkBuddy', codex: 'Codex', doubao: '豆包', dsh: 'DSH' }
const WORKER_TOOLS = { workbuddy: 'agenthub_worker', codex: 'agenthub_worker', doubao: 'agenthub_worker', dsh: 'agenthub_worker' }

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, Math.max(0, ms))) }
function normalizedPlatform(platformId) {
  const id = String(platformId || '').toLowerCase()
  if (id !== 'workbuddy' && id !== 'doubao') throw new Error('原生主会话只支持 WorkBuddy 或豆包')
  return id
}
function resolveUserData(options = {}) {
  if (options.userData) return path.resolve(String(options.userData))
  if (process.env.AGENTHUB_USER_DATA) return path.resolve(process.env.AGENTHUB_USER_DATA)
  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
  return path.join(appData, 'AgentHub Console')
}
function resolveHubRoot(options = {}) {
  const candidates = []
  if (options.hubRoot) candidates.push(path.resolve(String(options.hubRoot)))
  if (process.env.AGENTHUB_HOME) candidates.push(path.resolve(process.env.AGENTHUB_HOME))
  if (process.env.AGENTHUB_PROJECT_DIR) {
    const projectRoot = path.resolve(process.env.AGENTHUB_PROJECT_DIR)
    candidates.push(path.resolve(projectRoot, '..', '..', '..', '..'))
  }
  for (const candidate of candidates) {
    try { if (fs.statSync(path.join(candidate, '协作', 'bus', 'projects')).isDirectory()) return candidate } catch {}
  }
  return null
}
function skillLibraryForHub(hubRoot) {
  if (!hubRoot) return null
  const candidate = path.join(hubRoot, '通用', '技能')
  try { return fs.statSync(candidate).isDirectory() ? candidate : null } catch { return null }
}
function writeIfChanged(filePath, content) {
  try { if (fs.readFileSync(filePath, 'utf8') === content) return false } catch {}
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temp = filePath + '.tmp-' + process.pid + '-' + Date.now()
  fs.writeFileSync(temp, content, 'utf8')
  try { fs.renameSync(temp, filePath) } catch (error) { try { fs.rmSync(temp, { force: true }) } catch {} ; fs.writeFileSync(filePath, content, 'utf8') }
  return true
}
function mcpEntryFor(options) {
  const hubRoot = resolveHubRoot(options)
  if (!hubRoot) throw new Error('无法定位 AgentHub 根目录（AGENTHUB_HOME）')
  const scriptDir = options.scriptDir ? path.resolve(String(options.scriptDir)) : __dirname
  const serverScript = path.join(scriptDir, 'native-main-mcp.cjs')
  return {
    command: options.executablePath ? path.resolve(String(options.executablePath)) : process.execPath,
    args: [serverScript],
    env: {
      ELECTRON_RUN_AS_NODE: '1',
      AGENTHUB_HOME: hubRoot,
      AGENTHUB_USER_DATA: resolveUserData(options),
      AGENTHUB_ORCHESTRATION_DIR: path.join(resolveUserData(options), 'orchestration'),
      AGENTHUB_PROJECT_DIR: '',
      AGENTHUB_NATIVE_MAIN: 'workbuddy',
      AGENTHUB_NATIVE_PORT: '9333',
      ...(options.userConfirmation && options.userConfirmation.url ? {
        AGENTHUB_USER_CONFIRM_URL: String(options.userConfirmation.url),
        AGENTHUB_USER_CONFIRM_TOKEN: String(options.userConfirmation.token || ''),
      } : {}),
      ...(options.platformRuntime && options.platformRuntime.url ? {
        AGENTHUB_PLATFORM_RUNTIME_URL: String(options.platformRuntime.url),
        AGENTHUB_PLATFORM_RUNTIME_TOKEN: String(options.platformRuntime.token || ''),
      } : {}),
    },
  }
}
function ensureWorkBuddyMcpConfig(options = {}) {
  const configDir = options.workBuddyConfigDir ? path.resolve(String(options.workBuddyConfigDir)) : path.join(os.homedir(), '.workbuddy')
  if (!fs.existsSync(configDir)) return { skipped: true, reason: 'WorkBuddy 配置目录不存在', configDir }
  const filePath = path.join(configDir, 'mcp.json')
  let current = { mcpServers: {} }
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (raw) current = JSON.parse(raw)
  }
  if (!current || typeof current !== 'object' || Array.isArray(current)) current = { mcpServers: {} }
  if (!current.mcpServers || typeof current.mcpServers !== 'object' || Array.isArray(current.mcpServers)) current.mcpServers = {}
  const entry = mcpEntryFor(options)
  const previous = current.mcpServers[MCP_SERVER_NAME]
  const same = JSON.stringify(previous) === JSON.stringify(entry)
  if (!same) {
    current.mcpServers[MCP_SERVER_NAME] = entry
    writeIfChanged(filePath, JSON.stringify(current, null, 2) + '\n')
  }
  return { updated: !same, filePath, entry, mcpServers: Object.keys(current.mcpServers) }
}
function cliWrapperContent(platformId, options) {
  const normalized = normalizedPlatform(platformId)
  const hubRoot = resolveHubRoot(options)
  if (!hubRoot) throw new Error('无法定位 AgentHub 根目录（AGENTHUB_HOME）')
  const scriptDir = options.scriptDir ? path.resolve(String(options.scriptDir)) : __dirname
  const executable = options.executablePath ? path.resolve(String(options.executablePath)) : process.execPath
  const cliScript = path.join(scriptDir, 'native-main-cli.cjs')
  return [
    '@echo off',
    'setlocal',
    'set "ELECTRON_RUN_AS_NODE=1"',
    'set "AGENTHUB_HOME=' + hubRoot + '"',
    'set "AGENTHUB_USER_DATA=' + resolveUserData(options) + '"',
    'set "AGENTHUB_ORCHESTRATION_DIR=' + path.join(resolveUserData(options), 'orchestration') + '"',
    'set "AGENTHUB_PROJECT_DIR="',
    'set "AGENTHUB_NATIVE_MAIN=' + normalized + '"',
    'set "AGENTHUB_NATIVE_PORT=' + (normalized === 'workbuddy' ? '9333' : '9334') + '"',
    ...(options.userConfirmation && options.userConfirmation.url ? [
      'set "AGENTHUB_USER_CONFIRM_URL=' + String(options.userConfirmation.url) + '"',
      'set "AGENTHUB_USER_CONFIRM_TOKEN=' + String(options.userConfirmation.token || '') + '"',
    ] : []),
    ...(options.platformRuntime && options.platformRuntime.url ? [
      'set "AGENTHUB_PLATFORM_RUNTIME_URL=' + String(options.platformRuntime.url) + '"',
      'set "AGENTHUB_PLATFORM_RUNTIME_TOKEN=' + String(options.platformRuntime.token || '') + '"',
    ] : []),
    '"' + executable + '" "' + cliScript + '" %*',
  ].join('\r\n') + '\r\n'
}
function ensureNativeCliWrappers(options = {}) {
  const binDir = options.binDir ? path.resolve(String(options.binDir)) : path.join(os.homedir(), '.agenthub', 'bin')
  const paths = {}
  for (const platformId of ['doubao', 'workbuddy']) {
    const filePath = path.join(binDir, 'agenthub-' + platformId + '.cmd')
    writeIfChanged(filePath, cliWrapperContent(platformId, options))
    paths[platformId] = filePath
  }
  return paths
}
function ensureNativeMainBridge(options = {}) {
  const hubRoot = resolveHubRoot(options)
  if (!hubRoot) throw new Error('无法定位 AgentHub 根目录（AGENTHUB_HOME）')
  const workBuddyMcp = ensureWorkBuddyMcpConfig({ ...options, hubRoot })
  const cliPaths = ensureNativeCliWrappers({ ...options, hubRoot })
  return { hubRoot, workBuddyMcp, cliPaths }
}

async function resolveNativeMainContext(platformId, options = {}) {
  const normalized = normalizedPlatform(platformId)
  const port = Number(options.port) || (definition(normalized) && definition(normalized).port) || (normalized === 'workbuddy' ? 9333 : 9334)
  const userData = resolveUserData(options)
  const hubRoot = resolveHubRoot(options)
  if (hubRoot) process.env.AGENTHUB_HOME = hubRoot
  const readNative = typeof options.readNativeConversation === 'function'
    ? options.readNativeConversation
    : (normalized === 'workbuddy' ? readWorkBuddyConversation : readDoubaoConversation)
  const readProjects = typeof options.listProjectsImpl === 'function' ? options.listProjectsImpl : listProjects
  const store = options.conversationStore || new ConversationStore(path.join(userData, 'conversations.json'))
  const waitMs = options.waitMs === undefined ? 3500 : Math.max(0, Number(options.waitMs) || 0)
  const deadline = Date.now() + waitMs
  let lastError = null
  while (true) {
    try {
      const native = await readNative(port)
      const nativeSessionId = native && native.sessionId ? String(native.sessionId) : null
      if (!nativeSessionId) throw new Error(WORKER_LABELS[normalized] + ' 当前没有选中的会话；请在 AgentHub 中打开对应的主对话后再使用 AgentHub 工具。')
      const matches = store.list()
        .filter(item => !item.archivedAt && item.mainSessionId && String(item.mainSessionId) === nativeSessionId && item.group && item.group.mainPlatformId === normalized)
        .sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')))
      if (!matches.length) throw new Error('当前 ' + WORKER_LABELS[normalized] + ' 会话（' + nativeSessionId + '）没有绑定到 AgentHub 主对话；请先在 AgentHub 中打开对应的主对话。')
      const conversation = store.get(matches[0].id)
      if (!conversation) throw new Error('找不到已绑定的 AgentHub 会话：' + matches[0].id)
      const listed = readProjects()
      const project = listed && Array.isArray(listed.projects) ? listed.projects.find(item => item.id === conversation.projectId) : null
      if (!project || !project.root) throw new Error('找不到 AgentHub 会话所属项目：' + conversation.projectId)
      const workers = [...new Set((conversation.group && Array.isArray(conversation.group.workerPlatformIds) ? conversation.group.workerPlatformIds : [])
        .map(String)
        .filter(id => KNOWN_WORKERS.includes(id) && id !== normalized && roleCapabilities(id).worker))]
      return {
        platformId: normalized,
        nativePort: port,
        nativeSessionId,
        conversationId: conversation.id,
        title: conversation.title || '',
        projectId: project.id,
        projectRoot: project.root,
        workerModels: conversation.workerModels && typeof conversation.workerModels === 'object' ? conversation.workerModels : {},
        mainPlatformId: normalized,
        workerPlatforms: workers,
        activityDir: path.join(userData, 'activity'),
        skillLibrary: options.skillLibrary !== undefined ? options.skillLibrary : skillLibraryForHub(hubRoot || path.resolve(project.root, '..', '..', '..', '..')),
      }
    } catch (error) {
      lastError = error
      if (Date.now() >= deadline) break
      await sleep(350)
    }
  }
  throw new Error(lastError && lastError.message ? lastError.message : String(lastError))
}

function toolListForWorkers(workers) {
  return workers.map(id => WORKER_LABELS[id] + '（' + WORKER_TOOLS[id] + '）').join('、')
}
function buildNativeMainPreamble(input = {}) {
  const platformId = normalizedPlatform(input.platformId)
  const workers = [...new Set((Array.isArray(input.workerPlatforms) ? input.workerPlatforms : [])
    .map(String)
    .filter(id => KNOWN_WORKERS.includes(id) && id !== platformId && roleCapabilities(id).worker))]
  const conversationId = String(input.conversationId || '')
  const cwd = String(input.cwd || '')
  const label = WORKER_LABELS[platformId]
  const header = '【AgentHub 主 Agent 上下文】'
  const identity = '你正在 AgentHub 对话 ' + conversationId + ' 中担任主 Agent（' + label + '）。项目目录：' + cwd + '。'
  if (platformId === 'workbuddy') {
    if (!workers.length) {
      return header + '\n' + identity + '本对话当前没有启用任何子 Agent；请直接处理用户请求，不要声称派发子 Agent，也不要编造子 Agent 的回复。'
    }
    return header + '\n' + identity +
      '本对话启用的子 Agent：' + toolListForWorkers(workers) + '。需要子 Agent 时，必须调用 agenthub_worker 的 send 动作交给宿主；send 只确认原生平台接收，不等待最终答复，宿主会持续读取原生进度并把最终/失败/提问作为平台事件自动回传。可用 agenthub_worker(status) 查看真实进度，用 agenthub_goal 查看平台 Goal 和在途 Worker；用 agenthub_plan 维护节点、待办、负责人和验收；用 agenthub_learning 记录事故和已验证教训；用 agenthub_archive 检索/读取已归档的平台会话（list/search/read），共享历史对话和项目产物索引。派发前可调用 agenthub_quota 查看余额，低或未知额度必须先向用户说明；不要按等待时长判失败，不要重复派发，不得声称调用了未调用的工具或编造子 Agent 的回复，也不要把 WorkBuddy 当自己的子 Agent 调用。'
  }
  // Use forward slashes in the displayed command: the native chat renders
  // backslash-dot as Markdown escaping and would otherwise hide the separator
  // in C:\Users\...\.agenthub. cmd.exe accepts this quoted path form.
  const cliPath = String(input.cliPath || path.join(os.homedir(), '.agenthub', 'bin', 'agenthub-doubao.cmd')).replace(/\\/g, '/')
  if (!workers.length) {
    return header + '\n' + identity + '本对话当前没有启用任何子 Agent；请直接处理用户请求，不要声称派发子 Agent，也不要编造子 Agent 的回复。可用本地终端运行 "' + cliPath + '" status 核对 AgentHub 绑定。'
  }
  const commands = workers.map(id => '- ' + WORKER_LABELS[id] + '："' + cliPath + '" worker send ' + id + ' "<完整任务>"').join('\n')
  return header + '\n' + identity +
    '本对话启用的子 Agent：' + workers.map(id => WORKER_LABELS[id]).join('、') + '。需要子 Agent 时，必须用本地电脑终端执行以下 AgentHub 命令，并读取真实接收回执：\n' + commands + '\n' +
    'worker send 只确认目标平台原生会话接收，不等待最终答复；宿主会继续观察原生进度，最终/失败/中途提问会作为平台事件自动回到当前对话。长任务可先把完整任务写入 UTF-8 文件，再执行 "' + cliPath + '" worker send <平台> --text-file "<文件路径>"。另可执行 "' + cliPath + '" worker status 查看真实进度、"' + cliPath + '" worker reply <dispatchId> "<答复>"、"' + cliPath + '" worker cancel <dispatchId>、"' + cliPath + '" goal status 查看平台 Goal、"' + cliPath + '" archive search "<关键词>" 检索已归档的平台会话、"' + cliPath + '" quota 查看余额、"' + cliPath + '" status 查看当前绑定。不要按等待时长判失败或重复派发；派发前先检查额度，低或未知额度必须先向用户说明。不得声称运行了未运行的命令，也不得编造子 Agent 的回复。'
}

module.exports = {
  MCP_SERVER_NAME, KNOWN_WORKERS, WORKER_LABELS, WORKER_TOOLS,
  resolveUserData, resolveHubRoot, resolveNativeMainContext, buildNativeMainPreamble,
  ensureWorkBuddyMcpConfig, ensureNativeCliWrappers, ensureNativeMainBridge,
  mcpEntryFor, cliWrapperContent,
}
