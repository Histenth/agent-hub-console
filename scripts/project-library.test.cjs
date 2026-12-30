const test = require('node:test')
const assert = require('node:assert/strict')
const { slugFromName } = require('../src/electron/project-library.cjs')

test('project ids from Chinese names stay filesystem-safe', () => {
  const id = slugFromName('验证项目切换-1828')
  assert.equal(id, '1828')
  assert.match(id, /^[a-z0-9][a-z0-9-]*$/)
})

test('pure Chinese project names fall back to a generated id', () => {
  assert.match(slugFromName('中文项目'), /^project-[a-f0-9]{6}$/)
})
