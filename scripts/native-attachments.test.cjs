'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { attachNativeFiles, matchWorkBuddyReply, findDoubaoUserIndex } = require('../src/electron/platforms.cjs')

test('WorkBuddy reply matching survives a virtualized, same-length timeline', () => {
  const oldAgents = ['agent-reauto', 'agent-single', 'agent-final']
  const messages = [
    { id: 'agent-reauto', role: 'assistant', text: 'WORKBUDDY_REAUTO_OK' },
    { id: 'm-2', role: 'user', text: '请只回复：WORKBUDDY_SINGLE_SESSION_OK' },
    { id: 'agent-single', role: 'assistant', text: 'WORKBUDDY_SINGLE_SESSION_OK' },
    { id: 'm-3', role: 'user', text: '请只回复：WORKBUDDY_FINAL_BINDING_OK' },
    { id: 'agent-final', role: 'assistant', text: 'WORKBUDDY_FINAL_BINDING_OK' },
    { id: 'm-5', role: 'user', text: 'probe-attachment.png\n\n\u200b\u200b\nprobe-attachment.txt\n\n请查看附件' },
    { id: 'agent-new', role: 'assistant', text: 'WORKBUDDY_ATTACHMENT_FIXED_OK' },
  ]
  const reply = matchWorkBuddyReply(messages, '请查看附件', oldAgents)
  assert.equal(reply.id, 'agent-new')
  assert.equal(reply.text, 'WORKBUDDY_ATTACHMENT_FIXED_OK')
})

test('WorkBuddy reply matching ignores duplicate prompts and replies that existed before send', () => {
  const known = ['agent-1', 'agent-2']
  const beforeNewReply = [
    { id: 'u-1', role: 'user', text: '请查看附件' },
    { id: 'agent-1', role: 'assistant', text: '第一次回复' },
    { id: 'u-2', role: 'user', text: '请查看附件' },
    { id: 'agent-2', role: 'assistant', text: '第二次回复' },
  ]
  assert.equal(matchWorkBuddyReply(beforeNewReply, '请查看附件', known), null)
  const afterNewReply = beforeNewReply.concat([
    { id: 'u-3', role: 'user', text: '请查看附件' },
    { id: 'agent-3', role: 'assistant', text: '第三次回复' },
  ])
  assert.equal(matchWorkBuddyReply(afterNewReply, '  请查看附件\n', known).id, 'agent-3')
  assert.equal(matchWorkBuddyReply([{ id: 'u-1', role: 'user', text: '请查看附件' }], '请查看附件', []), null)
  assert.equal(matchWorkBuddyReply(beforeNewReply, '还没有出现的消息', known), null)
  assert.equal(matchWorkBuddyReply(null, '请查看附件', known), null)
})

test('Doubao attachments use trusted drag-and-drop and count individual cards', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-native-attach-'))
  try {
    const image = path.join(dir, 'probe.png')
    const text = path.join(dir, 'probe.txt')
    fs.writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    fs.writeFileSync(text, 'probe')
    const sends = []
    const expressions = []
    let polls = 0
    const session = {
      async evaluate(expression) {
        expressions.push(expression)
        if (expression.includes('const existing')) return { ok: true, existing: 0 }
        if (expression.includes('scrollIntoView')) return { ok: true, x: 321, y: 654 }
        polls += 1
        return { count: polls >= 2 ? 2 : 1, uploading: false }
      },
      async send(method, params) { sends.push([method, params]); return {} },
    }
    const result = await attachNativeFiles(session, 'doubao', [
      { name: 'probe.png', mime: 'image/png', path: image },
      { name: 'probe.txt', mime: 'text/plain', path: text },
    ])
    assert.deepEqual(result, { ok: true, attached: 2 })
    assert.deepEqual(sends.map(item => item[0]), ['Input.dispatchDragEvent', 'Input.dispatchDragEvent', 'Input.dispatchDragEvent'])
    assert.deepEqual(sends.map(item => item[1].type), ['dragEnter', 'dragOver', 'drop'])
    for (const send of sends) {
      assert.equal(send[1].x, 321)
      assert.equal(send[1].y, 654)
      assert.equal(send[1].data.dragOperationsMask, 1)
      assert.deepEqual(send[1].data.files, [path.resolve(image), path.resolve(text)])
    }
    assert.ok(polls >= 2)
    assert.equal(expressions.some(expression => expression.includes('ClipboardEvent')), false)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('Doubao refuses to mix unsent native drafts with a new AgentHub attachment turn', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-native-draft-'))
  try {
    const text = path.join(dir, 'draft.txt')
    fs.writeFileSync(text, 'draft')
    const session = {
      async evaluate() { return { ok: true, existing: 1 } },
      async send() { throw new Error('must not drag into a non-empty composer') },
    }
    await assert.rejects(() => attachNativeFiles(session, 'doubao', [{ name: 'draft.txt', mime: 'text/plain', path: text }]), /输入框里还有未发送的附件/)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('reply matching survives Markdown headings and collapsed blank lines in native user turns', () => {
  const prompt = '# 公开前独立复测邀请 · 本轮身份：豆包\n\n你是本轮独立评审者（豆包）。这是 **独立** 复测。'
  const nativeUser = '公开前独立复测邀请 · 本轮身份：豆包\n你是本轮独立评审者（豆包）。这是 独立 复测。'
  const messages = [
    { role: 'user', text: '旧的提问' },
    { role: 'assistant', text: '旧回复' },
    { role: 'user', text: nativeUser },
    { role: 'assistant', text: '豆包完成报告' },
  ]
  assert.equal(findDoubaoUserIndex(messages, prompt), 2)
  assert.equal(findDoubaoUserIndex(messages, '# 另一条完全不同的 Markdown 标题\n\n正文'), -1)
  const reply = matchWorkBuddyReply([
    { id: 'u-new', role: 'user', text: nativeUser },
    { id: 'a-new', role: 'assistant', text: 'WorkBuddy 完成报告' },
  ], prompt, [])
  assert.equal(reply.id, 'a-new')
})
