'use strict'

// Local runtime preference: which AgentHub project the desktop client is
// currently working on. Project data itself lives in the AgentHub library.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

function readActiveProject(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    if (!parsed || typeof parsed.projectId !== 'string' || typeof parsed.root !== 'string') return null
    return { projectId: parsed.projectId, root: path.resolve(parsed.root), updatedAt: parsed.updatedAt || null }
  } catch {
    return null
  }
}

function writeActiveProject(filePath, project) {
  const dir = path.dirname(filePath)
  fs.mkdirSync(dir, { recursive: true })
  const temp = filePath + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  const body = JSON.stringify({
    projectId: project.id,
    root: project.root,
    updatedAt: new Date().toISOString(),
  }, null, 2) + '\n'
  try {
    fs.writeFileSync(temp, body, 'utf8')
    fs.renameSync(temp, filePath)
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch {}
    throw error
  }
}

function clearActiveProject(filePath) {
  try {
    fs.rmSync(path.resolve(filePath), { force: true })
    return true
  } catch {
    return false
  }
}

module.exports = { readActiveProject, writeActiveProject, clearActiveProject }
