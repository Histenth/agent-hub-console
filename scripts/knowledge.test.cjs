'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { getKnowledge } = require('../src/electron/knowledge.cjs')

test('reads rules, platform rules, skills and assignment records without modifying them', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-knowledge-'))
  const previous = process.env.AGENTHUB_HOME
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '通用', '规则', 'instructions'), { recursive: true })
    fs.mkdirSync(path.join(home, '平台', 'codex', 'demo'), { recursive: true })
    const skillDir = path.join(home, '通用', '技能', 'demo-skill')
    fs.mkdirSync(path.join(skillDir, 'references'), { recursive: true })
    fs.writeFileSync(path.join(home, '通用', '规则', '通用规则.md'), '# 通用规则\n\nRule body.')
    fs.writeFileSync(path.join(home, '通用', '规则', 'instructions', 'contract.md'), '# Contract\n\nContract body.')
    fs.writeFileSync(path.join(home, '通用', '规则', 'instructions', 'design.md'), '# AgentHub 界面生成规范\n\nUI rule.')
    fs.writeFileSync(path.join(home, '通用', '规则', 'instructions', 'contract.md.bak-1'), '# old')
    fs.writeFileSync(path.join(home, '通用', '规则', 'VERSION'), 'v-test')
    fs.writeFileSync(path.join(home, '平台', 'codex', 'demo', 'AGENTS.md'), '# Codex project rule\n\nKeep it.')
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: 演示技能\n---\n\n# Demo\n')
    fs.writeFileSync(path.join(skillDir, 'references', 'x.md'), 'reference')
    const activity = path.join(root, 'activity')
    fs.mkdirSync(activity, { recursive: true })
    fs.writeFileSync(path.join(activity, 'skill-assignments.jsonl'), JSON.stringify({ at: '2026-12-28T10:00:00.000Z', skills: ['demo-skill'], status: 'sent', projectId: 'demo-project' }) + '\n')
    process.env.AGENTHUB_HOME = home
    const result = getKnowledge(path.join(root, 'project'), activity, 'demo-project')
    assert.equal(result.ok, true)
    assert.equal(result.rulesVersion, 'v-test')
    assert.deepEqual(result.rules.map(rule => rule.scope).sort(), ['总则', '指令', '指令'])
    const designRule = result.rules.find(rule => rule.name === 'design.md')
    assert.equal(designRule.scope, '指令')
    assert.equal(designRule.category, '界面与设计')
    assert.equal(result.platformRules.length, 1)
    assert.equal(result.platformRules[0].platformId, 'codex')
    assert.equal(result.platformRules[0].project, 'demo')
    assert.equal(result.skills.length, 1)
    assert.equal(result.skills[0].name, 'demo-skill')
    assert.equal(result.skills[0].description, '演示技能')
    assert.ok(result.skills[0].files.includes('references/x.md'))
    assert.equal(result.skills[0].files.includes('SKILL.md'), true)
    assert.equal(result.skillAssignments.length, 1)
    assert.deepEqual(result.skillAssignments[0].skills, ['demo-skill'])
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('task details only read activity belonging to the current project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-activity-scope-'))
  const previous = process.env.AGENTHUB_HOME
  try {
    const home = path.join(root, 'agenthub')
    fs.mkdirSync(path.join(home, '通用', '规则'), { recursive: true })
    fs.mkdirSync(path.join(home, '通用', '技能'), { recursive: true })
    process.env.AGENTHUB_HOME = home
    const activity = path.join(root, 'activity')
    fs.mkdirSync(activity, { recursive: true })
    const records = [
      { at: '2026-12-28T10:00:00.000Z', projectId: 'project-a', request: 'A 的任务', status: 'sent' },
      { at: '2026-12-28T10:01:00.000Z', projectId: 'project-b', request: 'B 的任务', status: 'sent' },
      { at: '2026-12-28T10:02:00.000Z', request: '没有归属的旧记录', status: 'sent' },
    ]
    fs.writeFileSync(path.join(activity, 'skill-assignments.jsonl'), records.map(record => JSON.stringify(record)).join('\n') + '\n')
    const scoped = getKnowledge(path.join(root, 'project-a'), activity, 'project-a')
    assert.equal(scoped.skillAssignments.length, 1)
    assert.equal(scoped.skillAssignments[0].request, 'A 的任务')
    assert.equal(getKnowledge(path.join(root, 'project-b'), activity, 'project-b').skillAssignments[0].request, 'B 的任务')
    assert.equal(getKnowledge(path.join(root, 'project-c'), activity, 'project-c').skillAssignments.length, 0)
    // No current project: the skills page must not surface cross-project or
    // unowned legacy dispatch history.
    assert.equal(getKnowledge(path.join(root, 'legacy'), activity).skillAssignments.length, 0)
    assert.equal(getKnowledge(path.join(root, 'legacy'), activity, null).skillAssignments.length, 0)
    assert.equal(getKnowledge(path.join(root, 'legacy'), activity, '').skillAssignments.length, 0)
  } finally {
    if (previous === undefined) delete process.env.AGENTHUB_HOME
    else process.env.AGENTHUB_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  }
})
