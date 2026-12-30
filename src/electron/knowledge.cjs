'use strict'

// Read-only catalogs for the AgentHub rules and skill library. These files are
// the source of truth in the AgentHub folder; AgentHub Console never edits them.

const fs = require('node:fs')
const path = require('node:path')
const os = require('node:os')
const crypto = require('node:crypto')
const { execFileSync } = require('node:child_process')

const PLATFORM_NAMES = { dsh: 'DeepSeek Harness', codex: 'Codex', workbuddy: 'WorkBuddy', doubao: '豆包' }

const RULE_CATEGORY = {
  '通用规则与口径 v1.md': '总则',
  'profile.md': '协作与角色',
  'decisions.md': '协作与角色',
  'glossary.md': '术语',
  '资料库与展示-口径-20261203.md': '数据与知识库',
  'collaboration.md': '协作与角色',
  'contract.md': '协作与角色',
  'autonomy.md': '协作与角色',
  'feedback-decomposition.md': '协作与角色',
  'review-loop.md': '协作与角色',
  'relay.md': '协作与角色',
  'project-playbook.md': '协作与角色',
  'coding-principles.md': '工程与代码',
  'toolchain.md': '工程与代码',
  'storage-policy.md': '工程与代码',
  'file-ops.md': '工程与代码',
  'github-private-repos.md': '工程与代码',
  'mermaid.md': '工程与代码',
  'design-language.md': '界面与设计',
  'design.md': '界面与设计',
  'prd-standard.md': '需求与文档',
  'task-classification.md': '需求与文档',
  'business-context.md': '业务与数据',
  'data-intake.md': '业务与数据',
  'runtime-memory.md': '运行与内存',
}

function sha256(text) { return crypto.createHash('sha256').update(text).digest('hex') }
function existsDirectory(value) { try { return Boolean(value) && fs.statSync(value).isDirectory() } catch { return false } }
function existsFile(value) { try { return Boolean(value) && fs.statSync(value).isFile() } catch { return false } }

function resolveAgentHubHome(projectRoot) {
  const candidates = []
  if (process.env.AGENTHUB_HOME) candidates.push(path.resolve(process.env.AGENTHUB_HOME))
  if (projectRoot) candidates.push(path.resolve(projectRoot, '..', '..', '..', '..'))
  return candidates.find(candidate => existsDirectory(path.join(candidate, '通用', '规则')) && existsDirectory(path.join(candidate, '通用', '技能'))) ||
    candidates.find(candidate => existsDirectory(candidate)) || null
}

function resolveSkillLibrary(projectRoot, explicit) {
  const candidates = []
  if (explicit) candidates.push(path.resolve(explicit))
  if (process.env.AGENTHUB_SKILL_LIBRARY) candidates.push(path.resolve(process.env.AGENTHUB_SKILL_LIBRARY))
  const home = resolveAgentHubHome(projectRoot)
  if (home) candidates.push(path.join(home, '通用', '技能'))
  if (projectRoot) candidates.push(path.resolve(projectRoot, '..', '..', '..', '..', '通用', '技能'))
  return candidates.find(existsDirectory) || null
}

function parseFrontMatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  const fields = {}
  if (!match) return { fields, body: text }
  for (const line of match[1].split(/\r?\n/)) {
    const index = line.indexOf(':')
    if (index < 0) continue
    fields[line.slice(0, index).trim()] = line.slice(index + 1).trim().replace(/^['"]|['"]$/g, '')
  }
  return { fields, body: text.slice(match[0].length) }
}

function titleFrom(text, fallback) {
  const match = /^#\s+(.+)$/m.exec(text)
  return match ? match[1].trim() : fallback
}

function readCatalogFile(root, file, extra, maxBytes = 160000) {
  let stat
  try { stat = fs.statSync(file) } catch { return null }
  if (!stat.isFile() || stat.size > maxBytes) return null
  let content = ''
  try { content = fs.readFileSync(file, 'utf8') } catch { return null }
  return {
    ...extra,
    name: path.basename(file),
    title: titleFrom(content, path.basename(file).replace(/\.md$/i, '')),
    content,
    size: stat.size,
    updatedAt: stat.mtime.toISOString(),
    sha256: sha256(content),
  }
}

function listRules(projectRoot) {
  const home = resolveAgentHubHome(projectRoot)
  if (!home) return { home: null, rulesRoot: null, rulesVersion: null, rules: [], platformRules: [] }
  const rulesRoot = path.join(home, '通用', '规则')
  const rules = []
  const scopes = [
    { dir: rulesRoot, scope: '总则', label: '通用规则与口径' },
    { dir: path.join(rulesRoot, 'instructions'), scope: '指令', label: '通用硬规则 / instructions' },
    { dir: path.join(rulesRoot, 'projects'), scope: '项目规则', label: '项目专用规则' },
  ]
  for (const item of scopes) {
    if (!existsDirectory(item.dir)) continue
    let entries = []
    try { entries = fs.readdirSync(item.dir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      if (!entry.isFile() || !/\.md$/i.test(entry.name)) continue
      if (/\.bak/i.test(entry.name)) continue
      const rel = path.relative(rulesRoot, path.join(item.dir, entry.name)).replace(/\\/g, '/')
      const file = readCatalogFile(rulesRoot, path.join(item.dir, entry.name), { id: 'rule:' + rel, scope: item.scope, scopeLabel: item.label, relativePath: rel })
      if (file) {
        file.category = RULE_CATEGORY[path.basename(item.dir === rulesRoot ? entry.name : path.join(item.dir, entry.name))] || RULE_CATEGORY[entry.name] || '其他'
        rules.push(file)
      }
    }
  }
  const order = { '总则': 0, '指令': 1, '项目规则': 2 }
  rules.sort((a, b) => (order[a.scope] - order[b.scope]) || a.title.localeCompare(b.title, 'zh-CN'))

  const platformRules = []
  const platformRoot = path.join(home, '平台')
  if (existsDirectory(platformRoot)) {
    let platforms = []
    try { platforms = fs.readdirSync(platformRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()) } catch {}
    for (const platform of platforms) {
      const platformDir = path.join(platformRoot, platform.name)
      let projects = []
      try { projects = fs.readdirSync(platformDir, { withFileTypes: true }).filter(entry => entry.isDirectory()) } catch { continue }
      for (const project of projects) {
        for (const filename of ['AGENTS.md', 'CLAUDE.md', 'rules.md']) {
          const file = path.join(platformDir, project.name, filename)
          if (!existsFile(file)) continue
          const rel = path.relative(home, file).replace(/\\/g, '/')
          const item = readCatalogFile(home, file, {
            id: 'platform-rule:' + rel,
            platformId: platform.name,
            platformName: PLATFORM_NAMES[platform.name] || platform.name,
            project: project.name,
            scope: '平台项目规则',
            scopeLabel: platform.name + ' / ' + project.name,
            relativePath: rel,
            category: '平台项目规则',
          })
          if (item) platformRules.push(item)
        }
      }
    }
  }
  platformRules.sort((a, b) => (a.platformId + a.project + a.name).localeCompare(b.platformId + b.project + b.name, 'zh-CN'))
  const versionFile = path.join(rulesRoot, 'VERSION')
  let rulesVersion = null
  if (existsFile(versionFile)) { try { rulesVersion = fs.readFileSync(versionFile, 'utf8').trim() } catch {} }
  return { home, rulesRoot, rulesVersion, rules, platformRules }
}

function discoverSkillFiles(library, maxDepth = 5) {
  if (!existsDirectory(library)) return []
  const found = []
  const visit = (dir, depth) => {
    const skillFile = path.join(dir, 'SKILL.md')
    if (existsFile(skillFile)) {
      found.push({ dir, file: skillFile, relativeDir: path.relative(library, dir).replace(/\\/g, '/') })
      return
    }
    if (depth >= maxDepth) return
    let children = []
    try { children = fs.readdirSync(dir, { withFileTypes: true }).filter(entry => entry.isDirectory()) } catch { return }
    for (const child of children) {
      if (child.name.startsWith('.') || child.name === 'node_modules' || child.name === '_skipped') continue
      visit(path.join(dir, child.name), depth + 1)
    }
  }
  visit(library, 0)
  return found
}

function listSkills(projectRoot, explicit) {
  const library = resolveSkillLibrary(projectRoot, explicit)
  if (!library) return { library: null, skills: [] }
  const entries = discoverSkillFiles(library)
  entries.sort((a, b) => (a.relativeDir.length - b.relativeDir.length) || a.relativeDir.localeCompare(b.relativeDir, 'zh-CN'))
  const seenNames = new Set()
  const skills = []
  for (const entry of entries) {
    const dir = entry.dir
    const folder = path.basename(dir)
    const raw = fs.readFileSync(entry.file, 'utf8')
    const parsed = parseFrontMatter(raw)
    const description = String(parsed.fields.description || '').trim()
    const name = String(parsed.fields.name || folder).trim() || folder
    if (seenNames.has(name)) continue
    seenNames.add(name)
    let size = raw.length
    try { size = fs.statSync(entry.file).size } catch {}
    const files = []
    const walk = (from, prefix) => {
      let children = []
      try { children = fs.readdirSync(from, { withFileTypes: true }) } catch { return }
      for (const child of children) {
        if (child.name.startsWith('.')) continue
        const rel = prefix ? prefix + '/' + child.name : child.name
        if (child.isDirectory()) walk(path.join(from, child.name), rel)
        else if (child.isFile()) files.push(rel)
      }
    }
    walk(dir, '')
    const LIMIT = 200000
    const truncated = raw.length > LIMIT
    skills.push({
      id: 'skill:' + entry.relativeDir,
      name,
      folder,
      description,
      content: truncated ? raw.slice(0, LIMIT) : raw,
      truncated,
      relativePath: entry.relativeDir + '/SKILL.md',
      source: dir,
      size,
      files,
      updatedAt: (() => { try { return fs.statSync(entry.file).mtime.toISOString() } catch { return null } })(),
      sha256: sha256(raw),
    })
  }
  skills.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return { library, skills }
}


function listProjectArtifacts(projectRoot, options = {}) {
  if (!projectRoot) return []
  const root = path.join(projectRoot, 'artifacts')
  if (!existsDirectory(root)) return []
  const limit = Math.max(1, Math.min(80, Number(options.limit) || 30))
  const owners = new Set(['dsh', 'codex', 'workbuddy', 'doubao'])
  const files = []
  const walk = (dir, rel, depth) => {
    if (depth > 5) return
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const childRel = rel ? rel + '/' + entry.name : entry.name
      const child = path.join(dir, entry.name)
      if (entry.isDirectory()) { walk(child, childRel, depth + 1); continue }
      if (!entry.isFile()) continue
      let stat
      try { stat = fs.statSync(child) } catch { continue }
      const segments = childRel.split('/')
      files.push({
        name: entry.name,
        relativePath: 'artifacts/' + childRel,
        owner: owners.has(segments[0]) ? segments[0] : '',
        taskId: segments.find(segment => /^T-\d+$/i.test(segment)) || null,
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
      })
    }
  }
  walk(root, '', 0)
  files.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  return files.slice(0, limit)
}
function findPython() {
  const candidates = [
    process.env.AGENTHUB_PYTHON,
    path.join(os.homedir(), '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    'python.exe',
    'python3',
  ].filter(Boolean)
  return candidates
}

function saveRule(projectRoot, relativePath, content, baseSha256) {
  const home = resolveAgentHubHome(projectRoot)
  if (!home) throw new Error('找不到 AgentHub 目录')
  const rulesRoot = path.join(home, '通用', '规则')
  const rel = String(relativePath || '').replace(/\\/g, '/').trim()
  if (!rel || path.isAbsolute(rel) || rel.includes('..') || !/\.md$/i.test(rel) || /\.bak/i.test(rel)) throw new Error('无效的规则路径')
  const target = path.resolve(rulesRoot, rel)
  if (!target.startsWith(rulesRoot + path.sep)) throw new Error('规则路径超出规则目录')
  if (!existsFile(target)) throw new Error('找不到规则文件：' + rel)
  const current = fs.readFileSync(target, 'utf8')
  if (baseSha256 && sha256(current) !== baseSha256) throw new Error('规则已被其他进程修改，请刷新后再编辑')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backup = target + '.bak-' + stamp
  fs.copyFileSync(target, backup)
  const next = content.endsWith('\n') ? content : content + '\n'
  const temp = target + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  fs.writeFileSync(temp, next, 'utf8')
  try { fs.renameSync(temp, target) } catch (error) { try { fs.rmSync(temp, { force: true }) } catch {}; throw error }
  const script = path.join(home, 'bin', 'hub.py')
  let render = { ok: false, error: null }
  if (existsFile(script)) {
    const errors = []
    for (const python of findPython()) {
      try {
        execFileSync(python, [script, 'render'], {
          env: { ...process.env, AGENTHUB_HOME: home },
          encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        })
        render = { ok: true, error: null }
        break
      } catch (error) {
        errors.push(python + ': ' + (error && error.message ? error.message : String(error)))
      }
    }
    if (!render.ok) render.error = errors.slice(-2).join('；') || '无法运行规则生成器'
  } else {
    render.error = '找不到 hub.py，无法重新生成平台规则'
  }
  return { ok: true, relativePath: rel, backup: path.relative(home, backup).replace(/\\/g, '/'), render }
}
function listSkillAssignments(activityDir, projectId = null) {
  if (!activityDir) return []
  // Without a current project there is nothing to attribute a history request
  // to. Returning the cross-project list (or unowned legacy records) here would
  // let the skills page surface another project's dispatch history, so we
  // return an empty list and keep the generic skill catalog separate.
  const scope = projectId ? String(projectId) : ''
  if (!scope) return []
  const file = path.join(activityDir, 'skill-assignments.jsonl')
  if (!existsFile(file)) return []
  let lines = []
  try {
    const content = fs.readFileSync(file, 'utf8')
    lines = content.split(/\r?\n/).filter(Boolean)
  } catch { return [] }
  const records = []
  for (const line of lines) {
    try {
      const record = JSON.parse(line)
      if (!record || typeof record !== 'object') continue
      // Older records have no projectId; do not attribute them to a project.
      if (String(record.projectId || '') !== scope) continue
      records.push(record)
    } catch {}
  }
  return records.slice(-40).reverse()
}

function readConversationEvents(activityDir, conversationId, limit = 200) {
  if (!activityDir) return []
  const safe = String(conversationId || '')
  if (!/^[A-Za-z0-9_-]{1,120}$/.test(safe)) return []
  const file = path.join(activityDir, 'conversations', safe + '.jsonl')
  if (!existsFile(file)) return []
  let lines = []
  try { lines = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).slice(-Math.max(1, Math.min(500, Number(limit) || 200))) }
  catch { return [] }
  const records = []
  for (const line of lines) {
    try {
      const record = JSON.parse(line)
      if (record && typeof record === 'object') records.push(record)
    } catch {}
  }
  return records
}
function getKnowledge(projectRoot, activityDir, projectId = null) {
  const rules = listRules(projectRoot)
  const skills = listSkills(projectRoot)
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    agentHubHome: rules.home,
    rulesRoot: rules.rulesRoot,
    rulesVersion: rules.rulesVersion,
    rules: rules.rules,
    platformRules: rules.platformRules,
    skillLibrary: skills.library,
    skills: skills.skills,
    skillAssignments: listSkillAssignments(activityDir, projectId),
  }
}

module.exports = { getKnowledge, listRules, listSkills, listSkillAssignments, readConversationEvents, saveRule, listProjectArtifacts, resolveAgentHubHome, resolveSkillLibrary, parseFrontMatter, discoverSkillFiles }
