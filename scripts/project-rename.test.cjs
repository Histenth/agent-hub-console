'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'agenthub-rename-test-'))
const projectsRoot = path.join(tempRoot, 'projects')
const currentRoot = path.join(projectsRoot, 'demo-project')
const otherRoot = path.join(projectsRoot, 'other-project')
function makeProject(root, id, title, extra = '') {
  fs.mkdirSync(path.join(root, 'tasks'), { recursive: true })
  fs.writeFileSync(path.join(root, 'PROJECT.md'), '# ' + title + '\n\n> 项目 ID：`' + id + '`\n> 保留标记：' + extra + '\n\n## 状态\n\nactive\n\n## 目标\n\n保留正文。\n', 'utf8')
}
makeProject(currentRoot, 'demo-project', '演示项目', 'demo-keep')
makeProject(otherRoot, 'other-project', '其它项目', 'other-keep')
const previousProject = process.env.AGENTHUB_PROJECT_DIR
process.env.AGENTHUB_PROJECT_DIR = currentRoot
const { renameProject, readProjectMeta, listProjects } = require('../src/electron/project-library.cjs')

test.after(() => {
  if (previousProject === undefined) delete process.env.AGENTHUB_PROJECT_DIR
  else process.env.AGENTHUB_PROJECT_DIR = previousProject
  fs.rmSync(tempRoot, { recursive: true, force: true })
})

test('renaming updates only the project title, preserving id, folder and body', () => {
  const originalRoot = fs.realpathSync(currentRoot)
  const renamed = renameProject('demo-project', '  新的 名称  ')
  assert.equal(renamed.title, '新的 名称')
  assert.equal(renamed.id, 'demo-project')
  assert.equal(fs.realpathSync(renamed.root), originalRoot)
  const text = fs.readFileSync(path.join(currentRoot, 'PROJECT.md'), 'utf8')
  assert.match(text, /^# 新的 名称$/m)
  assert.match(text, /> 项目 ID：`demo-project`/)
  assert.match(text, /保留标记：demo-keep/)
  assert.match(text, /保留正文。/)
  assert.equal(readProjectMeta(currentRoot).title, '新的 名称')
  assert.equal(listProjects().projects.find(project => project.current).title, '新的 名称')
  assert.deepEqual(fs.readdirSync(currentRoot).filter(name => name.startsWith('.PROJECT.md.rename-')), [])
})

test('renaming rejects blank, oversized and duplicate titles without changing the file', () => {
  const before = fs.readFileSync(path.join(currentRoot, 'PROJECT.md'), 'utf8')
  assert.throws(() => renameProject('demo-project', '   '), /不能为空/)
  assert.throws(() => renameProject('demo-project', 'x'.repeat(81)), /过长/)
  assert.throws(() => renameProject('demo-project', '其它项目'), /已存在/)
  assert.equal(fs.readFileSync(path.join(currentRoot, 'PROJECT.md'), 'utf8'), before)
})
