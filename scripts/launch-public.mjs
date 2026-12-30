#!/usr/bin/env node
/**
 * Launch the GitHub/public edition with a clean AgentHub home.
 *
 * The local test edition keeps its own .env / AGENTHUB_HOME (and may contain
 * private skills). This launcher never reuses that home. Inside the portable
 * public wrapper it uses the wrapper's ../data folder; a standalone source
 * checkout instead copies the tracked starter-home to a separate home outside
 * the repository.
 *
 *   npm run desktop:launch:public
 *   node scripts/launch-public.mjs --dry-run
 *
 * Override the clean home with AGENTHUB_PUBLIC_HOME.
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const starterHome = path.join(repoRoot, 'starter-home')
const wrapperRoot = path.dirname(repoRoot)
const portableData = path.join(wrapperRoot, 'data')
const portableWrapper = fs.existsSync(portableData) && fs.existsSync(path.join(wrapperRoot, 'README.md'))
const home = process.env.AGENTHUB_PUBLIC_HOME ? path.resolve(process.env.AGENTHUB_PUBLIC_HOME) : (portableWrapper ? portableData : path.join(os.homedir(), 'AgentHubConsole-public'))
const userData = process.env.AGENTHUB_PUBLIC_USER_DATA ? path.resolve(process.env.AGENTHUB_PUBLIC_USER_DATA) : path.join(os.homedir(), 'AgentHubConsole-public-userdata')
const dryRun = process.argv.includes('--dry-run')

if (!fs.existsSync(starterHome)) throw new Error('缺少 starter-home；这不是可供公开版启动的检出。')
if (!fs.existsSync(home)) {
  fs.mkdirSync(home, { recursive: true })
  fs.cpSync(starterHome, home, { recursive: true })
  console.log('[public] initialized clean AgentHub home: ' + home)
} else {
  // Never overwrite an existing public home. Make sure the base layout exists.
  fs.mkdirSync(path.join(home, '协作', 'bus', 'projects'), { recursive: true })
  fs.mkdirSync(path.join(home, '通用', '技能'), { recursive: true })
  fs.mkdirSync(path.join(home, '通用', '规则'), { recursive: true })
  console.log('[public] using existing public AgentHub home: ' + home)
}

const env = { ...process.env, AGENTHUB_HOME: home, AGENTHUB_PUBLIC_EDITION: '1', AGENTHUB_USER_DATA_DIR: userData }
// The local test profile may point these at private projects/skills/ledgers.
for (const key of ['AGENTHUB_PROJECT_DIR', 'AGENTHUB_ORCHESTRATION_DIR', 'AGENTHUB_SKILL_LIBRARY']) delete env[key]

if (dryRun) {
  console.log(JSON.stringify({ edition: 'public', home, userData, components: ['协作/bus/projects', '通用/技能', '通用/规则'] }, null, 2))
  process.exit(0)
}

const child = spawn(process.execPath, [path.join(repoRoot, 'scripts', 'launch-desktop.mjs'), ...process.argv.slice(2)], { cwd: repoRoot, env, stdio: 'inherit' })
child.on('error', (error) => { console.error(error); process.exitCode = 1 })
child.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1) })
