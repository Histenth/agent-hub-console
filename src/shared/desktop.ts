/**
 * Contract between the Electron main process and the desktop task workspace
 * renderer. The renderer never scans platform logs or polls task state; it
 * renders the local workspace and asks the main process to host real platform
 * windows inside pane rectangles.
 */
export type DesktopPlatformId = 'dsh' | 'codex' | 'workbuddy' | 'doubao' | 'other' | 'unknown'

export type DesktopTaskStatus = 'todo' | 'planning' | 'doing' | 'waiting' | 'blocked' | 'paused' | 'done'

/** Main = the planner/lead window. Worker = a cheaper implementation window. */
export type DesktopPaneRole = 'main' | 'worker'

export type DesktopWorkOrderStatus = 'queued' | 'active' | 'blocked' | 'done' | 'paused' | 'superseded'

export interface DesktopWorkOrder {
  id: string
  title: string
  brief: string
  acceptance: string
  /** The pane expected to execute this order; null means not assigned yet. */
  paneId: string | null
  status: DesktopWorkOrderStatus
  createdAt: string
  updatedAt: string
}

export interface DesktopTaskBudget {
  /** Per-task guard rails. Null means no limit. */
  tokens: number | null
  cost: number | null
  currency: string | null
}

export interface DesktopWorkOrderInput {
  title: string
  brief?: string
  acceptance?: string
  paneId?: string | null
}

export interface DesktopWorkOrderPatch {
  title?: string
  brief?: string
  acceptance?: string
  paneId?: string | null
  status?: DesktopWorkOrderStatus
}

export interface OpenWindowInfo {
  /** Stable for this run: the native window handle encoded as a string. */
  windowId: string
  title: string
  processName: string
  platformId: DesktopPlatformId
  platformName: string
  pid: number
  isMinimized: boolean
}

export interface DesktopTaskPane {
  id: string
  role: DesktopPaneRole
  /** Null for an empty slot created by a + card, waiting for a window. */
  windowId: string | null
  /** Cached display fields, so a pane still describes itself if the window closes. */
  title: string
  platformId: DesktopPlatformId
  platformName: string
  sessionId: string | null
  addedAt: string
  /** Set when the human explicitly takes over this pane. */
  takeoverAt: string | null
  /** Set when the window was explicitly moved back to the desktop. */
  detachedAt?: string | null
  /** User-resized container dimensions in canvas CSS pixels; null = responsive default. */
  width?: number | null
  height?: number | null
}

export type DesktopTaskEventKind =
  | 'task-created'
  | 'plan'
  | 'dispatch'
  | 'progress'
  | 'output'
  | 'human-takeover'
  | 'human-resume'
  | 'agent-connected'
  | 'agent-disconnected'
  | 'task-status'
  | 'usage'
  | 'work-order'
  | 'detached'
  | 'note'

export interface DesktopTaskEvent {
  id: string
  at: string
  kind: DesktopTaskEventKind
  text: string
  role?: DesktopPaneRole | null
  paneId?: string | null
  platformId?: DesktopPlatformId | null
  platformName?: string | null
  /** Optional usage data captured from an agent/session. */
  tokens?: number | null
  cost?: number | null
  currency?: string | null
}

export interface DesktopTask {
  id: string
  title: string
  note: string
  status: DesktopTaskStatus
  createdAt: string
  updatedAt: string
  panes: DesktopTaskPane[]
  workOrders: DesktopWorkOrder[]
  events: DesktopTaskEvent[]
  budget: DesktopTaskBudget
}


/** A durable dispatch attempt written by the MCP/CLI worker bridge. */
export interface DesktopDispatchHandoff {
  mode: 'package' | 'inline'
  reason?: string | null
  handoffId?: string
  packageVersion?: number
  dir?: string
  relativeDir?: string
  manifestPath?: string
  briefPath?: string
  acceptancePath?: string
  resultPath?: string
  packageHash?: string
  triggerToken?: string
}

export interface DesktopDispatchHandoffIssue { code: string; message: string }

export interface DesktopDispatchHandoffResult {
  checkedAt?: string
  ok: boolean
  errors: DesktopDispatchHandoffIssue[]
  manifestPath?: string
  resultPath?: string
  packageHashMatched?: boolean | null
  resultStatus?: string | null
  todoCount?: number | null
}

export type DesktopHandoffDocumentKind = 'manifest' | 'brief' | 'acceptance' | 'result'

export interface DesktopHandoffDocumentResult {
  ok: boolean
  kind?: DesktopHandoffDocumentKind
  path?: string
  name?: string
  text?: string
  readOnly?: boolean
  mode?: 'package' | 'inline' | string
  error?: string
}

export interface DesktopDispatchRecord {
  id: string
  executionUnit?: DesktopExecutionUnit | null
  dedupeKey: string
  retryOf?: string | null
  platformId: string
  conversationId?: string | null
  projectId?: string | null
  taskId?: string | null
  todoId?: string | null
  workOrderId?: string | null
  workOrderVersion?: number | null
  stepId?: string | null
  requestHash?: string
  requestExcerpt?: string
  responseExcerpt?: string
  error?: string | null
  sessionId?: string | null
  durationMs?: number | null
  status: 'pending' | 'sent' | 'running' | 'delivered' | 'failed' | 'uncertain' | 'timedOut' | 'cancelled'
  terminalSource?: string | null
  handoff?: DesktopDispatchHandoff | null
  handoffResult?: DesktopDispatchHandoffResult | null
  skills?: string[]
  createdAt?: string | null
  updatedAt?: string | null
  finishedAt?: string | null
  resolution?: string | null
  resolutionReason?: string | null
  resolvedBy?: string | null
}

export interface DesktopDecisionGate {
  id: string
  kind: string
  taskId?: string | null
  workOrderId?: string | null
  question: string
  options?: string[]
  reason?: string
  status: 'open' | 'resolved'
  resolution?: string | null
  createdAt?: string | null
  resolvedAt?: string | null
  resolvedBy?: string | null
}

export interface DesktopOrderStep { id: string; title: string; status: string }
export interface DesktopOrderDelivery { id: string; description?: string; artifacts: string[]; dispatchId?: string | null; submittedBy?: string | null; at?: string | null; channel?: string | null; receiptType?: string | null; manualCredential?: string | null }
export interface DesktopOrderReview { decision: 'accept' | 'reject'; reason?: string; actor?: string | null; at?: string | null }
export interface DesktopOrderVersion {
  version: number
  title: string
  brief?: string
  acceptance?: string
  steps: DesktopOrderStep[]
  status: string
  createdAt?: string | null
  createdBy?: string | null
  revisionReason?: string | null
  deliveries: DesktopOrderDelivery[]
  review?: DesktopOrderReview | null
}
export interface DesktopOrderStopRequest {
  id: string
  orderId: string
  version: number
  platformId: string
  reason?: string
  requestedBy?: string | null
  at?: string | null
  status: 'requested' | 'confirmed' | 'cancelled'
  /** Scheduling epoch (number of transfers) this stop belongs to. */
  epoch?: number
  confirmedAt?: string | null
  confirmedBy?: string | null
  confirmationNote?: string
  cancelledAt?: string | null
  cancelledBy?: string | null
  cancelReason?: string
}
export interface DesktopOrderTransfer {
  at?: string | null
  fromPlatform?: string | null
  toPlatform?: string
  currentVersion?: number
  actor?: string | null
  reason?: string
  stopRequestId?: string | null
  stopConfirmedBy?: string | null
  stopConfirmedAt?: string | null
  stopRequestedBy?: string | null
  confirmedBy?: string | null
  targetAvailable?: boolean
}
export interface DesktopWorkOrderRecord {
  id: string
  taskId?: string | null
  title: string
  status: string
  currentVersion: number
  assignee?: string | null
  conversationId?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  versions: DesktopOrderVersion[]
  transfers?: DesktopOrderTransfer[]
  stopRequests?: DesktopOrderStopRequest[]
}

export interface DesktopProjectSummaryPending { id: string; title: string; status: string; currentVersion: number; blockingGate: string | null }
export interface DesktopProjectSummaryGate { id: string; kind: string; taskId?: string | null; workOrderId?: string | null; question: string; reason?: string }
export interface DesktopProjectSummary {
  ready: boolean
  total: number
  accepted: number
  pending: DesktopProjectSummaryPending[]
  openGates: DesktopProjectSummaryGate[]
  generatedAt?: string | null
  summary?: { generatedAt: string; orders: { id: string; title: string; taskId?: string | null; assignee?: string | null; acceptedVersion: number; versions: number }[] } | null
}

export interface DesktopResumeGrant { id: string; orderId: string; version: number; status: 'pending' | 'claimed' | 'invalidated'; createdAt?: string | null; actor?: string | null; reason?: string | null; claimedAt?: string | null; claimedBy?: string | null; stepId?: string | null; platformId?: string | null }

export interface DesktopNativeChatItem {
  id: string
  title: string
  selected?: boolean
}

export interface DesktopNativeChatListResult {
  ok: boolean
  platformId?: DesktopPlatformId
  currentId?: string | null
  items?: DesktopNativeChatItem[]
  error?: string
}

export interface DesktopWorkerSessionBinding {
  conversationId: string
  platformId: string
  sessionId: string
  title?: string | null
  projectId?: string | null
  at?: string | null
  actor?: string | null
}

export interface DesktopDispatchLedgerResult {
  ok: boolean
  dispatches: DesktopDispatchRecord[]
  workerSessions?: DesktopWorkerSessionBinding[]
  gates: DesktopDecisionGate[]
  orders: DesktopWorkOrderRecord[]
  summary?: DesktopProjectSummary | null
  resumeGrants?: DesktopResumeGrant[]
  error?: string
}

/** Host-owned unified worker state: goal status, per-platform worker sessions and their native process events. */
export type DesktopWorkerState =
  | 'queued'
  | 'accepted'
  | 'generating'
  | 'tool_running'
  | 'needs_input'
  | 'stalled'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'unavailable'
  | string

export type DesktopWorkerEventType =
  | 'accepted'
  | 'progress'
  | 'tool_started'
  | 'tool_completed'
  | 'needs_input'
  | 'stalled'
  | 'final'
  | 'failed'
  | 'cancelled'
  | 'state'
  | string

export interface DesktopWorkerProcessEvent {
  id: string
  seq: number
  conversationId: string
  goalId: string | null
  dispatchId: string | null
  platformId: string | null
  nativeSessionId: string | null
  taskId: string | null
  workOrderId: string | null
  workOrderVersion: number | null
  stepId: string | null
  type: DesktopWorkerEventType
  payload: unknown
  evidence: unknown
  dedupeKey: string | null
  createdAt: string
  deliveredAt: string | null
  acknowledgedAt: string | null
}

export interface DesktopExecutionUnit {
  mode: 'single' | 'team' | 'unknown' | string
  internalActivityVisible: boolean
  internalBudgetCovered: boolean
  internalCancelCovered: boolean
}

export interface DesktopWorkerSession {
  executionUnit?: DesktopExecutionUnit | null
  dispatchId: string
  conversationId: string
  goalId: string | null
  taskId: string | null
  todoId?: string | null
  workOrderId: string | null
  workOrderVersion: number | null
  stepId: string | null
  nativeSessionId: string | null
  state: DesktopWorkerState
  terminal: boolean
  platformId: string
  createdAt: string
  lastObservedAt: string | null
  events?: DesktopWorkerProcessEvent[]
  ledger?: DesktopDispatchRecord | null
}

export interface DesktopGoalPlanNode {
  id: string
  title: string
  dependsOn: string[]
  acceptanceCriteria?: string[]
  status: 'not_started' | 'in_progress' | 'blocked' | 'done'
}

export interface DesktopGoalTodo {
  id: string
  nodeId: string
  title: string
  inputs?: string[]
  deliverables?: string[]
  acceptanceCriteria?: string[]
  dependsOn?: string[]
  owner: string | null
  status: 'unassigned' | 'assigned' | 'in_progress' | 'pending_acceptance' | 'done' | 'blocked' | 'failed'
  dispatchId?: string | null
  activeDispatchId?: string | null
  continuedFromTodoId?: string | null
  parentTodoId?: string | null
  resolution?: string | null
  supersededBy?: string | null
  coverageConfirmedBy?: string | null
  coverageReason?: string | null
  failure?: { reason?: string; at?: string; source?: string } | null
  acceptance?: { decision?: string; actor?: string; reason?: string; at?: string } | null
  evidence?: string[]
  acceptedAt?: string | null
}

export interface DesktopGoalPlan {
  nodes: DesktopGoalPlanNode[]
  todos: DesktopGoalTodo[]
  complete: boolean
  pendingTodoCount: number
  pendingNodeCount: number
  resolvedTodoCount: number
  readyTodoIds: string[]
  updatedAt?: string | null
}

export interface DesktopPlatformGoal {
  id: string
  status: string
  requiredTasks?: string[]
  objective?: string
  waitingFor?: unknown
  plan?: DesktopGoalPlan | null
  /** Most recent host goal-level alert; cleared when real progress resets the budget. */
  lastAlert?: DesktopGoalAlert | null
}

export interface DesktopGoalAlert {
  reason: string
  at?: string | null
  decision?: {
    reason?: string
    action?: string
    pendingTasks?: string[]
    pendingPlanTodoCount?: number
    pendingPlanNodeCount?: number
  } | null
}

export interface DesktopPlatformLoopAlert {
  level?: string
  message?: string
  goalId?: string
  decision?: DesktopGoalAlert['decision']
}

export interface DesktopPlatformWorkerStateResult {
  ok: boolean
  goal?: DesktopPlatformGoal | null
  plan?: DesktopGoalPlan | null
  workers?: DesktopWorkerSession[]
  events?: DesktopWorkerProcessEvent[]
  error?: string
}

export type DesktopAutomationState = 'unknown' | 'available' | 'missing' | 'error' | 'disabled'
export type DesktopBalanceKind = 'unknown' | 'none' | 'adapter' | 'manual'

export interface DesktopProjectInfo {
  id: string
  name: string
  title: string
  status: string
  description: string
  root: string
  current: boolean
}

export interface DesktopProjectLibraryResult {
  available: boolean
  projects: DesktopProjectInfo[]
  currentProjectId: string | null
  projectsRoot: string | null
  error: string | null
}

export interface DesktopPlatformConnection {
  id: string
  projectId: string
  platformId: DesktopPlatformId
  platformName: string
  adapterId: string
  displayName: string
  accountLabel: string | null
  dataDir: string | null
  executablePath: string | null
  automationState: DesktopAutomationState
  capabilities: { read: boolean; send: boolean; readonly: boolean }
  balanceSource: { kind: DesktopBalanceKind; label: string | null }
  enabled: boolean
  createdAt: string
  updatedAt: string
}

export interface DesktopPlatformGroup {
  id: string
  projectId: string
  name: string
  mainConnectionId: string | null
  workerConnectionIds: string[]
  /** Default model/effort copied into conversations created from this group. */
  modelDefaults?: Partial<Record<DesktopPlatformId, DesktopConversationModel>>
  disabledAt: string | null
  createdAt: string
  updatedAt: string
}

export interface DesktopProjectConfig {
  schemaVersion: number
  projectId: string
  platformConnections: DesktopPlatformConnection[]
  platformGroups: DesktopPlatformGroup[]
  currentGroupId: string | null
  updatedAt: string
}

export interface DesktopProjectConfigResult {
  ok: boolean
  projectId?: string
  projectRoot?: string
  config?: DesktopProjectConfig
  error?: string
}


export interface DesktopConversationGroup {
  id: string | null
  name: string
  mainPlatformId: DesktopPlatformId
  workerPlatformIds: DesktopPlatformId[]
}

export type DesktopAttachmentKind = 'image' | 'file'

export interface DesktopConversationAttachment {
  id: string
  name: string
  mime: string
  kind: DesktopAttachmentKind
  size: number
  storedName: string
  /** Renderer-only preview; omitted from conversations.json. */
  previewDataUrl?: string
}

export interface DesktopAttachmentInput {
  name: string
  mime: string
  dataBase64: string
}

export interface DesktopAttachmentImportResult {
  ok: boolean
  attachments?: DesktopConversationAttachment[]
  error?: string
}

export interface DesktopConversationModel {
  model?: string
  modelLabel?: string
  effort?: string
  effortLabel?: string
}

export interface DesktopModelOption {
  value: string
  label: string
  description?: string
  disabled?: boolean
}

export interface DesktopConversationModelOptionsResult {
  ok: boolean
  platformId?: DesktopPlatformId
  source?: string
  current?: DesktopConversationModel
  models?: DesktopModelOption[]
  efforts?: DesktopModelOption[]
  savedUnavailable?: boolean
  errorCode?: string
  error?: string
}

export interface DesktopConversationMessage {
  id: string
  role: 'user' | 'assistant' | 'system'
  text: string
  createdAt: string
  attachments?: DesktopConversationAttachment[]
}

export interface DesktopConversationSummary {
  id: string
  projectId: string
  title: string
  createdAt: string
  updatedAt: string
  archivedAt: string | null
  mainSessionId: string | null
  messageCount: number
  group: DesktopConversationGroup
  mainModel?: DesktopConversationModel | null
  workerModels?: Partial<Record<DesktopPlatformId, DesktopConversationModel>>
}

export interface DesktopConversation extends DesktopConversationSummary {
  messages: DesktopConversationMessage[]
}

export interface DesktopNativeHistoryMessage { id: string; role: 'user' | 'assistant' | 'system'; text: string; createdAt?: string | null; status?: string | null; truncated?: boolean }

export interface DesktopNativeHistoryResult {
  ok: boolean
  platformId?: DesktopPlatformId
  sessionId?: string | null
  source?: string
  messages?: DesktopNativeHistoryMessage[]
  sourceTruncated?: boolean
  sourceIncomplete?: boolean
  hasTruncatedMessages?: boolean
  note?: string
  error?: string
}

export interface DesktopCacheBackupRetention {
  kept: number | null
  removed: number
  keptBytes: number | null
  limit: number
  maxBytes: number
  error?: string
}

export interface DesktopConversationCacheRebuildResult {
  ok: boolean
  error?: string
  conversation?: DesktopConversation
  previousCount?: number
  rebuiltCount?: number
  preservedAttachments?: number
  unmatchedLocalMessages?: number
  unmatchedSystemMessages?: number
  unmatchedAttachments?: number
  ambiguousMessages?: number
  backupFile?: string
  backupRetention?: DesktopCacheBackupRetention
}

export interface DesktopConversationListResult {
  ok: boolean
  conversations?: DesktopConversationSummary[]
  error?: string
}

export interface DesktopConversationResult {
  ok: boolean
  conversation?: DesktopConversation | null
  error?: string
}

export interface DesktopConversationUpdateResult {
  ok: boolean
  conversation?: DesktopConversationSummary
  error?: string
}

export interface DesktopMainAgentPermissionOption {
  optionId: string
  name: string
  kind?: string
}

export interface DesktopMainAgentPermission {
  requestId: string
  title: string
  detail?: string
  options: DesktopMainAgentPermissionOption[]
}

export interface DesktopMainAgentStatus {
  running: boolean
  busy: boolean
  sessionId: string | null
  permission?: DesktopMainAgentPermission | null
}

export interface DesktopUserConfirmationRequest {
  requestId: string
  action: string
  title: string
  summary: string
  details: string[]
  requestedAt?: string
}

export interface DesktopMainAgentEvent {
  type: 'status' | 'update' | 'permission' | 'error' | 'stderr' | string
  running?: boolean
  busy?: boolean
  sessionId?: string | null
  starting?: boolean
  exited?: boolean
  stopped?: boolean
  state?: string
  elapsedSec?: number
  stalledSec?: number
  platformId?: string
  taskId?: string | null
  dispatchId?: string | null
  code?: number | null
  signal?: string | null
  message?: string
  sessionUpdate?: string | null
  text?: string
  content?: unknown
  update?: unknown
  params?: unknown
  autoAllowed?: boolean
  requestId?: string
  optionId?: string | null
  reason?: string
  title?: string
  detail?: string
  options?: DesktopMainAgentPermissionOption[]
}

export interface DesktopTaskRecordInput {
  requestId: string
  workspaceId: string
  title: string
  description?: string
  skills?: string[]
}

export interface DesktopSkillOption {
  name: string
  description: string
}

export interface DesktopRuleEntry {
  id: string
  name: string
  title: string
  scope: string
  scopeLabel: string
  category: string
  relativePath: string
  content: string
  size: number
  updatedAt: string
  sha256: string
}

export interface DesktopSaveRuleResult {
  ok: boolean
  relativePath?: string
  backup?: string
  render?: { ok: boolean; error?: string | null }
  error?: string
}

export interface DesktopProjectArtifact {
  name: string
  relativePath: string
  owner: string
  taskId: string | null
  size: number
  updatedAt: string
}

export interface DesktopProjectArtifactsResult {
  ok: boolean
  artifacts?: DesktopProjectArtifact[]
  error?: string
}

export interface DesktopPlatformRuleEntry extends DesktopRuleEntry {
  platformId: string
  platformName: string
  project: string
}

export interface DesktopSkillEntry {
  id: string
  name: string
  folder: string
  description: string
  content: string
  truncated: boolean
  relativePath: string
  source: string
  size: number
  files: string[]
  updatedAt: string | null
  sha256: string
}

export interface DesktopSkillAssignment {
  at: string
  dispatchId?: string | null
  conversationId?: string | null
  platformId?: string
  target?: string
  skills?: string[]
  request?: string
  response?: string
  durationMs?: number | null
  status?: string
  sessionId?: string | null
  error?: string
}

export interface DesktopKnowledgeResult {
  ok: boolean
  generatedAt?: string
  agentHubHome?: string | null
  rulesRoot?: string | null
  rulesVersion?: string | null
  rules?: DesktopRuleEntry[]
  platformRules?: DesktopPlatformRuleEntry[]
  skillLibrary?: string | null
  skills?: DesktopSkillEntry[]
  skillAssignments?: DesktopSkillAssignment[]
  error?: string
}

export type DesktopQuotaStatus = 'ok' | 'low' | 'empty' | 'unknown' | 'error'
export type DesktopQuotaMode = 'auto' | 'manual' | 'unknown'

export interface DesktopQuotaWindow {
  id: string
  label: string
  usedPercent: number
  remainingPercent: number
  resetsAt: string | null
  durationMins: number | null
}

export interface DesktopPlatformQuota {
  platformId: DesktopPlatformId
  source: string
  sourceLabel?: string
  mode: DesktopQuotaMode
  kind: string
  unit: string
  credits: number | null
  remaining: number | null
  total: number | null
  remainingPercent: number | null
  plan: string | null
  windows: DesktopQuotaWindow[]
  resetsAt: string | null
  note?: string | null
  updatedAt: string | null
  error?: string | null
  stale?: boolean
  status: DesktopQuotaStatus
  statusLabel?: string
  summary: string
  ordinaryUsageAllowed?: boolean | null
  rateLimitReachedType?: string | null
  spendControlReached?: boolean
}

export interface DesktopQuotasResult {
  ok: boolean
  projectRoot?: string
  storePath?: string
  updatedAt?: string
  platforms?: DesktopPlatformQuota[]
  error?: string
}

export interface DesktopQuotaManualInput {
  remaining?: number | string | null
  total?: number | string | null
  unit?: string
  resetsAt?: string | null
  note?: string | null
}

export interface DesktopProjectSessionSummary {
  id: string
  platformId: DesktopPlatformId
  title: string
  createdAt: string | null
  updatedAt: string | null
  cwd: string | null
  messageCount: number
  toolCount: number
  eventCount: number
  preview: string
}

export interface DesktopProjectSessionsResult {
  ok: boolean
  sessions: DesktopProjectSessionSummary[]
  error?: string
}

export interface DesktopProjectSessionHistory {
  ok: boolean
  readOnly?: boolean
  platformId?: DesktopPlatformId
  title?: string
  sessionId?: string
  session?: { id: string; title: string; updatedAt: string | null; eventCount: number }
  messages?: Array<{ id: string; role: 'user' | 'assistant'; text: string; status?: string; truncated?: boolean }>
  totalMessages?: number
  omittedMessages?: number
  sourceTruncated?: boolean
  sourceIncomplete?: boolean
  hasTruncatedMessages?: boolean
  error?: string
}

export interface DesktopPlatformArchivePlatformResult {
  platform: string
  adapter?: string
  total: number
  archived: number
  skipped: number
  failed: number
  skippedReason?: string
  errors: Array<{ sessionId?: string; error: string }>
  ms?: number
}

export interface DesktopPlatformArchiveResult {
  ok: boolean
  error?: string
  home?: string
  userData?: string | null
  startedAt?: string
  finishedAt?: string
  options?: { platforms: string[]; limit: number; force: boolean; dryRun?: boolean; maxEventText?: number }
  platforms?: DesktopPlatformArchivePlatformResult[]
}

export interface DesktopPlatformArchiveMatch {
  platform: string
  sessionId: string
  title: string | null
  updatedAt: string | null
  linkedProject: string | null
  importedAt: string | null
  artifactCount: number
  dir: string | null
  match: string
  snippet: string
}

export interface DesktopPlatformArchiveSearchResult {
  ok: boolean
  error?: string
  home?: string
  query?: string
  platform?: string | null
  project?: string | null
  total?: number
  scanned?: number
  scannedBytes?: number
  truncated?: boolean
  matches?: DesktopPlatformArchiveMatch[]
}

export interface DesktopPlatformArchiveReadResult {
  ok: boolean
  error?: string
  dir?: string
  manifest?: Record<string, unknown>
  transcript?: string
  transcriptTruncated?: boolean
  outputs?: { linkedProject: string | null; artifactsRoot: string | null; count: number; files: string[] }
}

export interface DesktopTaskRecordResult {
  ok: boolean
  taskId?: string
  alreadyRecorded?: boolean
  taskCard?: string
  taskFolder?: string
  error?: string
}

export interface DesktopProjectConfigMutationResult extends DesktopProjectConfigResult {
  connection?: DesktopPlatformConnection
  group?: DesktopPlatformGroup
}

export interface DesktopProjectTaskSection {
  heading: string
  body: string
}

export interface DesktopProjectTaskClosure {
  resolution: 'superseded_by_continuation'
  supersededBy: string
  resolvedBy: string
  chain: string[]
  rawStatus: string
}

export interface DesktopProjectTaskClosureGap {
  rawStatus: string
  supersededBy?: string | null
  chain?: string[]
  reason: string
}

export interface DesktopProjectTask {
  id: string
  project: string
  assignee: string
  status: string
  supersededBy?: string
  closure?: DesktopProjectTaskClosure | null
  unresolvedClosure?: DesktopProjectTaskClosureGap | null
  created: string
  title: string
  updatedAt: string | null
  sections: DesktopProjectTaskSection[]
}

export interface DesktopProjectTasksResult {
  available: boolean
  projectId: string
  projectTitle: string
  projectRoot: string | null
  error: string | null
  scannedAt: string
  tasks: DesktopProjectTask[]
}

export interface DesktopTaskState {
  tasks: DesktopTask[]
  activeTaskId: string | null
}

/** Pane body rectangle in renderer CSS pixels, relative to the viewport. */
export interface DesktopPaneFrame {
  paneId: string
  windowId: string
  x: number
  y: number
  width: number
  height: number
  /** Source window is minimized and its renderer is mirrored in-page. */
  mirrored?: boolean
}

/** Visible canvas rectangle in renderer CSS pixels. Windows are clipped to it. */
export interface DesktopViewportClip {
  /** Full renderer viewport size, for measured CSS-to-native mapping. */
  viewportWidth?: number
  viewportHeight?: number
  x: number
  y: number
  width: number
  height: number
}

export interface DesktopTaskPatch {
  title?: string
  note?: string
  status?: DesktopTaskStatus
  budget?: DesktopTaskBudget
}

export interface DesktopEventInput {
  kind: DesktopTaskEventKind
  text: string
  role?: DesktopPaneRole
  paneId?: string
  platformId?: DesktopPlatformId
  platformName?: string
  tokens?: number
  cost?: number
  currency?: string
}

/**
 * Exposed by the Electron preload as `window.agenthubDesktop`.
 *
 * Mutation methods return the resulting task state so the renderer can update
 * immediately. The same state is also broadcast through onStateChanged when
 * another source changes it.
 */
export interface AgentHubDesktopApi {
  getState(): Promise<DesktopTaskState>
  getWindows(): Promise<OpenWindowInfo[]>
  refreshWindows(): Promise<OpenWindowInfo[]>

  createTask(input: { title: string; note?: string; budget?: DesktopTaskBudget }): Promise<DesktopTaskState>
  updateTask(taskId: string, patch: DesktopTaskPatch): Promise<DesktopTaskState>
  deleteTask(taskId: string): Promise<DesktopTaskState>
  setActiveTask(taskId: string | null): Promise<DesktopTaskState>

  /** Attach a window to an empty slot (main/worker) created by a + card. */
  attachWindow(taskId: string, paneId: string, windowId: string): Promise<DesktopTaskState>
  /** Read-only view of the AgentHub bus project task cards (not the workspace ledger). */
  getProjectTasks(): Promise<DesktopProjectTasksResult>

  /** Canonical AgentHub project library and project-scoped desktop configuration. */
  getProjects(): Promise<DesktopProjectLibraryResult>
  createProject(input: { name: string; description?: string }): Promise<{ ok: boolean; project?: DesktopProjectInfo; error?: string }>
  renameProject(projectId: string, title: string): Promise<{ ok: boolean; project?: DesktopProjectInfo; error?: string }>
  /** Move the project folder to the recycle bin and remove its AgentHub conversations. */
  deleteProject(projectId: string): Promise<{ ok: boolean; projectId?: string; nextProjectId?: string | null; error?: string }>
  setActiveProject(projectId: string): Promise<{ ok: boolean; project?: DesktopProjectInfo; error?: string }>
  recordTask(projectId: string, input: DesktopTaskRecordInput): Promise<DesktopTaskRecordResult>
  listTaskSkills(projectId: string): Promise<{ ok: boolean; skills?: DesktopSkillOption[]; error?: string }>
  getKnowledge(): Promise<DesktopKnowledgeResult>
  saveRule(relativePath: string, content: string, baseSha256?: string): Promise<DesktopSaveRuleResult>
  listProjectArtifacts(limit?: number): Promise<DesktopProjectArtifactsResult>
  getQuotas(options?: { refresh?: boolean; platformIds?: DesktopPlatformId[] }): Promise<DesktopQuotasResult>
  /** Durable MCP/CLI dispatch receipts, versioned work orders and decision gates for the active project. */
  listDispatchLedger(limit?: number): Promise<DesktopDispatchLedgerResult>
  /** Accept or reject the current submitted version of a work order (user decision from the task panel). */
  reviewOrchestrationOrder(orderId: string, decision: 'accept' | 'reject', reason?: string, version?: number): Promise<{ ok: boolean; order?: DesktopWorkOrderRecord; error?: string }>
  /** List the real WorkBuddy/Doubao chats so the user can choose a worker target. */
  listNativeWorkerSessions(platformId: DesktopPlatformId): Promise<DesktopNativeChatListResult>
  /** Bind the selected existing native chat to this AgentHub conversation (user decision). */
  bindNativeWorkerSession(conversationId: string, platformId: DesktopPlatformId, sessionId: string): Promise<{ ok: boolean; binding?: DesktopWorkerSessionBinding; error?: string }>
  /** Record a user-confirmed manual verification of a dispatch result from the task panel. */
  resolveOrchestrationDispatch(dispatchId: string, resolution: 'delivered' | 'not-delivered', reason?: string): Promise<{ ok: boolean; dispatch?: DesktopDispatchRecord; error?: string }>
  /** Record a user-confirmed manual delivery without calling any platform. */
  manualDeliverOrchestration(orderId: string, description: string, artifacts?: string[], version?: number): Promise<{ ok: boolean; order?: DesktopWorkOrderRecord; error?: string }>
  /** Start an explicit human takeover / dispatch freeze for the project, task or work order. */
  freezeOrchestration(reason: string, options?: { taskId?: string; orderId?: string }): Promise<{ ok: boolean; gate?: DesktopDecisionGate; error?: string }>
  /** Resume dispatch after the user explicitly confirms the takeover is over. */
  resumeOrchestration(gateId: string, reason?: string): Promise<{ ok: boolean; gate?: DesktopDecisionGate; error?: string }>
  /** Explicitly authorize one single-run continuation of the next unfinished step; the main Agent still has to revalidate and claim it. */
  grantSingleResume(orderId: string, reason?: string, version?: number): Promise<{ ok: boolean; grant?: DesktopResumeGrant; error?: string }>
  setQuotaMode(platformId: DesktopPlatformId, mode: DesktopQuotaMode, manual?: DesktopQuotaManualInput): Promise<DesktopQuotasResult>
  listProjectSessions(): Promise<DesktopProjectSessionsResult>
  readProjectSession(platformId: DesktopPlatformId, sessionId: string): Promise<DesktopProjectSessionHistory>
  getProjectConfig(projectId: string): Promise<DesktopProjectConfigResult>
  savePlatformConnection(projectId: string, connection: Partial<DesktopPlatformConnection>): Promise<DesktopProjectConfigMutationResult>
  removePlatformConnection(projectId: string, connectionId: string): Promise<DesktopProjectConfigResult>
  savePlatformGroup(projectId: string, group: Partial<DesktopPlatformGroup>): Promise<DesktopProjectConfigMutationResult>
  removePlatformGroup(projectId: string, groupId: string): Promise<DesktopProjectConfigResult>
  setCurrentPlatformGroup(projectId: string, groupId: string): Promise<DesktopProjectConfigResult>

  /** Create an empty worker slot, or the main planner slot when none exists. */
  addSlot(taskId: string, role: DesktopPaneRole): Promise<DesktopTaskState>
  /** Release the window back to the desktop while keeping the slot and its work. */
  detachPane(taskId: string, paneId: string): Promise<DesktopTaskState>
  /** Persist a user-dragged pane container size. */
  resizePane(taskId: string, paneId: string, width: number | null, height: number | null): Promise<DesktopTaskState>
  /** Legacy quick-add used by older renderers; prefers an empty slot of the role. */
  addPane(taskId: string, windowId: string, role?: DesktopPaneRole): Promise<DesktopTaskState>
  removePane(taskId: string, paneId: string): Promise<DesktopTaskState>
  reorderPanes(taskId: string, paneIds: string[]): Promise<DesktopTaskState>

  /** Human intervention / takeover is recorded as a task-level but pane-scoped event. */
  takeOverPane(taskId: string, paneId: string, message?: string): Promise<DesktopTaskState>
  resumePane(taskId: string, paneId: string): Promise<DesktopTaskState>
  /** Append a plan/progress/output/usage event (used by the orchestrator and future APIs). */
  logEvent(taskId: string, event: DesktopEventInput): Promise<DesktopTaskState>

  /** Work orders are the planner's hand-off to a specific pane. */
  createWorkOrder(taskId: string, input: DesktopWorkOrderInput): Promise<DesktopTaskState>
  updateWorkOrder(taskId: string, workOrderId: string, patch: DesktopWorkOrderPatch): Promise<DesktopTaskState>

  /** Copy a hand-off package to the Windows clipboard (for continuing in a new conversation). */
  copyText(text: string): Promise<void>

  /**
   * Reconciles the native windows hosted over the active task's pane bodies.
   * Frames omitted from the list are restored to the desktop.
   * The optional clip is the visible canvas rectangle in CSS pixels.
   */
  syncPanes(frames: DesktopPaneFrame[], clip?: DesktopViewportClip | null): void
  /** Temporarily hide/show hosted windows while dragging or opening a modal. */
  setPanesHidden(hidden: boolean): void

  onStateChanged(listener: (state: DesktopTaskState) => void): () => void
  onWindowsChanged(listener: (windows: OpenWindowInfo[]) => void): () => void
  onError(listener: (message: string) => void): () => void

  /** Durable project conversations: user/main transcript and per-conversation subagent traffic. */
  listConversations(): Promise<DesktopConversationListResult>
  /** Read-only native platform transcript for this conversation; platform remains the source of truth. */
  getConversationNativeHistory(conversationId: string): Promise<DesktopNativeHistoryResult>
  /** Rebuild the local display cache from the authoritative DSH/Codex native transcript, backing up the previous cache first. */
  rebuildConversationCache(conversationId: string): Promise<DesktopConversationCacheRebuildResult>
  createConversation(projectId: string): Promise<DesktopConversationResult>
  readConversation(conversationId: string): Promise<DesktopConversationResult>
  setActiveConversation(conversationId: string | null): Promise<DesktopConversationResult>
  saveConversationMessages(conversationId: string, messages: DesktopConversationMessage[]): Promise<DesktopConversationUpdateResult>
  updateConversation(conversationId: string, patch: { title?: string; archived?: boolean }): Promise<DesktopConversationUpdateResult>
  /** Delete the AgentHub conversation cache and unused attachments; native platform history is untouched. */
  deleteConversation(conversationId: string): Promise<{ ok: boolean; conversationId?: string; error?: string }>
  /** Adjust the sub-agents of an existing conversation without creating a new conversation. */
  updateConversationWorkers(conversationId: string, workerPlatformIds: DesktopPlatformId[]): Promise<DesktopConversationUpdateResult>
  /** Store attachment bytes inside the active project and return their metadata. */
  importConversationAttachments(conversationId: string, files: DesktopAttachmentInput[]): Promise<DesktopAttachmentImportResult>
  getAttachmentPreview(storedName: string): Promise<{ ok: boolean; dataUrl?: string; error?: string }>
  openAttachment(storedName: string): Promise<{ ok: boolean; error?: string }>
  /** Ask the live platform for its real model / effort choices and current values. */
  getConversationModelOptions(conversationId: string): Promise<DesktopConversationModelOptionsResult>
  updateConversationModel(conversationId: string, selection: DesktopConversationModel): Promise<DesktopConversationUpdateResult>
  /** Clear a saved main-model selection (e.g. when it disappeared from the platform catalog). */
  clearConversationModel(conversationId: string): Promise<DesktopConversationUpdateResult>
  /** Clear the saved native main-session binding; platform history is untouched. */
  resetConversationSession(conversationId: string): Promise<DesktopConversationUpdateResult>
  /** Model/effort catalog for one sub-agent platform used by this conversation. */
  getConversationWorkerModelOptions(conversationId: string, platformId: DesktopPlatformId, requestedModel?: string): Promise<DesktopConversationModelOptionsResult>
  /** Default model/effort catalog for a platform in the project's current group. */
  getProjectModelOptions(projectId: string, platformId: DesktopPlatformId, requestedModel?: string): Promise<DesktopConversationModelOptionsResult>
  /** Save the model/effort override applied to this sub-agent platform on dispatch. */
  updateConversationWorkerModel(conversationId: string, platformId: DesktopPlatformId, selection: DesktopConversationModel): Promise<DesktopConversationUpdateResult>
  listConversationEvents(conversationId: string, limit?: number): Promise<{ ok: boolean; events?: DesktopSkillAssignment[]; error?: string }>
  /** Read-only unified worker state (goal + per-platform sessions + native process events) for one conversation. */
  getPlatformWorkerState(conversationId: string): Promise<DesktopPlatformWorkerStateResult>
  /** User-confirmed cancellation of one worker dispatch. The host records cancelSource=user and does not auto-redispatch it. */
  cancelPlatformWorker(conversationId: string, dispatchId: string): Promise<{ ok: boolean; error?: string; result?: unknown }>
  /** Read one host-generated handoff package document for a dispatch. Read-only; the renderer cannot supply a filesystem path. */
  readHandoffDocument(conversationId: string, dispatchId: string, kind: DesktopHandoffDocumentKind): Promise<DesktopHandoffDocumentResult>
  /** Archive existing DSH/Codex/WorkBuddy/Doubao conversations into AGENTHUB_HOME/记忆/平台会话. Read-only for platform sources. */
  archivePlatformSessions(options?: { platforms?: string[]; limit?: number; force?: boolean }): Promise<DesktopPlatformArchiveResult>
  /** Search archived platform sessions; transcript scan is bounded by the host. */
  searchPlatformArchive(options?: { query?: string; platform?: string; project?: string; limit?: number; includeTranscript?: boolean }): Promise<DesktopPlatformArchiveSearchResult>
  /** Read one archived platform session transcript and its linked project artifact list. */
  readPlatformArchive(platformId: string, sessionId: string, options?: { maxChars?: number }): Promise<DesktopPlatformArchiveReadResult>

  /** Main-agent session (DSH ACP or Codex CLI thread) and its enabled subagent MCP tools. */
  startMainAgent(): Promise<{ ok: boolean; running?: boolean; busy?: boolean; sessionId?: string | null; error?: string }>
  resumeMainAgent(sessionId: string): Promise<{ ok: boolean; running?: boolean; busy?: boolean; sessionId?: string | null; error?: string }>
  getMainAgentStatus(): Promise<DesktopMainAgentStatus>
  sendMainAgentMessage(text: string, attachments?: DesktopConversationAttachment[]): Promise<{ ok: boolean; stopReason?: string | null; error?: string }>
  stopMainAgent(): Promise<{ ok: boolean; error?: string }>
  /** Answer a loopback user-confirmation prompt raised by a protected orchestration action. */
  resolveUserConfirmation(requestId: string, approved: boolean): Promise<{ ok: boolean; error?: string }>
  onUserConfirmationRequest(listener: (request: DesktopUserConfirmationRequest) => void): () => void
  /** Answer a DSH tool-permission request shown in the conversation. A null option cancels it. */
  resolveMainAgentPermission(requestId: string, optionId: string | null): Promise<{ ok: boolean; error?: string }>
  onMainAgentEvent(listener: (event: DesktopMainAgentEvent) => void): () => void
  /** Host goal-level alert emitted by the platform loop (no-progress cap, failed completion check, ...). */
  onPlatformLoopAlert(listener: (alert: DesktopPlatformLoopAlert) => void): () => void
}
