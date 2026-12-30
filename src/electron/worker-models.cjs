'use strict'

// Model/effort catalogs for sub-agent platforms. DSH requires a temporary ACP
// session because its options are advertised by the session itself; the UI
// caches the catalog briefly. No credentials are stored here.

const path = require('node:path')
const { listCodexModels } = require('./codex-models.cjs')
const { listWorkBuddyModels, listDoubaoModels } = require('./platforms.cjs')
const { DshAcpClient } = require('./dsh-acp-client.cjs')

const dshCache = new Map()
const DSH_CACHE_MS = 60 * 1000

function cleanModels(list) {
  const seen = new Set()
  const models = []
  for (const item of Array.isArray(list) ? list : []) {
    const value = String((item && (item.value !== undefined ? item.value : item.id)) || '').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    const label = String((item && (item.label || item.displayName || item.name)) || value).trim() || value
    const description = item && item.description ? String(item.description) : ''
    models.push({ value, label, ...(description ? { description } : {}), ...(item && item.disabled ? { disabled: true } : {}) })
  }
  return models
}

function cleanEfforts(list) {
  const seen = new Set()
  const efforts = []
  for (const item of Array.isArray(list) ? list : []) {
    const value = String((item && (item.value !== undefined ? item.value : item.id)) || '').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    const label = String((item && (item.name || item.label)) || value).trim() || value
    const description = item && item.description ? String(item.description) : ''
    efforts.push({ value, label, ...(description ? { description } : {}) })
  }
  return efforts
}

function currentFromState(state, models, efforts) {
  const source = state && state.current && typeof state.current === 'object' ? state.current : {}
  const current = {}
  if (source.model) {
    current.model = String(source.model)
    current.modelLabel = models.find(item => item.value === current.model)?.label || String(source.modelLabel || current.model)
  }
  if (source.effort) {
    current.effort = String(source.effort)
    current.effortLabel = efforts.find(item => item.value === current.effort)?.label || String(source.effortLabel || current.effort)
  }
  return current
}

async function codexWorkerModels(options = {}) {
  const catalog = await listCodexModels({ refresh: options.refresh === true })
  const models = cleanModels((catalog.models || []).map(model => ({ value: model.id, label: model.displayName || model.id, description: model.description || '', disabled: false })))
  const requested = String(options.requestedModel || '').trim()
  const chosen = (catalog.models || []).find(model => model.id === requested) || (catalog.models || []).find(model => model.id === catalog.defaultModel) || (catalog.models || []).find(model => model.isDefault) || (catalog.models || [])[0] || null
  const efforts = cleanEfforts((chosen && chosen.supportedReasoningEfforts) || [])
  const currentEffort = catalog.defaultEffort && efforts.some(item => item.value === catalog.defaultEffort) ? catalog.defaultEffort : (chosen && chosen.defaultReasoningEffort) || ''
  return {
    source: 'codex-cli', models, efforts,
    current: chosen ? { model: chosen.id, modelLabel: chosen.displayName || chosen.id, ...(currentEffort && efforts.some(item => item.value === currentEffort) ? { effort: currentEffort, effortLabel: efforts.find(item => item.value === currentEffort).label } : {}) } : {},
  }
}

async function dshWorkerModels(projectRoot, options = {}) {
  const requested = String(options.requestedModel || '').trim()
  const cacheKey = String(projectRoot || '') + '|' + requested
  const cached = dshCache.get(cacheKey)
  if (cached && Date.now() - cached.at < DSH_CACHE_MS) return cached.value
  const client = new DshAcpClient({
    acpPatch: path.join(__dirname, 'dsh-acp-account.patch.yml'),
    env: {
      AGENTHUB_WORKER_PLATFORMS: '', AGENTHUB_WORKBUDDY_WORKER: '0',
      AGENTHUB_MAIN_PLATFORM: '', AGENTHUB_WORKER_ONLY: '1',
      AGENTHUB_CONVERSATION_ID: '', AGENTHUB_ACTIVITY_DIR: '',
    },
    onPermissionRequest: params => params?.options?.find(option => option?.kind === 'reject_once')?.optionId ?? null,
    closeTimeoutMs: 1500,
  })
  let sessionId = null
  try {
    await client.start()
    await client.initialize()
    const opened = await client.newSession({ cwd: projectRoot, mcpServers: [] })
    sessionId = (opened && opened.sessionId) || null
    if (!sessionId) throw new Error('DSH 没有返回模型目录会话')
    let configOptions = Array.isArray(opened && opened.configOptions) ? opened.configOptions : []
    const choices = option => {
      const values = []
      for (const entry of option && Array.isArray(option.options) ? option.options : []) {
        if (entry && Array.isArray(entry.options)) {
          for (const choice of entry.options) if (choice && choice.value !== undefined && String(choice.value) !== '') values.push({ value: String(choice.value), label: String(choice.name || choice.value), ...(choice.description ? { description: String(choice.description) } : {}) })
        } else if (entry && entry.value !== undefined && String(entry.value) !== '') values.push({ value: String(entry.value), label: String(entry.name || entry.value), ...(entry.description ? { description: String(entry.description) } : {}) })
      }
      return cleanModels(values)
    }
    let modelOption = configOptions.find(option => option && option.id === 'model') || null
    if (requested) {
      if (!modelOption) throw new Error('当前 DSH 会话没有模型选择项')
      if (!choices(modelOption).some(item => item.value === requested)) throw new Error('DSH 没有这个模型选项：' + requested)
      if (String(modelOption.currentValue || '') !== requested) {
        const result = await client.setConfigOption({ sessionId, configId: 'model', value: requested })
        if (result && Array.isArray(result.configOptions)) configOptions = result.configOptions
        modelOption = configOptions.find(option => option && option.id === 'model') || modelOption
      }
    }
    const reasoningOption = configOptions.find(option => option && option.id === 'reasoning_effort') || null
    const models = choices(modelOption)
    const efforts = choices(reasoningOption)
    const value = {
      source: 'dsh-acp', models, efforts,
      current: currentFromState({ current: { model: modelOption && modelOption.currentValue, effort: reasoningOption && reasoningOption.currentValue } }, models, efforts),
    }
    dshCache.set(cacheKey, { at: Date.now(), value })
    return value
  } finally {
    if (sessionId && !client.closed) { try { await client.closeSession(sessionId, 1200) } catch {} }
    try { await client.close() } catch {}
  }
}

async function listWorkerModelCatalog(platformId, projectRoot, options = {}) {
  const id = String(platformId || '')
  if (id === 'codex') return codexWorkerModels(options)
  if (id === 'dsh') return dshWorkerModels(projectRoot, options)
  if (id === 'workbuddy') {
    const state = await listWorkBuddyModels(9333)
    const models = cleanModels(state && state.models)
    const efforts = cleanEfforts(state && state.efforts)
    return { source: (state && state.source) || 'workbuddy-ui', models, efforts, current: currentFromState(state, models, efforts) }
  }
  if (id === 'doubao') {
    const state = await listDoubaoModels(9334)
    const models = cleanModels(state && state.models)
    const efforts = cleanEfforts(state && state.efforts)
    return { source: (state && state.source) || 'doubao-ui', models, efforts, current: currentFromState(state, models, efforts) }
  }
  throw new Error('该平台没有子 Agent 模型目录：' + id)
}

async function resolveWorkerModelCatalog(platformId, projectRoot, saved = {}, requestedModel, options = {}) {
  const load = typeof options.listCatalog === 'function' ? options.listCatalog : listWorkerModelCatalog
  const explicit = String(requestedModel || '').trim()
  const savedModel = String(saved && saved.model || '').trim()
  const name = (catalog) => Array.isArray(catalog && catalog.models) ? catalog.models : []
  const loadCatalog = (requested) => load(platformId, projectRoot, requested ? { requestedModel: requested } : {})
  let catalog
  let savedUnavailable = false
  if (explicit) {
    catalog = await loadCatalog(explicit)
    if (!name(catalog).some(item => item.value === explicit)) throw new Error('当前平台没有这个模型选项')
  } else if (savedModel) {
    try {
      catalog = await loadCatalog(savedModel)
      if (!name(catalog).some(item => item.value === savedModel)) {
        savedUnavailable = true
        catalog = await loadCatalog('')
      }
    } catch {
      // A saved value from an older platform version must not make the whole
      // catalog unreadable. Retry without forcing it so the user can clear it.
      savedUnavailable = true
      catalog = await loadCatalog('')
    }
  } else {
    catalog = await loadCatalog('')
  }
  const models = name(catalog)
  const efforts = Array.isArray(catalog && catalog.efforts) ? catalog.efforts : []
  let current = { ...((catalog && catalog.current) || {}) }
  if (explicit) {
    const model = models.find(item => item.value === explicit)
    if (!model) throw new Error('当前平台没有这个模型选项')
    current = { model: model.value, modelLabel: model.label }
  } else if (savedModel && !savedUnavailable) {
    const model = models.find(item => item.value === savedModel)
    if (model) current = { ...current, model: model.value, modelLabel: model.label }
  }
  const effectiveModel = String(current.model || '')
  if (saved && saved.effort && (!explicit || explicit === savedModel) && (!savedModel || effectiveModel === savedModel)) {
    const effort = efforts.find(item => item.value === saved.effort)
    if (effort) current = { ...current, effort: effort.value, effortLabel: effort.label }
  }
  return { ...catalog, current, savedUnavailable }
}

module.exports = { listWorkerModelCatalog, resolveWorkerModelCatalog }
