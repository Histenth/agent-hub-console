'use strict'

// Live, interactive screen-cast of a native platform renderer.
// The source window stays minimized (it is owned by WindowHost); AgentHub
// renders the pixels inside its own page and forwards mouse input through CDP.
// This avoids SetParent/DWM embedding, both of which were rejected by the
// window-embed spike on this host.

const { definition, openPageSession } = require('./platforms.cjs')

const FRAME_INTERVAL_MS = 80
const CURSOR_BINDING = 'agenthubMirrorCursor'
const CURSOR_WATCHER = `
(() => {
  if (typeof window.__agenthubCursorCleanup === 'function') window.__agenthubCursorCleanup()
  let last = ''
  const report = (event) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const cursor = getComputedStyle(target).cursor || 'auto'
    if (cursor === last) return
    last = cursor
    if (typeof window.agenthubMirrorCursor === 'function') window.agenthubMirrorCursor(cursor)
  }
  document.addEventListener('mousemove', report, true)
  document.addEventListener('mouseover', report, true)
  window.__agenthubCursorCleanup = () => {
    document.removeEventListener('mousemove', report, true)
    document.removeEventListener('mouseover', report, true)
  }
})()
`

class PlatformMirrorManager {
  constructor(options = {}) {
    this.send = options.send || (() => {})
    this.sessions = new Map()
  }

  async start(paneId, platformId, preferredTitle = '') {
    if (platformId !== 'workbuddy') {
      return { ok: false, error: '该平台暂未接入嵌入镜像适配器' }
    }
    await this.stop(paneId)
    const platform = definition(platformId)
    if (!platform) return { ok: false, error: '未知平台：' + platformId }
    let session = null
    try {
      session = await openPageSession(platform.port, { preferredTitle })
      const size = await session.evaluate('({ width: window.innerWidth, height: window.innerHeight })')
      const record = {
        paneId,
        platformId,
        port: platform.port,
        session,
        width: Math.max(1, Number(size.width) || 760),
        height: Math.max(1, Number(size.height) || 520),
        lastSentAt: 0,
        lastFrame: null,
        cursor: 'default',
        closed: false,
      }
      session.on('Page.screencastFrame', (event) => this.handleFrame(record, event))
      session.on('Runtime.bindingCalled', (event) => this.handleCursor(record, event))
      try {
        await session.send('Runtime.enable', {}, 5000)
        await session.send('Runtime.addBinding', { name: CURSOR_BINDING }, 5000)
        await session.send('Runtime.evaluate', { expression: CURSOR_WATCHER }, 5000)
      } catch {}
      await session.send('Page.startScreencast', {
        format: 'jpeg',
        quality: 60,
        maxWidth: 900,
        maxHeight: 760,
        everyNthFrame: 1,
      }, 10000)
      this.sessions.set(paneId, record)
      return { ok: true, width: record.width, height: record.height }
    } catch (error) {
      try { session?.close() } catch {}
      return { ok: false, error: error.message || '无法启动平台镜像' }
    }
  }

  handleCursor(record, event) {
    if (record.closed || !event || event.name !== CURSOR_BINDING) return
    const cursor = String(event.payload || '').slice(0, 64) || 'auto'
    if (cursor === record.cursor) return
    record.cursor = cursor
    try {
      this.send('desktop:mirror-cursor', { paneId: record.paneId, cursor })
    } catch {}
  }

  handleFrame(record, event) {
    if (record.closed) return
    try {
      record.session.send('Page.screencastFrameAck', { sessionId: event.sessionId }).catch(() => {})
    } catch {}
    record.lastFrame = event
    const now = Date.now()
    if (now - record.lastSentAt < FRAME_INTERVAL_MS && record.lastSentAt !== 0) return
    record.lastSentAt = now
    try {
      this.send('desktop:mirror-frame', {
        paneId: record.paneId,
        width: record.width,
        height: record.height,
        frameWidth: event.metadata?.deviceWidth || record.width,
        frameHeight: event.metadata?.deviceHeight || record.height,
        dataUrl: 'data:image/jpeg;base64,' + event.data,
      })
    } catch {}
  }

  async input(paneId, input) {
    const record = this.sessions.get(paneId)
    if (!record || !input || typeof input !== 'object') return false
    const type = String(input.type || '')
    const params = {
      x: Number(input.x) || 0,
      y: Number(input.y) || 0,
      modifiers: Number(input.modifiers) || 0,
    }
    if (type === 'mouseWheel') {
      params.type = 'mouseWheel'
      params.deltaX = Number(input.deltaX) || 0
      params.deltaY = Number(input.deltaY) || 0
      params.button = 'none'
      params.buttons = 0
    } else if (type === 'mouseMoved' || type === 'mousePressed' || type === 'mouseReleased') {
      params.type = type
      params.button = input.button || 'left'
      params.buttons = Number(input.buttons) || 0
      params.clickCount = Math.max(1, Number(input.clickCount) || 1)
    } else if (type === 'insertText' && typeof input.text === 'string') {
      try {
        await record.session.send('Input.insertText', { text: input.text }, 5000)
        return true
      } catch {
        return false
      }
    } else if (type === 'keyDown' || type === 'keyUp') {
      const keyCode = Number(input.keyCode) || 0
      const params = {
        type: type === 'keyDown' ? 'rawKeyDown' : 'keyUp',
        modifiers: Number(input.modifiers) || 0,
        key: String(input.key || ''),
        code: String(input.code || ''),
        windowsVirtualKeyCode: keyCode,
        nativeVirtualKeyCode: keyCode,
      }
      try {
        await record.session.send('Input.dispatchKeyEvent', params, 5000)
        return true
      } catch {
        return false
      }
    } else {
      return false
    }
    try {
      await record.session.send('Input.dispatchMouseEvent', params, 5000)
      return true
    } catch {
      return false
    }
  }

  async resize(paneId, width, height) {
    const record = this.sessions.get(paneId)
    const w = Math.round(Number(width))
    const h = Math.round(Number(height))
    if (!record || !Number.isFinite(w) || !Number.isFinite(h) || w < 240 || h < 180) return false
    try {
      await record.session.send('Emulation.setDeviceMetricsOverride', {
        width: w,
        height: h,
        deviceScaleFactor: 1,
        mobile: false,
      }, 5000)
      record.width = w
      record.height = h
      return true
    } catch {
      return false
    }
  }

  async stop(paneId) {
    const record = this.sessions.get(paneId)
    if (!record) return false
    this.sessions.delete(paneId)
    record.closed = true
    try { await record.session.send('Runtime.evaluate', { expression: 'if (typeof window.__agenthubCursorCleanup === "function") window.__agenthubCursorCleanup()' }, 1000) } catch {}
    try { await record.session.send('Runtime.removeBinding', { name: CURSOR_BINDING }, 1000) } catch {}
    try { await record.session.send('Emulation.clearDeviceMetricsOverride', {}, 2000) } catch {}
    try { await record.session.send('Page.stopScreencast', {}, 2000) } catch {}
    try { record.session.close() } catch {}
    return true
  }

  async stopAll() {
    for (const paneId of [...this.sessions.keys()]) await this.stop(paneId)
  }
}

module.exports = { PlatformMirrorManager }
