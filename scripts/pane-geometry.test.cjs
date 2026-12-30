'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { cssToNativeRect, rectMatches } = require('../src/electron/pane-geometry.cjs')
const frame = { x: 300, y: 80, width: 760, height: 500 }
const viewport = { width: 1280, height: 800 }
function host(scale, x = 0, y = 0) {
  return { clientOrigin: { x, y }, clientRect: { left: 0, top: 0, right: viewport.width * scale, bottom: viewport.height * scale } }
}
test('100% scale, moved host', () => assert.deepEqual(cssToNativeRect(frame, viewport, host(1, 50, 25)), { x: 350, y: 105, width: 760, height: 500 }))
test('150% scale, negative monitor origin', () => assert.deepEqual(cssToNativeRect(frame, viewport, host(1.5, -1920, 15)), { x: -1470, y: 135, width: 1140, height: 750 }))
test('zero-width clip stays empty', () => assert.equal(cssToNativeRect({ ...frame, width: 0 }, viewport, host(1.5)).width, 0))
test('stale mixed viewport rejected', () => assert.throws(() => cssToNativeRect(frame, viewport, { ...host(1), clientRect: { left: 0, top: 0, right: 1920, bottom: 800 } })))
test('actual window outside pane or minimum-size refusal detectable', () => {
  const target = cssToNativeRect(frame, viewport, host(1.5))
  assert.equal(rectMatches({ left: target.x, top: target.y, right: target.x + target.width, bottom: target.y + target.height }, target), true)
  assert.equal(rectMatches({ left: 30, top: 240, right: 1169, bottom: 1019 }, target), false)
  assert.equal(rectMatches({ left: target.x, top: target.y, right: target.x + target.width + 100, bottom: target.y + target.height }, target), false)
})
