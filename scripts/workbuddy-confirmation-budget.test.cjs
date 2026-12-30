'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { workBuddyConfirmationBudget } = require('../src/electron/mcp-workbuddy-server.cjs')

test('WorkBuddy wait=false confirmation keeps a bounded 40-second window', () => {
  assert.equal(workBuddyConfirmationBudget(60000), 40000)
  assert.equal(workBuddyConfirmationBudget(30000), 30000)
  assert.equal(workBuddyConfirmationBudget(12000), 12000)
  assert.equal(workBuddyConfirmationBudget(3000), 5000)
  assert.equal(workBuddyConfirmationBudget(undefined), 12000)
  const source = fs.readFileSync(path.resolve(__dirname, '../src/electron/mcp-workbuddy-server.cjs'), 'utf8')
  assert.match(source, /const deadline = Date\.now\(\) \+ workBuddyConfirmationBudget\(timeoutMs\)/)
})
