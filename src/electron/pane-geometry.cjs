'use strict'

// All frame coordinates are CSS viewport pixels. Win32 positions are native
// screen coordinates. Use the measured client origin and extent, not the
// vendor Electron runtime's potentially inconsistent display metrics.
function cssToNativeRect(rect, viewport, host) {
  const { x: ox, y: oy } = host.clientOrigin
  const { left, top, right, bottom } = host.clientRect
  const sx = (right - left) / viewport.width
  const sy = (bottom - top) / viewport.height
  if (![ox, oy, sx, sy, rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) ||
      sx <= 0 || sy <= 0 || rect.width < 0 || rect.height < 0 ||
      Math.abs(sx / sy - 1) > 0.08) {
    throw new Error('Invalid or stale CSS/native viewport measurements')
  }
  const x = Math.round(ox + rect.x * sx)
  const y = Math.round(oy + rect.y * sy)
  return {
    x, y,
    width: Math.max(0, Math.round(ox + (rect.x + rect.width) * sx) - x),
    height: Math.max(0, Math.round(oy + (rect.y + rect.height) * sy) - y),
  }
}

function rectMatches(actual, expected, tolerance = 8) {
  return !!actual &&
    Math.abs(actual.left - expected.x) <= tolerance &&
    Math.abs(actual.top - expected.y) <= tolerance &&
    Math.abs(actual.right - expected.x - expected.width) <= tolerance &&
    Math.abs(actual.bottom - expected.y - expected.height) <= tolerance
}

module.exports = { cssToNativeRect, rectMatches }
