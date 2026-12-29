/**
 * Shared domain types and explicit state machines for `@aiwayds/dsh-superagent`.
 *
 * Four entities carry explicit states:
 * - Request (user card submitted from bottom composer)
 * - Router (singleton coordinator session)
 * - Worker (workspace execution pool)
 * - Session (concrete managed worker session)
 * Plus durable QueuedQuestion records for the non-losing ask_user queue.
 */

export type RequestState =
  | 'queued'
  | 'routing'
  | 'clarifying'
  | 'dispatched'
  | 'in_progress'
  | 'attention'
  | 'done'
  | 'failed'
  | 'cancelled'

export type RouterState =
  | 'idle'
  | 'triaging'
  | 'routing'
  | 'reviewing_question'
  | 'summarizing'
  | 'paused'
  | 'error'

export type WorkerState =
  | 'idle'
  | 'active'
  | 'saturated'
  | 'attention'
  | 'paused'
  | 'offline'

export type SessionState =
  | 'queued'
  | 'starting'
  | 'running'
  | 'pending'
  | 'idle'
  | 'done'
  | 'failed'
  | 'aborted'

export type QuestionState =
  | 'queued'
  | 'triaging'
  | 'pending_human'
  | 'answered_human'
  | 'answered_router'
  | 'settled_elsewhere'
  | 'aborted'

export type QuestionCategory =
  | 'security'
  | 'requirement'
  | 'technical'
  | 'already_answered'
  | 'other'

export type QuestionPriority = 0 | 1 | 2 // 0=security(P0), 1=requirement(P1), 2=other(P2)

export type QuestionPolicy = 'human_only' | 'router_triage' | 'router_first'

export type DecisionBackend = 'systemone' | 'small-llm'
export type DecisionSystemOneProvider = 'native' | 'go'

export type DecisionSite =
  | 'intake_triage'
  | 'question_triage'
  | 'session_matcher'
  | 'delivery_gate'

export interface TimelineProgressSnapshot {
  treeTitle?: string
  activeTask?: string
  doneCount: number
  totalCount: number
  blockedCount: number
  updatedAt: number
}

export interface WorktreeInfo {
  path: string
  branch: string
  baseRepo: string
  baseRef?: string
  state: 'active' | 'dirty_retained' | 'cleaned' | 'failed'
  dirtyCount?: number
  unmergedCommits?: number
  cleanedAt?: number
  error?: string
}

export interface CandidateMatchSnapshot {
  sessionId: string
  ticketKey: string
  score: number
  reasons: string[]
}

export interface DisambiguationOption {
  sessionId: string
  ticketKey: string
  title: string
  workspaceName: string
  state: SessionState
}

export interface WorkspaceConfig {
  id: string
  name: string
  cwd: string
  description: string
  tags: string[]
  defaultOrchestrator: boolean
  orchestratorCombo?: string
  maxConcurrency: number
  worktreeIsolation?: boolean
  paused?: boolean
  createdAt: number
  updatedAt: number
}

export interface IntakeTriageHint {
  targetWorkspaceId?: string
  action?: 'new' | 'continue' | 'clarify' | 'wayfinder'
  useOrchestrator?: boolean
  confidence?: number
  margin?: number
  backend?: DecisionBackend
  model?: string
  latencyMs?: number
}

export interface UserRequestCard {
  id: string
  text: string
  requestedWorkspaceId?: string
  forceOrchestrator?: boolean
  mode: 'fast' | 'wayfinder'
  state: RequestState
  createdAt: number
  updatedAt: number
  completedAt?: number
  triage?: IntakeTriageHint
  routerNote?: string
  routerReply?: string
  attachedSessionId?: string
  attachedToRequestId?: string
  explicitTicketKey?: string
  candidateMatches?: CandidateMatchSnapshot[]
  disambiguationOptions?: DisambiguationOption[]
  dispatchIds: string[]
  error?: string
}

export interface DispatchRecord {
  id: string
  requestId: string
  workspaceId: string
  sessionId: string
  mode: 'new' | 'continue'
  mandate: string
  useOrchestrator: boolean
  modelLabel: string
  createdAt: number
}

export interface ManagedSession {
  id: string
  ticketKey: string
  workspaceId: string
  requestId?: string
  dispatchId?: string
  title: string
  goal?: string
  entities?: string[]
  touchedFiles?: string[]
  timeline?: TimelineProgressSnapshot
  worktree?: WorktreeInfo
  state: SessionState
  /** Sub-stage label read from dsh-orchestrator projection or turn events. */
  phase?: string
  /** Whether dsh-orchestrator virtual model was selected on this session. */
  orchestratorEnabled: boolean
  modelLabel?: string
  currentTool?: string
  lastSummary?: string
  turns: number
  inputTokens: number
  outputTokens: number
  error?: string
  pendingQuestionCount: number
  holdsSlot: boolean
  pendingPrompt?: string
  createdAt: number
  startedAt?: number
  updatedAt: number
  endedAt?: number
}

export interface QuestionOptionSnapshot {
  label: string
  description?: string
}

export interface QuestionItemSnapshot {
  id: string
  question: string
  detail?: string
  header?: string
  options?: QuestionOptionSnapshot[]
  multiSelect?: boolean
  intentKind?: string
  approveLabel?: string
  rejectLabel?: string
}

export interface QuestionAnswerItem {
  id: string
  selected: string[]
  custom?: string
}

export interface QuestionAnswerPayload {
  answers: QuestionAnswerItem[]
}

export interface QuestionTriageInfo {
  category: QuestionCategory
  riskLevel: number
  canRouterAnswer?: boolean
  notifyIm?: boolean
  confidence?: number
  margin?: number
  backend?: DecisionBackend
  model?: string
  latencyMs?: number
  recommendedOption?: string
  routerReason?: string
}

export interface QueuedQuestion {
  id: string
  sessionId: string
  workspaceId: string
  requestId?: string
  callId: string
  items: QuestionItemSnapshot[]
  category: QuestionCategory
  priority: QuestionPriority
  state: QuestionState
  /** True when the question carries an approval / plan-review intent or security signal. */
  hardHumanGate: boolean
  /** True after a restart when the host call returned pending/continued. */
  continued?: boolean
  triage?: QuestionTriageInfo
  answer?: QuestionAnswerPayload
  answeredBy?: 'dashboard' | 'native' | 'feishu' | 'router' | 'other_surface'
  overridden?: boolean
  createdAt: number
  triagedAt?: number
  answeredAt?: number
  waitMs?: number
}

export interface RouterInboxItem {
  id: string
  kind: 'transform' | 'update' | 'reply' | 'question_auto' | 'question_escalated' | 'worker_done' | 'worker_failed' | 'clarify'
  title: string
  body: string
  requestId?: string
  workspaceId?: string
  sessionId?: string
  questionId?: string
  createdAt: number
  read?: boolean
}

export interface RuntimeMeta {
  routerSessionId?: string
  routerState: RouterState
  routerError?: string
  routerTurns?: number
  routerTokens?: number
  routerRotations?: number
  paused: boolean
  lastTickAt?: number
}

export interface SuperAgentSettings {
  stateDir: string
  maxConcurrentWorkers: number
  defaultWorkerOrchestrator: boolean
  defaultOrchestratorCombo: string
  defaultWorktreeIsolation: boolean
  routerProvider: string
  routerModel: string
  routerEffort: string
  routerRotateTurns: number
  routerRotateTokens: number
  workerProvider: string
  workerModel: string
  workerEffort: string
  questionPolicy: QuestionPolicy
  routerTriageTimeoutMs: number
  decisionEnabled: boolean
  decisionBackend: DecisionBackend
  decisionSystemOneProvider: DecisionSystemOneProvider
  decisionModel: string
  decisionEffort: string
  decisionTimeoutMs: number
  decisionSiteIntakeTriage: boolean
  decisionSiteQuestionTriage: boolean
  decisionSiteSessionMatcher: boolean
  decisionSiteDeliveryGate: boolean
  decisionConfidenceThreshold: number
  decisionMarginThreshold: number
  telemetryEnabled: boolean
  telemetryRetentionDays: number
}

export interface SuperAgentStateData {
  version: 1
  nextTicketSeq?: number
  workspaces: WorkspaceConfig[]
  requests: UserRequestCard[]
  dispatches: DispatchRecord[]
  sessions: ManagedSession[]
  questions: QueuedQuestion[]
  routerInbox: RouterInboxItem[]
  runtime: RuntimeMeta
}

export interface WorkerSnapshot extends WorkspaceConfig {
  state: WorkerState
  activeSessions: number
  pendingQuestions: number
  totalSessions: number
  doneSessions: number
  failedSessions: number
}

export interface OrchestratorComboOption {
  id: string
  name: string
}

export interface LlmReasoningEffortOption {
  id: string
  name: string
}

export interface LlmCatalogModel {
  id: string
  name: string
  efforts?: LlmReasoningEffortOption[]
  defaultEffort?: string
}

export interface LlmCatalogProvider {
  id: string
  name: string
  models: LlmCatalogModel[]
}

export interface DashboardSnapshot {
  now: number
  runtime: RuntimeMeta
  activeSlots: number
  maxSlots: number
  pendingQuestionsTotal: number
  workspaces: WorkerSnapshot[]
  requests: UserRequestCard[]
  dispatches: DispatchRecord[]
  sessions: ManagedSession[]
  questions: QueuedQuestion[]
  routerInbox: RouterInboxItem[]
  settings: Omit<SuperAgentSettings, 'stateDir'> & { stateDir: string }
  decisionHealth: {
    enabled: boolean
    backend: DecisionBackend
    model: string
    calls: number
    failures: number
    avgLatencyMs: number
  }
  dshWorkspaces?: Array<{ id: string; title: string; cwd: string }>
  orchestratorCombos?: OrchestratorComboOption[]
  orchestratorAvailable?: boolean
  llmCatalog?: LlmCatalogProvider[]
}

export interface TelemetryEvent {
  ts: number
  event: string
  traceId?: string
  requestId?: string
  dispatchId?: string
  workerId?: string
  sessionId?: string
  questionId?: string
  data?: Record<string, unknown>
}

export interface WorkspaceMetricsRow {
  workspaceId: string
  name: string
  sessionsTotal: number
  sessionsDone: number
  sessionsFailed: number
  questionsRaised: number
  avgDurationMs: number
  avgWaitHumanMs: number
}

export interface MetricsReport {
  windowDays: number
  generatedAt: number
  totalEvents: number
  attention: {
    questionsRaised: number
    answeredHuman: number
    answeredRouter: number
    settledElsewhere: number
    overriddenCount: number
    interceptRate: number
    overrideRate: number
    avgHumanWaitMs: number
    p95HumanWaitMs: number
    questionsPerRequest: number
    byCategory: Record<string, number>
  }
  execution: {
    requestsCreated: number
    requestsCompleted: number
    sessionsStarted: number
    sessionsDone: number
    sessionsFailed: number
    completionRate: number
    avgEndToEndMs: number
    toolErrors: number
    compactions: number
    slotReleasesForPending: number
  }
  decision: {
    calls: number
    ok: number
    failed: number
    failOpenRate: number
    avgLatencyMs: number
    p50LatencyMs: number
    p95LatencyMs: number
    bySite: Record<string, { calls: number; ok: number; failed: number; avgLatencyMs: number }>
  }
  byWorkspace: WorkspaceMetricsRow[]
}
