'use strict'

// Manual fallback for platform discovery. Auto-detection can miss a valid
// installation when an app lives in a non-standard folder. This module lets
// the user point at a folder or executable, verifies its Windows version
// metadata where available, and stores a per-machine override.

const fs = require('node:fs')
const path = require('node:path')
const { execFile } = require('node:child_process')

const KNOWN_PLATFORMS = {
  dsh: { name: 'DeepSeek Harness', filenames: [/^DeepSeek(?: Harness)?\.exe$/i, /^dsh\.exe$/i], metadata: /DeepSeek\s*Harness/i },
  codex: { name: 'Codex', filenames: [/^ChatGPT\.exe$/i, /^codex\.exe$/i], metadata: /ChatGPT|Codex/i },
  workbuddy: { name: 'WorkBuddy', filenames: [/^WorkBuddy(?:-app)?\.exe$/i], metadata: /WorkBuddy/i },
  doubao: { name: '豆包', filenames: [/^Doubao\.exe$/i], metadata: /豆包|Doubao/i },
}
const PLATFORM_IDS = Object.keys(KNOWN_PLATFORMS)
const SKIP_DIRECTORIES = new Set(['node_modules', '.git', 'locales', 'cache', 'gpucache', 'code cache', 'crashpad', 'logs', 'log', 'temp', 'tmp', 'vendor', 'resources', 'assets', 'share-target'])
const SKIP_EXECUTABLES = /^(unins|uninstall|update|updater|repair|crash|createdump|elevation_service|notification_helper|chrome_proxy|ffmpeg|ffplay|squirrel|setup|installer|node|python|7z|vc_redist)/i
const metadataCache = new Map()

function cleanInputPath(value) {
  let input = String(value || '').trim()
  if (input.length >= 2 && ((input.startsWith('"') && input.endsWith('"')) || (input.startsWith("'") && input.endsWith("'")))) input = input.slice(1, -1).trim()
  return input
}

function executableScore(platformId, filePath, metadata = null) {
  const def = KNOWN_PLATFORMS[platformId]
  if (!def) return 0
  const fileName = path.basename(filePath)
  const metadataName = String(metadata && (metadata.productName || metadata.fileDescription) || '').trim()
  const metadataMatch = Boolean(metadataName) && def.metadata.test(metadataName)
  const filenameMatch = def.filenames.some(pattern => pattern.test(fileName))
  if (!metadataMatch && !filenameMatch) return 0
  let score = metadataMatch ? 80 : 0
  if (filenameMatch) {
    if (platformId === 'workbuddy') score += /^WorkBuddy-app\.exe$/i.test(fileName) ? 100 : 60
    else if (platformId === 'codex') score += /^ChatGPT\.exe$/i.test(fileName) ? 100 : 70
    else if (platformId === 'dsh') score += /Harness/i.test(fileName) ? 100 : 60
    else score += 100
  }
  return score
}

function classifyPlatformExecutable(filePath, metadata = null) {
  const matches = PLATFORM_IDS.map(platformId => {
    const def = KNOWN_PLATFORMS[platformId]
    const fileName = path.basename(filePath)
    const metadataName = String(metadata && (metadata.productName || metadata.fileDescription) || '').trim()
    const metadataMatch = Boolean(metadataName) && def.metadata.test(metadataName)
    const filenameMatch = def.filenames.some(pattern => pattern.test(fileName))
    return {
      platformId,
      score: executableScore(platformId, filePath, metadata),
      matchedBy: metadataMatch && filenameMatch ? 'filename+metadata' : metadataMatch ? 'metadata' : 'filename',
    }
  }).filter(item => item.score > 0)
  matches.sort((a, b) => b.score - a.score)
  return matches[0] || null
}

function collectExecutables(inputPath) {
  const found = []
  let visited = 0
  let budget = 300
  const queue = [{ dir: inputPath, depth: 0 }]
  while (queue.length && visited < 420 && budget > 0) {
    const current = queue.shift()
    let entries = []
    try { entries = fs.readdirSync(current.dir, { withFileTypes: true }) } catch { continue }
    visited += 1
    for (const entry of entries) {
      const full = path.join(current.dir, entry.name)
      if (entry.isFile() && /\.exe$/i.test(entry.name)) {
        found.push(full)
        budget -= 1
        if (budget <= 0) break
      } else if (entry.isDirectory() && !entry.isSymbolicLink() && current.depth < 4 && !SKIP_DIRECTORIES.has(entry.name.toLowerCase())) {
        queue.push({ dir: full, depth: current.depth + 1 })
      }
    }
  }
  return found
}

function powershellMetadata(files) {
  if (!files.length) return Promise.resolve(new Map())
  const script = [
    "$ErrorActionPreference='SilentlyContinue'",
    '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)',
    '$files = $env:AGENTHUB_PLATFORM_PROBE_FILES | ConvertFrom-Json',
    '$rows = foreach ($file in $files) {',
    '  try {',
    '    $v = (Get-Item -LiteralPath $file -ErrorAction Stop).VersionInfo',
    '    [pscustomobject]@{ path = $file; productName = $v.ProductName; fileDescription = $v.FileDescription; companyName = $v.CompanyName; fileVersion = $v.FileVersion }',
    '  } catch {}',
    '}',
    'if ($rows) { $rows | ConvertTo-Json -Compress -Depth 3 }',
  ].join('; ')
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], {
      env: { ...process.env, AGENTHUB_PLATFORM_PROBE_FILES: JSON.stringify(files) },
      timeout: 20000,
      windowsHide: true,
      maxBuffer: 2 * 1024 * 1024,
    }, (error, stdout) => {
      const result = new Map()
      if (error) return resolve(result)
      let rows = []
      try { rows = JSON.parse(String(stdout || '[]').replace(/^\ufeff/, '')) } catch { return resolve(result) }
      if (!Array.isArray(rows)) rows = rows ? [rows] : []
      for (const row of rows) if (row && row.path) result.set(String(row.path), row)
      resolve(result)
    })
  })
}

async function readExecutableMetadata(filePath, options = {}) {
  const file = path.resolve(String(filePath || ''))
  const reader = typeof options.readMetadata === 'function' ? options.readMetadata : powershellMetadata
  if (typeof options.readMetadata !== 'function') {
    let stat
    try { stat = fs.statSync(file) } catch { return null }
    const key = file + '|' + stat.size + '|' + stat.mtimeMs
    if (metadataCache.has(key)) return metadataCache.get(key)
    const result = await reader([file])
    const metadata = result instanceof Map ? result.get(file) || null : result && result[file] ? result[file] : null
    metadataCache.set(key, metadata)
    return metadata
  }
  const result = await reader([file])
  return result instanceof Map ? result.get(file) || null : result && result[file] ? result[file] : null
}

async function readMetadataBatch(files, options = {}) {
  if (!files.length) return new Map()
  if (typeof options.readMetadata === 'function') {
    const rows = await options.readMetadata(files)
    return rows instanceof Map ? rows : new Map()
  }
  return powershellMetadata(files)
}

function candidateFrom(filePath, platformId, metadata, matchedBy) {
  return {
    platformId,
    platformName: KNOWN_PLATFORMS[platformId].name,
    executablePath: filePath,
    fileName: path.basename(filePath),
    productName: metadata && metadata.productName ? String(metadata.productName).trim() || null : null,
    fileDescription: metadata && metadata.fileDescription ? String(metadata.fileDescription).trim() || null : null,
    companyName: metadata && metadata.companyName ? String(metadata.companyName).trim() || null : null,
    fileVersion: metadata && metadata.fileVersion ? String(metadata.fileVersion).trim() || null : null,
    matchedBy,
  }
}

function dedupeCandidates(candidates) {
  const best = new Map()
  for (const candidate of candidates) {
    const previous = best.get(candidate.platformId)
    if (!previous || candidate.score > previous.score) best.set(candidate.platformId, candidate)
  }
  return [...best.values()].sort((a, b) => b.score - a.score)
}

async function probePlatformPath(inputPath, options = {}) {
  const cleaned = cleanInputPath(inputPath)
  if (!cleaned) return { ok: false, error: '请输入安装文件夹或 .exe 文件路径', candidates: [] }
  const resolved = path.resolve(cleaned)
  let stat
  try { stat = fs.statSync(resolved) } catch { return { ok: false, inputPath: resolved, error: '路径不存在或无法读取', candidates: [] } }
  if (stat.isFile()) {
    if (!/\.exe$/i.test(resolved)) return { ok: false, inputPath: resolved, error: '请选择 .exe 文件或安装文件夹', candidates: [] }
    const metadata = await readExecutableMetadata(resolved, options)
    const matched = classifyPlatformExecutable(resolved, metadata)
    if (!matched) return { ok: false, inputPath: resolved, error: '该程序不是当前受支持的 AI 平台', candidates: [] }
    return { ok: true, inputPath: resolved, candidates: [candidateFrom(resolved, matched.platformId, metadata, matched.matchedBy)] }
  }
  if (!stat.isDirectory()) return { ok: false, inputPath: resolved, error: '请输入安装文件夹或 .exe 文件路径', candidates: [] }
  const executables = collectExecutables(resolved)
  if (!executables.length) return { ok: false, inputPath: resolved, error: '该文件夹中没有找到 .exe 文件', candidates: [] }
  const direct = executables.map(filePath => {
    const matched = classifyPlatformExecutable(filePath, null)
    return matched ? { filePath, platformId: matched.platformId, score: matched.score } : null
  }).filter(Boolean).slice(0, 8)
  const matchedFiles = direct.length ? direct.map(item => item.filePath) : executables.filter(filePath => !SKIP_EXECUTABLES.test(path.basename(filePath))).slice(0, 24)
  const metadataMap = await readMetadataBatch(matchedFiles, options)
  const candidates = []
  for (const filePath of matchedFiles) {
    const metadata = metadataMap.get(filePath) || null
    const matched = classifyPlatformExecutable(filePath, metadata)
    if (!matched) continue
    candidates.push({ ...candidateFrom(filePath, matched.platformId, metadata, matched.matchedBy), score: matched.score })
  }
  const deduped = dedupeCandidates(candidates)
  if (!deduped.length) return { ok: false, inputPath: resolved, candidates: [], error: '该文件夹下没有识别到受支持的 AI 平台' }
  return { ok: true, inputPath: resolved, candidates: deduped.map(({ score, ...item }) => item) }
}

function readPlatformPathOverrides(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    const result = {}
    for (const platformId of PLATFORM_IDS) {
      const value = typeof data[platformId] === 'string' ? data[platformId].trim() : ''
      if (!value) continue
      try { if (fs.statSync(value).isFile()) result[platformId] = path.resolve(value) } catch {}
    }
    return result
  } catch { return {} }
}

function writePlatformPathOverrides(file, overrides) {
  const result = {}
  if (overrides && typeof overrides === 'object') {
    for (const platformId of PLATFORM_IDS) {
      const value = typeof overrides[platformId] === 'string' ? overrides[platformId].trim() : ''
      if (!value) continue
      try { if (fs.statSync(value).isFile()) result[platformId] = path.resolve(value) } catch {}
    }
  }
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temp = file + '.tmp-' + process.pid + '-' + Date.now()
  try {
    fs.writeFileSync(temp, JSON.stringify(result, null, 2) + '\n', 'utf8')
    fs.renameSync(temp, file)
  } finally {
    try { if (fs.existsSync(temp)) fs.rmSync(temp, { force: true }) } catch {}
  }
  return result
}

module.exports = {
  KNOWN_PLATFORMS,
  PLATFORM_IDS,
  classifyPlatformExecutable,
  executableScore,
  collectExecutables,
  readExecutableMetadata,
  probePlatformPath,
  readPlatformPathOverrides,
  writePlatformPathOverrides,
}
