'use strict'

// Guard against temporary QA projects accidentally writing into the formal
// AgentHub ledger or quota store. QA runs are allowed to inherit AGENTHUB_*
// variables from the desktop host, so forgetting one override can silently
// redirect state into the user's real orchestration/userData. Temp project
// roots must keep their orchestration ledger and quota home under the system
// temporary directory. Normal (non-temp) projects are unaffected.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

function realOrResolved(value) {
  try { return fs.realpathSync.native(value) } catch { return path.resolve(value) }
}

function isPathInside(parent, child) {
  let from = path.resolve(parent)
  let to = path.resolve(child)
  if (process.platform === 'win32') { from = from.toLowerCase(); to = to.toLowerCase() }
  const relative = path.relative(from, to)
  return relative === '' || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))
}

function isTempProjectRoot(projectRoot) {
  if (!projectRoot) return false
  return isPathInside(realOrResolved(os.tmpdir()), realOrResolved(projectRoot))
}

function assertTempProjectStorageIsolation(projectRoot, targetPath, label) {
  if (!projectRoot || !targetPath) return
  if (!isTempProjectRoot(projectRoot)) return
  const tempRoot = realOrResolved(os.tmpdir())
  const target = realOrResolved(targetPath)
  if (isPathInside(tempRoot, target)) return
  throw new Error('临时/QA 项目（' + path.resolve(projectRoot) + '）的' + label + '必须位于临时目录下，不能指向正式 AgentHub 状态（' + path.resolve(targetPath) + '）。请隔离 AGENTHUB_ORCHESTRATION_DIR、AGENTHUB_HOME 和 userData 后重试。')
}

module.exports = { assertTempProjectStorageIsolation, isPathInside, isTempProjectRoot, realOrResolved }
