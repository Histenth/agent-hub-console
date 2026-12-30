'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

// These tests must not inherit the desktop host's AGENTHUB_* state.
delete process.env.AGENTHUB_ORCHESTRATION_DIR
delete process.env.AGENTHUB_HOME
const { assertTempProjectStorageIsolation, isTempProjectRoot } = require('../src/electron/qa-isolation.cjs')
const ledger = require('../src/electron/dispatch-ledger.cjs')
const quotas = require('../src/electron/quotas.cjs')

const formalRoot = path.resolve(__dirname, '..')
function tempDir(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)) }
function cleanup(dir) { try { fs.rmSync(dir, { recursive: true, force: true }) } catch {} }

test('temporary QA projects may only keep ledger and quota state under the system temp directory', () => {
  const tempProject = tempDir('agenthub-qa-project-')
  const tempTarget = tempDir('agenthub-qa-target-')
  const formalTarget = path.join(formalRoot, 'qa-guard-should-not-exist')
  try {
    assert.equal(isTempProjectRoot(tempProject), true)
    assert.equal(isTempProjectRoot(formalRoot), false)
    assert.doesNotThrow(() => assertTempProjectStorageIsolation(tempProject, tempTarget, '编排账本目录'))
    assert.doesNotThrow(() => assertTempProjectStorageIsolation(formalRoot, formalTarget, '编排账本目录'))
    assert.throws(() => assertTempProjectStorageIsolation(tempProject, formalTarget, '编排账本目录'), /必须位于临时目录/)
  } finally { cleanup(tempProject); cleanup(tempTarget) }
})

test('a temp QA project refuses a formal orchestration directory and accepts a temp one', () => {
  const tempProject = tempDir('agenthub-qa-ledger-project-')
  const tempOrchestration = tempDir('agenthub-qa-ledger-orchestration-')
  const saved = process.env.AGENTHUB_ORCHESTRATION_DIR
  try {
    process.env.AGENTHUB_ORCHESTRATION_DIR = path.join(formalRoot, 'qa-guard-formal-orchestration-must-not-exist')
    assert.throws(() => ledger.resolveLedgerPath(tempProject), /临时\/QA 项目.*必须位于临时目录/)
    process.env.AGENTHUB_ORCHESTRATION_DIR = tempOrchestration
    const target = ledger.resolveLedgerPath(tempProject)
    assert.ok(target, 'temp project with temp orchestration should resolve')
    assert.ok(path.resolve(target).toLowerCase().startsWith(path.resolve(tempOrchestration).toLowerCase()))
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_ORCHESTRATION_DIR; else process.env.AGENTHUB_ORCHESTRATION_DIR = saved
    cleanup(tempProject); cleanup(tempOrchestration)
  }
})

test('a temp QA project refuses the formal AgentHub home for quota state and accepts a temp home', () => {
  const tempProject = tempDir('agenthub-qa-quota-project-')
  const tempHome = tempDir('agenthub-qa-quota-home-')
  const saved = process.env.AGENTHUB_HOME
  try {
    process.env.AGENTHUB_HOME = formalRoot
    assert.throws(() => quotas.quotaFilePath(tempProject), /临时\/QA 项目.*必须位于临时目录/)
    process.env.AGENTHUB_HOME = tempHome
    const target = quotas.quotaFilePath(tempProject)
    assert.ok(path.resolve(target).toLowerCase().startsWith(path.resolve(tempHome).toLowerCase()))
  } finally {
    if (saved === undefined) delete process.env.AGENTHUB_HOME; else process.env.AGENTHUB_HOME = saved
    cleanup(tempProject); cleanup(tempHome)
  }
})
