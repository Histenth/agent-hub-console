'use strict'

// AgentHub project library discovery. The project root is the canonical home
// for project metadata, task cards and project-scoped desktop configuration.
// This module never writes local workspace state.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { findProjectRoot } = require('./project-tasks.cjs')

function readProjectMeta(root) {
  const fallbackId = path.basename(root)
  let title = fallbackId
  let status = 'unknown'
  let description = ''
  let id = fallbackId
  try {
    const text = fs.readFileSync(path.join(root, 'PROJECT.md'), 'utf8').replace(/\r\n/g, '\n')
    const heading = text.match(/^#\s+(.+)$/m)
    if (heading) title = heading[1].trim()
    const idLine = text.match(/项目 ID[：:]\s*\x60([^\x60]+)\x60/) || text.match(/项目 ID[：:]\s*([^\s>]+)/)
    if (idLine) id = idLine[1].trim()
    const statusSection = text.match(/^##\s*状态\s*\n+([^\n]+)/m)
    if (statusSection) status = statusSection[1].trim()
    description = text.split('\n').find(line => /^[^#>-].+/.test(line)) || ''
  } catch {}
  return { id, name: id, title, status, description: description.trim().slice(0, 240), root: path.resolve(root) }
}

function resolveProjectsRoot() {
  const current = findProjectRoot()
  if (current) {
    const projectsRoot = path.dirname(current)
    if (fs.existsSync(projectsRoot)) return projectsRoot
  }
  const home = process.env.AGENTHUB_HOME ? path.resolve(process.env.AGENTHUB_HOME) : null
  if (home) {
    const candidate = path.join(home, '协作', 'bus', 'projects')
    if (fs.existsSync(candidate)) return candidate
  }
  // Development fallback: src/electron -> agent-hub-console -> demo-project
  const dev = path.resolve(__dirname, '..', '..', '..', '..')
  return fs.existsSync(dev) ? dev : null
}

function listProjects() {
  const projectsRoot = resolveProjectsRoot()
  const currentRoot = findProjectRoot()
  if (!projectsRoot) {
    return { available: false, projects: [], currentProjectId: null, projectsRoot: null, error: '未找到 AgentHub 项目库' }
  }
  let entries = []
  try {
    entries = fs.readdirSync(projectsRoot, { withFileTypes: true }).filter(entry => entry.isDirectory())
  } catch (error) {
    return { available: false, projects: [], currentProjectId: null, projectsRoot, error: '无法读取 AgentHub 项目库：' + error.message }
  }
  const projects = []
  for (const entry of entries) {
    const root = path.join(projectsRoot, entry.name)
    if (!fs.existsSync(path.join(root, 'PROJECT.md'))) continue
    const meta = readProjectMeta(root)
    projects.push({ ...meta, current: Boolean(currentRoot && path.resolve(currentRoot) === path.resolve(root)) })
  }
  projects.sort((a, b) => Number(b.current) - Number(a.current) || a.title.localeCompare(b.title, 'zh-CN'))
  const currentProjectId = projects.find(project => project.current)?.id || null
  return { available: true, projects, currentProjectId, projectsRoot, error: null }
}

function getProject(projectId) {
  const listed = listProjects()
  return listed.projects.find(project => project.id === projectId) || null
}

function currentProject() {
  const listed = listProjects()
  return listed.projects.find(project => project.current) || null
}

function slugFromName(name) {
  const ascii = String(name || '').normalize('NFKD').replace(/[^A-Za-z0-9\s-]/g, '').trim().toLowerCase().replace(/\s+/g, '-').replace(/-+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48).replace(/-+$/g, '')
  return ascii || ('project-' + crypto.randomBytes(3).toString('hex'))
}

function createProject(input) {
  const name = String(input && input.name || '').trim()
  if (!name) throw new Error('项目名称不能为空')
  if (name.length > 80) throw new Error('项目名称过长')
  const projectsRoot = resolveProjectsRoot()
  if (!projectsRoot) throw new Error('未找到 AgentHub 项目库')
  const listed = listProjects()
  if (listed.projects.some(project => project.title.trim().toLowerCase() === name.toLowerCase())) {
    throw new Error('项目名称已存在：' + name)
  }
  let id = slugFromName(name)
  let target = path.join(projectsRoot, id)
  let suffix = 1
  while (fs.existsSync(target)) {
    id = slugFromName(name) + '-' + suffix
    target = path.join(projectsRoot, id)
    suffix += 1
  }
  const temp = path.join(projectsRoot, '.creating-' + id + '-' + crypto.randomBytes(3).toString('hex'))
  try {
    fs.mkdirSync(path.join(temp, 'tasks'), { recursive: true })
    const created = new Date().toISOString()
    const description = String(input && input.description || '').trim().slice(0, 2000)
    const body = '# ' + name + '\n\n> 项目 ID：\x60' + id + '\x60\n> 创建：' + created + '\n\n## 目标\n\n' + (description || '待补充项目目标。') + '\n\n## 状态\n\nactive\n'
    fs.writeFileSync(path.join(temp, 'PROJECT.md'), body, 'utf8')
    fs.renameSync(temp, target)
    return readProjectMeta(target)
  } catch (error) {
    try { fs.rmSync(temp, { recursive: true, force: true }) } catch {}
    throw new Error('无法创建项目：' + (error && error.message ? error.message : '未知错误'))
  }
}

function renameProject(projectId, nextTitle) {
  const id = String(projectId || '').trim()
  const title = String(nextTitle ?? '').replace(/\s+/g, ' ').trim()
  if (!id) throw new Error('缺少项目 ID')
  if (!title) throw new Error('项目名称不能为空')
  if (title.length > 80) throw new Error('项目名称过长')
  const project = getProject(id)
  if (!project) throw new Error('找不到 AgentHub 项目：' + id)
  if (project.title === title) return project
  const duplicate = listProjects().projects.some(item => item.id !== id && item.title.trim().toLowerCase() === title.toLowerCase())
  if (duplicate) throw new Error('项目名称已存在：' + title)
  const file = path.join(project.root, 'PROJECT.md')
  const source = fs.readFileSync(file, 'utf8')
  const newline = source.includes('\r\n') ? '\r\n' : '\n'
  const normalized = source.replace(/\r\n/g, '\n')
  if (!/^#\s+.+$/m.test(normalized)) throw new Error('项目文件缺少标题')
  const updated = normalized.replace(/^#\s+.+$/m, () => '# ' + title).replace(/\n/g, newline)
  const temp = path.join(project.root, '.PROJECT.md.rename-' + process.pid + '-' + Date.now())
  try {
    fs.writeFileSync(temp, updated, 'utf8')
    fs.renameSync(temp, file)
  } catch (error) {
    throw new Error('无法重命名项目：' + (error && error.message ? error.message : '未知错误'))
  } finally {
    try { if (fs.existsSync(temp)) fs.rmSync(temp, { force: true }) } catch {}
  }
  return readProjectMeta(project.root)
}

module.exports = { listProjects, getProject, currentProject, readProjectMeta, resolveProjectsRoot, createProject, renameProject, slugFromName }
