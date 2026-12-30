'use strict'

// Resolve where the desktop workbench's task records live. AgentHub projects
// keep project-scoped workbench state under <project>/desktop/workspaces.json.
// Local userData keeps only runtime window host state and a migration backup.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

function projectWorkspacePath(projectRoot) {
  return path.join(projectRoot, 'desktop', 'workspaces.json')
}

function projectRuntimePath(userData, projectId) {
  const safe = String(projectId || 'project').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'project'
  const hash = crypto.createHash('sha1').update(String(projectId || '')).digest('hex').slice(0, 8)
  return path.join(userData, 'workspace-runtime', safe + '-' + hash + '.json')
}

function validWorkspaceFile(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return Boolean(parsed && Array.isArray(parsed.tasks))
  } catch {
    return false
  }
}

function atomicCopy(source, target) {
  const dir = path.dirname(target)
  fs.mkdirSync(dir, { recursive: true })
  const temp = target + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex')
  try {
    fs.copyFileSync(source, temp)
    fs.renameSync(temp, target)
  } catch (error) {
    try { fs.rmSync(temp, { force: true }) } catch {}
    throw error
  }
}

function prepareProjectWorkspace({ localPath, projectRoot, now = new Date() }) {
  const target = projectWorkspacePath(projectRoot)
  if (fs.existsSync(target)) {
    return { workspacePath: target, migrated: false, backupPath: null, error: null }
  }
  if (!fs.existsSync(localPath)) {
    return { workspacePath: target, migrated: false, backupPath: null, error: null }
  }
  if (!validWorkspaceFile(localPath)) {
    return {
      workspacePath: localPath,
      migrated: false,
      backupPath: null,
      error: '旧任务工作区文件无法解析，暂未迁移；已保留原文件',
    }
  }
  try {
    atomicCopy(localPath, target)
  } catch (error) {
    return { workspacePath: localPath, migrated: false, backupPath: null, error: '迁移项目工作区失败：' + error.message }
  }
  const stamp = now.toISOString().replace(/[:.]/g, '-')
  const backupPath = path.join(path.dirname(localPath), 'workspace.legacy-backup-' + stamp + '.json')
  try {
    fs.renameSync(localPath, backupPath)
  } catch (error) {
    // The project copy is already durable. Keep the old file if it cannot be
    // renamed so that no source data is lost.
    return { workspacePath: target, migrated: true, backupPath: null, error: '项目工作区已写入，但旧文件备份失败：' + error.message }
  }
  return { workspacePath: target, migrated: true, backupPath, error: null }
}

module.exports = { projectWorkspacePath, projectRuntimePath, prepareProjectWorkspace }
