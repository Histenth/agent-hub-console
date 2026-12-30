#!/usr/bin/env node
/** Fail if the tracked starter-home contains private data, projects, or unapproved skills. */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const starter = path.join(repoRoot, 'starter-home')
const skillRoot = path.join(starter, '通用', '技能')

// Public starter ships only a curated set of general-purpose skills.
const APPROVED_SKILLS = new Set([
  'apple-design',
  'doc-sync',
  'feasibility-check',
  'ia-design',
  'prd-analysis',
  'req-triage',
])

function walk(dir) {
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      fail('starter-home contains a symlink: ' + path.relative(repoRoot, full))
      continue
    }
    if (entry.isDirectory()) out.push(...walk(full))
    else out.push(full)
  }
  return out
}

let failed = false
function fail(message) {
  failed = true
  console.error(message)
}

if (!fs.existsSync(starter)) {
  console.error('starter-home directory is missing')
  process.exit(1)
}

const allFiles = walk(starter)
const skillFiles = allFiles.filter(file => path.basename(file).toLowerCase() === 'skill.md')
const skillDirs = fs.existsSync(skillRoot)
  ? fs.readdirSync(skillRoot, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(entry => entry.name)
  : []

for (const name of skillDirs) {
  if (!APPROVED_SKILLS.has(name)) fail('starter-home contains an unapproved skill folder: ' + name)
}
for (const name of APPROVED_SKILLS) {
  if (!skillFiles.some(file => path.relative(skillRoot, file).split(path.sep)[0] === name)) {
    fail('starter-home is missing an approved generic skill: ' + name)
  }
}
for (const file of skillFiles) {
  const relative = path.relative(skillRoot, file)
  const first = relative.split(path.sep)[0]
  if (relative.split(path.sep).length < 2 || !APPROVED_SKILLS.has(first)) {
    fail('starter-home contains an unapproved SKILL.md: ' + path.relative(repoRoot, file))
  }
}

const projectsDir = path.join(starter, '协作', 'bus', 'projects')
const projects = fs.existsSync(projectsDir)
  ? fs.readdirSync(projectsDir).filter(name => name !== '.gitkeep' && name !== 'README.md')
  : []
if (projects.length) {
  fail('starter-home contains projects; starter-home must stay empty:')
  for (const name of projects) fail('  ' + name)
}

const forbiddenNames = ['node_modules', 'dist', '.git', '.agenthub', 'artifacts', 'research', 'spikes', 'orchestration', 'cache-backups']
for (const name of forbiddenNames) {
  if (fs.existsSync(path.join(starter, name))) fail('starter-home contains private or build data: ' + name)
}
for (const file of allFiles) {
  const relative = path.relative(starter, file)
  const base = path.basename(file)
  if (base === '.env' || base.startsWith('.env.')) fail('starter-home contains environment data: ' + relative)
}
for (const skill of APPROVED_SKILLS) {
  const dir = path.join(skillRoot, skill)
  if (fs.existsSync(dir) && !fs.existsSync(path.join(dir, 'SKILL.md'))) fail('approved skill is missing SKILL.md: ' + skill)
}

if (failed) process.exit(1)
console.log('public starter-home is clean: ' + APPROVED_SKILLS.size + ' approved generic skills; no projects or private data')
