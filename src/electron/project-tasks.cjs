'use strict'

// Read-only view of the AgentHub bus project task board. The desktop task room
// owns its own workspace.json; these cards are the long-lived project ledger
// and must never be duplicated into that store.

const fs = require('node:fs')
const path = require('node:path')

function parseFrontMatter(text) {
  const normalized = String(text || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?/)
  if (!match) return { fields: {}, body: normalized }
  const fields = {}
  for (const line of match[1].split('\n')) {
    const item = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (item) fields[item[1]] = item[2].trim().replace(/^['\"]|['\"]$/g, '')
  }
  return { fields, body: normalized.slice(match[0].length) }
}

function parseSections(body) {
  const sections = []
  let current = null
  for (const line of String(body || '').split('\n')) {
    if (line.startsWith('## ')) {
      if (current && current.lines.join('\n').trim()) {
        sections.push({ heading: current.heading, body: current.lines.join('\n').trim() })
      }
      current = { heading: line.slice(3).trim(), lines: [] }
    } else if (current) {
      current.lines.push(line)
    }
  }
  if (current && current.lines.join('\n').trim()) {
    sections.push({ heading: current.heading, body: current.lines.join('\n').trim() })
  }
  return sections
}

function parseProjectTask(text, filePath = '', updatedAt = null) {
  const { fields, body } = parseFrontMatter(text)
  const heading = body.match(/^#\s+(.+)$/m)
  const id = fields.id || (filePath ? path.basename(filePath, '.md') : 'T-unknown')
  return {
    id,
    project: fields.project || '',
    assignee: fields.assignee || 'unassigned',
    status: fields.status || 'unknown',
    supersededBy: fields.superseded_by || fields.supersededBy || '',
    created: fields.created || '',
    title: heading ? heading[1].trim() : id,
    updatedAt: updatedAt || null,
    sections: parseSections(body),
  }
}

// A superseded task card remains superseded; it is resolved for completion only
// when its declared successor chain ends at a done card. Missing, non-done or
// cyclic chains stay unresolved instead of being treated as success.
function resolveTaskClosures(tasks) {
  const byId = new Map()
  for (const task of Array.isArray(tasks) ? tasks : []) {
    if (task && task.id && !byId.has(task.id)) byId.set(task.id, task)
  }
  const resolved = {}
  const unresolved = {}
  for (const task of byId.values()) {
    if (task.status !== 'superseded') continue
    const supersededBy = String(task.supersededBy || '').trim()
    if (!supersededBy) {
      unresolved[task.id] = { rawStatus: 'superseded', supersededBy: null, reason: 'successor-missing' }
      continue
    }
    const chain = [task.id]
    const seen = new Set(chain)
    let nextId = supersededBy
    let next = byId.get(nextId)
    let reason = null
    while (next) {
      if (seen.has(next.id)) { reason = 'successor-cycle'; break }
      seen.add(next.id)
      chain.push(next.id)
      if (next.status === 'done') break
      if (next.status !== 'superseded') { reason = 'successor-not-done'; break }
      const further = String(next.supersededBy || '').trim()
      if (!further) { reason = 'successor-chain-unresolved'; break }
      nextId = further
      next = byId.get(nextId)
    }
    if (!next && !reason) reason = 'successor-missing'
    if (reason) {
      unresolved[task.id] = { rawStatus: 'superseded', supersededBy, chain, reason }
      continue
    }
    resolved[task.id] = {
      resolution: 'superseded_by_continuation',
      supersededBy,
      resolvedBy: next.id,
      chain,
      rawStatus: 'superseded',
    }
  }
  return { resolved, unresolved }
}

function findProjectRoot() {
  const configured = process.env.AGENTHUB_PROJECT_DIR
  if (configured) {
    const root = path.resolve(configured)
    return fs.existsSync(path.join(root, 'tasks')) ? root : null
  }
  // Development checkout: src/electron -> agent-hub-console -> demo-project.
  let current = __dirname
  for (let depth = 0; depth < 8; depth += 1) {
    if (fs.existsSync(path.join(current, 'tasks')) && fs.existsSync(path.join(current, 'PROJECT.md'))) return current
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function readProjectTasks() {
  const scannedAt = new Date().toISOString()
  const root = findProjectRoot()
  if (!root) {
    return {
      available: false,
      projectId: '',
      projectTitle: '',
      projectRoot: null,
      error: '未找到项目任务目录（检查 AGENTHUB_PROJECT_DIR）',
      scannedAt,
      tasks: [],
    }
  }
  const tasksDir = path.join(root, 'tasks')
  let projectId = path.basename(root)
  let projectTitle = projectId
  try {
    const projectText = fs.readFileSync(path.join(root, 'PROJECT.md'), 'utf8')
    const heading = projectText.replace(/\r\n/g, '\n').match(/^#\s+(.+)$/m)
    if (heading) projectTitle = heading[1].trim()
    const idLine = projectText.match(/项目 ID：\x60([^\x60]+)\x60/)
    if (idLine) projectId = idLine[1]
  } catch {}
  try {
    const files = fs.readdirSync(tasksDir).filter(name => name.endsWith('.md')).sort()
    const tasks = files.map(name => {
      const filePath = path.join(tasksDir, name)
      const stat = fs.statSync(filePath)
      return parseProjectTask(fs.readFileSync(filePath, 'utf8'), filePath, stat.mtime.toISOString())
    }).filter(task => task.id)
    const closures = resolveTaskClosures(tasks)
    for (const task of tasks) {
      if (closures.resolved[task.id]) task.closure = closures.resolved[task.id]
      else if (closures.unresolved[task.id]) task.unresolvedClosure = closures.unresolved[task.id]
    }
    return {
      available: true,
      projectId,
      projectTitle,
      projectRoot: root,
      error: null,
      scannedAt,
      tasks,
    }
  } catch (error) {
    return {
      available: false,
      projectId,
      projectTitle,
      projectRoot: root,
      error: '无法读取项目任务：' + error.message,
      scannedAt,
      tasks: [],
    }
  }
}

module.exports = { findProjectRoot, parseFrontMatter, parseProjectTask, parseSections, readProjectTasks, resolveTaskClosures }
