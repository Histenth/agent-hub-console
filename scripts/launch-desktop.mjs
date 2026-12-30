#!/usr/bin/env node
/**
 * Start the desktop task room using the signed DeepSeek Harness Electron
 * runtime. On this machine the official npm Electron binary crashes before
 * app.whenReady(), so the vendor runtime is used as the desktop shell.
 *
 * Usage:
 *   npm run desktop:launch
 *   node scripts/launch-desktop.mjs
 *
 * Configuration (environment or .env):
 *   DSH_DESKTOP_ROOT=<path to the DeepSeek Harness install folder>
 *   AGENTHUB_DESKTOP_RUNTIME_DIR=<path to an already prepared runtime> (optional)
 *   AGENTHUB_DESKTOP_RUNTIME_CACHE=<cache folder> (optional)
 *
 * Every run appends to %LOCALAPPDATA%/AgentHubConsole/logs/launcher.log.
 * Failures set a non-zero exit code; launch-desktop.vbs shows them in a
 * message box instead of silently doing nothing.
 */
import 'dotenv/config'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { prepareRuntimeCacheDirectory, APP_DIR_MARKER, assertManagedAppReplaceable } from './runtime-cache.mjs'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(repoRoot, 'dist', 'desktop')
const appSource = {
  package: path.join(repoRoot, 'package.json'),
  electron: path.join(repoRoot, 'src', 'electron'),
  koffi: path.join(repoRoot, 'node_modules', 'koffi'),
  koromix: path.join(repoRoot, 'node_modules', '@koromix'),
}
const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
const cacheRoot = process.env.AGENTHUB_DESKTOP_RUNTIME_CACHE
  ? path.resolve(process.env.AGENTHUB_DESKTOP_RUNTIME_CACHE)
  : path.join(localAppData, 'AgentHubConsole', 'runtime-dsh')
const readyRuntime = process.env.AGENTHUB_DESKTOP_RUNTIME_DIR
  ? path.resolve(process.env.AGENTHUB_DESKTOP_RUNTIME_DIR)
  : null
const dshRoot = process.env.DSH_DESKTOP_ROOT ? path.resolve(process.env.DSH_DESKTOP_ROOT) : null
const logDir = path.join(localAppData, 'AgentHubConsole', 'logs')
const logPath = path.join(logDir, 'launcher.log')
const lockPath = path.join(logDir, 'launcher.lock')
let lockOwned = false

function log(message) {
  const line = new Date().toISOString() + ' ' + message
  try {
    fs.mkdirSync(logDir, { recursive: true })
    try {
      if (fs.statSync(logPath).size > 1024 * 1024) fs.renameSync(logPath, logPath + '.old')
    } catch {}
    fs.appendFileSync(logPath, line + '\n', 'utf8')
  } catch {}
  console.log('[desktop] ' + message)
}

function detail(error) {
  return error instanceof Error ? (error.stack || error.message) : String(error)
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function retry(action, label, attempts = 6, delayMs = 400) {
  let lastError = null
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try { action(); return }
    catch (error) {
      lastError = error
      if (attempt < attempts) {
        log('waiting to ' + label + ' (attempt ' + attempt + '/' + attempts + '): ' + (error && error.message ? error.message : error))
        sleepSync(delayMs)
      }
    }
  }
  throw lastError || new Error(label + ' failed')
}

function copyEntry(src, dest) {
  if (!fs.existsSync(src)) return
  // Copy manually: Node's fs.cpSync crashed with STATUS_STACK_BUFFER_OVERRUN on
  // this host when copying src/electron through a Chinese path.
  const visit = (from, to) => {
    const stat = fs.lstatSync(from)
    if (stat.isSymbolicLink()) {
      const target = fs.statSync(from)
      if (target.isDirectory()) {
        fs.mkdirSync(to, { recursive: true })
        for (const entry of fs.readdirSync(from)) visit(path.join(from, entry), path.join(to, entry))
      } else {
        fs.mkdirSync(path.dirname(to), { recursive: true })
        fs.copyFileSync(from, to)
      }
      return
    }
    if (stat.isDirectory()) {
      fs.mkdirSync(to, { recursive: true })
      for (const entry of fs.readdirSync(from)) visit(path.join(from, entry), path.join(to, entry))
      return
    }
    if (stat.isFile()) {
      fs.mkdirSync(path.dirname(to), { recursive: true })
      fs.copyFileSync(from, to)
    }
  }
  visit(src, dest)
}

function acquireLauncherLock() {
  fs.mkdirSync(logDir, { recursive: true })
  try {
    fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' })
    lockOwned = true
    return true
  } catch (error) {
    if (!error || error.code !== 'EEXIST') { log('WARN could not create launcher lock: ' + (error && error.message ? error.message : error)); lockOwned = true; return true }
    try {
      const age = Date.now() - fs.statSync(lockPath).mtimeMs
      if (age > 60000) {
        fs.rmSync(lockPath, { force: true })
        fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' })
        lockOwned = true
        return true
      }
    } catch {}
    return false
  }
}

function releaseLauncherLock() {
  if (!lockOwned) return
  try {
    if (fs.readFileSync(lockPath, 'utf8').trim() === String(process.pid)) fs.rmSync(lockPath, { force: true })
  } catch {}
  lockOwned = false
}

function findRunningAgentHub(runtimeRoot) {
  try {
    const root = runtimeRoot.replace(/'/g, "''")
    const script = [
      "$ErrorActionPreference='SilentlyContinue'",
      "$root='" + root + "'",
      "$main = Get-CimInstance Win32_Process -Filter \"Name='DeepSeek Harness.exe'\" | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -match '--no-sandbox' -and $_.CommandLine -notmatch '--type=' -and $_.CommandLine -notmatch 'mcp-workbuddy' } | Select-Object -First 1",
      "if ($main) { [Console]::Out.Write($main.ProcessId) }",
    ].join('; ')
    const output = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'],
    })
    return String(output || '').trim()
  } catch (error) {
    log('WARN running-instance probe failed: ' + (error && error.message ? error.message : error))
    return ''
  }
}

function launchElectron(exe, runtimeRoot, env) {
  return new Promise((resolve, reject) => {
    const args = ['--no-sandbox', ...process.argv.slice(2)]
    const child = spawn(exe, args, { cwd: runtimeRoot, env, detached: true, stdio: 'ignore', windowsHide: false })
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.unref()
      resolve({ exited: false, code: null, signal: null })
    }, 1800)
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ exited: true, code, signal })
    })
  })
}

function isManagedAppDir(dir) {
  try {
    const marker = JSON.parse(fs.readFileSync(path.join(dir, APP_DIR_MARKER), 'utf8'))
    return Boolean(marker && marker.owner === 'AgentHubConsole' && marker.kind === 'managed-app')
  } catch { return false }
}

function replaceAppDir(runtimeRoot) {
  const resources = path.join(runtimeRoot, 'resources')
  const appRoot = path.join(resources, 'app')
  const nonce = process.pid + '-' + Date.now()
  const staging = path.join(resources, 'app.staging-' + nonce)
  const backup = path.join(resources, 'app.old-' + nonce)
  fs.mkdirSync(resources, { recursive: true })
  // Directory-ownership guard: a runtime that already carries an exe is only
  // safe to replace when its resources/app is OUR managed copy. A runtime whose
  // app directory predates AgentHub (e.g. an install directory mis-pointed as
  // the cache, or a pre-existing vendor app) must never be emptied — replacing
  // it would destroy unmanaged content. Only a directory we previously stamped
  // (or a runtime without an existing app dir) is eligible for replacement.
  assertManagedAppReplaceable(runtimeRoot)
  try {
    fs.mkdirSync(staging, { recursive: true })
    copyEntry(appSource.package, path.join(staging, 'package.json'))
    copyEntry(appSource.electron, path.join(staging, 'src', 'electron'))
    copyEntry(distDir, path.join(staging, 'dist', 'desktop'))
    copyEntry(appSource.koffi, path.join(staging, 'node_modules', 'koffi'))
    copyEntry(appSource.koromix, path.join(staging, 'node_modules', '@koromix'))
    fs.writeFileSync(path.join(staging, APP_DIR_MARKER), JSON.stringify({ owner: 'AgentHubConsole', kind: 'managed-app', schemaVersion: 1, replacedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')
    if (fs.existsSync(appRoot)) {
      retry(() => fs.renameSync(appRoot, backup), 'move the previous app directory', 8, 400)
    }
    retry(() => fs.renameSync(staging, appRoot), 'activate the new app directory', 4, 250)
    // Clean stale sibling directories ONLY after activation, and only when
    // they carry our valid ownership marker. A personal/unmanaged app.old-* or
    // app.staging-* directory is never deleted just because of its name.
    for (const name of fs.readdirSync(resources)) {
      if (!/^app\.(staging|old)-/.test(name)) continue
      const candidate = path.join(resources, name)
      if (candidate === appRoot || candidate === backup) continue
      try {
        if (!fs.statSync(candidate).isDirectory() || !isManagedAppDir(candidate)) continue
        fs.rmSync(candidate, { recursive: true, force: true })
      } catch {}
    }
  } catch (error) {
    try { if (!fs.existsSync(appRoot) && fs.existsSync(backup)) fs.renameSync(backup, appRoot) } catch {}
    try { if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true }) } catch {}
    throw new Error('无法更新桌面运行时目录：' + (error && error.message ? error.message : error) + '。如果旧版 AgentHub 仍在运行或文件被杀毒软件占用，请关闭旧实例后重试。')
  }
  try { fs.rmSync(backup, { recursive: true, force: true }) } catch (error) {
    log('WARN could not remove the previous app copy: ' + (error && error.message ? error.message : error))
  }
}

function buildEnv() {
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // When launched from the project checkout, let the client read its task board.
  const surroundingProject = path.resolve(repoRoot, '..')
  if (!env.AGENTHUB_PROJECT_DIR && fs.existsSync(path.join(surroundingProject, 'tasks')) && fs.existsSync(path.join(surroundingProject, 'PROJECT.md'))) {
    env.AGENTHUB_PROJECT_DIR = surroundingProject
  }
  return env
}

async function main() {
  log('launch requested: ' + process.argv.slice(2).join(' '))
  if (!acquireLauncherLock()) {
    log('another launcher is already preparing AgentHub; leaving it to finish')
    return
  }
  let runtimeRoot
  if (readyRuntime) {
    if (!fs.existsSync(path.join(readyRuntime, 'DeepSeek Harness.exe'))) {
      throw new Error('AGENTHUB_DESKTOP_RUNTIME_DIR 指向的目录里没有 DeepSeek Harness.exe：' + readyRuntime)
    }
    runtimeRoot = readyRuntime
  } else {
    if (!dshRoot) {
      throw new Error('请设置 DSH_DESKTOP_ROOT（DeepSeek Harness 安装目录），或设置 AGENTHUB_DESKTOP_RUNTIME_DIR。')
    }
    const sourceExe = path.join(dshRoot, 'DeepSeek Harness.exe')
    if (!fs.existsSync(sourceExe)) throw new Error('DSH_DESKTOP_ROOT 下没有 DeepSeek Harness.exe：' + dshRoot)
    const cacheExe = path.join(cacheRoot, 'DeepSeek Harness.exe')
    if (!fs.existsSync(cacheExe)) {
      log('preparing vendor runtime at ' + cacheRoot)
      prepareRuntimeCacheDirectory(cacheRoot, { sourceRoot: dshRoot })
      for (const entry of fs.readdirSync(dshRoot, { withFileTypes: true })) {
        if (entry.name === 'resources' || entry.name === 'Uninstall DeepSeek Harness.exe' || entry.name === 'debug.log') continue
        copyEntry(path.join(dshRoot, entry.name), path.join(cacheRoot, entry.name))
      }
      fs.mkdirSync(path.join(cacheRoot, 'resources'), { recursive: true })
      if (!fs.existsSync(cacheExe)) throw new Error('运行时缓存准备未完成，没有生成 DeepSeek Harness.exe：' + cacheRoot)
    }
    runtimeRoot = cacheRoot
  }
  const exe = path.join(runtimeRoot, 'DeepSeek Harness.exe')
  const env = buildEnv()

  // If AgentHub is already alive, never replace the files under it. A second
  // Electron instance hands focus to the first one and exits cleanly.
  const runningPid = findRunningAgentHub(runtimeRoot)
  if (runningPid) {
    log('AgentHub is already running (pid ' + runningPid + '); requesting focus')
    const focus = await launchElectron(exe, runtimeRoot, env)
    if (focus.exited && focus.code !== 0) {
      throw new Error('无法唤起已运行的 AgentHub（Electron 退出码 ' + focus.code + '）。请先手动关闭旧的 AgentHub 窗口后再打开。')
    }
    log('focus request sent')
    return
  }

  try {
    // Keep the runtime's read-only DSH/Codex session bridge in step with the
    // server providers. This is a small esbuild pass, not a second Electron build.
    await import('./build-session-service.mjs')
  } catch (error) {
    throw new Error('无法构建会话读取桥：' + (error instanceof Error ? error.message : String(error)))
  }
  if (!fs.existsSync(path.join(distDir, 'index.html'))) {
    throw new Error('dist/desktop/index.html 不存在。请先运行 npm run desktop:build。')
  }
  replaceAppDir(runtimeRoot)
  log('app files copied to ' + path.join(runtimeRoot, 'resources', 'app'))
  log('launching ' + exe)
  const child = await launchElectron(exe, runtimeRoot, env)
  if (child.exited) {
    throw new Error('Electron 在窗口就绪前退出（code=' + child.code + ', signal=' + child.signal + '）。详情见 ' + logPath)
  }
  log('desktop process started')
}

try {
  await main()
} catch (error) {
  log('ERROR ' + detail(error))
  console.error('[desktop] ' + (error instanceof Error ? error.message : String(error)))
  process.exitCode = 1
} finally {
  releaseLauncherLock()
}
