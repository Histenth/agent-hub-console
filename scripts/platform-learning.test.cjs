'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { PlatformGoalStore } = require('../src/electron/platform-goal.cjs')

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-learning-'))
  const store = new PlatformGoalStore({ file: path.join(root, 'state.json') })
  const goal = store.createGoal({ objective: '学习闭环测试', conversationId: 'conv-1', projectId: 'project-1' })
  return { root, store, goal, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) }
}

test('incident facts and root cause remain separate until evidence confirms the cause', () => {
  const t = setup()
  try {
    const incident = t.store.recordIncident(t.goal.id, {
      signature: 'native-failure:timeout',
      facts: { summary: '原生适配器报告失败', exitCode: 1 },
      evidence: ['dispatch dsp-1 failed'], partialDeliverables: ['outbox/partial.md'],
      dispatchId: 'dsp-1', todoId: 'T1', platformId: 'workbuddy', tool: 'submit',
      verification: 'rerun dispatch 3 times',
    })
    assert.equal(incident.rootCause.status, 'unknown')
    assert.equal(incident.simulated, false)
    assert.equal(incident.facts.exitCode, 1)
    const duplicate = t.store.recordIncident(t.goal.id, { signature: 'native-failure:timeout', summary: '另一段事实', dispatchId: 'dsp-1', todoId: 'T1', platformId: 'workbuddy' })
    assert.equal(duplicate.id, incident.id)
    assert.throws(() => t.store.confirmIncidentRootCause(incident.id, { description: '猜测', confirmedBy: 'main-agent' }), /至少一条证据/)
    const confirmed = t.store.confirmIncidentRootCause(incident.id, { description: '子进程启动失败', evidence: ['stderr: ENOENT'], confirmedBy: 'main-agent' })
    assert.equal(confirmed.rootCause.status, 'confirmed')
    assert.equal(confirmed.facts.exitCode, 1)
  } finally { t.cleanup() }
})

test('lessons require verification and confirmed root cause, reject simulated promotion, and deduplicate by signature/scope', () => {
  const t = setup()
  try {
    const incident = t.store.recordIncident(t.goal.id, {
      signature: 'acl-denied', summary: '读取被拒绝', evidence: ['stderr ACL'], verification: 'rerun with fixed ACL', platformId: 'codex', tool: 'readFile',
    })
    assert.throws(() => t.store.recordLesson({ incidentId: incident.id, verified: true, action: '修复 ACL', verification: '重跑通过' }), /根因尚未确认/)
    t.store.confirmIncidentRootCause(incident.id, { description: '父目录 ACL 拒绝读取', evidence: ['icacls output'], confirmedBy: 'main-agent' })
    assert.throws(() => t.store.recordLesson({ incidentId: incident.id, verified: false, action: '修复 ACL', verification: '重跑通过' }), /必须经过验证/)
    const lesson = t.store.recordLesson({ incidentId: incident.id, verified: true, action: '修复目录 ACL', verification: '重跑通过' })
    assert.equal(lesson.status, 'active')
    assert.equal(lesson.sourceIncidentId, incident.id)
    assert.equal(lesson.scope.platformId, 'codex')
    const reused = t.store.recordLesson({ incidentId: incident.id, verified: true, action: '修复目录 ACL', verification: '重跑通过' })
    assert.equal(reused.id, lesson.id)
    assert.equal(reused.reused, true)
    const simulated = t.store.recordIncident(t.goal.id, { signature: 'simulated-failure', summary: '故障注入', simulated: true, evidence: ['SIM_NATIVE_FAILURE'] })
    assert.throws(() => t.store.recordLesson({ incidentId: simulated.id, verified: true, action: '不应晋升', verification: '模拟' }), /模拟事故不能晋升/)
    assert.throws(() => t.store.recordLesson({ signature: 'manual', rootCause: 'r', action: 'a', verification: 'v', verified: false }), /必须经过验证/)
    assert.throws(() => t.store.recordLesson({ signature: 'manual', rootCause: 'r', action: 'a', verification: 'v', verified: true, simulated: true }), /模拟记录不能写为真实教训/)
    const listed = t.store.listLessons({ platformId: 'codex', tool: 'readFile', errorSignature: 'acl-denied', projectId: 'project-1' })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].id, lesson.id)
    assert.equal(t.store.listLessons({ platformId: 'workbuddy' }).length, 0)
    assert.equal(t.store.listLessons({ status: 'all' }).length, 1)
  } finally { t.cleanup() }
})
