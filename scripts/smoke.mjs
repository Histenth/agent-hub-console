const base = (process.env.CONSOLE_URL || 'http://127.0.0.1:4310').replace(/\/$/, '')

async function get(path) {
  const response = await fetch(base + path)
  if (!response.ok) throw new Error(`GET ${path} failed: ${response.status}`)
  return response.json()
}

const health = await get('/api/health')
const platforms = await get('/api/platforms')
const projects = await get('/api/projects')
const sessions = await get('/api/sessions?limit=20')
const first = sessions.sessions?.[0]
const detail = first ? await get(`/api/sessions/${encodeURIComponent(first.platformId)}/${encodeURIComponent(first.id)}`) : null

console.log(JSON.stringify({
  health,
  platforms: platforms.map(p => ({ id: p.id, status: p.status, sessions: p.sessionCount })),
  projects: projects.map(p => ({ slug: p.slug, lead: p.lead, tasks: p.tasks.length })),
  sessionCount: sessions.sessions?.length ?? 0,
  firstSession: first ? { platform: first.platformId, title: first.title, events: detail?.events?.length } : null,
  eventKinds: detail ? [...new Set(detail.events.map(e => e.kind))] : [],
}, null, 2))
