'use strict'

// Host-owned handoff package writer. Detailed task text lives in versioned files
// under the project; a short trigger message only starts one native turn.
// Packages are write-once. A changed task needs a new dispatch/version.

const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')

const SCHEMA_VERSION = 1
const PACKAGE_VERSION = 1

function clean(value) { return String(value ?? '').trim() }
function sha256(value) { return crypto.createHash('sha256').update(String(value), 'utf8').digest('hex') }
function safeSegment(value) {
  const text = clean(value)
  if (!text || text === '.' || text === '..') throw new Error('交接包标识无效')
  return text.replace(/[^A-Za-z0-9._-]+/g, '_')
}

function adapterSupportsLocalFiles(adapter) {
  return Boolean(adapter && adapter.capabilities && adapter.capabilities.localFiles === true)
}

function acceptanceList(value) {
  if (Array.isArray(value)) return value.map(clean).filter(Boolean)
  const text = clean(value)
  return text ? [text] : []
}

function briefMarkdown(input) {
  const { goal, dispatch, text, packageRoot } = input
  const taskRef = dispatch.taskId ? '任务卡 ' + dispatch.taskId : '无任务卡引用'
  const todoRef = dispatch.todoId ? '待办 ' + dispatch.todoId : '无待办引用'
  const workRef = dispatch.workOrderId ? '工作单 ' + dispatch.workOrderId + ' · 版本 ' + (dispatch.workOrderVersion ?? '未指定') + (dispatch.stepId ? ' · 步骤 ' + dispatch.stepId : '') : '无工作单引用'
  return [
    '# AgentHub 交接任务',
    '',
    '本文件由 AgentHub 宿主在发送前生成。详细任务正文和验收标准以本包文件为准，平台对话框里的短消息只负责触发本次执行。',
    '',
    '## 标识',
    '- 交接标识：' + input.handoffId,
    '- 目标：' + goal.id,
    '- 派发：' + dispatch.id,
    '- 任务引用：' + taskRef,
    '- 待办引用：' + todoRef,
    '- 工作引用：' + workRef,
    '- 包版本：v' + PACKAGE_VERSION,
    '',
    '## 目标',
    clean(goal.objective) || '（未提供目标说明）',
    '',
    '## 任务正文',
    clean(text),
    '',
    '## 工作目录与读写边界',
    '- 项目工作目录：' + packageRoot,
    '- 只读：`manifest.json`、`brief.md`、`acceptance.md`、`inputs/`。',
    '- 唯一可写目录：`outbox/`。不要修改交接包、项目任务卡、AgentHub 账本或其他项目文件。',
    '- 结果清单：`outbox/result.json`。',
    '',
    '## 操作流程',
    '1. 先读取同目录的 `manifest.json`，核对 handoffId、dispatchId、包版本和 triggerToken。',
    '2. 读取 `brief.md`、`acceptance.md` 和 `inputs/` 里的输入；确认自己具备所需工具和本地文件读取能力。',
    '3. 按任务正文执行，只把产物写入 `outbox/`，并在 `outbox/result.json` 中登记交付物、证据和未完成项。',
    '4. 写完后核对结果清单的 handoffId、dispatchId 和 packageVersion 与本派发一致，再回复结果清单路径。',
    '5. 若缺少工具、无法读取本机文件或任务受阻，在结果清单中标记 blocked 并说明原因，不要假装完成。',
    '',
    '## 所需工具与能力',
    '- 必须具备本机文件读取能力，能访问工作目录和本交接包路径（能力标识：local-files）。',
    '- 只使用当前平台真实具备的工具；不要假设不存在的命令或权限。',
    '- 子 Agent 的最终回复和结果清单都只是交付，不等于主 Agent 验收。',
    '',
    '## 结果清单格式',
    '写入 `outbox/result.json`，至少包含：',
    '```json',
    '{',
    '  "handoffId": "' + input.handoffId + '",',
    '  "dispatchId": "' + dispatch.id + '",',
    '  "packageVersion": ' + PACKAGE_VERSION + ',',
    '  "status": "delivered | blocked | failed",',
    '  "todos": [{ "todoId": "T-...", "status": "delivered | done | blocked | failed", "deliverables": ["outbox/..."], "evidence": ["实际运行结果或证据"], "notes": "未决项" }],',
    '  "questions": []',
    '}',
    '```',
    '没有待办标识时，todoId 使用任务卡 ID 或 main；deliverables 使用相对交接包根目录的路径。',
    '',
  ].join('\n')
}

function acceptanceMarkdown(value) {
  const custom = acceptanceList(value)
  const lines = [
    '# 验收标准',
    '',
    '1. 交付物满足任务正文和本验收标准；所有声明完成的待办都有可核对交付物。',
    '2. 结果清单的 handoffId、dispatchId、packageVersion 与本派发一致，产物路径位于 outbox/ 内且真实存在。',
    '3. 证据是可复现的实际结果，不是只有“已完成”的声明。',
    '4. 主 Agent 独立核对交付物和证据后才验收；结果清单、文件存在或最终回复自报完成都不等于验收。',
    '5. 缺少工具、权限或输入时标记 blocked，不伪造成功。',
    '',
    '## 本次派发补充验收要求',
  ]
  if (custom.length) for (const item of custom) lines.push('- ' + item)
  else lines.push('- 无额外验收要求；按上述标准核对。')
  lines.push('')
  return lines.join('\n')
}

function createHandoffPackage(input = {}) {
  const projectRoot = clean(input.projectRoot)
  const goal = input.goal || {}
  const dispatch = input.dispatch || {}
  const text = clean(input.text)
  if (!projectRoot || !path.isAbsolute(projectRoot)) throw new Error('交接包需要绝对项目工作目录')
  if (!clean(goal.id) || !clean(dispatch.id)) throw new Error('交接包需要 goalId 和 dispatchId')
  if (!text) throw new Error('交接包需要任务正文')
  const handoffId = clean(goal.id) + ':' + clean(dispatch.id) + ':v' + PACKAGE_VERSION
  const triggerToken = crypto.randomUUID()
  const projectRootResolved = path.resolve(projectRoot)
  const handoffsRoot = path.join(projectRootResolved, '.agenthub', 'handoffs')
  const dir = path.join(handoffsRoot, safeSegment(goal.id), safeSegment(dispatch.id), 'v' + PACKAGE_VERSION)
  if (dir !== path.join(handoffsRoot, safeSegment(goal.id), safeSegment(dispatch.id), 'v' + PACKAGE_VERSION) || !dir.startsWith(handoffsRoot + path.sep)) throw new Error('交接包路径越出项目目录')
  if (fs.existsSync(dir)) throw new Error('交接包版本已存在，不能覆盖：' + dir)
  fs.mkdirSync(path.dirname(dir), { recursive: true })
  const tempDir = dir + '.tmp-' + crypto.randomUUID()
  fs.mkdirSync(tempDir)
  try {
    const manifestInput = {
      schemaVersion: SCHEMA_VERSION,
      handoffId,
      goalId: clean(goal.id),
      goalObjective: clean(goal.objective),
      dispatchId: clean(dispatch.id),
      taskId: dispatch.taskId || null,
      todoId: dispatch.todoId || null,
      workOrderId: dispatch.workOrderId || null,
      workOrderVersion: dispatch.workOrderVersion === undefined ? null : dispatch.workOrderVersion,
      stepId: dispatch.stepId || null,
      packageVersion: PACKAGE_VERSION,
      createdAt: input.now || new Date().toISOString(),
      triggerToken,
      projectRoot: projectRootResolved,
      packageRoot: dir,
      paths: { manifest: 'manifest.json', brief: 'brief.md', acceptance: 'acceptance.md', inputs: 'inputs/', outbox: 'outbox/', result: 'outbox/result.json' },
      readOnly: ['manifest.json', 'brief.md', 'acceptance.md', 'inputs/'],
      writeScope: ['outbox/'],
      requiredCapabilities: ['local-files'],
      skills: Array.isArray(input.skills) ? input.skills.map(clean).filter(Boolean) : [],
      resultSchema: {
        required: ['handoffId', 'dispatchId', 'packageVersion', 'status', 'todos', 'questions'],
        statuses: ['delivered', 'blocked', 'failed'],
        resultPath: 'outbox/result.json',
      },
    }
    const brief = briefMarkdown({ goal, dispatch, text, packageRoot: projectRootResolved, handoffId })
    const acceptance = acceptanceMarkdown(input.acceptanceCriteria)
    const packageHash = sha256(brief + '\n' + acceptance + '\n' + JSON.stringify(manifestInput))
    const manifest = { ...manifestInput, packageHash }
    fs.mkdirSync(path.join(tempDir, 'inputs'))
    fs.mkdirSync(path.join(tempDir, 'outbox'))
    fs.writeFileSync(path.join(tempDir, 'brief.md'), brief, 'utf8')
    fs.writeFileSync(path.join(tempDir, 'acceptance.md'), acceptance, 'utf8')
    fs.writeFileSync(path.join(tempDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
    fs.renameSync(tempDir, dir)
    const manifestPath = path.join(dir, 'manifest.json')
    const triggerText = 'AgentHub 交接包已生成：' + manifestPath + '\n派发 ' + clean(dispatch.id) + '，目标 ' + clean(goal.id) + '。请先读取 manifest.json，再按 brief.md、acceptance.md 和 manifest 中的 triggerToken 执行；只写 outbox/，完成后写 outbox/result.json 并回复该路径。'
    return {
      mode: 'package', schemaVersion: SCHEMA_VERSION, handoffId, packageVersion: PACKAGE_VERSION,
      dir, relativeDir: path.relative(projectRootResolved, dir).split(path.sep).join('/'),
      manifestPath, briefPath: path.join(dir, 'brief.md'), acceptancePath: path.join(dir, 'acceptance.md'),
      resultPath: path.join(dir, 'outbox', 'result.json'), packageHash, triggerToken, triggerText,
    }
  } catch (error) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }) } catch {}
    throw error
  }
}


// Host-side read-only check. It proves the package still matches its recorded
// hash and the result list points at real files inside outbox; it never turns
// self-reported delivery into task acceptance.
function verifyHandoffResult(handoff = {}, expected = {}) {
  const manifestPath = clean(handoff.manifestPath)
  const resultPath = clean(handoff.resultPath) || (manifestPath ? path.join(path.dirname(manifestPath), 'outbox', 'result.json') : '')
  const errors = []
  const add = (code, message) => errors.push({ code, message: clean(message) || code })
  const base = { checked: true, ok: false, errors, manifest: null, result: null, manifestPath, resultPath, packageHashMatched: null }
  if (!manifestPath || !resultPath) { add('handoff-path-missing', '交接包缺少 manifest 或结果清单路径'); return base }
  let manifest
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) } catch (error) { add('manifest-unreadable', '交接包 manifest 无法读取：' + (error && error.message ? error.message : String(error))); return base }
  base.manifest = manifest
  const packageDir = path.dirname(manifestPath)
  try {
    const brief = fs.readFileSync(path.join(packageDir, 'brief.md'), 'utf8')
    const acceptance = fs.readFileSync(path.join(packageDir, 'acceptance.md'), 'utf8')
    const { packageHash, ...manifestInput } = manifest
    const actualHash = sha256(brief + '\n' + acceptance + '\n' + JSON.stringify(manifestInput))
    base.packageHashMatched = Boolean(packageHash) && actualHash === packageHash
    if (!base.packageHashMatched) add('package-hash-mismatch', '交接包文件已与生成时哈希不一致，不能按原版本验收')
  } catch (error) { add('package-file-missing', '交接包只读文件缺失：' + (error && error.message ? error.message : String(error))) }
  const expectedHandoffId = clean(expected.handoffId || handoff.handoffId || manifest.handoffId)
  const expectedDispatchId = clean(expected.dispatchId || handoff.dispatchId || manifest.dispatchId)
  const expectedVersion = Number(expected.packageVersion ?? handoff.packageVersion ?? manifest.packageVersion)
  if (manifest.handoffId !== expectedHandoffId) add('manifest-handoff-mismatch', 'manifest 的 handoffId 与本派发不一致')
  if (manifest.dispatchId !== expectedDispatchId) add('manifest-dispatch-mismatch', 'manifest 的 dispatchId 与本派发不一致')
  if (Number(manifest.packageVersion) !== expectedVersion) add('manifest-version-mismatch', 'manifest 的 packageVersion 与本派发不一致')
  let result = null
  if (!fs.existsSync(resultPath)) add('result-missing', '子 Agent 已交付，但 outbox/result.json 不存在')
  else {
    try { result = JSON.parse(fs.readFileSync(resultPath, 'utf8')) } catch (error) { add('result-invalid-json', '结果清单不是有效 JSON：' + (error && error.message ? error.message : String(error))) }
  }
  base.result = result
  if (result !== null) {
    if (!result || typeof result !== 'object' || Array.isArray(result)) add('result-root-invalid', '结果清单根对象无效')
    else {
      if (result.handoffId !== expectedHandoffId) add('result-handoff-mismatch', '结果清单的 handoffId 与本派发不一致')
      if (result.dispatchId !== expectedDispatchId) add('result-dispatch-mismatch', '结果清单的 dispatchId 与本派发不一致')
      if (Number(result.packageVersion) !== expectedVersion) add('result-version-mismatch', '结果清单的 packageVersion 与本派发不一致')
      if (!['delivered', 'blocked', 'failed'].includes(clean(result.status))) add('result-status-invalid', '结果清单 status 必须是 delivered、blocked 或 failed')
      if (!Array.isArray(result.questions)) add('result-questions-invalid', '结果清单 questions 必须是数组')
      if (!Array.isArray(result.todos)) add('result-todos-invalid', '结果清单 todos 必须是数组')
      else if (!result.todos.length) add('result-todos-empty', '结果清单 todos 不能为空')
      else {
        const outboxRoot = path.resolve(packageDir, 'outbox')
        for (const todo of result.todos) {
          if (!todo || typeof todo !== 'object' || Array.isArray(todo)) { add('result-todo-invalid', '结果清单包含无效待办项'); continue }
          if (!clean(todo.todoId)) add('result-todo-id-missing', '结果清单待办缺少 todoId')
          if (!Array.isArray(todo.deliverables)) { add('result-deliverables-invalid', '待办 ' + clean(todo.todoId || '?') + ' 的 deliverables 必须是数组'); continue }
          if (['delivered', 'done'].includes(clean(todo.status)) && !todo.deliverables.length) add('result-deliverables-empty', '待办 ' + clean(todo.todoId || '?') + ' 声明交付但没有交付物')
          for (const deliverable of todo.deliverables) {
            const rel = clean(deliverable).replace(/\\/g, '/')
            if (!rel) { add('result-deliverable-empty', '结果清单包含空交付物路径'); continue }
            if (path.isAbsolute(rel)) { add('result-deliverable-outside-outbox', '交付物必须是相对 outbox 的路径：' + rel); continue }
            const resolved = path.resolve(packageDir, rel)
            if (resolved !== outboxRoot && !resolved.startsWith(outboxRoot + path.sep)) { add('result-deliverable-outside-outbox', '交付物越出 outbox：' + rel); continue }
            if (!fs.existsSync(resolved)) { add('result-deliverable-missing', '交付物不存在：' + rel); continue }
            try { if (!fs.statSync(resolved).isFile()) add('result-deliverable-not-file', '交付物不是文件：' + rel) } catch { add('result-deliverable-unreadable', '交付物无法读取：' + rel) }
          }
        }
      }
    }
  }
  base.ok = errors.length === 0
  return base
}

module.exports = { SCHEMA_VERSION, PACKAGE_VERSION, adapterSupportsLocalFiles, createHandoffPackage, verifyHandoffResult }
