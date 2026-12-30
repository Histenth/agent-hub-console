import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.js'
import type { ProjectInfo, ProjectParticipant, ProjectTask } from '../shared/types.js'

export class ProjectNotFoundError extends Error {
  constructor(message = 'Project not found') {
    super(message)
    this.name = 'ProjectNotFoundError'
  }
}

export function validateSlug(slug: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(slug)) throw new Error('Invalid project slug')
  return slug
}

function projectsRoot(): string {
  return path.join(config.agenthubHome, '协作', 'bus', 'projects')
}

function readText(file: string): string {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

function section(text: string, heading: string): string {
  const lines = text.split(/\r?\n/)
  const index = lines.findIndex(line => {
    const trimmed = line.trim()
    return trimmed === heading
      || trimmed.startsWith(heading + '（')
      || trimmed.startsWith(heading + '(')
      || trimmed.startsWith(heading + ' ')
      || trimmed.startsWith(heading + ':')
  })
  if (index < 0) return ''
  const out: string[] = []
  for (let i = index + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break
    out.push(lines[i])
  }
  return out.join('\n').trim()
}

function firstHeading(text: string): string {
  const match = text.match(/^#\s+(.+)$/m)
  return match?.[1]?.trim() || ''
}

function statusOf(text: string): string {
  const s = section(text, '## 状态')
  const first = s.split(/\r?\n/).map(x => x.trim()).find(Boolean)
  return first || 'active'
}

function parseParticipants(text: string): ProjectParticipant[] {
  const s = section(text, '## 参与方')
  const rows = s.split(/\r?\n/).filter(line => line.trim().startsWith('|'))
  const participants: ProjectParticipant[] = []
  for (const row of rows) {
    const cells = row.split('|').slice(1, -1).map(x => x.trim())
    if (cells.length < 3) continue
    if (/^[-: ]+$/.test(cells[0]) || cells[0] === '平台') continue
    participants.push({ platform: cells[0], role: cells[1] || '', scope: cells[2] || '' })
  }
  return participants
}

function splitFrontmatter(text: string): { data: Record<string, string>; body: string } {
  if (!text.startsWith('---')) return { data: {}, body: text }
  const end = text.indexOf('\n---', 4)
  if (end < 0) return { data: {}, body: text }
  const raw = text.slice(4, end).trim()
  const body = text.slice(end + 4).replace(/^\r?\n/, '')
  const data: Record<string, string> = {}
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/)
    if (match) data[match[1]] = match[2].replace(/^["']|["']$/g, '').trim()
  }
  return { data, body }
}

function parseTask(file: string, slug: string): ProjectTask {
  const text = readText(file)
  const { data, body } = splitFrontmatter(text)
  const title = firstHeading(body) || firstHeading(text) || data.id || path.basename(file, '.md')
  const description = section(body, '## 说明') || section(body, '## 目标')
  return {
    id: data.id || path.basename(file, '.md'),
    title,
    assignee: data.assignee || 'unassigned',
    status: data.status || 'open',
    path: file,
    description: description.slice(0, 500),
  }
}

function projectUpdatedAt(dir: string): string | null {
  let latest = 0
  // Lead changes alone should not reorder the project list; only project/task edits do.
  const files = [path.join(dir, 'PROJECT.md')]
  for (const file of files) {
    try { latest = Math.max(latest, fs.statSync(file).mtimeMs) } catch {}
  }
  try {
    for (const file of fs.readdirSync(path.join(dir, 'tasks'))) {
      try { latest = Math.max(latest, fs.statSync(path.join(dir, 'tasks', file)).mtimeMs) } catch {}
    }
  } catch {}
  return latest ? new Date(latest).toISOString() : null
}

function readLead(dir: string): string | null {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')) as { lead?: unknown }
    return typeof data.lead === 'string' && data.lead.trim() ? data.lead : null
  } catch {
    return null
  }
}

export function projectDir(slug: string): string {
  validateSlug(slug)
  const dir = path.join(projectsRoot(), slug)
  if (!fs.existsSync(path.join(dir, 'PROJECT.md'))) throw new ProjectNotFoundError()
  return dir
}

export function getProject(slug: string): ProjectInfo {
  const dir = projectDir(slug)
  const projectText = readText(path.join(dir, 'PROJECT.md'))
  const taskDir = path.join(dir, 'tasks')
  let tasks: ProjectTask[] = []
  try {
    tasks = fs.readdirSync(taskDir).filter(f => f.endsWith('.md')).sort().map(f => parseTask(path.join(taskDir, f), slug))
  } catch {}
  return {
    slug,
    title: firstHeading(projectText) || slug,
    status: statusOf(projectText),
    goal: section(projectText, '## 目标'),
    lead: readLead(dir),
    path: dir,
    participants: parseParticipants(projectText),
    tasks,
    updatedAt: projectUpdatedAt(dir),
  }
}

export function listProjects(): ProjectInfo[] {
  let names: string[] = []
  try {
    names = fs.readdirSync(projectsRoot(), { withFileTypes: true })
      .filter(entry => entry.isDirectory() && fs.existsSync(path.join(projectsRoot(), entry.name, 'PROJECT.md')))
      .map(entry => entry.name)
  } catch {
    return []
  }
  const projects = names.map(name => {
    try { return getProject(name) } catch { return null }
  }).filter((x): x is ProjectInfo => Boolean(x))
  return projects.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
}

export function setProjectLead(slug: string, lead: string | null): ProjectInfo {
  const dir = projectDir(slug)
  const settingsFile = path.join(dir, 'settings.json')
  let settings: Record<string, unknown> = {}
  try { settings = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as Record<string, unknown> } catch {}
  settings.lead = lead
  settings.updatedAt = new Date().toISOString()
  settings.updatedBy = 'agent-hub-console'
  const tmp = settingsFile + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, settingsFile)
  return getProject(slug)
}
