'use strict'

const fs = require('node:fs')
const path = require('node:path')
const native = require('./native.cjs')
const { cssToNativeRect, rectMatches } = require('./pane-geometry.cjs')

const PLATFORM_ORDER = { dsh: 0, codex: 1, workbuddy: 2, doubao: 3 }
const PLATFORM_NAMES = { dsh: 'DeepSeek Harness', codex: 'Codex', workbuddy: 'WorkBuddy', doubao: '豆包' }
const NON_APP_PROCESSES = new Set([
  'startmenuexperiencehost', 'searchapp', 'textinputhost', 'nvidia overlay',
  'shellexperiencehost', 'lockapp',
])
const NON_APP_CLASSES = new Set([
  'Progman', 'WorkerW', 'Shell_TrayWnd', 'Shell_SecondaryTrayWnd',
  'Windows.UI.Core.CoreWindow',
])

function identifyPlatform(processName, title) {
  const name = String(processName || '').toLowerCase()
  const t = String(title || '')
  if (name === 'deepseek harness.exe' || (/deepseek\s+harness/i.test(t) && /chrome|msedge/i.test(name))) {
    return { platformId: 'dsh', platformName: PLATFORM_NAMES.dsh }
  }
  if (name === 'chatgpt.exe' || name === 'codex.exe') {
    return { platformId: 'codex', platformName: PLATFORM_NAMES.codex }
  }
  if (name === 'workbuddy-app.exe' || name === 'workbuddy.exe') {
    return { platformId: 'workbuddy', platformName: PLATFORM_NAMES.workbuddy }
  }
  if (name === 'doubao.exe' || name === 'doubao') {
    return { platformId: 'doubao', platformName: PLATFORM_NAMES.doubao }
  }
  const genericName = String(processName || '').replace(/\.exe$/i, '').trim()
  if (!genericName) return null
  return { platformId: 'other', platformName: genericName }
}

function hwndFromElectronWindow(window) {
  const buffer = window.getNativeWindowHandle()
  if (!buffer || buffer.length === 0) throw new Error('Cannot read native window handle')
  const value = buffer.length >= 8 ? buffer.readBigUInt64LE(0) : BigInt(buffer.readUInt32LE(0))
  return '0x' + value.toString(16)
}

function normalizeBox(input) {
  const box = input || {}
  return {
    x: Number(box.x) || 0,
    y: Number(box.y) || 0,
    width: Math.max(1, Math.round(Number(box.width) || 0)),
    height: Math.max(1, Math.round(Number(box.height) || 0)),
  }
}

/**
 * Safe desktop window manager.
 *
 * Platform windows stay top-level: we never call SetParent on them. A foreign
 * window that is reparented gets destroyed if the host process is force-killed
 * (verified in spikes/window-embed), and Electron's DirectComposition surface
 * also paints over native children. Instead, this host moves/resizes the real
 * top-level windows into the task pane rectangles and raises them above our
 * window. If the app crashes, the user's windows and their processes survive.
 */
class WindowHost {
  constructor(options) {
    this.getMainWindow = options.getMainWindow
    this.stateFile = options.stateFile
    this.onWindowsChanged = options.onWindowsChanged || (() => {})
    this.onWindowLost = options.onWindowLost || (() => {})
    this.onError = options.onError || (() => {})
    this.managed = new Map() // paneId -> { paneId, windowId, info, state, bounds }
    this.windowCache = []
    this.hidden = false
    this.topmost = false
    this.clipCss = null
    this.lastFrames = []
  }

  get mainWindow() {
    return this.getMainWindow()
  }

  readPersisted() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
      return Array.isArray(parsed?.records) ? parsed.records : []
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('[window-host] read state failed:', error.message)
      return []
    }
  }

  persist(required = false) {
    try {
      const records = [...this.managed.values()].map((entry) => ({
        paneId: entry.paneId,
        windowId: entry.windowId,
        info: entry.info,
        state: entry.state,
      }))
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true })
      const temp = this.stateFile + '.tmp'
      fs.writeFileSync(temp, JSON.stringify({ records, hidden: this.hidden }, null, 2) + '\n', 'utf8')
      fs.renameSync(temp, this.stateFile)
    } catch (error) {
      console.error('[window-host] persist state failed:', error.message)
      if (required) throw error
    }
  }

  clearPersisted() {
    try {
      fs.rmSync(this.stateFile, { force: true })
    } catch (error) {
      console.error('[window-host] clear state failed:', error.message)
    }
  }

  /**
   * Windows remain alive when the host dies under the safe tiling design, so a
   * crash leaves recoverable placement state. On the next launch we restore
   * their original positions before the renderer manages them again.
   */
  recoverPersisted() {
    const records = this.readPersisted()
    if (records.length === 0) return { restored: 0, missing: 0 }
    let restored = 0
    let missing = 0
    for (const record of records) {
      const state = record.state
      if (!state || !native.isWindowAlive(state.hwnd)) {
        missing += 1
        continue
      }
      try {
        native.setWindowClip(state.hwnd, null)
        const result = native.restoreWindowState(state)
        if (result.restored) restored += 1
        else missing += 1
      } catch (error) {
        missing += 1
        this.onError('恢复上次定位的窗口失败：' + error.message)
      }
    }
    this.clearPersisted()
    return { restored, missing }
  }

  enumerateAll() {
    const all = native.enumerateWindows({
      skipPid: process.pid,
      onError: () => {},
    })
    const windows = []
    for (const item of all) {
      const platform = identifyPlatform(item.processName, item.title)
      if (!platform) continue
      if (!item.title || item.rect.right - item.rect.left < 420 || item.rect.bottom - item.rect.top < 260) continue
      const processKey = String(item.processName || '').replace(/\.exe$/i, '').trim().toLowerCase()
      const exStyle = Number(item.exStyle) || 0
      if (NON_APP_PROCESSES.has(processKey)) continue
      if (NON_APP_CLASSES.has(String(item.className || ''))) continue
      if ((exStyle & 0x00000080) !== 0 || (exStyle & 0x08000000) !== 0) continue // tool / no-activate windows
      windows.push({
        windowId: item.hwnd,
        title: item.title,
        processName: item.processName,
        platformId: platform.platformId,
        platformName: platform.platformName,
        pid: item.pid,
        isMinimized: !!item.iconic,
      })
    }
    windows.sort((a, b) => (PLATFORM_ORDER[a.platformId] ?? 9) - (PLATFORM_ORDER[b.platformId] ?? 9) || a.title.localeCompare(b.title))
    return windows
  }

  availableWindows() {
    // Managed windows stay visible in the dock as real top-level windows so the
    // renderer can mark "already in a task" and never loses track of them.
    // Minimized mirror sources have a tiny (-32000) rect and are filtered by
    // enumerateWindows; retain their cached record while the mirror is active.
    const windows = this.enumerateAll()
    const seen = new Set(windows.map((item) => String(item.windowId).toLowerCase()))
    for (const entry of this.managed.values()) {
      if (!entry.info || seen.has(String(entry.windowId).toLowerCase())) continue
      try {
        if (!native.isWindowAlive(entry.windowId)) continue
      } catch {
        continue
      }
      windows.push({ ...entry.info, windowId: entry.windowId, isMinimized: true })
    }
    windows.sort((a, b) => (PLATFORM_ORDER[a.platformId] ?? 9) - (PLATFORM_ORDER[b.platformId] ?? 9) || a.title.localeCompare(b.title))
    return windows
  }

  enumerate() {
    this.windowCache = this.availableWindows()
    return this.windowCache
  }

  refreshWindows() {
    const windows = this.enumerate()
    this.onWindowsChanged(windows)
    return windows
  }

  emitWindows() {
    try {
      const windows = this.enumerate()
      this.onWindowsChanged(windows)
    } catch (error) {
      this.onError('刷新原平台窗口失败：' + error.message)
    }
  }

  getWindows() {
    return this.windowCache
  }

  findWindow(windowId) {
    let info = this.windowCache.find((item) => item.windowId === windowId)
    if (info) return info
    for (const entry of this.managed.values()) {
      if (entry.windowId === windowId) return entry.info
    }
    info = this.availableWindows().find((item) => item.windowId === windowId)
    if (info) return info
    return null
  }

  screenRectFromCss(frame) {
    const { screen } = require('electron')
    const mainWindow = this.mainWindow
    if (!mainWindow || mainWindow.isDestroyed()) throw new Error('Host window is not ready')
    if (this.clipCss?.viewportWidth > 0 && this.clipCss?.viewportHeight > 0) {
      return cssToNativeRect(frame, { width: this.clipCss.viewportWidth, height: this.clipCss.viewportHeight }, native.getHostWindowInfo(this.hostHwnd()))
    }
    // Compatibility until the updated renderer is rebuilt.
    const box = normalizeBox(frame)
    const content = mainWindow.getContentBounds()
    return screen.dipToScreenRect(mainWindow, {
      x: content.x + box.x,
      y: content.y + box.y,
      width: box.width,
      height: box.height,
    })
  }

  positionVerified(windowId, rect) {
    native.positionTopLevel(windowId, rect, { noZorder: true })
    const actual = native.describeWindow(windowId)?.rect
    if (!rectMatches(actual, rect)) {
      throw new Error("Native window rejected pane bounds: expected " + JSON.stringify(rect) + "; observed " + JSON.stringify(actual))
    }
  }

  relayout() {
    if (!this.hidden && this.lastFrames.length) this.syncPanes(this.lastFrames, this.clipCss)
  }

  rememberSnapshot(entry, rect) {
    entry.bounds = rect
  }

  hostHwnd() {
    return hwndFromElectronWindow(this.mainWindow)
  }

  screenClipRect() {
    if (!this.clipCss) return null
    const rect = this.screenRectFromCss(this.clipCss)
    return {
      left: rect.x,
      top: rect.y,
      right: rect.x + rect.width,
      bottom: rect.y + rect.height,
    }
  }

  applyClips() {
    if (this.hidden) return
    const clip = this.topmost ? this.screenClipRect() : null
    for (const entry of this.managed.values()) {
      if (entry.mirror) continue
      try {
        native.setWindowClip(entry.windowId, clip)
      } catch {
        // A window may have been closed between checks.
      }
    }
  }

  applyTopmost(topmost) {
    this.topmost = !!topmost
    for (const entry of this.managed.values()) {
      if (entry.mirror) continue
      try {
        native.setTopmost(entry.windowId, this.topmost && !this.hidden)
      } catch {
        // A window may have been closed between checks.
      }
    }
    this.applyClips()
  }

  refreshForegroundTopmost() {
    const mainWindow = this.mainWindow
    if (!mainWindow || mainWindow.isDestroyed()) return
    let foreground = null
    let hostHwnd = null
    try {
      foreground = native.getForegroundWindow()
      hostHwnd = this.hostHwnd().toLowerCase()
    } catch {
      return
    }
    const fg = String(foreground || '').toLowerCase()
    const onHost = fg === hostHwnd
    const onManaged = [...this.managed.values()].some((entry) => String(entry.windowId).toLowerCase() === fg)
    this.applyTopmost(onHost || onManaged)
  }

  startForegroundWatch() {
    native.watchForeground(() => this.refreshForegroundTopmost())
    this.refreshForegroundTopmost()
  }

  stopForegroundWatch() {
    try {
      native.stopForegroundWatch()
    } catch {
      // ignore
    }
  }

  manage(paneId, windowId, info, rect) {
    const existing = this.managed.get(paneId)
    if (existing && existing.windowId === windowId) {
      this.rememberSnapshot(existing, rect)
      this.positionVerified(windowId, rect)
      return existing
    }
    if (existing) {
      const result = this.releasePane(paneId, false)
      if (!result.restored && !result.missing) throw new Error("Previous window could not be restored")
    }

    for (const entry of [...this.managed.values()]) {
      if (entry.windowId === windowId) {
        const result = this.releaseEntry(entry)
        if (!result.restored && !result.missing) throw new Error("Previous window could not be restored")
      }
    }

    const state = native.captureWindowState(windowId)
    const entry = {
      paneId,
      windowId,
      info,
      state,
      bounds: rect,
      mirror: false,
    }
    this.managed.set(paneId, entry)
    // Journal the original state before touching the external window.
    try { this.persist(true) } catch (error) {
      this.managed.delete(paneId)
      throw error
    }
    try {
      if (state.iconic || state.zoomed) native.restoreWindow(windowId)
      if (!native.stripResizeFrame(windowId)) throw new Error("Cannot adjust native resize frame")
      this.positionVerified(windowId, rect)
    } catch (error) {
      this.releaseEntry(entry)
      throw error
    }
    if (this.hidden) native.setWindowVisible(windowId, false)
    else if (this.topmost) native.setTopmost(windowId, true)
    if (this.topmost && !this.hidden) this.applyClips()
    return entry
  }

  releaseEntry(entry, broadcast = false) {
    let restored = false
    let missing = false
    if (!native.isWindowAlive(entry.windowId)) {
      missing = true
    } else {
      try {
        native.setWindowClip(entry.windowId, null)
        native.setTopmost(entry.windowId, false)
        const result = native.restoreWindowState(entry.state)
        restored = !!result.restored
        missing = !restored && !native.isWindowAlive(entry.windowId)
      } catch (error) {
        this.onError('还原原平台窗口失败：' + error.message)
      }
    }
    // Do not forget the recovery record if a live window could not be restored.
    if (restored || missing) {
      this.managed.delete(entry.paneId)
      this.persist()
    }
    if (broadcast) this.emitWindows()
    return { restored, missing }
  }

  releasePane(paneId, broadcast = true) {
    const entry = this.managed.get(paneId)
    if (!entry) return { restored: false, missing: false }
    return this.releaseEntry(entry, broadcast)
  }

  detachPane(paneId, broadcast = true) {
    this.lastFrames = this.lastFrames.filter(frame => frame.paneId !== paneId)
    return this.releasePane(paneId, broadcast)
  }

  releaseAll(broadcast = false) {
    let failed = 0
    for (const entry of [...this.managed.values()]) {
      const result = this.releaseEntry(entry, false)
      if (!result.restored && !result.missing) failed += 1
    }
    if (broadcast) this.emitWindows()
    return { failed }
  }

  detachAll(broadcast = false) {
    this.lastFrames = []
    return this.releaseAll(broadcast)
  }

  forgetPane(paneId) {
    const entry = this.managed.get(paneId)
    if (!entry) return
    this.managed.delete(paneId)
    this.persist()
  }

  /**
   * Reconciles the active task's pane frames. Top-level windows are moved into
   * place; windows no longer in the active task are returned to their original
   * desktop positions. Nothing is reparented or hidden unless the renderer is
   * in a drag/modal transient.
   */
  syncPanes(frames, clip) {
    const mainWindow = this.mainWindow
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (arguments.length > 1) this.clipCss = clip || null
    const list = Array.isArray(frames) ? frames : []
    this.lastFrames = list
    const seenPanes = new Set()
    const seenWindows = new Set()
    const errors = []
    let membershipChanged = false

    for (const frame of list) {
      if (!frame || typeof frame.paneId !== 'string' || typeof frame.windowId !== 'string') continue
      if (seenPanes.has(frame.paneId) || seenWindows.has(frame.windowId)) continue
      seenPanes.add(frame.paneId)
      seenWindows.add(frame.windowId)
      if (!native.isWindowAlive(frame.windowId)) {
        const lost = this.managed.get(frame.paneId)
        if (lost) {
          try {
            this.onWindowLost({
              paneId: lost.paneId,
              windowId: lost.windowId,
              info: lost.info,
            })
          } catch (error) {
            this.onError('记录窗口断开失败：' + error.message)
          }
          this.forgetPane(frame.paneId)
          membershipChanged = true
        }
        errors.push('窗口已关闭，无法定位：' + frame.windowId)
        continue
      }
      try {
        const mirror = Boolean(frame.mirrored)
        const existing = this.managed.get(frame.paneId)
        if (existing && existing.windowId === frame.windowId) {
          const rect = this.screenRectFromCss(frame)
          this.rememberSnapshot(existing, rect)
          if (mirror) {
            if (!existing.mirror) {
              existing.mirror = true
              try {
                native.setWindowClip(frame.windowId, null)
                native.setTopmost(frame.windowId, false)
                if (!native.minimizeWindow(frame.windowId)) throw new Error('minimize failed')
              } catch (error) {
                existing.mirror = false
                this.onError('无法嵌入平台窗口：' + error.message)
              }
            }
            continue
          }
          if (existing.mirror) {
            existing.mirror = false
            try { native.restoreWindow(frame.windowId) } catch (error) {
              this.onError('无法恢复平台窗口：' + error.message)
            }
          }
          this.positionVerified(frame.windowId, rect)
          continue
        }
        const info = this.findWindow(frame.windowId)
        if (!info) throw new Error('窗口不在可见的平台窗口列表中')
        const rect = this.screenRectFromCss(frame)
        const entry = this.manage(frame.paneId, frame.windowId, info, rect)
        if (mirror) {
          entry.mirror = true
          try {
            native.setWindowClip(frame.windowId, null)
            native.setTopmost(frame.windowId, false)
            if (!native.minimizeWindow(frame.windowId)) throw new Error('minimize failed')
          } catch (error) {
            entry.mirror = false
            this.onError('无法嵌入平台窗口：' + error.message)
          }
        }
        membershipChanged = true
      } catch (error) {
        const failed = this.managed.get(frame.paneId)
        if (failed && failed.windowId === frame.windowId) this.releaseEntry(failed)
        errors.push('定位窗口失败：' + error.message)
      }
    }

    for (const paneId of [...this.managed.keys()]) {
      if (!seenPanes.has(paneId)) {
        this.releasePane(paneId, false)
        membershipChanged = true
      }
    }

    if (errors.length > 0) this.onError(errors[0])
    this.refreshForegroundTopmost()
    this.applyClips()
    if (membershipChanged) this.emitWindows()
  }

  setHidden(hidden) {
    this.hidden = !!hidden
    for (const entry of this.managed.values()) {
      if (entry.mirror) continue
      native.setWindowVisible(entry.windowId, !this.hidden)
    }
    if (this.hidden) {
      this.applyTopmost(false)
    } else {
      this.refreshForegroundTopmost()
      this.applyClips()
    }
  }

  getDebugState() {
    return {
      hidden: this.hidden,
      clipCss: this.clipCss,
      managed: [...this.managed.values()].map((entry) => ({
        paneId: entry.paneId,
        windowId: entry.windowId,
        title: entry.info?.title,
        bounds: entry.bounds,
      })),
    }
  }
}

module.exports = {
  WindowHost,
  identifyPlatform,
  PLATFORM_NAMES,
}
