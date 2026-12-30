#!/usr/bin/env node
// Move only AgentHub test residue out of the Windows temp directory into this
// repository's archive on G:. Active runtimes and platform/user data are never
// scanned. Small process scripts/logs are archived; large reproducible copies
// and test profile copies go to a delete-staging folder for later purge.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..')
const archiveRoot = fs.existsSync(path.join(repoRoot, '..', 'archive')) ? path.resolve(repoRoot, '..', 'archive') : path.join(repoRoot, 'archive')
const args = process.argv.slice(2)
const has = name => args.includes(name)
const opt = (name, fallback) => { const i = args.indexOf(name); return i >= 0 && args[i + 1] ? args[i + 1] : fallback }
const apply = has('--apply')
const minAgeHours = Math.max(0, Number(opt('--min-age-hours', '24')) || 0)
const largeThreshold = Math.max(1, Number(opt('--large-threshold-mb', '10')) || 10) * 1024 * 1024
const extras = new Set(String(opt('--include', '')).split(',').map(s => s.trim()).filter(Boolean))
const excludes = new Set(String(opt('--exclude', '')).split(',').map(s => s.trim()).filter(Boolean))
const tempRoot = process.env.TEMP || process.env.TMP || path.join(os.homedir(), 'AppData', 'Local', 'Temp')
const now = new Date()
const pad = n => String(n).padStart(2, '0')
const runLabel = String(opt('--run-label', '')).trim()
const stamp = runLabel || (now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate()) + '_' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds()))
const keepRoot = path.join(archiveRoot, 'qa', 'c-temp-residue', stamp)
const deleteRoot = path.join(archiveRoot, '_delete-staging', stamp)
const manifestPath = path.join(keepRoot, 'manifest.json')

const exact = new Set([
  'inspect-doubao-mode.mjs', 'close-doubao-menu.mjs', 'doubao-targets.ps1',
  'inspect-workbuddy-dom.cjs', 'inventory-sizes.ps1', 'inventory-storage.ps1',
  'shortcut-target.ps1', 'check-temp-processes.ps1', 'list-agenthub-data.ps1',
  'workbuddy-path.ps1', 'workbuddy-port-check.ps1', 'status-workbuddy-check.ps1',
  'workbuddy-window-check.ps1', 'workbuddy-window-check2.ps1',
  'doubao-cap.ps1', 'doubao-path.ps1', 'doubao-exec-path.ps1', 'doubao-proc-check.ps1',
  'workbuddy-update-x64-workbuddy'
])
const patterns = [
  /^agenthub[-_]/i,
  /^ah-/i,
  /^qa.*root.*\.txt$/i,
  /^codex-artifact-session-/i,
  /^t\d+-verify-/i,
  /^read-workbuddy-.*\.cjs$/i,
  /-cap\.ps1$/i,
  /^restart-(?:doubao|workbuddy).*check.*\.ps1$/i
]
function matched(name) {
  if (excludes.has(name)) return null
  if (extras.has(name)) return 'explicit'
  if (exact.has(name)) return 'exact'
  if (patterns.some(re => re.test(name))) return 'pattern'
  return null
}
function statTree(p) {
  const files = []
  const walk = cur => {
    let entries = []
    try { entries = fs.readdirSync(cur, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(cur, e.name)
      if (e.isDirectory()) { walk(full); continue }
      try {
        const st = fs.lstatSync(full)
        files.push({ rel: path.relative(p, full).replace(/\\/g, '/'), bytes: st.size })
      } catch {}
    }
  }
  let isDirectory = false
  try { isDirectory = fs.statSync(p).isDirectory() } catch {}
  if (isDirectory) walk(p)
  else { try { const st = fs.statSync(p); files.push({ rel: '', bytes: st.size }) } catch {} }
  files.sort((a, b) => a.rel.localeCompare(b.rel))
  let bytes = 0
  for (const f of files) bytes += f.bytes
  const hash = createHash('sha256').update(files.map(f => f.rel + '\t' + f.bytes).join('\n')).digest('hex')
  return { bytes, files: files.length, hash, isDirectory }
}
function copyAndMove(source, destinationRoot, name) {
  const destination = path.join(destinationRoot, name)
  const partial = destination + '.partial-' + process.pid
  if (fs.existsSync(destination) || fs.existsSync(partial)) throw new Error('destination already exists: ' + destination)
  fs.mkdirSync(destinationRoot, { recursive: true })
  fs.cpSync(source, partial, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true, verbatimSymlinks: true })
  const before = statTree(source)
  const after = statTree(partial)
  if (before.hash !== after.hash || before.files !== after.files || before.bytes !== after.bytes) throw new Error('copy verification failed: ' + name)
  fs.renameSync(partial, destination)
  fs.rmSync(source, { recursive: true, force: false, maxRetries: 3, retryDelay: 500 })
  return { destination, copy: after }
}

const items = []
try {
  for (const e of fs.readdirSync(tempRoot, { withFileTypes: true })) {
    const reason = matched(e.name)
    if (!reason) continue
    const source = path.join(tempRoot, e.name)
    let st
    try { st = fs.statSync(source) } catch { continue }
    const ageHours = (Date.now() - st.mtimeMs) / 3600000
    if (ageHours < minAgeHours) { items.push({ name: e.name, reason, skipped: 'younger-than-min-age', ageHours: +ageHours.toFixed(2) }); continue }
    const tree = statTree(source)
    items.push({
      name: e.name, source, reason, kind: tree.isDirectory ? 'directory' : 'file',
      bytes: tree.bytes, files: tree.files, digest: tree.hash, mtime: st.mtime.toISOString(),
      ageHours: +ageHours.toFixed(2),
      disposition: tree.bytes > largeThreshold ? 'delete-staging' : 'qa-keep'
    })
  }
} catch (error) { console.error('Cannot scan temp root:', error.message); process.exit(2) }

const planned = items.filter(x => !x.skipped)
console.log(JSON.stringify({ mode: apply ? 'apply' : 'dry-run', tempRoot, keepRoot, deleteRoot, minAgeHours, largeThresholdMB: largeThreshold / 1048576, candidates: items.length, planned: planned.length, totalBytes: planned.reduce((n, x) => n + x.bytes, 0) }, null, 2))
for (const item of items) console.log(JSON.stringify(item))
if (!apply) process.exit(0)

const results = []
for (const item of planned) {
  const destinationRoot = item.disposition === 'delete-staging' ? deleteRoot : keepRoot
  try {
    const moved = copyAndMove(item.source, destinationRoot, item.name)
    results.push({ ...item, destination: moved.destination, verified: true, status: 'moved' })
  } catch (error) {
    results.push({ ...item, destination: path.join(destinationRoot, item.name), verified: false, status: 'failed', error: String(error && error.message || error) })
  }
}
const skipped = items.filter(x => x.skipped)
fs.mkdirSync(keepRoot, { recursive: true })
fs.writeFileSync(manifestPath, JSON.stringify({ generatedAt: now.toISOString(), tempRoot, keepRoot, deleteRoot, largeThresholdBytes: largeThreshold, moved: results, skipped }, null, 2) + '\n', 'utf8')
fs.writeFileSync(path.join(keepRoot, 'README.md'), [
  '# C 盘测试临时文件清理记录',
  '',
  '- 生成时间：' + now.toISOString(),
  '- 来源：' + tempRoot,
  '- 规则：AgentHub 测试脚本和小记录归档到本目录；大于 ' + (largeThreshold / 1048576) + 'MB 的可重建测试副本与测试用户数据副本移到 archive/_delete-staging/' + stamp + '/ 待删除暂存区。',
  '- 验证：每一项在删除 C 盘原件前，均核对了复制前后的相对路径、文件数和总字节哈希。',
  '- 未触碰：AgentHub 当前运行副本、平台真实用户数据、DSH 会话缓存、Node/tsx 缓存、其他应用临时文件与 codex clipboard 截图。',
  '- 完整机器清单：manifest.json。',
  ''
].join('\n'), 'utf8')
console.log(JSON.stringify({ done: true, moved: results.filter(x => x.status === 'moved').length, failed: results.filter(x => x.status === 'failed').length, manifest: manifestPath }))
const failed = results.filter(x => x.status === 'failed')
if (failed.length) { console.error(JSON.stringify(failed, null, 2)); process.exitCode = 1 }
