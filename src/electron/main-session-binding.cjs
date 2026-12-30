'use strict'

// A main-agent send can outlive a conversation switch. Only the conversation and
// session instance that began the send may persist the returned native session id.
function shouldPersistMainSessionId(input = {}) {
  const initial = String(input.initialConversationId || '')
  if (!initial || initial !== String(input.activeConversationId || '')) return false
  if (!input.session || input.session !== input.activeSession) return false
  const next = String(input.statusSessionId || '')
  if (!next) return false
  return String(input.existingSessionId || '') !== next
}

module.exports = { shouldPersistMainSessionId }
