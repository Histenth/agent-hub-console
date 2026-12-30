import { config } from '../config.js'
import { getPlatformInfo, listPlatforms } from '../platforms.js'
import type { PlatformAdapter, PlatformInfo, SessionDetail, SessionSummary } from '../../shared/types.js'
import type { SessionProvider } from './types.js'
import { codexProvider } from './codex.js'
import { workbuddyProvider } from './workbuddy.js'
import { dshProvider } from './dsh.js'

export class SessionServiceError extends Error {
  status: number
  constructor(message: string, status = 404) {
    super(message)
    this.name = 'SessionServiceError'
    this.status = status
  }
}

const providers: Record<PlatformAdapter, SessionProvider> = {
  dsh: dshProvider,
  codex: codexProvider,
  workbuddy: workbuddyProvider,
}

const CACHE_TTL_MS = 60_000
const MAX_LIMIT = 500
const DEFAULT_LIMIT = 80
// Providers are scanned in SCAN_STEP-sized windows and a single list call
// returns at most MAX_LIMIT rows. Deep lists use offset paging instead of
// asking one provider for an unbounded transcript directory.
const SCAN_STEP = 500
const MAX_SCAN = 5000

type CacheEntry = {
  expiresAt: number
  sessions: SessionSummary[]
  scanned: number
  exhausted: boolean
}

type PlatformScan = {
  sessions: SessionSummary[]
  exhausted: boolean
}

const sessionCache = new Map<string, CacheEntry>()
const inFlightScans = new Map<string, { need: number; promise: Promise<PlatformScan> }>()

function cacheKey(platform: PlatformInfo): string {
  return `${platform.id}::${platform.adapter}::${platform.home || ''}`
}

export function clearSessionCache(): void {
  sessionCache.clear()
  inFlightScans.clear()
}

function clampLimit(limit: number | undefined): number {
  if (!Number.isFinite(limit)) return DEFAULT_LIMIT
  return Math.max(1, Math.min(MAX_LIMIT, Math.floor(limit as number)))
}

function clampOffset(offset: number | undefined): number {
  if (!Number.isFinite(offset)) return 0
  return Math.max(0, Math.floor(offset as number))
}

async function scanPlatform(platform: PlatformInfo, need: number): Promise<PlatformScan> {
  let request = Math.max(SCAN_STEP, need)
  for (;;) {
    const raw = await providers[platform.adapter].listSessions(platform, config.agenthubHome, request, 0)
    const sessions = raw.filter(session => session.eventCount > 0)
    // The window cannot grow beyond MAX_SCAN, even if every row was filtered.
    const exhausted = raw.length < request || request >= MAX_SCAN
    // Zero-event files are filtered after the provider's limit. When they eat
    // into the requested window, widen the scan until enough real sessions are
    // collected (or the provider is exhausted / the scan cap is reached).
    if (sessions.length >= need || exhausted) return { sessions, exhausted }
    request = Math.min(MAX_SCAN, request * 2)
  }
}

async function sessionsForPlatform(platform: PlatformInfo, need = SCAN_STEP): Promise<PlatformScan> {
  if (!platform.installed || !platform.enabled) return { sessions: [], exhausted: true }
  const key = cacheKey(platform)
  const entry = sessionCache.get(key)
  if (entry && entry.expiresAt > Date.now() && (entry.scanned >= need || entry.exhausted)) {
    return { sessions: entry.sessions, exhausted: entry.exhausted }
  }

  // The UI asks for platforms and sessions in parallel. Share one scan per
  // platform instead of racing two multi-megabyte raw-session parses; only a
  // deeper window than the in-flight scan starts a new one.
  const pending = inFlightScans.get(key)
  if (pending && pending.need >= need) return pending.promise

  let promise: Promise<PlatformScan> | undefined
  promise = (async (): Promise<PlatformScan> => {
    try {
      const result = await scanPlatform(platform, need)
      sessionCache.set(key, {
        expiresAt: Date.now() + CACHE_TTL_MS,
        sessions: result.sessions,
        scanned: need,
        exhausted: result.exhausted,
      })
      return result
    } catch (error) {
      console.error(`[sessions] failed to scan ${platform.id}: ${error instanceof Error ? error.message : String(error)}`)
      return { sessions: [], exhausted: true }
    } finally {
      if (inFlightScans.get(key)?.promise === promise) inFlightScans.delete(key)
    }
  })()
  inFlightScans.set(key, { need, promise })
  return promise
}

export async function listPlatformsWithSessions(): Promise<PlatformInfo[]> {
  const platforms = listPlatforms()
  const results = await Promise.allSettled(platforms.map(async platform => {
    if (!platform.installed || !platform.enabled) return { platform, sessions: [] as SessionSummary[] }
    const { sessions } = await sessionsForPlatform(platform)
    return { platform, sessions }
  }))
  return results.map((result, index) => {
    const base = platforms[index]
    if (result.status === 'rejected') {
      return { ...base, status: 'error' as const, sessionCount: 0, lastSessionAt: null }
    }
    const { sessions } = result.value
    return {
      ...base,
      sessionCount: sessions.length,
      lastSessionAt: sessions[0]?.updatedAt || null,
    }
  })
}

export interface SessionListOptions {
  platformId?: string
  limit?: number
  offset?: number
}

export interface SessionListPage {
  sessions: SessionSummary[]
  limit: number
  offset: number
  hasMore: boolean
}

export async function listSessionsPage(options: SessionListOptions = {}): Promise<SessionListPage> {
  const platforms = listPlatforms()
  const selected = options.platformId
    ? platforms.filter(p => p.id === options.platformId)
    : platforms
  if (options.platformId && selected.length === 0) {
    throw new SessionServiceError('Platform not found', 404)
  }
  const limit = clampLimit(options.limit)
  const offset = clampOffset(options.offset)
  const end = offset + limit
  const need = Math.max(SCAN_STEP, Math.min(MAX_SCAN, Math.ceil(end / SCAN_STEP) * SCAN_STEP))
  const groups = await Promise.all(selected.map(async platform => ({
    platformId: platform.id,
    scan: await sessionsForPlatform(platform, need),
  })))
  const merged = groups.flatMap(group => group.scan.sessions.map(session => ({ ...session, platformId: group.platformId })))
  merged.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))
  const sessions = merged.slice(offset, end)
  const hasMore = end < MAX_SCAN && (merged.length > end || groups.some(group => !group.scan.exhausted))
  return { sessions, limit, offset, hasMore }
}

export async function listSessions(options: SessionListOptions = {}): Promise<SessionSummary[]> {
  return (await listSessionsPage(options)).sessions
}

export async function getSessionDetail(platformId: string, sessionId: string): Promise<SessionDetail> {
  const platform = getPlatformInfo(platformId)
  if (!platform) throw new SessionServiceError('Platform not found', 404)
  if (!platform.installed) throw new SessionServiceError('Platform is not installed', 404)
  const provider = providers[platform.adapter]
  if (!provider) throw new SessionServiceError('No provider for this platform', 400)
  try {
    return await provider.getSession(platform, sessionId, config.agenthubHome)
  } catch (error) {
    if (error instanceof Error && (error.name === 'SessionNotFoundError' || error.message === 'Session not found')) {
      throw new SessionServiceError('Session not found', 404)
    }
    throw error
  }
}
