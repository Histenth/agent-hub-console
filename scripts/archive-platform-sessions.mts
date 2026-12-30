import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createRequire } from 'node:module'
import { config } from '../src/server/config.js'
import { listPlatforms } from '../src/server/platforms.js'
import { codexProvider } from '../src/server/sessions/codex.js'
import { dshProvider } from '../src/server/sessions/dsh.js'
import { workbuddyProvider } from '../src/server/sessions/workbuddy.js'

const require = createRequire(import.meta.url)
const archive = require('../src/electron/platform-archive.cjs')
const providers: Record<string, any> = { codex: codexProvider, dsh: dshProvider, workbuddy: workbuddyProvider }
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
function getArg(name: string): string | null {
  const index = process.argv.indexOf(name)
  return index >= 0 && index + 1 < process.argv.length ? process.argv[index + 1] : null
}
const hasFlag = (name: string) => process.argv.includes(name)
if (hasFlag('--help')) {
  console.log('Usage: npm run archive:platforms -- [--platforms dsh,codex,workbuddy,doubao] [--limit 500] [--offset 0] [--force] [--dry-run] [--quiet] [--max-event-text 8000]')
  process.exit(0)
}
const home = config.agenthubHome
const selected = new Set((getArg('--platforms') || 'dsh,codex,workbuddy,doubao').split(',').map((item) => item.trim().toLowerCase()).filter(Boolean))
const limit = Math.max(1, Math.min(500, Number(getArg('--limit')) || 500))
const offset = Math.max(0, Math.floor(Number(getArg('--offset')) || 0))
const force = hasFlag('--force')
const dryRun = hasFlag('--dry-run')
const quiet = hasFlag('--quiet')
const maxEventText = Math.max(500, Number(getArg('--max-event-text')) || 8000)
const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming')
const userData = process.env.AGENTHUB_USER_DATA || path.join(appData, 'AgentHub Console')
const conversationLinks = archive.loadConversationLinks(userData)
const summary: any = { startedAt: new Date().toISOString(), home, userData, options: { platforms: [...selected], limit, offset, force, dryRun, maxEventText }, platforms: [] }

for (const platform of listPlatforms()) {
  if (!selected.has(platform.adapter) && !selected.has(platform.id)) continue
  const provider = providers[platform.adapter]
  const stat: any = { platform: platform.id, adapter: platform.adapter, total: 0, archived: 0, skipped: 0, failed: 0, errors: [] as any[] }
  if (!provider) { stat.skippedReason = 'no-provider'; summary.platforms.push(stat); continue }
  if (!platform.installed || !platform.enabled) { stat.skippedReason = 'platform-not-connected'; summary.platforms.push(stat); continue }
  const started = Date.now()
  const sessions: any[] = []
  const seen = new Set<string>()
  let cursor = offset
  try {
    while (cursor < 5000) {
      const page = await provider.listSessions(platform, home, limit, cursor)
      if (!Array.isArray(page) || page.length === 0) break
      let fresh = 0
      for (const session of page) {
        if (!session || !session.id || seen.has(session.id)) continue
        seen.add(session.id)
        sessions.push(session)
        fresh += 1
      }
      if (page.length < limit || fresh === 0) break
      cursor += page.length
    }
  } catch (error) { stat.failed += 1; stat.errors.push({ error: error instanceof Error ? error.message : String(error) }); summary.platforms.push(stat); continue }
  stat.total = sessions.length
  if (!quiet) process.stderr.write('[archive] ' + platform.id + ': ' + sessions.length + ' sessions\n')
  for (let index = 0; index < sessions.length; index++) {
    const session = sessions[index]
    const signature = { updatedAt: session.updatedAt || null, eventCount: Number(session.eventCount) || 0, messageCount: Number(session.messageCount) || 0, toolCount: Number(session.toolCount) || 0, source: archive.statSignature(session.sourcePath) }
    if (!force && archive.isArchiveCurrent(home, platform.id, session.id, signature)) { stat.skipped += 1; continue }
    if (dryRun) { stat.archived += 1; continue }
    try {
      const detail = await provider.getSession(platform, session.id, home)
      const project = archive.resolveProjectForSession(platform.id, session, home, conversationLinks)
      archive.writeSessionArchive({ home, platformId: platform.id, session, detail, sourceSignature: signature, linkedProject: project ? project.slug : null, options: { maxEventText } })
      stat.archived += 1
      if (!quiet) process.stderr.write('[archive] ' + platform.id + ' ' + (index + 1) + '/' + sessions.length + ' archived ' + session.id + '\n')
    } catch (error) {
      stat.failed += 1
      stat.errors.push({ sessionId: session.id, error: error instanceof Error ? error.message : String(error) })
      if (!quiet) process.stderr.write('[archive] ' + platform.id + ' failed ' + session.id + ': ' + (error instanceof Error ? error.message : String(error)) + '\n')
    }
  }
  stat.ms = Date.now() - started
  summary.platforms.push(stat)
}

if (selected.has('doubao')) {
  const stat: any = { platform: 'doubao', adapter: 'doubao', total: 0, archived: 0, skipped: 0, failed: 0, errors: [] as any[] }
  try {
    const platformsCjs = require('../src/electron/platforms.cjs')
    if (!(await platformsCjs.isAutomationReady('doubao'))) stat.skippedReason = 'automation-port-not-ready'
    else {
      const before = await platformsCjs.readDoubaoConversation(9334)
      const initialId = before && before.sessionId ? String(before.sessionId) : null
      const conversations = Array.isArray(before && before.conversations) ? before.conversations : []
      stat.total = conversations.length
      if (!quiet) process.stderr.write('[archive] doubao: ' + conversations.length + ' conversations\n')
      for (const conversation of conversations) {
        if (!conversation || !conversation.id) continue
        try {
          await platformsCjs.openDoubaoConversation(9334, conversation.id)
          let state = await platformsCjs.readDoubaoConversation(9334)
          for (let attempt = 0; attempt < 20 && (!state || !Array.isArray(state.messages) || state.messages.length === 0); attempt++) { await sleep(250); state = await platformsCjs.readDoubaoConversation(9334) }
          if (!state) throw new Error('无法读取豆包会话')
          const messages = Array.isArray(state.messages) ? state.messages : []
          const session = { id: conversation.id, title: conversation.title || state.title || conversation.id, createdAt: null, updatedAt: null, cwd: null, messageCount: messages.length, toolCount: 0, sourcePath: null }
          const hash = crypto.createHash('sha256').update(messages.map((message: any) => String(message.role || '') + ':' + String(message.status || '') + ':' + String(message.text || '')).join('\n')).digest('hex')
          const signature = { updatedAt: null, eventCount: messages.length, messageCount: messages.length, toolCount: 0, source: { kind: 'doubao-ui', hash } }
          if (!force && archive.isArchiveCurrent(home, 'doubao', session.id, signature)) { stat.skipped += 1; continue }
          if (dryRun) { stat.archived += 1; continue }
          const detail = { session, platformName: '豆包', events: messages.map((message: any, index: number) => ({ id: 'doubao-' + String(message.id || index), ts: null, kind: message.role === 'assistant' ? 'assistant' : 'user', role: message.role || 'user', title: message.status || undefined, text: String(message.text || '') })), truncated: false, source: 'raw' }
          const project = archive.resolveProjectForSession('doubao', session, home, conversationLinks)
          archive.writeSessionArchive({ home, platformId: 'doubao', session, detail, sourceSignature: signature, linkedProject: project ? project.slug : null, options: { maxEventText } })
          stat.archived += 1
        } catch (error) { stat.failed += 1; stat.errors.push({ sessionId: conversation.id, error: error instanceof Error ? error.message : String(error) }) }
      }
      if (initialId) { try { await platformsCjs.openDoubaoConversation(9334, initialId) } catch {} }
    }
  } catch (error) { stat.failed += 1; stat.errors.push({ error: error instanceof Error ? error.message : String(error) }) }
  summary.platforms.push(stat)
}

summary.finishedAt = new Date().toISOString()
if (!dryRun) {
  fs.mkdirSync(archive.archiveRoot(home), { recursive: true })
  fs.writeFileSync(path.join(archive.archiveRoot(home), 'last-run.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8')
}
console.log(JSON.stringify(summary, null, 2))
