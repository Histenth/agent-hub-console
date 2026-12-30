'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const capabilities = require('../src/electron/orchestration-capabilities.cjs')

test('every required orchestration stage is declared for all four platforms without overclaiming', () => {
  const list = capabilities.listOrchestrationCapabilities()
  assert.deepEqual(list.map(item => item.platformId).sort(), ['codex', 'doubao', 'dsh', 'workbuddy'])
  for (const platform of list) {
    assert.deepEqual(platform.stages.map(stage => stage.id), capabilities.stages)
    for (const stage of platform.stages) {
      assert.ok(['yes', 'partial', 'no'].includes(stage.supported), platform.platformId + ' ' + stage.id)
      assert.ok(stage.note && stage.note.length > 3, platform.platformId + ' ' + stage.id + ' needs a note')
      if (stage.supported !== 'yes') assert.doesNotMatch(stage.note, /^$/)
    }
    assert.equal(platform.stages.find(stage => stage.id === 'display').supported, 'yes')
    assert.equal(platform.stages.find(stage => stage.id === 'deliver').supported, 'yes')
    assert.equal(platform.stages.find(stage => stage.id === 'handoff').supported, 'partial')
    assert.equal(platform.stages.find(stage => stage.id === 'receive').supported, 'partial')
  }
  const dsh = capabilities.capabilitiesFor('dsh')
  assert.equal(dsh.stages.find(stage => stage.id === 'plan').supported, 'yes')
  const doubao = capabilities.capabilitiesFor('doubao')
  assert.equal(doubao.stages.find(stage => stage.id === 'plan').supported, 'partial')
  assert.equal(doubao.stages.find(stage => stage.id === 'accept').supported, 'partial')
  assert.throws(() => capabilities.capabilitiesFor('other'), /未知平台/)
})
