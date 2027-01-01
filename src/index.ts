/**
 * `@aiwayds/dsh-superagent` — Host plugin entry.
 *
 * Mounts the SuperAgentRuntime singleton, durable ask_user queue, optional
 * dual-backend Decision layer, NDJSON telemetry collector, and `/api/superagent/*`
 * exact RPC routes for the Desktop Dashboard.
 */

import type { Context } from '@deepseek-ai/cordis'
import { Config } from './config.ts'
import { registerPanelRpc } from './panel-rpc.ts'
import { SuperAgentRuntime } from './runtime.ts'
import type { SuperAgentSettings } from './types.ts'

export const name = 'dsh-superagent'
export const inject = [] as const
export {
  Config,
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
export { SuperAgentRuntime, formatOrchestratorPhase, cleanRouterReason } from './runtime.ts'
export { SuperAgentStore, deriveRequestState, deriveWorkerState, isSessionAwaitingReview, sortQuestions, detectHardHumanGate } from './store.ts'
export { buildRecentCompleted, completionDedupeKey } from './recent.ts'
export { admitPromptImages, buildPromptContent } from './images.ts'
export { TelemetryCollector, redactText } from './telemetry.ts'
export { DecisionClient, extractConfidenceAndMargin, resolveDecisionCallConfig, normalizeOpenAiAnswers } from './decision.ts'
export { QuestionQueue } from './question-queue.ts'
export { extractExplicitTicketKey, extractEntities, extractTouchedPath, extractRemoteIssuePrRefs, rankSessionCandidates } from './matcher.ts'
export { isGitRepo, createTicketWorktree, inspectWorktree, cleanupWorktree, gcWorktrees, gcOrphanWorktrees } from './worktree.ts'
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
