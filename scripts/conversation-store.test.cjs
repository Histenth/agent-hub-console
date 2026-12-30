'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { ConversationStore } = require('../src/electron/conversation-store.cjs')
const { readConversationEvents } = require('../src/electron/knowledge.cjs')

function makeStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-conversations-'))
  return { root, store: new ConversationStore(path.join(root, 'conversations.json')) }
}

test('creates durable conversations with a project group snapshot and restores them', () => {
  const { root, store } = makeStore()
  try {
    const created = store.create({
      projectId: 'demo-project',
      group: { id: 'g1', name: '默认编组', mainPlatformId: 'dsh', workerPlatformIds: ['workbuddy', 'codex'] },
    })
    assert.equal(created.title, '新对话')
    assert.deepEqual(created.group.workerPlatformIds, ['workbuddy', 'codex'])
    assert.equal(created.messages.length, 0)
    const saved = store.saveMessages(created.id, [
      { id: 'm1', role: 'user', text: '请检查这个函数的边界条件', createdAt: '2026-12-28T10:00:00.000Z' },
      { id: 'm2', role: 'assistant', text: '我先让 Codex 看看。', createdAt: '2026-12-28T10:00:01.000Z' },
    ])
    assert.equal(saved.title, '请检查这个函数的边界条件')
    assert.equal(saved.messageCount, 2)
    store.setMainSessionId(created.id, 'dsh-session-1')
    const reopened = new ConversationStore(path.join(root, 'conversations.json')).get(created.id)
    assert.equal(reopened.mainSessionId, 'dsh-session-1')
    assert.equal(reopened.messages.length, 2)
    assert.equal(reopened.messages[1].role, 'assistant')
    assert.deepEqual(reopened.group.workerPlatformIds, ['workbuddy', 'codex'])
    store.updateModel(created.id, { model: 'dsh-saved', modelLabel: 'DSH Saved' })
    const unbound = store.setMainSessionId(created.id, null)
    assert.equal(unbound.mainSessionId, null)
    assert.deepEqual(unbound.mainModel, { model: 'dsh-saved', modelLabel: 'DSH Saved' })
    assert.equal(new ConversationStore(path.join(root, 'conversations.json')).get(created.id).mainSessionId, null)
    const archived = store.update(created.id, { archived: true })
    assert.ok(archived.archivedAt)
    assert.equal(store.list()[0].archivedAt, archived.archivedAt)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('rejects invalid conversation groups and unsafe worker lists', () => {
  const { root, store } = makeStore()
  try {
    assert.throws(() => store.create({ projectId: 'p', group: { mainPlatformId: 'unknown' } }), /主 Agent/)
    const created = store.create({ projectId: 'p', group: { mainPlatformId: 'dsh', workerPlatformIds: ['dsh', 'workbuddy', 'workbuddy', 'bad'] } })
    assert.deepEqual(created.group.workerPlatformIds, ['workbuddy'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a Codex conversation keeps its DSH worker snapshot through edits and archival', () => {
  const { root, store } = makeStore()
  try {
    const group = { id: 'g1', mainPlatformId: 'codex', workerPlatformIds: ['codex', 'dsh'] }
    const old = store.create({ projectId: 'p', group })
    group.mainPlatformId = 'dsh'
    store.create({ projectId: 'p', group })
    store.update(old.id, { group, archived: true })
    assert.equal(store.get(old.id).group.mainPlatformId, 'codex')
    assert.deepEqual(store.get(old.id).group.workerPlatformIds, ['dsh'])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('changes only the worker list of an existing conversation without changing its main Agent', () => {
  const { root, store } = makeStore()
  try {
    const created = store.create({ projectId: 'p', group: { id: 'g1', name: '默认编组', mainPlatformId: 'dsh', workerPlatformIds: ['codex'] } })
    store.saveMessages(created.id, [{ id: 'm1', role: 'user', text: '保留这段历史' }])
    const updated = store.updateWorkers(created.id, ['workbuddy', 'workbuddy', 'bad', 'codex'])
    assert.equal(updated.id, created.id)
    assert.equal(updated.group.mainPlatformId, 'dsh')
    assert.equal(updated.group.id, 'g1')
    assert.equal(updated.group.name, '默认编组')
    assert.deepEqual(updated.group.workerPlatformIds, ['workbuddy', 'codex'])
    const reopened = new ConversationStore(path.join(root, 'conversations.json')).get(created.id)
    assert.deepEqual(reopened.group.workerPlatformIds, ['workbuddy', 'codex'])
    assert.equal(reopened.messages[0].text, '保留这段历史')
    assert.throws(() => store.updateWorkers(created.id, ['dsh']), /主 Agent 不能同时作为子 Agent/)
    assert.throws(() => store.updateWorkers(created.id, 'codex'), /格式无效/)
    assert.throws(() => store.updateWorkers('missing', []), /找不到会话/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('reads only the requested conversation subagent log, in chronological order', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-conv-events-'))
  try {
    const dir = path.join(root, 'conversations')
    fs.mkdirSync(dir, { recursive: true })
    const line = record => JSON.stringify(record) + '\n'
    fs.writeFileSync(path.join(dir, 'conv-a.jsonl'), line({ at: '2026-12-28T10:00:00.000Z', platformId: 'workbuddy', request: 'one' }) + line({ at: '2026-12-28T10:00:02.000Z', platformId: 'codex', request: 'two' }))
    fs.writeFileSync(path.join(dir, 'conv-b.jsonl'), line({ at: '2026-12-28T10:00:01.000Z', platformId: 'doubao', request: 'other' }))
    const events = readConversationEvents(root, 'conv-a', 50)
    assert.deepEqual(events.map(event => event.request), ['one', 'two'])
    assert.deepEqual(readConversationEvents(root, '../conv-a', 50), [])
    assert.deepEqual(readConversationEvents(root, 'missing', 50), [])
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('persists attachment-only turns and strips renderer-only attachment fields', () => {
  const { root, store } = makeStore()
  try {
    const created = store.create({ projectId: 'p', group: { mainPlatformId: 'dsh', workerPlatformIds: ['codex'] } })
    store.saveMessages(created.id, [
      { id: 'm1', role: 'user', text: '', createdAt: '2026-12-28T10:00:00.000Z', attachments: [{
        id: 'a1', name: '参考图.png', mime: 'image/png', kind: 'image', size: 2011,
        storedName: '5d7e4e21-73e5-4c64-8ff1-0f0e1e12a001.png', path: 'C:/renderer/secret.png', dataBase64: 'AAAA',
      }] },
      { id: 'm2', role: 'assistant', text: '已收到图片。', createdAt: '2026-12-28T10:00:01.000Z' },
      { id: 'm3', role: 'user', text: '', createdAt: '2026-12-28T10:00:02.000Z', attachments: [{ storedName: '../escape.png' }] },
    ])
    const reopened = new ConversationStore(path.join(root, 'conversations.json')).get(created.id)
    assert.equal(reopened.title, '新对话')
    assert.equal(reopened.messageCount, 2)
    assert.equal(reopened.messages[0].text, '')
    assert.deepEqual(reopened.messages[0].attachments, [{
      id: 'a1', name: '参考图.png', mime: 'image/png', kind: 'image', size: 2011,
      storedName: '5d7e4e21-73e5-4c64-8ff1-0f0e1e12a001.png',
    }])
    assert.equal(reopened.messages[1].attachments, undefined)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('persists per-conversation model and reasoning effort overrides', () => {
  const { root, store } = makeStore()
  try {
    const created = store.create({ projectId: 'p', group: { mainPlatformId: 'codex', workerPlatformIds: ['dsh'] } })
    assert.equal(created.mainModel, null)
    const updated = store.updateModel(created.id, {
      model: ' gpt-6.3-astra ', modelLabel: ' GPT-6.3-Astra ', effort: ' ultra ', effortLabel: ' Ultra ', transient: 'ignored',
    })
    assert.deepEqual(updated.mainModel, { model: 'gpt-6.3-astra', modelLabel: 'GPT-6.3-Astra', effort: 'ultra', effortLabel: 'Ultra' })
    assert.deepEqual(store.list()[0].mainModel, updated.mainModel)
    const reopened = new ConversationStore(path.join(root, 'conversations.json')).get(created.id)
    assert.deepEqual(reopened.mainModel, updated.mainModel)
    const partial = store.updateModel(created.id, { model: 'gpt-6.2-sol', modelLabel: 'GPT-6.2-Sol', effort: '', effortLabel: 'ignored' })
    assert.deepEqual(partial.mainModel, { model: 'gpt-6.2-sol', modelLabel: 'GPT-6.2-Sol' })
    assert.equal(store.updateModel(created.id, { model: '', effort: '' }).mainModel, null)
    assert.equal(store.list()[0].mainModel, null)
    assert.throws(() => store.updateModel('missing', { model: 'gpt-6' }), /找不到会话/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('stores per-worker model selections and only exposes them for current workers', () => {
  const { root, store } = makeStore()
  try {
    const created = store.create({ projectId: 'p', group: { mainPlatformId: 'dsh', workerPlatformIds: ['codex', 'workbuddy'] } })
    assert.deepEqual(created.workerModels, {})
    const updated = store.updateWorkerModel(created.id, 'codex', { model: 'gpt-test', modelLabel: 'GPT Test', effort: 'high', effortLabel: 'High' })
    assert.deepEqual(updated.workerModels.codex, { model: 'gpt-test', modelLabel: 'GPT Test', effort: 'high', effortLabel: 'High' })
    assert.throws(() => store.updateWorkerModel(created.id, 'dsh', { model: 'x' }), /不是当前对话的子 Agent/)
    assert.throws(() => store.updateWorkerModel(created.id, 'doubao', { model: 'x' }), /不是当前对话的子 Agent/)
    const reopened = new ConversationStore(path.join(root, 'conversations.json')).get(created.id)
    assert.deepEqual(reopened.workerModels.codex, { model: 'gpt-test', modelLabel: 'GPT Test', effort: 'high', effortLabel: 'High' })
    const cleared = store.updateWorkerModel(created.id, 'codex', {})
    assert.equal(cleared.workerModels.codex, undefined)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('new conversations copy project default model selections through the normal sanitizers', () => {
  const { root, store } = makeStore()
  try {
    const created = store.create({
      projectId: 'p',
      group: { id: 'g1', mainPlatformId: 'codex', workerPlatformIds: ['dsh', 'workbuddy'] },
      mainModel: { model: 'gpt-5.6', modelLabel: 'GPT-5.6', effort: 'high', effortLabel: '高', token: 'drop' },
      workerModels: {
        dsh: { model: 'deepseek-v4', modelLabel: 'DeepSeek V4', effort: 'max', effortLabel: '最大' },
        workbuddy: { model: 'fast' },
        unknown: { model: 'must-not-store' },
      },
    })
    assert.deepEqual(created.mainModel, { model: 'gpt-5.6', modelLabel: 'GPT-5.6', effort: 'high', effortLabel: '高' })
    assert.deepEqual(created.workerModels, {
      dsh: { model: 'deepseek-v4', modelLabel: 'DeepSeek V4', effort: 'max', effortLabel: '最大' },
      workbuddy: { model: 'fast' },
    })
    const reopened = new ConversationStore(path.join(root, 'conversations.json')).get(created.id)
    assert.deepEqual(reopened.mainModel, created.mainModel)
    assert.deepEqual(reopened.workerModels, created.workerModels)
    assert.equal(JSON.stringify(reopened).includes('drop'), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('deleting a conversation removes it and project deletion clears only its siblings', () => {
  const { root, store } = makeStore()
  try {
    const first = store.create({ projectId: 'p1', group: { mainPlatformId: 'codex', workerPlatformIds: ['dsh'] } })
    const second = store.create({ projectId: 'p1', group: { mainPlatformId: 'codex', workerPlatformIds: ['dsh'] } })
    const other = store.create({ projectId: 'p2', group: { mainPlatformId: 'dsh', workerPlatformIds: [] } })
    const removed = store.remove(first.id)
    assert.equal(removed.id, first.id)
    assert.equal(store.get(first.id), null)
    assert.equal(store.get(second.id).projectId, 'p1')
    const siblings = store.removeByProject('p1')
    assert.deepEqual(siblings.map(item => item.id), [second.id])
    assert.equal(store.get(second.id), null)
    assert.equal(store.get(other.id).projectId, 'p2')
    assert.throws(() => store.remove('missing'), /找不到/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
