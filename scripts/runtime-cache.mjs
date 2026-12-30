import fs from 'node:fs'
import path from 'node:path'

// The launch cache is executable runtime content, not a scratch directory we may
// delete blindly. Only a directory that is empty, or that carries our own
// ownership marker, is eligible for recreation.
export const RUNTIME_CACHE_MARKER = '.agenthub-runtime-cache.json'
// Marker stamped into a runtime's resources/app to prove it is an
// AgentHub-managed copy. A runtime that already carries an exe but whose app
// directory lacks this marker is never replaced.
export const APP_DIR_MARKER = '.agenthub-managed-app'

// Verify that a runtime directory whose resources/app already exists is safe to
// replace: only our own previously-stamped app (or a runtime with no app dir
// yet) may be replaced. Returns { ok: true } or throws. A pre-existing,
// unmanaged app directory is preserved, never emptied.
function hasOwnershipMarker(file, expectedKind) {
  try {
    const marker = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Boolean(marker && marker.owner === 'AgentHubConsole' && marker.kind === expectedKind)
  } catch { return false }
}

export function assertManagedAppReplaceable(runtimeRoot, options = {}) {
  const root = path.resolve(String(runtimeRoot || ''))
  const marker = options.marker || APP_DIR_MARKER
  const appRoot = path.join(root, 'resources', 'app')
  if (fs.existsSync(appRoot)) {
    if (hasOwnershipMarker(path.join(appRoot, marker), 'managed-app')) return { ok: true, appRoot, managed: true }
    throw new Error('运行时目录已有 exe 但其 resources/app 不是 AgentHub 托管的副本（缺少或无效 ' + marker + '），拒绝替换以保护原内容：' + appRoot)
  }
  if (hasOwnershipMarker(path.join(root, RUNTIME_CACHE_MARKER), 'desktop-runtime-cache')) return { ok: true, appRoot, managed: false, ownedRuntime: true }
  if (fs.existsSync(path.join(root, 'DeepSeek Harness.exe'))) {
    throw new Error('运行时目录已有 exe 但既没有 AgentHub 托管 app，也没有运行时缓存归属标记，拒绝替换：' + root)
  }
  return { ok: true, appRoot, managed: false }
}

export function prepareRuntimeCacheDirectory(cacheRoot, options = {}) {
  const resolved = path.resolve(String(cacheRoot || ''))
  if (!resolved) throw new Error('运行时缓存路径为空')
  const parsed = path.parse(resolved)
  if (resolved === parsed.root) throw new Error('拒绝把磁盘根目录作为运行时缓存：' + resolved)
  if (options.sourceRoot) {
    const source = path.resolve(String(options.sourceRoot))
    if (resolved === source) throw new Error('AGENTHUB_DESKTOP_RUNTIME_CACHE 不能与 DSH 安装目录相同')
  }
  let stat = null
  try { stat = fs.statSync(resolved) } catch (error) { if (!error || error.code !== 'ENOENT') throw error }
  if (stat && !stat.isDirectory()) throw new Error('运行时缓存路径不是目录：' + resolved)
  const markerPath = path.join(resolved, RUNTIME_CACHE_MARKER)
  let owned = false
  try {
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'))
    owned = Boolean(marker && marker.owner === 'AgentHubConsole' && marker.kind === 'desktop-runtime-cache')
  } catch {}
  if (stat) {
    const entries = fs.readdirSync(resolved)
    if (entries.length && !owned) {
      throw new Error('AGENTHUB_DESKTOP_RUNTIME_CACHE 指向已有内容但不是 AgentHub 管理的缓存目录，拒绝清空：' + resolved + '。请改用空目录或新的缓存路径。')
    }
    // A partial/mixed cache may carry our root marker but an UNMANAGED
    // resources/app (e.g. an exe was deleted from a vendor install). Rebuilding
    // the cache must not recursively delete that unmanaged app.
    if (owned) {
      const appRoot = path.join(resolved, 'resources', 'app')
      if (fs.existsSync(appRoot) && !hasOwnershipMarker(path.join(appRoot, APP_DIR_MARKER), 'managed-app')) {
        throw new Error('运行时缓存为混合目录：resources/app 不是 AgentHub 托管副本（缺少或无效 ' + APP_DIR_MARKER + '），拒绝清空以保护原内容：' + appRoot)
      }
      const resources = path.join(resolved, 'resources')
      if (fs.existsSync(resources)) {
        for (const name of fs.readdirSync(resources)) {
          if (!/^app\.(staging|old)-/.test(name)) continue
          const dir = path.join(resources, name)
          let managed = false
          try { managed = fs.statSync(dir).isDirectory() && hasOwnershipMarker(path.join(dir, APP_DIR_MARKER), 'managed-app') } catch { managed = false }
          if (!managed) throw new Error('运行时缓存为混合目录：' + dir + ' 不是 AgentHub 托管副本，拒绝清空以保护原内容')
        }
      }
    }
  }
  fs.rmSync(resolved, { recursive: true, force: true })
  fs.mkdirSync(resolved, { recursive: true })
  fs.writeFileSync(markerPath, JSON.stringify({ owner: 'AgentHubConsole', kind: 'desktop-runtime-cache', schemaVersion: 1, createdAt: new Date().toISOString() }, null, 2) + '\n', 'utf8')
  return { root: resolved, marker: markerPath }
}
