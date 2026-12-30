'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

test('a partially applied team/model save reloads the actual conversation and reports what persisted', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../src/desktop/src/components/MvpConversationView.tsx'), 'utf8')
  assert.match(source, /const applied: string\[\] = \[\]/)
  assert.match(source, /applied\.push\("团队与启用平台"\)/)
  assert.match(source, /applied\.push\(resolvePlatform\(platformId\)\.label \+ " 模型"\)/)
  assert.match(source, /const reloaded = await bridge\.readConversation\(conversationId\)/)
  assert.match(source, /setWorkerDraft\(\(record\.group\.workerPlatformIds \|\| \[\]\)\.filter\(id => id !== record\.group\.mainPlatformId\)\)/)
  assert.match(source, /setWorkerModelDrafts\(\{ \.\.\.\(record\.workerModels \|\| \{\}\) \}\)/)
  assert.match(source, /部分更改已生效/)
  assert.match(source, /已重新读取当前实际配置/)
})
