'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { workBuddySessionIdFromLocation } = require('../src/electron/platforms.cjs')
test('extracts WorkBuddy conversation id from pathname and hash routes', () => {
  assert.equal(workBuddySessionIdFromLocation('/conversation/1b976d7a-bd8a-4d22-a398-36f02c729561', ''), '1b976d7a-bd8a-4d22-a398-36f02c729561')
  assert.equal(workBuddySessionIdFromLocation('/task/abc-123', ''), 'abc-123')
  assert.equal(workBuddySessionIdFromLocation('/', '#/conversation/aa11-bb22'), 'aa11-bb22')
})
test('returns null outside conversation routes', () => {
  assert.equal(workBuddySessionIdFromLocation('/projects', ''), null)
  assert.equal(workBuddySessionIdFromLocation('', ''), null)
})
