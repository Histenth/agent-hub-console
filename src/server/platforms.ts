import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { config } from './config.js'
import type {
  PlatformAdapter,
  PlatformCreateInput,
  PlatformInfo,
  PlatformSource,
  PlatformStatus,
  PlatformUpdateInput,
} from '../shared/types.js'

export class PlatformRegistryError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.name = 'PlatformRegistryError'
    this.status = status
  }
}

type StoredPlatform = {
  id: string
  name: string
  adapter: PlatformAdapter
  home: string
  enabled: boolean
  source: PlatformSource
  createdAt?: string
  updatedAt?: string
}

const ADAPTERS: Record<PlatformAdapter, {
  name: string
  description: string
  capabilities: string[]
  hasData: (home: string) => boolean
}> = {
  dsh: {
    name: 'DeepSeek Harness',
    description: 'DeepSeek Harness — goals, subagents, Agent Teams and ACP sessions.',
    capabilities: ['lead', 'worker', 'planning', 'goals', 'subagents', 'agent-teams', 'acp'],
    hasData: (home) => fs.existsSync(home),
  },
  codex: {
    name: 'OpenAI Codex',
    description: 'OpenAI Codex — local sessions, tools, reasoning and review workflows.',
    capabilities: ['lead', 'worker', 'code', 'review', 'reasoning', 'quota'],
    hasData: (home) => fs.existsSync(path.join(home, 'sessions')),
  },
  workbuddy: {
    name: 'WorkBuddy',
    description: 'WorkBuddy — local Agent Teams, code and ACP-capable sessions.',
    capabilities: ['lead', 'worker', 'code', 'agent-teams', 'acp', 'credits'],
    hasData: (home) => fs.existsSync(path.join(home, 'projects')),
  },
}

const BUILTIN_HOMES: Record<PlatformAdapter, () => string> = {
  dsh: () => config.dshHome,
  codex: () => config.codexHome,
  workbuddy: () => config.workbuddyHome,
}

const BUILTIN_IDS: Record<PlatformAdapter, string> = {
  dsh: 'dsh',
  codex: 'codex',
  workbuddy: 'workbuddy',
}

function expandHome(value: string): string {
  const raw = value.trim()
  if (!raw) return raw
  return path.resolve(raw.replace(/^~(?=$|[\\/])/, process.env.USERPROFILE || process.env.HOME || ''))
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => path.resolve(p).replace(/[\\/]+$/, '')
  return process.platform === 'win32'
    ? norm(a).toLowerCase() === norm(b).toLowerCase()
    : norm(a) === norm(b)
}

function readManual(): StoredPlatform[] {
  try {
    const raw = JSON.parse(fs.readFileSync(config.platformsFile, 'utf8')) as { platforms?: StoredPlatform[] }
    if (!Array.isArray(raw.platforms)) return []
    return raw.platforms.filter(p => p && typeof p.id === 'string' && typeof p.home === 'string')
  } catch {
    return []
  }
}

function writeManual(platforms: StoredPlatform[]): void {
  fs.mkdirSync(config.consoleStateDir, { recursive: true })
  const tmp = config.platformsFile + '.tmp'
  fs.writeFileSync(tmp, JSON.stringify({ platforms }, null, 2) + '\n', 'utf8')
  fs.renameSync(tmp, config.platformsFile)
}

function builtinSource(adapter: PlatformAdapter): StoredPlatform {
  return {
    id: BUILTIN_IDS[adapter],
    name: ADAPTERS[adapter].name,
    adapter,
    home: BUILTIN_HOMES[adapter](),
    enabled: true,
    source: 'detected',
  }
}

function toInfo(record: StoredPlatform): PlatformInfo {
  const meta = ADAPTERS[record.adapter]
  const installed = meta.hasData(record.home)
  const status: PlatformStatus = !installed ? 'missing' : !record.enabled ? 'disabled' : 'connected'
  return {
    id: record.id,
    name: record.name,
    adapter: record.adapter,
    source: record.source,
    status,
    installed,
    enabled: record.enabled,
    connected: installed && record.enabled,
    canLead: installed && record.enabled,
    description: meta.description,
    capabilities: [...meta.capabilities],
    home: record.home,
    version: null,
    sessionCount: 0,
    lastSessionAt: null,
  }
}

export function listPlatforms(): PlatformInfo[] {
  const manual = readManual()
  const builtins = (['dsh', 'codex', 'workbuddy'] as PlatformAdapter[]).map(adapter => builtinSource(adapter))
  return [...builtins, ...manual].map(toInfo)
}

export function getPlatformInfo(id: string): PlatformInfo | undefined {
  return listPlatforms().find(platform => platform.id === id)
}

export function getLeadCandidates(): PlatformInfo[] {
  return listPlatforms().filter(platform => platform.canLead)
}

export function validateLeadPlatform(id: string): PlatformInfo {
  const platform = getPlatformInfo(id)
  if (!platform) throw new PlatformRegistryError('Platform not found', 400)
  if (!platform.enabled) throw new PlatformRegistryError('Platform is disabled', 400)
  if (!platform.installed) throw new PlatformRegistryError('Platform is not installed or has no data path', 400)
  if (!platform.canLead) throw new PlatformRegistryError('Platform cannot be a lead', 400)
  return platform
}

function validateAdapter(value: unknown): PlatformAdapter {
  if (value === 'dsh' || value === 'codex' || value === 'workbuddy') return value
  throw new PlatformRegistryError('Unsupported platform adapter', 400)
}

function cleanName(value: string | undefined, adapter: PlatformAdapter, home: string): string {
  const name = (value || '').trim()
  if (name) return name.slice(0, 80)
  return `${ADAPTERS[adapter].name} (${path.basename(home)})`
}

function makeId(adapter: PlatformAdapter, name: string, manual: StoredPlatform[]): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'instance'
  let id = `${adapter}-${slug}`
  while (manual.some(p => p.id === id)) id = `${adapter}-${slug}-${randomUUID().slice(0, 4)}`
  return id
}

export function createManualPlatform(input: PlatformCreateInput): PlatformInfo {
  const adapter = validateAdapter(input.adapter)
  const home = expandHome(input.home || '')
  if (!home) throw new PlatformRegistryError('home path is required', 400)
  if (!fs.existsSync(home) || !fs.statSync(home).isDirectory()) {
    throw new PlatformRegistryError('home path does not exist', 400)
  }
  const meta = ADAPTERS[adapter]
  const existing = [...(['dsh', 'codex', 'workbuddy'] as PlatformAdapter[]).map(builtinSource), ...readManual()]
  if (existing.some(p => p.adapter === adapter && samePath(p.home, home))) {
    throw new PlatformRegistryError('A platform with this adapter and home already exists', 409)
  }
  const name = cleanName(input.name, adapter, home)
  const manual = readManual()
  const record: StoredPlatform = {
    id: makeId(adapter, name, manual),
    name,
    adapter,
    home,
    enabled: true,
    source: 'manual',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  manual.push(record)
  writeManual(manual)
  return toInfo(record)
}

export function updateManualPlatform(id: string, input: PlatformUpdateInput): PlatformInfo {
  const manual = readManual()
  const record = manual.find(p => p.id === id)
  if (!record) {
    if (listPlatforms().some(p => p.id === id)) throw new PlatformRegistryError('Built-in platforms cannot be modified', 400)
    throw new PlatformRegistryError('Platform not found', 404)
  }
  if (input.name !== undefined) record.name = cleanName(input.name, record.adapter, record.home)
  if (input.home !== undefined) {
    const home = expandHome(input.home)
    if (!home) throw new PlatformRegistryError('home path is required', 400)
    if (!fs.existsSync(home) || !fs.statSync(home).isDirectory()) {
      throw new PlatformRegistryError('home path does not exist', 400)
    }
    const others = [...(['dsh', 'codex', 'workbuddy'] as PlatformAdapter[]).map(builtinSource), ...manual]
    if (others.some(p => p.id !== record.id && p.adapter === record.adapter && samePath(p.home, home))) {
      throw new PlatformRegistryError('A platform with this adapter and home already exists', 409)
    }
    record.home = home
  }
  if (input.enabled !== undefined) record.enabled = Boolean(input.enabled)
  record.updatedAt = new Date().toISOString()
  writeManual(manual)
  return toInfo(record)
}

export function removeManualPlatform(id: string): void {
  const manual = readManual()
  const index = manual.findIndex(p => p.id === id)
  if (index < 0) {
    if (listPlatforms().some(p => p.id === id)) throw new PlatformRegistryError('Built-in platforms cannot be removed', 400)
    throw new PlatformRegistryError('Platform not found', 404)
  }
  manual.splice(index, 1)
  writeManual(manual)
}
