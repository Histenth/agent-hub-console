'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  classifyPlatformExecutable, probePlatformPath, readPlatformPathOverrides, writePlatformPathOverrides,
} = require('../src/electron/platform-paths.cjs')
const { definition, resolveExecutable } = require('../src/electron/platforms.cjs')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-platform-path-'))
test.after(() => fs.rmSync(tempRoot, { recursive: true, force: true }))
function touch(relative) {
  const file = path.join(tempRoot, relative)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '', 'utf8')
  return file
}

test('known executable names and Windows version metadata both identify a supported platform', () => {
  assert.equal(classifyPlatformExecutable('C:/apps/DeepSeek Harness.exe').platformId, 'dsh')
  assert.equal(classifyPlatformExecutable('C:/apps/ChatGPT.exe').platformId, 'codex')
  assert.equal(classifyPlatformExecutable('C:/apps/WorkBuddy-app.exe').platformId, 'workbuddy')
  assert.equal(classifyPlatformExecutable('C:/apps/Doubao.exe').platformId, 'doubao')
  const metadataMatch = classifyPlatformExecutable('C:/apps/mystery.exe', { productName: '豆包', fileDescription: 'AI 助手' })
  assert.equal(metadataMatch.platformId, 'doubao')
  assert.equal(metadataMatch.matchedBy, 'metadata')
  assert.equal(classifyPlatformExecutable('C:/apps/notepad.exe', { productName: 'Notepad' }), null)
})

test('folder probe prefers the versioned WorkBuddy app over its root launcher', async () => {
  const rootExe = touch('workbuddy/WorkBuddy.exe')
  const appExe = touch('workbuddy/versions/5.13.2/WorkBuddy-app.exe')
  const readMetadata = files => new Map(files.map(file => [file, { path: file, productName: 'WorkBuddy', fileDescription: 'WorkBuddy', companyName: 'Tencent', fileVersion: '5.13.2' }]))
  const result = await probePlatformPath(path.join(tempRoot, 'workbuddy'), { readMetadata })
  assert.equal(result.ok, true)
  assert.equal(result.candidates.length, 1)
  assert.equal(result.candidates[0].platformId, 'workbuddy')
  assert.equal(path.resolve(result.candidates[0].executablePath), path.resolve(appExe))
  assert.notEqual(path.resolve(result.candidates[0].executablePath), path.resolve(rootExe))
})

test('a directly selected unknown-named executable is confirmed by version metadata', async () => {
  const file = touch('mystery/app.exe')
  const readMetadata = files => new Map(files.map(item => [item, { path: item, productName: '豆包', fileDescription: '豆包 AI', companyName: 'ByteDance', fileVersion: '1.0' }]))
  const direct = await probePlatformPath(file, { readMetadata })
  assert.equal(direct.ok, true)
  assert.equal(direct.candidates[0].platformId, 'doubao')
  assert.equal(direct.candidates[0].matchedBy, 'metadata')
  const folder = await probePlatformPath(path.join(tempRoot, 'mystery'), { readMetadata })
  assert.equal(folder.ok, true)
  assert.equal(folder.candidates[0].platformId, 'doubao')
})

test('unknown and missing paths are rejected and a manual override wins over auto-detection', async () => {
  const unknown = touch('unknown/unknown.exe')
  const readMetadata = files => new Map(files.map(item => [item, { productName: 'Calculator' }]))
  const failed = await probePlatformPath(unknown, { readMetadata })
  assert.equal(failed.ok, false)
  assert.match(failed.error, /不是当前受支持|没有识别到/)
  assert.equal((await probePlatformPath(path.join(tempRoot, 'missing'))).ok, false)
  assert.equal(resolveExecutable(definition('doubao'), { doubao: unknown }), path.resolve(unknown))
})

test('manual executable overrides persist only known platforms with existing files', () => {
  const chosen = touch('custom/Doubao.exe')
  const store = path.join(tempRoot, 'platform-paths.json')
  const saved = writePlatformPathOverrides(store, { doubao: chosen, unknown: chosen, workbuddy: path.join(tempRoot, 'gone.exe') })
  assert.deepEqual(saved, { doubao: path.resolve(chosen) })
  assert.deepEqual(readPlatformPathOverrides(store), { doubao: path.resolve(chosen) })
  const before = fs.readFileSync(store, 'utf8')
  assert.deepEqual(readPlatformPathOverrides(store), { doubao: path.resolve(chosen) })
  assert.equal(fs.readFileSync(store, 'utf8'), before)
})
