'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PlatformGoalStore } = require('../src/electron/platform-goal.cjs')
const { createPlatformHostRuntime } = require('../src/electron/platform-host-runtime.cjs')

function fakeLedger() {
  const dispatches = new Map()
  let seq = 0
  return {
    hashText: text => 'hash-' + Buffer.from(String(text)).toString('hex').slice(0, 30),
    buildDedupeKey: input => [input.projectId, input.platformId, input.conversationId, input.taskId || '', input.requestHash].join('|'),
    findLatestByDedupeKey: (_root, key) => [...dispatches.values()].find(item => item.dedupeKey === key) || null,
    findBlockingGate: () => null, assertOrderDispatchTarget: () => null,
    beginDispatch: (_root, record) => { const at = record.at || new Date().toISOString(); const item = { ...record, id: 'dsp-' + (++seq), status: 'pending', createdAt: at, updatedAt: at }; dispatches.set(item.id, item); return item },
    beginDispatchGuarded(_root, record) { return this.beginDispatch(_root, record) },
    markDispatchSent: (_root, id, patch = {}) => { const item = dispatches.get(id); if (item) { item.status = 'sent'; item.updatedAt = patch.at || new Date().toISOString() } return { id } },
    markDispatchRunning: (_root, id, patch = {}) => { const item = dispatches.get(id); if (item && !['delivered', 'failed', 'cancelled'].includes(item.status)) { item.status = 'running'; item.updatedAt = patch.at || new Date().toISOString() } return { id } },
    finishDispatch: (_root, id, patch = {}) => { const item = dispatches.get(id); if (!item) return null; item.status = patch.status; item.terminalSource = patch.terminalSource; item.error = patch.error || null; item.updatedAt = patch.at || new Date().toISOString(); return item },
    snapshot: () => ({ dispatches: [...dispatches.values()] }), _dispatches: dispatches,
  }
}

class RecoverableAdapter {
  constructor(shared, options = {}) {
    this.id = 'recoverable'
    this.shared = shared
    this.restorable = options.restorable !== false
    this.sent = 0
    this.state = null
  }
  async send(input) {
    this.sent += 1
    this.state = { dispatchId: input.dispatchId, nativeSessionId: 'native-recover-1', phase: 'running' }
    return { accepted: true, nativeSessionId: 'native-recover-1', state: 'accepted' }
  }
  async observe() {
    if (this.state.phase === 'final') return { nativeSessionId: 'native-recover-1', state: 'completed', events: [{ type: 'final', nativeEventId: 'final-1', payload: { text: '恢复后收到的最终结果' } }] }
    return { nativeSessionId: 'native-recover-1', state: 'generating', events: [{ type: 'progress', nativeEventId: 'progress-' + this.state.phase, payload: { text: '仍在运行' } }] }
  }
  exportState(dispatchId) { return this.state && this.state.dispatchId === dispatchId ? { ...this.state } : null }
  restore(snapshot) {
    if (!this.restorable || !snapshot.adapterState || snapshot.adapterState.dispatchId !== snapshot.dispatchId) return { supported: false, reason: '没有恢复材料' }
    this.state = { ...snapshot.adapterState }
    return { supported: true, nativeSessionId: this.state.nativeSessionId }
  }
}

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-recovery-'))
  const file = path.join(root, 'state.json')
  const recoveryFile = path.join(root, 'workers.json')
  const store = new PlatformGoalStore({ file })
  const goal = store.createGoal({ objective: '重启恢复', conversationId: 'conv-1', projectId: 'project-1', projectRoot: root, requiredTasks: ['T-1'] })
  const ledger = fakeLedger()
  const shared = {}
  const messages = []
  const conversation = { id: 'conv-1', projectId: 'project-1', projectRoot: root, group: { mainPlatformId: 'dsh', workerPlatformIds: ['recoverable'] } }
  function host(adapter) {
    const freshStore = new PlatformGoalStore({ file })
    const runtimeMessages = []
    const host = createPlatformHostRuntime({
      store: freshStore, adapters: { recoverable: adapter }, ledger, recoveryFile,
      resolveConversation: id => id === 'conv-1' ? conversation : null,
      mainAgent: { async isBusy() { return false }, async send(text, meta) { runtimeMessages.push({ text, meta }); messages.push({ text, meta }); return true } },
      getTaskStatuses: async () => ({ 'T-1': 'doing' }), getOpenUserGates: async () => [], getReadyWorkExists: async () => false, getBudgetAllowed: async () => true,
    })
    return { host, freshStore, runtimeMessages }
  }
  return { root, file, recoveryFile, goal, ledger, shared, messages, host, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('a restarted host reattaches an in-flight adapter without sending again, delivers its final, and prunes recovery', async () => {
  const t = setup()
  try {
    const firstAdapter = new RecoverableAdapter(t.shared)
    const first = t.host(firstAdapter)
    const sent = await first.host.workerSend({ conversationId: 'conv-1', platformId: 'recoverable', text: '长任务', taskId: 'T-1' })
    assert.equal(firstAdapter.sent, 1)
    await first.host.runtime.tick()
    const saved = JSON.parse(fs.readFileSync(t.recoveryFile, 'utf8'))
    assert.equal(saved.version, 1)
    assert.equal(saved.sessions.length, 1)
    assert.equal(saved.sessions[0].dispatchId, sent.dispatchId)
    assert.equal(saved.sessions[0].adapterState.phase, 'running')
    const secondAdapter = new RecoverableAdapter(t.shared)
    const second = t.host(secondAdapter)
    const recovered = second.host.recoverFromDisk()
    assert.equal(recovered.restored, 1)
    assert.equal(recovered.cancelled, 0)
    assert.equal(secondAdapter.sent, 0, 'recovery must never re-send')
    assert.equal(second.host.supervisors[0].session(sent.dispatchId).nativeSessionId, 'native-recover-1')
    secondAdapter.state.phase = 'final'
    await second.host.runtime.tick()
    assert.equal(second.runtimeMessages.length, 1)
    assert.match(second.runtimeMessages[0].text, /恢复后收到的最终结果/)
    assert.equal(t.ledger._dispatches.get(sent.dispatchId).status, 'delivered')
    const after = JSON.parse(fs.readFileSync(t.recoveryFile, 'utf8'))
    assert.equal(after.sessions.length, 0, 'terminal sessions are pruned from recovery')
  } finally { t.cleanup() }
})

test('an unrecoverable restarted worker becomes an explicit cancelled event and a closed ledger receipt, never a silent drop', async () => {
  const t = setup()
  try {
    const firstAdapter = new RecoverableAdapter(t.shared)
    const first = t.host(firstAdapter)
    const sent = await first.host.workerSend({ conversationId: 'conv-1', platformId: 'recoverable', text: '长任务', taskId: 'T-1' })
    await first.host.runtime.tick()
    const unable = new RecoverableAdapter(t.shared, { restorable: false })
    const second = t.host(unable)
    const recovered = second.host.recoverFromDisk()
    assert.equal(recovered.cancelled, 1)
    assert.equal(second.host.supervisors[0].listSessions().length, 0)
    assert.equal(t.ledger._dispatches.get(sent.dispatchId).status, 'cancelled')
    const cancelled = second.freshStore.listEvents({ conversationId: 'conv-1' }).find(event => event.type === 'cancelled')
    assert.equal(cancelled.evidence.source, 'host-restart')
    assert.equal(cancelled.evidence.recoverable, false)
    assert.match(cancelled.payload.message, /未重发/)
    await second.host.runtime.tick()
    assert.equal(second.runtimeMessages.length, 1)
    assert.match(second.runtimeMessages[0].text, /host-restart-unrecoverable/)
  } finally { t.cleanup() }
})

test('a corrupt recovery file is archived, not silently cleared, and the host still starts', () => {
  const t = setup()
  try {
    fs.writeFileSync(t.recoveryFile, '{not-json', 'utf8')
    const result = t.host(new RecoverableAdapter(t.shared)).host.recoverFromDisk()
    assert.match(result.error, /格式无效|JSON/)
    assert.match(result.archive, /workers\.json\.corrupt-/)
    assert.equal(fs.existsSync(t.recoveryFile), false)
    assert.equal(fs.existsSync(result.archive), true)
  } finally { t.cleanup() }
})
