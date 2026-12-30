'use strict'

// Append-only orchestration ledger. It deliberately stores no credentials and
// only short excerpts of prompts/replies. Every dispatch is written before the
// platform adapter is called, so a crash or restart leaves a recoverable
// pending/uncertain record instead of pretending that nothing was sent.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { assertTempProjectStorageIsolation } = require('./qa-isolation.cjs')

const LEDGER_RELATIVE = path.join('.agenthub', 'orchestration', 'dispatches.jsonl')
const DISPATCH_STATUSES = new Set(['pending', 'sent', 'running', 'delivered', 'failed', 'uncertain', 'timedOut', 'cancelled'])
const OPEN_GATE_STATUSES = new Set(['open'])
const PROTECTED_GATE_KINDS = new Set(['freeze', 'human-takeover', 'human-resume'])
const EXCERPT_LIMIT = 600

// Orchestration state is trusted local state. When the Electron app passes a
// protected root, keep the append-only ledger out of the project workspace so a
// workspace-write agent cannot forge user confirmations by editing project files.
// Initialization is fail-closed: a failed/invalid migration throws instead of
// silently presenting an empty ledger. The old project file is archived and
// removed after the protected copy is established so a later path change cannot
// re-import stale, forgeable project data.
const LEDGER_MARKER_FILE = 'ledger-state.json'
const LEDGER_INITIALIZE_LOCK = '.initialize.lock'
const initializedLedgers = new Map()
const legacyCleanupAttempted = new Set()

function canonicalProjectRoot(projectRoot) {
  const resolved = path.resolve(projectRoot)
  try { return fs.realpathSync.native(resolved) } catch (error) {
    if (process.env.AGENTHUB_ORCHESTRATION_DIR) throw new Error('无法解析项目真实路径，拒绝使用编排账本：' + (error && error.message ? error.message : String(error)))
    return resolved
  }
}

function protectedLedgerKey(root) {
  const normalized = process.platform === 'win32' ? root.toLowerCase() : root
  return crypto.createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 24)
}

// A same-volume move/rename keeps the directory's volume, file index and
// creation time. This is trusted OS metadata (unlike PROJECT.md) and lets a
// moved project find its existing protected ledger without re-importing project
// files. It is deliberately hashed before being stored in the marker.
function projectDirectoryIdentity(root) {
  try {
    const stat = fs.statSync(root, { bigint: true })
    if (!stat.isDirectory() || stat.ino === 0n) return null
    const born = stat.birthtimeNs !== undefined ? String(stat.birthtimeNs) : String(Math.trunc(Number(stat.birthtimeMs || 0)))
    return crypto.createHash('sha256').update('dir:' + String(stat.dev) + ':' + String(stat.ino) + ':' + born, 'utf8').digest('hex').slice(0, 32)
  } catch { return null }
}

function stableLedgerKey(identity) {
  return crypto.createHash('sha256').update('identity:' + identity, 'utf8').digest('hex').slice(0, 24)
}

function projectLedgerKey(root) {
  const identity = projectDirectoryIdentity(root)
  return identity ? stableLedgerKey(identity) : protectedLedgerKey(root)
}

function legacyPathLedgerState(root, protectedRoot, pathKey, directoryIdentity) {
  const base = path.resolve(protectedRoot)
  const markerFile = path.join(base, pathKey, LEDGER_MARKER_FILE)
  const targetFile = path.join(base, pathKey, 'dispatches.jsonl')
  const markerExists = fs.existsSync(markerFile)
  const targetExists = fs.existsSync(targetFile)
  if (!markerExists && !targetExists) return { status: 'none' }
  if (!markerExists || !targetExists) return { status: 'invalid', reason: markerExists ? '旧路径账本文件缺失' : '旧路径账本状态文件缺失', markerFile }
  let marker
  try { marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')) } catch { return { status: 'invalid', reason: '旧路径账本状态文件损坏', markerFile } }
  if (!marker || marker.version !== 1 || marker.projectKey !== pathKey || typeof marker.projectRoot !== 'string') return { status: 'invalid', reason: '旧路径账本状态文件不完整', markerFile }
  if (marker.directoryIdentity !== undefined) {
    if (typeof marker.directoryIdentity !== 'string') return { status: 'invalid', reason: '旧路径账本状态文件不完整', markerFile }
    if (marker.directoryIdentity === directoryIdentity) return { status: 'ours', markerFile, marker }
    return { status: 'foreign', markerFile }
  }
  if (marker.projectRoot !== root) return { status: 'foreign', markerFile }
  // An old marker only proves a path, not a directory. createdAt is immutable
  // even when old versions atomically rewrite the marker file on high-water
  // updates, so compare it with the directory birth time. A later directory at
  // a reused path, unavailable times or ambiguous same-millisecond ordering
  // must not inherit the old ledger.
  let dirBirthNs
  try { dirBirthNs = fs.statSync(root, { bigint: true }).birthtimeNs } catch { return { status: 'invalid', reason: '无法读取项目目录的创建时间', markerFile } }
  if (dirBirthNs === 0n) return { status: 'invalid', reason: '文件系统无法提供可比较的目录创建时间', markerFile }
  const createdAt = Date.parse(marker.createdAt || '')
  if (!Number.isFinite(createdAt)) return { status: 'invalid', reason: '旧路径账本状态文件缺少可比较的创建时间', markerFile }
  const dirBirthMs = Number(dirBirthNs / 1_000_000n)
  if (dirBirthMs < createdAt) return { status: 'ours', markerFile, marker }
  if (dirBirthMs > createdAt) return { status: 'foreign', markerFile }
  return { status: 'invalid', reason: '项目目录与旧账本状态文件创建时间无法可靠排序', markerFile }
}

function legacyStateError(state) {
  return '旧路径受保护编排账本异常，拒绝自动迁移或新建空账本：' + (state.reason || '状态不可用') + '：' + state.markerFile
}

function ledgerHasEvents(buffer, file) {
  inspectLedgerBuffer(buffer, file)
  for (const line of buffer.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (event && typeof event.type === 'string') return true
    } catch {}
  }
  return false
}

function findIdentityLedgerSnapshotsWithEvents(protectedRoot, directoryIdentity, stableKey) {
  const base = path.resolve(protectedRoot)
  let entries
  try { entries = fs.readdirSync(base, { withFileTypes: true }) } catch (error) { throw new Error('无法扫描账本快照：' + (error && error.message ? error.message : String(error))) }
  const matches = []
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === stableKey || entry.name.startsWith('.')) continue
    const directory = path.join(base, entry.name)
    const markerFile = path.join(directory, LEDGER_MARKER_FILE)
    const target = path.join(directory, 'dispatches.jsonl')
    let marker = null
    try { marker = JSON.parse(fs.readFileSync(markerFile, 'utf8')) } catch {}
    if (marker) {
      if (marker.version !== 1 || marker.projectKey !== entry.name || marker.directoryIdentity !== directoryIdentity) continue
      let buffer
      try { buffer = fs.readFileSync(target) } catch { matches.push(entry.name + '（target 不可读）'); continue }
      let hasEvents = false
      try { hasEvents = ledgerHasEvents(buffer, target) } catch { hasEvents = true }
      if (hasEvents) matches.push(entry.name)
      continue
    }
    // A missing/corrupt marker cannot prove that this directory belongs to
    // another project. If it still contains ledger events, refuse automatic
    // recovery rather than silently discarding them.
    let buffer
    try { buffer = fs.readFileSync(target) } catch { continue }
    let hasEvents = false
    try { hasEvents = ledgerHasEvents(buffer, target) } catch { hasEvents = true }
    if (hasEvents) matches.push(entry.name + '（marker 不可读）')
  }
  return matches
}

// A stable target exists but its marker is missing. If the target is
// semantically empty (no valid event, including whitespace-only content) and an
// untrusted project ledger or a non-empty snapshot for this directory exists,
// recovery is ambiguous; do not import project files and do not silently pick an
// empty state. Snapshots are searched by directory identity, so a snapshot under
// the old path key after a same-volume move is still detected.
function stableTargetRecoveryIssue(root, protectedRoot, pathKey, stableTarget, directoryIdentity) {
  let stat
  try { stat = fs.statSync(stableTarget) } catch (error) { return '无法检查稳定账本 target：' + (error && error.message ? error.message : String(error)) }
  if (!stat.isFile()) return '稳定账本 target 不是文件'
  let buffer
  try { buffer = fs.readFileSync(stableTarget) } catch (error) { return '无法读取稳定账本 target：' + (error && error.message ? error.message : String(error)) }
  let hasEvents
  try { hasEvents = ledgerHasEvents(buffer, stableTarget) } catch (error) { return '稳定账本 target 内容损坏：' + (error && error.message ? error.message : String(error)) }
  if (hasEvents) return null
  const base = path.resolve(protectedRoot)
  const legacy = path.join(root, LEDGER_RELATIVE)
  try {
    if (fs.existsSync(legacy) && fs.statSync(legacy).isFile() && fs.statSync(legacy).size > 0) return '项目内存在非空旧账本'
  } catch { return '无法检查项目旧账本' }
  const old = legacyPathLedgerState(root, base, pathKey, directoryIdentity)
  if (old.status === 'invalid') return '旧路径账本状态异常：' + (old.reason || '状态不可用')
  if (old.status === 'ours') {
    try {
      const oldTarget = path.join(base, pathKey, 'dispatches.jsonl')
      if (ledgerHasEvents(fs.readFileSync(oldTarget), oldTarget)) return '旧路径 key 快照包含账本事件'
    } catch (error) { return '无法检查旧路径 key 快照：' + (error && error.message ? error.message : String(error)) }
  }
  let snapshots
  try { snapshots = findIdentityLedgerSnapshotsWithEvents(base, directoryIdentity, stableLedgerKey(directoryIdentity)) } catch (error) { return error && error.message ? error.message : String(error) }
  if (snapshots.length) return '存在同一目录身份的非空账本快照：' + snapshots.join(', ')
  return null
}

// One-time migration from a pre-directory-identity ledger (path hash key). It
// runs during Electron startup, before windows and MCP servers exist. The new
// stable ledger is copied into place atomically; the old path-key directory is
// left untouched as a migration snapshot. A regular resolve that still finds
// only the old-key ledger fails closed instead of silently importing project
// files or creating an empty ledger, so a missed startup migration is visible.
function migratePathLedger(root, protectedRoot, pathKey, stableKey, directoryIdentity) {
  const base = path.resolve(protectedRoot)
  const pathDir = path.join(base, pathKey)
  const pathTarget = path.join(pathDir, 'dispatches.jsonl')
  const pathMarker = path.join(pathDir, LEDGER_MARKER_FILE)
  const stableDir = path.join(base, stableKey)
  const stableTarget = path.join(stableDir, 'dispatches.jsonl')
  const stableMarker = path.join(stableDir, LEDGER_MARKER_FILE)
  if (fs.existsSync(stableMarker)) return stableTarget
  if (fs.existsSync(stableTarget)) return null
  const initial = legacyPathLedgerState(root, base, pathKey, directoryIdentity)
  if (initial.status === 'invalid') throw new Error(legacyStateError(initial))
  if (initial.status !== 'ours') return null
  return withLedgerInitializationLock(path.join(base, '.migrations'), () => {
    if (fs.existsSync(stableMarker)) return stableTarget
    if (fs.existsSync(stableTarget)) return null
    return withLedgerAppendLock(pathTarget, () => {
      const current = legacyPathLedgerState(root, base, pathKey, directoryIdentity)
      if (current.status === 'invalid') throw new Error(legacyStateError(current))
      if (current.status !== 'ours') return null
      verifyInitializedLedger(root, pathTarget, pathKey, directoryIdentity)
      // A stable directory without marker/target can still hold audit archives.
      // Never recursively delete it during migration; that would erase the only
      // remaining record of previously archived project ledgers.
      if (fs.existsSync(stableDir)) {
        let remaining
        try { remaining = fs.readdirSync(stableDir) } catch (error) { throw new Error('无法检查稳定账本目录：' + (error && error.message ? error.message : String(error))) }
        if (remaining.length > 0) {
          throw new Error('稳定账本目录缺少状态文件与 dispatches.jsonl，但仍包含：' + remaining.join(', ') + '；拒绝自动迁移覆盖，请从备份人工恢复：' + stableDir)
        }
      }
      const tempDir = path.join(base, '.migrate-' + stableKey + '-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'))
      fs.mkdirSync(tempDir, { recursive: true })
      try {
        fs.copyFileSync(pathTarget, path.join(tempDir, 'dispatches.jsonl'))
        const marker = JSON.parse(fs.readFileSync(pathMarker, 'utf8'))
        marker.projectKey = stableKey
        marker.projectRoot = root
        marker.directoryIdentity = directoryIdentity
        fs.writeFileSync(path.join(tempDir, LEDGER_MARKER_FILE), JSON.stringify(marker, null, 2) + '\n', 'utf8')
        const archive = path.join(pathDir, 'archive')
        if (fs.existsSync(archive)) fs.cpSync(archive, path.join(tempDir, 'archive'), { recursive: true })
        if (fs.existsSync(stableTarget)) { try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}; return null }
        if (fs.existsSync(stableDir)) fs.rmSync(stableDir, { recursive: true, force: true })
        fs.renameSync(tempDir, stableDir)
      } finally {
        try { if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}
      }
      verifyInitializedLedger(root, stableTarget, stableKey, directoryIdentity)
      return stableTarget
    })
  })
}


function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

// Return the canonical (newline-terminated) prefix of a ledger. A crash may
// leave one unterminated final line; it is not treated as data and is stripped
// before the next append. Malformed complete lines are never tolerated.
function inspectLedgerBuffer(buffer, file) {
  const text = buffer.toString('utf8')
  let tornBytes = 0
  if (text) {
    const lines = text.split(/\r?\n/)
    const terminated = /\r?\n$/.test(text)
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index]
      if (!line.trim()) continue
      try {
        const event = JSON.parse(line)
        if (!event || typeof event.type !== 'string') throw new Error('event without type')
      } catch {
        if (index === lines.length - 1 && !terminated) {
          const newline = buffer.lastIndexOf(0x0a)
          tornBytes = buffer.length - (newline + 1)
          break
        }
        throw new Error('编排账本内容损坏，拒绝继续使用：' + file)
      }
    }
  }
  const validBytes = buffer.length - tornBytes
  return {
    bytes: validBytes,
    validBytes,
    sha256: sha256Buffer(buffer.subarray(0, validBytes)),
    rawBytes: buffer.length,
    tornBytes,
  }
}

function validateLedgerBuffer(buffer, file) {
  return inspectLedgerBuffer(buffer, file)
}

function readLedgerBuffer(file, label = '编排账本') {
  try { return fs.readFileSync(file) } catch (error) {
    throw new Error('无法读取' + label + '：' + (error && error.message ? error.message : String(error)))
  }
}

function validateLedgerFile(file) {
  return validateLedgerBuffer(readLedgerBuffer(file), file)
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', 'utf8')
  try { fs.renameSync(temp, file) } catch (error) { try { fs.rmSync(temp, { force: true }) } catch {}; throw error }
}

function withLedgerInitializationLock(directory, work) {
  fs.mkdirSync(directory, { recursive: true })
  const lockFile = path.join(directory, LEDGER_INITIALIZE_LOCK)
  const started = Date.now()
  let fd = null
  while (fd === null) {
    try { fd = fs.openSync(lockFile, 'wx') } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 30000) { fs.rmSync(lockFile, { force: true }); continue } } catch {}
      if (Date.now() - started > 10000) throw new Error('编排账本初始化正被另一个操作占用，请稍后重试')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    try { fs.writeFileSync(fd, String(process.pid)) } catch {}
    return work()
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.rmSync(lockFile, { force: true }) } catch {}
  }
}

function withLedgerAppendLock(file, work) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const lockFile = file + '.append.lock'
  const started = Date.now()
  let fd = null
  while (fd === null) {
    try { fd = fs.openSync(lockFile, 'wx') } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      try { if (Date.now() - fs.statSync(lockFile).mtimeMs > 30000) { fs.rmSync(lockFile, { force: true }); continue } } catch {}
      if (Date.now() - started > 10000) throw new Error('编排账本写入正被另一个操作占用，请稍后重试')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    try { fs.writeFileSync(fd, String(process.pid)) } catch {}
    return work()
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.rmSync(lockFile, { force: true }) } catch {}
  }
}

function archiveLegacyLedger(legacy, directory) {
  if (!fs.existsSync(legacy)) return null
  let stat
  try { stat = fs.statSync(legacy) } catch (error) { throw new Error('无法检查旧编排账本：' + (error && error.message ? error.message : String(error))) }
  if (!stat.isFile()) return null
  const source = readLedgerBuffer(legacy, '旧编排账本')
  validateLedgerBuffer(source, legacy)
  const archiveDir = path.join(directory, 'archive')
  fs.mkdirSync(archiveDir, { recursive: true })
  const name = 'legacy-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + crypto.randomBytes(3).toString('hex') + '.jsonl'
  const destination = path.join(archiveDir, name)
  fs.copyFileSync(legacy, destination)
  const copied = readLedgerBuffer(destination, '旧编排账本归档')
  validateLedgerBuffer(copied, destination)
  if (copied.length !== source.length || sha256Buffer(copied) !== sha256Buffer(source)) {
    try { fs.rmSync(destination, { force: true }) } catch {}
    throw new Error('旧编排账本归档校验失败：' + destination)
  }
  fs.rmSync(legacy, { force: true })
  return { file: path.join('archive', name), bytes: copied.length, sha256: sha256Buffer(copied) }
}

function readLedgerMarker(markerFile, key, root, directoryIdentity = null) {
  let raw
  try { raw = fs.readFileSync(markerFile, 'utf8') } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error('受保护编排账本状态文件缺失：' + markerFile)
    throw new Error('无法读取受保护编排账本状态文件：' + (error && error.message ? error.message : String(error)))
  }
  let marker
  try { marker = JSON.parse(raw) } catch { throw new Error('受保护编排账本状态文件损坏：' + markerFile) }
  if (!marker || marker.version !== 1) throw new Error('不接受的保护账本状态版本')
  if (marker.projectKey !== key) throw new Error('受保护编排账本与当前项目不匹配')
  if (marker.directoryIdentity !== undefined) {
    if (typeof marker.directoryIdentity !== 'string') throw new Error('受保护编排账本状态文件不完整：' + markerFile)
    if (!directoryIdentity) throw new Error('无法读取当前项目目录身份，拒绝使用受保护编排账本：' + markerFile)
    if (marker.directoryIdentity !== directoryIdentity) throw new Error('受保护编排账本与当前项目目录身份不匹配：' + markerFile)
  }
  if (marker.projectRoot !== root) {
    // A same-volume move changes the path but not the directory identity. Only
    // an identity match may rebind projectRoot; otherwise this is a different
    // directory at a reused path and must not inherit the old ledger.
    if (!marker.directoryIdentity || marker.directoryIdentity !== directoryIdentity) throw new Error('受保护编排账本与当前项目不匹配')
  }
  if (!Number.isFinite(marker.initialBytes) || marker.initialBytes < 0 || typeof marker.initialSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(marker.initialSha256)) throw new Error('受保护编排账本状态文件不完整：' + markerFile)
  const hasExpected = marker.expectedBytes !== undefined || marker.expectedSha256 !== undefined
  if (hasExpected) {
    if (!Number.isFinite(marker.expectedBytes) || marker.expectedBytes < marker.initialBytes || typeof marker.expectedSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(marker.expectedSha256)) throw new Error('受保护编排账本状态文件不完整：' + markerFile)
    if (marker.expectedBytes === marker.initialBytes && marker.expectedSha256 !== marker.initialSha256) throw new Error('受保护编排账本状态文件不完整：' + markerFile)
    return { marker, hadExpected: true }
  }
  // Upgrading a marker written by b2bfbe3 or earlier: its only known integrity
  // boundary was the initial prefix. Verification advances it to a high-water mark.
  marker.expectedBytes = marker.initialBytes
  marker.expectedSha256 = marker.initialSha256
  return { marker, hadExpected: false }
}
function assertProtectedTargetExists(target) {
  let stat
  try { stat = fs.statSync(target) } catch (error) {
    if (error && error.code === 'ENOENT') throw new Error('受保护编排账本缺失：' + target)
    throw new Error('无法检查受保护编排账本：' + (error && error.message ? error.message : String(error)))
  }
  if (!stat.isFile()) throw new Error('受保护编排账本路径不是文件：' + target)
}

function assertProtectedBuffer(buffer, target, marker) {
  if (buffer.length < marker.expectedBytes) throw new Error('受保护编排账本被截断，拒绝继续使用：' + target)
  if (marker.expectedBytes > 0 && sha256Buffer(buffer.subarray(0, marker.expectedBytes)) !== marker.expectedSha256) throw new Error('受保护编排账本起始内容被修改，拒绝继续使用：' + target)
  const info = inspectLedgerBuffer(buffer, target)
  if (marker.expectedBytes === 0 && buffer.length > 0 && info.validBytes === 0) throw new Error('受保护编排账本内容损坏，拒绝继续使用：' + target)
  if (info.validBytes < marker.expectedBytes) {
    // Only the initial migration may have included a torn final line in its
    // boundary. A later high-water mark must never exceed canonical events.
    if (!(marker.expectedBytes === marker.initialBytes && info.tornBytes > 0 && buffer.length >= marker.expectedBytes)) throw new Error('受保护编排账本被截断，拒绝继续使用：' + target)
  }
  return info
}

// Re-read the marker and canonical target under the initialization lock so the
// high-water mark only moves forward after validation. The target may still
// contain a torn tail beyond the mark; the next append removes it.
function persistVerifiedMarker(root, target, key, directoryIdentity = null) {
  const directory = path.dirname(target)
  const markerFile = path.join(directory, LEDGER_MARKER_FILE)
  const current = readLedgerMarker(markerFile, key, root, directoryIdentity)
  const marker = current.marker
  assertProtectedTargetExists(target)
  const info = assertProtectedBuffer(readLedgerBuffer(target, '受保护编排账本'), target, marker)
  let changed = !current.hadExpected
  if (marker.projectRoot !== root) { marker.projectRoot = root; changed = true }
  if (directoryIdentity && marker.directoryIdentity !== directoryIdentity) { marker.directoryIdentity = directoryIdentity; changed = true }
  if (info.validBytes < marker.expectedBytes) {
    marker.initialBytes = info.validBytes
    marker.initialSha256 = info.sha256
    marker.expectedBytes = info.validBytes
    marker.expectedSha256 = info.sha256
    changed = true
  } else if (info.validBytes > marker.expectedBytes) {
    marker.expectedBytes = info.validBytes
    marker.expectedSha256 = info.sha256
    changed = true
  }
  if (changed) writeJsonAtomic(markerFile, marker)
  initializedLedgers.set(target, marker)
  return marker
}

function recordLegacyArchive(root, target, key, archived, directoryIdentity = null) {
  const directory = path.dirname(target)
  return withLedgerInitializationLock(directory, () => {
    // Re-read and advance the high-water mark under the same lock before adding
    // archive metadata; never write back an older marker snapshot.
    const marker = persistVerifiedMarker(root, target, key, directoryIdentity)
    marker.legacyArchived = archived
    writeJsonAtomic(path.join(directory, LEDGER_MARKER_FILE), marker)
    initializedLedgers.set(target, marker)
    return marker
  })
}

function verifyInitializedLedger(root, target, key, directoryIdentity = null) {
  const directory = path.dirname(target)
  const markerFile = path.join(directory, LEDGER_MARKER_FILE)
  const current = readLedgerMarker(markerFile, key, root, directoryIdentity)
  assertProtectedTargetExists(target)
  const info = assertProtectedBuffer(readLedgerBuffer(target, '受保护编排账本'), target, current.marker)
  const identityCurrent = !directoryIdentity || current.marker.directoryIdentity === directoryIdentity
  if (current.hadExpected && info.validBytes === current.marker.expectedBytes && current.marker.projectRoot === root && identityCurrent) {
    initializedLedgers.set(target, current.marker)
    return target
  }
  return withLedgerInitializationLock(directory, () => {
    persistVerifiedMarker(root, target, key, directoryIdentity)
    return target
  })
}

function initializeProtectedLedger(root, legacy, protectedRoot, key = protectedLedgerKey(root), directoryIdentity = projectDirectoryIdentity(root), allowLegacyImport = true) {
  const directory = path.join(path.resolve(protectedRoot), key)
  const target = path.join(directory, 'dispatches.jsonl')
  const markerFile = path.join(directory, LEDGER_MARKER_FILE)
  if (initializedLedgers.has(target)) return target
  return withLedgerInitializationLock(directory, () => {
    if (initializedLedgers.has(target)) return target
    if (fs.existsSync(markerFile)) {
      // Marker/target validation and high-water advancement happen on every
      // resolve, after initialization. Do not archive or mutate here first.
      initializedLedgers.set(target, null)
      return target
    }

    const legacyExists = allowLegacyImport && fs.existsSync(legacy)
    let legacyIsFile = false
    if (legacyExists) {
      try { legacyIsFile = fs.statSync(legacy).isFile() } catch (error) { throw new Error('无法检查旧编排账本：' + (error && error.message ? error.message : String(error))) }
      if (!legacyIsFile) throw new Error('旧编排账本路径不是文件：' + legacy)
    }

    let initial = null
    const targetExisted = fs.existsSync(target)
    if (targetExisted) {
      const targetStat = fs.statSync(target)
      if (!targetStat.isFile()) throw new Error('受保护编排账本路径不是文件：' + target)
      if (targetStat.size === 0 && legacyIsFile) {
        validateLedgerFile(legacy)
        const temp = target + '.migrating-' + process.pid + '-' + crypto.randomBytes(3).toString('hex')
        try { fs.copyFileSync(legacy, temp); fs.renameSync(temp, target) } finally { try { if (fs.existsSync(temp)) fs.rmSync(temp, { force: true }) } catch {} }
        initial = validateLedgerFile(target)
      } else {
        initial = validateLedgerFile(target)
      }
    } else if (legacyIsFile) {
      validateLedgerFile(legacy)
      const temp = target + '.migrating-' + process.pid + '-' + crypto.randomBytes(3).toString('hex')
      try { fs.copyFileSync(legacy, temp); fs.renameSync(temp, target) } finally { try { if (fs.existsSync(temp)) fs.rmSync(temp, { force: true }) } catch {} }
      initial = validateLedgerFile(target)
    } else {
      const initTemp = target + '.init-' + process.pid + '-' + crypto.randomBytes(3).toString('hex')
      try { fs.writeFileSync(initTemp, '', 'utf8'); fs.renameSync(initTemp, target) } finally { try { if (fs.existsSync(initTemp)) fs.rmSync(initTemp, { force: true }) } catch {} }
      initial = validateLedgerFile(target)
    }
    const marker = {
      version: 1,
      source: targetExisted ? 'existing' : (legacyIsFile ? 'legacy' : 'new'),
      projectRoot: root, projectKey: key, createdAt: new Date().toISOString(),
      initialBytes: initial.bytes, initialSha256: initial.sha256,
      expectedBytes: initial.bytes, expectedSha256: initial.sha256, legacyArchived: null,
    }
    if (directoryIdentity) marker.directoryIdentity = directoryIdentity
    writeJsonAtomic(markerFile, marker)
    if (legacyIsFile) {
      const archived = archiveLegacyLedger(legacy, directory)
      marker.legacyArchived = archived
      writeJsonAtomic(markerFile, marker)
    }
    initializedLedgers.set(target, marker)
    return target
  })
}

function resolveLedgerPath(projectRoot) {
  if (!projectRoot) return null
  const root = canonicalProjectRoot(projectRoot)
  const legacy = path.join(root, LEDGER_RELATIVE)
  const protectedRoot = process.env.AGENTHUB_ORCHESTRATION_DIR
  if (!protectedRoot) return legacy
  const base = path.resolve(protectedRoot)
  assertTempProjectStorageIsolation(root, base, '编排账本目录')
  const pathKey = protectedLedgerKey(root)
  const directoryIdentity = projectDirectoryIdentity(root)
  if (!directoryIdentity) throw new Error('无法读取当前项目目录身份，拒绝使用受保护编排账本：' + root)
  const key = stableLedgerKey(directoryIdentity)
  const stableMarker = path.join(base, key, LEDGER_MARKER_FILE)
  const stableTarget = path.join(base, key, 'dispatches.jsonl')
  let allowLegacyImport = true
  if (!fs.existsSync(stableMarker)) {
    if (fs.existsSync(stableTarget)) {
      const issue = stableTargetRecoveryIssue(root, base, pathKey, stableTarget, directoryIdentity)
      if (issue) throw new Error('稳定身份账本 target 存在但状态文件缺失，无法安全自动恢复（' + issue + '）；请从备份恢复')
      allowLegacyImport = false
    } else {
      const old = legacyPathLedgerState(root, base, pathKey, directoryIdentity)
      if (old.status === 'invalid') throw new Error(legacyStateError(old))
      if (old.status === 'ours') throw new Error('受保护编排账本尚未迁移到目录身份密钥，请启动或重启新版 AgentHub 完成迁移：' + path.join(base, pathKey))
    }
  }
  const target = initializeProtectedLedger(root, legacy, protectedRoot, key, directoryIdentity, allowLegacyImport)
  verifyInitializedLedger(root, target, key, directoryIdentity)
  if (!legacyCleanupAttempted.has(target) && fs.existsSync(legacy)) {
    legacyCleanupAttempted.add(target)
    try {
      const archived = archiveLegacyLedger(legacy, path.dirname(target))
      if (archived) {
        try { recordLegacyArchive(root, target, key, archived, directoryIdentity) } catch {}
      }
    } catch {}
  }
  return target
}

// Startup-only preparation. A stable target is authoritative: never overwrite it
// with an old path-key snapshot or import project files into it. Old path-key
// state must be valid and provably belong to this directory before migration;
// ambiguous state is fail-closed.
function prepareProjectLedger(projectRoot) {
  if (!projectRoot || !process.env.AGENTHUB_ORCHESTRATION_DIR) return false
  const root = canonicalProjectRoot(projectRoot)
  const protectedRoot = process.env.AGENTHUB_ORCHESTRATION_DIR
  const base = path.resolve(protectedRoot)
  assertTempProjectStorageIsolation(root, base, '编排账本目录')
  const legacy = path.join(root, LEDGER_RELATIVE)
  const directoryIdentity = projectDirectoryIdentity(root)
  if (!directoryIdentity) return false
  const pathKey = protectedLedgerKey(root)
  const stableKey = stableLedgerKey(directoryIdentity)
  const stableMarker = path.join(base, stableKey, LEDGER_MARKER_FILE)
  const stableTarget = path.join(base, stableKey, 'dispatches.jsonl')
  if (fs.existsSync(stableMarker)) {
    verifyInitializedLedger(root, stableTarget, stableKey, directoryIdentity)
    return true
  }
  if (fs.existsSync(stableTarget)) {
    const issue = stableTargetRecoveryIssue(root, base, pathKey, stableTarget, directoryIdentity)
    if (issue) throw new Error('稳定身份账本 target 存在但状态文件缺失，无法安全自动恢复（' + issue + '）；请从备份恢复')
    const target = initializeProtectedLedger(root, legacy, protectedRoot, stableKey, directoryIdentity, false)
    verifyInitializedLedger(root, target, stableKey, directoryIdentity)
    return true
  }
  const old = legacyPathLedgerState(root, base, pathKey, directoryIdentity)
  if (old.status === 'invalid') throw new Error(legacyStateError(old))
  if (old.status !== 'ours') return false
  const migrated = migratePathLedger(root, protectedRoot, pathKey, stableKey, directoryIdentity)
  if (migrated) return true
  if (fs.existsSync(stableMarker)) {
    verifyInitializedLedger(root, stableTarget, stableKey, directoryIdentity)
    return true
  }
  if (fs.existsSync(stableTarget)) {
    const issue = stableTargetRecoveryIssue(root, base, pathKey, stableTarget, directoryIdentity)
    if (issue) throw new Error('稳定身份账本 target 存在但状态文件缺失，无法安全自动恢复（' + issue + '）；请从备份恢复')
    const target = initializeProtectedLedger(root, legacy, protectedRoot, stableKey, directoryIdentity, false)
    verifyInitializedLedger(root, target, stableKey, directoryIdentity)
    return true
  }
  throw new Error('受保护编排账本迁移失败：' + pathKey)
}
function oneLine(value, limit = EXCERPT_LIMIT) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim()
  return text.length > limit ? text.slice(0, limit) + '…' : text
}

function hashText(value) {
  return crypto.createHash('sha256').update(String(value == null ? '' : value), 'utf8').digest('hex')
}

function newId(prefix) {
  return prefix + '_' + Date.now().toString(36) + '_' + crypto.randomBytes(5).toString('hex')
}

function readEvents(projectRoot) {
  const file = resolveLedgerPath(projectRoot)
  if (!file) return []
  let buffer
  try { buffer = fs.readFileSync(file) } catch (error) {
    if (!process.env.AGENTHUB_ORCHESTRATION_DIR && error && error.code === 'ENOENT') return []
    throw new Error('无法读取编排账本：' + (error && error.message ? error.message : String(error)))
  }
  if (process.env.AGENTHUB_ORCHESTRATION_DIR) {
    const marker = initializedLedgers.get(file)
    if (!marker) throw new Error('受保护编排账本未初始化：' + file)
    assertProtectedBuffer(buffer, file, marker)
  }
  const events = []
  for (const line of buffer.toString('utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (event && typeof event.type === 'string') events.push(event)
    } catch {
      // A torn trailing line from a crash is ignored; earlier records remain valid.
    }
  }
  return events
}
function appendEvent(projectRoot, event) {
  let file = resolveLedgerPath(projectRoot)
  if (!file) throw new Error('当前没有项目目录，无法写入编排账本')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  return withLedgerAppendLock(file, () => {
    // Re-resolve and re-read inside the write lock. A stale read of a torn tail
    // must never truncate an event that another process appended meanwhile.
    file = resolveLedgerPath(projectRoot)
    if (!file) throw new Error('当前没有项目目录，无法写入编排账本')
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const buffer = fs.existsSync(file) ? readLedgerBuffer(file) : Buffer.alloc(0)
    const info = inspectLedgerBuffer(buffer, file)
    if (info.tornBytes > 0) fs.truncateSync(file, info.validBytes)
    const prefix = info.tornBytes === 0 && info.validBytes > 0 && buffer[info.validBytes - 1] !== 0x0a ? '\n' : ''
    fs.appendFileSync(file, prefix + JSON.stringify(event) + '\n', 'utf8')
    if (process.env.AGENTHUB_ORCHESTRATION_DIR) resolveLedgerPath(projectRoot)
    return event
  })
}
function reduceEvents(events) {
  const dispatches = new Map()
  const workerSessions = new Map()
  const gates = new Map()
  const orders = new Map()
  const receipts = []
  const resumeGrants = new Map()
  for (const event of events) {
    if (event.type === 'dispatch.started' && event.dispatch && event.dispatch.id) {
      dispatches.set(event.dispatch.id, { ...event.dispatch, status: 'pending', updatedAt: event.at || event.dispatch.createdAt || null })
      continue
    }
    if (event.type === 'dispatch.sent' && event.id) {
      const current = dispatches.get(event.id)
      if (!current) continue
      if (current.status === 'pending') current.status = 'sent'
      if (event.sessionId) current.sessionId = event.sessionId
      if (event.handoff) current.handoff = event.handoff
      current.sentAt = event.at || current.sentAt || null
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'dispatch.handoff' && event.id) {
      const current = dispatches.get(event.id)
      if (!current) continue
      if (event.handoff) current.handoff = event.handoff
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'dispatch.running' && event.id) {
      const current = dispatches.get(event.id)
      if (!current) continue
      if (current.status === 'pending' || current.status === 'sent') current.status = 'running'
      if (event.sessionId) current.sessionId = event.sessionId
      current.runningAt = event.at || current.runningAt || null
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'dispatch.finished' && event.id) {
      const current = dispatches.get(event.id)
      if (!current) continue
      if (event.status && DISPATCH_STATUSES.has(event.status)) current.status = event.status
      if (event.sessionId !== undefined) current.sessionId = event.sessionId
      if (event.responseExcerpt !== undefined) current.responseExcerpt = event.responseExcerpt
      if (event.error !== undefined) current.error = event.error
      if (event.durationMs !== undefined) current.durationMs = event.durationMs
      if (event.finishedAt !== undefined) current.finishedAt = event.finishedAt
      if (event.terminalSource !== undefined) current.terminalSource = event.terminalSource
      if (event.handoffResult !== undefined) current.handoffResult = event.handoffResult
      if (event.cancelSource !== undefined) current.cancelSource = event.cancelSource
      current.updatedAt = event.at || event.finishedAt || current.updatedAt
      continue
    }
    if (event.type === 'dispatch.resolved' && event.id) {
      const current = dispatches.get(event.id)
      if (!current) continue
      current.resolution = event.resolution || null
      current.resolvedAt = event.at || null
      current.resolvedBy = event.actor || null
      current.resolutionReason = event.reason || null
      if (event.resolution === 'not-delivered') current.status = 'failed'
      if (event.resolution === 'delivered') current.status = 'delivered'
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'gate.created' && event.gate && event.gate.id) {
      gates.set(event.gate.id, { ...event.gate, status: 'open' })
      continue
    }
    if (event.type === 'gate.resolved' && event.id) {
      const current = gates.get(event.id)
      if (!current || current.status !== 'open') continue
      current.status = 'resolved'
      current.resolution = event.resolution || null
      current.resolvedAt = event.at || null
      current.resolvedBy = event.actor || null
      current.resolutionReason = event.reason || null
      continue
    }
    if (event.type === 'order.created' && event.order && event.order.id) {
      orders.set(event.order.id, { ...event.order, versions: (event.order.versions || []).map(version => ({ ...version, deliveries: [...(version.deliveries || [])] })) })
      continue
    }
    if (event.type === 'order.delivery' && event.orderId) {
      const current = orders.get(event.orderId)
      if (!current) continue
      const version = current.versions.find(item => item.version === event.version)
      if (!version) continue
      version.deliveries = [...(version.deliveries || []), event.delivery]
      // A late delivery for an old version is kept on that version as audit
      // history, but it must never flip the CURRENT work-order status.
      if (version.version === current.currentVersion) {
        version.status = 'submitted'
        current.status = 'submitted'
        current.updatedAt = event.at || current.updatedAt
      }
      continue
    }
    if (event.type === 'resume.granted' && event.grant && event.grant.id) {
      resumeGrants.set(event.grant.id, { ...event.grant, status: 'pending', createdAt: event.at || event.grant.createdAt || null })
      continue
    }
    if (event.type === 'resume.claimed' && event.id) {
      const current = resumeGrants.get(event.id)
      if (!current || current.status !== 'pending') continue
      current.status = 'claimed'
      current.claimedAt = event.at || null
      current.claimedBy = event.actor || null
      current.stepId = event.stepId || null
      current.platformId = event.platformId || null
      continue
    }
    if (event.type === 'worker.session.bound' && event.conversationId && event.platformId && event.sessionId) {
      const key = String(event.conversationId) + '|' + String(event.platformId)
      workerSessions.set(key, {
        conversationId: String(event.conversationId), platformId: String(event.platformId), sessionId: String(event.sessionId), title: event.title || null,
        projectId: event.projectId || null, at: event.at || null, actor: event.actor || null,
      })
      continue
    }
    if (event.type === 'receipt.audit') {
      receipts.push({
        id: event.auditId, at: event.at || null, dispatchId: event.dispatchId || null,
        accepted: Boolean(event.accepted), reason: event.reason || '', outcome: event.outcome || null,
        workOrderId: event.workOrderId || null, workOrderVersion: event.workOrderVersion === undefined ? null : event.workOrderVersion,
        stepId: event.stepId || null, sessionId: event.sessionId || null, source: event.source || null,
        actor: event.actor || null, message: event.message || '', recoveryBlocked: event.recoveryBlocked === true,
        baselineAgentIds: Array.isArray(event.baselineAgentIds) ? event.baselineAgentIds.slice(0, 200).map(String) : null,
      })
      if (event.accepted && event.dispatchId) {
        const current = dispatches.get(event.dispatchId)
        if (current) {
          if (event.status) current.status = event.status
          if (event.sessionId) current.sessionId = event.sessionId
          if (event.message) current.responseExcerpt = event.message
          current.receiptId = event.auditId
          if (event.recoveryBlocked === true) current.recoveryBlocked = true
          if (Array.isArray(event.baselineAgentIds) && event.baselineAgentIds.length) current.baselineAgentIds = event.baselineAgentIds.map(String)
          current.updatedAt = event.at || current.updatedAt
          if (event.status === 'delivered' || event.status === 'failed') current.finishedAt = event.at || current.finishedAt
        }
      }
      continue
    }
    if (event.type === 'order.step' && event.orderId) {
      const current = orders.get(event.orderId)
      if (!current) continue
      const version = current.versions.find(item => item.version === event.version)
      if (!version) continue
      const step = version.steps.find(item => item.id === event.stepId)
      if (!step) continue
      step.status = event.status
      step.updatedAt = event.at || null
      version.updatedAt = event.at || version.updatedAt || null
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'order.transferred' && event.orderId) {
      const current = orders.get(event.orderId)
      if (!current) continue
      current.assignee = event.toPlatform
      current.platformId = event.toPlatform
      current.transfers = [...(current.transfers || []), event]
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'order.stop-requested' && event.request && event.request.id) {
      const current = orders.get(event.orderId || event.request.orderId)
      if (!current) continue
      current.stopRequests = [...(current.stopRequests || []), { ...event.request, status: 'requested', epoch: Array.isArray(current.transfers) ? current.transfers.length : 0 }]
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'order.stop-confirmed' && event.orderId && event.requestId) {
      const current = orders.get(event.orderId)
      if (!current) continue
      const request = (current.stopRequests || []).find(item => item.id === event.requestId)
      if (!request || request.status !== 'requested') continue
      request.status = 'confirmed'
      request.confirmedAt = event.at || null
      request.confirmedBy = event.confirmedBy || null
      request.confirmationNote = event.note || ''
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'order.stop-cancelled' && event.orderId && event.requestId) {
      const current = orders.get(event.orderId)
      if (!current) continue
      const request = (current.stopRequests || []).find(item => item.id === event.requestId)
      if (!request || !['requested', 'confirmed'].includes(request.status)) continue
      request.status = 'cancelled'
      request.cancelledAt = event.at || null
      request.cancelledBy = event.cancelledBy || null
      request.cancelReason = event.reason || ''
      current.updatedAt = event.at || current.updatedAt
      continue
    }
    if (event.type === 'order.reviewed' && event.orderId) {
      const current = orders.get(event.orderId)
      if (!current) continue
      const version = current.versions.find(item => item.version === event.version)
      if (!version || !event.review) continue
      version.status = event.review.decision === 'accept' ? 'accepted' : 'rejected'
      version.review = event.review
      if (event.review.decision === 'accept') version.steps = version.steps.map(step => ({ ...step, status: 'done', updatedAt: event.at || step.updatedAt || null }))
      current.updatedAt = event.at || current.updatedAt
      if (event.nextVersion) {
        current.versions.push({ ...event.nextVersion, deliveries: [...(event.nextVersion.deliveries || [])] })
        current.currentVersion = event.nextVersion.version
        current.status = 'open'
      } else {
        current.status = 'accepted'
      }
    }
  }
  // A pending single-run grant is tied to the version it was granted for. A
  // rejected version produces a new version, so stale grants become invalid
  // instead of blocking the new version from requesting fresh confirmation.
  for (const grant of resumeGrants.values()) {
    if (grant.status !== 'pending') continue
    const order = orders.get(grant.orderId)
    if (!order || order.currentVersion !== grant.version || order.status === 'accepted') {
      grant.status = 'invalidated'
      grant.invalidatedReason = !order ? '工作单不存在' : order.status === 'accepted' ? '工作单已通过验收' : '工作单已生成新版本'
    }
  }
  return { dispatches, workerSessions, gates, orders, receipts, resumeGrants }
}

function snapshot(projectRoot) {
  const state = reduceEvents(readEvents(projectRoot))
  return {
    dispatches: [...state.dispatches.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))),
    workerSessions: [...state.workerSessions.values()],
    gates: [...state.gates.values()].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
    orders: [...state.orders.values()].sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))),
    receipts: state.receipts.slice().sort((a, b) => String(b.at || '').localeCompare(String(a.at || ''))),
    resumeGrants: [...state.resumeGrants.values()].sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))),
  }
}

function bindWorkerSession(projectRoot, input = {}) { return withLedgerLock(projectRoot, () => bindWorkerSessionUnlocked(projectRoot, input)) }
function bindWorkerSessionUnlocked(projectRoot, input) {
  if (!projectRoot) throw new Error('当前没有项目目录，无法绑定原生子 Agent 会话')
  const conversationId = oneLine(input.conversationId || '', 120)
  const platformId = oneLine(input.platformId || '', 40)
  const sessionId = oneLine(input.sessionId || '', 200)
  const title = oneLine(input.title || '', 300) || null
  if (!conversationId || !platformId || !sessionId) throw new Error('绑定原生子 Agent 会话需要对话、平台和会话 ID')
  if (!['workbuddy', 'doubao'].includes(platformId)) throw new Error('只有 WorkBuddy 或豆包支持原生子 Agent 会话绑定')
  const at = input.at || new Date().toISOString()
  appendEvent(projectRoot, {
    type: 'worker.session.bound', at, conversationId, platformId, sessionId, title,
    projectId: input.projectId || null, actor: input.actor || null,
  })
  return { conversationId, platformId, sessionId, title, projectId: input.projectId || null, at, actor: input.actor || null }
}

function workerSessionFor(projectRoot, input = {}) {
  const conversationId = oneLine(input.conversationId || '', 120)
  const platformId = oneLine(input.platformId || '', 40)
  if (!projectRoot || !conversationId || !platformId) return null
  return snapshot(projectRoot).workerSessions.find(item => item.conversationId === conversationId && item.platformId === platformId) || null
}

function listDispatches(projectRoot, options = {}) {
  const limit = Math.max(1, Math.min(500, Number(options.limit) || 50))
  return snapshot(projectRoot).dispatches
    .filter(item => !options.conversationId || item.conversationId === options.conversationId)
    .filter(item => !options.platformId || item.platformId === options.platformId)
    .slice(0, limit)
}

function findLatestByDedupeKey(projectRoot, dedupeKey) {
  if (!dedupeKey) return null
  const matches = snapshot(projectRoot).dispatches.filter(item => item.dedupeKey === dedupeKey)
  if (!matches.length) return null
  // Latest means newest CREATED dispatch, never the most recently touched one:
  // a late receipt on an old dispatch must not make it the retry target.
  matches.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || String(b.id || '').localeCompare(String(a.id || '')))
  return matches[0]
}

// Authoritative hand-off for automatic reconciliation. When the MCP worker's
// own tracking reconciles a dispatch straight to delivered, the host must
// still surface that result to the main agent. The terminal provenance is an
// explicit 'auto-readback' marker recorded atomically on the dispatch.finished
// event — never inferred from the absence of a receiptId. A normal synchronous
// success carries a receiptId but no 'auto-readback' marker, a manual delivery
// or an unmarked legacy record carries neither, and a timeout may leave a
// running/uncertain receiptId behind before the final read-back lands — so
// keying on the marker (not on !receiptId) admits only the genuine automatic
// reconciliation. Also excluded are stale and already-notified dispatches and
// any reply not bound to the verified session.
function findAutoReconciledDelivery(projectRoot, options = {}) {
  if (!projectRoot) return null
  const conversationId = oneLine(options.conversationId || '', 120)
  const platformId = oneLine(options.platformId || '', 40)
  const sessionId = options.sessionId ? String(options.sessionId) : null
  if (!conversationId || !platformId || !sessionId) return null
  const nowMs = Number(options.nowMs) || Date.now()
  const windowMs = Number(options.windowMs) || 45 * 60 * 1000
  const notified = options.notifiedIds instanceof Set ? options.notifiedIds : new Set()
  return snapshot(projectRoot).dispatches.find(item => {
    if (item.conversationId !== conversationId || item.platformId !== platformId) return false
    if (item.status !== 'delivered') return false
    if (item.terminalSource !== 'auto-readback') return false
    if (!item.responseExcerpt) return false
    if (!item.sessionId || String(item.sessionId) !== sessionId) return false
    if (notified.has(item.id)) return false
    const base = Date.parse(item.sentAt || item.createdAt || item.finishedAt || '0')
    if (!Number.isFinite(base) || nowMs - base > windowMs) return false
    return true
  }) || null
}

function buildDedupeKey(input = {}) {
  const scope = oneLine(input.projectId || input.projectRoot || 'project', 160)
  const platformId = oneLine(input.platformId || '', 40)
  const conversationId = oneLine(input.conversationId || '-', 120)
  const requestHash = input.requestHash || hashText(input.text || '')
  const todo = input.todoId ? '|todo:' + oneLine(input.todoId, 120) : ''
  if (input.workOrderId) {
    const version = input.workOrderVersion === undefined || input.workOrderVersion === null ? '?' : String(input.workOrderVersion)
    const step = oneLine(input.stepId || '-', 120)
    return [scope, 'order', oneLine(input.workOrderId, 120), 'v' + version, 'step:' + step, platformId].join('|') + todo
  }
  if (input.taskId) {
    const step = oneLine(input.stepId || '-', 120)
    return [scope, 'task', oneLine(input.taskId, 120), 'step:' + step, platformId, requestHash.slice(0, 24)].join('|') + todo
  }
  return [scope, 'conversation', conversationId, platformId, requestHash].join('|') + todo
}

function beginDispatch(projectRoot, record = {}) { return withLedgerLock(projectRoot, () => beginDispatchUnlocked(projectRoot, record)) }
function beginDispatchUnlocked(projectRoot, record) {
  if (!projectRoot) throw new Error('当前没有项目目录，无法写入派发记录')
  const at = record.at || new Date().toISOString()
  const dispatch = {
    id: record.id || newId('dsp'),
    dedupeKey: record.dedupeKey || buildDedupeKey(record),
    retryOf: record.retryOf || null,
    platformId: record.platformId || '',
    conversationId: record.conversationId || null,
    projectId: record.projectId || null,
    taskId: record.taskId || null,
    todoId: record.todoId || null,
    executionUnit: record.executionUnit && typeof record.executionUnit === 'object' ? record.executionUnit : null,
    workOrderId: record.workOrderId || null,
    workOrderVersion: record.workOrderVersion === undefined ? null : record.workOrderVersion,
    stepId: record.stepId || null,
    sessionId: record.sessionId || null,
    // Skill names the main agent selected (via workbuddy_skills) and that were
    // distributed with the task. Persisted so the ledger can prove a dispatch
    // actually carried skills to the worker — empty means "no tool/skill was
    // matched", which the managed-work guard treats as plan-only.
    skills: Array.isArray(record.skills) ? record.skills.map(value => String(value || '').trim()).filter(Boolean) : [],
    requestHash: record.requestHash || hashText(record.text || ''),
    requestExcerpt: oneLine(record.text || ''),
    status: 'pending',
    createdAt: at,
    updatedAt: at,
  }
  appendEvent(projectRoot, { type: 'dispatch.started', at, dispatch })
  return dispatch
}

// Atomically re-check the stop / freeze / duplicate guards and register the
// pending dispatch in one business-lock section. A caller that checked these
// guards outside the lock can still race another process (which may record a
// stop, open a freeze, or register the same dedupe key) between the check and
// the registration — this closes that window by re-validating inside the lock.
function beginDispatchGuarded(projectRoot, record = {}) {
  return withLedgerLock(projectRoot, () => {
    const targetProblem = assertOrderDispatchTarget(projectRoot, {
      workOrderId: record.workOrderId || null,
      workOrderVersion: record.workOrderVersion === undefined ? null : record.workOrderVersion,
      platformId: record.platformId || null,
      stepId: record.stepId || null,
      taskId: record.taskId || null,
    })
    if (targetProblem) throw new Error(targetProblem)
    const blocking = findBlockingGate(projectRoot, { workOrderId: record.workOrderId || null, taskId: record.taskId || null })
    if (blocking) throw new Error('存在未解决的决策门（gateId=' + blocking.id + '）：' + (blocking.reason || blocking.question) + '。冻结/接管/待决策期间不能派发。')
    const dedupeKey = record.dedupeKey || buildDedupeKey(record)
    const persisted = findLatestByDedupeKey(projectRoot, dedupeKey)
    if (record.confirmRetry === true) {
      // A concurrent retry may both pass the lock-free pre-check against the same
      // old record. Only the FIRST one still sees that record as the latest; the
      // second must be rejected because a newer retry record now exists.
      if (persisted && (!record.retryOf || String(record.retryOf) !== String(persisted.id))) {
        throw new Error('重试目标已变化（当前最新派发记录为 ' + persisted.id + '，重试目标为 ' + (record.retryOf || '未指定') + '）。本次未发送，请先核对最新派发记录。')
      }
    } else if (persisted) {
      const strongIdentity = Boolean(record.workOrderId || record.taskId || record.todoId)
      const active = ['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(persisted.status)
      const windowMs = Number(record.duplicateWindowMs)
      const nowMs = Date.parse(record.at || '') || Date.now()
      const persistedAge = nowMs - Date.parse(persisted.updatedAt || persisted.createdAt || 0)
      const recent = Number.isFinite(windowMs) && windowMs > 0 && Number.isFinite(persistedAge) && persistedAge < windowMs
      if (strongIdentity || active || recent || record.dedupeStrict === true) {
        throw new Error('相同派发键已有记录（dispatchId=' + persisted.id + '，状态=' + persisted.status + '）。为避免重复执行，本次未发送。')
      }
    }
    // Single-flight per conversation+platform: even before a new native session
    // is bound this blocks a second process from starting an overlapping dispatch
    // (the in-memory host mutex cannot cover cross-process requests). Explicit
    // retries of the original dispatch are exempt.
    if (record.conversationSingleFlight === true && record.platformId && record.conversationId) {
      const busyConversation = snapshot(projectRoot).dispatches.find(item => String(item.id) !== String(record.id || '') && String(item.id) !== String(record.retryOf || '') && item.platformId === record.platformId && item.conversationId && String(item.conversationId) === String(record.conversationId) && ['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(item.status))
      if (busyConversation) throw new Error('该对话已有同平台在途派发（dispatchId=' + busyConversation.id + '）。为避免并发重复发送，本次未派发；请等待回执或先核对。')
    }
    if (record.sessionId) {
      const busySameSession = snapshot(projectRoot).dispatches.find(item => String(item.id) !== String(record.id || '') && String(item.id) !== String(record.retryOf || '') && String(item.sessionId || '') === String(record.sessionId) && ['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(item.status))
      if (busySameSession) throw new Error('原生会话已被另一个在途派发占用：' + record.sessionId + '（dispatchId=' + busySameSession.id + '）')
    }
    return beginDispatchUnlocked(projectRoot, { ...record, dedupeKey })
  })
}

function attachDispatchHandoff(projectRoot, dispatchId, handoff) {
  if (!projectRoot || !dispatchId || !handoff || typeof handoff !== 'object') throw new Error('登记交接包需要 dispatchId 与 handoff')
  const at = new Date().toISOString()
  appendEvent(projectRoot, { type: 'dispatch.handoff', at, id: dispatchId, handoff })
  return { id: dispatchId, handoff }
}

function markDispatchSent(projectRoot, id, patch = {}) { return withLedgerLock(projectRoot, () => markDispatchSentUnlocked(projectRoot, id, patch)) }
function markDispatchSentUnlocked(projectRoot, id, patch) {
  const at = patch.at || new Date().toISOString()
  appendEvent(projectRoot, { type: 'dispatch.sent', at, id, sessionId: patch.sessionId || null, ...(patch.handoff ? { handoff: patch.handoff } : {}) })
  return { id, status: 'sent', at }
}

function markDispatchRunning(projectRoot, id, patch = {}) { return withLedgerLock(projectRoot, () => markDispatchRunningUnlocked(projectRoot, id, patch)) }
function markDispatchRunningUnlocked(projectRoot, id, patch) {
  const at = patch.at || new Date().toISOString()
  appendEvent(projectRoot, { type: 'dispatch.running', at, id, sessionId: patch.sessionId || null })
  return { id, status: 'running', at }
}

function finishDispatch(projectRoot, id, patch = {}) { return withLedgerLock(projectRoot, () => finishDispatchUnlocked(projectRoot, id, patch)) }
function finishDispatchUnlocked(projectRoot, id, patch) {
  const at = patch.at || new Date().toISOString()
  const status = DISPATCH_STATUSES.has(patch.status) ? patch.status : 'failed'
  const existing = snapshot(projectRoot).dispatches.find(item => item.id === id)
  if (existing && ['delivered', 'failed', 'cancelled'].includes(existing.status)) {
    // A late but verified final reply may enrich an already-delivered record
    // that only held a timeout/error excerpt. It must never change the
    // terminal status or revive a failed/cancelled dispatch.
    const canAttachFinalReply = existing.status === 'delivered' && status === 'delivered' && patch.responseExcerpt !== undefined
    if (!canAttachFinalReply) return { ignored: true, id, status: existing.status, at }
  }
  const event = {
    type: 'dispatch.finished',
    at,
    id,
    status,
    sessionId: patch.sessionId === undefined ? null : (patch.sessionId || null),
    responseExcerpt: patch.responseExcerpt === undefined ? '' : oneLine(patch.responseExcerpt),
    error: patch.error === undefined ? null : oneLine(patch.error, 300),
    durationMs: Number.isFinite(Number(patch.durationMs)) ? Number(patch.durationMs) : null,
    finishedAt: at,
    // Explicit terminal provenance. When set, the same ledger event atomically
    // records both who produced the terminal state and the reply. Only the MCP
    // worker's trusted automatic read-back sets 'auto-readback'; a synchronous
    // receipt, a manual delivery, or an unmarked legacy record never do.
    terminalSource: patch.terminalSource === undefined ? null : oneLine(patch.terminalSource, 60),
    handoffResult: patch.handoffResult && typeof patch.handoffResult === 'object' ? patch.handoffResult : null,
    cancelSource: patch.cancelSource ? oneLine(patch.cancelSource, 40) : null,
  }
  appendEvent(projectRoot, event)
  return event
}

function resolveDispatch(projectRoot, id, resolution, options = {}) { return withLedgerLock(projectRoot, () => resolveDispatchUnlocked(projectRoot, id, resolution, options)) }
function resolveDispatchUnlocked(projectRoot, id, resolution, options) {
  const current = snapshot(projectRoot).dispatches.find(item => item.id === id)
  if (!current) throw new Error('找不到派发记录：' + id)
  if (resolution !== 'not-delivered' && resolution !== 'delivered') throw new Error('无效的核实结论')
  if (!options.actor) throw new Error('核实派发记录必须标明操作者')
  if (!current.resolution) {
    const ambiguous = ['pending', 'uncertain', 'timedOut'].includes(current.status)
    const inFlight = ['sent', 'running'].includes(current.status)
    if (!ambiguous && !(inFlight && options.confirmed === true)) {
      throw new Error('只有结果不明或超时的派发（包括崩溃遗留的 pending 待核实记录）可以人工核实；仍标记为 sent/running 的在途派发必须由用户确认平台已结束后，设置 confirmed=true 才能核实')
    }
  }
  if (!current.resolution) {
    appendEvent(projectRoot, { type: 'dispatch.resolved', at: options.at || new Date().toISOString(), id, resolution, reason: oneLine(options.reason || '', 300), actor: String(options.actor) })
  } else if (current.resolution !== resolution) {
    throw new Error('该派发已有不同核实结论，不能覆盖：' + current.resolution)
  }
  return snapshot(projectRoot).dispatches.find(item => item.id === id)
}

function listGates(projectRoot, options = {}) {
  const gates = snapshot(projectRoot).gates
  return gates.filter(gate => !options.taskId || gate.taskId === options.taskId)
    .filter(gate => !options.openOnly || OPEN_GATE_STATUSES.has(gate.status))
}

function createGate(projectRoot, gate = {}) { return withLedgerLock(projectRoot, () => createGateUnlocked(projectRoot, gate)) }
function createGateUnlocked(projectRoot, gate) {
  if (!projectRoot) throw new Error('当前没有项目目录，无法创建决策门')
  if (!String(gate.question || '').trim()) throw new Error('决策门必须有问题说明')
  const at = gate.at || new Date().toISOString()
  const record = {
    id: gate.id || newId('gate'),
    kind: oneLine(gate.kind || 'decision', 60),
    taskId: gate.taskId || null,
    workOrderId: gate.workOrderId || null,
    platformId: gate.platformId || null,
    question: oneLine(gate.question, 500),
    options: Array.isArray(gate.options) ? gate.options.map(item => oneLine(item, 200)).filter(Boolean).slice(0, 20) : [],
    reason: oneLine(gate.reason || '', 300),
    createdBy: gate.createdBy || null,
    createdAt: at,
  }
  appendEvent(projectRoot, { type: 'gate.created', at, gate: record })
  return record
}

function resolveGate(projectRoot, id, resolution, options = {}) { return withLedgerLock(projectRoot, () => resolveGateUnlocked(projectRoot, id, resolution, options)) }
function resolveGateUnlocked(projectRoot, id, resolution, options) {
  const gate = snapshot(projectRoot).gates.find(item => item.id === id)
  if (!gate) throw new Error('找不到决策门：' + id)
  if (!String(resolution || '').trim()) throw new Error('解决决策门必须给出结论')
  const answer = oneLine(resolution, 300)
  if (gate.options && gate.options.length && !gate.options.includes(answer)) throw new Error('该结论不在可选答案中')
  if (gate.status === 'resolved') {
    if (gate.resolution === answer) return gate
    throw new Error('该决策门已有不同结论，不能覆盖：' + gate.resolution)
  }
  if (PROTECTED_GATE_KINDS.has(gate.kind) && options.confirmed !== true) {
    throw new Error('解除冻结或人工接管门必须由用户明确确认，设置 confirmed=true 后才能继续')
  }
  appendEvent(projectRoot, { type: 'gate.resolved', at: options.at || new Date().toISOString(), id, resolution: answer, reason: oneLine(options.reason || '', 300), actor: options.actor || null })
  return snapshot(projectRoot).gates.find(item => item.id === id)
}

function getOrder(projectRoot, orderId) {
  return snapshot(projectRoot).orders.find(order => order.id === orderId) || null
}

function listOrders(projectRoot, options = {}) {
  return snapshot(projectRoot).orders
    .filter(order => !options.taskId || order.taskId === options.taskId)
    .filter(order => !options.status || order.status === options.status)
}

function normalizeSteps(steps) {
  if (!Array.isArray(steps)) return []
  return steps.map((step, index) => {
    if (step && typeof step === 'object') {
      return { id: oneLine(step.id || 'step-' + (index + 1), 120), title: oneLine(step.title || step.spec || '', 500), status: 'pending' }
    }
    return { id: 'step-' + (index + 1), title: oneLine(step, 500), status: 'pending' }
  }).filter(step => step.title)
}

function createOrder(projectRoot, input = {}) { return withLedgerLock(projectRoot, () => createOrderUnlocked(projectRoot, input)) }
function createOrderUnlocked(projectRoot, input) {
  if (!projectRoot) throw new Error('当前没有项目目录，无法创建正式工作单')
  const title = oneLine(input.title || '', 300)
  if (!title) throw new Error('工作单必须有标题')
  const at = input.at || new Date().toISOString()
  const version = {
    version: 1,
    title,
    brief: oneLine(input.brief || '', 4000),
    acceptance: oneLine(input.acceptance || '', 4000),
    steps: normalizeSteps(input.steps),
    status: 'open',
    createdAt: at,
    createdBy: input.createdBy || null,
    revisionReason: null,
    deliveries: [],
    review: null,
  }
  const order = {
    id: input.id || newId('wo'),
    taskId: input.taskId || null,
    title,
    brief: version.brief,
    acceptance: version.acceptance,
    assignee: input.assignee || null,
    platformId: input.platformId || null,
    conversationId: input.conversationId || null,
    status: 'open',
    currentVersion: 1,
    createdAt: at,
    updatedAt: at,
    versions: [version],
  }
  appendEvent(projectRoot, { type: 'order.created', at, order })
  return getOrder(projectRoot, order.id)
}

function submitOrderDelivery(projectRoot, orderId, input = {}) { return withLedgerLock(projectRoot, () => submitOrderDeliveryUnlocked(projectRoot, orderId, input)) }
function submitOrderDeliveryUnlocked(projectRoot, orderId, input) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  const requested = input.version === undefined || input.version === null ? order.currentVersion : Number(input.version)
  const version = order.versions.find(item => item.version === requested)
  if (!version) throw new Error('找不到工作单版本：' + requested)
  if (version.version !== order.currentVersion) throw new Error('旧版本只读，不能追加交付')
  if (version.status === 'accepted' || version.status === 'rejected') throw new Error('已验收/已退回的版本只读，请在新版本上继续')
  const at = input.at || new Date().toISOString()
  const delivery = {
    id: input.id || newId('del'),
    description: oneLine(input.description || '', 3000),
    artifacts: Array.isArray(input.artifacts) ? input.artifacts.map(item => oneLine(item, 500)).filter(Boolean).slice(0, 50) : [],
    dispatchId: input.dispatchId || null,
    submittedBy: input.submittedBy || null,
    at,
  }
  if (!delivery.description && !delivery.artifacts.length) throw new Error('交付必须包含说明或产物引用')
  appendEvent(projectRoot, { type: 'order.delivery', at, orderId, version: version.version, delivery })
  return getOrder(projectRoot, orderId)
}

function reviewOrder(projectRoot, orderId, input = {}) { return withLedgerLock(projectRoot, () => reviewOrderUnlocked(projectRoot, orderId, input)) }
function reviewOrderUnlocked(projectRoot, orderId, input) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  const requested = input.version === undefined || input.version === null ? order.currentVersion : Number(input.version)
  const version = order.versions.find(item => item.version === requested)
  if (!version) throw new Error('找不到工作单版本：' + requested)
  if (version.version !== order.currentVersion) throw new Error('旧版本只读，验收只针对当前版本')
  if (version.status !== 'submitted') throw new Error('只有已提交交付的当前版本可以验收')
  const rawDecision = String(input.decision || '').toLowerCase()
  const decision = rawDecision === 'accept' || rawDecision === 'accepted' ? 'accept' : rawDecision === 'reject' || rawDecision === 'rejected' ? 'reject' : null
  if (!decision) throw new Error('验收决定必须是 accept 或 reject')
  const reason = oneLine(input.reason || '', 2000)
  if (decision === 'reject' && !reason) throw new Error('退回必须填写原因')
  const blocking = findBlockingGate(projectRoot, { workOrderId: order.id, taskId: order.taskId })
  if (blocking) throw new Error('存在未解决的决策门（' + blocking.id + '）：' + (blocking.reason || blocking.question) + '。冻结/接管期间不能验收。')
  const at = input.at || new Date().toISOString()
  const review = { decision, reason, actor: input.actor || null, at }
  let nextVersion = null
  if (decision === 'reject') {
    nextVersion = {
      version: version.version + 1,
      title: version.title,
      brief: version.brief,
      acceptance: version.acceptance,
      steps: version.steps.map(step => ({ ...step, status: 'pending' })),
      status: 'open',
      createdAt: at,
      createdBy: input.actor || null,
      revisionReason: reason,
      supersedes: version.version,
      deliveries: [],
      review: null,
    }
  }
  appendEvent(projectRoot, { type: 'order.reviewed', at, orderId, version: version.version, review, nextVersion })
  return getOrder(projectRoot, orderId)
}

function withLedgerLock(projectRoot, work) {
  const file = resolveLedgerPath(projectRoot)
  if (!file) throw new Error('当前没有项目目录，无法锁定编排账本')
  const lockFile = file + '.lock'
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const started = Date.now()
  let fd = null
  while (fd === null) {
    try { fd = fs.openSync(lockFile, 'wx') } catch (error) {
      if (!error || error.code !== 'EEXIST') throw error
      try {
        if (Date.now() - fs.statSync(lockFile).mtimeMs > 30000) { fs.rmSync(lockFile, { force: true }); continue }
      } catch {}
      if (Date.now() - started > 2000) throw new Error('编排账本正被另一个操作占用，请稍后重试')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    try { fs.writeFileSync(fd, String(process.pid)) } catch {}
    return work()
  } finally {
    try { fs.closeSync(fd) } catch {}
    try { fs.rmSync(lockFile, { force: true }) } catch {}
  }
}

function listResumeGrants(projectRoot, options = {}) {
  return snapshot(projectRoot).resumeGrants.filter(grant => !options.orderId || grant.orderId === options.orderId)
}

function grantSingleResume(projectRoot, input = {}) {
  if (input.confirmed !== true) throw new Error('单次续跑必须由用户明确开启，只有确认后才能设置 confirmed=true')
  return withLedgerLock(projectRoot, () => {
    const order = getOrder(projectRoot, input.orderId)
    if (!order) throw new Error('找不到工作单：' + (input.orderId || ''))
    if (order.status === 'accepted') throw new Error('已通过的工作单不需要续跑')
    if (input.version !== undefined && input.version !== null && Number(input.version) !== order.currentVersion) throw new Error('工作单版本已变化，请刷新后重新确认单次续跑')
    if (listResumeGrants(projectRoot, { orderId: order.id }).some(grant => grant.status === 'pending')) throw new Error('该工作单已有待领取的单次续跑授权')
    const at = input.at || new Date().toISOString()
    const grant = {
      id: input.id || newId('grant'), orderId: order.id, version: order.currentVersion,
      createdAt: at, actor: input.actor || null, reason: oneLine(input.reason || '', 500),
    }
    appendEvent(projectRoot, { type: 'resume.granted', at, grant })
    return listResumeGrants(projectRoot).find(item => item.id === grant.id)
  })
}

function claimSingleResume(projectRoot, grantId, input = {}) {
  return withLedgerLock(projectRoot, () => {
    const grant = listResumeGrants(projectRoot).find(item => item.id === grantId)
    if (!grant) throw new Error('找不到单次续跑授权：' + (grantId || ''))
    if (grant.status === 'invalidated') throw new Error('工作单版本已变化，单次续跑失效，请重新人工确认')
    if (grant.status !== 'pending') throw new Error('单次续跑授权已领取，不能再次使用')
    const order = getOrder(projectRoot, grant.orderId)
    if (!order) throw new Error('找不到授权对应的工作单')
    if (order.currentVersion !== grant.version) throw new Error('工作单版本已变化，单次续跑失效，请重新人工确认')
    if (order.status !== 'open') throw new Error('工作单当前不是待执行状态（' + order.status + '），维持手动')
    const blocking = findBlockingGate(projectRoot, { workOrderId: order.id, taskId: order.taskId })
    if (blocking) throw new Error('仍有暂停原因未解除（gateId=' + blocking.id + '），维持手动')
    if (activeOrderDispatches(projectRoot, order.id).length) throw new Error('工作单仍有在途或结果不明的派发，维持手动')
    const version = order.versions.find(item => item.version === order.currentVersion)
    const next = version && (version.steps || []).find(step => step.status !== 'done')
    if (!next) throw new Error('没有可继续的未完成步骤，维持手动')
    if (input.stepId && input.stepId !== next.id) throw new Error('只能从下一步开始：' + next.id)
    const platformId = input.platformId || order.assignee || null
    if (!platformId) throw new Error('未指定执行平台，维持手动')
    if (Array.isArray(input.availablePlatforms) && !input.availablePlatforms.includes(platformId)) throw new Error('目标平台当前不可用，维持手动')
    const targetProblem = assertOrderDispatchTarget(projectRoot, { workOrderId: order.id, workOrderVersion: order.currentVersion, platformId, stepId: next.id })
    if (targetProblem) throw new Error(targetProblem)
    const at = input.at || new Date().toISOString()
    appendEvent(projectRoot, { type: 'resume.claimed', at, id: grant.id, actor: input.actor || null, stepId: next.id, platformId, version: order.currentVersion })
    return listResumeGrants(projectRoot).find(item => item.id === grant.id)
  })
}
function activeOrderDispatches(projectRoot, orderId) {
  return snapshot(projectRoot).dispatches.filter(dispatch => dispatch.workOrderId === orderId && ['pending', 'sent', 'running', 'uncertain', 'timedOut'].includes(dispatch.status))
}
function stopRequestById(order, requestId) {
  return (Array.isArray(order && order.stopRequests) ? order.stopRequests : []).find(item => item.id === requestId) || null
}
// A stop request/confirmation covers the execution platform it was recorded for.
// The work-order version is retained only for audit: a new version does not
// silently release a platform the user confirmed as stopped. After a transfer to
// another platform the old platform's records stay as history and stop blocking.
function activeStopRequest(order, requestId) {
  if (!order) return null
  const epoch = Array.isArray(order.transfers) ? order.transfers.length : 0
  const active = (Array.isArray(order.stopRequests) ? order.stopRequests : []).filter(request =>
    request.orderId === order.id &&
    request.platformId === order.assignee &&
    Number(request.epoch) === epoch &&
    ['requested', 'confirmed'].includes(request.status)
  )
  if (requestId) return active.find(request => request.id === requestId) || null
  return active[active.length - 1] || null
}
function confirmedStopRequest(order, requestId) {
  const request = activeStopRequest(order, requestId)
  return request && request.status === 'confirmed' ? request : null
}

function auditExternalReceipt(projectRoot, input = {}) { return withLedgerLock(projectRoot, () => auditExternalReceiptUnlocked(projectRoot, input)) }
function auditExternalReceiptUnlocked(projectRoot, input) {
  if (!projectRoot) throw new Error('当前没有项目目录，不能审计外部回执')
  const at = input.at || new Date().toISOString()
  const auditId = input.id || newId('rcpt')
  const dispatchId = oneLine(input.dispatchId || '', 120)
  const state = snapshot(projectRoot)
  const dispatch = dispatchId ? state.dispatches.find(item => item.id === dispatchId) : null
  const outcome = ['delivered', 'failed', 'running', 'uncertain'].includes(input.outcome) ? input.outcome : null
  let reason = ''
  let accepted = false
  if (!dispatchId) reason = '缺少 dispatchId'
  else if (!dispatch) reason = '找不到对应派发'
  else if (!outcome) reason = '无效回执结果'
  else if (['delivered', 'failed', 'cancelled'].includes(dispatch.status)) reason = '派发已终结，重复或迟到回执只入审计'
  else {
    const order = dispatch.workOrderId ? getOrder(projectRoot, dispatch.workOrderId) : null
    if (dispatch.workOrderId && !order) reason = '找不到回执对应的工作单'
    else if (dispatch.workOrderId && String(input.workOrderId || '') !== dispatch.workOrderId) reason = '工作单 ID 与派发上下文不符'
    else if (dispatch.workOrderVersion !== null && dispatch.workOrderVersion !== undefined && Number(input.workOrderVersion) !== Number(dispatch.workOrderVersion)) reason = '工作单版本与派发上下文不符'
    else if (dispatch.stepId && String(input.stepId || '') !== String(dispatch.stepId)) reason = '步骤与派发上下文不符'
    else if (order && order.status === 'accepted') reason = '工作单已通过验收，迟到回执只入审计'
    else if (order && (order.currentVersion !== Number(input.workOrderVersion) || (order.assignee && order.assignee !== dispatch.platformId))) reason = '工作单已进入新版本或已转交，旧回执只入审计'
    else { accepted = true; reason = 'receipt accepted' }
  }
  const event = {
    type: 'receipt.audit', at, auditId, dispatchId, accepted, reason, outcome,
    workOrderId: input.workOrderId || null,
    workOrderVersion: input.workOrderVersion === undefined ? null : input.workOrderVersion,
    stepId: input.stepId || null,
    sessionId: input.sessionId || null,
    source: input.source || null,
    actor: input.actor || null,
    message: oneLine(input.message || '', 1000),
    status: accepted ? outcome : null,
    recoveryBlocked: input.recoveryBlocked === true ? true : null,
    baselineAgentIds: Array.isArray(input.baselineAgentIds) ? input.baselineAgentIds.slice(0, 200).map(value => String(value || '')).filter(Boolean) : null,
  }
  appendEvent(projectRoot, event)
  const updated = accepted ? snapshot(projectRoot).dispatches.find(item => item.id === dispatchId) : null
  return { auditId, accepted, reason, status: accepted ? outcome : null, dispatch: updated || null }
}

function manualDelivery(projectRoot, orderId, input = {}) { return withLedgerLock(projectRoot, () => manualDeliveryUnlocked(projectRoot, orderId, input)) }
function manualDeliveryUnlocked(projectRoot, orderId, input) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  if (order.status === 'accepted') throw new Error('已通过的工作单只读')
  if (input.confirmed !== true) throw new Error('人工投递必须有用户明确确认，只有确认后才能设置 confirmed=true')
  const version = order.versions.find(item => item.version === (input.version === undefined || input.version === null ? order.currentVersion : Number(input.version)))
  if (!version) throw new Error('找不到工作单版本')
  if (version.version !== order.currentVersion) throw new Error('旧版本只读，不能追加人工投递')
  if (version.status === 'accepted' || version.status === 'rejected') throw new Error('已验收/已退回的版本只读')
  const at = input.at || new Date().toISOString()
  const description = oneLine(input.description || '', 3000)
  const artifacts = Array.isArray(input.artifacts) ? input.artifacts.map(item => oneLine(item, 500)).filter(Boolean).slice(0, 50) : []
  if (!description && !artifacts.length) throw new Error('人工投递必须包含说明或产物引用')
  const delivery = {
    id: input.id || newId('del'), description, artifacts, dispatchId: null, submittedBy: input.actor || 'user',
    channel: 'manual', receiptType: 'manual-confirmation', manualCredential: 'user-confirmed', at,
  }
  appendEvent(projectRoot, { type: 'order.delivery', at, orderId, version: version.version, delivery })
  return getOrder(projectRoot, orderId)
}
function setOrderStep(projectRoot, orderId, input = {}) { return withLedgerLock(projectRoot, () => setOrderStepUnlocked(projectRoot, orderId, input)) }
function setOrderStepUnlocked(projectRoot, orderId, input) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  if (order.status === 'accepted') throw new Error('已通过的工作单步骤只读')
  const version = order.versions.find(item => item.version === order.currentVersion)
  if (!version) throw new Error('找不到当前工作单版本')
  if (input.version !== undefined && input.version !== null && Number(input.version) !== order.currentVersion) throw new Error('工作单版本已变化（当前 v' + order.currentVersion + '，请求 v' + input.version + '），步骤状态未写入')
  if (version.status === 'accepted' || version.status === 'rejected') throw new Error('已验收/已退回的版本步骤只读')
  const step = version.steps.find(item => item.id === String(input.stepId || ''))
  if (!step) throw new Error('找不到步骤：' + (input.stepId || ''))
  const status = ['pending', 'in_progress', 'done', 'blocked'].includes(input.status) ? input.status : null
  if (!status) throw new Error('步骤状态必须是 pending / in_progress / done / blocked')
  const at = input.at || new Date().toISOString()
  appendEvent(projectRoot, { type: 'order.step', at, orderId, version: version.version, stepId: step.id, status, actor: input.actor || null })
  return getOrder(projectRoot, orderId)
}
function requestOrderStop(projectRoot, orderId, input = {}) {
  return withLedgerLock(projectRoot, () => requestOrderStopUnlocked(projectRoot, orderId, input))
}

function requestOrderStopUnlocked(projectRoot, orderId, input = {}) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  if (order.status === 'accepted') throw new Error('已通过验收的工作单不需要停止')
  if (!order.assignee) throw new Error('工作单尚未分配执行平台，不需要请求停止')
  if (input.platformId && String(input.platformId) !== order.assignee) throw new Error('只能请求停止当前执行平台 ' + order.assignee)
  if (input.version !== undefined && input.version !== null && Number(input.version) !== order.currentVersion) throw new Error('工作单版本已变化，请刷新后重新请求停止')
  const existing = activeStopRequest(order)
  if (existing) return { ...existing, reused: true }
  const at = input.at || new Date().toISOString()
  const request = {
    id: input.id || newId('stop'), orderId: order.id, version: order.currentVersion, platformId: order.assignee,
    reason: oneLine(input.reason || '', 500), requestedBy: input.actor || null, at, status: 'requested', epoch: Array.isArray(order.transfers) ? order.transfers.length : 0,
  }
  appendEvent(projectRoot, { type: 'order.stop-requested', at, orderId: order.id, request })
  return activeStopRequest(getOrder(projectRoot, order.id), request.id) || request
}

function confirmOrderStop(projectRoot, orderId, input = {}) {
  return withLedgerLock(projectRoot, () => confirmOrderStopUnlocked(projectRoot, orderId, input))
}

function confirmOrderStopUnlocked(projectRoot, orderId, input = {}) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  if (input.confirmed !== true) throw new Error('确认停止必须由用户明确确认，只有确认后才能设置 confirmed=true')
  if (order.status === 'accepted') throw new Error('已通过验收的工作单不需要确认停止')
  const request = activeStopRequest(order, input.requestId || null)
  if (!request) throw new Error('没有与当前执行平台匹配的待确认停止请求，请先记录停止请求')
  if (request.status === 'confirmed') throw new Error('该停止请求已由用户确认，可直接在用户确认后转交')
  if (request.status !== 'requested') throw new Error('停止请求已失效，请重新请求')
  const at = input.at || new Date().toISOString()
  appendEvent(projectRoot, {
    type: 'order.stop-confirmed', at, orderId: order.id, requestId: request.id,
    version: order.currentVersion, platformId: order.assignee,
    confirmedBy: input.confirmedBy || input.actor || 'user', note: oneLine(input.note || '', 500),
  })
  return activeStopRequest(getOrder(projectRoot, order.id), request.id)
}

function cancelOrderStop(projectRoot, orderId, input = {}) {
  return withLedgerLock(projectRoot, () => cancelOrderStopUnlocked(projectRoot, orderId, input))
}

function cancelOrderStopUnlocked(projectRoot, orderId, input = {}) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  if (input.confirmed !== true) throw new Error('取消停止请求必须由用户明确确认，只有确认后才能设置 confirmed=true')
  const request = activeStopRequest(order, input.requestId || null)
  if (!request) throw new Error('没有与当前执行平台匹配的停止请求，无法取消')
  const at = input.at || new Date().toISOString()
  appendEvent(projectRoot, {
    type: 'order.stop-cancelled', at, orderId: order.id, requestId: request.id,
    version: order.currentVersion, platformId: order.assignee,
    cancelledBy: input.actor || 'user', reason: oneLine(input.reason || '', 500),
  })
  return stopRequestById(getOrder(projectRoot, order.id), request.id)
}
function transferPreview(projectRoot, orderId, toPlatform) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  const target = oneLine(toPlatform || '', 80)
  if (!target) throw new Error('必须指定目标平台')
  const version = order.versions.find(item => item.version === order.currentVersion) || order.versions[order.versions.length - 1]
  return {
    orderId: order.id,
    title: order.title,
    taskId: order.taskId || null,
    currentVersion: order.currentVersion,
    status: order.status,
    fromPlatform: order.assignee || null,
    toPlatform: target,
    brief: version ? version.brief : '',
    acceptance: version ? version.acceptance : '',
    steps: version ? version.steps : [],
    activeDispatches: activeOrderDispatches(projectRoot, order.id).map(dispatch => ({ id: dispatch.id, status: dispatch.status, platformId: dispatch.platformId })),
    stopRequest: activeStopRequest(order) ? { ...activeStopRequest(order) } : null,
    stopConfirmed: Boolean(confirmedStopRequest(order)),
    openGates: listGates(projectRoot, { openOnly: true }).filter(gate => !gate.workOrderId || gate.workOrderId === order.id).map(gate => ({ id: gate.id, kind: gate.kind, question: gate.question, reason: gate.reason || '' })),
  }
}

function transferOrder(projectRoot, orderId, input = {}) {
  return withLedgerLock(projectRoot, () => transferOrderUnlocked(projectRoot, orderId, input))
}

function transferOrderUnlocked(projectRoot, orderId, input = {}) {
  const order = getOrder(projectRoot, orderId)
  if (!order) throw new Error('找不到工作单：' + orderId)
  if (order.status === 'accepted') throw new Error('已通过的工作单不能再转交，请先创建新版本或新工作单')
  const target = oneLine(input.toPlatform || '', 80)
  if (!target) throw new Error('必须指定目标平台')
  if (order.assignee === target) throw new Error('目标平台与当前执行平台相同')
  // stopConfirmed=true from the caller is only a claim. A transfer needs a
  // persisted stop confirmation recorded by the AgentHub user decision flow for
  // the execution platform and version being replaced.
  let stop = null
  if (order.assignee) {
    stop = confirmedStopRequest(order, input.stopRequestId || null)
    if (!stop) {
      const pending = activeStopRequest(order, input.stopRequestId || null)
      if (pending && pending.status === 'requested') throw new Error('停止请求尚未由用户确认，不能转交')
      throw new Error('尚未由用户在 AgentHub 确认原执行平台已停止，不能转交；仅设置 stopConfirmed=true 是调用方声明，请先记录停止请求并由用户确认')
    }
  }
  const active = activeOrderDispatches(projectRoot, orderId)
  if (active.length) throw new Error('工作单仍有在途或结果不明的派发（' + active.map(dispatch => dispatch.id).join(', ') + '），先核实停止和结果后再转交')
  if (input.targetAvailable !== true) throw new Error('目标平台当前不可用，不能转交')
  if (input.confirmed !== true) throw new Error('缺少用户确认，不能转交主调度权')
  const at = input.at || new Date().toISOString()
  appendEvent(projectRoot, {
    type: 'order.transferred',
    at,
    orderId,
    fromPlatform: order.assignee || null,
    toPlatform: target,
    currentVersion: order.currentVersion,
    actor: input.actor || null,
    reason: oneLine(input.reason || '', 500),
    stopRequestId: stop ? stop.id : null,
    stopConfirmedBy: stop ? stop.confirmedBy : null,
    stopConfirmedAt: stop ? stop.confirmedAt : null,
    stopRequestedBy: stop ? stop.requestedBy : null,
    confirmedBy: input.actor || null,
    targetAvailable: true,
  })
  return getOrder(projectRoot, orderId)
}

function assertOrderDispatchTarget(projectRoot, input = {}) {
  if (!input.workOrderId) return null
  const order = getOrder(projectRoot, input.workOrderId)
  if (!order) return '找不到工作单：' + input.workOrderId
  if (input.taskId && order.taskId && String(input.taskId) !== String(order.taskId)) return '任务归属不符：工作单 ' + order.id + ' 属于任务 ' + order.taskId + '，与传入的 ' + input.taskId + ' 不一致，拒绝派发'
  if (order.status === 'accepted') return '工作单 ' + order.id + ' 已验收通过，不能再次派发；请创建新版本或新工作单'
  const version = Number(input.workOrderVersion)
  if (!input.workOrderVersion || !Number.isFinite(version) || version !== order.currentVersion) return '工作单 ' + order.id + ' 当前版本是 v' + order.currentVersion + '，派发必须显式使用这个版本，旧版本不能派发'
  if (order.assignee && input.platformId && order.assignee !== input.platformId) return '工作单 ' + order.id + ' 已交给 ' + order.assignee + '，' + input.platformId + ' 没有调度权'
  const stop = activeStopRequest(order)
  if (stop) return '工作单 ' + order.id + (stop.status === 'confirmed' ? ' 已由用户确认停止当前执行平台，等待转交；确认前不能继续派发' : ' 已请求停止当前执行平台，等待用户在 AgentHub 确认停止；确认前不能继续派发')
  if (input.stepId) {
    const current = order.versions.find(item => item.version === order.currentVersion)
    const step = current && current.steps.find(item => item.id === String(input.stepId))
    if (step && step.status === 'done') return '步骤 ' + step.id + ' 已标记完成，不重复派发；下一步请使用未完成步骤或新版本'
  }
  return null
}
function findBlockingGate(projectRoot, scope = {}) {
  let taskId = scope.taskId || null
  if (scope.workOrderId) {
    // The work order's own task is authoritative. A caller-provided taskId must
    // never redirect a task-level freeze to a different (unfrozen) task.
    const order = getOrder(projectRoot, scope.workOrderId)
    if (order && order.taskId) taskId = order.taskId
  }
  return snapshot(projectRoot).gates.find(gate => {
    if (gate.status !== 'open') return false
    // Internal design/technical choices are not user gates and must never block
    // dispatch or platform-goal progress. Genuine user decisions stay blocking.
    if (gate.kind === 'design') return false
    if (gate.workOrderId) return Boolean(scope.workOrderId) && gate.workOrderId === scope.workOrderId
    if (gate.taskId) return Boolean(taskId) && gate.taskId === taskId
    return true
  }) || null
}
function projectSummary(projectRoot, options = {}) {
  const orders = listOrders(projectRoot)
  // A cancelled order is not a valid delivery obligation. There is no cancel
  // action yet, but keep the filter explicit for future revisions.
  const valid = orders.filter(order => order.status !== 'cancelled')
  const pending = valid.filter(order => order.status !== 'accepted')
  const openGates = listGates(projectRoot, { openOnly: true })
  const ready = valid.length > 0 && pending.length === 0 && openGates.length === 0
  return {
    ready,
    total: valid.length,
    accepted: valid.length - pending.length,
    pending: pending.map(order => ({
      id: order.id, title: order.title, status: order.status, currentVersion: order.currentVersion,
      blockingGate: (findBlockingGate(projectRoot, { workOrderId: order.id, taskId: order.taskId }) || {}).id || null,
    })),
    openGates: openGates.map(gate => ({ id: gate.id, kind: gate.kind, taskId: gate.taskId || null, workOrderId: gate.workOrderId || null, question: gate.question, reason: gate.reason || '' })),
    generatedAt: ready ? (options.at || new Date().toISOString()) : null,
    summary: ready ? {
      generatedAt: options.at || new Date().toISOString(),
      orders: valid.map(order => ({
        id: order.id, title: order.title, taskId: order.taskId || null, assignee: order.assignee || null,
        acceptedVersion: order.currentVersion,
        versions: order.versions.length,
        review: (order.versions.find(version => version.version === order.currentVersion) || {}).review || null,
      })),
    } : null,
  }
}
module.exports = {
  LEDGER_RELATIVE,
  projectLedgerKey,
  prepareProjectLedger,
  resolveLedgerPath,
  hashText,
  buildDedupeKey,
  readEvents,
  snapshot,
  listDispatches,
  findLatestByDedupeKey,
  findAutoReconciledDelivery,
  beginDispatch,
  beginDispatchGuarded,
  attachDispatchHandoff,
  markDispatchSent,
  markDispatchRunning,
  finishDispatch,
  resolveDispatch,
  bindWorkerSession,
  workerSessionFor,
  listGates,
  createGate,
  resolveGate,
  getOrder,
  listOrders,
  createOrder,
  submitOrderDelivery,
  reviewOrder,
  findBlockingGate,
  projectSummary,
  auditExternalReceipt,
  manualDelivery,
  withLedgerLock,
  listResumeGrants,
  grantSingleResume,
  claimSingleResume,
  setOrderStep,
  requestOrderStop,
  confirmOrderStop,
  cancelOrderStop,
  activeStopRequest,
  transferPreview,
  transferOrder,
  assertOrderDispatchTarget,
}
