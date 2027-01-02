/**
 * `@aiwayds/dsh-superagent` — Host plugin entry.
 *
 * Mounts the SuperAgentRuntime singleton, durable ask_user queue, optional
 * dual-backend Decision layer, NDJSON telemetry collector, and `/api/superagent/*`
 * exact RPC routes for the Desktop Dashboard.
 */

import type { Context } from '@deepseek-ai/cordis'
import { Config } from './config.ts'
import { DEFAULT_SETTINGS } from './config.ts'
import { registerPanelRpc } from './panel-rpc.ts'
import { SuperAgentRuntime } from './runtime.ts'
import type { SuperAgentSettings } from './types.ts'

export const name = 'dsh-superagent'
export const inject = [] as const
export {
  Config,
  DEFAULT_SETTINGS,
  settingsFilePath,
  readPersistedSettings,
  writePersistedSettings,
  DECISION_PROVIDER_IDS,
  DECISION_PROVIDER_PRESETS,
  isDecisionProviderId,
  decisionKeysFilePath,
  readDecisionKeys,
  writeDecisionKey,
} from './config.ts'
export type * from './types.ts'
export {
  STATUS_CARD_MARKER,
  askMarker,
  buildAskComment,
  buildConsumedAskText,
  buildStatusCard,
  deriveTicketStage,
  deterministicRequestId,
  evaluateTrust,
  hasOwnMessageMarker,
  initialWriteAccess,
  isLoopbackOrTestHost,
  latestReportOf,
  msgMarker,
  normalizeAccountList,
  normalizeHostKey,
  normalizeLabelList,
  normalizeTicketId,
  parseAskMarker,
  parseLegacyTrackMarker,
  parseMessageMarker,
  parseTicketAnchorFromBranch,
  parseTicketIdFromBody,
  stageLabel,
  threadKey,
  ticketDecisionPending,
  ticketMarker,
} from './tickets.ts'
export { migrateStateToTicketModel } from './migration.ts'
export { claimPull, applyPullClaim } from './claim-pull.ts'
export type { PullSnapshot, ClaimOptions, ClaimResult, ClaimCode } from './claim-pull.ts'
export { checkWorkerCommand, checkWorkerCommandWithAccess, isCommandBlocked, COMMAND_GUARD_MESSAGE } from './command-guard.ts'
export { RemoteTicketQueue } from './remote-queue.ts'
export type { RemoteQueueOptions, EnqueueCode } from './remote-queue.ts'
export { evaluateMerge, consumeMergeAuthorization, grantMergeAuthorization, authorizationCovers, parseMergeAuthorizationIntent, nextPatchVersion } from './merge-release.ts'
export type { MergeDecision, MergeCheckInput, AuthorizationIntent } from './merge-release.ts'
export { Outbox } from './outbox.ts'
export type { OutboxTransport, OutboxOptions, OutboxInput, OutboundTarget } from './outbox.ts'
export { RouterPump, sourceThreadKey } from './router-pump.ts'
export type { RouterPumpOptions, RouterPumpStep } from './router-pump.ts'
export type { MigrationOptions, MigrationReport, MigrationResult } from './migration.ts'
export { SuperAgentRuntime, formatOrchestratorPhase, cleanRouterReason } from './runtime.ts'
export { SuperAgentStore, createEmptyState, deriveRequestState, deriveWorkerState, isSessionAwaitingReview, sortQuestions, detectHardHumanGate } from './store.ts'
export { buildRecentCompleted, completionDedupeKey } from './recent.ts'
export { admitPromptImages, buildPromptContent } from './images.ts'
export { TelemetryCollector, redactText } from './telemetry.ts'
export { DecisionClient, extractConfidenceAndMargin, resolveDecisionCallConfig, normalizeOpenAiAnswers } from './decision.ts'
export { QuestionQueue } from './question-queue.ts'
export {
  SubagentTracker,
  MAX_SUBAGENTS_PER_SESSION,
  SUBAGENT_DONE_TTL_MS,
  mapSubagentStopReason,
  extractSubagentSummary,
  sortSubagentSnapshots,
} from './subagents.ts'
export type { SubagentStartPayload, SubagentEndPayload, SubagentCatalogMeta, SubagentTimingHint } from './subagents.ts'
export { extractExplicitTicketKey, extractEntities, extractTouchedPath, extractRemoteIssuePrRefs, rankSessionCandidates } from './matcher.ts'
export { isGitRepo, createTicketWorktree, inspectWorktree, cleanupWorktree, ensureWorktreeExists, gcWorktrees, gcOrphanWorktrees } from './worktree.ts'
export type { WorktreeGcResult } from './worktree.ts'
export {
  BOT_MARKER,
  readGitLabToken,
  writeGitLabToken,
  maskToken,
  normalizeGitLabHost,
  parseGitLabRemoteUrl,
  hostKeyOfHost,
  classifyRemoteHost,
  isLocalCandidateForProvider,
  readLocalOriginHost,
  discoverLocalGitLabRepos,
  scanLocalGitDirs,
  searchGitLabProjects,
  cloneGitLabRepo,
  matchGitLabReposFuzzy,
  detectGlab,
  installGlab,
  testGitLabConnection,
  createGitLabIssue,
  listGitLabIssues,
  commentGitLabIssue,
  fetchIssueRelatedMrs,
  fetchMergeRequest,
  mapGitLabMrStatus,
  pollGitLabRepo,
} from './gitlab.ts'
export type { GitLabRemoteProject, LocalRepoDirCandidate } from './gitlab.ts'
export {
  readGitHubToken,
  writeGitHubToken,
  normalizeGitHubHost,
  githubApiBase,
  githubApiRequest,
  testGitHubConnection,
  searchGitHubRepos,
  createGitHubIssue,
  listGitHubIssues,
  commentGitHubIssue,
  ensureGitHubLabel,
  addGitHubIssueLabels,
  formatTrackLabel,
  formatIssueLabel,
  parseTrackIdFromLabels,
  parseLinkedIssuesFromLabels,
  parseLinkedIssuesFromText,
  parseTrackIdFromText,
  parseTicketKeyFromText,
  isSuperAgentManagedPr,
  normalizeGitHubIssueState,
  mapGitHubPrStatus,
  fetchGitHubPull,
  pollGitHubRepo,
} from './github.ts'
export type { GitHubRemoteRepo, GitHubClientOptions, GitHubConnectionResult, GitHubPullSummary, GitHubPolledTrigger, GitHubIssueSummary } from './github.ts'
export {
  MIN_UPDATE_CONFIDENCE,
  MAX_SPLIT_SUBTASKS,
  buildRequirementSplitPrompt,
  extractSplitPlanJson,
  normalizeRequirementSplitPlan,
} from './router-split.ts'
export type {
  ExistingIssueContext,
  RouterSubRequirement,
  RequirementSplitPlan,
  NormalizeSplitOptions,
  BuildSplitPromptInput,
} from './router-split.ts'
export {
  artifactKeyOf,
  extractArtifactRefsFromText,
  extractArtifactRefsFromTexts,
  extractTextFromEvent,
  mergeTaskArtifacts,
  sortTaskArtifacts,
} from './artifacts.ts'
export type { ArtifactRef } from './artifacts.ts'
export {
  listAvailableSkills,
  formatSkillRequirementHint,
  extractSkillTokensFromText,
  isValidSkillName,
} from './skills.ts'
export type { SkillCatalogItem, SkillCatalogResult } from './skills.ts'
export {
  slugifyProjectName,
  createLocalTrack,
  syncLocalTrackFile,
  readLocalTrackFile,
  provisionNewProjectDir,
  provisionScratchDir,
  gcExpiredScratchDirs,
} from './tracks.ts'
export { dispatchRpc, API_PREFIX, API_ENDPOINTS } from './panel-rpc.ts'
export {
  redactMarkdownSecrets,
  loadTalkLikeHumanSkill,
  getSessionReportPath,
  writeSessionReport,
  readSessionReportFile,
  parseProofReportMarkdown,
  discoverProofForSession,
  getAllowedProofDirsForSession,
  evaluateSessionAcceptance,
  readProofArtifactFile,
  resolveReportArtifactPath,
  readReportArtifactFile,
  deriveOverallVerdict,
  extractReportExcerptFacts,
  buildDeterministicTrackSummary,
  synthesizeTrackSummaryWithLlm,
  getTrackQaPath,
  getSessionQaPath,
  readQaHistory,
  appendQaTurns,
  parseQaActionDirective,
  extractSummaryLead,
  answerIssueQuestionWithLlm,
} from './reports.ts'
export type { ReportArtifactKind, ReportArtifactPayload } from './reports.ts'

export function apply(ctx: Context, config?: Partial<SuperAgentSettings>): void {
  const runtime = new SuperAgentRuntime(ctx, config ?? {})
  runtime.start()
  ctx.effect(() => () => {
    runtime.stop()
  }, 'dsh-superagent: runtime')

  ctx.inject(['connection'], (connCtx) => {
    registerPanelRpc(connCtx, runtime)
  })
}

export { TicketRemoteSync, createSourceOutboxTransport, ticketMayWritePublicly, ticketRemoteIssueTarget, ticketRemoteTargets, observeOpenPulls } from './remote-sync.ts'
export type { SourceClientOptions, TicketSyncDeps } from './remote-sync.ts'
