'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { resolveWorkerModelCatalog } = require('../src/electron/worker-models.cjs')
const root = path.resolve(__dirname, '..')
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8')

function catalog(model = 'new', effort = 'high') {
  return {
    source: 'test-platform',
    models: [{ value: model, label: '模型 ' + model }, { value: 'other', label: '其他模型' }],
    efforts: effort ? [{ value: effort, label: '强度 ' + effort }] : [],
    current: { model, modelLabel: '模型 ' + model },
  }
}

test('a valid saved worker model still drives its own catalog and effort', async () => {
  const calls = []
  const saved = { model: 'old', modelLabel: '模型 old', effort: 'high', effortLabel: '强度 high' }
  const result = await resolveWorkerModelCatalog('codex', 'C:/project', saved, undefined, {
    listCatalog: async (_id, _root, options) => { calls.push(options); return catalog('old') },
  })
  assert.equal(result.savedUnavailable, false)
  assert.equal(calls[0].requestedModel, 'old')
  assert.equal(result.current.model, 'old')
  assert.equal(result.current.effort, 'high')
})

test('a saved worker model rejected by the provider falls back to the readable platform catalog', async () => {
  const calls = []
  const saved = { model: 'removed', modelLabel: '旧模型', effort: 'high', effortLabel: '强度 high' }
  const result = await resolveWorkerModelCatalog('dsh', 'C:/project', saved, undefined, {
    listCatalog: async (_id, _root, options) => {
      calls.push(options)
      if (options.requestedModel === 'removed') throw new Error('DSH 没有这个模型选项：removed')
      return catalog('new')
    },
  })
  assert.equal(result.savedUnavailable, true)
  assert.equal(calls[0].requestedModel, 'removed')
  assert.equal(calls[1].requestedModel, undefined)
  assert.equal(result.current.model, 'new')
  assert.equal(result.current.effort, undefined, 'effort from the missing model must not be reused')
})

test('a saved worker model missing from a permissive catalog also falls back', async () => {
  const calls = []
  const result = await resolveWorkerModelCatalog('codex', 'C:/project', { model: 'removed' }, undefined, {
    listCatalog: async (_id, _root, options) => { calls.push(options); return catalog('new') },
  })
  assert.equal(result.savedUnavailable, true)
  assert.equal(calls.length, 2)
  assert.deepEqual(calls.map(item => item.requestedModel), ['removed', undefined])
  assert.equal(result.current.model, 'new')
})

test('an explicitly requested invalid worker model still fails instead of falling back', async () => {
  const calls = []
  await assert.rejects(() => resolveWorkerModelCatalog('codex', 'C:/project', { model: 'removed' }, 'removed', {
    listCatalog: async (_id, _root, options) => { calls.push(options); return catalog('new') },
  }), /当前平台没有这个模型选项/)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].requestedModel, 'removed')
})

test('the worker model editor lets an obsolete saved value be seen and cleared', () => {
  const ui = read('src/desktop/src/components/MvpConversationView.tsx')
  const fields = read('src/desktop/src/components/AgentModelFields.tsx')
  const main = read('src/electron/main.cjs')
  const types = read('src/shared/desktop.ts')
  assert.match(fields, /const draftModelMissing = Boolean\(draft\.model && catalog/)
  assert.match(fields, /"已失效：" \+ \(draft\.modelLabel \|\| draft\.model\)/)
  assert.match(fields, /已保存的模型“\{draft\.modelLabel \|\| draft\.model\}”不在当前平台目录中/)
  assert.match(fields, /draftEffortMissing/)
  assert.match(fields, /清除失效推理强度/)
  assert.equal(ui.includes('mvp-subagent-model-button'), false)
  assert.match(ui, /<AgentRoles/)
  assert.match(ui, /<AgentModelFields/)
  assert.match(ui, /renderModel=/)
  assert.match(ui, /modelColumn/)
  assert.match(ui, /if \(!workerModelCatalogs\[platformId\]\) void loadWorkerModelOptions\(platformId\)/)
  assert.match(main, /const requestedModel = hasModel && patch\.model \? String\(patch\.model\) : undefined/)
  assert.match(main, /savedUnavailable: context\.savedUnavailable/)
  assert.match(types, /savedUnavailable\?: boolean/)
})

test('main model recovery can clear a saved selection through a user-invoked IPC', () => {
  const main = read('src/electron/main.cjs')
  const preload = read('src/electron/preload.cjs')
  const types = read('src/shared/desktop.ts')
  const ui = read('src/desktop/src/components/MvpConversationView.tsx')
  assert.match(main, /desktop:clear-conversation-model/)
  assert.match(main, /conversationStore\.updateModel\(id, null\)/)
  assert.match(main, /await resetMainSessionForConfigChange\(\)/)
  assert.match(main, /主 Agent 正在处理消息，请等待完成或先停止，再清除模型设置/)
  assert.match(preload, /clearConversationModel: \(conversationId\) => ipcRenderer\.invoke\('desktop:clear-conversation-model'/)
  assert.match(types, /clearConversationModel\(conversationId: string\)/)
  assert.match(ui, /const clearMainModel = useCallback/)
  assert.match(ui, /bridge\.clearConversationModel\(conversationId\)/)
  assert.match(ui, /清除已保存设置并重试/)
  assert.match(ui, /mainSavedModelMismatch/)
  assert.match(ui, />清除已保存设置<\/button>/)
  assert.match(main, /desktop:reset-conversation-session/)
  assert.match(main, /conversationStore\.setMainSessionId\(id, null\)/)
  assert.match(main, /errorCode: error && error\.code/)
  assert.match(preload, /resetConversationSession: \(conversationId\) => ipcRenderer\.invoke\('desktop:reset-conversation-session'/)
  assert.match(types, /resetConversationSession\(conversationId: string\)/)
  assert.match(ui, /modelErrorCode/)
  assert.match(ui, /DSH_RESUME_CWD_MISMATCH/)
  assert.match(ui, /解除旧会话绑定并重试/)
  assert.match(ui, /这里.*主 Agent.*子 Agent.*团队与模型/)
  assert.match(ui, /如果平台已移除之前保存的模型/)
})

test('project model catalogs and new-conversation defaults are wired through desktop IPC', () => {
  const main = read('src/electron/main.cjs')
  const preload = read('src/electron/preload.cjs')
  const types = read('src/shared/desktop.ts')
  assert.match(main, /desktop:get-project-model-options/)
  assert.match(main, /mainModel: modelDefaults\[mainPlatformId\] \|\| null/)
  assert.match(main, /workerModels\[platformId\] = modelDefaults\[platformId\]/)
  assert.match(preload, /getProjectModelOptions: \(projectId, platformId, requestedModel\) => ipcRenderer\.invoke\('desktop:get-project-model-options'/)
  assert.match(types, /getProjectModelOptions\(projectId: string, platformId: DesktopPlatformId, requestedModel\?: string\)/)
})
