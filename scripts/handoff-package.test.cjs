'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const crypto = require('node:crypto')
const { adapterSupportsLocalFiles, createHandoffPackage, verifyHandoffResult } = require('../src/electron/handoff-package.cjs')

function sha256(value) { return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex') }

test('host handoff package is versioned, hash-covered and write-once for its dispatch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-handoff-'))
  try {
    const goal = { id: 'goal-handoff', objective: '交付真实校验器' }
    const dispatch = { id: 'dsp-handoff', taskId: 'T-1', workOrderId: 'order-1', workOrderVersion: 2, stepId: 'step-1' }
    const text = '完整任务正文：实现校验器并运行测试。'
    const pkg = createHandoffPackage({ projectRoot: root, goal, dispatch, text, skills: ['skill-a'], acceptanceCriteria: ['必须实际运行 7 个夹具'], now: '2026-12-30T00:00:00.000Z' })
    assert.equal(pkg.mode, 'package')
    assert.equal(pkg.relativeDir, '.agenthub/handoffs/goal-handoff/dsp-handoff/v1')
    assert.equal(pkg.manifestPath, path.join(root, '.agenthub', 'handoffs', 'goal-handoff', 'dsp-handoff', 'v1', 'manifest.json'))
    assert.equal(pkg.resultPath, path.join(root, '.agenthub', 'handoffs', 'goal-handoff', 'dsp-handoff', 'v1', 'outbox', 'result.json'))
    assert.equal(fs.existsSync(path.join(pkg.dir, 'brief.md')), true)
    assert.equal(fs.existsSync(path.join(pkg.dir, 'acceptance.md')), true)
    assert.equal(fs.existsSync(path.join(pkg.dir, 'inputs')), true)
    assert.equal(fs.existsSync(path.join(pkg.dir, 'outbox')), true)
    assert.equal(fs.existsSync(pkg.resultPath), false, 'the worker must write its own result list')
    const manifest = JSON.parse(fs.readFileSync(pkg.manifestPath, 'utf8'))
    assert.equal(manifest.schemaVersion, 1)
    assert.equal(manifest.packageVersion, 1)
    assert.equal(manifest.handoffId, 'goal-handoff:dsp-handoff:v1')
    assert.equal(manifest.triggerToken, pkg.triggerToken)
    assert.equal(manifest.packageRoot, pkg.dir)
    assert.deepEqual(manifest.writeScope, ['outbox/'])
    assert.deepEqual(manifest.requiredCapabilities, ['local-files'])
    assert.deepEqual(manifest.skills, ['skill-a'])
    assert.equal(manifest.paths.result, 'outbox/result.json')
    const { packageHash, ...manifestWithoutHash } = manifest
    const brief = fs.readFileSync(path.join(pkg.dir, 'brief.md'), 'utf8')
    const acceptance = fs.readFileSync(path.join(pkg.dir, 'acceptance.md'), 'utf8')
    assert.equal(packageHash, sha256(brief + '\n' + acceptance + '\n' + JSON.stringify(manifestWithoutHash)))
    assert.match(brief, /完整任务正文：实现校验器并运行测试。/)
    assert.match(brief, /local-files/)
    assert.match(brief, /outbox\/result\.json/)
    assert.match(acceptance, /必须实际运行 7 个夹具/)
    assert.match(pkg.triggerText, /manifest\.json/)
    assert.equal(pkg.triggerText.includes(text), false, 'the dialog trigger must not carry the full task body')
    assert.throws(() => createHandoffPackage({ projectRoot: root, goal, dispatch, text }), /不能覆盖/)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('only adapters declaring local file capability receive a handoff package', () => {
  assert.equal(adapterSupportsLocalFiles({}), false)
  assert.equal(adapterSupportsLocalFiles({ capabilities: { localFiles: false } }), false)
  assert.equal(adapterSupportsLocalFiles({ capabilities: { localFiles: true } }), true)
})

test('host verifies result identity, package hash and real files under outbox', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-handoff-result-'))
  try {
    const goal = { id: 'goal-result', objective: '交付校验结果' }
    const dispatch = { id: 'dsp-result', taskId: 'T-1' }
    const pkg = createHandoffPackage({ projectRoot: root, goal, dispatch, text: '实现并验证' })
    const result = {
      handoffId: 'goal-result:dsp-result:v1', dispatchId: 'dsp-result', packageVersion: 1, status: 'delivered',
      todos: [{ todoId: 'T-1', status: 'delivered', deliverables: ['outbox/product.txt'], evidence: ['实际运行通过'], notes: '' }], questions: [],
    }
    fs.writeFileSync(path.join(pkg.dir, 'outbox', 'product.txt'), 'real output', 'utf8')
    fs.writeFileSync(pkg.resultPath, JSON.stringify(result), 'utf8')
    const expected = { handoffId: 'goal-result:dsp-result:v1', dispatchId: 'dsp-result', packageVersion: 1 }
    assert.equal(verifyHandoffResult(pkg, expected).ok, true)
    fs.writeFileSync(pkg.resultPath, JSON.stringify({ ...result, dispatchId: 'dsp-other' }), 'utf8')
    assert.ok(verifyHandoffResult(pkg, expected).errors.some(error => error.code === 'result-dispatch-mismatch'))
    fs.writeFileSync(pkg.resultPath, JSON.stringify({ ...result, todos: [{ ...result.todos[0], deliverables: ['../outside.txt'] }] }), 'utf8')
    assert.ok(verifyHandoffResult(pkg, expected).errors.some(error => error.code === 'result-deliverable-outside-outbox'))
    fs.writeFileSync(pkg.resultPath, JSON.stringify(result), 'utf8')
    fs.rmSync(pkg.resultPath)
    assert.ok(verifyHandoffResult(pkg, expected).errors.some(error => error.code === 'result-missing'))
    fs.appendFileSync(path.join(pkg.dir, 'brief.md'), '\n被改写', 'utf8')
    const tampered = verifyHandoffResult(pkg, expected)
    assert.equal(tampered.ok, false)
    assert.ok(tampered.errors.some(error => error.code === 'package-hash-mismatch'))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
