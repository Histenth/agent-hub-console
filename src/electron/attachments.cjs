'use strict'

// Files attached to an AgentHub conversation. They live inside the project so
// DSH and Codex can read them as ordinary workspace files, while the native
// desktop adapters paste the same bytes into WorkBuddy / 豆包.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const ATTACHMENT_DIR = '.agenthub/attachments'
const MAX_FILE_BYTES = 12 * 1024 * 1024
const MAX_TOTAL_BYTES = 40 * 1024 * 1024
const STORED_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,159}$/
const MIME_BY_EXT = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.bmp': 'image/bmp', '.svg': 'image/svg+xml', '.txt': 'text/plain', '.md': 'text/markdown', '.json': 'application/json',
  '.csv': 'text/csv', '.pdf': 'application/pdf', '.doc': 'application/msword', '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel', '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint', '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.zip': 'application/zip', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.mp4': 'video/mp4', '.mov': 'video/quicktime',
}
const EXT_BY_MIME = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'image/bmp': '.bmp', 'image/svg+xml': '.svg',
  'text/plain': '.txt', 'text/markdown': '.md', 'application/json': '.json', 'text/csv': '.csv', 'application/pdf': '.pdf',
  'application/msword': '.doc', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/vnd.ms-powerpoint': '.ppt', 'application/vnd.openxmlformats-officedocument.presentationml.presentation': '.pptx',
  'application/zip': '.zip', 'audio/mpeg': '.mp3', 'audio/wav': '.wav', 'audio/mp4': '.m4a', 'video/mp4': '.mp4', 'video/quicktime': '.mov',
}

function cleanName(value) {
  const base = path.basename(String(value || '').replace(/\\/g, '/')).replace(/[\u0000-\u001f\u007f]/g, '').trim()
  return (base || '附件').slice(0, 180)
}

function mimeFromName(name) { return MIME_BY_EXT[path.extname(String(name || '')).toLowerCase()] || 'application/octet-stream' }
function extensionFor(name, mime) {
  const fromName = path.extname(String(name || '')).toLowerCase()
  if (/^\.[a-z0-9]{1,10}$/.test(fromName)) return fromName
  return EXT_BY_MIME[String(mime || '').toLowerCase()] || '.bin'
}

function attachmentDirectory(projectRoot) {
  if (!projectRoot) throw new Error('没有当前项目，无法保存附件')
  return path.join(String(projectRoot), ...ATTACHMENT_DIR.split('/'))
}

function storeAttachments(projectRoot, inputs) {
  if (!Array.isArray(inputs) || !inputs.length) throw new Error('没有附件')
  const directory = attachmentDirectory(projectRoot)
  fs.mkdirSync(directory, { recursive: true })
  const stored = []
  const createdPaths = []
  let total = 0
  try {
    for (const input of inputs) {
      if (!input || typeof input !== 'object') throw new Error('附件格式无效')
      const name = cleanName(input.name)
      let mime = String(input.mime || '').trim().toLowerCase() || mimeFromName(name)
      if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(mime)) mime = mimeFromName(name)
      const raw = String(input.dataBase64 || '').replace(/^data:[^,]*,/, '')
      if (!raw) throw new Error('附件内容为空：' + name)
      const bytes = Buffer.from(raw, 'base64')
      if (!bytes.length) throw new Error('附件内容为空：' + name)
      if (bytes.length > MAX_FILE_BYTES) throw new Error('单个附件不能超过 ' + Math.round(MAX_FILE_BYTES / 1024 / 1024) + 'MB：' + name)
      total += bytes.length
      if (total > MAX_TOTAL_BYTES) throw new Error('一次发送的附件总量不能超过 ' + Math.round(MAX_TOTAL_BYTES / 1024 / 1024) + 'MB')
      const id = crypto.randomUUID()
      const storedName = id + extensionFor(name, mime)
      if (!STORED_NAME.test(storedName)) throw new Error('无法生成附件文件名')
      const filePath = path.join(directory, storedName)
      fs.writeFileSync(filePath, bytes, { flag: 'wx' })
      createdPaths.push(filePath)
      stored.push({ id, name, mime, kind: mime.startsWith('image/') ? 'image' : 'file', size: bytes.length, storedName })
    }
    return stored
  } catch (error) {
    for (const filePath of createdPaths) { try { fs.rmSync(filePath, { force: true }) } catch {} }
    throw error
  }
}

function resolveAttachmentPath(projectRoot, storedName) {
  const name = String(storedName || '')
  if (!STORED_NAME.test(name)) throw new Error('附件标识无效')
  const filePath = path.join(attachmentDirectory(projectRoot), name)
  let stat = null
  try { stat = fs.statSync(filePath) } catch {}
  if (!stat || !stat.isFile()) throw new Error('找不到附件：' + name)
  return filePath
}

function readAttachment(projectRoot, storedName) {
  return fs.readFileSync(resolveAttachmentPath(projectRoot, storedName))
}

function attachmentDataUrl(projectRoot, storedName) {
  const filePath = resolveAttachmentPath(projectRoot, storedName)
  const mime = mimeFromName(storedName)
  if (!mime.startsWith('image/')) throw new Error('该附件不是图片')
  return 'data:' + mime + ';base64,' + fs.readFileSync(filePath).toString('base64')
}

function promptImage(attachment) {
  return ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(String(attachment && attachment.mime || '').toLowerCase())
}

/** Resolve renderer-supplied metadata to a safe path inside the project's attachment store. */
function resolveAttachmentForAgent(projectRoot, attachment) {
  const storedName = String(attachment && attachment.storedName || '')
  const filePath = resolveAttachmentPath(projectRoot, storedName)
  const stat = fs.statSync(filePath)
  const mime = mimeFromName(storedName)
  return {
    id: String(attachment && attachment.id || storedName),
    name: cleanName(attachment && attachment.name),
    mime,
    kind: mime.startsWith('image/') ? 'image' : 'file',
    size: stat.size,
    storedName,
    path: filePath,
  }
}

module.exports = {
  ATTACHMENT_DIR, MAX_FILE_BYTES, MAX_TOTAL_BYTES,
  attachmentDirectory, storeAttachments, resolveAttachmentPath, readAttachment, attachmentDataUrl, promptImage, resolveAttachmentForAgent,
}
