// Synthetic deep-pagination check for the session service (spawned by
// scripts/session-pagination.test.cjs). Providers are stubbed in-place; the
// real service scan/cache/paging logic runs unchanged.
import { dshProvider } from '../src/server/sessions/dsh.js'
import { codexProvider } from '../src/server/sessions/codex.js'
import { workbuddyProvider } from '../src/server/sessions/workbuddy.js'
import { listSessionsPage, clearSessionCache, listPlatformsWithSessions } from '../src/server/sessions/service.js'
function make(platformId: string, count: number) {
  const base = Date.UTC(2026, 0, 1)
  return Array.from({ length: count }, (_, i) => ({
    id: platformId + '-' + String(i).padStart(4, '0'), title: platformId + ' ' + i, createdAt: null,
    updatedAt: new Date(base + (count - i) * 60000).toISOString(), cwd: null, messageCount: 1, toolCount: 0,
    eventCount: (i + 1) % 10 === 0 ? 0 : 1, preview: '', sourcePath: null, parentSessionId: null, agentName: null,
  }))
}
const raw: Record<string, any[]> = { dsh: make('dsh', 1234), codex: make('codex', 777), workbuddy: make('workbuddy', 1050) }
const providers: Record<string, any> = { dsh: dshProvider, codex: codexProvider, workbuddy: workbuddyProvider }
for (const [adapter, provider] of Object.entries(providers)) {
  provider.listSessions = async (_platform: any, _home: string, limit = 80, offset = 0) => raw[adapter].slice(offset, offset + limit)
}
async function walk(platformId: string | undefined, limit: number) {
  const items: any[] = []; let offset = 0; let pages = 0; let hasMore = true
  while (hasMore && pages < 100) {
    const page = await listSessionsPage({ platformId, limit, offset })
    items.push(...page.sessions); pages += 1; offset += page.sessions.length; hasMore = page.hasMore
    if (page.sessions.length === 0) break
  }
  return { items, pages, hasMore }
}
async function main() {
  const platforms = await listPlatformsWithSessions()
  const missing = ['dsh', 'codex', 'workbuddy'].filter(id => !platforms.some((p: any) => p.id === id && p.installed && p.enabled))
  if (missing.length) { console.log(JSON.stringify({ skipped: true, reason: 'platforms not installed/enabled: ' + missing.join(',') })); return }
  const out: any = {}
  for (const platformId of ['dsh', 'codex', 'workbuddy']) {
    clearSessionCache()
    const r = await walk(platformId, 80)
    const expected = raw[platformId].filter((s: any) => s.eventCount > 0).length
    const keys = r.items.map((s: any) => s.id)
    out[platformId] = { expected, got: keys.length, pages: r.pages, dupes: keys.length - new Set(keys).size, sorted: r.items.every((s: any, i: number, a: any[]) => i === 0 || (a[i-1].updatedAt || '').localeCompare(s.updatedAt || '') >= 0), endHasMore: r.hasMore }
  }
  clearSessionCache()
  const merged = await walk(undefined, 73)
  const totalExpected = raw.dsh.filter((s: any) => s.eventCount > 0).length + raw.codex.filter((s: any) => s.eventCount > 0).length + raw.workbuddy.filter((s: any) => s.eventCount > 0).length
  out.merged = { expected: totalExpected, got: merged.items.length, pages: merged.pages, dupes: merged.items.length - new Set(merged.items.map((s: any) => s.platformId + ':' + s.id)).size, sorted: merged.items.every((s: any, i: number, a: any[]) => i === 0 || (a[i-1].updatedAt || '').localeCompare(s.updatedAt || '') >= 0), endHasMore: merged.hasMore }
  const clamped = await listSessionsPage({ platformId: 'dsh', limit: 5000, offset: 0 })
  out.limitClamp = { returned: clamped.sessions.length, limit: clamped.limit }
  const beyond = await listSessionsPage({ platformId: 'dsh', limit: 80, offset: 4900 })
  out.beyondScanCap = { returned: beyond.sessions.length, hasMore: beyond.hasMore }
  // Hitting the provider cap with no usable records cannot advance a cursor.
  clearSessionCache()
  raw.dsh = make('dsh', 5001).map(item => ({ ...item, eventCount: 0 }))
  const empty = await listSessionsPage({ platformId: 'dsh', limit: 80, offset: 0 })
  out.emptyWindow = { returned: empty.sessions.length, hasMore: empty.hasMore }
  const bad = [out.dsh, out.codex, out.workbuddy, out.merged].filter((v: any) => v.dupes !== 0 || !v.sorted || v.endHasMore || v.got !== v.expected)
  console.log(JSON.stringify({ checkedAt: new Date().toISOString(), out, badCount: bad.length }))
}
main().catch(e => { console.error(e && e.stack || String(e)); process.exit(1) })