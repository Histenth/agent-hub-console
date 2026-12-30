'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { choosePageTarget, chooseDoubaoPageTarget } = require('../src/electron/platforms.cjs')

const page = (title, url, id = title) => ({ id, title, type: 'page', url, webSocketDebuggerUrl: 'ws://' + id })

test('ignores blank utility pages and selects the WorkBuddy renderer', () => {
  const target = choosePageTarget([
    page('WorkBuddy', 'file:///C:/workbuddy/renderer/index.html'),
    page('data:text/html,...', 'data:text/html;charset=utf-8,%3Chtml%3E'),
  ], 'WorkBuddy')
  assert.equal(target.title, 'WorkBuddy')
})

test('uses the preferred window title when several real pages exist', () => {
  const target = choosePageTarget([
    page('Document preview', 'file:///preview.html'),
    page('WorkBuddy', 'file:///workbuddy/renderer/index.html'),
  ], 'WorkBuddy')
  assert.equal(target.title, 'WorkBuddy')
})

test('refuses to guess when several pages cannot be distinguished', () => {
  assert.throws(() => choosePageTarget([
    page('Document A', 'file:///a.html'),
    page('Document B', 'file:///b.html'),
  ], 'WorkBuddy'), /候选页面/)
})

test('selects the Doubao chat route and ignores its background page', () => {
  const target = chooseDoubaoPageTarget([
    page('doubao://doubao-background', 'doubao://doubao-background/', 'background'),
    page('DOUBAO_SUBAGENT_OK - 豆包', 'doubao://doubao-chat/chat/123', 'chat'),
  ])
  assert.equal(target.id, 'chat')
})

test('fails clearly when no usable page is exposed', () => {
  assert.throws(() => choosePageTarget([
    page('blank', 'data:text/html,x'),
  ]), /没有可用的平台页面目标/)
})
