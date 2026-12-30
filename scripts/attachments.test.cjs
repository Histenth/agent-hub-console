'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  ATTACHMENT_DIR, MAX_FILE_BYTES, storeAttachments, resolveAttachmentPath,
  readAttachment, attachmentDataUrl, promptImage, resolveAttachmentForAgent,
} = require('../src/electron/attachments.cjs')

function makeProject() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-attachments-'))
}

test('stores project-scoped attachments and resolves them from renderer metadata', () => {
  const root = makeProject()
  try {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
    const stored = storeAttachments(root, [
      { name: '../../蓝图 一版.png', mime: 'image/png', dataBase64: png.toString('base64') },
      { name: '说明.txt', dataBase64: Buffer.from('读取附件').toString('base64'), path: 'C:/renderer-only/evil.txt' },
    ])
    assert.equal(stored.length, 2)
    assert.equal(stored[0].name, '蓝图 一版.png')
    assert.equal(stored[0].kind, 'image')
    assert.equal(stored[0].mime, 'image/png')
    assert.equal(stored[0].size, png.length)
    assert.match(stored[0].storedName, /^[0-9a-f-]{36}\.png$/)
    assert.equal(stored[1].kind, 'file')
    assert.equal(stored[1].mime, 'text/plain')
    assert.equal(stored[1].path, undefined)
    const directory = path.join(root, ...ATTACHMENT_DIR.split('/'))
    assert.equal(path.dirname(resolveAttachmentPath(root, stored[0].storedName)), directory)
    assert.deepEqual(readAttachment(root, stored[0].storedName), png)
    assert.equal(fs.existsSync(path.join(root, '..', '蓝图 一版.png')), false)
    assert.match(attachmentDataUrl(root, stored[0].storedName), /^data:image\/png;base64,/)
    assert.throws(() => attachmentDataUrl(root, stored[1].storedName), /不是图片/)
    const resolved = resolveAttachmentForAgent(root, { id: 'client-id', name: '../隐藏/说明.txt', storedName: stored[1].storedName })
    assert.equal(resolved.id, 'client-id')
    assert.equal(resolved.name, '说明.txt')
    assert.equal(resolved.mime, 'text/plain')
    assert.equal(resolved.size, Buffer.byteLength('读取附件'))
    assert.equal(resolved.path, resolveAttachmentPath(root, stored[1].storedName))
    assert.equal(promptImage(resolved), false)
    assert.equal(promptImage(stored[0]), true)
    assert.equal(promptImage({ mime: 'image/svg+xml' }), false)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('rejects unsafe or missing attachment identifiers', () => {
  const root = makeProject()
  try {
    assert.throws(() => resolveAttachmentPath(root, '../secret.png'), /附件标识无效/)
    assert.throws(() => resolveAttachmentPath(root, 'nested/file.png'), /附件标识无效/)
    assert.throws(() => resolveAttachmentPath(root, '..\\secret.png'), /附件标识无效/)
    assert.throws(() => resolveAttachmentPath(root, '.hidden.png'), /附件标识无效/)
    assert.throws(() => resolveAttachmentPath(root, 'missing.png'), /找不到附件/)
    assert.throws(() => storeAttachments(root, []), /没有附件/)
    assert.throws(() => storeAttachments(root, [{ name: 'empty.txt', dataBase64: '' }]), /内容为空/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('attachment size limits reject a turn atomically', () => {
  const root = makeProject()
  try {
    const single = Buffer.alloc(MAX_FILE_BYTES + 1, 1).toString('base64')
    assert.throws(() => storeAttachments(root, [{ name: 'too-big.bin', dataBase64: single }]), /单个附件不能超过 12MB/)
    const directory = path.join(root, ...ATTACHMENT_DIR.split('/'))
    assert.equal(fs.readdirSync(directory).length, 0)
    const elevenMb = Buffer.alloc(11 * 1024 * 1024, 2).toString('base64')
    const bulk = Array.from({ length: 4 }, (_, index) => ({ name: 'part-' + index + '.bin', dataBase64: elevenMb }))
    assert.throws(() => storeAttachments(root, bulk), /一次发送的附件总量不能超过 40MB/)
    assert.equal(fs.readdirSync(directory).length, 0)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
