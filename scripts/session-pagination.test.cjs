'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

// Deep ( >500 ) session pagination regression: the fixture stubs provider
// listSessions in-place and exercises the real session service scan/cache/
// offset/hasMore logic. Uses the tsx loader because the service is TypeScript.
test('session service pages beyond 500 sessions with zero-event refill, ordering and hasMore', async (t) => {
  const root = path.resolve(__dirname, '..')
  const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs')
  const fixture = path.join(root, 'scripts', 'session-pagination-check.mts')
  const result = spawnSync(process.execPath, [tsxCli, fixture], { cwd: root, encoding: 'utf8', timeout: 120000, maxBuffer: 8 * 1024 * 1024 })
  assert.equal(result.status, 0, 'fixture failed: ' + ((result.stderr || '') + (result.stdout || '')).slice(-1200))
  const lines = String(result.stdout || '').trim().split(/\r?\n/).filter(Boolean)
  let data
  try { data = JSON.parse(lines[lines.length - 1]) } catch { assert.fail('unparseable fixture output: ' + String(result.stdout || '').slice(-800)) }
  if (data.skipped) { t.skip(data.reason); return }
  assert.equal(data.badCount, 0)
  assert.deepEqual({ expected: data.out.dsh.expected, got: data.out.dsh.got, pages: data.out.dsh.pages }, { expected: 1111, got: 1111, pages: 14 })
  assert.deepEqual({ expected: data.out.codex.expected, got: data.out.codex.got, pages: data.out.codex.pages }, { expected: 700, got: 700, pages: 9 })
  assert.deepEqual({ expected: data.out.workbuddy.expected, got: data.out.workbuddy.got, pages: data.out.workbuddy.pages }, { expected: 945, got: 945, pages: 12 })
  assert.deepEqual({ expected: data.out.merged.expected, got: data.out.merged.got, pages: data.out.merged.pages }, { expected: 2756, got: 2756, pages: 38 })
  for (const key of ['dsh', 'codex', 'workbuddy', 'merged']) {
    assert.equal(data.out[key].dupes, 0, key + ' has duplicates across pages')
    assert.equal(data.out[key].sorted, true, key + ' pages are not sorted across boundaries')
    assert.equal(data.out[key].endHasMore, false, key + ' hasMore should be false on the final page')
  }
  assert.deepEqual(data.out.limitClamp, { returned: 500, limit: 500 })
  assert.deepEqual(data.out.emptyWindow, { returned: 0, hasMore: false })
  assert.deepEqual(data.out.beyondScanCap, { returned: 0, hasMore: false })
})
