import type { PlatformInfo, SessionDetail, SessionSummary } from '../../shared/types.js'

export interface SessionProvider {
  listSessions(platform: PlatformInfo, agenthubHome: string, limit?: number, offset?: number): Promise<SessionSummary[]>
  getSession(platform: PlatformInfo, sessionId: string, agenthubHome: string): Promise<SessionDetail>
}

export class SessionNotFoundError extends Error {
  constructor(message = 'Session not found') {
    super(message)
    this.name = 'SessionNotFoundError'
  }
}
