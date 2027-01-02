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

export type DecisionBackend = 'systemone' | 'small-llm' | 'openai'
export type DecisionProviderId = 'opencode-go' | 'typesafe' | 'openrouter' | 'custom'
export type DecisionProtocol = 'systemone' | 'openai'
export type DecisionKeySource = 'saved' | 'env' | 'credential' | 'keychain' | 'none'
export type DecisionSystemOneProvider = 'native' | 'go'

export type DecisionSite =
  | 'intake_triage'
  | 'question_triage'
  | 'session_matcher'
  | 'delivery_gate'

export type GitLabAuthMode = 'token' | 'glab'
export type SourceProvider = 'github' | 'gitlab'
export type GitHubAuthorRole = 'self' | 'external'
export type GitHubTriggerKind = 'issue_created' | 'issue_comment' | 'pr_created' | 'pr_comment'
export type IntakePolicy = 'external_triage' | 'self_fix' | 'self_pr_review'
export type IssuePolicy = 'auto' | 'force_new' | 'issue_only'
export type ExecutionTargetMode = 'worktree' | 'new-project' | 'scratch' | 'local'
export type NotifyScope = 'attention_only' | 'with_done' | 'mute'

export interface GitLabRepoMonitor {
  provider?: 'gitlab'
  repo: string
  localPath: string
  branch: string
  enabled: boolean
  status: 'healthy' | 'warn' | 'error'
  statusNote?: string
  lastPollAt?: number
  cursorIso?: string
  arrived24h: number
  filtered24h: number
  labelOverride?: string
  aliases: string[]
}

export interface GitHubRepoMonitor {
  provider?: 'github'
  repo: string
  localPath: string
  branch: string
  enabled: boolean
  status: 'healthy' | 'warn' | 'error'
  statusNote?: string
  lastPollAt?: number
  cursorIso?: string
  arrived24h: number
  filtered24h: number
  labelOverride?: string
  aliases: string[]
}

export interface SourceConnectionStatus {
  ok: boolean
  host: string
  testedAt: number
  username?: string
  error?: string
}

export interface GitLabFilteredItem {
  id: string
  repo: string
  title: string
  reason: string
  createdAt: number
}

export interface GitLabIssueLink {
  repo: string
  iid: number
  title: string
  url: string
  provider?: SourceProvider
  kind?: 'issue' | 'pr'
  author?: string
  authorRole?: GitHubAuthorRole
}

export interface LinkedPrRecord {
  provider: SourceProvider
  repo: string
  number: number
  url: string
  title?: string
  author?: string
  authorRole?: GitHubAuthorRole
  managedBySuperAgent?: boolean
}

export interface SourceTriggerMeta {
  provider: SourceProvider
  kind: GitHubTriggerKind
  repo: string
  number: number
  title: string
  url: string
  isPr: boolean
  author: string
  authorRole: GitHubAuthorRole
  linkedIssueNumbers?: number[]
  trackIdHint?: string
  ticketKeyHint?: string
  headBranch?: string
  intakePolicy: IntakePolicy
  authorRoleLabel?: TrustAuthorRole
  trustedHumanInstruction?: boolean
  allowedAccount?: boolean
}

export interface GitLabDeliverableMr {
  iid: string
  title: string
  status: 'Draft' | 'Open' | 'Merged' | 'Closed'
  commits: number
  url?: string
}

export type TaskArtifactKind = 'pr' | 'mr' | 'release'

export type TaskArtifactStatus = 'Open' | 'Draft' | 'Merged' | 'Closed' | 'Released' | 'Unknown'

export interface TaskArtifact {
  key: string
  provider: SourceProvider
  kind: TaskArtifactKind
  repo: string
  host: string
  number?: number
  tag?: string
  label: string
  url: string
  status: TaskArtifactStatus
  title?: string
}

export type ProofVerdict = 'pass' | 'attention' | 'missing' | 'fail'

export interface ProofArtifactRef {
  name: string
  path: string
  kind: 'report' | 'log' | 'image' | 'other'
  sizeBytes: number
}

export interface ProofReportSummary {
  dir: string
  reportPath: string
  taskName: string
  gate?: string
  result?: string
  profile?: string
  changeRef?: string
  assertionsTotal?: number
  assertionsPassed?: number
  assertionsFailed?: number
  assertionsPendingUser?: number
  artifacts: ProofArtifactRef[]
  updatedAt: number
}

export interface SessionAcceptanceReport {
  verdict: ProofVerdict
  verdictLabel: string
  verdictReason: string
  reportFile?: string
  hasCodeChanges?: boolean
  proof?: ProofReportSummary
  evaluatedAt: number
}

export interface IssueQaTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  model?: string
  kind?: 'qa' | 'dispatch' | 'result' | 'clarify'
  dispatchedRepos?: string[]
  dispatchedRequestId?: string
  createdAt: number
}

export interface LocalTrackRecord {
  id: string
  ticketId?: string
  title: string
  requirement: string
  mode: 'single' | 'cross-repo' | 'new-project' | 'scratch' | 'local'
  trackDir: string
  trackFile: string
  repos: string[]
  sessionIds: string[]
  primarySessionId?: string
  issues: GitLabIssueLink[]
  linkedPrs?: LinkedPrRecord[]
  intakePolicy?: IntakePolicy
  followUps?: Array<{ id: string; text: string; createdAt: number }>
  pendingFollowUpReport?: boolean
  state: 'active' | 'done' | 'failed'
  summaryFile?: string
  summaryUpdatedAt?: number
  summaryModel?: string
  summaryVerdict?: ProofVerdict
  summaryGenerating?: boolean
  /** Snapshot-computed PR/MR/Release tags; never persisted on the track record. */
  artifacts?: TaskArtifact[]
  createdAt: number
  updatedAt: number
}

export type TicketKindHint = 'inquiry' | 'execution' | 'ops'
export type TicketStatus = 'open' | 'ended'
export type TicketStage = 'ask_user' | 'blocked-failed' | 'review' | 'queued' | 'idle' | 'working'
export type TicketThreadMode = 'own' | 'incoming' | 'context'
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
export type TrustAuthorRole = 'self_user' | 'whitelisted_bot' | 'untrusted' | 'system'

/** A remote Issue/PR timeline; never a local Ticket by itself. */
export interface RemoteThreadRef {
  provider: SourceProvider
  host: string
  repo: string
  number: number
  kind: 'issue' | 'pr'
}

/** Address a reply can be written to (usually the origin Thread). */
export type ChannelAddress = RemoteThreadRef

export interface TicketRepoScope {
  provider: SourceProvider
  host: string
  repo: string
}

export interface TicketThread {
  ref: RemoteThreadRef
  mode: TicketThreadMode
  addedAt: number
  addedBy?: string
}

export interface TicketPrRecord {
  provider: SourceProvider
  host: string
  repo: string
  number: number
  url: string
  branch: string
  headRepo?: string
  headSha?: string
  title?: string
  author?: string
  state: 'open' | 'merged' | 'closed'
  draft?: boolean
  mergeable?: boolean
  claimedAt: number
  mergedAt?: number
  closedAt?: number
  ciState?: 'success' | 'failure' | 'pending' | 'unknown'
}

export interface TicketRelatedRef {
  provider: SourceProvider
  host: string
  repo: string
  number: number
  kind: 'issue' | 'pr'
  url?: string
  title?: string
  reason?: string
}

export interface TicketAssignmentReport {
  state: ReportState
  summary: string
  at: number
  sessionId?: string
  evidence?: string
  /** Head sha of each own PR at the moment the evidence was reported (key: lowercase `repo#number`). */
  evidenceHeadShas?: Record<string, string>
}

export interface TicketAssignment {
  id: string
  sessionId?: string
  role?: 'lead' | 'worker'
  repo?: string
  title?: string
  parentSessionId?: string
  startedAt: number
  endedAt?: number
  reason?: string
  report?: TicketAssignmentReport
}

export interface TicketOrigin {
  requestId: string
  provider: 'chat' | SourceProvider
  thread?: RemoteThreadRef
  channel?: ChannelAddress
  author?: string
  authorRole?: TrustAuthorRole
  trustedHumanInstruction?: boolean
}

export interface TicketErrorInfo {
  source: 'router' | 'worker'
  code?: string
  message: string
  at: number
  sessionId?: string
  retryable?: boolean
}

export interface TicketEnd {
  at: number
  by: 'user' | 'system'
  outcome: 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped' | 'failed'
  reason?: string
}

export interface MergeAuthorization {
  id: string
  grantedBy: string
  grantedAt: number
  quote: string
  scope: 'merge' | 'merge_and_release'
  /** true when the user authorized release only: never merge an open PR, only release merged targets. */
  releaseOnly?: boolean
  /** Targets snapshotted at grant time. Absent/empty means the grant covers nothing (never unbounded). */
  targetPrs?: Array<{ repo: string; number: number }>
  consumedPrs?: Array<{ repo: string; number: number }>
  /** Head sha per target captured at grant time (key: lowercase `repo#number`); merge refuses on drift. */
  authorizedHeadShas?: Record<string, string>
  /** Release progress per merged target (key: lowercase `repo#number`); enables idempotent compensation. */
  releaseProgress?: Record<string, { tag?: string; status: 'pending' | 'released' | 'blocked' | 'failed'; url?: string; reason?: string; updatedAt: number }>
}

export interface TicketInputRecord {
  id: string
  triggerId?: string
  text: string
  at: number
  authorRole: TrustAuthorRole
  trustedHumanInstruction: boolean
  context?: boolean
  deliveredTo?: string
}

export interface TicketRecord {
  id: string
  legacyTrackIds?: string[]
  /** Set by the one-shot legacy Track/Session migration; never set for new Tickets. */
  legacyMigrated?: boolean
  title: string
  requirement: string
  kindHint?: TicketKindHint
  repos: string[]
  repoScopes?: TicketRepoScope[]
  writeAccess: boolean
  writeAccessHistory?: Array<{ at: number; by: string; reason: string }>
  origin: TicketOrigin
  threads: TicketThread[]
  ownPrs: TicketPrRecord[]
  relatedRefs: TicketRelatedRef[]
  assignments: TicketAssignment[]
  status: TicketStatus
  ended?: TicketEnd
  mergeAuthorization?: MergeAuthorization
  remoteIssue?: TicketRelatedRef
  remoteStatusCommentId?: string
  /** Per-thread status card comment IDs keyed by `threadKey(ref)` for Issue ↔ PR sync. */
  remoteStatusCommentIds?: Record<string, string>
  remoteAskComments?: Record<string, { commentId: string; state: 'open' | 'answered'; updatedAt: number; answeredBy?: string }>
  /** Per-thread ask comment IDs: `askId -> threadKey(ref) -> commentId`. */
  remoteAskThreadCommentIds?: Record<string, Record<string, string>>
  consumedCommentIds?: string[]
  inputs?: TicketInputRecord[]
  lastReport?: TicketAssignmentReport
  lastError?: TicketErrorInfo
  queueReason?: string
  remoteSource?: boolean
  mode?: 'single' | 'cross-repo' | 'new-project' | 'scratch' | 'local'
  trackDir?: string
  trackFile?: string
  ticketFile?: string
  createdAt: number
  updatedAt: number
}

export interface RemoteQueueState {
  queue: string[]
  running: string[]
  starts: number[]
  drainedAt?: number
  rateLimitNotifiedAt?: number
}

export interface OutboundMessage {
  id: string
  op: 'createComment' | 'updateComment' | 'createIssue' | 'closeIssue' | 'addLabels'
  provider: SourceProvider
  host: string
  repo: string
  number?: number
  kind?: 'issue' | 'pr'
  targetCommentId?: string
  bodyMarkerKey?: string
  text: string
  title?: string
  labels?: string[]
  ticketId?: string
  coalesceKey?: string
  attempts: number
  nextAttemptAt: number
  state: 'pending' | 'sent' | 'dropped'
  lastError?: string
  createdAt: number
  updatedAt: number
}

export interface TrustEvaluation {
  allowedAccount: boolean
  allowedLabelOrSubscribed: boolean
  trustedHumanInstruction: boolean
  canWrite: boolean
  canCommentPublicly: boolean
  authorRole: TrustAuthorRole
  reason?: string
}

export type RequestDisposition =
  | 'pending'
  | 'routing'
  | 'ticket'
  | 'attached'
  | 'ignored'
  | 'filtered'
  | 'duplicate'
  | 'fanned_out'
  | 'failed'
  | 'stopped'

export type RequestRoutingStatus = 'queued' | 'routing' | 'dispatched' | 'attached' | 'ignored' | 'failed'

export interface EvalRecord {
  id: string
  decision: 'accept' | 'attach' | 'ignore' | 'stop' | 'pending'
  rule: string
  reason: string
  requestId?: string
  sessionId?: string
  trackId?: string
  issueRef?: string
  createdAt: number
}

export interface CompletionNotice {
  id: string
  ticketKey: string
  sessionId?: string
  trackId?: string
  issueRef?: string
  repo: string
  summary: string
  read?: boolean
  createdAt: number
}

export type PromptImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'

/** Browser-submitted image before host attachment admission. */
export interface RawPromptImage {
  mediaType: PromptImageMediaType
  data: string
  name?: string
}

/** Durable host attachment reference stored on requests and queued prompts. */
export interface PromptImageRef {
  attachmentId: string
  mediaType: PromptImageMediaType
  bytes: number
  width: number
  height: number
  name?: string
  originalDimensions?: {
    width: number
    height: number
  }
}

/** Confirmed completed work shown in the compact Overview "最近完成" panel. */
export interface RecentCompletedItem {
  id: string
  key: string
  title: string
  summary: string
  repo: string
  ticketKey: string
  sessionId?: string
  trackId?: string
  issueRef?: string
  issueRefs?: string[]
  completedAt: number
}

export interface GlabStatus {
  installed: boolean
  version?: string
  path?: string
  authenticated?: boolean
  authHost?: string
  authMessage?: string
}

export type SubagentSnapshotState =
  | 'starting'
  | 'running'
  | 'ask'
  | 'done'
  | 'error'
  | 'aborted'

export type SubagentSnapshotMode =
  | 'one-shot'
  | 'continuable'
  | 'external'
  | 'unknown'

export interface SubagentSnapshot {
  id: string
  runId?: string
  parentSessionId: string
  provider: string
  mode: SubagentSnapshotMode
  name?: string
  label?: string
  local: boolean
  state: SubagentSnapshotState
  stopReason?: string
  currentTool?: string
  turns?: number
  toolCalls?: number
  startedAt: number
  endedAt?: number
  updatedAt: number
  summary?: string
}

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

export interface TrackedWorktreeRecord {
  id: string
  path: string
  branch: string
  baseRepo: string
  baseRef?: string
  sessionId?: string
  ticketKey?: string
  trackId?: string
  workspaceId?: string
  state: 'active' | 'dirty_retained' | 'cleaned' | 'failed'
  dirtyCount?: number
  unmergedCommits?: number
  createdAt: number
  lastUsedAt: number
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
  targetSpec?: string
  targetRepos?: string[]
  issuePolicy?: IssuePolicy
  projectSlug?: string
  issueTitle?: string
  issueLabels?: string[]
  sourceTrigger?: SourceTriggerMeta
  repoClarifyCandidates?: string[]
  trackId?: string
  issueRefs?: string[]
  candidateMatches?: CandidateMatchSnapshot[]
  disambiguationOptions?: DisambiguationOption[]
  dispatchIds: string[]
  attachments?: PromptImageRef[]
  requestedSkills?: string[]
  error?: string
  errorCode?: string
  errorAt?: number
  routerSessionId?: string
  contextTicketId?: string
  targetTicketId?: string
  ticketId?: string
  disposition?: RequestDisposition
  dispositionReason?: string
  filteredReason?: string
  routingStatus?: RequestRoutingStatus
  routingAttempts?: number
  routingBatchId?: string
  routeForceNew?: boolean
  handbacks?: Array<{ ticketId: string; reason: string; at: number }>
  authorRole?: TrustAuthorRole
  trustedHumanInstruction?: boolean
  consumedCommentIds?: string[]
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
  targetMode?: ExecutionTargetMode
  trackId?: string
  issue?: GitLabIssueLink
  intakePolicy?: IntakePolicy
  deliverables?: { mrs: GitLabDeliverableMr[]; commitCount: number }
  /** Persisted raw PR/MR/Release URLs extracted from assistant/tool events (max 30). */
  artifactUrls?: string[]
  /** Snapshot-computed PR/MR/Release tags; never persisted on the session record. */
  artifacts?: TaskArtifact[]
  /** Snapshot-computed Subagent nodes; never persisted on the session record. */
  subagents?: SubagentSnapshot[]
  awaitingReview?: boolean
  state: SessionState
  /** Sub-stage label read from dsh-orchestrator projection or turn events. */
  phase?: string
  /** Whether dsh-orchestrator virtual model was selected on this session. */
  orchestratorEnabled: boolean
  modelLabel?: string
  currentTool?: string
  lastSummary?: string
  reportFile?: string
  acceptance?: SessionAcceptanceReport
  turns: number
  toolCalls?: number
  inputTokens: number
  outputTokens: number
  error?: string
  errorCode?: string
  errorAt?: number
  pendingQuestionCount: number
  holdsSlot: boolean
  pendingPrompt?: string
  pendingImages?: PromptImageRef[]
  haltedForResume?: boolean
  createdAt: number
  startedAt?: number
  updatedAt: number
  endedAt?: number
  /** Timestamp when the user confirmed/finished this session as done (distinct from turn-end `endedAt`). */
  confirmedAt?: number
  ticketId?: string
  ticketRole?: 'lead' | 'worker'
  parentSessionId?: string
  targetRepo?: string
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
  routerErrorCode?: string
  routerErrorAt?: number
  routerTurns?: number
  routerTokens?: number
  routerRotations?: number
  paused: boolean
  haltedAt?: number
  lastTickAt?: number
}

export interface SuperAgentSettings {
  stateDir: string
  maxConcurrentWorkers: number
  defaultWorkerOrchestrator: boolean
  defaultOrchestratorCombo: string
  defaultWorktreeIsolation: boolean
  worktreeRoot: string
  worktreeRetentionDays: number
  worktreeMaxCount: number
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
  decisionProvider: DecisionProviderId
  decisionBaseUrl: string
  decisionProtocol: DecisionProtocol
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
  gitlabEnabled: boolean
  gitlabHost: string
  gitlabAuthMode: GitLabAuthMode
  gitlabUsername: string
  gitlabAllowInsecureTls: boolean
  gitlabPollIntervalSec: number
  gitlabPollConcurrency: number
  gitlabWatchIssueCreate: boolean
  gitlabWatchIssueComment: boolean
  gitlabRequireLabelOrMention: boolean
  gitlabIssueLabels: string
  gitlabTrustedLabels: string
  gitlabGroupScope: string
  githubEnabled: boolean
  githubHost: string
  githubUsername: string
  githubScope: string
  githubAllowInsecureTls: boolean
  githubPollIntervalSec: number
  githubPollConcurrency: number
  githubWatchIssueCreate: boolean
  githubWatchIssueComment: boolean
  githubWatchPrCreate: boolean
  githubRequireLabelOrMention: boolean
  githubIssueLabels: string
  githubTrustedLabels: string
  githubPrLabel: string
  newProjectRoot: string
  scratchRoot: string
  tracksDir: string
  scratchRetentionDays: number
  prepareCommand: string
  notifyScope: NotifyScope
  notifyDesktop: boolean
  notifyGitlabComment: boolean
  notifyGitHubComment: boolean
  notifyFeishuPush: boolean
  maxConcurrentRemoteTickets: number
  maxRemoteIntakeQueue: number
  maxRemoteTicketStartsPerHour: number
  maxConcurrentSessionsPerTicket: number
  maxQueuedSessionsPerTicket: number
  githubAllowedAccounts: string[]
  gitlabAllowedAccounts: string[]
  routerContextAwareAttach: boolean
  syncLocalTicketsToRemoteIssue: boolean
  syncDecisionRequestsToRemote: boolean
  autoCloseRemoteIssueOnComplete: boolean
}

export interface SuperAgentStateData {
  version: 1
  nextTicketSeq?: number
  nextTrackSeq?: number
  workspaces: WorkspaceConfig[]
  requests: UserRequestCard[]
  dispatches: DispatchRecord[]
  sessions: ManagedSession[]
  questions: QueuedQuestion[]
  routerInbox: RouterInboxItem[]
  gitlabRepos: GitLabRepoMonitor[]
  gitlabFiltered: GitLabFilteredItem[]
  githubRepos: GitHubRepoMonitor[]
  githubFiltered: GitLabFilteredItem[]
  gitlabSeenNoteIds: string[]
  tracks: LocalTrackRecord[]
  worktrees: TrackedWorktreeRecord[]
  evals: EvalRecord[]
  completions: CompletionNotice[]
  runtime: RuntimeMeta
  tickets: Array<TicketRecord & { stage?: TicketStage; activeSessionId?: string; activeSessionState?: SessionState; leadSessionId?: string; activeSessionCount?: number; queuedSessionCount?: number; artifacts?: TaskArtifact[] }>
  outbox: OutboundMessage[]
  remoteQueue: RemoteQueueState
  schemaVersion?: number
  ticketModelMigratedAt?: number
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
  gitlabRepos: GitLabRepoMonitor[]
  gitlabFiltered: GitLabFilteredItem[]
  githubRepos: GitHubRepoMonitor[]
  githubFiltered: GitLabFilteredItem[]
  tracks: LocalTrackRecord[]
  worktrees: TrackedWorktreeRecord[]
  evals: EvalRecord[]
  completions: CompletionNotice[]
  recentCompleted: RecentCompletedItem[]
  gitlabTokenConfigured: boolean
  gitlabTokenMask: string
  githubTokenConfigured: boolean
  githubTokenMask: string
  githubConnection?: SourceConnectionStatus
  gitlabConnection?: SourceConnectionStatus
  decisionKeyStatus: Record<DecisionProviderId, { configured: boolean; mask: string; source: DecisionKeySource }>
  glabStatus?: GlabStatus
  settings: Omit<SuperAgentSettings, 'stateDir'> & { stateDir: string }
  decisionHealth: {
    enabled: boolean
    backend: DecisionBackend
    provider: DecisionProviderId
    model: string
    calls: number
    failures: number
    avgLatencyMs: number
  }
  dshWorkspaces?: Array<{ id: string; title: string; cwd: string }>
  orchestratorCombos?: OrchestratorComboOption[]
  orchestratorAvailable?: boolean
  llmCatalog?: LlmCatalogProvider[]
  tickets: Array<TicketRecord & { stage?: TicketStage; activeSessionId?: string; activeSessionState?: SessionState; leadSessionId?: string; activeSessionCount?: number; queuedSessionCount?: number; artifacts?: TaskArtifact[] }>
  outbox: OutboundMessage[]
  remoteQueue: RemoteQueueState
  pendingRouting: UserRequestCard[]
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
