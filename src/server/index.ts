import express, { type NextFunction, type Request, type Response } from 'express'
import fs from 'node:fs'
import path from 'node:path'
import { config, repoRoot } from './config.js'
import { getProject, listProjects, ProjectNotFoundError, setProjectLead } from './agenthub.js'
import {
  createManualPlatform,
  listPlatforms,
  PlatformRegistryError,
  removeManualPlatform,
  updateManualPlatform,
  validateLeadPlatform,
} from './platforms.js'
import {
  clearSessionCache,
  getSessionDetail,
  listPlatformsWithSessions,
  listSessionsPage,
  SessionServiceError,
} from './sessions/service.js'

const app = express()
app.disable('x-powered-by')
app.use(express.json({ limit: '1mb' }))

app.use('/api', (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  next()
})

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, name: 'agent-hub-console', version: '0.1.0' })
})

app.get('/api/platforms', async (_req, res, next) => {
  try {
    res.json(await listPlatformsWithSessions())
  } catch (error) {
    next(error)
  }
})

app.post('/api/platforms', (req, res, next) => {
  try {
    const body = req.body ?? {}
    const platform = createManualPlatform({
      name: typeof body.name === 'string' ? body.name : undefined,
      adapter: body.adapter,
      home: typeof body.home === 'string' ? body.home : '',
    })
    res.status(201).json(platform)
  } catch (error) {
    next(error)
  }
})

app.patch('/api/platforms/:id', (req, res, next) => {
  try {
    const body = req.body ?? {}
    const platform = updateManualPlatform(req.params.id, {
      name: typeof body.name === 'string' ? body.name : undefined,
      home: typeof body.home === 'string' ? body.home : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined,
    })
    res.json(platform)
  } catch (error) {
    next(error)
  }
})

app.delete('/api/platforms/:id', (req, res, next) => {
  try {
    removeManualPlatform(req.params.id)
    res.status(204).end()
  } catch (error) {
    next(error)
  }
})

app.get('/api/sessions', async (req, res, next) => {
  try {
    const limit = Number(req.query.limit || 100)
    const offset = Number(req.query.offset || 0)
    const page = await listSessionsPage({
      platformId: typeof req.query.platform === 'string' ? req.query.platform : undefined,
      limit,
      offset,
    })
    res.json({
      sessions: page.sessions,
      limit: page.limit,
      offset: page.offset,
      hasMore: page.hasMore,
    })
  } catch (error) {
    next(error)
  }
})

app.get('/api/sessions/:platformId/:sessionId', async (req, res, next) => {
  try {
    const detail = await getSessionDetail(req.params.platformId, req.params.sessionId)
    res.json(detail)
  } catch (error) {
    next(error)
  }
})

app.get('/api/projects', (_req, res, next) => {
  try {
    res.json(listProjects())
  } catch (error) {
    next(error)
  }
})

app.get('/api/projects/:slug', (req, res, next) => {
  try {
    res.json(getProject(req.params.slug))
  } catch (error) {
    next(error)
  }
})

app.put('/api/projects/:slug/lead', (req, res, next) => {
  try {
    const lead = req.body?.lead
    if (lead !== null && typeof lead !== 'string') {
      res.status(400).json({ error: 'lead must be a platform id or null' })
      return
    }
    if (typeof lead === 'string') validateLeadPlatform(lead)
    res.json(setProjectLead(req.params.slug, lead))
  } catch (error) {
    next(error)
  }
})

app.post('/api/refresh', (_req, res) => {
  clearSessionCache()
  res.json({ ok: true })
})

const webDist = path.join(repoRoot, 'dist', 'web')
if (fs.existsSync(path.join(webDist, 'index.html'))) {
  app.use(express.static(webDist))
  app.use((req, res, next) => {
    if (req.method !== 'GET' || req.path.startsWith('/api')) {
      next()
      return
    }
    res.sendFile(path.join(webDist, 'index.html'))
  })
}

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' })
})

app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof PlatformRegistryError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  if (error instanceof SessionServiceError) {
    res.status(error.status).json({ error: error.message })
    return
  }
  if (error instanceof ProjectNotFoundError) {
    res.status(404).json({ error: error.message })
    return
  }
  if (error instanceof SyntaxError) {
    res.status(400).json({ error: 'Invalid JSON body' })
    return
  }
  console.error('[server] unhandled error', error)
  res.status(500).json({ error: error instanceof Error ? error.message : 'Internal server error' })
})

app.listen(config.port, config.host, () => {
  console.log(`AgentHub Console listening on http://${config.host}:${config.port}`)
  console.log(`AgentHub home: ${config.agenthubHome}`)
})
