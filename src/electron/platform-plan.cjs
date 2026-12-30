'use strict'

// Host-owned plan model for platform goals. Nodes and todos are persisted
// facts; todo acceptance and continuation closure are explicit host writes.
// Node status is derived from its todos and real dependencies, never supplied
// by the main Agent as a completion claim.

const crypto = require('node:crypto')

const TODO_STATUSES = new Set(['unassigned', 'assigned', 'in_progress', 'pending_acceptance', 'done', 'blocked', 'failed'])
const RESOLVED_TODO_STATUSES = new Set(['done'])
const CLOSURE_RESOLUTION = 'superseded_by_continuation'

function clean(value) { return String(value ?? '').trim() }
function strings(value) {
  if (Array.isArray(value)) return [...new Set(value.map(clean).filter(Boolean))]
  const text = clean(value)
  return text ? [text] : []
}
function clone(value) { return JSON.parse(JSON.stringify(value)) }
function newId(prefix) { return prefix + '-' + crypto.randomUUID() }
function nowIso() { return new Date().toISOString() }

function normalizeNode(raw) {
  const item = raw && typeof raw === 'object' ? raw : { title: raw }
  return {
    id: clean(item.id) || newId('node'),
    title: clean(item.title || item.name),
    dependsOn: strings(item.dependsOn),
    acceptanceCriteria: strings(item.acceptanceCriteria || item.acceptance),
  }
}

function normalizeTodo(raw) {
  const item = raw && typeof raw === 'object' ? raw : { title: raw }
  const owner = clean(item.owner || item.assignee) || null
  const parentTodoId = clean(item.continuedFromTodoId || item.parentTodoId || item.continuedFrom) || null
  return {
    id: clean(item.id) || newId('todo'),
    nodeId: clean(item.nodeId),
    title: clean(item.title || item.name),
    inputs: strings(item.inputs),
    deliverables: strings(item.deliverables),
    acceptanceCriteria: strings(item.acceptanceCriteria || item.acceptance),
    dependsOn: strings(item.dependsOn),
    owner,
    workOrderId: clean(item.workOrderId) || null,
    workOrderVersion: item.workOrderVersion === undefined || item.workOrderVersion === null || item.workOrderVersion === '' || !Number.isFinite(Number(item.workOrderVersion)) ? null : Number(item.workOrderVersion),
    stepId: clean(item.stepId) || null,
    status: owner ? 'assigned' : 'unassigned',
    dispatchId: null,
    activeDispatchId: null,
    parentTodoId,
    continuedFromTodoId: parentTodoId,
    resolution: null,
    supersededBy: null,
    coverageConfirmedAt: null,
    coverageConfirmedBy: null,
    coverageReason: null,
    evidence: [],
    acceptance: null,
    failure: null,
    deliveredAt: null,
    acceptedAt: null,
    createdAt: nowIso(),
    updatedAt: nowIso(),
  }
}

function normalizePlan(input = {}) {
  const sources = Array.isArray(input.nodes) ? input.nodes : []
  const rawTodos = Array.isArray(input.todos) ? input.todos : []
  const nodes = sources.map(normalizeNode).filter(node => node.title)
  const todos = rawTodos.map(normalizeTodo).filter(todo => todo.title)
  return { nodes, todos }
}

function findCycles(items, idOf, depsOf) {
  const cycles = []
  const visiting = new Set()
  const visited = new Set()
  const byId = new Map(items.map(item => [idOf(item), item]))
  function visit(id, stack) {
    if (visiting.has(id)) {
      const start = stack.indexOf(id)
      if (start >= 0) cycles.push(stack.slice(start).concat(id))
      return
    }
    if (visited.has(id)) return
    const item = byId.get(id)
    if (!item) return
    visiting.add(id)
    for (const dep of depsOf(item)) visit(dep, stack.concat(id))
    visiting.delete(id)
    visited.add(id)
  }
  for (const id of byId.keys()) visit(id, [])
  return cycles
}

function validatePlan(plan) {
  const errors = []
  const nodes = Array.isArray(plan.nodes) ? plan.nodes : []
  const todos = Array.isArray(plan.todos) ? plan.todos : []
  if (!nodes.length) errors.push('plan 至少需要一个节点')
  if (!todos.length) errors.push('plan 至少需要一个待办')
  const nodeIds = new Set()
  for (const node of nodes) {
    if (!node.id) errors.push('节点缺少 id')
    if (nodeIds.has(node.id)) errors.push('节点 id 重复：' + node.id)
    nodeIds.add(node.id)
    if (!node.title) errors.push('节点缺少标题：' + (node.id || '?'))
  }
  const todoIds = new Set()
  for (const todo of todos) {
    if (!todo.id) errors.push('待办缺少 id')
    if (todoIds.has(todo.id)) errors.push('待办 id 重复：' + todo.id)
    todoIds.add(todo.id)
    if (!todo.title) errors.push('待办缺少标题：' + (todo.id || '?'))
    if (!nodeIds.has(todo.nodeId)) errors.push('待办 ' + (todo.id || '?') + ' 引用了不存在的节点：' + (todo.nodeId || '空'))
    if (!todo.workOrderId && (todo.stepId || todo.workOrderVersion !== null)) errors.push('待办 ' + (todo.id || '?') + ' 指定工作单步骤/版本时必须同时指定 workOrderId')
  }
  for (const node of nodes) {
    for (const dep of node.dependsOn) {
      if (dep === node.id) errors.push('节点 ' + node.id + ' 不能依赖自己')
      else if (!nodeIds.has(dep)) errors.push('节点 ' + node.id + ' 引用了不存在的前置节点：' + dep)
    }
  }
  for (const todo of todos) {
    for (const dep of todo.dependsOn) {
      if (dep === todo.id) errors.push('待办 ' + todo.id + ' 不能依赖自己')
      else if (!todoIds.has(dep)) errors.push('待办 ' + todo.id + ' 引用了不存在的前置待办：' + dep)
    }
    if (todo.continuedFromTodoId) {
      if (todo.continuedFromTodoId === todo.id) errors.push('待办 ' + todo.id + ' 不能续作自己')
      else if (!todoIds.has(todo.continuedFromTodoId)) errors.push('待办 ' + todo.id + ' 引用了不存在的来源待办：' + todo.continuedFromTodoId)
    }
  }
  for (const node of nodes) {
    if (!todos.some(todo => todo.nodeId === node.id)) errors.push('节点 ' + node.id + ' 至少需要一个待办')
  }
  const nodeCycles = findCycles(nodes, item => item.id, item => item.dependsOn)
  for (const cycle of nodeCycles) errors.push('节点依赖存在环：' + cycle.join(' -> '))
  const todoCycles = findCycles(todos, item => item.id, item => item.dependsOn)
  for (const cycle of todoCycles) errors.push('待办依赖存在环：' + cycle.join(' -> '))
  const continuationCycles = findCycles(todos, item => item.id, item => item.continuedFromTodoId ? [item.continuedFromTodoId] : [])
  for (const cycle of continuationCycles) errors.push('续作来源链存在环：' + cycle.join(' -> '))
  return { ok: errors.length === 0, errors }
}

function todoIsResolved(plan, todo) {
  if (!todo) return false
  if (todo.status === 'done') return true
  if (todo.resolution === CLOSURE_RESOLUTION && todo.supersededBy) {
    const child = (plan.todos || []).find(item => item.id === todo.supersededBy)
    return Boolean(child && child.status === 'done')
  }
  return false
}

function planProgress(plan) {
  const nodes = Array.isArray(plan && plan.nodes) ? plan.nodes : []
  const todos = Array.isArray(plan && plan.todos) ? plan.todos : []
  const todoById = new Map(todos.map(todo => [todo.id, todo]))
  const nodeById = new Map(nodes.map(node => [node.id, node]))
  const resolvedTodo = todo => todoIsResolved(plan, todo)
  const nodeDoneMemo = new Map()
  function nodeDone(node, stack = new Set()) {
    if (nodeDoneMemo.has(node.id)) return nodeDoneMemo.get(node.id)
    if (stack.has(node.id)) return false
    const nextStack = new Set(stack); nextStack.add(node.id)
    const dependenciesDone = node.dependsOn.every(dep => { const target = nodeById.get(dep); return Boolean(target && nodeDone(target, nextStack)) })
    const ownTodos = todos.filter(todo => todo.nodeId === node.id)
    const done = dependenciesDone && ownTodos.length > 0 && ownTodos.every(resolvedTodo)
    nodeDoneMemo.set(node.id, done)
    return done
  }
  const nodesWithStatus = nodes.map(node => {
    const dependenciesDone = node.dependsOn.every(dep => { const target = nodeById.get(dep); return Boolean(target && nodeDone(target)) })
    const ownTodos = todos.filter(todo => todo.nodeId === node.id)
    let status = 'not_started'
    if (nodeDone(node)) status = 'done'
    else if (!dependenciesDone) status = 'not_started'
    else if (ownTodos.some(todo => !resolvedTodo(todo) && ['assigned', 'in_progress', 'pending_acceptance'].includes(todo.status))) status = 'in_progress'
    else if (ownTodos.some(todo => !resolvedTodo(todo) && ['blocked', 'failed'].includes(todo.status))) status = 'blocked'
    return { ...clone(node), status }
  })
  const pendingTodos = todos.filter(todo => !resolvedTodo(todo))
  const pendingNodes = nodesWithStatus.filter(node => node.status !== 'done')
  const resolvedDependencies = id => {
    const todo = todoById.get(id)
    return Boolean(todo && resolvedTodo(todo))
  }
  const readyTodos = todos.filter(todo => {
    if (resolvedTodo(todo)) return false
    if (['in_progress', 'pending_acceptance', 'done'].includes(todo.status)) return false
    const node = nodeById.get(todo.nodeId)
    if (!node) return false
    const nodeDepsDone = node.dependsOn.every(dep => { const target = nodeById.get(dep); return Boolean(target && nodeDone(target)) })
    return nodeDepsDone && todo.dependsOn.every(resolvedDependencies)
  })
  return {
    nodes: nodesWithStatus,
    todos: clone(todos),
    complete: nodes.length > 0 && todos.length > 0 && pendingTodos.length === 0 && pendingNodes.length === 0,
    pendingTodoCount: pendingTodos.length,
    pendingNodeCount: pendingNodes.length,
    resolvedTodoCount: todos.length - pendingTodos.length,
    readyTodoIds: readyTodos.map(todo => todo.id),
  }
}

module.exports = { TODO_STATUSES, CLOSURE_RESOLUTION, clean, strings, clone, newId, nowIso, normalizeNode, normalizeTodo, normalizePlan, validatePlan, todoIsResolved, planProgress }
