'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

let helper
async function loadHelper() { if (!helper) helper = await import('./runtime-cache.mjs'); return helper }
function tempRoot() { return fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-runtime-cache-')) }

test('initializes an empty cache and writes its ownership marker', async () => {
  const { prepareRuntimeCacheDirectory, RUNTIME_CACHE_MARKER } = await loadHelper()
  const root = tempRoot()
  try {
    const cache = path.join(root, 'empty-cache')
    const prepared = prepareRuntimeCacheDirectory(cache)
    assert.equal(prepared.root, path.resolve(cache))
    const marker = JSON.parse(fs.readFileSync(path.join(cache, RUNTIME_CACHE_MARKER), 'utf8'))
    assert.equal(marker.owner, 'AgentHubConsole')
    assert.equal(marker.kind, 'desktop-runtime-cache')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('refuses to clear an unowned non-empty directory and preserves its files', async () => {
  const { prepareRuntimeCacheDirectory } = await loadHelper()
  const root = tempRoot()
  try {
    const cache = path.join(root, 'precious')
    fs.mkdirSync(cache)
    fs.writeFileSync(path.join(cache, 'notes.txt'), 'do not delete', 'utf8')
    assert.throws(() => prepareRuntimeCacheDirectory(cache), /拒绝清空/)
    assert.equal(fs.readFileSync(path.join(cache, 'notes.txt'), 'utf8'), 'do not delete')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('clears only a partial cache that carries the AgentHub ownership marker', async () => {
  const { prepareRuntimeCacheDirectory, RUNTIME_CACHE_MARKER } = await loadHelper()
  const root = tempRoot()
  try {
    const cache = path.join(root, 'owned-cache')
    fs.mkdirSync(cache)
    fs.writeFileSync(path.join(cache, RUNTIME_CACHE_MARKER), JSON.stringify({ owner: 'AgentHubConsole', kind: 'desktop-runtime-cache' }), 'utf8')
    fs.writeFileSync(path.join(cache, 'partial.bin'), 'old', 'utf8')
    prepareRuntimeCacheDirectory(cache)
    assert.equal(fs.existsSync(path.join(cache, 'partial.bin')), false)
    assert.equal(fs.existsSync(path.join(cache, RUNTIME_CACHE_MARKER)), true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('refuses the source install as cache and refuses a file path', async () => {
  const { prepareRuntimeCacheDirectory } = await loadHelper()
  const root = tempRoot()
  try {
    const source = path.join(root, 'source')
    fs.mkdirSync(source)
    fs.writeFileSync(path.join(source, 'keep.txt'), 'source', 'utf8')
    assert.throws(() => prepareRuntimeCacheDirectory(source, { sourceRoot: source }), /不能与 DSH 安装目录相同/)
    assert.equal(fs.existsSync(path.join(source, 'keep.txt')), true)
    const file = path.join(root, 'not-a-directory')
    fs.writeFileSync(file, 'file', 'utf8')
    assert.throws(() => prepareRuntimeCacheDirectory(file), /不是目录/)
    assert.equal(fs.readFileSync(file, 'utf8'), 'file')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('a runtime that already carries an exe but no managed-app marker is never replaced', async () => {
  const { assertManagedAppReplaceable, APP_DIR_MARKER } = await loadHelper()
  const root = tempRoot()
  try {
    const runtime = path.join(root, 'pre-existing-runtime')
    const app = path.join(runtime, 'resources', 'app')
    fs.mkdirSync(app, { recursive: true })
    fs.writeFileSync(path.join(runtime, 'DeepSeek Harness.exe'), 'vendor', 'utf8')
    fs.writeFileSync(path.join(app, 'index.js'), 'unmanaged vendor app', 'utf8')
    // No managed-app marker: replacement must be refused and the app preserved.
    assert.throws(() => assertManagedAppReplaceable(runtime), /不是 AgentHub 托管的副本/)
    assert.equal(fs.readFileSync(path.join(app, 'index.js'), 'utf8'), 'unmanaged vendor app')
    // A runtime with no app directory at all is replaceable (first install).
    const fresh = path.join(root, 'fresh-runtime')
    fs.mkdirSync(path.join(fresh, 'resources'), { recursive: true })
    assert.equal(assertManagedAppReplaceable(fresh).ok, true)
    // A runtime whose app carries the marker is replaceable (our own copy).
    fs.writeFileSync(path.join(app, APP_DIR_MARKER), JSON.stringify({ owner: 'AgentHubConsole', kind: 'managed-app' }), 'utf8')
    assert.equal(assertManagedAppReplaceable(runtime).managed, true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('refuses an existing exe without app or runtime ownership marker and accepts a marked cache', async () => {
  const { assertManagedAppReplaceable, RUNTIME_CACHE_MARKER } = await loadHelper()
  const root = tempRoot()
  try {
    const runtime = path.join(root, 'mispointed-runtime')
    fs.mkdirSync(path.join(runtime, 'resources'), { recursive: true })
    fs.writeFileSync(path.join(runtime, 'DeepSeek Harness.exe'), 'vendor', 'utf8')
    assert.throws(() => assertManagedAppReplaceable(runtime), /既没有 AgentHub 托管 app，也没有运行时缓存归属标记/)
    assert.equal(fs.existsSync(path.join(runtime, 'DeepSeek Harness.exe')), true)
    fs.writeFileSync(path.join(runtime, RUNTIME_CACHE_MARKER), JSON.stringify({ owner: 'AgentHubConsole', kind: 'desktop-runtime-cache' }), 'utf8')
    assert.equal(assertManagedAppReplaceable(runtime).ownedRuntime, true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('rejects a forged or corrupt managed-app marker and preserves app content', async () => {
  const { assertManagedAppReplaceable, APP_DIR_MARKER } = await loadHelper()
  const root = tempRoot()
  try {
    const runtime = path.join(root, 'runtime')
    const app = path.join(runtime, 'resources', 'app')
    fs.mkdirSync(app, { recursive: true })
    fs.writeFileSync(path.join(runtime, 'DeepSeek Harness.exe'), 'vendor', 'utf8')
    fs.writeFileSync(path.join(app, 'index.js'), 'keep', 'utf8')
    fs.writeFileSync(path.join(app, APP_DIR_MARKER), JSON.stringify({ owner: 'OtherApp', kind: 'managed-app' }), 'utf8')
    assert.throws(() => assertManagedAppReplaceable(runtime), /缺少或无效/)
    assert.equal(fs.readFileSync(path.join(app, 'index.js'), 'utf8'), 'keep')
    fs.writeFileSync(path.join(app, APP_DIR_MARKER), 'not-json', 'utf8')
    assert.throws(() => assertManagedAppReplaceable(runtime), /缺少或无效/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- RUNTIME-MIXED-1230: a marked partial cache with an unmanaged app is refused ---
test('refuses a marked partial cache that still contains an unmanaged app and preserves it', async () => {
  const { prepareRuntimeCacheDirectory, RUNTIME_CACHE_MARKER, APP_DIR_MARKER } = await loadHelper()
  const root = tempRoot()
  try {
    const cache = path.join(root, 'mixed-cache')
    fs.mkdirSync(path.join(cache, 'resources', 'app'), { recursive: true })
    fs.writeFileSync(path.join(cache, RUNTIME_CACHE_MARKER), JSON.stringify({ owner: 'AgentHubConsole', kind: 'desktop-runtime-cache', schemaVersion: 1 }), 'utf8')
    fs.writeFileSync(path.join(cache, 'resources', 'app', 'index.js'), 'vendor app, do not delete', 'utf8')
    fs.writeFileSync(path.join(cache, 'resources', 'app', APP_DIR_MARKER), JSON.stringify({ owner: 'SomeoneElse', kind: 'managed-app' }), 'utf8')
    assert.throws(() => prepareRuntimeCacheDirectory(cache), /混合目录/)
    assert.equal(fs.readFileSync(path.join(cache, 'resources', 'app', 'index.js'), 'utf8'), 'vendor app, do not delete')
    assert.equal(fs.existsSync(path.join(cache, 'resources', 'app', APP_DIR_MARKER)), true)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// --- UNMANAGED-SIBLING-1230: rebuild must not delete an unmanaged app.old-* sibling ---
test('refuses a marked partial cache with an unmanaged app.old-* sibling and preserves it', async () => {
  const { prepareRuntimeCacheDirectory, RUNTIME_CACHE_MARKER } = await loadHelper()
  const root = tempRoot()
  try {
    const cache = path.join(root, 'mixed-old')
    const oldDir = path.join(cache, 'resources', 'app.old-personal')
    fs.mkdirSync(oldDir, { recursive: true })
    fs.writeFileSync(path.join(cache, RUNTIME_CACHE_MARKER), JSON.stringify({ owner: 'AgentHubConsole', kind: 'desktop-runtime-cache' }), 'utf8')
    fs.writeFileSync(path.join(oldDir, 'notes.txt'), 'keep me', 'utf8')
    assert.throws(() => prepareRuntimeCacheDirectory(cache), /混合目录/)
    assert.equal(fs.readFileSync(path.join(oldDir, 'notes.txt'), 'utf8'), 'keep me')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
