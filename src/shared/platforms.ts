import type { DesktopPlatformId } from './desktop'

export interface DesktopPlatformInfo {
  platformId: DesktopPlatformId
  platformName: string
  installed: boolean
  executablePath: string | null
  /** Real icon extracted from the installed native app, as a data URL. */
  iconDataUrl?: string | null
  windowOpen: boolean
  automationPort: number
  automationReady: boolean
  /** Roles and AgentHub MCP dispatch support this platform can execute. */
  roleCapabilities?: { main: boolean; worker: boolean; readOnly: boolean; dispatch?: boolean }
}

export interface DesktopPlatformPathCandidate {
  platformId: DesktopPlatformId
  platformName: string
  executablePath: string
  fileName: string
  productName?: string | null
  fileDescription?: string | null
  companyName?: string | null
  fileVersion?: string | null
  matchedBy?: string
}

export interface DesktopPlatformPathProbeResult {
  ok: boolean
  inputPath?: string
  candidates?: DesktopPlatformPathCandidate[]
  error?: string
}

export interface DesktopPlatformLaunchResult {
  platformId: DesktopPlatformId
  launched: boolean
  alreadyOpen: boolean
  automationReady: boolean
  message: string
}

/** Separate preload bridge for native platform launch/automation. */
export interface DesktopPlatformReadResult {
  title: string
  hasInput: boolean
  agentCount: number
  lastResponse: string
  lastUserMessage: string
  lastAgentStatus: string
}

export interface DesktopPlatformSendResult {
  ok: boolean
  text?: string
  status?: string
  durationMs?: number
  error?: string
}

export interface DesktopConversationMessage {
  id: string
  role: 'user' | 'assistant'
  text: string
  status?: string
}

export interface DesktopConversationSession {
  id: string
  title: string
  updatedAt: string | null
  eventCount: number
}

export interface DesktopConversationResult {
  ok: boolean
  title?: string
  hasInput?: boolean
  busy?: boolean
  lastAgentStatus?: string
  messages?: DesktopConversationMessage[]
  error?: string
  source?: 'live' | 'session'
  readOnly?: boolean
  sessionId?: string
  session?: DesktopConversationSession
  sessions?: DesktopConversationSession[]
  matchedBy?: 'title' | 'recent' | 'selected'
}

export interface DesktopPlatformSubmitResult {
  ok: boolean
  error?: string
}

export interface DesktopMirrorCursor {
  paneId: string
  cursor: string
}

export interface DesktopMirrorFrame {
  paneId: string
  /** Source page viewport dimensions used to map pointer coordinates. */
  width: number
  height: number
  dataUrl: string
}

export type DesktopMirrorInput =
  | { type: 'mouseMoved' | 'mousePressed' | 'mouseReleased'; x: number; y: number; button?: string; buttons?: number; clickCount?: number; modifiers?: number }
  | { type: 'mouseWheel'; x: number; y: number; deltaX: number; deltaY: number; modifiers?: number }
  | { type: 'insertText'; text: string }
  | { type: 'keyDown' | 'keyUp'; key: string; code: string; keyCode?: number; modifiers?: number }

export interface DesktopMirrorStartResult {
  ok: boolean
  width?: number
  height?: number
  error?: string
}

export interface AgentHubPlatformsApi {
  getPlatforms(): Promise<DesktopPlatformInfo[]>
  launchPlatform(platformId: DesktopPlatformId): Promise<DesktopPlatformLaunchResult>
  /** Close a native app that was opened without automation and relaunch it through AgentHub. */
  relaunchPlatform(platformId: DesktopPlatformId): Promise<DesktopPlatformLaunchResult>
  /** Manually locate a supported native app when auto-detection misses it. */
  probePlatformPath(inputPath: string): Promise<DesktopPlatformPathProbeResult>
  registerPlatformPath(platformId: DesktopPlatformId, executablePath: string): Promise<{ ok: boolean; error?: string }>
  /** UI-automation adapter entry points used by the future orchestrator. */
  readPlatform(platformId: DesktopPlatformId): Promise<DesktopPlatformReadResult>
  sendPlatformMessage(platformId: DesktopPlatformId, text: string): Promise<DesktopPlatformSendResult>
  /** Read the platform's real conversation without mirroring pixels. */
  readConversation(platformId: DesktopPlatformId, preferredTitle?: string, sessionId?: string): Promise<DesktopConversationResult>
  /** Write a message into the platform UI and return before the model replies. */
  submitMessage(platformId: DesktopPlatformId, text: string): Promise<DesktopPlatformSubmitResult>
  /** Live in-page mirror of the native platform UI. */
  startMirror(paneId: string, platformId: DesktopPlatformId, preferredTitle?: string): Promise<DesktopMirrorStartResult>
  stopMirror(paneId: string): Promise<boolean>
  sendMirrorInput(paneId: string, input: DesktopMirrorInput): Promise<boolean>
  resizeMirror(paneId: string, width: number, height: number): Promise<boolean>
  onMirrorFrame(listener: (frame: DesktopMirrorFrame) => void): () => void
  onMirrorCursor(listener: (cursor: DesktopMirrorCursor) => void): () => void
}
