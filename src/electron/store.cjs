const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const TASK_STATUSES = new Set(['todo', 'planning', 'doing', 'waiting', 'blocked', 'paused', 'done'])
const EVENT_KINDS = new Set([
  'task-created', 'plan', 'dispatch', 'progress', 'output',
  'human-takeover', 'human-resume', 'agent-connected', 'agent-disconnected',
  'task-status', 'usage', 'work-order', 'detached', 'note',
])
const WORK_ORDER_STATUSES = new Set(['queued', 'active', 'blocked', 'done', 'paused', 'superseded'])
const WORK_ORDER_LABELS = {
  queued: '待派发', active: '进行中', blocked: '受阻',
  done: '已完成', paused: '已冻结', superseded: '已取代',
}
const ROLES = new Set(['main', 'worker'])
const STATUS_LABELS = {
  todo: '待办', planning: '规划中', doing: '执行中', waiting: '等待中',
  blocked: '受阻', paused: '已暂停', done: '已完成',
}
const MAX_EVENTS = 1000

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? Math.max(0, n) : null
}

function normalizeBudget(input) {
  return {
    tokens: finiteOrNull(input?.tokens),
    cost: finiteOrNull(input?.cost),
    currency: typeof input?.currency === 'string' && input.currency.trim() ? input.currency.trim() : null,
  }
}

const EMPTY_PANE_FIELDS = {
  windowId: null,
  title: '',
  platformId: 'unknown',
  platformName: '',
  sessionId: null,
  detachedAt: null,
  width: null,
  height: null,
}


const RUNTIME_PANE_FIELDS = ['windowId', 'sessionId', 'width', 'height']

function stripTaskRuntime(task) {
  return {
    ...task,
    panes: (task.panes || []).map(pane => {
      const rest = { ...pane }
      for (const field of RUNTIME_PANE_FIELDS) delete rest[field]
      return rest
    }),
  }
}

function runtimePanesFromState(state) {
  const panes = {}
  for (const task of state.tasks || []) {
    for (const pane of task.panes || []) {
      const values = {
        windowId: pane.windowId ?? null,
        sessionId: pane.sessionId ?? null,
        width: pane.width ?? null,
        height: pane.height ?? null,
      }
      if (Object.values(values).some(value => value !== null)) panes[pane.id] = values
    }
  }
  return panes
}

function applyRuntimePanes(tasks, runtimePanes) {
  if (!runtimePanes || typeof runtimePanes !== 'object') return
  for (const task of tasks) {
    for (const pane of task.panes || []) {
      const runtime = runtimePanes[pane.id]
      if (!runtime || typeof runtime !== 'object') continue
      if (typeof runtime.windowId === 'string') pane.windowId = runtime.windowId
      if (typeof runtime.sessionId === 'string') pane.sessionId = runtime.sessionId
      if (Number.isFinite(Number(runtime.width)) && Number(runtime.width) > 0) pane.width = Math.round(Number(runtime.width))
      if (Number.isFinite(Number(runtime.height)) && Number(runtime.height) > 0) pane.height = Math.round(Number(runtime.height))
    }
  }
}

function hasLegacyRuntimeFields(parsed) {
  if (!parsed || typeof parsed !== 'object') return false
  if (Object.prototype.hasOwnProperty.call(parsed, 'activeTaskId')) return true
  return (Array.isArray(parsed.tasks) ? parsed.tasks : []).some(task =>
    task && Array.isArray(task.panes) && task.panes.some(pane =>
      pane && RUNTIME_PANE_FIELDS.some(field => Object.prototype.hasOwnProperty.call(pane, field))))
}

/**
 * Local task workspace store for the desktop app. Atomically persisted JSON.
 * A window can be associated with at most one pane; dragging it elsewhere moves
 * the window. Tasks own their timeline so the task survives a closed window or
 * a finished conversation.
 */
class DesktopTaskStore {
  constructor(filePath, options = {}) {
    this.filePath = filePath
    this.runtimeFilePath = options.runtimeFilePath || null
    this.state = { tasks: [], activeTaskId: null }
    this._projectParseFailed = false
    this._legacyRuntimeDetected = false
    this._runtimeMigrationError = null
    this._runtimeMigrated = false
    this.load()
    this.migrateRuntimeState()
  }

  load() {
    let parsed = null
    try {
      parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8'))
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this._projectParseFailed = true
        console.error('[store] failed to load workspace:', error.message)
      }
    }
    let runtime = null
    if (this.runtimeFilePath) {
      try {
        runtime = JSON.parse(fs.readFileSync(this.runtimeFilePath, 'utf8'))
      } catch (error) {
        if (error.code !== 'ENOENT') console.error('[store] failed to load workspace runtime:', error.message)
      }
    }
    const runtimeLoaded = Boolean(runtime && typeof runtime === 'object')
    const runtimePanes = runtimeLoaded && runtime.panes && typeof runtime.panes === 'object' ? runtime.panes : null
    try {
      if (parsed && Array.isArray(parsed.tasks)) {
        const tasks = parsed.tasks
          .filter((task) => task && typeof task.id === 'string')
          .map((task) => {
            const migrated = this.migrateTask(task)
            if (runtimeLoaded) {
              for (const pane of migrated.panes) {
                for (const field of RUNTIME_PANE_FIELDS) pane[field] = null
              }
            }
            return migrated
          })
        if (runtimeLoaded) applyRuntimePanes(tasks, runtimePanes)
        for (const task of tasks) this.ensureMainSlot(task, false)
        let activeTaskId = null
        if (runtimeLoaded) activeTaskId = typeof runtime.activeTaskId === 'string' ? runtime.activeTaskId : null
        else if (typeof parsed.activeTaskId === 'string') activeTaskId = parsed.activeTaskId
        this.state = {
          tasks,
          activeTaskId: activeTaskId && tasks.some((task) => task.id === activeTaskId) ? activeTaskId : null,
        }
        if (this.runtimeFilePath) {
          this._legacyRuntimeDetected = !this._projectParseFailed && hasLegacyRuntimeFields(parsed)
        }
      }
    } catch (error) {
      this._projectParseFailed = true
      console.error('[store] failed to migrate workspace:', error.message)
    }
  }

  migrateRuntimeState() {
    if (!this.runtimeFilePath || !this._legacyRuntimeDetected || this._projectParseFailed) return
    try {
      if (fs.existsSync(this.filePath)) {
        const backup = this.runtimeFilePath + '.pre-runtime-split.bak'
        fs.mkdirSync(path.dirname(backup), { recursive: true })
        if (!fs.existsSync(backup)) fs.copyFileSync(this.filePath, backup)
      }
      this.save()
      this._runtimeMigrated = true
    } catch (error) {
      this._runtimeMigrationError = error.message
      console.error('[store] failed to split workspace runtime:', error.message)
    }
  }

  diagnostics() {
    return {
      filePath: this.filePath,
      runtimeFilePath: this.runtimeFilePath,
      tasks: this.state.tasks.length,
      activeTaskId: this.state.activeTaskId,
      legacyRuntimeDetected: this._legacyRuntimeDetected,
      projectParseFailed: this._projectParseFailed,
      runtimeMigrated: this._runtimeMigrated,
      runtimeMigrationError: this._runtimeMigrationError,
      runtimeFileExists: Boolean(this.runtimeFilePath && fs.existsSync(this.runtimeFilePath)),
    }
  }

  migrateTask(raw) {
    const now = new Date().toISOString()
    const panes = Array.isArray(raw.panes)
      ? raw.panes
        .filter((pane) => pane && typeof pane.id === 'string')
        .map((pane) => ({
          id: pane.id,
          role: ROLES.has(pane.role) ? pane.role : null,
          windowId: typeof pane.windowId === 'string' ? pane.windowId : null,
          title: typeof pane.title === 'string' ? pane.title : '',
          platformId: typeof pane.platformId === 'string' ? pane.platformId : 'unknown',
          platformName: typeof pane.platformName === 'string' ? pane.platformName : '',
          sessionId: typeof pane.sessionId === 'string' ? pane.sessionId : null,
          addedAt: pane.addedAt || now,
          takeoverAt: typeof pane.takeoverAt === 'string' ? pane.takeoverAt : null,
          detachedAt: typeof pane.detachedAt === 'string' ? pane.detachedAt : null,
          width: Number.isFinite(Number(pane.width)) && Number(pane.width) > 0 ? Math.round(Number(pane.width)) : null,
          height: Number.isFinite(Number(pane.height)) && Number(pane.height) > 0 ? Math.round(Number(pane.height)) : null,
        }))
      : []

    // Legacy tasks had no roles. Keep their first pane as the lead and the rest
    // as workers, so old workspaces still make sense.
    if (panes.length > 0 && panes.every((pane) => !pane.role)) {
      panes.forEach((pane, index) => { pane.role = index === 0 ? 'main' : 'worker' })
    }
    let mainSeen = false
    for (const pane of panes) {
      if (!ROLES.has(pane.role) || pane.role === 'main') {
        if (!mainSeen) {
          pane.role = 'main'
          mainSeen = true
        } else if (pane.role === 'main') {
          pane.role = 'worker'
        }
      }
    }
    for (const pane of panes) {
      if (!ROLES.has(pane.role)) pane.role = 'worker'
    }

    const budget = normalizeBudget(raw.budget)
    const workOrders = Array.isArray(raw.workOrders)
      ? raw.workOrders
        .filter((order) => order && typeof order.id === 'string' && typeof order.title === 'string')
        .map((order) => ({
          id: order.id,
          title: order.title,
          brief: typeof order.brief === 'string' ? order.brief : '',
          acceptance: typeof order.acceptance === 'string' ? order.acceptance : '',
          paneId: typeof order.paneId === 'string' ? order.paneId : null,
          status: WORK_ORDER_STATUSES.has(order.status) ? order.status : 'queued',
          createdAt: order.createdAt || now,
          updatedAt: order.updatedAt || now,
        }))
      : []

    const events = Array.isArray(raw.events)
      ? raw.events
        .filter((event) => event && typeof event.id === 'string' && typeof event.at === 'string')
        .slice(-MAX_EVENTS)
        .map((event) => ({
          id: event.id,
          at: event.at,
          kind: EVENT_KINDS.has(event.kind) ? event.kind : 'note',
          text: typeof event.text === 'string' ? event.text : '',
          role: ROLES.has(event.role) ? event.role : null,
          paneId: typeof event.paneId === 'string' ? event.paneId : null,
          platformId: typeof event.platformId === 'string' ? event.platformId : null,
          platformName: typeof event.platformName === 'string' ? event.platformName : null,
          tokens: Number.isFinite(event.tokens) ? event.tokens : null,
          cost: Number.isFinite(event.cost) ? event.cost : null,
          currency: typeof event.currency === 'string' ? event.currency : null,
        }))
      : []

    return {
      id: raw.id,
      title: typeof raw.title === 'string' ? raw.title : '未命名任务',
      note: typeof raw.note === 'string' ? raw.note : '',
      status: TASK_STATUSES.has(raw.status) ? raw.status : 'todo',
      createdAt: raw.createdAt || now,
      updatedAt: raw.updatedAt || now,
      panes,
      workOrders,
      events,
      budget,
    }
  }

  writeJson(filePath, value) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    const tmp = filePath + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8')
    fs.renameSync(tmp, filePath)
  }

  save() {
    try {
      if (this.runtimeFilePath) {
        const runtime = {
          schemaVersion: 1,
          activeTaskId: this.state.activeTaskId,
          panes: runtimePanesFromState(this.state),
        }
        this.writeJson(this.runtimeFilePath, runtime)
        this.writeJson(this.filePath, {
          schemaVersion: 1,
          tasks: this.state.tasks.map(stripTaskRuntime),
        })
      } else {
        this.writeJson(this.filePath, this.state)
      }
    } catch (error) {
      console.error('[store] failed to save workspace:', error.message)
      throw error
    }
  }

  snapshot() {
    return { tasks: this.state.tasks, activeTaskId: this.state.activeTaskId }
  }

  now() { return new Date().toISOString() }

  findTask(taskId) {
    const task = this.state.tasks.find((item) => item.id === taskId)
    if (!task) throw new Error('任务不存在')
    return task
  }

  resizePane(taskId, paneId, width, height) {
    const task = this.findTask(taskId)
    const pane = this.findPane(task, paneId)
    const clean = (value) => {
      if (value === null || value === undefined) return null
      const n = Number(value)
      return Number.isFinite(n) && n > 0 ? Math.round(Math.max(260, n)) : null
    }
    pane.width = clean(width)
    pane.height = clean(height)
    task.updatedAt = this.now()
    this.save()
    return this.snapshot()
  }

  findPane(task, paneId) {
    const pane = task.panes.find((item) => item.id === paneId)
    if (!pane) throw new Error('窗格不存在')
    return pane
  }

  emptyPane(role) {
    return {
      id: randomUUID(),
      role,
      ...EMPTY_PANE_FIELDS,
      addedAt: this.now(),
      takeoverAt: null,
    }
  }

  ensureMainSlot(task, save = true) {
    const mains = task.panes.filter((pane) => pane.role === 'main')
    if (mains.length === 0) {
      task.panes.unshift(this.emptyPane('main'))
      if (save) this.save()
      return true
    }
    for (const extra of mains.slice(1)) extra.role = 'worker'
    if (save) this.save()
    return false
  }

  /** Find the best empty slot for a legacy quick-add. */
  pickSlotForWindow(task, role) {
    if (role && ROLES.has(role)) {
      const slot = task.panes.find((pane) => pane.role === role && !pane.windowId)
      if (slot) return { slot, role }
      if (role === 'main') throw new Error('任务已有主 Agent 窗格')
      return { slot: null, role }
    }
    const emptyMain = task.panes.find((pane) => pane.role === 'main' && !pane.windowId)
    if (emptyMain) return { slot: emptyMain, role: 'main' }
    const emptyWorker = task.panes.find((pane) => pane.role === 'worker' && !pane.windowId)
    if (emptyWorker) return { slot: emptyWorker, role: 'worker' }
    return { slot: null, role: 'worker' }
  }

  logEvent(task, input) {
    const kind = EVENT_KINDS.has(input?.kind) ? input.kind : 'note'
    let role = ROLES.has(input?.role) ? input.role : null
    let paneId = typeof input?.paneId === 'string' ? input.paneId : null
    let platformId = typeof input?.platformId === 'string' ? input.platformId : null
    let platformName = typeof input?.platformName === 'string' ? input.platformName : null
    if (paneId) {
      const pane = task.panes.find((item) => item.id === paneId)
      if (pane) {
        role = role || pane.role
        platformId = platformId || pane.platformId
        platformName = platformName || pane.platformName
      }
    }
    const event = {
      id: randomUUID(),
      at: this.now(),
      kind,
      text: String(input?.text || ''),
      role,
      paneId,
      platformId,
      platformName,
      tokens: Number.isFinite(Number(input?.tokens)) && input?.tokens !== undefined && input?.tokens !== null ? Number(input.tokens) : null,
      cost: Number.isFinite(Number(input?.cost)) && input?.cost !== undefined && input?.cost !== null ? Number(input.cost) : null,
      currency: typeof input?.currency === 'string' ? input.currency : null,
    }
    task.events.push(event)
    if (task.events.length > MAX_EVENTS) task.events = task.events.slice(-MAX_EVENTS)
    task.updatedAt = this.now()
    return event
  }

  createTask(input) {
    const title = String(input?.title || '').trim() || '未命名任务'
    const task = {
      id: randomUUID(),
      title,
      note: String(input?.note || '').trim(),
      status: 'todo',
      createdAt: this.now(),
      updatedAt: this.now(),
      panes: [this.emptyPane('main')],
      workOrders: [],
      events: [],
      budget: normalizeBudget(input?.budget),
    }
    this.logEvent(task, { kind: 'task-created', text: '任务已创建，主 Agent 窗格等待接入。' })
    this.state.tasks.unshift(task)
    this.state.activeTaskId = task.id
    this.save()
    return this.snapshot()
  }

  updateTask(taskId, patch) {
    const task = this.findTask(taskId)
    if (patch && typeof patch.title === 'string') {
      const title = patch.title.trim()
      if (title) task.title = title
    }
    if (patch && typeof patch.note === 'string') task.note = patch.note
    if (patch && patch.budget) task.budget = normalizeBudget(patch.budget)
    if (patch && TASK_STATUSES.has(patch.status) && patch.status !== task.status) {
      const previous = task.status
      task.status = patch.status
      this.logEvent(task, { kind: 'task-status', text: '任务状态：' + (STATUS_LABELS[previous] || previous) + ' → ' + (STATUS_LABELS[patch.status] || patch.status) })
    }
    task.updatedAt = this.now()
    this.save()
    return this.snapshot()
  }

  deleteTask(taskId) {
    this.state.tasks = this.state.tasks.filter((task) => task.id !== taskId)
    if (this.state.activeTaskId === taskId) {
      this.state.activeTaskId = this.state.tasks[0]?.id || null
    }
    this.save()
    return this.snapshot()
  }

  setActiveTask(taskId) {
    if (taskId !== null && !this.state.tasks.some((task) => task.id === taskId)) {
      throw new Error('任务不存在')
    }
    this.state.activeTaskId = taskId
    this.save()
    return this.snapshot()
  }

  addSlot(taskId, role) {
    const task = this.findTask(taskId)
    if (!ROLES.has(role)) throw new Error('未知窗格角色')
    if (role === 'main' && task.panes.some((pane) => pane.role === 'main')) {
      throw new Error('任务已有主 Agent 窗格')
    }
    const pane = this.emptyPane(role)
    if (role === 'main') task.panes.unshift(pane)
    else task.panes.push(pane)
    task.updatedAt = this.now()
    this.save()
    return this.snapshot()
  }

  attachWindow(taskId, paneId, windowInfo) {
    const task = this.findTask(taskId)
    const pane = this.findPane(task, paneId)
    const wasDetached = !pane.windowId && Boolean(pane.detachedAt)
    if (!windowInfo || typeof windowInfo.windowId !== 'string') throw new Error('窗口不存在')
    if (pane.windowId === windowInfo.windowId) return this.snapshot()

    // One native window can only live in one pane at a time. Moving it empties
    // its previous slot; the old task keeps that slot for a replacement.
    for (const owner of this.state.tasks) {
      for (const other of owner.panes) {
        if (other.id === pane.id || other.windowId !== windowInfo.windowId) continue
        const hadWindow = !!other.windowId
        const previousPlatformId = other.platformId
        const previousPlatformName = other.platformName
        const previousTitle = other.title
        other.windowId = null
        other.title = ''
        other.platformId = 'unknown'
        other.platformName = ''
        other.sessionId = null
        other.takeoverAt = null
        other.detachedAt = null
        if (hadWindow) {
          owner.updatedAt = this.now()
          this.logEvent(owner, {
            kind: 'agent-disconnected',
            text: (previousPlatformName || previousTitle || '平台窗口') + ' 已移出此窗格。',
            role: other.role,
            paneId: other.id,
            platformId: previousPlatformId,
            platformName: previousPlatformName || undefined,
          })
        }
      }
    }

    pane.windowId = windowInfo.windowId
    pane.title = windowInfo.title || 'Window'
    pane.platformId = windowInfo.platformId || 'unknown'
    pane.platformName = windowInfo.platformName || 'Window'
    pane.sessionId = null
    pane.takeoverAt = null
    pane.detachedAt = null
    task.updatedAt = this.now()
    this.logEvent(task, {
      kind: 'agent-connected',
      text: pane.platformName + ' 作为' + (pane.role === 'main' ? '主 Agent' : '执行者') + (wasDetached ? ' 重新接入：' : ' 接入：') + pane.title,
      role: pane.role,
      paneId: pane.id,
      platformId: pane.platformId,
      platformName: pane.platformName,
    })
    if (pane.role === 'main' && task.status === 'todo') {
      task.status = 'doing'
      this.logEvent(task, { kind: 'task-status', text: '任务状态：待办 → 执行中' })
    }
    this.save()
    return this.snapshot()
  }

  addPane(taskId, windowInfo, role) {
    const task = this.findTask(taskId)
    if (!windowInfo || typeof windowInfo.windowId !== 'string') throw new Error('窗口不存在')
    const existing = task.panes.find((pane) => pane.windowId === windowInfo.windowId)
    if (existing) return this.snapshot()
    const { slot, role: chosenRole } = this.pickSlotForWindow(task, role)
    if (!slot && chosenRole === 'main') throw new Error('任务已有主 Agent 窗格')
    let target = slot
    if (!target) target = this.emptyPane(chosenRole)
    if (!slot) {
      if (chosenRole === 'main') task.panes.unshift(target)
      else task.panes.push(target)
      task.updatedAt = this.now()
    }
    return this.attachWindow(taskId, target.id, windowInfo)
  }

  detachPane(taskId, paneId) {
    const task = this.findTask(taskId)
    const pane = this.findPane(task, paneId)
    if (!pane.windowId) throw new Error('窗格没有已接入的窗口')
    const platformName = pane.platformName || pane.title || '平台窗口'
    pane.windowId = null
    pane.detachedAt = this.now()
    task.updatedAt = this.now()
    this.logEvent(task, {
      kind: 'detached',
      text: platformName + ' 已移出到桌面；窗格、尺寸和工作单保留。',
      role: pane.role,
      paneId: pane.id,
      platformId: pane.platformId,
      platformName: pane.platformName,
    })
    this.save()
    return this.snapshot()
  }

  removePane(taskId, paneId) {
    const task = this.findTask(taskId)
    const pane = this.findPane(task, paneId)
    const hadWindow = !!pane.windowId
    if (hadWindow) {
      this.logEvent(task, {
        kind: 'agent-disconnected',
        text: (pane.platformName || '窗口') + ' 已从窗格移除：' + pane.title,
        role: pane.role,
        paneId: pane.id,
        platformId: pane.platformId,
        platformName: pane.platformName || null,
      })
    }
    task.panes = task.panes.filter((item) => item.id !== paneId)
    if (pane.role === 'main') task.panes.unshift(this.emptyPane('main'))
    task.updatedAt = this.now()
    this.save()
    return this.snapshot()
  }

  markWindowLost(paneId) {
    for (const task of this.state.tasks) {
      const pane = task.panes.find((item) => item.id === paneId)
      if (!pane) continue
      if (!pane.windowId) return this.snapshot()
      this.logEvent(task, {
        kind: 'agent-disconnected',
        text: (pane.platformName || '平台窗口') + ' 窗口已关闭：' + (pane.title || '未命名窗口') + '。任务记录保留，可重新接入。',
        role: pane.role,
        paneId: pane.id,
        platformId: pane.platformId,
        platformName: pane.platformName,
      })
      task.updatedAt = this.now()
      this.save()
      return this.snapshot()
    }
    return this.snapshot()
  }

  createWorkOrder(taskId, input) {
    const task = this.findTask(taskId)
    const title = String(input?.title || '').trim()
    if (!title) throw new Error('工作单标题不能为空')
    let paneId = typeof input?.paneId === 'string' && input.paneId ? input.paneId : null
    if (paneId && !task.panes.some((pane) => pane.id === paneId)) paneId = null
    const order = {
      id: randomUUID(),
      title,
      brief: String(input?.brief || '').trim(),
      acceptance: String(input?.acceptance || '').trim(),
      paneId,
      status: 'queued',
      createdAt: this.now(),
      updatedAt: this.now(),
    }
    task.workOrders.unshift(order)
    this.logEvent(task, {
      kind: 'work-order',
      text: '工作单已登记：' + order.title + (paneId ? '（目标窗格：' + (task.panes.find((pane) => pane.id === paneId)?.title || '未命名窗格') + '）' : '（未指派）'),
      paneId,
    })
    task.updatedAt = this.now()
    this.save()
    return this.snapshot()
  }

  updateWorkOrder(taskId, workOrderId, patch) {
    const task = this.findTask(taskId)
    const order = task.workOrders.find((item) => item.id === workOrderId)
    if (!order) throw new Error('工作单不存在')
    if (patch && typeof patch.title === 'string' && patch.title.trim()) order.title = patch.title.trim()
    if (patch && typeof patch.brief === 'string') order.brief = patch.brief
    if (patch && typeof patch.acceptance === 'string') order.acceptance = patch.acceptance
    if (patch && typeof patch.paneId === 'string') {
      order.paneId = task.panes.some((pane) => pane.id === patch.paneId) ? patch.paneId : null
    } else if (patch && patch.paneId === null) {
      order.paneId = null
    }
    if (patch && WORK_ORDER_STATUSES.has(patch.status) && patch.status !== order.status) {
      const previous = order.status
      order.status = patch.status
      this.logEvent(task, {
        kind: 'work-order',
        text: '工作单「' + order.title + '」状态：' + (WORK_ORDER_LABELS[previous] || previous) + ' → ' + (WORK_ORDER_LABELS[order.status] || order.status),
        paneId: order.paneId,
      })
    }
    order.updatedAt = this.now()
    task.updatedAt = this.now()
    this.save()
    return this.snapshot()
  }

  reorderPanes(taskId, paneIds) {
    const task = this.findTask(taskId)
    const order = Array.isArray(paneIds) ? paneIds : []
    const rank = new Map(order.map((id, index) => [id, index]))
    task.panes = [...task.panes].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9))
    task.updatedAt = this.now()
    this.save()
    return this.snapshot()
  }

  takeOverPane(taskId, paneId, message) {
    const task = this.findTask(taskId)
    const pane = this.findPane(task, paneId)
    pane.takeoverAt = this.now()
    const frozen = []
    for (const order of task.workOrders) {
      if (order.paneId !== pane.id) continue
      if (order.status !== 'active' && order.status !== 'queued' && order.status !== 'blocked') continue
      order.status = 'paused'
      order.updatedAt = this.now()
      frozen.push(order.title)
    }
    this.logEvent(task, {
      kind: 'human-takeover',
      text: String(message || '人工接管该窗格。旧工作单已冻结，需要主 Agent 重新确认。') + (frozen.length ? ' 已冻结：' + frozen.join('、') : ''),
      role: pane.role,
      paneId: pane.id,
      platformId: pane.platformId,
      platformName: pane.platformName,
    })
    this.save()
    return this.snapshot()
  }

  resumePane(taskId, paneId) {
    const task = this.findTask(taskId)
    const pane = this.findPane(task, paneId)
    pane.takeoverAt = null
    let requeued = 0
    for (const order of task.workOrders) {
      if (order.paneId !== pane.id) continue
      if (order.status !== 'paused') continue
      order.status = 'queued'
      order.updatedAt = this.now()
      requeued += 1
    }
    this.logEvent(task, {
      kind: 'human-resume',
      text: '人工接管结束，恢复协同。' + (requeued ? ' ' + requeued + ' 个工作单回到待派发状态。' : ''),
      role: pane.role,
      paneId: pane.id,
      platformId: pane.platformId,
      platformName: pane.platformName,
    })
    this.save()
    return this.snapshot()
  }

  recordEvent(taskId, input) {
    const task = this.findTask(taskId)
    if (!input || typeof input.text !== 'string') throw new Error('事件文本不能为空')
    this.logEvent(task, input)
    this.save()
    return this.snapshot()
  }
}

module.exports = { DesktopTaskStore }
