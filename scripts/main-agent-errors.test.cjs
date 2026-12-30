'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { explainMainAgentError } = require('../src/electron/main-agent-errors.cjs')

test('explains a migrated DSH session cwd mismatch without rebinding or changing it', () => {
  const raw = new Error('DSH ACP session/resume failed: Invalid params: session cwd does not match: C:\\old')
  const friendly = explainMainAgentError(raw, { mainPlatformId: 'dsh', resumeSessionId: 'session-1' })
  assert.equal(friendly.code, 'DSH_RESUME_CWD_MISMATCH')
  assert.match(friendly.message, /迁移前/)
  assert.match(friendly.message, /新建对话/)
  assert.match(friendly.message, /不会.*静默改绑/)
  assert.equal(friendly.cause, raw)
})

test('leaves unrelated errors and non-DSH platforms unchanged', () => {
  const raw = new Error('平台未登录')
  assert.equal(explainMainAgentError(raw, { mainPlatformId: 'workbuddy', resumeSessionId: 'x' }), raw)
  const cwd = new Error('cwd does not match')
  assert.equal(explainMainAgentError(cwd, { mainPlatformId: 'codex', resumeSessionId: 'x' }), cwd)
  assert.equal(explainMainAgentError(cwd, { mainPlatformId: 'dsh', resumeSessionId: null }), cwd)
})
