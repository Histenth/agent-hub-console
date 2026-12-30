// A tiny, dependency-free serial + stale guard for the conversation feed's
// periodic refresh. The React component owns its own state/refs; this module
// only encodes the pure decision logic so it can be behaviour-tested offline
// without a DOM or React renderer.

// Decide whether a new refresh tick may start. `inFlight` is true while the
// previous refresh is still awaiting; a serial poll must skip the tick rather
// than overlap a slow read.
export function shouldStartRefresh(inFlight: boolean): boolean {
  return !inFlight
}

// Decide whether a refresh result that just resolved may still be committed.
// `forConversationId` is the conversation the refresh was started for;
// `activeConversationId` is the one currently shown. A switched conversation
// must drop the stale result so it never writes into the newly-active view.
export function isRefreshStale(forConversationId: string, activeConversationId: string | null | undefined): boolean {
  return activeConversationId !== forConversationId
}

// A closed-loop wrapper that runs `task(conversationId)` at most one at a time
// and only commits results that still belong to the active conversation. It is
// useful for tests and as an optional alternative to hand-wired refs.
export function createRefreshGuard() {
  let inFlight = false
  return {
    get busy() { return inFlight },
    // Returns null when a tick is skipped (already in flight), or the outcome
    // of `task`. A stale result is reported as { stale: true } and not passed
    // to `commit`.
    async run(conversationId: string, getActiveId: () => string | null | undefined, task: (id: string) => Promise<unknown>, commit: (id: string, value: unknown) => void) {
      if (inFlight) return null
      inFlight = true
      try {
        const value = await task(conversationId)
        if (isRefreshStale(conversationId, getActiveId())) return { stale: true }
        commit(conversationId, value)
        return { stale: false, value }
      } finally {
        inFlight = false
      }
    },
  }
}
