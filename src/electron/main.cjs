'use strict'

const path = require('node:path')
const fs = require('node:fs')
const { execFile } = require('node:child_process')
const { app, BrowserWindow, ipcMain, screen, clipboard, shell } = require('electron')
const { DesktopTaskStore } = require('./store.cjs')
const { readProjectTasks, findProjectRoot, resolveTaskClosures } = require('./project-tasks.cjs')
const { listProjects, createProject, renameProject, readProjectMeta } = require('./project-library.cjs')
const { prepareProjectWorkspace, projectWorkspacePath, projectRuntimePath } = require('./workspace-storage.cjs')
const { readActiveProject, writeActiveProject, clearActiveProject } = require('./active-project.cjs')
const { probePlatformPath, readPlatformPathOverrides, writePlatformPathOverrides } = require('./platform-paths.cjs')
const { recordTask: recordTaskPackage, listAvailableSkills } = require('./task-records.cjs')
const { MainAgentSession } = require('./main-agent-session.cjs')
const { shouldPersistMainSessionId } = require('./main-session-binding.cjs')
const { CodexMainSession } = require('./codex-main-session.cjs')
const { AutomationMainSession } = require('./automation-main-session.cjs')
const { ensureNativeMainBridge } = require('./native-main-bridge.cjs')
const { getKnowledge, saveRule, listProjectArtifacts, readConversationEvents } = require('./knowledge.cjs')
const { ConversationStore } = require('./conversation-store.cjs')
const { storeAttachments, attachmentDataUrl, resolveAttachmentPath, resolveAttachmentForAgent } = require('./attachments.cjs')
const {
  getProjectConfig, savePlatformConnection, removePlatformConnection,
  savePlatformGroup, removePlatformGroup, setCurrentPlatformGroup,
} = require('./project-settings.cjs')
const { WindowHost } = require('./window-host.cjs')
const {
  definition, listPlatforms, launchPlatform, roleCapabilities, isAutomationReady, readWorkBuddy,
  readWorkBuddyConversation, readDoubaoConversation, submitWorkBuddyMessage, sendWorkBuddyMessage,
  listWorkBuddyChats, listDoubaoChats,
} = require('./platforms.cjs')
const { readSessionConversation, listProjectSessions, readProjectSession } = require('./platform-sessions.cjs')
const { getQuotas, getPlatformQuota, setQuotaMode } = require('./quotas.cjs')
const { PlatformMirrorManager } = require('./platform-mirror.cjs')
const dispatchLedger = require('./dispatch-ledger.cjs')
const { createWorkBuddyMcpServer, createPlatformAdapter } = require('./mcp-workbuddy-server.cjs')
const { explainMainAgentError } = require('./main-agent-errors.cjs')
const { listWorkerModelCatalog, resolveWorkerModelCatalog } = require('./worker-models.cjs')
const { UserConfirmationBroker, startUserConfirmationServer } = require('./user-confirmation.cjs')
const { PlatformGoalStore } = require('./platform-goal.cjs')
const { startPlatformRuntimeServer } = require('./platform-runtime-bridge.cjs')
const { assessManagedWorkState, createAlertThrottle } = require('./managed-work-guard.cjs')
const { createPlatformHostRuntime } = require('./platform-host-runtime.cjs')
const { WorkBuddyWorkerAdapter, DoubaoWorkerAdapter } = require('./platform-native-adapters.cjs')
const { CodexCliAdapter } = require('./codex-cli-adapter.cjs')
const { archivePlatformSessions, archiveSingleSession } = require('./platform-archive-runtime.cjs')
const platformArchive = require('./platform-archive.cjs')

app.setName('AgentHub Console')

// The public edition can run beside the local test edition with its own
// Chromium profile, conversation store and ledger. Keep this before the
// single-instance lock so the two editions do not fight over one lock.
if (process.env.AGENTHUB_USER_DATA_DIR) {
  try { app.setPath('userData', path.resolve(process.env.AGENTHUB_USER_DATA_DIR)) }
  catch (error) { console.error('failed to set userData directory: ' + (error && error.message ? error.message : error)) }
}

const gotLock = app.requestSingleInstanceLock()
if (!gotLock) {
  app.quit()
} else {
  let mainWindow = null
  let store = null
  let windowHost = null
  let mirrorManager = null
  let activeProjectFile = null
  const platformIconCache = new Map()
  let manualPlatformPaths = {}
  let platformPathsFile = null
  let mainAgentSession = null
  let nativeMainBridge = null
  let conversationStore = null
  let activeConversationId = null
  let mainAgentConversationId = null
  let shutdownStarted = false
  let lateWorkerWatchStarter = null
  let lateWorkerWatchStopper = null
  let userConfirmationBroker = null
  let userConfirmationServer = null
  let platformRuntimeStore = null
  let platformRuntimeServer = null
  let platformLoopStarter = null
  let platformLoopStopper = null
  let platformHostRuntime = null

  function logDesktop(message) {
    try {
      const dir = path.join(app.getPath('userData'), 'logs')
      fs.mkdirSync(dir, { recursive: true })
      fs.appendFileSync(path.join(dir, 'main.log'), new Date().toISOString() + ' ' + message + '\n')
    } catch {}
  }

  function currentGroupWorkerPlatforms() {
    try {
      const root = findProjectRoot()
      const project = root ? readProjectMeta(root) : null
      if (!project) return []
      const { config } = getProjectConfig(project.id)
      const group = config.platformGroups.find(item => item.id === config.currentGroupId)
      if (!group) return []
      return group.workerConnectionIds
        .map(id => config.platformConnections.find(connection => connection.id === id))
        .filter(Boolean)
        .map(connection => connection.platformId)
    } catch (error) {
      logDesktop('worker-platforms lookup failed: ' + (error && error.message ? error.message : error))
      return ['workbuddy']
    }
  }


  function activityDirectory() {
    return path.join(app.getPath('userData'), 'activity')
  }

  function projectForConversation(conversation) {
    if (!conversation) return null
    return listProjects().projects.find(project => project.id === conversation.projectId) || null
  }

  async function activateConversation(conversationId) {
    const nextId = conversationId ? String(conversationId) : null
    if (nextId === activeConversationId) return conversationStore && nextId ? conversationStore.get(nextId) : null
    activeConversationId = nextId
    await resetMainSessionForConfigChange()
    if (!nextId) return null
    const conversation = conversationStore.get(nextId)
    if (!conversation) throw new Error('找不到会话：' + nextId)
    const project = projectForConversation(conversation)
    if (!project) throw new Error('会话所属项目已不存在')
    const currentRoot = findProjectRoot()
    if (!currentRoot || path.resolve(currentRoot) !== path.resolve(project.root)) {
      activeConversationId = null
      throw new Error('请先切换到该会话所属的项目')
    }
    if (!conversation.group || !roleCapabilities(conversation.group.mainPlatformId).main) {
      activeConversationId = null
      throw new Error('该会话的主 Agent 暂不支持在 AgentHub 中继续')
    }
    return conversation
  }
  async function resetMainSessionForConfigChange() {
    const session = mainAgentSession
    mainAgentSession = null
    mainAgentConversationId = null
    if (!session) return
    try { await session.stop() } catch (error) {
      logDesktop('main-agent stop after config change failed: ' + (error && error.message ? error.message : error))
    }
  }

  function send(channel, payload) {
    if (!mainWindow || mainWindow.isDestroyed()) return
    const contents = mainWindow.webContents
    if (!contents || contents.isDestroyed()) return
    contents.send(channel, payload)
  }

  function reportError(error) {
    const message = error instanceof Error ? error.message : String(error)
    console.error('[desktop]', message)
    logDesktop('error: ' + message)
    send('desktop:error', message)
  }

  function broadcastState() {
    if (!store) return
    send('desktop:state-changed', store.snapshot())
  }

  function activateProject(projectId) {
    const id = String(projectId || '').trim()
    if (!id) throw new Error('缺少项目标识')
    const project = listProjects().projects.find(item => item.id === id)
    if (!project) throw new Error('找不到 AgentHub 项目：' + id)
    const nextStore = new DesktopTaskStore(projectWorkspacePath(project.root), {
      runtimeFilePath: projectRuntimePath(app.getPath('userData'), project.id),
    })
    if (activeProjectFile) writeActiveProject(activeProjectFile, project)
    process.env.AGENTHUB_PROJECT_DIR = project.root
    if (windowHost) {
      try {
        const detached = windowHost.detachAll(true)
        if (detached.failed > 0) reportError('有平台窗口未能释放到桌面，项目已切换。')
      } catch (error) {
        reportError(error)
      }
    }
    store = nextStore
    broadcastState()
    return { project }
  }

  function deactivateProject() {
    if (activeProjectFile) {
      try { clearActiveProject(activeProjectFile) } catch (error) { reportError(error) }
    }
    process.env.AGENTHUB_PROJECT_DIR = ''
    if (windowHost) {
      try {
        const detached = windowHost.detachAll(true)
        if (detached.failed > 0) reportError('有平台窗口未能释放到桌面，项目已切换。')
      } catch (error) {
        reportError(error)
      }
    }
    broadcastState()
  }

  function createMainWindow() {
    mainWindow = new BrowserWindow({
      width: 1280,
      height: 820,
      minWidth: 1040,
      minHeight: 680,
      show: false,
      backgroundColor: '#F2F2F7',
      title: 'AgentHub Console',
      icon: path.join(__dirname, 'assets', 'agent-hub.ico'),
      autoHideMenuBar: true,
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        // Let the glass header show through, so the caption buttons share
        // the same surface instead of sitting on a separate opaque strip.
        color: '#00000000',
        symbolColor: '#1d1d1f',
        height: 46,
      },
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webviewTag: false,
      },
    })

    const userData = app.getPath('userData')
    activeProjectFile = path.join(userData, 'active-project.json')
    platformPathsFile = path.join(userData, 'platform-paths.json')
    manualPlatformPaths = readPlatformPathOverrides(platformPathsFile)
    conversationStore = new ConversationStore(path.join(userData, 'conversations.json'))
    const rememberedProject = readActiveProject(activeProjectFile)
    if (rememberedProject && fs.existsSync(path.join(rememberedProject.root, 'PROJECT.md'))) {
      process.env.AGENTHUB_PROJECT_DIR = rememberedProject.root
    }
    const legacyWorkspacePath = path.join(userData, 'workspace.json')
    let workspacePath = legacyWorkspacePath
    let runtimeFilePath = null
    const projectRoot = findProjectRoot()
    if (projectRoot) {
      const prepared = prepareProjectWorkspace({ localPath: legacyWorkspacePath, projectRoot })
      workspacePath = prepared.workspacePath
      if (prepared.migrated) console.log('[workspace] migrated local workspace to', prepared.workspacePath)
      if (prepared.error) console.error('[workspace]', prepared.error)
      const project = readProjectMeta(projectRoot)
      if (project) runtimeFilePath = projectRuntimePath(userData, project.id)
    }
    try {
      const hubRoot = process.env.AGENTHUB_HOME ? path.resolve(process.env.AGENTHUB_HOME) : (projectRoot ? path.resolve(projectRoot, '..', '..', '..', '..') : null)
      nativeMainBridge = ensureNativeMainBridge({
        hubRoot, userData, executablePath: process.execPath, scriptDir: __dirname,
        userConfirmation: userConfirmationServer ? { url: userConfirmationServer.url, token: userConfirmationServer.token } : null,
        platformRuntime: platformRuntimeServer ? { url: platformRuntimeServer.url, token: platformRuntimeServer.token } : null,
      })
      logDesktop('native main bridge ready: WorkBuddy MCP=' + (nativeMainBridge.workBuddyMcp && !nativeMainBridge.workBuddyMcp.skipped) + ', Doubao CLI=' + Boolean(nativeMainBridge.cliPaths && nativeMainBridge.cliPaths.doubao))
    } catch (error) {
      logDesktop('native main bridge setup failed: ' + (error && error.message ? error.message : error))
    }
    store = new DesktopTaskStore(workspacePath, { runtimeFilePath })
    windowHost = new WindowHost({
      getMainWindow: () => mainWindow,
      stateFile: path.join(userData, 'embedded-windows.json'),
      onWindowsChanged: (windows) => send('desktop:windows-changed', windows),
      onWindowLost: (lost) => {
        try {
          store.markWindowLost(lost.paneId)
          broadcastState()
        } catch (error) {
          reportError(error)
        }
      },
      onError: reportError,
    })

    try {
      windowHost.enumerate()
    } catch (error) {
      reportError(error)
    }

    // Best-effort restoration of windows hosted by a crashed previous process.
    try {
      const recovered = windowHost.recoverPersisted()
      if (recovered.restored > 0) console.log('[desktop] recovered', recovered.restored, 'hosted window(s)')
    } catch (error) {
      reportError(error)
    }

    mainWindow.once('ready-to-show', () => {
      logDesktop('window ready-to-show')
      mainWindow.show()
      // The vendor Electron runtime reports display metrics in physical pixels
      // while BrowserWindow bounds are DIP on this machine; use the display scale
      // to fill the work area without going off-screen.
      try {
        const display = screen.getPrimaryDisplay()
        const scale = display.scaleFactor || 1
        const area = display.workArea
        mainWindow.setBounds({
          x: Math.round(area.x / scale),
          y: Math.round(area.y / scale),
          width: Math.round(area.width / scale),
          height: Math.round(area.height / scale),
        })
      } catch (error) {
        reportError(error)
      }
      try {
        windowHost.startForegroundWatch()
        windowHost.refreshForegroundTopmost()
      } catch (error) {
        reportError(error)
      }
      // One-shot catch-up for windows that were still restoring when the
      // renderer first enumerated. No background polling.
      setTimeout(() => {
        try { windowHost?.refreshWindows() } catch (error) { reportError(error) }
      }, 1500)
    })
    // Moving a host does not necessarily trigger a renderer resize.
    mainWindow.on('move', () => {
      try { windowHost.relayout() } catch (error) { reportError(error) }
    })
    mainWindow.on('focus', () => {
      try {
        windowHost.refreshWindows()
        windowHost.refreshForegroundTopmost()
      } catch (error) {
        reportError(error)
      }
    })

    mainWindow.on('blur', () => {
      setTimeout(() => {
        try {
          windowHost?.refreshForegroundTopmost()
        } catch (error) {
          reportError(error)
        }
      }, 30)
    })

    mainWindow.on('close', (event) => {
      if (!windowHost || windowHost.managed.size === 0) return
      const result = windowHost.detachAll()
      if (result.failed > 0) {
        event.preventDefault()
        reportError('有原平台窗口无法还原，已取消关闭。请先恢复该窗口后再试。')
      }
    })

    mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
      logDesktop('did-fail-load (' + code + '): ' + description)
      reportError('界面加载失败（' + code + '）：' + description)
    })

    mainWindow.webContents.on('render-process-gone', (_event, details) => {
      logDesktop('render-process-gone: ' + JSON.stringify(details || {}))
    })

    mirrorManager = new PlatformMirrorManager({ send: (channel, payload) => send(channel, payload) })

    mainWindow.on('closed', () => {
      mainWindow = null
    })

    const devUrl = process.env.AGENTHUB_DESKTOP_URL
    if (devUrl) {
      void mainWindow.loadURL(devUrl)
    } else {
      void mainWindow.loadFile(path.join(app.getAppPath(), 'dist', 'desktop', 'index.html'))
    }

    mainWindow.webContents.once('did-finish-load', () => {
      try {
        windowHost.refreshWindows()
      } catch (error) {
        reportError(error)
      }
    })

    registerIpc()
  }

  function registerIpc() {
    ipcMain.handle('desktop:get-state', () => store.snapshot())
    ipcMain.handle('desktop:get-workspace-diagnostics', () => (typeof store.diagnostics === 'function' ? store.diagnostics() : null))
    ipcMain.handle('desktop:get-windows', () => windowHost.refreshWindows())
    ipcMain.handle('desktop:get-project-tasks', () => readProjectTasks())
    const projectConfigCall = (work) => {
      try {
        const result = work()
        return { ok: true, projectId: result.project.id, projectRoot: result.project.root, config: result.config, connection: result.connection, group: result.group }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '项目配置失败' }
      }
    }
    ipcMain.handle('desktop:get-projects', () => listProjects())
    ipcMain.handle('desktop:create-project', (_event, input) => {
      try { return { ok: true, project: createProject(input || {}) } }
      catch (error) { return { ok: false, error: error && error.message ? error.message : '创建项目失败' } }
    })
    ipcMain.handle('desktop:rename-project', (_event, projectId, title) => {
      try { return { ok: true, project: renameProject(String(projectId || ''), String(title || '')) } }
      catch (error) { return { ok: false, error: error && error.message ? error.message : '重命名项目失败' } }
    })
    ipcMain.handle('desktop:delete-project', async (_event, projectId) => {
      try {
        const id = String(projectId || '').trim()
        const listed = listProjects()
        const project = listed.projects.find(item => item.id === id)
        if (!project) throw new Error('找不到 AgentHub 项目：' + id)
        const currentRoot = findProjectRoot()
        const deletingCurrent = Boolean(currentRoot && path.resolve(currentRoot) === path.resolve(project.root))
        const remaining = listed.projects.filter(item => item.id !== id)
        const conversations = conversationStore.list().filter(item => item.projectId === id)
        if (activeConversationId && conversations.some(item => item.id === activeConversationId)) {
          activeConversationId = null
          await resetMainSessionForConfigChange()
        }
        await shell.trashItem(project.root)
        for (const conversation of conversations) {
          try { conversationStore.remove(conversation.id) } catch {}
          try { fs.rmSync(path.join(activityDirectory(), 'conversations', conversation.id + '.jsonl'), { force: true }) } catch {}
        }
        let nextProjectId = null
        if (deletingCurrent || !remaining.length) {
          const next = remaining[0]
          activeConversationId = null
          await resetMainSessionForConfigChange()
          if (next) {
            activateProject(next.id)
            nextProjectId = next.id
          } else {
            deactivateProject()
          }
        } else {
          nextProjectId = listed.projects.find(item => item.id !== id && item.current)?.id || null
        }
        return { ok: true, projectId: id, nextProjectId }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '删除项目失败' } }
    })
    ipcMain.handle('desktop:set-active-project', async (_event, projectId) => {
      try {
        const beforeRoot = findProjectRoot()
        const result = activateProject(projectId)
        const changed = !beforeRoot || path.resolve(beforeRoot) !== path.resolve(result.project.root)
        if (changed) {
          activeConversationId = null
          await resetMainSessionForConfigChange()
        }
        return { ok: true, ...result }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '切换项目失败' } }
    })

    ipcMain.handle('desktop:list-conversations', () => {
      try { return { ok: true, conversations: conversationStore.list() } }
      catch (error) { return { ok: false, error: error && error.message ? error.message : '读取会话列表失败', conversations: [] } }
    })
    ipcMain.handle('desktop:create-conversation', (_event, projectId) => {
      try {
        const id = String(projectId || '').trim()
        const project = listProjects().projects.find(item => item.id === id)
        if (!project) throw new Error('找不到 AgentHub 项目：' + id)
        const info = getProjectConfig(id)
        const group = info.config.platformGroups.find(item => item.id === info.config.currentGroupId)
        if (!group) throw new Error('请先在项目配置里选择主 Agent 和子 Agent，再新建对话')
        const byId = new Map(info.config.platformConnections.map(connection => [connection.id, connection]))
        const main = byId.get(group.mainConnectionId || '')
        const mainPlatformId = main && main.platformId ? main.platformId : ''
        if (!roleCapabilities(mainPlatformId).main) throw new Error('当前项目配置的主 Agent 不可用，请重新选择可用的主 Agent')
        const capabilities = roleCapabilities(mainPlatformId)
        const workerPlatformIds = capabilities.dispatch === false
          ? []
          : group.workerConnectionIds.map(connectionId => byId.get(connectionId)).filter(Boolean).map(connection => connection.platformId)
        const modelDefaults = group.modelDefaults && typeof group.modelDefaults === 'object' ? group.modelDefaults : {}
        const workerModels = {}
        for (const platformId of workerPlatformIds) {
          if (modelDefaults[platformId]) workerModels[platformId] = modelDefaults[platformId]
        }
        const conversation = conversationStore.create({
          projectId: id,
          title: '新对话',
          group: { id: group.id, name: group.name, mainPlatformId, workerPlatformIds },
          // Project group defaults seed a new conversation; later changes can be
          // overridden in that conversation without touching the group.
          mainModel: modelDefaults[mainPlatformId] || null,
          workerModels,
        })
        return { ok: true, conversation }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '新建对话失败' } }
    })
    ipcMain.handle('desktop:get-conversation-native-history', async (_event, conversationId) => {
      try {
        const conversation = conversationStore.get(String(conversationId || ''))
        if (!conversation) throw new Error('找不到该会话')
        const project = listProjects().projects.find(item => item.id === conversation.projectId)
        if (!project) throw new Error('会话所属项目已不存在')
        const platformId = conversation.group.mainPlatformId
        if (!conversation.mainSessionId) throw new Error('该对话还没有绑定平台原生会话')
        if (platformId === 'dsh' || platformId === 'codex') {
          const native = await readProjectSession(project.root, platformId, conversation.mainSessionId, { maxMessages: 5000, maxMessageChars: 1000000 })
          if (!native || native.ok === false) throw new Error(native && native.error ? native.error : '无法读取平台原生会话')
          return {
            ok: true, platformId, sessionId: conversation.mainSessionId, source: native.source || platformId + '-native-session',
            messages: (native.messages || []).slice(-80).map((message, index) => ({ id: String(message.id || ('native-' + index)), role: message.role === 'assistant' ? 'assistant' : 'user', text: String(message.text || ''), createdAt: message.createdAt || null, status: message.status || null, truncated: Boolean(message.truncated) })),
            sourceTruncated: Boolean(native.sourceTruncated),
            sourceIncomplete: Boolean(native.sourceIncomplete),
            hasTruncatedMessages: Boolean(native.hasTruncatedMessages),
            note: '平台原生会话记录（只读，这里最多显示最近 80 条）。主 Agent 的实际上下文来自这里；AgentHub 中的消息只是 UI/检索缓存，不会反向写入平台。',
          }
        }
        if (platformId === 'workbuddy') {
          if (!(await isAutomationReady('workbuddy'))) throw new Error('WorkBuddy 未以自动化模式运行，无法读取原生会话记录')
          const state = await readWorkBuddyConversation(9333)
          if (String(state.sessionId || '') !== String(conversation.mainSessionId)) throw new Error('当前打开的 WorkBuddy 会话不是此对话绑定的原生会话，无法读取；请先在 AgentHub 中打开该对话或到 WorkBuddy 查看平台原生记录')
          return { ok: true, platformId, sessionId: state.sessionId || null, source: 'workbuddy-native-ui', messages: (state.messages || []).map((message, index) => ({ id: String(message.id || ('native-' + index)), role: message.role === 'assistant' ? 'assistant' : 'user', text: String(message.text || ''), createdAt: message.createdAt || null, status: message.status || null, truncated: Boolean(message.truncated) })), note: 'WorkBuddy 原生当前会话记录（只读）。WorkBuddy 没有向 AgentHub 提供完整历史导出，AgentHub 消息仅是 UI 缓存。' }
        }
        if (platformId === 'doubao') {
          const state = await readDoubaoConversation(9334)
          if (String(state.sessionId || '') !== String(conversation.mainSessionId)) throw new Error('当前打开的豆包会话不是此对话绑定的原生会话，无法读取；请先在 AgentHub 中打开该对话或到豆包查看平台原生记录')
          return { ok: true, platformId, sessionId: state.sessionId || null, source: 'doubao-native-ui', messages: (state.messages || []).map((message, index) => ({ id: String(message.id || ('native-' + index)), role: message.role === 'assistant' ? 'assistant' : 'user', text: String(message.text || ''), createdAt: message.createdAt || null, status: message.status || null, truncated: Boolean(message.truncated) })), note: '豆包原生当前会话记录（只读）。豆包没有向 AgentHub 提供完整历史导出，AgentHub 消息仅是 UI 缓存。' }
        }
        throw new Error('该平台没有原生会话读取适配器')
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '读取平台原生会话记录失败' } }
    })
    ipcMain.handle('desktop:rebuild-conversation-cache', async (_event, conversationId) => {
      try {
        const id = String(conversationId || '')
        const conversation = conversationStore.get(id)
        if (!conversation) throw new Error('找不到该会话')
        const project = listProjects().projects.find(item => item.id === conversation.projectId)
        if (!project) throw new Error('会话所属项目已不存在')
        const platformId = conversation.group.mainPlatformId
        if (platformId !== 'dsh' && platformId !== 'codex') throw new Error('只有 DSH/Codex 主对话能从平台原生记录重建本地缓存；WorkBuddy/豆包尚无完整历史导出')
        if (!conversation.mainSessionId) throw new Error('该对话还没有绑定平台原生会话，无法重建本地缓存')
        if (mainAgentSession && mainAgentConversationId === id) {
          const status = mainAgentSession.status()
          if (status.busy) throw new Error('主 Agent 正在处理消息，请等待本轮结束后再重建本地缓存')
        }
        const native = await readProjectSession(project.root, platformId, conversation.mainSessionId, { maxMessages: 5000, maxMessageChars: 1000000 })
        if (!native || native.ok === false) throw new Error(native && native.error ? native.error : '无法读取平台原生会话')
        if (native.sourceTruncated) throw new Error('平台原生日志本身已被截断，为避免本地缓存缺少历史内容，未重建')
        if (native.sourceIncomplete) throw new Error('平台原生日志包含被跳过或无法解析的记录，为避免本地缓存内容不完整，未重建')
        if (native.hasTruncatedMessages) throw new Error('平台原生记录中有被截断的消息，为避免本地缓存内容不完整，未重建')
        if (Number(native.omittedMessages) > 0) throw new Error('平台原生记录超过当前安全重建上限，未重建')
        // The native read may have taken a while. Do not replace the cache if a
        // turn started meanwhile; the check and the synchronous store write run
        // in the same event-loop turn, so no new turn can slip between them.
        if (mainAgentSession && mainAgentConversationId === id && mainAgentSession.status().busy) throw new Error('主 Agent 在读取原生记录期间开始处理消息，未重建本地缓存')
        const result = conversationStore.rebuildMessagesFromNative(id, native.messages || [], { platformId, sessionId: conversation.mainSessionId, sourceIncomplete: Boolean(native.sourceIncomplete) })
        logDesktop('rebuilt conversation cache from native: ' + id + ' (' + result.rebuiltCount + ' messages, backup ' + result.backupFile + ')')
        return { ok: true, ...result }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '重建本地缓存失败' }
      }
    })
    ipcMain.handle('desktop:read-conversation', (_event, conversationId) => {
      try {
        const conversation = conversationStore.get(String(conversationId || ''))
        if (!conversation) throw new Error('找不到该会话')
        return { ok: true, conversation }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '读取会话失败' } }
    })
    ipcMain.handle('desktop:set-active-conversation', async (_event, conversationId) => {
      try {
        const conversation = await activateConversation(conversationId)
        return { ok: true, conversation }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '切换会话失败' } }
    })
    ipcMain.handle('desktop:save-conversation-messages', (_event, conversationId, messages) => {
      try { return { ok: true, conversation: conversationStore.saveMessages(String(conversationId || ''), messages) } }
      catch (error) { return { ok: false, error: error && error.message ? error.message : '保存会话失败' } }
    })
    ipcMain.handle('desktop:update-conversation', (_event, conversationId, patch) => {
      try {
        const input = patch && typeof patch === 'object' ? patch : {}
        return { ok: true, conversation: conversationStore.update(String(conversationId || ''), {
          ...(Object.prototype.hasOwnProperty.call(input, 'title') ? { title: input.title } : {}),
          ...(Object.prototype.hasOwnProperty.call(input, 'archived') ? { archived: Boolean(input.archived) } : {}),
        }) }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '更新会话失败' } }
    })
    ipcMain.handle('desktop:delete-conversation', async (_event, conversationId) => {
      try {
        const id = String(conversationId || '')
        const conversation = conversationStore.get(id)
        if (!conversation) throw new Error('找不到该对话')
        if (activeConversationId === id) {
          activeConversationId = null
          await resetMainSessionForConfigChange()
        }
        const removed = conversationStore.remove(id)
        try { fs.rmSync(path.join(activityDirectory(), 'conversations', id + '.jsonl'), { force: true }) } catch {}
        const project = listProjects().projects.find(item => item.id === conversation.projectId)
        if (project) {
          const used = new Set()
          for (const summary of conversationStore.list()) {
            const record = conversationStore.get(summary.id)
            for (const message of record?.messages || []) {
              for (const attachment of message.attachments || []) if (attachment.storedName) used.add(attachment.storedName)
            }
          }
          for (const message of removed.messages || []) {
            for (const attachment of message.attachments || []) {
              if (!attachment.storedName || used.has(attachment.storedName)) continue
              try { fs.rmSync(resolveAttachmentPath(project.root, attachment.storedName), { force: true }) } catch {}
            }
          }
        }
        return { ok: true, conversationId: id }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '删除对话失败' } }
    })
    ipcMain.handle('desktop:update-conversation-workers', async (_event, conversationId, workerPlatformIds) => {
      try {
        const id = String(conversationId || '')
        const conversation = conversationStore.get(id)
        if (!conversation) throw new Error('找不到该会话')
        const mainPlatformId = conversation.group.mainPlatformId
        const capabilities = roleCapabilities(mainPlatformId)
        if (!capabilities.main) throw new Error('该会话的主 Agent 不可用')
        if (capabilities.dispatch === false) throw new Error('当前主 Agent 不通过 AgentHub 自动派发子 Agent，不能修改团队与模型')
        if (!Array.isArray(workerPlatformIds)) throw new Error('子 Agent 列表格式无效')
        if (activeConversationId === id && mainAgentSession) {
          const status = mainAgentSession.status()
          if (status.busy) throw new Error('主 Agent 正在处理消息，请等待完成或先停止，再修改团队与模型')
        }
        const platforms = await listPlatforms(windowHost ? windowHost.enumerate() : [], manualPlatformPaths)
        const byId = new Map(platforms.map(platform => [platform.platformId, platform]))
        const workers = []
        for (const raw of workerPlatformIds) {
          const platformId = String(raw || '')
          if (platformId === mainPlatformId) throw new Error('主 Agent 不能同时作为子 Agent')
          const info = byId.get(platformId)
          if (!info) throw new Error('不支持的平台：' + platformId)
          if (!info.installed) throw new Error(info.platformName + ' 尚未安装')
          if (!info.roleCapabilities || !info.roleCapabilities.worker) throw new Error(info.platformName + ' 不能作子 Agent')
          if (!workers.includes(platformId)) workers.push(platformId)
        }
        const updated = conversationStore.updateWorkers(id, workers)
        // The MCP tool list is fixed when a main session starts. Stop it so the
        // next message reconnects with this conversation's updated worker list.
        if (activeConversationId === id) await resetMainSessionForConfigChange()
        return { ok: true, conversation: updated }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '更新子 Agent 失败' } }
    })

    ipcMain.handle('desktop:import-conversation-attachments', (_event, conversationId, files) => {
      try {
        const conversation = conversationStore.get(String(conversationId || ''))
        if (!conversation) throw new Error('找不到该会话')
        const project = listProjects().projects.find(item => item.id === conversation.projectId)
        if (!project) throw new Error('会话所属项目已不存在')
        return { ok: true, attachments: storeAttachments(project.root, files) }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '保存附件失败' } }
    })
    ipcMain.handle('desktop:get-attachment-preview', (_event, storedName) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) throw new Error('没有当前项目')
        return { ok: true, dataUrl: attachmentDataUrl(projectRoot, String(storedName || '')) }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '读取附件预览失败' } }
    })
    ipcMain.handle('desktop:open-attachment', async (_event, storedName) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) throw new Error('没有当前项目')
        const filePath = resolveAttachmentPath(projectRoot, String(storedName || ''))
        const failure = await shell.openPath(filePath)
        if (failure) throw new Error(failure)
        return { ok: true }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '打开附件失败' } }
    })
    ipcMain.handle('desktop:get-conversation-events', (_event, conversationId, limit) => {
      try { return { ok: true, events: readConversationEvents(activityDirectory(), String(conversationId || ''), limit) } }
      catch (error) { return { ok: false, error: error && error.message ? error.message : '读取子 Agent 对话失败', events: [] } }
    })

    // Unified worker panel data (read-only). Surfaces the host-owned platform
    // loop state — goal, per-platform worker sessions and their native process
    // events — to the renderer without any write path. Long silence is never
    // reported as failure here; the host owns that judgement.
    let platformWorkerStateInflight = false
    const platformWorkerStateQueue = []
    async function drainPlatformWorkerState() {
      if (platformWorkerStateInflight) return
      platformWorkerStateInflight = true
      try {
        while (platformWorkerStateQueue.length) {
          const { conversationId, resolve, reject } = platformWorkerStateQueue.shift()
          try {
            const host = platformHostRuntime
            const conversationIdKey = String(conversationId || '')
            if (!host || !conversationStore || !conversationIdKey) {
              resolve({ ok: true, goal: null, workers: [], events: [] })
              continue
            }
            const conversation = conversationStore.get(conversationIdKey)
            if (!conversation) {
              resolve({ ok: true, goal: null, workers: [], events: [] })
              continue
            }
            const goal = await host.goalState({ conversationId: conversationIdKey })
            const status = await host.workerStatus({ conversationId: conversationIdKey })
            resolve({
              ok: true,
              goal: goal && goal.goal ? goal.goal : null,
              plan: status && status.plan ? status.plan : null,
              workers: Array.isArray(status && status.sessions) ? status.sessions : [],
              events: Array.isArray(status && status.events) ? status.events : [],
            })
          } catch (error) {
            resolve({ ok: false, error: error && error.message ? error.message : '读取 Worker 状态失败', goal: null, workers: [], events: [] })
          }
        }
      } finally {
        platformWorkerStateInflight = false
      }
    }
    ipcMain.handle('desktop:platform-worker-state', (_event, conversationId) => {
      return new Promise((resolve, reject) => {
        platformWorkerStateQueue.push({ conversationId: String(conversationId || ''), resolve, reject })
        void drainPlatformWorkerState()
      })
    })
    ipcMain.handle('desktop:platform-worker-cancel', async (_event, conversationId, dispatchId) => {
      try {
        if (!platformHostRuntime || typeof platformHostRuntime.workerCancel !== 'function') throw new Error('平台宿主尚未就绪')
        const result = await platformHostRuntime.workerCancel({ conversationId: String(conversationId || ''), dispatchId: String(dispatchId || ''), cancelSource: 'user' })
        return { ok: true, result }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '停止子 Agent 失败' } }
    })
    ipcMain.handle('desktop:read-handoff-document', async (_event, conversationId, dispatchId, kind) => {
      try {
        if (!platformHostRuntime || typeof platformHostRuntime.handoffDocument !== 'function') throw new Error('平台宿主尚未就绪')
        return await platformHostRuntime.handoffDocument({ conversationId: String(conversationId || ''), dispatchId: String(dispatchId || ''), kind: String(kind || '') })
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '读取交接包文件失败' } }
    })
    ipcMain.handle('desktop:archive-platform-sessions', async (_event, options = {}) => {
      try {
        const projectRootForHome = findProjectRoot()
        const home = process.env.AGENTHUB_HOME ? path.resolve(process.env.AGENTHUB_HOME) : (projectRootForHome ? path.resolve(projectRootForHome, '..', '..', '..', '..') : '')
        if (!home) throw new Error('无法确定 AGENTHUB_HOME，未归档')
        return await archivePlatformSessions({
          home, userData: app.getPath('userData'),
          platforms: Array.isArray(options && options.platforms) && options.platforms.length ? options.platforms : undefined,
          limit: options && options.limit, force: Boolean(options && options.force),
        })
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '归档平台会话失败' } }
    })

    ipcMain.handle('desktop:search-platform-archive', async (_event, options = {}) => {
      try {
        const projectRootForHome = findProjectRoot()
        const home = process.env.AGENTHUB_HOME ? path.resolve(process.env.AGENTHUB_HOME) : (projectRootForHome ? path.resolve(projectRootForHome, '..', '..', '..', '..') : '')
        if (!home) throw new Error('无法确定 AGENTHUB_HOME，无法检索归档')
        return platformArchive.searchArchive(home, {
          query: options && options.query ? String(options.query) : '',
          platform: options && options.platform ? String(options.platform) : '',
          project: options && options.project ? String(options.project) : '',
          limit: options && options.limit, includeTranscript: !options || options.includeTranscript !== false,
        })
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '检索平台归档失败' } }
    })
    ipcMain.handle('desktop:read-platform-archive', async (_event, platformId, sessionId, options = {}) => {
      try {
        const projectRootForHome = findProjectRoot()
        const home = process.env.AGENTHUB_HOME ? path.resolve(process.env.AGENTHUB_HOME) : (projectRootForHome ? path.resolve(projectRootForHome, '..', '..', '..', '..') : '')
        if (!home) throw new Error('无法确定 AGENTHUB_HOME，无法读取归档')
        return platformArchive.readArchiveSession(home, String(platformId || ''), String(sessionId || ''), { maxChars: options && options.maxChars })
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '读取平台归档失败' } }
    })

    const emitMainAgentEvent = (event) => send('desktop:main-agent-event', event)

    // Observe-and-decide guard for managed work orders. Reads only host-owned
    // ledger state (real receipts), never model arguments. It surfaces
    // missing-delivery-evidence / worker-no-progress as de-duplicated alerts to
    // the UI, and leaves in-flight dispatches to the existing track/waiter.
    // Ordinary chat (no workOrderId) is never assessed. It never auto-dispatches
    // and never requests the model: automatic continuation needs a real internal
    // call point plus re-check + atomic claim + budget re-validation, which is a
    // separate step and is deliberately not wired here.
    const managedWorkAlertThrottle = createAlertThrottle(60000)
    const assessManagedWorkAndAlert = (conversation, projectRoot) => {
      try {
        if (!conversation || !projectRoot || !conversationStore) return
        const snapshot = dispatchLedger.snapshot(projectRoot)
        const orders = (snapshot.orders || []).filter(order => order.conversationId === conversation.id)
        if (!orders.length) return
        const decisions = assessManagedWorkState({ orders, dispatches: snapshot.dispatches || [] }, { now: Date.now() })
        for (const decision of decisions) {
          if (decision.action === 'alert' && managedWorkAlertThrottle(decision)) {
            const label = decision.detail || decision.reason
            emitMainAgentEvent({
              type: 'worker-state',
              state: 'alert',
              platformId: 'workbuddy',
              dispatchId: decision.dispatchId || null,
              taskId: null,
              message: '【工作单监控】' + label + (decision.orderId ? '（工作单 ' + decision.orderId + '）' : ''),
            })
          }
        }
      } catch (error) {
        logDesktop('managed work guard assessment failed: ' + (error && error.message ? error.message : error))
      }
    }
    const ensureMainAgent = async (resumeSessionId) => {
      const active = activeConversationId ? conversationStore.get(activeConversationId) : null
      if (activeConversationId && !active) throw new Error('找不到当前会话')
      const activeProject = active ? projectForConversation(active) : null
      if (active && !activeProject) throw new Error('会话所属项目已不存在')
      const mainPlatformId = active && active.group ? active.group.mainPlatformId : 'dsh'
      if (!roleCapabilities(mainPlatformId).main) throw new Error('该会话的主 Agent 暂不支持在 AgentHub 中继续')
      const wanted = resumeSessionId ? String(resumeSessionId) : (active && active.mainSessionId ? active.mainSessionId : null)
      if (mainAgentSession) {
        const status = mainAgentSession.status()
        const sameConversation = !active || mainAgentConversationId === active.id
        const sameSession = !wanted || (Boolean(status.sessionId) && status.sessionId === wanted)
        if (status.running && sameConversation && sameSession) {
          return { running: true, busy: status.busy, sessionId: status.sessionId || null }
        }
        await mainAgentSession.stop()
        mainAgentSession = null
        mainAgentConversationId = null
      }
      const cwd = activeProject ? activeProject.root : (findProjectRoot() || app.getPath('userData'))
      const sessionOptions = {
        send: emitMainAgentEvent,
        cwd,
        workerPlatforms: active ? (active.group.workerPlatformIds || []) : currentGroupWorkerPlatforms(),
        workerModels: active && active.workerModels ? { ...active.workerModels } : {},
        activityDir: activityDirectory(),
        conversationId: active ? active.id : null,
        resumeSessionId: wanted || undefined,
        modelSelection: active && active.mainModel ? { ...active.mainModel } : null,
        nativeCliPath: nativeMainBridge && nativeMainBridge.cliPaths ? nativeMainBridge.cliPaths[mainPlatformId] : undefined,
        userConfirmation: userConfirmationServer ? { url: userConfirmationServer.url, token: userConfirmationServer.token } : null,
        platformRuntime: platformRuntimeServer ? { url: platformRuntimeServer.url, token: platformRuntimeServer.token } : null,
      }
      if (mainPlatformId !== 'dsh' && active) {
        // Codex and the native-app sessions reveal their durable session id
        // after the first turn starts. Store it immediately so a restart can
        // resume the same thread/conversation.
        sessionOptions.onSessionId = (sessionId) => {
          if (!sessionId) return
          try {
            const current = activeConversationId ? conversationStore.get(activeConversationId) : null
            if (!current || current.id !== active.id) return
            conversationStore.setMainSessionId(current.id, sessionId)
          } catch (error) {
            logDesktop('failed to retain main session id: ' + (error && error.message ? error.message : error))
          }
        }
      }
      if (mainPlatformId === 'workbuddy' || mainPlatformId === 'doubao') {
        if (!(await isAutomationReady(mainPlatformId))) {
          const windows = windowHost ? windowHost.enumerate() : []
          const launched = await launchPlatform(mainPlatformId, windows, manualPlatformPaths)
          if (!launched.launched && !launched.automationReady) throw new Error(launched.message || '平台没有启动自动化端口，请从 AgentHub 启动并登录')
          const deadline = Date.now() + 45000
          let ready = false
          while (Date.now() < deadline) {
            if (await isAutomationReady(mainPlatformId)) { ready = true; break }
            await new Promise(resolve => setTimeout(resolve, 500))
          }
          if (!ready) throw new Error('等待 ' + (launched.message || mainPlatformId) + ' 的自动化端口超时，请确认平台已打开并登录')
        }
        const adapterPort = definition(mainPlatformId) && definition(mainPlatformId).port
        mainAgentSession = new AutomationMainSession({ ...sessionOptions, platformId: mainPlatformId, port: adapterPort })
      } else if (mainPlatformId === 'codex') {
        mainAgentSession = new CodexMainSession(sessionOptions)
      } else {
        mainAgentSession = new MainAgentSession(sessionOptions)
      }
      try {
        const sessionId = await mainAgentSession.start()
        mainAgentConversationId = active ? active.id : null
        if (active && active.mainSessionId !== sessionId) {
          try { conversationStore.setMainSessionId(active.id, sessionId) }
          catch (error) { logDesktop('failed to retain main session id: ' + (error && error.message ? error.message : error)) }
        }
        return { running: true, busy: false, sessionId }
      } catch (error) {
        const failed = mainAgentSession
        mainAgentSession = null
        mainAgentConversationId = null
        try { await failed.stop() } catch {}
        throw explainMainAgentError(error, { mainPlatformId, resumeSessionId: wanted })
      }
    }
    const lateWorkerResult = {
      scanning: false, loaded: false, pending: [], notified: new Set(),
      timer: null, startBlockedUntil: 0, lastErrorAt: 0, lastDiagAt: 0, waitingKey: '', progress: new Map(),
      deliveryBlockedUntil: 0, deliveryFailureCount: 0, deliveryFailureNotified: false,
    }
    const lateWorkerResultFile = () => path.join(app.getPath('userData'), 'worker-result-notifications.json')
    const loadLateWorkerResults = () => {
      if (lateWorkerResult.loaded) return
      lateWorkerResult.loaded = true
      try {
        const data = JSON.parse(fs.readFileSync(lateWorkerResultFile(), 'utf8'))
        if (data && Array.isArray(data.pending)) lateWorkerResult.pending = data.pending.filter(item => item && item.dispatchId && item.conversationId && item.text)
        if (data && Array.isArray(data.notified)) lateWorkerResult.notified = new Set(data.notified.map(String))
      } catch {}
    }
    const saveLateWorkerResults = () => {
      try {
        const target = lateWorkerResultFile()
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, JSON.stringify({ version: 1, pending: lateWorkerResult.pending, notified: [...lateWorkerResult.notified].slice(-1000) }, null, 2) + '\n', 'utf8')
      } catch (error) { logDesktop('save late worker results failed: ' + (error && error.message ? error.message : error)) }
    }
    const publishLateWorkerWaiting = (item) => {
      if (!item) {
        if (!lateWorkerResult.waitingKey) return
        lateWorkerResult.waitingKey = ''
        emitMainAgentEvent({ type: 'worker-state', state: 'idle' })
        return
      }
      lateWorkerResult.waitingKey = [item.dispatchId || '', item.taskId || '', item.sessionId || ''].join('|')
      emitMainAgentEvent({ type: 'worker-state', state: 'waiting', platformId: 'workbuddy', dispatchId: item.dispatchId || null, taskId: item.taskId || null, message: 'WorkBuddy 正在执行' })
    }
    const queueLateWorkerResult = (item) => {
      if (!item || !item.dispatchId || !item.conversationId || !item.text || lateWorkerResult.notified.has(item.dispatchId)) return
      const index = lateWorkerResult.pending.findIndex(existing => existing.dispatchId === item.dispatchId)
      if (index >= 0) lateWorkerResult.pending[index] = item
      else lateWorkerResult.pending.push(item)
      saveLateWorkerResults()
    }
    const workerReportText = (conversationId, dispatchId, fallback = '') => {
      try {
        const events = readConversationEvents(activityDirectory(), conversationId, 500)
        for (let index = events.length - 1; index >= 0; index--) {
          const event = events[index]
          if (event && event.dispatchId === dispatchId && event.response) return String(event.response)
        }
      } catch {}
      return String(fallback || '')
    }
    const observeWorkBuddyProgress = async (project, bound, dispatch) => {
      if (!dispatch || !bound || !bound.sessionId) return null
      const port = definition('workbuddy') && definition('workbuddy').port ? definition('workbuddy').port : 9333
      let state = null
      try { state = await readWorkBuddyConversation(port) } catch { state = null }
      const now = Date.now()
      if (!state || String(state.sessionId || '') !== String(bound.sessionId)) {
        const prior = lateWorkerResult.progress.get(dispatch.id)
        if (prior && now - (prior.lastSeenAt || 0) >= 30000) {
          const elapsedSec = prior.startedAt ? Math.max(0, Math.round((now - prior.startedAt) / 1000)) : (prior.elapsedSec || 0)
          const stalledSec = Math.max(0, Math.round((now - (prior.changedAt || now)) / 1000))
          emitMainAgentEvent({
            type: 'worker-progress', dispatchId: dispatch.id, platformId: 'workbuddy', taskId: dispatch.taskId || null,
            sessionId: bound.sessionId, state: 'stalled', elapsedSec, stalledSec,
            message: '暂时读不到 WorkBuddy 的最新状态，最后进展在 ' + stalledSec + ' 秒前',
          })
        }
        return null
      }
      if (!state.busy) {
        lateWorkerResult.progress.delete(dispatch.id)
        return state
      }
      if (dispatch.status === 'sent' || dispatch.status === 'pending') {
        try { dispatchLedger.markDispatchRunning(project.root, dispatch.id, { at: new Date().toISOString(), sessionId: bound.sessionId }) } catch {}
      }
      const messages = Array.isArray(state.messages) ? state.messages : []
      const assistant = [...messages].reverse().find(message => message && message.role === 'assistant')
      const text = assistant ? String(assistant.text || '') : ''
      const fingerprint = [messages.length, assistant ? (assistant.status || '') : '', text.length, text.slice(-240)].join('|')
      const prior = lateWorkerResult.progress.get(dispatch.id)
      const startedAt = prior && prior.startedAt ? prior.startedAt : (Date.parse(dispatch.sentAt || dispatch.createdAt || '') || now)
      const changedAt = prior && prior.fingerprint === fingerprint && prior.changedAt ? prior.changedAt : now
      const elapsedSec = Math.max(0, Math.round((now - startedAt) / 1000))
      const stalledSec = Math.max(0, Math.round((now - changedAt) / 1000))
      lateWorkerResult.progress.set(dispatch.id, { fingerprint, startedAt, changedAt, elapsedSec, stalledSec, lastSeenAt: now })
      const stalled = stalledSec >= 90
      emitMainAgentEvent({
        type: 'worker-progress', dispatchId: dispatch.id, platformId: 'workbuddy', taskId: dispatch.taskId || null,
        sessionId: bound.sessionId, state: stalled ? 'stalled' : 'replying', elapsedSec, stalledSec,
        message: stalled ? 'WorkBuddy 仍在执行，最近 ' + stalledSec + ' 秒未见新内容，可能正在思考或运行工具' : 'WorkBuddy 正在回复',
      })
      return state
    }
    const deliverLateWorkerResult = async (conversation) => {
      if (!mainAgentSession || mainAgentConversationId !== conversation.id || mainAgentSession.status().busy) return false
      if (lateWorkerResult.deliveryBlockedUntil > Date.now()) return false
      const index = lateWorkerResult.pending.findIndex(item => item.conversationId === conversation.id)
      if (index < 0) return false
      const item = lateWorkerResult.pending[index]
      if (lateWorkerResult.notified.has(item.dispatchId)) {
        lateWorkerResult.pending.splice(index, 1)
        saveLateWorkerResults()
        return true
      }
      const label = item.taskId ? ' · ' + item.taskId : ''
      const prompt = [
        '【宿主延迟回传】WorkBuddy 已完成该派发并已核对为 delivered。' + (item.taskId ? '任务：' + item.taskId + '。' : ''),
        '请基于下面的完整报告验收并继续推进：已完成就更新任务状态并做下一步，不要重复发送同一派发；报告不完整或只是过程说明时明确指出并查证，不要臆测。',
        item.text,
      ].join('\n\n')
      try {
        await mainAgentSession.sendMessage(prompt, [])
      } catch (error) {
        // The main agent may be rate-limited, crashed, or otherwise unable to
        // accept the report. Keep it pending: marking it notified before the
        // send succeeds permanently loses the worker result. Back off so the
        // five-second watcher does not hammer a limited account.
        lateWorkerResult.deliveryFailureCount += 1
        const backoffMs = Math.min(5 * 60 * 1000, 60 * 1000 * Math.pow(2, lateWorkerResult.deliveryFailureCount - 1))
        lateWorkerResult.deliveryBlockedUntil = Date.now() + backoffMs
        const message = error && error.message ? error.message : String(error)
        logDesktop('late worker delivery failed (report kept): ' + message)
        if (!lateWorkerResult.deliveryFailureNotified) {
          lateWorkerResult.deliveryFailureNotified = true
          emitMainAgentEvent({ type: 'error', message: '自动续接主 Agent 失败，报告已保留，稍后自动重试：' + message })
        }
        return false
      }
      lateWorkerResult.pending.splice(index, 1)
      lateWorkerResult.progress.delete(item.dispatchId)
      lateWorkerResult.notified.add(item.dispatchId)
      lateWorkerResult.deliveryBlockedUntil = 0
      lateWorkerResult.deliveryFailureCount = 0
      lateWorkerResult.deliveryFailureNotified = false
      saveLateWorkerResults()
      publishLateWorkerWaiting(null)
      emitMainAgentEvent({
        type: 'worker-result',
        dispatchId: item.dispatchId,
        platformId: item.platformId || 'workbuddy',
        taskId: item.taskId || null,
        message: ['子 Agent 延迟交付（WorkBuddy' + label + '）', '派发：' + item.dispatchId + (item.sessionId ? '；原生会话：' + item.sessionId : ''), item.text].join('\n\n'),
      })
      return true
    }
    const scanLateWorkerResults = async () => {
      if (lateWorkerResult.scanning) return
      lateWorkerResult.scanning = true
      try {
        loadLateWorkerResults()
        if (lateWorkerResult.pending.length && Date.now() - lateWorkerResult.lastDiagAt > 60000) {
          lateWorkerResult.lastDiagAt = Date.now()
          logDesktop('late worker diag: pending=' + lateWorkerResult.pending.length + ' active=' + (activeConversationId || 'none') + ' main=' + (mainAgentConversationId || 'none') + ' session=' + Boolean(mainAgentSession) + ' busy=' + Boolean(mainAgentSession && mainAgentSession.status().busy) + ' window=' + Boolean(mainWindow && !mainWindow.isDestroyed()) + ' userData=' + app.getPath('userData'))
        }
        if (!mainWindow || mainWindow.isDestroyed() || !conversationStore || !activeConversationId) return
        const conversation = conversationStore.get(activeConversationId)
        const project = conversation ? projectForConversation(conversation) : null
        if (!conversation || !project) return
        // Observe managed work orders on every tick, independent of whether the
        // main agent is idle or busy, so missing-evidence / no-progress alerts
        // still surface while nothing else is running.
        assessManagedWorkAndAlert(conversation, project.root)
        const workers = conversation.group && Array.isArray(conversation.group.workerPlatformIds) ? conversation.group.workerPlatformIds : []
        if (!workers.includes('workbuddy')) { publishLateWorkerWaiting(null); return }
        const bound = dispatchLedger.workerSessionFor(project.root, { conversationId: conversation.id, platformId: 'workbuddy' })
        if (!bound || !bound.sessionId) { publishLateWorkerWaiting(null); return }
        const now = Date.now()
        const recent = item => { const at = Date.parse(item.sentAt || item.createdAt || item.finishedAt || ''); return Number.isFinite(at) && now - at <= 45 * 60 * 1000 }
        const boundToThis = item => item.sessionId && String(item.sessionId) === String(bound.sessionId)
        const activeDispatch = dispatchLedger.listDispatches(project.root, { conversationId: conversation.id, platformId: 'workbuddy', limit: 30 })
          .find(item => ['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(item.status)
            && item.recoveryBlocked !== true && boundToThis(item) && recent(item)) || null
        // Authoritative hand-off: the MCP server's automatic tracking may already
        // have reconciled this dispatch to delivered, with its final reply in the
        // activity record. Deliver that independent of any other active dispatch so
        // a long-running task can never block an already-finished result.
        const autoDelivered = dispatchLedger.findAutoReconciledDelivery(project.root, {
          conversationId: conversation.id, platformId: 'workbuddy', sessionId: bound.sessionId,
          nowMs: now, notifiedIds: lateWorkerResult.notified,
        })
        if (autoDelivered) {
          const text = workerReportText(conversation.id, autoDelivered.id, '')
          if (text) queueLateWorkerResult({
            conversationId: conversation.id, projectRoot: project.root, projectId: conversation.projectId,
            dispatchId: autoDelivered.id, platformId: 'workbuddy',
            taskId: autoDelivered.taskId || null, sessionId: bound.sessionId,
            text, receivedAt: new Date().toISOString(),
          })
        }
        const hasPending = lateWorkerResult.pending.some(item => item.conversationId === conversation.id)
        let activeState = null
        if (activeDispatch) activeState = await observeWorkBuddyProgress(project, bound, activeDispatch)
        if (!mainAgentSession) {
          if ((!hasPending && !activeDispatch) || lateWorkerResult.startBlockedUntil > Date.now()) {
            if (activeDispatch) publishLateWorkerWaiting(activeDispatch)
            else publishLateWorkerWaiting(null)
            return
          }
          try { await ensureMainAgent() }
          catch (error) {
            lateWorkerResult.startBlockedUntil = Date.now() + 30000
            logDesktop('late worker auto-start failed: ' + (error && error.message ? error.message : error))
            if (activeDispatch) publishLateWorkerWaiting(activeDispatch)
            return
          }
        }
        if (!mainAgentSession || mainAgentConversationId !== conversation.id) return
        if (mainAgentSession.status().busy) {
          if (activeDispatch) publishLateWorkerWaiting(activeDispatch)
          return
        }
        if (await deliverLateWorkerResult(conversation)) return
        if (!activeDispatch) { publishLateWorkerWaiting(null); return }
        // The main agent is idle and this task is still active. Show that truth
        // immediately instead of waiting for a possibly slow/blocked WorkBuddy read.
        publishLateWorkerWaiting(activeDispatch)
        const port = definition('workbuddy') && definition('workbuddy').port ? definition('workbuddy').port : 9333
        const adapter = createPlatformAdapter(port)
        let state = activeState
        if (!state) { try { state = await readWorkBuddyConversation(port) } catch {} }
        if (!state || String(state.sessionId || '') !== String(bound.sessionId)) return
        if (state.busy) return
        const toolServer = createWorkBuddyMcpServer({
          adapter, conversationId: conversation.id, projectRoot: project.root, projectId: conversation.projectId,
          mainPlatformId: conversation.group.mainPlatformId, workerPlatforms: workers, toolWorkerPlatforms: [],
          activityDir: activityDirectory(), dispatchLedger, enabled: true, skillLibrary: null,
          getQuota: async () => ({ status: 'ok' }), listQuotas: async () => ({ platforms: [] }),
          confirmUserAction: async () => ({ approved: false }),
        })
        const reconciled = toolServer.reconcileWorkBuddyDispatch(state, activeDispatch.id)
        if (!reconciled || !reconciled.dispatchId) return
        const record = dispatchLedger.snapshot(project.root).dispatches.find(item => item.id === reconciled.dispatchId)
        queueLateWorkerResult({
          conversationId: conversation.id, projectRoot: project.root, projectId: conversation.projectId,
          dispatchId: reconciled.dispatchId, platformId: 'workbuddy',
          taskId: record && record.taskId ? record.taskId : null, sessionId: bound.sessionId,
          text: reconciled.response || '', receivedAt: new Date().toISOString(),
        })
        await deliverLateWorkerResult(conversation)
      } catch (error) {
        if (Date.now() - lateWorkerResult.lastErrorAt > 60000) {
          lateWorkerResult.lastErrorAt = Date.now()
          logDesktop('late worker scan failed: ' + (error && error.message ? error.message : error))
        }
      } finally { lateWorkerResult.scanning = false }
    }
    const startLateWorkerResultWatch = () => {
      loadLateWorkerResults()
      logDesktop('late worker watcher started: pending=' + lateWorkerResult.pending.length + ', notified=' + lateWorkerResult.notified.size + ', userData=' + app.getPath('userData'))
      if (lateWorkerResult.timer) clearInterval(lateWorkerResult.timer)
      lateWorkerResult.timer = setInterval(() => { void scanLateWorkerResults() }, 5000)
      if (lateWorkerResult.timer.unref) lateWorkerResult.timer.unref()
      void scanLateWorkerResults()
    }
    lateWorkerWatchStarter = startLateWorkerResultWatch
    lateWorkerWatchStopper = () => { if (lateWorkerResult.timer) { clearInterval(lateWorkerResult.timer); lateWorkerResult.timer = null } }
    const modelContextForConversation = async (conversationId) => {
      const id = String(conversationId || '')
      const conversation = conversationStore.get(id)
      if (!conversation) throw new Error('找不到该会话')
      if (activeConversationId !== id) throw new Error('请先打开该对话，再调整模型')
      if (!roleCapabilities(conversation.group.mainPlatformId).main) throw new Error('该会话的主 Agent 不可用')
      await ensureMainAgent()
      const session = mainAgentSession
      if (!session) throw new Error('主 Agent 尚未启动')
      if (session.status().busy) throw new Error('主 Agent 正在处理消息，请等待完成或先停止，再调整模型')
      const options = await session.getModelOptions()
      if (!options || !Array.isArray(options.models) || !options.models.length) throw new Error('当前平台没有返回可用的模型选项')
      return { conversation, session, options }
    }
    const modelSelectionLabels = (options, selection) => {
      const model = selection.model ? options.models.find(item => item.value === selection.model) : null
      const effort = selection.effort ? (options.efforts || []).find(item => item.value === selection.effort) : null
      const result = {}
      if (selection.model) { result.model = selection.model; result.modelLabel = model ? model.label : selection.model }
      if (selection.effort !== undefined) { result.effort = selection.effort; result.effortLabel = effort ? effort.label : selection.effort }
      return result
    }
    const workerModelContext = async (conversation, platformId, requestedModel) => {
      const id = String(platformId || '')
      if (!conversation.group || !Array.isArray(conversation.group.workerPlatformIds) || !conversation.group.workerPlatformIds.includes(id)) throw new Error('该平台不是当前对话的子 Agent')
      const project = listProjects().projects.find(item => item.id === conversation.projectId)
      if (!project) throw new Error('会话所属项目已不存在')
      const saved = conversation.workerModels && conversation.workerModels[id] ? conversation.workerModels[id] : {}
      const catalog = await resolveWorkerModelCatalog(id, project.root, saved, requestedModel ? String(requestedModel) : undefined)
      const models = Array.isArray(catalog.models) ? catalog.models : []
      const efforts = Array.isArray(catalog.efforts) ? catalog.efforts : []
      return { catalog, models, efforts, current: { ...(catalog.current || {}) }, saved, savedUnavailable: Boolean(catalog.savedUnavailable) }
    }
    ipcMain.handle('desktop:get-project-model-options', async (_event, projectId, platformId, requestedModel) => {
      try {
        const id = String(projectId || '').trim()
        const project = listProjects().projects.find(item => item.id === id)
        if (!project) throw new Error('找不到 AgentHub 项目：' + id)
        const info = getProjectConfig(id)
        const group = info.config.platformGroups.find(item => item.id === info.config.currentGroupId)
        if (!group) throw new Error('请先保存项目角色分配，再读取模型选项')
        const byId = new Map(info.config.platformConnections.map(connection => [connection.id, connection]))
        const mainPlatformId = byId.get(group.mainConnectionId || '')?.platformId
        const workerPlatformIds = group.workerConnectionIds.map(connectionId => byId.get(connectionId)?.platformId).filter(Boolean)
        const pid = String(platformId || '')
        if (!pid || (pid !== mainPlatformId && !workerPlatformIds.includes(pid))) throw new Error('该平台不在当前项目角色分配中')
        const saved = group.modelDefaults && group.modelDefaults[pid] ? group.modelDefaults[pid] : {}
        const catalog = await resolveWorkerModelCatalog(pid, project.root, saved, requestedModel ? String(requestedModel) : undefined)
        return {
          ok: true,
          platformId: pid,
          source: catalog.source,
          current: { ...(catalog.current || {}) },
          models: catalog.models || [],
          efforts: catalog.efforts || [],
          savedUnavailable: Boolean(catalog.savedUnavailable),
        }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '读取项目模型选项失败' } }
    })
    ipcMain.handle('desktop:get-conversation-worker-model-options', async (_event, conversationId, platformId, requestedModel) => {
      try {
        const conversation = conversationStore.get(String(conversationId || ''))
        if (!conversation) throw new Error('找不到该会话')
        const context = await workerModelContext(conversation, platformId, requestedModel ? String(requestedModel) : undefined)
        return { ok: true, platformId: String(platformId || ''), source: context.catalog.source, current: context.current, models: context.models, efforts: context.efforts, savedUnavailable: context.savedUnavailable }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '读取子 Agent 模型选项失败' } }
    })
    ipcMain.handle('desktop:update-conversation-worker-model', async (_event, conversationId, platformId, input) => {
      try {
        const id = String(conversationId || '')
        const pid = String(platformId || '')
        const conversation = conversationStore.get(id)
        if (!conversation) throw new Error('找不到该会话')
        const patch = input && typeof input === 'object' ? input : {}
        const hasModel = Object.prototype.hasOwnProperty.call(patch, 'model')
        const hasEffort = Object.prototype.hasOwnProperty.call(patch, 'effort')
        if (!hasModel && !hasEffort) throw new Error('没有模型改动')
        const saved = conversation.workerModels && conversation.workerModels[pid] ? conversation.workerModels[pid] : {}
        // Only an explicit non-empty new model is a hard constraint. Initial
        // loads and clearing/setting effort or clearing a stale model must still
        // return the current catalog so an obsolete saved value can be removed.
        const requestedModel = hasModel && patch.model ? String(patch.model) : undefined
        const context = await workerModelContext(conversation, pid, requestedModel)
        const selection = { ...saved }
        if (hasModel) {
          if (patch.model) {
            const model = context.models.find(item => item.value === String(patch.model))
            if (!model) throw new Error('当前平台没有这个模型选项')
            selection.model = model.value; selection.modelLabel = model.label
          } else { delete selection.model; delete selection.modelLabel }
        }
        if (hasEffort) {
          const value = String(patch.effort ?? '').trim()
          if (value) {
            const effort = context.efforts.find(item => item.value === value)
            if (!effort) throw new Error('当前模型没有这个推理强度选项')
            selection.effort = effort.value; selection.effortLabel = effort.label
          } else { delete selection.effort; delete selection.effortLabel }
        }
        if (hasModel && !hasEffort && selection.effort && !context.efforts.some(item => item.value === selection.effort)) { delete selection.effort; delete selection.effortLabel }
        if (activeConversationId === id && mainAgentSession) {
          const status = mainAgentSession.status()
          if (status.busy) throw new Error('主 Agent 正在处理消息，请等待完成或先停止，再修改团队与模型')
        }
        const updated = conversationStore.updateWorkerModel(id, pid, selection)
        if (activeConversationId === id) {
          const mainPlatformId = conversation.group.mainPlatformId
          if (mainPlatformId === 'dsh' || mainPlatformId === 'codex') await resetMainSessionForConfigChange()
        }
        return { ok: true, conversation: updated }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '保存子 Agent 模型设置失败' } }
    })
    ipcMain.handle('desktop:get-conversation-model-options', async (_event, conversationId) => {
      try {
        const context = await modelContextForConversation(conversationId)
        const options = context.options
        return {
          ok: true,
          platformId: context.conversation.group.mainPlatformId,
          source: options.source,
          current: options.current || {},
          models: options.models || [],
          efforts: options.efforts || [],
        }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '读取模型选项失败', errorCode: error && error.code ? String(error.code) : undefined } }
    })
    ipcMain.handle('desktop:update-conversation-model', async (_event, conversationId, input) => {
      try {
        const context = await modelContextForConversation(conversationId)
        const patch = input && typeof input === 'object' ? input : {}
        const request = {}
        if (Object.prototype.hasOwnProperty.call(patch, 'model')) {
          const value = String(patch.model ?? '').trim()
          if (!value) throw new Error('请选择模型')
          const model = context.options.models.find(item => item.value === value && !item.disabled)
          if (!model) throw new Error('当前平台没有这个模型选项')
          request.model = model.value
        }
        if (Object.prototype.hasOwnProperty.call(patch, 'effort')) {
          const value = String(patch.effort ?? '').trim()
          if (!value) throw new Error('请选择推理强度')
          const effort = (context.options.efforts || []).find(item => item.value === value && !item.disabled)
          if (!effort) throw new Error('当前模型没有这个推理强度选项')
          request.effort = effort.value
        }
        if (!Object.keys(request).length) throw new Error('没有模型改动')
        await context.session.setModelSelection(request)
        const state = await context.session.getModelOptions()
        const actual = state && state.current ? state.current : {}
        const fallback = { ...(context.options.current || {}), ...modelSelectionLabels(context.options, request) }
        const selection = { ...fallback, ...actual }
        if (actual.model && !actual.modelLabel) selection.modelLabel = fallback.modelLabel || actual.model
        if (actual.effort && !actual.effortLabel) selection.effortLabel = fallback.effortLabel || actual.effort
        const updated = conversationStore.updateModel(context.conversation.id, selection)
        return { ok: true, conversation: updated }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '保存模型设置失败' } }
    })
    ipcMain.handle('desktop:reset-conversation-session', async (_event, conversationId) => {
      try {
        const id = String(conversationId || '')
        const conversation = conversationStore.get(id)
        if (!conversation) throw new Error('找不到该会话')
        if (activeConversationId !== id) throw new Error('请先打开该对话，再解除旧会话绑定')
        if (mainAgentSession && mainAgentConversationId === id) {
          const status = mainAgentSession.status()
          if (status.busy) throw new Error('主 Agent 正在处理消息，请等待完成或先停止，再解除旧会话绑定')
        }
        // Only the AgentHub binding is cleared. The platform's own old
        // conversation remains intact; the next start creates a new native
        // session instead of silently rebinding the old one to this project.
        const updated = conversationStore.setMainSessionId(id, null)
        await resetMainSessionForConfigChange()
        logDesktop('cleared saved main session binding for conversation: ' + id)
        return { ok: true, conversation: updated }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '解除旧会话绑定失败' } }
    })
    ipcMain.handle('desktop:clear-conversation-model', async (_event, conversationId) => {
      try {
        const id = String(conversationId || '')
        const conversation = conversationStore.get(id)
        if (!conversation) throw new Error('找不到该会话')
        if (activeConversationId !== id) throw new Error('请先打开该对话，再清除模型设置')
        if (mainAgentSession && mainAgentConversationId === id) {
          const status = mainAgentSession.status()
          if (status.busy) throw new Error('主 Agent 正在处理消息，请等待完成或先停止，再清除模型设置')
        }
        const updated = conversationStore.updateModel(id, null)
        await resetMainSessionForConfigChange()
        logDesktop('cleared saved main model selection for conversation: ' + id)
        return { ok: true, conversation: updated }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '清除主 Agent 模型设置失败' } }
    })
    ipcMain.handle('desktop:main-agent-start', async () => {
      try { return { ok: true, ...(await ensureMainAgent()) } }
      catch (error) { return { ok: false, error: error && error.message ? error.message : '启动主 Agent 失败' } }
    })
    ipcMain.handle('desktop:main-agent-resume', async (_event, sessionId) => {
      try {
        const id = String(sessionId || '').trim()
        const projectRoot = findProjectRoot()
        if (!id || !projectRoot) return { ok: false, error: '缺少当前项目或会话标识' }
        const check = await readProjectSession(projectRoot, 'dsh', id)
        if (!check || check.ok === false) return { ok: false, error: check && check.error ? check.error : '该会话不属于当前项目或无法读取' }
        return { ok: true, ...(await ensureMainAgent(id)) }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '继续主 Agent 会话失败' }
      }
    })
    ipcMain.handle('desktop:user-confirmation-resolve', (_event, requestId, approved) => {
      try {
        if (!userConfirmationBroker) return { ok: false, error: '当前没有可用的用户确认通道' }
        return userConfirmationBroker.resolve(String(requestId || ''), approved === true)
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '无法处理用户确认' } }
    })
    ipcMain.handle('desktop:main-agent-status', () => {
      if (!mainAgentSession) return { running: false, busy: false, sessionId: null, permission: null }
      const status = mainAgentSession.status()
      return { running: status.running, busy: status.busy, sessionId: status.sessionId, permission: mainAgentSession.pendingPermission ? mainAgentSession.pendingPermission() : null }
    })
    ipcMain.handle('desktop:main-agent-send', async (_event, text, attachments) => {
      try {
        const session = mainAgentSession
        if (!session) return { ok: false, error: '主 Agent 尚未启动' }
        const initialConversationId = activeConversationId
        const projectRoot = findProjectRoot()
        if (!projectRoot) return { ok: false, error: '没有当前项目' }
        const resolved = (Array.isArray(attachments) ? attachments : []).map(attachment => resolveAttachmentForAgent(projectRoot, attachment))
        const result = await session.sendMessage(String(text || ''), resolved)
        const status = session.status()
        const current = activeConversationId ? conversationStore.get(activeConversationId) : null
        // The user may switch conversations while the old native request is
        // still running. Never write the old session id into whichever
        // conversation happens to be active when it returns.
        if (current && shouldPersistMainSessionId({
          initialConversationId,
          activeConversationId,
          session,
          activeSession: mainAgentSession,
          statusSessionId: status && status.sessionId,
          existingSessionId: current.mainSessionId,
        })) {
          try { conversationStore.setMainSessionId(current.id, status.sessionId) }
          catch (error) { logDesktop('failed to retain main session id: ' + (error && error.message ? error.message : error)) }
        }
        // Turn ended (stopReason). Assess managed work orders once here so a
        // plan-only turn (no trustworthy result) is surfaced promptly, without
        // waiting for the next late-worker tick.
        if (current && projectRoot) assessManagedWorkAndAlert(current, projectRoot)
        return { ok: true, stopReason: result && result.stopReason ? result.stopReason : null }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '主 Agent 响应失败' } }
    })
    ipcMain.handle('desktop:main-agent-permission-resolve', (_event, requestId, optionId) => {
      try {
        if (!mainAgentSession || typeof mainAgentSession.resolvePermission !== 'function') return { ok: false, error: '没有等待授权的 DSH 会话' }
        return mainAgentSession.resolvePermission(requestId, optionId)
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '无法处理授权请求' } }
    })
    ipcMain.handle('desktop:main-agent-stop', async () => {
      try { if (mainAgentSession) await mainAgentSession.stop(); mainAgentSession = null; mainAgentConversationId = null; return { ok: true } }
      catch (error) { return { ok: false, error: error && error.message ? error.message : '停止主 Agent 失败' } }
    })
    ipcMain.handle('desktop:list-task-skills', (_event, projectId) => {
      try {
        const info = getProjectConfig(String(projectId || ''))
        const currentRoot = findProjectRoot()
        if (!currentRoot || path.resolve(info.project.root) !== path.resolve(currentRoot)) throw new Error('只能读取当前项目的技能')
        return { ok: true, skills: listAvailableSkills(info.project.root) }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '读取技能库失败' }
      }
    })
    ipcMain.handle('desktop:get-knowledge', () => {
      try {
        const projectRoot = findProjectRoot()
        const meta = projectRoot ? readProjectMeta(projectRoot) : null
        return getKnowledge(projectRoot, path.join(app.getPath('userData'), 'activity'), meta ? meta.id : null)
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '读取规则与技能失败' }
      }
    })
    ipcMain.handle('desktop:save-rule', (_event, relativePath, content, baseSha256) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) return { ok: false, error: '没有当前项目' }
        return saveRule(projectRoot, String(relativePath || ''), String(content ?? ''), typeof baseSha256 === 'string' ? baseSha256 : null)
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '保存规则失败' }
      }
    })
    ipcMain.handle('desktop:list-dispatch-ledger', (_event, limit) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) return { ok: false, error: '没有当前项目', dispatches: [], gates: [] }
        const ledger = dispatchLedger.snapshot(projectRoot)
        const take = Math.max(1, Math.min(200, Number(limit) || 50))
        return { ok: true, dispatches: ledger.dispatches.slice(0, take), workerSessions: ledger.workerSessions || [], gates: ledger.gates || [], orders: ledger.orders || [], summary: dispatchLedger.projectSummary(projectRoot), resumeGrants: ledger.resumeGrants || [] }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '读取派发回执失败', dispatches: [], gates: [], orders: [], summary: null, resumeGrants: [] }
      }
    })
    const listNativeWorkerChats = async platformId => {
      const id = String(platformId || '').toLowerCase()
      if (id !== 'workbuddy' && id !== 'doubao') throw new Error('只有 WorkBuddy 和豆包支持选择原生子 Agent 会话')
      if (!(await isAutomationReady(id))) throw new Error((id === 'workbuddy' ? 'WorkBuddy' : '豆包') + ' 桌面未运行或未开启自动化端口，无法列出原生会话')
      const result = id === 'workbuddy' ? await listWorkBuddyChats(9333) : await listDoubaoChats(9334)
      return { ...result, items: Array.isArray(result && result.items) ? result.items : [], platformId: id }
    }
    ipcMain.handle('desktop:list-native-worker-sessions', async (_event, platformId) => {
      try {
        return { ok: true, ...(await listNativeWorkerChats(platformId)) }
      } catch (error) { return { ok: false, platformId: String(platformId || ''), items: [], error: error && error.message ? error.message : '列出原生会话失败' } }
    })
    ipcMain.handle('desktop:bind-native-worker-session', async (_event, conversationId, platformId, sessionId) => {
      try {
        const conversationKey = String(conversationId || '')
        const platformKey = String(platformId || '').toLowerCase()
        const sessionKey = String(sessionId || '').trim()
        if (platformKey !== 'workbuddy' && platformKey !== 'doubao') throw new Error('只有 WorkBuddy 和豆包支持绑定原生子 Agent 会话')
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionKey)) throw new Error('原生会话 ID 无效')
        const conversation = conversationStore && conversationKey ? conversationStore.get(conversationKey) : null
        if (!conversation) throw new Error('找不到当前对话')
        if (!conversation.group || !Array.isArray(conversation.group.workerPlatformIds) || !conversation.group.workerPlatformIds.includes(platformKey)) throw new Error('该平台不是当前对话的子 Agent')
        const projectRoot = findProjectRoot()
        const project = projectRoot ? readProjectMeta(projectRoot) : null
        if (!projectRoot || !project || project.id !== conversation.projectId) throw new Error('对话不属于当前项目')
        const active = dispatchLedger.snapshot(projectRoot).dispatches.find(item => item.conversationId === conversationKey && item.platformId === platformKey && ['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(item.status))
        if (active) throw new Error('这个子 Agent 仍有在途或结果待核实的派发（' + active.id + '），请先在任务详情核实后再更换原生会话')
        const available = await listNativeWorkerChats(platformKey)
        const chosen = (available.items || []).find(item => item && String(item.id || '') === sessionKey)
        if (!chosen) throw new Error('所选原生会话当前不在可选择的列表中，请刷新后重试')
        const binding = dispatchLedger.bindWorkerSession(projectRoot, { conversationId: conversationKey, platformId: platformKey, sessionId: sessionKey, title: chosen.title || '', projectId: project.id, actor: 'user' })
        return { ok: true, binding }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '绑定原生会话失败' } }
    })
    ipcMain.handle('desktop:review-orchestration-order', (_event, orderId, decision, reason, version) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) throw new Error('没有当前项目')
        const expectedVersion = Number(version)
        const order = dispatchLedger.reviewOrder(projectRoot, String(orderId || ''), { decision, reason: String(reason || ''), actor: 'user', ...(Number.isFinite(expectedVersion) && version !== null && version !== undefined ? { version: expectedVersion } : {}) })
        return { ok: true, order }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '验收工作单失败' } }
    })
    ipcMain.handle('desktop:resolve-orchestration-dispatch', (_event, dispatchId, resolution, reason) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) throw new Error('没有当前项目')
        const dispatch = dispatchLedger.resolveDispatch(projectRoot, String(dispatchId || ''), resolution, { actor: 'user', reason: String(reason || '用户在任务详情人工核实派发结果'), confirmed: true })
        return { ok: true, dispatch }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '核实派发失败' } }
    })
    ipcMain.handle('desktop:manual-deliver-orchestration', (_event, orderId, description, artifacts, version) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) throw new Error('没有当前项目')
        const expectedVersion = Number(version)
        const order = dispatchLedger.manualDelivery(projectRoot, String(orderId || ''), {
          confirmed: true, description: String(description || ''),
          ...(Number.isFinite(expectedVersion) && version !== null && version !== undefined ? { version: expectedVersion } : {}),
          artifacts: Array.isArray(artifacts) ? artifacts.map(value => String(value || '').trim()).filter(Boolean) : [],
          actor: 'user',
        })
        return { ok: true, order }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '记录人工投递失败' } }
    })
    ipcMain.handle('desktop:freeze-orchestration', (_event, reason, options) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) throw new Error('没有当前项目')
        const input = options && typeof options === 'object' ? options : {}
        const gate = dispatchLedger.createGate(projectRoot, {
          kind: 'human-takeover',
          question: '人工接管：暂停新的派发和验收',
          reason: String(reason || '用户人工接管，暂停新派发'),
          taskId: input.taskId || null,
          workOrderId: input.orderId || null,
          createdBy: 'user',
        })
        return { ok: true, gate }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '暂停派发失败' } }
    })
    ipcMain.handle('desktop:grant-single-resume', (_event, orderId, reason, version) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) throw new Error('没有当前项目')
        const expectedVersion = Number(version)
        const grant = dispatchLedger.grantSingleResume(projectRoot, { orderId: String(orderId || ''), confirmed: true, actor: 'user', reason: String(reason || '用户在任务详情明确授权单次续跑'), ...(Number.isFinite(expectedVersion) && version !== null && version !== undefined ? { version: expectedVersion } : {}) })
        return { ok: true, grant }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '授权单次续跑失败' } }
    })
    ipcMain.handle('desktop:resume-orchestration', (_event, gateId, reason) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) throw new Error('没有当前项目')
        const gate = dispatchLedger.resolveGate(projectRoot, String(gateId || ''), 'resumed', { actor: 'user', reason: String(reason || '用户确认恢复派发'), confirmed: true })
        return { ok: true, gate }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '恢复派发失败' } }
    })
    ipcMain.handle('desktop:list-project-artifacts', (_event, limit) => {
      try {
        return { ok: true, artifacts: listProjectArtifacts(findProjectRoot(), { limit: Number(limit) || 30 }) }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '读取项目交付物失败', artifacts: [] }
      }
    })
    ipcMain.handle('desktop:get-quotas', async (_event, options) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) return { ok: false, error: '没有当前项目' }
        const result = await getQuotas(projectRoot, {
          refresh: Boolean(options && options.refresh),
          autoRefresh: true,
          manualRefresh: Boolean(options && options.refresh),
          platformIds: options && Array.isArray(options.platformIds) ? options.platformIds : undefined,
        })
        return { ok: true, ...result }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '读取平台余额失败' }
      }
    })
    ipcMain.handle('desktop:set-quota-mode', async (_event, platformId, mode, manual) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) return { ok: false, error: '没有当前项目' }
        setQuotaMode(projectRoot, String(platformId || ''), String(mode || ''), manual)
        const result = await getQuotas(projectRoot, { refresh: false, autoRefresh: false })
        return { ok: true, ...result }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '保存平台余额失败' }
      }
    })
    ipcMain.handle('desktop:list-project-sessions', async () => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) return { ok: false, error: '没有当前项目', sessions: [] }
        return { ok: true, sessions: await listProjectSessions(projectRoot, { limit: 30 }) }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '读取项目会话失败', sessions: [] }
      }
    })
    ipcMain.handle('desktop:read-project-session', async (_event, platformId, sessionId) => {
      try {
        const projectRoot = findProjectRoot()
        if (!projectRoot) return { ok: false, readOnly: true, error: '没有当前项目' }
        return await readProjectSession(projectRoot, String(platformId || ''), String(sessionId || ''))
      } catch (error) {
        return { ok: false, readOnly: true, error: error && error.message ? error.message : '读取项目会话失败' }
      }
    })
    ipcMain.handle('desktop:record-task', (_event, projectId, input) => {
      try {
        const info = getProjectConfig(String(projectId || ''))
        const currentRoot = findProjectRoot()
        if (!currentRoot || path.resolve(info.project.root) !== path.resolve(currentRoot)) throw new Error('只能记录当前项目的任务')
        const result = recordTaskPackage({
          projectRoot: info.project.root,
          project: info.project,
          config: info.config,
          state: store.snapshot(),
          input: input || {},
        })
        return { ok: true, ...result }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '记录任务失败' }
      }
    })
    ipcMain.handle('desktop:get-project-config', (_event, projectId) => projectConfigCall(() => getProjectConfig(String(projectId || ''))))
    ipcMain.handle('desktop:save-platform-connection', (_event, projectId, connection) => projectConfigCall(() => savePlatformConnection(String(projectId || ''), connection)))
    ipcMain.handle('desktop:remove-platform-connection', (_event, projectId, connectionId) => projectConfigCall(() => removePlatformConnection(String(projectId || ''), String(connectionId || ''))))
    const projectConfigGroupMutationCall = async (work) => {
      const before = currentGroupWorkerPlatforms().join(',')
      const result = projectConfigCall(work)
      if (result.ok && !activeConversationId && currentGroupWorkerPlatforms().join(',') !== before) await resetMainSessionForConfigChange()
      return result
    }
    ipcMain.handle('desktop:save-platform-group', (_event, projectId, group) => projectConfigGroupMutationCall(() => savePlatformGroup(String(projectId || ''), group)))
    ipcMain.handle('desktop:remove-platform-group', (_event, projectId, groupId) => projectConfigGroupMutationCall(() => removePlatformGroup(String(projectId || ''), String(groupId || ''))))
    ipcMain.handle('desktop:set-current-platform-group', (_event, projectId, groupId) => projectConfigGroupMutationCall(() => setCurrentPlatformGroup(String(projectId || ''), String(groupId || ''))))
    ipcMain.handle('desktop:refresh-windows', () => windowHost.refreshWindows())

    const getPlatformIcon = async (platform) => {
      if (!platform || !platform.installed || !platform.executablePath) return null
      const cacheKey = String(platform.platformId) + '|' + String(platform.executablePath)
      if (platformIconCache.has(cacheKey)) return platformIconCache.get(cacheKey)
      let dataUrl = null
      try {
        const image = await app.getFileIcon(platform.executablePath, { size: 'large' })
        if (image && !image.isEmpty()) dataUrl = image.toDataURL()
      } catch {}
      platformIconCache.set(cacheKey, dataUrl)
      return dataUrl
    }
    ipcMain.handle('desktop:get-platforms', async () => {
      const windows = windowHost ? windowHost.enumerate() : []
      const platforms = await listPlatforms(windows, manualPlatformPaths)
      return Promise.all(platforms.map(async platform => ({
        ...platform,
        iconDataUrl: await getPlatformIcon(platform),
      })))
    })
    ipcMain.handle('desktop:launch-platform', async (_event, platformId) => {
      const windows = windowHost ? windowHost.enumerate() : []
      const result = await launchPlatform(platformId, windows, manualPlatformPaths)
      if (result.launched) {
        // A launch is an explicit one-shot action; touch the window list twice
        // while the new native process starts. No background polling.
        for (const delay of [4000, 9000]) {
          setTimeout(() => {
            try { windowHost?.refreshWindows() } catch (error) { reportError(error) }
          }, delay)
        }
      }
      return result
    })
    ipcMain.handle('desktop:relaunch-platform', async (_event, platformId) => {
      const id = String(platformId || '')
      const processNames = { workbuddy: 'WorkBuddy-app', doubao: 'Doubao' }
      const processName = processNames[id]
      if (!processName) return { platformId: id, launched: false, alreadyOpen: false, automationReady: false, message: '只有 WorkBuddy 或豆包需要重启以启用自动化。' }
      if (await isAutomationReady(id)) return { platformId: id, launched: false, alreadyOpen: true, automationReady: true, message: '自动化端口已可用，无需重启。' }
      await new Promise(resolve => {
        const command = "Get-Process -Name '" + processName + "' -ErrorAction SilentlyContinue | ForEach-Object { $_.CloseMainWindow() | Out-Null }; Start-Sleep -Seconds 2; Get-Process -Name '" + processName + "' -ErrorAction SilentlyContinue | Stop-Process -Force"
        try { execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], { windowsHide: true, timeout: 15000 }, () => resolve()) }
        catch { resolve() }
      })
      await new Promise(resolve => setTimeout(resolve, 1500))
      try { windowHost?.refreshWindows() } catch {}
      const windows = (windowHost ? windowHost.enumerate() : []).filter(item => item.platformId !== id)
      const result = await launchPlatform(id, windows, manualPlatformPaths)
      if (!result.launched) return result
      const deadline = Date.now() + 30000
      while (Date.now() < deadline) {
        if (await isAutomationReady(id)) return { ...result, automationReady: true, message: '平台已以自动化模式启动，可以读取模型。' }
        await new Promise(resolve => setTimeout(resolve, 500))
      }
      return { ...result, automationReady: false, message: '平台已启动，但自动化端口尚未就绪，请稍后刷新。' }
    })
    ipcMain.handle('desktop:probe-platform-path', async (_event, inputPath) => {
      try { return await probePlatformPath(String(inputPath || '')) }
      catch (error) { return { ok: false, candidates: [], error: error && error.message ? error.message : '检测平台路径失败' } }
    })
    ipcMain.handle('desktop:register-platform-path', async (_event, platformId, executablePath) => {
      try {
        const id = String(platformId || '')
        const file = path.resolve(String(executablePath || ''))
        if (!['dsh', 'codex', 'workbuddy', 'doubao'].includes(id)) throw new Error('不支持的平台')
        if (!platformPathsFile) throw new Error('平台路径存储尚未就绪')
        const probe = await probePlatformPath(file)
        const candidate = probe.ok && (probe.candidates || []).find(item => item.platformId === id && path.resolve(item.executablePath) === file)
        if (!candidate) throw new Error('无法确认该程序属于这个平台')
        manualPlatformPaths = writePlatformPathOverrides(platformPathsFile, { ...manualPlatformPaths, [id]: file })
        platformIconCache.clear()
        return { ok: true }
      } catch (error) { return { ok: false, error: error && error.message ? error.message : '保存平台路径失败' } }
    })
    ipcMain.handle('desktop:read-platform', async (_event, platformId) => {
      if (platformId !== 'workbuddy') throw new Error('该平台自动化适配器尚未接入')
      const platform = definition(platformId)
      return readWorkBuddy(platform.port)
    })
    ipcMain.handle('desktop:send-platform-message', async (_event, platformId, text) => {
      if (platformId !== 'workbuddy') throw new Error('该平台自动化适配器尚未接入')
      const platform = definition(platformId)
      return sendWorkBuddyMessage(platform.port, String(text ?? ''))
    })
    ipcMain.handle('desktop:read-platform-conversation', async (_event, platformId, preferredTitle, sessionId) => {
      const id = String(platformId || '')
      if (id === 'dsh' || id === 'codex') {
        return readSessionConversation(id, {
          preferredTitle: typeof preferredTitle === 'string' ? preferredTitle : '',
          sessionId: typeof sessionId === 'string' && sessionId ? sessionId : undefined,
        })
      }
      if (id !== 'workbuddy') return { ok: false, error: '该平台的统一对话适配器尚未接入' }
      const platform = definition(id)
      try {
        return { ok: true, source: 'live', ...(await readWorkBuddyConversation(platform.port)) }
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '无法读取平台会话' }
      }
    })
    ipcMain.handle('desktop:submit-platform-message', async (_event, platformId, text) => {
      if (platformId !== 'workbuddy') return { ok: false, error: '该平台的统一对话发送适配器尚未接入' }
      const platform = definition(platformId)
      try {
        return await submitWorkBuddyMessage(platform.port, String(text ?? ''))
      } catch (error) {
        return { ok: false, error: error && error.message ? error.message : '无法发送到平台' }
      }
    })
    ipcMain.handle('desktop:start-mirror', async (_event, paneId, platformId, preferredTitle) => {
      if (!mirrorManager) throw new Error('镜像服务尚未就绪')
      return mirrorManager.start(String(paneId), String(platformId), String(preferredTitle || ''))
    })
    ipcMain.handle('desktop:stop-mirror', async (_event, paneId) => {
      return mirrorManager ? mirrorManager.stop(String(paneId)) : false
    })
    ipcMain.handle('desktop:mirror-input', async (_event, paneId, input) => {
      return mirrorManager ? mirrorManager.input(String(paneId), input) : false
    })
    ipcMain.handle('desktop:mirror-resize', async (_event, paneId, width, height) => {
      return mirrorManager ? mirrorManager.resize(String(paneId), width, height) : false
    })

    ipcMain.handle('desktop:create-task', (_event, input) => {
      const state = store.createTask(input || {})
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:update-task', (_event, taskId, patch) => {
      const state = store.updateTask(taskId, patch || {})
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:delete-task', (_event, taskId) => {
      const before = store.snapshot()
      const task = before.tasks.find((item) => item.id === taskId)
      if (task) for (const pane of task.panes) windowHost.detachPane(pane.id)
      const state = store.deleteTask(taskId)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:set-active-task', (_event, taskId) => {
      const state = store.setActiveTask(taskId || null)
      broadcastState()
      return state
    })

    ipcMain.handle('desktop:add-slot', (_event, taskId, role) => {
      const state = store.addSlot(taskId, role)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:detach-pane', (_event, taskId, paneId) => {
      const state = store.detachPane(taskId, paneId)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:resize-pane', (_event, taskId, paneId, width, height) => {
      const state = store.resizePane(taskId, paneId, width, height)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:attach-window', (_event, taskId, paneId, windowId) => {
      windowHost.refreshWindows()
      const info = windowHost.findWindow(windowId)
      if (!info) throw new Error('窗口已关闭或不是 Agent 平台窗口')
      const state = store.attachWindow(taskId, paneId, info)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:add-pane', (_event, taskId, windowId, role) => {
      windowHost.refreshWindows()
      const info = windowHost.findWindow(windowId)
      if (!info) throw new Error('窗口已关闭或不是 Agent 平台窗口')
      const state = store.addPane(taskId, info, role)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:take-over-pane', (_event, taskId, paneId, message) => {
      const state = store.takeOverPane(taskId, paneId, message)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:resume-pane', (_event, taskId, paneId) => {
      const state = store.resumePane(taskId, paneId)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:log-event', (_event, taskId, input) => {
      const state = store.recordEvent(taskId, input)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:create-work-order', (_event, taskId, input) => {
      const state = store.createWorkOrder(taskId, input || {})
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:update-work-order', (_event, taskId, workOrderId, patch) => {
      const state = store.updateWorkOrder(taskId, workOrderId, patch || {})
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:copy-text', (_event, text) => {
      clipboard.writeText(String(text ?? ''))
      return true
    })
    ipcMain.handle('desktop:remove-pane', (_event, taskId, paneId) => {
      const state = store.removePane(taskId, paneId)
      windowHost.detachPane(paneId)
      broadcastState()
      return state
    })
    ipcMain.handle('desktop:reorder-panes', (_event, taskId, paneIds) => {
      const state = store.reorderPanes(taskId, paneIds)
      broadcastState()
      return state
    })

    ipcMain.on('desktop:sync-panes', (_event, frames, clip) => {
      try {
        windowHost.syncPanes(frames, clip)
      } catch (error) {
        reportError(error)
      }
    })
    ipcMain.on('desktop:set-panes-hidden', (_event, hidden) => {
      try {
        windowHost.setHidden(!!hidden)
      } catch (error) {
        reportError(error)
      }
    })

    // Start the single platform loop for this Electron host. Goal state, worker
    // sessions, native-event polling and completion verification all live here;
    // the main Agent's MCP child only talks to this loop through the loopback
    // bridge. The legacy WorkBuddy late-result watcher is not started when this
    // succeeds, so a result cannot be delivered by two competing paths.
    platformLoopStarter = async () => {
      if (!platformRuntimeServer || !platformRuntimeStore) throw new Error('平台 Goal 存储或回环桥接未就绪')
      const sessionFor = (projectRoot, conversationId, platformId) => {
        try { return dispatchLedger.workerSessionFor(projectRoot, { conversationId, platformId })?.sessionId || null } catch { return null }
      }
      const bindSession = (projectRoot, input) => dispatchLedger.bindWorkerSession(projectRoot, { ...input, actor: 'adapter:' + input.platformId })
      const adapters = {
        workbuddy: new WorkBuddyWorkerAdapter({ sessionFor: (root, id) => sessionFor(root, id, 'workbuddy'), bindSession }),
        doubao: new DoubaoWorkerAdapter({ sessionFor: (root, id) => sessionFor(root, id, 'doubao'), bindSession }),
        codex: new CodexCliAdapter(),
      }
      const conversationForHost = (conversationId) => {
        const conversation = conversationStore ? conversationStore.get(conversationId) : null
        if (!conversation) return null
        const project = projectForConversation(conversation)
        if (!project) return null
        return { id: conversation.id, projectId: conversation.projectId || project.id, projectRoot: project.root, group: conversation.group || null }
      }
      const hostMainAgent = {
        async isBusy() {
          return Boolean(mainAgentSession && mainAgentSession.status().busy)
        },
        async send(text, meta) {
          const goal = meta && meta.goal
          if (!goal || !activeConversationId || goal.conversationId !== activeConversationId) return false
          if (!mainAgentSession || mainAgentConversationId !== activeConversationId) await ensureMainAgent()
          if (!mainAgentSession) return false
          if (mainAgentSession.status().busy) return false
          await mainAgentSession.sendMessage(String(text || ''), [])
          return true
        },
      }
      const scheduleAutomaticSessionArchive = (info) => {
        try {
          if (!info || !info.nativeSessionId) return
          const platformId = String(info.platformId || '')
          if (!['dsh', 'codex', 'workbuddy', 'doubao'].includes(platformId)) return
          const projectRootForHome = findProjectRoot()
          const home = process.env.AGENTHUB_HOME ? path.resolve(process.env.AGENTHUB_HOME) : (projectRootForHome ? path.resolve(projectRootForHome, '..', '..', '..', '..') : '')
          if (!home) return
          const userData = app.getPath('userData')
          // Twice with a delay: give the platform time to flush its native
          // transcript after the terminal event. isArchiveCurrent makes the
          // second attempt a no-op when nothing changed.
          for (const delay of [3000, 12000]) {
            const timer = setTimeout(() => {
              archiveSingleSession({ home, userData, platformId, sessionId: String(info.nativeSessionId) })
                .then((result) => { if (result && result.archived) logDesktop('platform session archived automatically: ' + platformId + '/' + info.nativeSessionId) })
                .catch((error) => logDesktop('platform session auto archive failed: ' + (error && error.message ? error.message : error)))
            }, delay)
            if (typeof timer.unref === 'function') timer.unref()
          }
        } catch (error) { logDesktop('platform session auto archive schedule failed: ' + (error && error.message ? error.message : error)) }
      }
      const readTaskBoardForGoal = (goal) => {
        const scan = readProjectTasks()
        const statuses = {}
        const resolutions = { resolved: {}, unresolved: {} }
        if (scan && scan.projectRoot && goal.projectRoot && path.resolve(scan.projectRoot) === path.resolve(goal.projectRoot)) {
          for (const task of scan.tasks || []) if (task && task.id) statuses[task.id] = task.status
          Object.assign(resolutions, resolveTaskClosures(scan.tasks || []))
        }
        return { statuses, resolutions }
      }
      const host = createPlatformHostRuntime({
        store: platformRuntimeStore, adapters, mainAgent: hostMainAgent,
        resolveConversation: conversationForHost,
        getQuota: (platformId, quotaOptions) => getPlatformQuota((quotaOptions && quotaOptions.projectRoot) || findProjectRoot(), platformId, quotaOptions),
        authorizeDispatch: async ({ platformId, goal, quota }) => {
          const state = quota && (quota.status || quota.kind)
          if (!quota || ['low', 'unknown', 'error'].includes(quota.status) || quota.stale === true) {
            return { ok: false, reason: '派发前额度需要用户确认（当前状态：' + ((quota && (quota.statusLabel || quota.status)) || '未知') + '）。宿主不会在未确认时自动派发。' }
          }
          let dshBalance = null
          try {
            const result = await getQuotas(goal.projectRoot, { platformIds: ['dsh'], refresh: false, autoRefresh: false })
            const dsh = (result.platforms || []).find(item => item.platformId === 'dsh')
            if (dsh && dsh.kind === 'credits' && dsh.unit === 'CNY' && Number.isFinite(Number(dsh.remaining))) dshBalance = Number(dsh.remaining)
          } catch {}
          if (dshBalance !== null && dshBalance < 3) return { ok: false, reason: 'DSH 余额低于 3.00 CNY，已停止新任务' }
          return { ok: true }
        },
        getTaskStatuses: async (goal) => readTaskBoardForGoal(goal).statuses,
        getTaskResolutions: async (goal) => readTaskBoardForGoal(goal).resolutions,
        getOpenUserGates: async (goal) => dispatchLedger.listGates(goal.projectRoot, { openOnly: true }).filter(gate => gate.kind !== 'design'),
        getReadyWorkExists: async (goal) => {
          const gates = dispatchLedger.listGates(goal.projectRoot, { openOnly: true }).filter(gate => gate.kind !== 'design')
          if (!gates.length) return false
          const board = readTaskBoardForGoal(goal)
          const blocked = new Set(gates.map(gate => gate && gate.taskId).filter(Boolean))
          const isResolved = (taskId) => board.statuses[taskId] === 'done' || Boolean(board.resolutions.resolved[taskId])
          return (goal.requiredTasks || []).some(taskId => !isResolved(taskId) && !blocked.has(taskId))
        },
        getBudgetAllowed: async (goal) => {
          try {
            const result = await getQuotas(goal.projectRoot, { platformIds: ['dsh'], refresh: false, autoRefresh: false })
            const dsh = (result.platforms || []).find(item => item.platformId === 'dsh')
            if (dsh && dsh.kind === 'credits' && dsh.unit === 'CNY' && Number.isFinite(Number(dsh.remaining)) && Number(dsh.remaining) < 3) return false
          } catch {}
          return true
        },
        canHandleGoal: async (goal) => Boolean(activeConversationId && goal.conversationId === activeConversationId),
        getOpenUserGatesForState: null,
        pollIntervalMs: 5000,
        autoContinueCooldownMs: 30000,
        maxAutoContinueWithoutProgress: 3,
        onDispatchTerminal: scheduleAutomaticSessionArchive,
        onAlert: (alert) => { logDesktop('platform loop alert: ' + JSON.stringify(alert)); if (mainWindow && !mainWindow.isDestroyed()) send('desktop:platform-loop-alert', alert) },
        onGoalCompleted: (goal) => logDesktop('platform goal completed by host verification: ' + goal.id),
      })
      host.attachToServer(platformRuntimeServer)
      host.start(5000)
      platformHostRuntime = host
      logDesktop('platform loop runtime started; worker adapters=' + Object.keys(adapters).join(','))
      return host
    }
    platformLoopStopper = () => {
      try { if (platformHostRuntime) platformHostRuntime.stop() } catch {}
      platformHostRuntime = null
    }
  }

  app.on('second-instance', () => {
    logDesktop('second-instance focus request')
    if (!mainWindow) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  app.whenReady().then(async () => {
    logDesktop('app ready')
    // Keep orchestration state outside agent-writable project workspaces.
    process.env.AGENTHUB_ORCHESTRATION_DIR = path.join(app.getPath('userData'), 'orchestration')
    try {
      const remembered = readActiveProject(path.join(app.getPath('userData'), 'active-project.json'))
      if (remembered && fs.existsSync(path.join(remembered.root, 'PROJECT.md'))) process.env.AGENTHUB_PROJECT_DIR = remembered.root
    } catch {}
    try {
      for (const project of listProjects().projects) {
        try { dispatchLedger.prepareProjectLedger(project.root) } catch (error) { logDesktop('prepare protected ledger failed for ' + project.id + ': ' + (error && error.message ? error.message : error)) }
      }
    } catch {}
    try {
      userConfirmationBroker = new UserConfirmationBroker({
        notify: payload => send('desktop:user-confirmation-request', payload),
        timeoutMs: 180000,
      })
      userConfirmationServer = await startUserConfirmationServer(userConfirmationBroker)
      logDesktop('user confirmation broker ready on loopback')
    } catch (error) {
      userConfirmationBroker = null
      userConfirmationServer = null
      logDesktop('user confirmation broker failed: ' + (error && error.message ? error.message : error))
    }
    try {
      const goalFile = path.join(app.getPath('userData'), 'platform-loop', 'state.json')
      platformRuntimeStore = new PlatformGoalStore({ file: goalFile })
      const handlers = new Map()
      handlers.set('goal.list', async params => platformRuntimeStore.listGoals(params || {}))
      handlers.set('goal.get', async params => platformRuntimeStore.getGoal(params && params.goalId))
      handlers.set('goal.events', async params => {
        const filters = params && typeof params === 'object' ? params : {}
        return platformRuntimeStore.listEvents(filters)
      })
      handlers.set('goal.create', async params => platformRuntimeStore.createGoal(params || {}))
      handlers.set('goal.resume', async params => platformRuntimeStore.updateGoal(params && params.goalId, { status: 'active', waitingFor: null }))
      platformRuntimeServer = await startPlatformRuntimeServer(handlers)
      logDesktop('platform goal store ready; bridge listening on loopback')
    } catch (error) {
      platformRuntimeStore = null
      platformRuntimeServer = null
      logDesktop('platform goal/runtime bridge failed: ' + (error && error.message ? error.message : error))
    }
    createMainWindow()
    let platformLoopStarted = false
    try {
      if (typeof platformLoopStarter !== 'function') throw new Error('platform loop starter unavailable')
      await platformLoopStarter()
      platformLoopStarted = true
    } catch (error) {
      logDesktop('platform loop start failed: ' + (error && error.stack ? error.stack : String(error)))
    }
    if (!platformLoopStarted) {
      try {
        logDesktop('starting late worker watcher (legacy fallback)')
        if (typeof lateWorkerWatchStarter !== 'function') throw new Error('late worker watcher unavailable')
        lateWorkerWatchStarter()
        logDesktop('late worker watcher call returned')
      } catch (error) {
        logDesktop('late worker watcher start failed: ' + (error && error.stack ? error.stack : String(error)))
      }
    }
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createMainWindow()
    })
  }).catch(error => {
    logDesktop('app ready failed: ' + (error && error.stack ? error.stack : String(error)))
  })

  app.on('render-process-gone', (_event, _webContents, details) => {
    logDesktop('app render-process-gone: ' + JSON.stringify(details || {}))
  })

  app.on('child-process-gone', (_event, details) => {
    logDesktop('child-process-gone: ' + JSON.stringify(details || {}))
  })

  // Await the DSH ACP/MCP child shutdown before Electron exits. Previously the
  // async stop was fire-and-forget while the process quit immediately, which
  // could leave an orphan ACP session (or lock the runtime copy) behind and
  // make the next shortcut launch look like it did nothing.
  app.on('before-quit', (event) => {
    if (shutdownStarted) return
    event.preventDefault()
    shutdownStarted = true
    logDesktop('before-quit: cleaning up')
    const cleanup = (async () => {
      try { if (lateWorkerWatchStopper) lateWorkerWatchStopper() } catch {}
      try { if (platformLoopStopper) platformLoopStopper() } catch {}
      try { if (userConfirmationBroker) userConfirmationBroker.cancelAll('shutdown') } catch {}
      try { if (mainAgentSession) await mainAgentSession.stop() } catch (error) { console.error('[desktop] failed to stop main agent:', error) }
      try { if (userConfirmationServer) await userConfirmationServer.close() } catch {}
      try { if (platformRuntimeServer) await platformRuntimeServer.close() } catch {}
      try { if (mirrorManager) await mirrorManager.stopAll() } catch (error) { console.error('[desktop] failed to stop mirrors:', error) }
      try {
        if (windowHost) {
          windowHost.stopForegroundWatch()
          windowHost.detachAll()
        }
      } catch (error) { console.error('[desktop] failed to restore windows before quit:', error) }
    })()
    // Never let a stuck child keep the window process alive forever.
    const hardExit = setTimeout(() => app.exit(0), 5000)
    if (typeof hardExit.unref === 'function') hardExit.unref()
    void cleanup.finally(() => {
      clearTimeout(hardExit)
      logDesktop('before-quit: cleanup complete')
      app.exit(0)
    })
  })

  app.on('window-all-closed', () => {
    app.quit()
  })
}
