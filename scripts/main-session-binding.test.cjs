'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { shouldPersistMainSessionId } = require('../src/electron/main-session-binding.cjs')

test('a delayed main-agent result cannot overwrite a newer conversation binding', () => {
  const session = { id: 'session-a' }
  assert.equal(shouldPersistMainSessionId({ initialConversationId: 'conv-a', activeConversationId: 'conv-b', session, activeSession: session, statusSessionId: 'native-a', existingSessionId: null }), false)
  assert.equal(shouldPersistMainSessionId({ initialConversationId: 'conv-a', activeConversationId: null, session, activeSession: session, statusSessionId: 'native-a', existingSessionId: null }), false)
  assert.equal(shouldPersistMainSessionId({ initialConversationId: 'conv-a', activeConversationId: 'conv-a', session, activeSession: { id: 'session-b' }, statusSessionId: 'native-a', existingSessionId: null }), false)
  assert.equal(shouldPersistMainSessionId({ initialConversationId: 'conv-a', activeConversationId: 'conv-a', session, activeSession: session, statusSessionId: null, existingSessionId: null }), false)
  assert.equal(shouldPersistMainSessionId({ initialConversationId: 'conv-a', activeConversationId: 'conv-a', session, activeSession: session, statusSessionId: 'native-a', existingSessionId: 'native-a' }), false)
  assert.equal(shouldPersistMainSessionId({ initialConversationId: 'conv-a', activeConversationId: 'conv-a', session, activeSession: session, statusSessionId: 'native-a', existingSessionId: null }), true)
})
