export type PlatformAdapter = 'dsh' | 'codex' | 'workbuddy'

export type PlatformSource = 'detected' | 'manual'

export type PlatformStatus = 'connected' | 'installed' | 'missing' | 'disabled' | 'error'

export interface PlatformInfo {
  id: string
  name: string
  adapter: PlatformAdapter
  source: PlatformSource
  status: PlatformStatus
  installed: boolean
  enabled: boolean
  connected: boolean
  canLead: boolean
  description: string
  capabilities: string[]
  home: string | null
  version: string | null
  sessionCount: number
  lastSessionAt: string | null
}

export interface PlatformCreateInput {
  name?: string
  adapter: PlatformAdapter
  home: string
}

export interface PlatformUpdateInput {
  name?: string
  home?: string
  enabled?: boolean
}

export type EventKind =
  | 'user'
  | 'assistant'
  | 'tool_call'
  | 'tool_result'
  | 'reasoning'
  | 'status'
  | 'system'

export interface SessionSummary {
  id: string
  platformId: string
  title: string
  createdAt: string | null
  updatedAt: string | null
  cwd: string | null
  messageCount: number
  toolCount: number
  eventCount: number
  preview: string
  sourcePath: string
  parentSessionId: string | null
  agentName: string | null
}

export interface TranscriptEvent {
  id: string
  ts: string | null
  kind: EventKind
  role?: string
  title?: string
  text: string
  toolName?: string
  toolCallId?: string
  truncated?: boolean
}

export interface SessionDetail {
  session: SessionSummary
  platformName: string
  events: TranscriptEvent[]
  truncated: boolean
  sourceIncomplete?: boolean
  source: 'raw' | 'journal'
}

export interface SessionListResponse {
  sessions: SessionSummary[]
  limit: number
  offset: number
  hasMore: boolean
}

export interface ProjectParticipant {
  platform: string
  role: string
  scope: string
}

export interface ProjectTask {
  id: string
  title: string
  assignee: string
  status: string
  path: string
  description: string
}

export interface ProjectInfo {
  slug: string
  title: string
  status: string
  goal: string
  lead: string | null
  path: string
  participants: ProjectParticipant[]
  tasks: ProjectTask[]
  updatedAt: string | null
}

export interface LeadUpdate {
  lead: string | null
}

export interface ErrorResponse {
  error: string
}
