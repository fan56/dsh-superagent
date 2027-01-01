/**
 * SuperAgent runtime coordinator.
 *
 * Manages:
 * - Singleton Router Session (`superagent-router` preset, 6 scoped tools)
 * - Managed Worker Sessions (`superagent-worker` preset, `dsh-orchestrator` ON by default)
 * - Real-time session/agent event tracking (status, phase, tool, tokens, errors)
 * - Durable ask_user queue integration + optional Decision-layer pre-triage
 * - Clean concurrency slot accounting (pending questions release their slot)
 */

import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { SessionId, SessionEvent } from '@deepseek-ai/dsh-session'
import type { WorkspaceId } from '@deepseek-ai/dsh-workspace'
import {
  DEFAULT_ORCHESTRATOR_COMBO,
  DEFAULT_ORCHESTRATOR_PROVIDER,
  DEFAULT_WORKSPACE_CONCURRENCY,
  DECISION_PROVIDER_IDS,
  DECISION_PROVIDER_PRESETS,
  isDecisionProviderId,
  normalizeOrchestratorCombo,
  readDecisionKeys,
  readPersistedSettings,
  resolveSettings,
  writeDecisionKey,
  writePersistedSettings,
} from './config.ts'
import { DecisionClient } from './decision.ts'
import {
  BOT_MARKER,
  classifyRemoteHost,
  cloneGitLabRepo,
  commentGitLabIssue,
  createGitLabIssue,
  detectGlab,
  fetchIssueRelatedMrs,
  fetchMergeRequest,
  hostKeyOfHost,
  installGlab,
  isLocalCandidateForProvider,
  listGitLabIssues,
  maskToken,
  matchGitLabReposFuzzy,
  normalizeGitLabHost,
  pollGitLabRepo,
  readLocalOriginHost,
  readGitLabToken,
  scanLocalGitDirs,
  searchGitLabProjects,
  testGitLabConnection,
  writeGitLabToken,
} from './gitlab.ts'
import type { GitLabRemoteProject, LocalRepoDirCandidate } from './gitlab.ts'
import {
  addGitHubIssueLabels,
  commentGitHubIssue,
  createGitHubIssue,
  fetchGitHubPull,
  formatIssueLabel,
  formatTrackLabel,
  listGitHubIssues,
  normalizeGitHubHost,
  parseLinkedIssuesFromText,
  pollGitHubRepo,
  readGitHubToken,
  searchGitHubRepos,
  testGitHubConnection,
  writeGitHubToken,
} from './github.ts'
import type { GitHubPolledTrigger, GitHubRemoteRepo } from './github.ts'
import {
  artifactKeyOf,
  extractArtifactRefsFromText,
  extractArtifactRefsFromTexts,
  extractTextFromEvent,
  mergeTaskArtifacts,
} from './artifacts.ts'
import type { ArtifactRef } from './artifacts.ts'
import {
  extractSkillTokensFromText,
  formatSkillRequirementHint,
  isValidSkillName,
  listAvailableSkills,
} from './skills.ts'
import type { SkillCatalogResult } from './skills.ts'
import { extractEntities, extractExplicitTicketKey, extractRemoteIssuePrRefs, extractTouchedPath, rankSessionCandidates } from './matcher.ts'
import { admitPromptImages, buildPromptContent } from './images.ts'
import { QuestionQueue } from './question-queue.ts'
import { buildRecentCompleted } from './recent.ts'
import {
  answerIssueQuestionWithLlm,
  appendQaTurns,
  evaluateSessionAcceptance,
  extractSummaryLead,
  getAllowedProofDirsForSession,
  getSessionQaPath,
  getTrackQaPath,
  readProofArtifactFile,
  readQaHistory,
  readSessionReportFile,
  synthesizeTrackSummaryWithLlm,
  writeSessionReport,
} from './reports.ts'
import type { TrackSubReportInput } from './reports.ts'
import {
  buildRequirementSplitPrompt,
  extractSplitPlanJson,
  normalizeRequirementSplitPlan,
} from './router-split.ts'
import type { ExistingIssueContext, RequirementSplitPlan } from './router-split.ts'
import { isQuestionOpen, sortQuestions, SuperAgentStore } from './store.ts'
import { redactText, TelemetryCollector } from './telemetry.ts'
import {
  createLocalTrack,
  gcExpiredScratchDirs,
  provisionNewProjectDir,
  provisionScratchDir,
  readLocalTrackFile,
  slugifyProjectName,
  syncLocalTrackFile,
} from './tracks.ts'
import { cleanupWorktree, createTicketWorktree, gcWorktrees, inspectWorktree, isGitRepo } from './worktree.ts'
import type { WorktreeGcResult } from './worktree.ts'
import type {
  DashboardSnapshot,
  DecisionProviderId,
  DisambiguationOption,
  ExecutionTargetMode,
  GitHubRepoMonitor,
  GitLabIssueLink,
  GitLabRepoMonitor,
  GlabStatus,
  IntakePolicy,
  IssuePolicy,
  IssueQaTurn,
  LinkedPrRecord,
  LlmCatalogProvider,
  LocalTrackRecord,
  ManagedSession,
  OrchestratorComboOption,
  PromptImageRef,
  QuestionAnswerPayload,
  QueuedQuestion,
  SourceConnectionStatus,
  SourceProvider,
  SourceTriggerMeta,
  SuperAgentSettings,
  TaskArtifact,
  TaskArtifactStatus,
  UserRequestCard,
  WorkspaceConfig,
  WorktreeInfo,
} from './types.ts'

export const ROUTER_PRESET = 'superagent-router'
export const WORKER_PRESET = 'superagent-worker'
const DECISION_KEY_STATUS_TTL_MS = 60_000
const ARTIFACT_TTL_OPEN_MS = 60_000
const ARTIFACT_TTL_CLOSED_MS = 300_000
const ARTIFACT_TTL_FAIL_MS = 120_000

const RESUME_AFTER_HALT_PROMPT = [
  '[Resume After Pause/Restart]',
  '上一轮执行被用户主动暂停（准备重启或稍后继续）。请基于当前会话上下文与工作区现场继续完成原任务，不要重复已完成步骤。',
].join('\n')

const PARALLEL_WORKER_GUIDANCE = [
  '[SuperAgent Execution Policy]',
  'You are a managed Worker executing inside a parallel multi-workspace system.',
  '- Default to autonomous technical decisions: pick clean, idiomatic engineering defaults and verify with tests.',
  '- Never ask for facts you can discover yourself (code, config, git history): investigate first.',
  '- Requirement clarification: when the request leaves user-owned decisions unresolved — scope, expected UX/interaction, acceptance criteria, priority trade-offs, or security/irreversible boundaries — first read the repository, then ask the user in ONE batched `ask_user_question` call (1–5 questions, each with concrete options; put your recommended option first and append "(Recommended)" to its label). Follow the Orchestrator `grilling` discipline; for larger open-ended requests, use the `wayfinder` skill to map unknown items. The user explicitly wants this clarification interview, so it overrides the plan-level decision-style self-decision default — do not silently assume the answer. If the request is already unambiguous, state your assumptions briefly and proceed; never spam questions about technical details.',
  '- For code, UI, config, or deploy changes: verify on the real surface and write `.proof/<ticket-key>-<slug>/report.md` (with `Gate`, `Result`, `Assertion status`, and raw logs/screenshots) before finishing.',
  '- For read-only checks or analysis: finish with a complete, self-contained Markdown report covering conclusion, tables/commands/outputs, and any risks or open issues.',
  '- Finish with a short, factual summary of changes, verification, and any risks.',
].join('\n')

const ROUTER_TOOLS_DISPOSE_SYM = Symbol.for('dsh-superagent.routerToolsDispose')

function isToolAlreadyRegisteredError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /already registered/i.test(msg)
}

function newId(prefix: string): string {
  return `${prefix}_${Date.now()}_${randomUUID().slice(0, 6)}`
}

/** Trim surrounding punctuation from an LLM repo-matching reason so `：${reason}，` never doubles punctuation. */
export function cleanRouterReason(reason: string): string {
  return String(reason ?? '').trim()
    .replace(/^[，,。．.、；;：:\s]+/u, '')
    .replace(/[\s，,。．.、；;：:]+$/u, '')
    .replace(/([，,。；;！？!?])\1+/gu, '$1')
}

export function formatOrchestratorPhase(orch: Record<string, unknown> | undefined | null): string | undefined {
  if (!orch || typeof orch !== 'object') return undefined
  const role = typeof orch.role === 'string' ? orch.role : undefined
  if (role !== 'planner' && role !== 'executor') return undefined
  const round = typeof orch.reviewRound === 'number' && orch.reviewRound > 0 ? Math.floor(orch.reviewRound) : 0
  const reason = typeof orch.reason === 'string' ? orch.reason : ''
  const hasPlan = typeof orch.plan === 'string' && orch.plan.trim().length > 0
  if (role === 'planner' && reason !== 'done' && (reason === 'review' || hasPlan)) {
    return round > 0 ? `review R${round}` : 'review'
  }
  return round > 0 ? `${role} R${round}` : role
}

function deepFreezeObj<T>(val: T, seen = new WeakSet<object>()): T {
  if (val === null || typeof val !== 'object') return val
  if (typeof AbortSignal !== 'undefined' && val instanceof AbortSignal) return val
  if (seen.has(val as object)) return val
  seen.add(val as object)
  if (Array.isArray(val)) {
    for (const item of val) deepFreezeObj(item, seen)
  } else {
    for (const key of Object.keys(val as Record<string, unknown>)) {
      deepFreezeObj((val as Record<string, unknown>)[key], seen)
    }
  }
  return Object.freeze(val)
}

interface ScopedLlmLike {
  listProviders?(): readonly { id: string; name?: string }[]
  listModels?(provider: string): Promise<readonly { id: string; name?: string }[]>
  stream?(opts: Record<string, unknown>): AsyncIterable<unknown>
  generate?(opts: Record<string, unknown>): Promise<{ text?: string }>
}

export class SuperAgentRuntime {
  private readonly ctx: Context
  private settings: SuperAgentSettings
  readonly store: SuperAgentStore
  readonly telemetry: TelemetryCollector
  readonly decision: DecisionClient
  readonly questions: QuestionQueue
  private stopped = false
  private routerBound = new WeakSet<Agent>()
  private routerToolDisposers = new Map<Agent, () => void>()
  private routerEnsureInflight?: Promise<Agent>
  private lastRouterReply = ''
  private draining = false
  private disposers: Array<() => void> = []
  private gitlabPollTimer?: ReturnType<typeof setInterval>
  private gitlabPolling = false
  private githubPollTimer?: ReturnType<typeof setInterval>
  private githubPolling = false
  private githubConnection?: SourceConnectionStatus
  private gitlabConnection?: SourceConnectionStatus
  private skillNamesCache?: { names: string[]; at: number }
  private worktreeGcTimer?: ReturnType<typeof setInterval>
  private reconcilingSessions = false
  private cachedGlabStatus?: GlabStatus
  private scopedLlm?: ScopedLlmLike
  private repoDescCache = new Map<string, string>()
  private decisionKeyStatusCache: Partial<Record<DecisionProviderId, DashboardSnapshot['decisionKeyStatus'][DecisionProviderId]>> = {}
  private decisionKeyStatusCacheAt: Partial<Record<DecisionProviderId, number>> = {}
  private decisionKeyStatusInflight?: Promise<void>
  private originHostCache = new Map<string, Promise<string | undefined>>()
  private sourceReconcilePromise?: Promise<void>
  private sourceReconcileKey = ''
  private summaryInFlight = new Map<string, Promise<{
    track: LocalTrackRecord
    summaryMarkdown: string
    summaryModel: string
    summaryUpdatedAt: number
    subReports: Array<{ session: ManagedSession; repo: string; markdown: string; acceptance: NonNullable<ManagedSession['acceptance']> }>
    qaHistory: IssueQaTurn[]
  } | undefined>>()
  private artifactReportCache = new Map<string, { mtimeMs: number; size: number; text: string }>()
  private artifactStatusCache = new Map<string, { status: TaskArtifactStatus; title?: string; checkedAt: number; ok: boolean }>()
  private artifactRelatedMrCache = new Map<string, { artifacts: TaskArtifact[]; checkedAt: number; ok: boolean }>()
  private artifactBackfillAt = new Map<string, number>()
  private artifactRefreshPromise?: Promise<void>
  private syncedGitHubLabels = new Set<string>()

  constructor(ctx: Context, initialConfig: Partial<SuperAgentSettings>) {
    this.ctx = ctx
    const base = resolveSettings(initialConfig)
    const persisted = readPersistedSettings(base.stateDir)
    this.settings = resolveSettings({ ...base, ...persisted, stateDir: base.stateDir })
    this.store = new SuperAgentStore(this.settings.stateDir)
    this.telemetry = new TelemetryCollector(this.settings.stateDir, {
      enabled: this.settings.telemetryEnabled,
      retentionDays: this.settings.telemetryRetentionDays,
    })
    this.decision = new DecisionClient({
      getSettings: () => this.settings,
      telemetry: this.telemetry,
      resolveCredential: async (ref) => {
        try {
          const creds = this.ctx.get('credentials') as { resolve?(r: string): Promise<unknown> } | undefined
          const resolved = await creds?.resolve?.(ref)
          if (typeof resolved === 'string') return resolved || undefined
          if (resolved && typeof resolved === 'object' && typeof (resolved as { value?: unknown }).value === 'string') {
            const value = (resolved as { value: string }).value
            return value || undefined
          }
          return undefined
        } catch {
          return undefined
        }
      },
      smallLlm: async ({ provider, model, prompt, reasoningEffort, signal }) => {
        const llm = this.ctx.get('llm') as {
          generate?(opts: Record<string, unknown>): Promise<{ text?: string }>
          stream?(opts: Record<string, unknown>): AsyncIterable<{ type?: string; text?: string; delta?: string }>
        } | undefined
        if (!llm) throw new Error('host llm service unavailable')
        if (typeof llm.stream === 'function') {
          let out = ''
          for await (const chunk of llm.stream({
            provider,
            model,
            messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
            ...(reasoningEffort ? { reasoningEffort: ReasoningEffortId(reasoningEffort) } : {}),
            signal,
          })) {
            if (chunk.type === 'text-delta') out += chunk.text ?? chunk.delta ?? ''
          }
          return out
        }
        throw new Error('host llm.stream unavailable')
      },
    })
    this.questions = new QuestionQueue({
      store: this.store,
      getSettings: () => this.settings,
      decision: this.decision,
      telemetry: this.telemetry,
      onRequestRouterTriage: (q) => { void this.promptRouterForQuestion(q) },
      deliverContinuedAnswer: (q, ans) => this.deliverContinuedAnswer(q, ans),
      onQuestionAnswered: (q, ans, by) => { this.recordQuestionAnswer(q, ans, by) },
      onSessionPendingChange: (_sid, pending) => {
        if (pending) void this.drainQueuedSessions()
      },
    })
  }

  getSettings(): SuperAgentSettings {
    return this.settings
  }

  updateSettings(patch: Partial<SuperAgentSettings>): SuperAgentSettings {
    const next = resolveSettings({ ...this.settings, ...patch, stateDir: this.settings.stateDir })
    try {
      writePersistedSettings(next.stateDir, next)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.ctx.logger?.warn?.(`dsh-superagent: failed to persist settings: ${msg}`)
      throw new Error(`保存设置失败：无法写入 settings.json（${msg}）`)
    }
    this.settings = next
    this.telemetry.configure({
      enabled: this.settings.telemetryEnabled,
      retentionDays: this.settings.telemetryRetentionDays,
    })
    if (patch.routerTriageTimeoutMs !== undefined || patch.decisionEnabled !== undefined) {
      this.store.data.runtime.lastTickAt = Date.now()
      this.store.save()
    }
    if (
      patch.gitlabEnabled !== undefined
      || patch.gitlabPollIntervalSec !== undefined
      || patch.gitlabHost !== undefined
    ) {
      this.restartGitLabPoller()
    }
    if (
      patch.githubEnabled !== undefined
      || patch.githubPollIntervalSec !== undefined
      || patch.githubHost !== undefined
    ) {
      this.restartGitHubPoller()
    }
    if (patch.worktreeRetentionDays !== undefined || patch.worktreeMaxCount !== undefined) {
      void this.runWorktreeGc().catch(() => {})
    }
    return this.settings
  }

  start(): void {
    this.stopped = false
    const recovered = this.questions.reconcileAfterRestart()
    if (recovered > 0) {
      this.ctx.logger?.info?.(`dsh-superagent: recovered ${recovered} pending question(s) from disk`)
    }
    const now = Date.now()
    let settledRouting = 0
    if (!this.store.data.runtime.paused) {
      for (const req of this.store.data.requests) {
        if (req.state === 'routing' && req.dispatchIds.length === 0 && !req.attachedSessionId) {
          req.state = 'done'
          req.completedAt = now
          req.updatedAt = now
          req.routerNote = req.routerNote || '重启前路由未完成，已自动收尾'
          settledRouting++
        }
      }
    }
    if (settledRouting > 0) {
      this.store.save()
    }
    this.disposers.push(this.questions.install(this.ctx))
    this.installHostListeners()
    this.restartGitLabPoller()
    this.restartGitHubPoller()
    void this.runWorktreeGc().catch(() => {})
    try { gcExpiredScratchDirs(this.settings.scratchRoot, this.settings.scratchRetentionDays, this.store.data.sessions) } catch { /* ignore */ }
    if (this.worktreeGcTimer) clearInterval(this.worktreeGcTimer)
    this.worktreeGcTimer = setInterval(() => {
      void this.runWorktreeGc().catch(() => {})
      try { gcExpiredScratchDirs(this.settings.scratchRoot, this.settings.scratchRetentionDays, this.store.data.sessions) } catch { /* ignore */ }
    }, 6 * 3600 * 1000)
    this.worktreeGcTimer.unref?.()
    void this.reconcileRunningSessions({ includeStarting: true })
      .then(() => this.prewarmPendingTrackSummaries())
      .catch(() => {})
    if (this.store.data.runtime.routerSessionId && this.settings.routerProvider && this.settings.routerModel) {
      void this.applyRouterModel()
    }
    void this.getGlabStatus().catch(() => {})
  }

  /** Reconcile persisted running/starting sessions against host Agent status. */
  async reconcileRunningSessions(options: { includeStarting?: boolean; minSilentMs?: number } = {}): Promise<number> {
    if (this.reconcilingSessions) return 0
    this.reconcilingSessions = true
    try {
      const controller = this.ctx.get('sessionController')
      if (!controller) return 0
      const now = Date.now()
      let reconciled = 0
      for (const s of this.store.data.sessions) {
        const inspect = s.state === 'running' || (options.includeStarting === true && s.state === 'starting')
        if (!inspect) continue
        if (options.minSilentMs && now - s.updatedAt < options.minSilentMs) continue
        let resolved: Awaited<ReturnType<typeof controller.resolveAgent>> | undefined
        try {
          resolved = await controller.resolveAgent(s.id as SessionId)
        } catch {
          continue
        }
        const isGone = !resolved || 'error' in resolved
        const agentStatus = !isGone ? (resolved.agent as { status?: string }).status : undefined
        if (isGone || (agentStatus && agentStatus !== 'running')) {
          s.state = 'idle'
          s.awaitingReview = true
          s.holdsSlot = false
          s.endedAt ??= now
          s.currentTool = undefined
          s.updatedAt = now
          s.acceptance = this.evaluateSessionSync(s)
          this.store.upsertSession(s)
          void this.syncSessionTrackAndNotify(s).catch(() => {})
          if (s.worktree?.state === 'active' || s.worktree?.state === 'dirty_retained') {
            void this.cleanupSessionWorktree(s.id, false).catch(() => {})
          }
          reconciled++
        }
      }
      if (reconciled > 0) {
        void this.drainQueuedSessions()
      }
      return reconciled
    } finally {
      this.reconcilingSessions = false
    }
  }

  stop(): void {
    this.stopped = true
    this.routerEnsureInflight = undefined
    this.unbindRouterTools()
    if (this.gitlabPollTimer) {
      clearInterval(this.gitlabPollTimer)
      this.gitlabPollTimer = undefined
    }
    if (this.githubPollTimer) {
      clearInterval(this.githubPollTimer)
      this.githubPollTimer = undefined
    }
    if (this.worktreeGcTimer) {
      clearInterval(this.worktreeGcTimer)
      this.worktreeGcTimer = undefined
    }
    for (const d of this.disposers) {
      try { d() } catch { /* ignore */ }
    }
    this.disposers = []
  }

  private restartGitLabPoller(): void {
    if (this.gitlabPollTimer) {
      clearInterval(this.gitlabPollTimer)
      this.gitlabPollTimer = undefined
    }
    if (this.store.data.runtime.paused) return
    if (!this.settings.gitlabEnabled || !normalizeGitLabHost(this.settings.gitlabHost)) return
    const ms = Math.max(10, this.settings.gitlabPollIntervalSec) * 1000
    this.gitlabPollTimer = setInterval(() => {
      void this.pollGitLabNow().catch(() => {})
    }, ms)
    this.gitlabPollTimer.unref?.()
  }

  private restartGitHubPoller(): void {
    if (this.githubPollTimer) {
      clearInterval(this.githubPollTimer)
      this.githubPollTimer = undefined
    }
    if (this.store.data.runtime.paused) return
    if (!this.settings.githubEnabled || !normalizeGitHubHost(this.settings.githubHost)) return
    const ms = Math.max(10, this.settings.githubPollIntervalSec) * 1000
    this.githubPollTimer = setInterval(() => {
      void this.pollGitHubNow().catch(() => {})
    }, ms)
    this.githubPollTimer.unref?.()
  }

  private installHostListeners(): void {
    const statusDispose = this.ctx.on('agent/status', (payload) => {
      const agent = (payload as unknown as { agent?: Agent }).agent
      const status = (payload as unknown as { status?: string }).status
      if (!agent || !status) return
      try {
        const candidate = (agent as unknown as { ctx?: { get?(k: string): unknown } }).ctx?.get?.('llm') as ScopedLlmLike | undefined
        if (candidate && typeof candidate.stream === 'function') {
          const provs = typeof candidate.listProviders === 'function' ? candidate.listProviders() : undefined
          if (Array.isArray(provs) && provs.length > 0) this.scopedLlm = candidate
        }
      } catch {
        // Non-fatal scoped llm capture.
      }
      const sid = String(agent.id)
      if (sid === this.store.data.runtime.routerSessionId) {
        if (status === 'idle') {
          if (!this.store.data.runtime.paused && this.store.data.runtime.routerState !== 'paused') {
            this.store.data.runtime.routerState = 'idle'
          }
          const now = Date.now()
          const stranded = this.store.data.requests.filter(
            r => r.state === 'routing' && r.dispatchIds.length === 0 && !r.attachedSessionId,
          )
          if (stranded.length > 0) {
            const replyText = this.lastRouterReply.trim()
            const note = replyText
              ? redactText(replyText.replace(/\s+/g, ' '), 120)
              : 'Router 已直接回复（未新建 Worker）'
            const inboxBody = redactText(replyText || '已处理，无需新建 Worker', 300)
            for (const req of stranded) {
              req.state = 'done'
              req.completedAt = now
              req.updatedAt = now
              if (replyText) req.routerReply = replyText
              req.routerNote = note
              this.store.pushInbox({
                id: newId('inbox'),
                kind: 'reply',
                title: '💬 Router 回复',
                body: inboxBody,
                requestId: req.id,
                createdAt: now,
              })
            }
          }
          this.lastRouterReply = ''
          this.maybeRotateRouter(now)
          this.store.save()
        }
        return
      }
      const managed = this.store.getSession(sid)
      if (!managed) return
      const now = Date.now()
      let slotFreed = false
      if (status === 'running') {
        if (this.store.data.runtime.paused && managed.haltedForResume) return
        if (managed.state !== 'pending') {
          managed.state = 'running'
          managed.awaitingReview = false
          managed.holdsSlot = true
          managed.startedAt ??= now
        }
      } else if (status === 'idle') {
        if (managed.state === 'running' || managed.state === 'starting') {
          managed.state = 'idle'
          managed.awaitingReview = true
          managed.holdsSlot = false
          managed.endedAt = now
          managed.acceptance = this.evaluateSessionSync(managed)
          this.readOrchestratorPhase((agent as unknown as { session?: unknown }).session, managed)
          slotFreed = true
          this.telemetry.emit({
            event: 'session.ended',
            requestId: managed.requestId,
            dispatchId: managed.dispatchId,
            workerId: managed.workspaceId,
            sessionId: sid,
            data: {
              state: managed.state,
              turns: managed.turns,
              durationMs: managed.startedAt ? now - managed.startedAt : 0,
            },
          })
          this.store.pushInbox({
            id: newId('inbox'),
            kind: 'worker_done',
            title: `✓ ${managed.ticketKey} ${managed.title}`,
            body: managed.lastSummary || 'Worker 已完成本轮执行',
            ...(managed.requestId ? { requestId: managed.requestId } : {}),
            workspaceId: managed.workspaceId,
            sessionId: sid,
            createdAt: now,
          })
          void this.notifyRouterWorkerFinished(managed)
          void this.syncSessionTrackAndNotify(managed).catch(() => {})
          if (managed.worktree?.state === 'active' || managed.worktree?.state === 'dirty_retained') {
            void this.cleanupSessionWorktree(managed.id, false).catch(() => {})
          }
        }
      }
      managed.updatedAt = now
      this.store.upsertSession(managed)
      if (slotFreed) {
        void this.drainQueuedSessions()
      }
    }, { global: true })
    if (typeof statusDispose === 'function') this.disposers.push(statusDispose)

    const eventDispose = this.ctx.on('session/event', (session, event: SessionEvent) => {
      const sid = String(session.id)
      const ev = event as unknown as { type: string; data?: Record<string, unknown> }
      if (sid === this.store.data.runtime.routerSessionId) {
        if (ev.type === 'assistant/message') {
          const msg = ev.data?.message as { content?: Array<{ type: string; text?: string }>; usage?: { inputTokens?: number; outputTokens?: number } } | undefined
          const usage = (ev.data?.usage ?? msg?.usage) as { inputTokens?: number; outputTokens?: number } | undefined
          this.store.data.runtime.routerTurns = (this.store.data.runtime.routerTurns ?? 0) + 1
          if (usage) {
            this.store.data.runtime.routerTokens = (this.store.data.runtime.routerTokens ?? 0)
              + Number(usage.inputTokens ?? 0)
              + Number(usage.outputTokens ?? 0)
          }
          const text = msg?.content?.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n').trim()
          if (text) this.lastRouterReply = text
          this.store.save()
        }
        return
      }
      const managed = this.store.getSession(sid)
      if (!managed) return
      const now = Date.now()
      if (ev.type === 'assistant/message' || ev.type === 'tool/result') {
        const refs = extractArtifactRefsFromText(extractTextFromEvent(ev))
        const urls = refs.map(r => r.url)
        if (urls.length > 0) {
          const prev = managed.artifactUrls ?? []
          const merged = [...new Set([...prev, ...urls])]
          if (merged.length !== prev.length) managed.artifactUrls = merged.slice(-30)
          for (const ref of refs) {
            if (ref.provider === 'github' && ref.kind === 'pr') {
              void this.onSessionGitHubPrDetected(managed, ref).catch(() => {})
            }
          }
        }
      }
      let slotFreed = false
      const phaseChanged = this.readOrchestratorPhase(session, managed)
      if (ev.type === 'tool/call' && typeof ev.data?.name === 'string') {
        managed.currentTool = ev.data.name
        managed.toolCalls = (managed.toolCalls ?? 0) + 1
        const touched = extractTouchedPath(ev.data.name, ev.data.input ?? ev.data.args)
        if (touched) {
          const prev = managed.touchedFiles ?? []
          managed.touchedFiles = [touched, ...prev.filter(p => p !== touched)].slice(0, 8)
        }
        managed.updatedAt = now
        this.store.save()
      } else if (ev.type === 'tool/result') {
        if (ev.data?.isError === true) {
          this.telemetry.emit({
            event: 'session.tool_error',
            requestId: managed.requestId,
            workerId: managed.workspaceId,
            sessionId: sid,
            data: { tool: managed.currentTool ?? 'unknown' },
          })
        }
        this.readTimelineProjection(session, managed)
        managed.updatedAt = now
        this.store.save()
      } else if (ev.type === 'assistant/message') {
        managed.turns++
        const msg = ev.data?.message as { content?: Array<{ type: string; text?: string }>; usage?: { inputTokens?: number; outputTokens?: number } } | undefined
        const usage = (ev.data?.usage ?? msg?.usage) as { inputTokens?: number; outputTokens?: number } | undefined
        if (usage) {
          managed.inputTokens += Number(usage.inputTokens ?? 0)
          managed.outputTokens += Number(usage.outputTokens ?? 0)
        }
        const rawText = msg?.content?.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n\n').trim()
        if (rawText) {
          managed.lastSummary = redactText(rawText.replace(/\s+/g, ' '), 180)
          try {
            managed.reportFile = writeSessionReport(this.settings.stateDir, managed.ticketKey, rawText)
          } catch {
            // Non-fatal; lastSummary remains available.
          }
        }
        managed.updatedAt = now
        this.readTimelineProjection(session, managed)
        this.store.save()
      } else if (ev.type === 'compaction/summary' || ev.type === 'compaction/applied') {
        this.telemetry.emit({
          event: 'session.compacted',
          requestId: managed.requestId,
          workerId: managed.workspaceId,
          sessionId: sid,
        })
      } else if (ev.type === 'turn/end') {
        const reason = String(ev.data?.reason ?? '')
        if (reason === 'error' || reason === 'failed') {
          if (this.store.data.runtime.paused && managed.haltedForResume) return
          managed.state = 'failed'
          managed.holdsSlot = false
          managed.endedAt = now
          managed.acceptance = this.evaluateSessionSync(managed)
          slotFreed = true
          this.store.pushInbox({
            id: newId('inbox'),
            kind: 'worker_failed',
            title: `✕ ${managed.ticketKey} ${managed.title}`,
            body: managed.error || 'Worker 回合异常结束',
            ...(managed.requestId ? { requestId: managed.requestId } : {}),
            workspaceId: managed.workspaceId,
            sessionId: sid,
            createdAt: now,
          })
          if (managed.worktree?.state === 'active' || managed.worktree?.state === 'dirty_retained') {
            void this.cleanupSessionWorktree(managed.id, false).catch(() => {})
          }
        }
        this.readTimelineProjection(session, managed)
        managed.currentTool = undefined
        managed.updatedAt = now
        this.store.upsertSession(managed)
        if (slotFreed) {
          void this.drainQueuedSessions()
        }
      }
      if (phaseChanged) this.store.save()
    }, { global: true })
    if (typeof eventDispose === 'function') this.disposers.push(eventDispose)
  }

  private readOrchestratorPhase(session: unknown, managed: ManagedSession): boolean {
    try {
      const projections = this.ctx.get('sessionProjections') as {
        stateOf?(s: unknown, key: string): Record<string, unknown> | undefined
      } | undefined
      const orch = projections?.stateOf?.(session, 'orchestrator')
      const nextPhase = formatOrchestratorPhase(orch)
      if (nextPhase && nextPhase !== managed.phase) {
        const prev = managed.phase
        managed.phase = nextPhase
        this.telemetry.emit({
          event: 'session.phase_changed',
          requestId: managed.requestId,
          workerId: managed.workspaceId,
          sessionId: managed.id,
          data: { from: prev ?? 'none', to: nextPhase },
        })
        return true
      }
    } catch {
      // Orchestrator plugin may not be installed.
    }
    return false
  }

  private readTimelineProjection(session: unknown, managed: ManagedSession): void {
    try {
      const projections = this.ctx.get('sessionProjections') as {
        stateOf?(s: unknown, key: string): Record<string, unknown> | undefined
      } | undefined
      const tl = projections?.stateOf?.(session, 'timeline') as {
        view?: {
          trees?: Array<{
            title?: string
            tasks?: Array<{ title?: string; status?: string }>
          }>
        }
        trees?: Array<{
          title?: string
          tasks?: Array<{ title?: string; status?: string }>
        }>
      } | undefined
      const trees = tl?.view?.trees ?? tl?.trees
      if (!Array.isArray(trees) || trees.length === 0) return
      const latest = trees[trees.length - 1]
      const tasks = Array.isArray(latest?.tasks)
        ? latest.tasks.filter(t => t && t.status !== 'retired')
        : []
      if (tasks.length === 0) return
      const doneCount = tasks.filter(t => t.status === 'done').length
      const blockedCount = tasks.filter(t => t.status === 'blocked').length
      const activeObj = tasks.find(t => t.status === 'active')
        ?? tasks.find(t => t.status === 'blocked')
        ?? tasks.find(t => t.status === 'pending')
      managed.timeline = {
        ...(latest?.title ? { treeTitle: redactText(String(latest.title), 80) } : {}),
        ...(activeObj?.title ? { activeTask: redactText(String(activeObj.title), 80) } : {}),
        doneCount,
        totalCount: tasks.length,
        blockedCount,
        updatedAt: Date.now(),
      }
    } catch {
      // Timeline plugin may not be installed.
    }
  }

  private maybeRotateRouter(now: number): void {
    const rt = this.store.data.runtime
    if (!rt.routerSessionId) return
    const turns = rt.routerTurns ?? 0
    const tokens = rt.routerTokens ?? 0
    if (turns < this.settings.routerRotateTurns && tokens < this.settings.routerRotateTokens) return
    const busyReq = this.store.data.requests.some(r => r.state === 'routing')
    const busyQ = this.store.data.questions.some(q => q.state === 'triaging')
    if (busyReq || busyQ) return

    const oldId = rt.routerSessionId
    this.unbindRouterTools()
    rt.routerSessionId = undefined
    rt.routerTurns = 0
    rt.routerTokens = 0
    rt.routerRotations = (rt.routerRotations ?? 0) + 1
    this.telemetry.emit({
      event: 'router.rotated',
      sessionId: oldId,
      data: { turns, tokens, rotations: rt.routerRotations },
    })
  }

  private unbindRouterTools(agent?: Agent): void {
    if (agent) {
      const disposer = this.routerToolDisposers.get(agent)
      this.routerToolDisposers.delete(agent)
      this.routerBound.delete(agent)
      if (disposer) {
        try { disposer() } catch { /* ignore */ }
      }
      const agentBox = agent as unknown as Record<symbol, (() => void) | undefined>
      const symDisposer = agentBox[ROUTER_TOOLS_DISPOSE_SYM]
      if (typeof symDisposer === 'function') {
        try { symDisposer() } catch { /* ignore */ }
        if (agentBox[ROUTER_TOOLS_DISPOSE_SYM] === symDisposer) {
          delete agentBox[ROUTER_TOOLS_DISPOSE_SYM]
        }
      }
      return
    }
    const entries = [...this.routerToolDisposers.entries()]
    this.routerToolDisposers.clear()
    this.routerBound = new WeakSet<Agent>()
    for (const [ag, disposer] of entries) {
      try { disposer() } catch { /* ignore */ }
      const agentBox = ag as unknown as Record<symbol, (() => void) | undefined>
      if (agentBox[ROUTER_TOOLS_DISPOSE_SYM] === disposer) {
        delete agentBox[ROUTER_TOOLS_DISPOSE_SYM]
      }
    }
  }

  private async createFreshRouterSession(
    controller: {
      create(args: { cwd: string; agentPreset: string }): Promise<{ sessionId: SessionId }>
      rename(args: { sessionId: SessionId; title: string }): Promise<unknown>
      selectModel(args: { sessionId: SessionId; provider: string; model: string; reasoningEffort?: ReturnType<typeof ReasoningEffortId> }): Promise<unknown>
      resolveAgent(sessionId: SessionId): Promise<{ agent: Agent } | { error: { code?: string; message?: string } }>
    },
  ): Promise<{ agent: Agent } | { error: { code?: string; message?: string } }> {
    const wsCwd = this.settings.stateDir
    const created = await controller.create({
      cwd: wsCwd,
      agentPreset: ROUTER_PRESET,
    })
    this.store.data.runtime.routerSessionId = String(created.sessionId)
    this.store.save()
    await controller.rename({ sessionId: created.sessionId, title: 'SuperAgent Router' })
    if (this.settings.routerProvider && this.settings.routerModel) {
      await controller.selectModel({
        sessionId: created.sessionId,
        provider: this.settings.routerProvider,
        model: this.settings.routerModel,
        ...(this.settings.routerEffort ? { reasoningEffort: ReasoningEffortId(this.settings.routerEffort) } : {}),
      })
    }
    return await controller.resolveAgent(created.sessionId)
  }

  /** Lazily create or resolve the singleton Router Agent and mount its 9 tools. */
  async ensureRouterAgent(): Promise<Agent> {
    if (this.routerEnsureInflight) return this.routerEnsureInflight
    const inflight = this.ensureRouterAgentImpl().finally(() => {
      if (this.routerEnsureInflight === inflight) this.routerEnsureInflight = undefined
    })
    this.routerEnsureInflight = inflight
    return inflight
  }

  private async ensureRouterAgentImpl(): Promise<Agent> {
    const controller = this.ctx.get('sessionController')
    if (!controller) throw new Error('sessionController service is unavailable')

    let rid = this.store.data.runtime.routerSessionId
    let resolved = rid
      ? await controller.resolveAgent(rid as SessionId)
      : undefined
    let reusedExisting = Boolean(resolved && !('error' in resolved))

    if (!resolved || ('error' in resolved && resolved.error.code === 'session/not-found')) {
      resolved = await this.createFreshRouterSession(controller)
      rid = this.store.data.runtime.routerSessionId
      reusedExisting = false
    }
    if ('error' in resolved) throw new Error(`Failed to resolve router agent: ${String(resolved.error.message ?? resolved.error.code)}`)
    let agent = resolved.agent
    if (!this.routerBound.has(agent)) {
      try {
        this.bindRouterTools(agent)
        this.routerBound.add(agent)
      } catch (err) {
        if (reusedExisting && isToolAlreadyRegisteredError(err)) {
          const msg = err instanceof Error ? err.message : String(err)
          this.ctx.logger?.warn?.(`dsh-superagent: rotating router session ${rid ?? '(unknown)'} after stale tool scope collision: ${msg}`)
          const rt = this.store.data.runtime
          const oldId = rid
          rt.routerSessionId = undefined
          rt.routerTurns = 0
          rt.routerTokens = 0
          rt.routerRotations = (rt.routerRotations ?? 0) + 1
          this.telemetry.emit({
            event: 'router.rotated',
            sessionId: oldId,
            data: { reason: 'stale_tool_scope', rotations: rt.routerRotations },
          })
          this.store.save()

          const freshResolved = await this.createFreshRouterSession(controller)
          if ('error' in freshResolved) {
            throw new Error(`Failed to resolve router agent: ${String(freshResolved.error.message ?? freshResolved.error.code)}`)
          }
          this.bindRouterTools(freshResolved.agent)
          this.routerBound.add(freshResolved.agent)
          agent = freshResolved.agent
        } else {
          throw err
        }
      }
    }
    if (this.store.data.runtime.routerError) {
      this.store.data.runtime.routerError = undefined
      this.store.save()
    }
    return agent
  }

  private bindRouterTools(agent: Agent): void {
    const reg = (agent as unknown as {
      ctx?: { tools?: { register(def: Record<string, unknown>): (() => void) | void } }
    }).ctx?.tools
    if (!reg?.register) return

    const agentBox = agent as unknown as Record<symbol, (() => void) | undefined>
    const priorDispose = agentBox[ROUTER_TOOLS_DISPOSE_SYM]
    if (typeof priorDispose === 'function') {
      try { priorDispose() } catch { /* ignore */ }
      if (agentBox[ROUTER_TOOLS_DISPOSE_SYM] === priorDispose) {
        delete agentBox[ROUTER_TOOLS_DISPOSE_SYM]
      }
    }

    const cleanups: Array<() => void> = []
    const jsonTool = (
      name: string,
      description: string,
      properties: Record<string, unknown>,
      required: string[],
      execute: (args: Record<string, unknown>) => Promise<Record<string, unknown>>,
    ) => {
      const dispose = reg.register({
        name,
        description,
        parameters: { type: 'object', properties, required, additionalProperties: false },
        output: {
          schema: { type: 'object', additionalProperties: true },
          render: (_args: unknown, value: unknown) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        execute: async (args: unknown) => {
          if (this.stopped) {
            return { ok: false, error: 'SuperAgent runtime is stopped/reloading; retry on the active runtime' }
          }
          return execute((args ?? {}) as Record<string, unknown>)
        },
      })
      if (typeof dispose === 'function') {
        cleanups.push(dispose)
      }
    }

    try {
      jsonTool(
      'superagent_list_workspaces',
      'List all configured target workspaces (id, name, cwd, description, defaultOrchestrator, state, activeSessions).',
      {},
      [],
      async () => ({ workspaces: this.store.workspaceSnapshots() }),
    )

    jsonTool(
      'superagent_list_sessions',
      'List recent managed Worker sessions and active Tracks (with linked Issues & PRs), optionally filtered by workspaceId.',
      { workspaceId: { type: 'string' } },
      [],
      async (args) => {
        const wsId = typeof args.workspaceId === 'string' ? args.workspaceId : undefined
        const list = this.store.data.sessions
          .filter(s => !wsId || s.workspaceId === wsId)
          .slice(-30)
        const tracks = this.store.data.tracks
          .slice(-30)
          .map(t => ({
            id: t.id,
            title: t.title,
            state: t.state,
            repos: t.repos,
            issues: t.issues.map(i => `${i.repo}#${i.iid}`),
            linkedPrs: (t.linkedPrs ?? []).map(p => `${p.repo} PR #${p.number}${p.managedBySuperAgent ? ' (SA)' : ''}`),
            sessionIds: t.sessionIds,
            ...(t.intakePolicy ? { intakePolicy: t.intakePolicy } : {}),
          }))
        return { sessions: list, tracks }
      },
    )

    jsonTool(
      'superagent_attach_session',
      'Attach a follow-up, update, nudge, or clarification to an existing Worker session instead of creating a duplicate session. Also use this when a new request supplements/modifies an existing Issue/Track (check Active Tracks linked Issues) — never create a duplicate Issue/Track for the same matter. Steers running sessions or resumes idle ones in place.',
      {
        requestId: { type: 'string' },
        sessionId: { type: 'string' },
        message: { type: 'string' },
        summary: { type: 'string' },
        updatedGoal: { type: 'string' },
      },
      ['requestId', 'sessionId', 'message'],
      async (args) => {
        return await this.attachToSession({
          requestId: String(args.requestId),
          sessionId: String(args.sessionId),
          message: String(args.message),
          ...(typeof args.summary === 'string' ? { summary: args.summary } : {}),
          ...(typeof args.updatedGoal === 'string' ? { updatedGoal: args.updatedGoal } : {}),
        })
      },
    )

    jsonTool(
      'superagent_clarify_attach',
      'Ask the user to pick between 2+ ambiguous matching sessions or create a new task.',
      {
        requestId: { type: 'string' },
        message: { type: 'string' },
        candidateSessionIds: { type: 'array', items: { type: 'string' } },
      },
      ['requestId', 'message', 'candidateSessionIds'],
      async (args) => {
        const ids = Array.isArray(args.candidateSessionIds)
          ? args.candidateSessionIds.filter((x): x is string => typeof x === 'string')
          : []
        return this.clarifyAttach({
          requestId: String(args.requestId),
          message: String(args.message),
          candidateSessionIds: ids,
        })
      },
    )

    jsonTool(
      'superagent_resolve_request',
      'Resolve a request directly without creating a Worker session. Use action="reply" for status inquiries/chat or action="stop" to stop an existing Worker session.',
      {
        requestId: { type: 'string' },
        action: { type: 'string', enum: ['reply', 'stop'] },
        message: { type: 'string' },
        sessionId: { type: 'string' },
      },
      ['requestId', 'action', 'message'],
      async (args) => {
        return await this.resolveRequest({
          requestId: String(args.requestId),
          action: args.action === 'stop' ? 'stop' : 'reply',
          message: String(args.message),
          ...(typeof args.sessionId === 'string' ? { sessionId: args.sessionId } : {}),
        })
      },
    )

    jsonTool(
      'superagent_dispatch_task',
      'Dispatch a genuinely new structured Mandate to a target workspace Worker session (Orchestrator enabled by default). For follow-ups/updates to an existing task/Issue, use superagent_attach_session instead. When the input contains multiple independent, weakly coupled sub-requirements with disjoint files/modules, call this tool once per unit with mode="new" to run them in parallel; do not hard-split strongly dependent or file-overlapping work.',
      {
        requestId: { type: 'string' },
        workspaceId: { type: 'string' },
        title: { type: 'string' },
        goal: { type: 'string' },
        entities: { type: 'array', items: { type: 'string' } },
        mandate: { type: 'string' },
        mode: { type: 'string', enum: ['new', 'continue'] },
        sessionId: { type: 'string' },
        useOrchestrator: { type: 'boolean' },
      },
      ['requestId', 'workspaceId', 'title', 'mandate'],
      async (args) => {
        const entities = Array.isArray(args.entities)
          ? args.entities.filter((x): x is string => typeof x === 'string')
          : undefined
        const res = await this.dispatchTask({
          requestId: String(args.requestId),
          workspaceId: String(args.workspaceId),
          title: String(args.title),
          ...(typeof args.goal === 'string' ? { goal: args.goal } : {}),
          ...(entities ? { entities } : {}),
          mandate: String(args.mandate),
          mode: args.mode === 'continue' ? 'continue' : 'new',
          ...(typeof args.sessionId === 'string' ? { sessionId: args.sessionId } : {}),
          ...(typeof args.useOrchestrator === 'boolean' ? { useOrchestrator: args.useOrchestrator } : {}),
        })
        return res
      },
    )

    jsonTool(
      'superagent_steer_session',
      'Send a concise follow-up instruction into an existing Worker session.',
      { sessionId: { type: 'string' }, message: { type: 'string' } },
      ['sessionId', 'message'],
      async (args) => {
        await this.steerSession(String(args.sessionId), String(args.message))
        return { ok: true }
      },
    )

    jsonTool(
      'superagent_read_session_status',
      'Read current status, phase, pending questions, and latest summary of a managed Worker session.',
      { sessionId: { type: 'string' } },
      ['sessionId'],
      async (args) => {
        const session = this.store.getSession(String(args.sessionId))
        if (!session) return { ok: false, error: 'session not found' }
        const openQuestions = this.store.data.questions.filter(q => q.sessionId === session.id && isQuestionOpen(q.state))
        return { ok: true, session, openQuestions }
      },
    )

    jsonTool(
      'superagent_triage_question',
      'Resolve or escalate a triaging Worker ask_user question. Use action="answer" ONLY when directly answered by the original request with zero security risk; otherwise use action="escalate" with a recommendedOption.',
      {
        questionId: { type: 'string' },
        action: { type: 'string', enum: ['answer', 'escalate'] },
        selectedOption: { type: 'string' },
        customText: { type: 'string' },
        reason: { type: 'string' },
      },
      ['questionId', 'action'],
      async (args) => {
        const qid = String(args.questionId)
        const action = String(args.action)
        const reason = typeof args.reason === 'string' ? args.reason : undefined
        if (action === 'answer') {
          const record = this.store.data.questions.find(q => q.id === qid)
          if (!record) return { ok: false, error: 'question not found' }
          const firstItem = record.items[0]
          if (!firstItem) return { ok: false, error: 'empty question' }
          const selected = typeof args.selectedOption === 'string' && args.selectedOption ? [args.selectedOption] : []
          const custom = typeof args.customText === 'string' ? args.customText : undefined
          const res = await this.questions.answer(qid, {
            answers: [{ id: firstItem.id, selected, ...(custom ? { custom } : {}) }],
          }, 'router', reason)
          return res.ok ? { ok: true, state: res.question.state } : res
        }
        const esc = this.questions.escalate(
          qid,
          typeof args.selectedOption === 'string' ? args.selectedOption : undefined,
          reason,
        )
        return esc ? { ok: true, state: esc.state } : { ok: false, error: 'cannot escalate question' }
      },
    )
    } catch (err) {
      for (const d of cleanups.slice().reverse()) {
        try { d() } catch { /* ignore */ }
      }
      throw err
    }

    let disposed = false
    const disposeAll = () => {
      if (disposed) return
      disposed = true
      for (const d of cleanups.slice().reverse()) {
        try { d() } catch { /* ignore */ }
      }
      this.routerToolDisposers.delete(agent)
      this.routerBound.delete(agent)
      if (agentBox[ROUTER_TOOLS_DISPOSE_SYM] === disposeAll) {
        delete agentBox[ROUTER_TOOLS_DISPOSE_SYM]
      }
    }
    this.routerToolDisposers.set(agent, disposeAll)
    agentBox[ROUTER_TOOLS_DISPOSE_SYM] = disposeAll
  }

  /** Submit a new user request card from the Dashboard composer. */
  async submitRequest(input: {
    text: string
    workspaceId?: string
    targetSessionId?: string
    targetTrackId?: string
    targetSpec?: string
    targetRepos?: string[]
    issuePolicy?: IssuePolicy
    projectSlug?: string
    issueTitle?: string
    issueLabels?: string[]
    sourceTrigger?: SourceTriggerMeta
    forceNew?: boolean
    forceOrchestrator?: boolean
    mode?: 'fast' | 'wayfinder'
    attachments?: PromptImageRef[]
    requestedSkills?: string[]
  }): Promise<UserRequestCard> {
    const attachments = Array.isArray(input.attachments) ? [...input.attachments] : []
    const text = input.text.trim() || (attachments.length > 0 ? '请查看并处理这些图片。' : '')
    if (!text) throw new Error('Request text cannot be empty')
    const hasSkillHint = (Array.isArray(input.requestedSkills) && input.requestedSkills.length > 0)
      || /(?:^|\s)\/[A-Za-z0-9][A-Za-z0-9-]*(?=$|[\s，。,.!?！？；;：:（）()])/.test(text)
    const requestedSkills = hasSkillHint
      ? await this.resolveRequestedSkills(text, input.requestedSkills)
      : []
    const now = Date.now()
    const targetRepos = Array.isArray(input.targetRepos)
      ? input.targetRepos.map(r => r.trim()).filter(Boolean)
      : undefined
    const card: UserRequestCard = {
      id: newId('req'),
      text,
      ...(input.workspaceId ? { requestedWorkspaceId: input.workspaceId } : {}),
      ...(input.targetSpec ? { targetSpec: input.targetSpec } : {}),
      ...(targetRepos && targetRepos.length > 0 ? { targetRepos } : {}),
      ...(input.issuePolicy ? { issuePolicy: input.issuePolicy } : {}),
      ...(input.projectSlug ? { projectSlug: input.projectSlug } : {}),
      ...(input.issueTitle ? { issueTitle: input.issueTitle } : {}),
      ...(input.issueLabels ? { issueLabels: input.issueLabels } : {}),
      ...(input.sourceTrigger ? { sourceTrigger: input.sourceTrigger } : {}),
      ...(input.forceOrchestrator !== undefined ? { forceOrchestrator: input.forceOrchestrator } : {}),
      mode: input.mode === 'wayfinder' ? 'wayfinder' : 'fast',
      state: 'queued',
      createdAt: now,
      updatedAt: now,
      dispatchIds: [],
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(requestedSkills.length > 0 ? { requestedSkills } : {}),
    }
    this.store.addRequest(card)
    this.telemetry.emit({
      event: 'request.created',
      requestId: card.id,
      workerId: input.workspaceId,
      data: { mode: card.mode, length: text.length, targetSpec: input.targetSpec },
    })

    // L0 explicit anchor: pinned session or `#T-n` directly attaches to that ticket.
    if (!input.forceNew) {
      const explicitKey = extractExplicitTicketKey(text)
      const explicitTarget = input.targetSessionId
        ? this.store.getSession(input.targetSessionId)
        : (explicitKey ? this.store.getSessionByTicketKey(explicitKey) : undefined)
      if (explicitTarget) {
        card.explicitTicketKey = explicitTarget.ticketKey
        card.state = 'routing'
        card.updatedAt = Date.now()
        this.store.save()
        await this.attachToSession({
          requestId: card.id,
          sessionId: explicitTarget.id,
          message: text,
        })
        return card
      }

      // L0b explicit Issue/Track anchor: targetTrackId or `#TRK-n` in text.
      const trkMatch = text.match(/#?(TRK-\d+)\b/i)
      const requestedTrackId = input.targetTrackId?.trim() || trkMatch?.[1]?.toUpperCase()
      const explicitTrack = requestedTrackId ? this.store.getTrack(requestedTrackId) : undefined
      if (explicitTrack) {
        card.trackId = explicitTrack.id
        card.state = 'routing'
        card.updatedAt = Date.now()
        this.recordTrackFollowUp(explicitTrack.id, text)
        this.store.save()
        const linked = this.store.data.sessions.filter(
          s => s.trackId === explicitTrack.id || explicitTrack.sessionIds.includes(s.id),
        )
        if (linked.length === 1) {
          await this.attachToSession({
            requestId: card.id,
            sessionId: linked[0].id,
            message: text,
          })
          return card
        }
        if (linked.length > 1) {
          const wantedRepos = (input.targetRepos ?? [])
            .map(r => r.trim().toLowerCase())
            .filter(Boolean)
          const textLower = text.toLowerCase()
          const matched = linked.filter((s) => {
            const ws = this.store.getWorkspace(s.workspaceId)
            const names = [
              s.issue?.repo ? String(s.issue.repo).split('/').pop() : '',
              s.issue?.repo ? String(s.issue.repo) : '',
              ws?.name ?? '',
              s.ticketKey,
            ].map(n => (n ?? '').toLowerCase()).filter(n => n.length >= 3)
            if (wantedRepos.length > 0) {
              const hitWanted = wantedRepos.some((wr) => {
                const wrBase = wr.split('/').pop() ?? wr
                return names.some(n => n === wr || n === wrBase || n.includes(wrBase) || wr.includes(n))
              })
              if (hitWanted) return true
            }
            return wantedRepos.length === 0 && names.some(n => textLower.includes(n))
          })
          if (matched.length > 0) {
            for (const s of matched) {
              await this.attachToSession({
                requestId: card.id,
                sessionId: s.id,
                message: text,
              })
            }
            return card
          }
        }
        await this.routeRequestCard(card, false)
        return card
      }

      // L0c deterministic remote Issue/PR reference anchor (for manual follow-ups).
      if (!input.sourceTrigger) {
        const refs = extractRemoteIssuePrRefs(text)
        if (refs.issueNumbers.length > 0 || refs.prNumbers.length > 0 || refs.urls.length > 0) {
          const scopedRepo = input.targetSpec?.startsWith('gh:')
            ? input.targetSpec.slice(3)
            : input.targetSpec?.startsWith('gl:')
              ? input.targetSpec.slice(3)
              : refs.repos[0]
          const refTrack = this.store.findTrackByRemoteRef({
            ...(input.targetSpec?.startsWith('gh:') ? { provider: 'github' as const } : {}),
            ...(input.targetSpec?.startsWith('gl:') ? { provider: 'gitlab' as const } : {}),
            ...(scopedRepo ? { repo: scopedRepo } : {}),
            ...(refs.issueNumbers.length > 0 ? { issueNumbers: refs.issueNumbers } : {}),
            ...(refs.prNumbers.length > 0 ? { prNumber: refs.prNumbers[0] } : {}),
            ...(refs.urls.length > 0 ? { url: refs.urls[0] } : {}),
          })
          if (refTrack) {
            card.trackId = refTrack.id
            card.state = 'routing'
            card.updatedAt = Date.now()
            this.recordTrackFollowUp(refTrack.id, text)
            this.store.addEval({
              id: newId('ev'),
              decision: 'attach',
              rule: 'dedup-remote-ref',
              reason: `命中已有远端引用，复用本地追踪 ${refTrack.id}`,
              requestId: card.id,
              trackId: refTrack.id,
              createdAt: Date.now(),
            })
            this.store.save()
            const linked = this.store.data.sessions.filter(
              s => s.trackId === refTrack.id || refTrack.sessionIds.includes(s.id),
            )
            if (linked.length === 1) {
              await this.attachToSession({
                requestId: card.id,
                sessionId: linked[0].id,
                message: text,
              })
              return card
            }
            await this.routeRequestCard(card, false)
            return card
          }
        }
      }
    }

    const firstLine = text.split('\n')[0].slice(0, 64)

    // Greenfield new project: local mkdir + git init + local Track (zero external dependency).
    if (input.targetSpec === 'new-project') {
      const { cwd, slug } = await provisionNewProjectDir(
        this.settings.newProjectRoot,
        input.projectSlug || firstLine,
        `project-${this.store.data.nextTicketSeq ?? 1}`,
      )
      const ws = this.ensureWorkspaceForPath(cwd, slug, false)
      const track = createLocalTrack(this.settings.tracksDir, {
        id: this.store.allocateTrackId(),
        title: firstLine,
        requirement: text,
        mode: 'new-project',
        repos: [],
      })
      this.store.upsertTrack(track)
      card.requestedWorkspaceId = ws.id
      card.trackId = track.id
      card.updatedAt = Date.now()
      this.store.addEval({
        id: newId('ev'),
        decision: 'accept',
        rule: 'greenfield-init',
        reason: `新建空白项目 ${cwd}（git init），绑定本地 ${track.id}`,
        requestId: card.id,
        trackId: track.id,
        createdAt: Date.now(),
      })
      await this.routeRequestCard(card, true)
      return card
    }

    // Temporary scratch sandbox: isolated dir without git repo + local Track.
    if (input.targetSpec === 'scratch') {
      const scratchKey = `SCRATCH-${this.store.data.nextTicketSeq ?? 1}`
      const { cwd } = provisionScratchDir(this.settings.scratchRoot, scratchKey)
      const ws = this.ensureWorkspaceForPath(cwd, `scratch-${scratchKey.toLowerCase()}`, false)
      const track = createLocalTrack(this.settings.tracksDir, {
        id: this.store.allocateTrackId(),
        title: firstLine,
        requirement: text,
        mode: 'scratch',
        repos: [],
      })
      this.store.upsertTrack(track)
      card.requestedWorkspaceId = ws.id
      card.trackId = track.id
      card.updatedAt = Date.now()
      this.store.addEval({
        id: newId('ev'),
        decision: 'accept',
        rule: 'scratch-init',
        reason: `分配临时沙箱 ${cwd}（无 Git 仓），绑定本地 ${track.id}`,
        requestId: card.id,
        trackId: track.id,
        createdAt: Date.now(),
      })
      await this.routeRequestCard(card, true)
      return card
    }

    // Cross-repo multi-workspace demand: coordinate via ONE local Track (no external Epic required).
    if (targetRepos && targetRepos.length >= 2) {
      await this.executeCrossRepoLocalTrack(card, targetRepos)
      return card
    }

    // Single GitHub repo explicitly selected via targetSpec `gh:<owner>/<repo>`.
    const explicitGitHubRepo = input.targetSpec?.startsWith('gh:')
      ? input.targetSpec.slice(3)
      : undefined
    if (explicitGitHubRepo) {
      await this.handleSingleGitHubRepoRequest(card, explicitGitHubRepo)
      return card
    }

    // Single GitLab repo explicitly selected via targetSpec or targetRepos.
    const explicitRepo = input.targetSpec?.startsWith('gl:')
      ? input.targetSpec.slice(3)
      : (targetRepos && targetRepos.length === 1 ? targetRepos[0] : undefined)
    if (explicitRepo) {
      await this.handleSingleGitLabRepoRequest(card, explicitRepo)
      return card
    }

    // Natural-language LLM repo matching (only when user has enabled GitHub/GitLab repos and no explicit workspaceId).
    const MAX_CLARIFY_CANDIDATES = 5
    const enabledRepos: Array<GitLabRepoMonitor | GitHubRepoMonitor> = []
    const seenEnabled = new Set<string>()
    for (const r of [...this.store.data.gitlabRepos.filter(x => x.enabled), ...this.store.data.githubRepos.filter(x => x.enabled)]) {
      const key = r.repo.toLowerCase()
      if (!key || seenEnabled.has(key)) continue
      seenEnabled.add(key)
      enabledRepos.push(r)
    }
    if (!input.workspaceId && (!input.targetSpec || input.targetSpec === 'auto') && enabledRepos.length > 0 && !input.forceNew) {
      const fuzzyHits = matchGitLabReposFuzzy(text, enabledRepos)
      const llmMatch = await this.resolveReposWithLlm(text, enabledRepos)
      if (llmMatch) {
        const cleanReason = cleanRouterReason(llmMatch.reason)
        if (llmMatch.decision === 'single' && llmMatch.repos.length === 1 && llmMatch.confidence >= 0.65) {
          this.store.addEval({
            id: newId('ev'),
            decision: 'accept',
            rule: 'llm-repo-match',
            reason: `LLM 识别目标仓库：${llmMatch.repos[0]}（${llmMatch.model}${cleanReason ? `，${cleanReason}` : ''}）`,
            requestId: card.id,
            createdAt: Date.now(),
          })
          await this.handleSingleRepoByProvider(card, llmMatch.repos[0])
          return card
        }
        if (llmMatch.decision === 'multi' && llmMatch.repos.length >= 2 && llmMatch.confidence >= 0.75) {
          this.store.addEval({
            id: newId('ev'),
            decision: 'accept',
            rule: 'llm-repo-match-cross',
            reason: `LLM 识别跨仓目标：${llmMatch.repos.join(' / ')}（${llmMatch.model}${cleanReason ? `，${cleanReason}` : ''}）`,
            requestId: card.id,
            createdAt: Date.now(),
          })
          await this.executeCrossRepoLocalTrack(card, llmMatch.repos)
          return card
        }
        if (fuzzyHits.length === 1) {
          const hitRepo = fuzzyHits[0].repo
          this.store.addEval({
            id: newId('ev'),
            decision: 'accept',
            rule: 'keyword-repo-match',
            reason: `关键词命中已监控仓库：${hitRepo}（LLM 未给出确定单仓，按关键词兜底）`,
            requestId: card.id,
            createdAt: Date.now(),
          })
          await this.handleSingleRepoByProvider(card, hitRepo)
          return card
        }
        const candidates = Array.from(new Set([
          ...(llmMatch.candidates.length > 0 ? llmMatch.candidates : llmMatch.repos),
          ...fuzzyHits.map(h => h.repo),
        ])).slice(0, MAX_CLARIFY_CANDIDATES)
        card.state = 'clarifying'
        card.repoClarifyCandidates = candidates
        if (llmMatch.decision === 'scratch') {
          card.routerNote = `LLM 判断更像临时沙箱任务${cleanReason ? `：${cleanReason}` : ''}（可点选「临时沙箱」或搜索指定仓库）`
        } else if (llmMatch.decision === 'new_project') {
          card.routerNote = `LLM 判断更像新建空白项目${cleanReason ? `：${cleanReason}` : ''}（可点选「新建空白项目」或搜索指定仓库）`
        } else if (candidates.length > 0) {
          card.routerNote = `LLM 筛选出 ${candidates.length} 个候选仓库${cleanReason ? `：${cleanReason}` : ''}，请点选确认（支持多选跨仓）`
        } else {
          card.routerNote = `LLM 未能匹配到已监控仓库${cleanReason ? `：${cleanReason}` : ''}，请搜索仓库或选择新建项目/沙箱`
        }
        card.updatedAt = Date.now()
        this.store.addEval({
          id: newId('ev'),
          decision: 'pending',
          rule: 'llm-clarify-repo',
          reason: `LLM（${llmMatch.model}）返回 ${llmMatch.decision}（conf=${llmMatch.confidence.toFixed(2)}，候选 ${candidates.length} 个）${cleanReason ? `：${cleanReason}` : ''}`,
          requestId: card.id,
          createdAt: Date.now(),
        })
        this.store.save()
        return card
      }

      const hits = fuzzyHits
      if (hits.length === 1) {
        await this.handleSingleRepoByProvider(card, hits[0].repo)
        return card
      }
      card.state = 'clarifying'
      const fallbackCandidates = hits.length > 1
        ? hits.slice(0, MAX_CLARIFY_CANDIDATES).map(h => h.repo)
        : (enabledRepos.length <= MAX_CLARIFY_CANDIDATES ? enabledRepos.map(r => r.repo) : [])
      card.routerNote = hits.length > 1
        ? `LLM 暂不可用，关键词同时命中 ${fallbackCandidates.join(' / ')}，请点选确认（支持多选跨仓）`
        : 'LLM 暂不可用且关键词未命中已监控仓库，请搜索仓库或选择新建项目/沙箱'
      card.repoClarifyCandidates = fallbackCandidates
      card.updatedAt = Date.now()
      this.store.addEval({
        id: newId('ev'),
        decision: 'pending',
        rule: 'clarify-repo',
        reason: `需求仓库模糊，已挂起等待人工确认（候选 ${card.repoClarifyCandidates.length} 个）`,
        requestId: card.id,
        createdAt: Date.now(),
      })
      this.store.save()
      return card
    }

    await this.routeRequestCard(card, input.forceNew === true)
    return card
  }

  /** Validate and durably admit browser-pasted images through the host attachment store. */
  async savePromptImages(raw: unknown): Promise<PromptImageRef[]> {
    return await admitPromptImages(this.ctx, raw)
  }

  private ensureWorkspaceForPath(cwd: string, name: string, worktreeIsolation: boolean): WorkspaceConfig {
    const existing = this.store.getWorkspaceByCwd(cwd)
    if (existing) return existing
    const now = Date.now()
    return this.store.upsertWorkspace({
      id: `ws_${randomUUID().slice(0, 8)}`,
      name,
      cwd,
      description: '',
      tags: [],
      defaultOrchestrator: this.settings.defaultWorkerOrchestrator,
      orchestratorCombo: this.settings.defaultOrchestratorCombo,
      maxConcurrency: this.settings.maxConcurrentWorkers,
      worktreeIsolation,
      createdAt: now,
      updatedAt: now,
    })
  }

  private async executeCrossRepoLocalTrack(card: UserRequestCard, repos: string[]): Promise<void> {
    const firstLine = card.text.split('\n')[0].slice(0, 64)
    const track = createLocalTrack(this.settings.tracksDir, {
      id: this.store.allocateTrackId(),
      title: firstLine,
      requirement: card.text,
      mode: 'cross-repo',
      repos,
    })
    this.store.upsertTrack(track)
    card.trackId = track.id
    card.targetRepos = repos
    card.state = 'routing'
    card.updatedAt = Date.now()
    this.store.addEval({
      id: newId('ev'),
      decision: 'accept',
      rule: 'cross-repo-local-track',
      reason: `跨仓需求创建本地主追踪 ${track.id}（${repos.join(', ')}），零外部 Epic 依赖`,
      requestId: card.id,
      trackId: track.id,
      createdAt: Date.now(),
    })

    let dispatchedCount = 0
    for (const repoName of repos) {
      const monitor = this.store.data.gitlabRepos.find(r => r.repo.toLowerCase() === repoName.toLowerCase())
        ?? this.store.data.githubRepos.find(r => r.repo.toLowerCase() === repoName.toLowerCase())
      if (!monitor?.localPath) continue
      const ws = this.ensureWorkspaceForPath(monitor.localPath, repoName.split('/').pop() ?? repoName, this.settings.defaultWorktreeIsolation)
      try {
        const res = await this.dispatchTask({
          requestId: card.id,
          workspaceId: ws.id,
          title: `[${track.id}] ${firstLine}`,
          goal: firstLine,
          mandate: `Cross-repo local track: ${track.id}\nShared Track file: ${track.trackFile}\nAll target repos: ${repos.join(', ')}\nYour repo: ${repoName}\n\nRequirement:\n${card.text}`,
          mode: 'new',
          trackId: track.id,
          targetMode: 'worktree',
        })
        if (res.ok) dispatchedCount++
      } catch (err) {
        this.ctx.logger?.warn?.(`dsh-superagent: cross-repo dispatch failed for ${repoName}: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    card.routerNote = dispatchedCount > 0
      ? `本地跨仓追踪 ${track.id}：已派发 ${dispatchedCount}/${repos.length} 个仓库子任务`
      : `已创建本地跨仓追踪 ${track.id}（未找到可派工本地路径）`
    if (dispatchedCount === 0) card.state = 'failed'
    else if (card.state === 'routing') card.state = 'dispatched'
    this.store.save()
  }

  private async handleSingleGitLabRepoRequest(card: UserRequestCard, repoName: string): Promise<void> {
    const monitor = this.store.data.gitlabRepos.find(r => r.repo.toLowerCase() === repoName.toLowerCase())
    const firstLine = card.text.split('\n')[0].slice(0, 64)
    const trigger = card.sourceTrigger
    const wantsIssue = card.issuePolicy === 'force_new' || card.issuePolicy === 'issue_only'
    card.targetRepos = [repoName]

    if (wantsIssue) {
      const existing = await this.collectExistingIssuesForRepo('gitlab', repoName)
      const plan = await this.planRequirementSplitWithLlm(card, 'gitlab', repoName, existing)
      if (plan) {
        await this.applyRequirementSplitPlan(card, 'gitlab', repoName, plan, monitor?.localPath)
        return
      }
    }

    if (!wantsIssue) {
      const refs = extractRemoteIssuePrRefs(card.text)
      const existingTrack = this.store.findTrackByRemoteRef({
        provider: 'gitlab',
        repo: repoName,
        ...(trigger?.trackIdHint ? { trackId: trigger.trackIdHint } : {}),
        ...(trigger?.ticketKeyHint ? { ticketKey: trigger.ticketKeyHint } : {}),
        ...(trigger?.isPr ? { prNumber: trigger.number, url: trigger.url } : (refs.prNumbers[0] ? { prNumber: refs.prNumbers[0] } : {})),
        issueNumbers: [
          ...(trigger && !trigger.isPr ? [trigger.number] : []),
          ...(trigger?.linkedIssueNumbers ?? []),
          ...refs.issueNumbers,
        ],
      })
      if (existingTrack) {
        card.trackId = existingTrack.id
        if (monitor?.localPath) {
          const ws = this.ensureWorkspaceForPath(monitor.localPath, repoName.split('/').pop() ?? repoName, this.settings.defaultWorktreeIsolation)
          card.requestedWorkspaceId = ws.id
        }
        this.recordTrackFollowUp(existingTrack.id, card.text)
        this.store.addEval({
          id: newId('ev'),
          decision: 'attach',
          rule: 'dedup-remote-ref',
          reason: `GitLab 引用匹配已有追踪 ${existingTrack.id} → ${repoName}`,
          requestId: card.id,
          trackId: existingTrack.id,
          ...(trigger ? { issueRef: `${repoName}#${trigger.number}` } : {}),
          createdAt: Date.now(),
        })
        const linked = this.store.data.sessions.filter(
          s => s.trackId === existingTrack.id || existingTrack.sessionIds.includes(s.id),
        )
        if (linked.length === 1) {
          await this.attachToSession({
            requestId: card.id,
            sessionId: linked[0].id,
            message: card.text,
          })
          return
        }
        await this.routeRequestCard(card, false, existingTrack.issues[0])
        return
      }
      if (monitor?.localPath) {
        const ws = this.ensureWorkspaceForPath(monitor.localPath, repoName.split('/').pop() ?? repoName, this.settings.defaultWorktreeIsolation)
        card.requestedWorkspaceId = ws.id
      }
      const triggerIssueLink: GitLabIssueLink | undefined = trigger && !trigger.isPr
        ? { repo: repoName, iid: trigger.number, title: trigger.title, url: trigger.url, provider: 'gitlab', kind: 'issue', author: trigger.author, authorRole: trigger.authorRole }
        : undefined
      if (!card.sourceTrigger && card.issuePolicy !== 'force_new') {
        const existing = await this.collectExistingIssuesForRepo('gitlab', repoName)
        const plan = await this.planRequirementSplitWithLlm(card, 'gitlab', repoName, existing)
        if (plan && (plan.subRequirements.length >= 2 || plan.subRequirements[0]?.action === 'update')) {
          await this.applyRequirementSplitPlan(card, 'gitlab', repoName, plan, monitor?.localPath)
          return
        }
      }
      await this.routeRequestCard(card, false, triggerIssueLink)
      return
    }

    const track = createLocalTrack(this.settings.tracksDir, {
      id: this.store.allocateTrackId(),
      title: firstLine,
      requirement: card.text,
      mode: 'single',
      repos: [repoName],
    })
    this.store.upsertTrack(track)
    card.trackId = track.id

    let createdIssue: GitLabIssueLink | undefined
    if (wantsIssue && this.isGitLabConfigured()) {
      try {
        const created = await createGitLabIssue(this.getGitLabClientOptions(), repoName, {
          title: card.issueTitle?.trim() || firstLine,
          description: `${card.text}\n\nLocal Track: \`${track.id}\``,
          labels: card.issueLabels ?? this.settings.gitlabIssueLabels.split(',').map(s => s.trim()).filter(Boolean),
        })
        createdIssue = { repo: repoName, iid: created.iid, title: created.title, url: created.webUrl }
        track.issues.push(createdIssue)
        syncLocalTrackFile(track, this.store.data.sessions)
        this.store.upsertTrack(track)
        card.issueRefs = [`${repoName}#${created.iid}`]
        this.store.markNoteSeen(`gl:${repoName}#${created.iid}:issue`)
      } catch (err) {
        this.ctx.logger?.warn?.(`dsh-superagent: createGitLabIssue failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (card.issuePolicy === 'issue_only') {
      card.state = 'done'
      card.completedAt = Date.now()
      card.routerNote = createdIssue
        ? `仅创建 GitLab Issue ${repoName}#${createdIssue.iid}（未自动执行）`
        : `已记录本地 ${track.id}（GitLab 未配置或创建失败）`
      this.store.addEval({
        id: newId('ev'),
        decision: 'pending',
        rule: 'issue-only',
        reason: card.routerNote,
        requestId: card.id,
        trackId: track.id,
        issueRef: createdIssue ? `${repoName}#${createdIssue.iid}` : undefined,
        createdAt: Date.now(),
      })
      this.store.save()
      return
    }

    if (monitor?.localPath) {
      const ws = this.ensureWorkspaceForPath(monitor.localPath, repoName.split('/').pop() ?? repoName, this.settings.defaultWorktreeIsolation)
      card.requestedWorkspaceId = ws.id
    }
    this.store.addEval({
      id: newId('ev'),
      decision: 'accept',
      rule: 'local-track',
      reason: `本地追踪 ${track.id} → ${repoName}${createdIssue ? ` (Issue #${createdIssue.iid})` : ''}`,
      requestId: card.id,
      trackId: track.id,
      issueRef: createdIssue ? `${repoName}#${createdIssue.iid}` : undefined,
      createdAt: Date.now(),
    })
    await this.routeRequestCard(card, true, createdIssue)
  }

  private async handleSingleGitHubRepoRequest(card: UserRequestCard, repoName: string): Promise<void> {
    const monitor = this.store.data.githubRepos.find(r => r.repo.toLowerCase() === repoName.toLowerCase())
    const firstLine = card.text.split('\n')[0].slice(0, 64)
    const trigger = card.sourceTrigger
    const wantsIssue = card.issuePolicy === 'force_new' || card.issuePolicy === 'issue_only'
    card.targetRepos = [repoName]

    if (wantsIssue) {
      const existing = await this.collectExistingIssuesForRepo('github', repoName)
      const plan = await this.planRequirementSplitWithLlm(card, 'github', repoName, existing)
      if (plan) {
        await this.applyRequirementSplitPlan(card, 'github', repoName, plan, monitor?.localPath)
        return
      }
    }

    if (!wantsIssue) {
      const refs = extractRemoteIssuePrRefs(card.text)
      const existingTrack = this.store.findTrackByRemoteRef({
        provider: 'github',
        repo: repoName,
        ...(trigger?.trackIdHint ? { trackId: trigger.trackIdHint } : {}),
        ...(trigger?.ticketKeyHint ? { ticketKey: trigger.ticketKeyHint } : {}),
        ...(trigger?.isPr ? { prNumber: trigger.number, url: trigger.url } : (refs.prNumbers[0] ? { prNumber: refs.prNumbers[0] } : {})),
        issueNumbers: [
          ...(trigger && !trigger.isPr ? [trigger.number] : []),
          ...(trigger?.linkedIssueNumbers ?? []),
          ...refs.issueNumbers,
        ],
      })
      if (existingTrack) {
        card.trackId = existingTrack.id
        if (monitor?.localPath) {
          const ws = this.ensureWorkspaceForPath(monitor.localPath, repoName.split('/').pop() ?? repoName, this.settings.defaultWorktreeIsolation)
          card.requestedWorkspaceId = ws.id
        }
        if (trigger) {
          await this.attachTriggerMetadataToTrack(existingTrack, trigger)
        }
        this.recordTrackFollowUp(existingTrack.id, card.text)
        this.store.addEval({
          id: newId('ev'),
          decision: 'attach',
          rule: 'dedup-remote-ref',
          reason: `GitHub 引用匹配已有追踪 ${existingTrack.id} → ${repoName}${trigger ? ` (#${trigger.number})` : ''}`,
          requestId: card.id,
          trackId: existingTrack.id,
          ...(trigger ? { issueRef: `${repoName}#${trigger.number}` } : {}),
          createdAt: Date.now(),
        })
        const linked = this.store.data.sessions.filter(
          s => s.trackId === existingTrack.id || existingTrack.sessionIds.includes(s.id),
        )
        if (linked.length === 1) {
          await this.attachToSession({
            requestId: card.id,
            sessionId: linked[0].id,
            message: card.text,
          })
          return
        }
        const existingIssue = existingTrack.issues.find(i => i.kind !== 'pr') ?? existingTrack.issues[0]
        await this.routeRequestCard(card, false, existingIssue)
        return
      }
      if (monitor?.localPath) {
        const ws = this.ensureWorkspaceForPath(monitor.localPath, repoName.split('/').pop() ?? repoName, this.settings.defaultWorktreeIsolation)
        card.requestedWorkspaceId = ws.id
      }
      const triggerIssueLink: GitLabIssueLink | undefined = trigger
        ? {
          repo: repoName,
          iid: trigger.isPr ? (trigger.linkedIssueNumbers?.[0] ?? trigger.number) : trigger.number,
          title: trigger.title,
          url: trigger.isPr && trigger.linkedIssueNumbers?.[0]
            ? `${normalizeGitHubHost(this.settings.githubHost)}/${repoName}/issues/${trigger.linkedIssueNumbers[0]}`
            : trigger.url,
          provider: 'github',
          kind: trigger.isPr && !trigger.linkedIssueNumbers?.[0] ? 'pr' : 'issue',
          author: trigger.author,
          authorRole: trigger.authorRole,
        }
        : undefined
      if (!card.sourceTrigger && card.issuePolicy !== 'force_new') {
        const existing = await this.collectExistingIssuesForRepo('github', repoName)
        const plan = await this.planRequirementSplitWithLlm(card, 'github', repoName, existing)
        if (plan && (plan.subRequirements.length >= 2 || plan.subRequirements[0]?.action === 'update')) {
          await this.applyRequirementSplitPlan(card, 'github', repoName, plan, monitor?.localPath)
          return
        }
      }
      await this.routeRequestCard(card, false, triggerIssueLink)
      return
    }

    const track = createLocalTrack(this.settings.tracksDir, {
      id: this.store.allocateTrackId(),
      title: firstLine,
      requirement: card.text,
      mode: 'single',
      repos: [repoName],
    })
    this.store.upsertTrack(track)
    card.trackId = track.id

    let createdIssue: GitLabIssueLink | undefined
    if (wantsIssue && this.isGitHubConfigured()) {
      try {
        const baseLabels = card.issueLabels ?? this.settings.githubIssueLabels.split(',').map(s => s.trim()).filter(Boolean)
        const withTrackLabel = [...new Set([...baseLabels, formatTrackLabel(track.id)])]
        const created = await createGitHubIssue(this.getGitHubClientOptions(), repoName, {
          title: card.issueTitle?.trim() || firstLine,
          description: `${card.text}\n\nLocal Track: \`${track.id}\``,
          labels: withTrackLabel,
        })
        createdIssue = { repo: repoName, iid: created.number, title: created.title, url: created.webUrl, provider: 'github', kind: 'issue' }
        track.issues.push(createdIssue)
        syncLocalTrackFile(track, this.store.data.sessions)
        this.store.upsertTrack(track)
        card.issueRefs = [`${repoName}#${created.number}`]
        this.store.markNoteSeen(`gh:${repoName}#${created.number}:issue`)
      } catch (err) {
        this.ctx.logger?.warn?.(`dsh-superagent: createGitHubIssue failed: ${err instanceof Error ? err.message : String(err)}`)
      }
    }

    if (card.issuePolicy === 'issue_only') {
      card.state = 'done'
      card.completedAt = Date.now()
      card.routerNote = createdIssue
        ? `仅创建 GitHub Issue ${repoName}#${createdIssue.iid}（未自动执行）`
        : `已记录本地 ${track.id}（GitHub 未配置或创建失败）`
      this.store.addEval({
        id: newId('ev'),
        decision: 'pending',
        rule: 'issue-only',
        reason: card.routerNote,
        requestId: card.id,
        trackId: track.id,
        issueRef: createdIssue ? `${repoName}#${createdIssue.iid}` : undefined,
        createdAt: Date.now(),
      })
      this.store.save()
      return
    }

    if (monitor?.localPath) {
      const ws = this.ensureWorkspaceForPath(monitor.localPath, repoName.split('/').pop() ?? repoName, this.settings.defaultWorktreeIsolation)
      card.requestedWorkspaceId = ws.id
    }
    this.store.addEval({
      id: newId('ev'),
      decision: 'accept',
      rule: 'local-track',
      reason: `本地追踪 ${track.id} → ${repoName}${createdIssue ? ` (GitHub Issue #${createdIssue.iid})` : ''}`,
      requestId: card.id,
      trackId: track.id,
      issueRef: createdIssue ? `${repoName}#${createdIssue.iid}` : undefined,
      createdAt: Date.now(),
    })
    await this.routeRequestCard(card, true, createdIssue)
  }

  /** Resolve a user's single or multi-select repo clarification click. */
  async confirmRepoForRequest(params: {
    requestId: string
    targets: string[]
    note?: string
    images?: PromptImageRef[]
  }): Promise<Record<string, unknown>> {
    const req = this.store.data.requests.find(r => r.id === params.requestId)
    if (!req) return { ok: false, error: `Request ${params.requestId} not found` }
    const cleaned = params.targets.map(t => t.trim()).filter(Boolean)
    if (cleaned.length === 0) return { ok: false, error: 'Select at least one target' }
    if (params.note?.trim()) {
      req.text = `${req.text.trim()}\n\n[补充说明]\n${params.note.trim()}`
      const noteSkills = await this.resolveRequestedSkills(params.note.trim(), req.requestedSkills)
      if (noteSkills.length > 0) req.requestedSkills = noteSkills
    }
    if (Array.isArray(params.images) && params.images.length > 0) {
      req.attachments = [...(req.attachments ?? []), ...params.images]
    }
    req.repoClarifyCandidates = undefined
    req.updatedAt = Date.now()

    if (cleaned.length === 1 && cleaned[0] === 'new-project') {
      const firstLine = req.text.split('\n')[0].slice(0, 64)
      const { cwd, slug } = await provisionNewProjectDir(this.settings.newProjectRoot, firstLine)
      const ws = this.ensureWorkspaceForPath(cwd, slug, false)
      const track = createLocalTrack(this.settings.tracksDir, { id: this.store.allocateTrackId(), title: firstLine, requirement: req.text, mode: 'new-project', repos: [] })
      this.store.upsertTrack(track)
      req.requestedWorkspaceId = ws.id
      req.trackId = track.id
      this.store.addEval({ id: newId('ev'), decision: 'accept', rule: 'repo-confirmed', reason: `确认新建空白项目 ${cwd} (${track.id})`, requestId: req.id, trackId: track.id, createdAt: Date.now() })
      await this.routeRequestCard(req, true)
      return { ok: true, trackId: track.id }
    }

    if (cleaned.length === 1 && cleaned[0] === 'scratch') {
      const firstLine = req.text.split('\n')[0].slice(0, 64)
      const scratchKey = `SCRATCH-${this.store.data.nextTicketSeq ?? 1}`
      const { cwd } = provisionScratchDir(this.settings.scratchRoot, scratchKey)
      const ws = this.ensureWorkspaceForPath(cwd, `scratch-${scratchKey.toLowerCase()}`, false)
      const track = createLocalTrack(this.settings.tracksDir, { id: this.store.allocateTrackId(), title: firstLine, requirement: req.text, mode: 'scratch', repos: [] })
      this.store.upsertTrack(track)
      req.requestedWorkspaceId = ws.id
      req.trackId = track.id
      this.store.addEval({ id: newId('ev'), decision: 'accept', rule: 'repo-confirmed', reason: `确认分配临时沙箱 ${cwd} (${track.id})`, requestId: req.id, trackId: track.id, createdAt: Date.now() })
      await this.routeRequestCard(req, true)
      return { ok: true, trackId: track.id }
    }

    const repos = cleaned.map(t => (t.startsWith('gl:') || t.startsWith('gh:')) ? t.slice(3) : t)
    if (cleaned.length >= 2) {
      await this.executeCrossRepoLocalTrack(req, repos)
      return { ok: true, trackId: req.trackId, repos }
    }
    await this.handleSingleRepoByProvider(req, cleaned[0])
    return { ok: true, trackId: req.trackId, repo: repos[0] }
  }

  /** Collect open + recent existing issues for a repo (remote when configured, local Tracks as fallback/context). */
  private async collectExistingIssuesForRepo(provider: SourceProvider, repoName: string): Promise<ExistingIssueContext[]> {
    const repoLower = repoName.toLowerCase()
    const byKey = new Map<string, ExistingIssueContext>()
    for (const tr of this.store.data.tracks) {
      for (const iss of tr.issues ?? []) {
        if ((iss.provider ?? provider) !== provider) continue
        if (String(iss.repo ?? '').toLowerCase() !== repoLower) continue
        if ((iss.kind ?? 'issue') === 'pr') continue
        const key = String(iss.iid)
        if (byKey.has(key)) continue
        byKey.set(key, {
          repo: repoName,
          iid: iss.iid,
          title: iss.title,
          url: iss.url,
          provider,
          kind: 'issue',
          state: 'open',
          trackId: tr.id,
        })
      }
    }

    let remote: Array<{
      iid: number
      title: string
      body: string
      state: string
      url: string
      labels: string[]
      updatedAt?: string
    }> = []
    try {
      if (provider === 'github' && this.isGitHubConfigured()) {
        const list = await listGitHubIssues(
          { ...this.getGitHubClientOptions(), timeoutMs: 10_000 },
          repoName,
          { state: 'all', perPage: 30 },
        )
        remote = list.map(iss => ({
          iid: iss.number,
          title: iss.title,
          body: iss.body,
          state: iss.state,
          url: iss.htmlUrl,
          labels: iss.labels,
          ...(iss.updatedAt ? { updatedAt: iss.updatedAt } : {}),
        }))
      } else if (provider === 'gitlab' && this.isGitLabConfigured()) {
        const list = await listGitLabIssues(
          { ...this.getGitLabClientOptions(), timeoutMs: 10_000 },
          repoName,
          { state: 'all', perPage: 30 },
        )
        remote = list.map(iss => ({
          iid: iss.iid,
          title: iss.title,
          body: iss.description,
          state: iss.state,
          url: iss.webUrl,
          labels: iss.labels,
          ...(iss.updatedAt ? { updatedAt: iss.updatedAt } : {}),
        }))
      }
    } catch (err) {
      this.ctx.logger?.warn?.(`dsh-superagent: list existing issues failed for ${repoName}: ${err instanceof Error ? err.message : String(err)}`)
    }

    for (const r of remote) {
      const prev = byKey.get(String(r.iid))
      byKey.set(String(r.iid), {
        repo: repoName,
        iid: r.iid,
        title: r.title || prev?.title || `Issue #${r.iid}`,
        body: r.body,
        state: r.state,
        url: r.url || prev?.url || '',
        provider,
        kind: 'issue',
        labels: r.labels,
        ...(r.updatedAt ? { updatedAt: r.updatedAt } : {}),
        ...(prev?.trackId ? { trackId: prev.trackId } : {}),
      })
    }

    const isOpen = (state?: string): boolean => {
      const s = String(state ?? 'open').toLowerCase()
      return s === '' || s === 'open' || s === 'opened'
    }
    const ts = (value?: string | number): number => {
      if (typeof value === 'number') return Number.isFinite(value) ? value : 0
      const parsed = Date.parse(String(value ?? ''))
      return Number.isFinite(parsed) ? parsed : 0
    }
    return [...byKey.values()]
      .sort((a, b) => {
        const openDelta = Number(isOpen(b.state)) - Number(isOpen(a.state))
        if (openDelta !== 0) return openDelta
        return ts(b.updatedAt) - ts(a.updatedAt)
      })
      .slice(0, 40)
  }

  private async planRequirementSplitWithLlm(
    card: UserRequestCard,
    provider: SourceProvider,
    repoName: string,
    existingIssues: ExistingIssueContext[],
  ): Promise<RequirementSplitPlan | undefined> {
    const { systemPrompt, userPrompt } = buildRequirementSplitPrompt({
      text: card.text,
      repo: repoName,
      provider,
      existingIssues,
      issuePolicy: card.issuePolicy,
      requestedSkills: card.requestedSkills,
    })
    let res: { text: string; model: string } | undefined
    try {
      res = await this.callHostLlm(userPrompt, systemPrompt, { maxTokens: 2048, timeoutMs: 25_000 })
    } catch (err) {
      this.ctx.logger?.warn?.(`dsh-superagent: requirement split LLM failed: ${err instanceof Error ? err.message : String(err)}`)
      return undefined
    }
    if (!res?.text) return undefined
    const parsed = extractSplitPlanJson(res.text)
    if (!parsed) return undefined
    const plan = normalizeRequirementSplitPlan(parsed, {
      text: card.text,
      repo: repoName,
      provider,
      existingIssues,
      issuePolicy: card.issuePolicy,
      excludeIssueNumbers: card.sourceTrigger && !card.sourceTrigger.isPr ? [card.sourceTrigger.number] : [],
    })
    plan.model = res.model
    return plan
  }

  private findTrackForIssue(provider: SourceProvider, repoName: string, iid: number): LocalTrackRecord | undefined {
    const found = this.store.findTrackByRemoteRef({ provider, repo: repoName, issueNumbers: [iid] })
    if (found) return found
    return this.store.data.tracks.find(t =>
      (t.issues ?? []).some(i =>
        i.iid === iid
        && String(i.repo ?? '').toLowerCase() === repoName.toLowerCase()
        && (i.kind ?? 'issue') !== 'pr',
      ),
    )
  }

  private issueWebUrl(provider: SourceProvider, repoName: string, iid: number): string {
    return provider === 'github'
      ? `${normalizeGitHubHost(this.settings.githubHost)}/${repoName}/issues/${iid}`
      : `${normalizeGitLabHost(this.settings.gitlabHost)}/${repoName}/-/issues/${iid}`
  }

  private issueUpdateComment(card: UserRequestCard, unit: RequirementSplitPlan['subRequirements'][number]): string {
    return [
      '## 需求补充 / 更新（SuperAgent Router）',
      '',
      unit.mandate,
      '',
      `- Request: \`${card.id}\``,
      `- Confidence: ${unit.confidence.toFixed(2)}`,
      `- Reason: ${unit.reason}`,
    ].join('\n')
  }

  private async applyRequirementSplitPlan(
    card: UserRequestCard,
    provider: SourceProvider,
    repoName: string,
    plan: RequirementSplitPlan,
    monitorLocalPath?: string,
  ): Promise<boolean> {
    let ws: WorkspaceConfig | undefined
    if (monitorLocalPath) {
      ws = this.ensureWorkspaceForPath(
        monitorLocalPath,
        repoName.split('/').pop() ?? repoName,
        this.settings.defaultWorktreeIsolation,
      )
    } else if (card.requestedWorkspaceId) {
      ws = this.store.getWorkspace(card.requestedWorkspaceId)
    }

    const createdRefs: string[] = []
    const updatedRefs: string[] = []
    let dispatchedCount = 0
    const firstLine = card.text.split('\n')[0].slice(0, 64)
    const addIssueRef = (ref: string): void => {
      const refs = card.issueRefs ?? []
      if (!refs.includes(ref)) card.issueRefs = [...refs, ref]
    }
    const baseLabels = provider === 'github'
      ? (card.issueLabels ?? this.settings.githubIssueLabels.split(',').map(s => s.trim()).filter(Boolean))
      : (card.issueLabels ?? this.settings.gitlabIssueLabels.split(',').map(s => s.trim()).filter(Boolean))
    const multiple = plan.subRequirements.length > 1

    for (let idx = 0; idx < plan.subRequirements.length; idx++) {
      const unit = plan.subRequirements[idx]
      if (unit.action === 'update' && unit.targetIssueId !== undefined) {
        const targetId = unit.targetIssueId
        const existingTrack = this.findTrackForIssue(provider, repoName, targetId)
        const known = existingTrack?.issues.find(i => i.iid === targetId && (i.kind ?? 'issue') !== 'pr')
        const issueLink: GitLabIssueLink = known ?? {
          repo: repoName,
          iid: targetId,
          title: `Issue #${targetId}`,
          url: this.issueWebUrl(provider, repoName, targetId),
          provider,
          kind: 'issue',
        }
        let commented = false
        try {
          if (provider === 'github') {
            if (!this.isGitHubConfigured()) throw new Error('GitHub 未配置')
            await commentGitHubIssue(this.getGitHubClientOptions(), repoName, targetId, this.issueUpdateComment(card, unit))
          } else {
            if (!this.isGitLabConfigured()) throw new Error('GitLab 未配置')
            await commentGitLabIssue(this.getGitLabClientOptions(), repoName, targetId, this.issueUpdateComment(card, unit))
          }
          commented = true
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          this.ctx.logger?.warn?.(`dsh-superagent: append update to ${repoName}#${targetId} failed, falling back to create: ${msg}`)
          this.store.addEval({
            id: newId('ev'),
            decision: 'pending',
            rule: 'router-issue-update-fallback',
            reason: `向 ${repoName}#${targetId} 追加更新失败，降级新建 Issue：${redactText(msg, 120)}`,
            requestId: card.id,
            issueRef: `${repoName}#${targetId}`,
            createdAt: Date.now(),
          })
        }
        if (commented) {
          let track = existingTrack
          if (!track) {
            track = createLocalTrack(this.settings.tracksDir, {
              id: this.store.allocateTrackId(),
              title: unit.title || firstLine,
              requirement: `[Update to Issue #${targetId}]\n${card.text}\n\n${unit.mandate}`,
              mode: 'single',
              repos: [repoName],
              issues: [issueLink],
            })
            this.store.upsertTrack(track)
          }
          this.recordTrackFollowUp(track.id, unit.mandate)
          this.store.addEval({
            id: newId('ev'),
            decision: 'attach',
            rule: 'router-issue-update',
            reason: `判定为已有 Issue ${repoName}#${targetId} 的更新补充（conf=${unit.confidence.toFixed(2)}）：${unit.reason}`,
            requestId: card.id,
            trackId: track.id,
            issueRef: `${repoName}#${targetId}`,
            createdAt: Date.now(),
          })
          addIssueRef(`${repoName}#${targetId}`)
          updatedRefs.push(`${repoName}#${targetId}`)
          if (!card.trackId) card.trackId = track.id
          this.syncTrackedIssueDisplay(track, issueLink)
          if (card.issuePolicy !== 'issue_only') {
            const linked = this.store.data.sessions.filter(
              s => s.trackId === track!.id || track!.sessionIds.includes(s.id),
            )
            const primary = track.primarySessionId ? this.store.getSession(track.primarySessionId) : undefined
            const targetSession = primary ?? linked[0]
            if (targetSession) {
              await this.attachToSession({
                requestId: card.id,
                sessionId: targetSession.id,
                message: unit.mandate,
              })
            } else if (ws) {
              const dispatched = await this.dispatchTask({
                requestId: card.id,
                workspaceId: ws.id,
                title: unit.title || firstLine,
                goal: unit.title || firstLine,
                mandate: unit.mandate,
                mode: 'new',
                trackId: track.id,
                issue: issueLink,
              })
              if (dispatched.ok) dispatchedCount++
            } else {
              card.trackId = track.id
              await this.routeRequestCard(card, false, issueLink)
            }
          }
          continue
        }
      }

      // create path (also used as fallback when an update comment failed)
      const track = createLocalTrack(this.settings.tracksDir, {
        id: this.store.allocateTrackId(),
        title: (unit.title || firstLine).slice(0, 80),
        requirement: `${card.text}${multiple ? `\n\n[Sub-requirement ${idx + 1}/${plan.subRequirements.length}]\n${unit.mandate}` : ''}`,
        mode: 'single',
        repos: [repoName],
        issues: [],
      })
      let issueLink: GitLabIssueLink | undefined
      if (provider === 'github' && this.isGitHubConfigured()) {
        try {
          const labels = [...new Set([...baseLabels, formatTrackLabel(track.id)])]
          const created = await createGitHubIssue(this.getGitHubClientOptions(), repoName, {
            title: unit.title || card.issueTitle?.trim() || firstLine,
            description: `${unit.mandate}\n\nLocal Track: \`${track.id}\`\nSplit-Group: ${card.id}`,
            labels,
          })
          issueLink = {
            repo: repoName,
            iid: created.number,
            title: created.title,
            url: created.webUrl,
            provider: 'github',
            kind: 'issue',
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          this.ctx.logger?.warn?.(`dsh-superagent: createGitHubIssue failed during split: ${msg}`)
          this.store.addEval({
            id: newId('ev'),
            decision: 'pending',
            rule: 'router-issue-create-fallback',
            reason: `创建 GitHub Issue 失败，保留本地 Track ${track.id}：${redactText(msg, 120)}`,
            requestId: card.id,
            trackId: track.id,
            createdAt: Date.now(),
          })
        }
      } else if (provider === 'gitlab' && this.isGitLabConfigured()) {
        try {
          const labels = [...new Set([...baseLabels, formatTrackLabel(track.id)])]
          const created = await createGitLabIssue(this.getGitLabClientOptions(), repoName, {
            title: unit.title || card.issueTitle?.trim() || firstLine,
            description: `${unit.mandate}\n\nLocal Track: \`${track.id}\`\nSplit-Group: ${card.id}`,
            labels,
          })
          issueLink = {
            repo: repoName,
            iid: created.iid,
            title: created.title,
            url: created.webUrl,
            provider: 'gitlab',
            kind: 'issue',
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          this.ctx.logger?.warn?.(`dsh-superagent: createGitLabIssue failed during split: ${msg}`)
          this.store.addEval({
            id: newId('ev'),
            decision: 'pending',
            rule: 'router-issue-create-fallback',
            reason: `创建 GitLab Issue 失败，保留本地 Track ${track.id}：${redactText(msg, 120)}`,
            requestId: card.id,
            trackId: track.id,
            createdAt: Date.now(),
          })
        }
      }
      if (issueLink) {
        track.issues.push(issueLink)
        syncLocalTrackFile(track, this.store.data.sessions)
        this.store.markNoteSeen(`${provider === 'github' ? 'gh' : 'gl'}:${repoName}#${issueLink.iid}:issue`)
        addIssueRef(`${repoName}#${issueLink.iid}`)
        createdRefs.push(`${repoName}#${issueLink.iid}`)
      }
      this.store.upsertTrack(track)
      if (!card.trackId) card.trackId = track.id

      if (card.issuePolicy !== 'issue_only') {
        if (ws) {
          const dispatched = await this.dispatchTask({
            requestId: card.id,
            workspaceId: ws.id,
            title: unit.title || firstLine,
            goal: unit.title || firstLine,
            mandate: `${unit.mandate}${multiple ? `\n\n[Parallel Split] 这是同批 ${plan.subRequirements.length} 个独立子需求中的第 ${idx + 1} 个，请独立交付，不要改动其他子任务的模块范围。` : ''}`,
            mode: 'new',
            trackId: track.id,
            ...(issueLink ? { issue: issueLink } : {}),
          })
          if (dispatched.ok) dispatchedCount++
        } else {
          await this.routeRequestCard(card, true, issueLink)
        }
      }
    }

    if (card.issuePolicy === 'issue_only') {
      card.state = 'done'
      card.completedAt = Date.now()
    } else {
      this.store.recomputeRollups()
    }
    const parts: string[] = []
    if (updatedRefs.length > 0) parts.push(`已将补充要求追加到已有 Issue ${updatedRefs.join(', ')}`)
    if (createdRefs.length > 0) parts.push(`已创建 ${createdRefs.length} 个独立 Issue ${createdRefs.join(', ')}`)
    if (dispatchedCount > 0) parts.push(`已并行派发 ${dispatchedCount} 个 Worker`)
    if (parts.length === 0) parts.push(plan.kind === 'update_existing' ? '已按已有 Issue 更新处理' : '已处理拆分计划')
    card.routerNote = `${parts.join('；')}${plan.adjustments.length > 0 ? `（确定性校验调整 ${plan.adjustments.length} 处）` : ''}`
    card.updatedAt = Date.now()
    this.store.addEval({
      id: newId('ev'),
      decision: 'accept',
      rule: 'router-split-plan',
      reason: `${plan.kind}：${plan.reason}${plan.adjustments.length > 0 ? `；调整：${plan.adjustments.join(' | ').slice(0, 300)}` : ''}`,
      requestId: card.id,
      ...(card.trackId ? { trackId: card.trackId } : {}),
      createdAt: Date.now(),
    })
    this.telemetry.emit({
      event: 'router.issue_split',
      requestId: card.id,
      data: {
        kind: plan.kind,
        units: plan.subRequirements.length,
        adjustments: plan.adjustments,
        model: plan.model ?? '',
        createdRefs,
        updatedRefs,
      },
    })
    this.store.data.runtime.routerState = 'idle'
    this.store.save()
    return true
  }

  private syncTrackedIssueDisplay(track: LocalTrackRecord, issueLink: GitLabIssueLink): void {
    const existing = track.issues.find(i =>
      i.repo.toLowerCase() === issueLink.repo.toLowerCase() && i.iid === issueLink.iid && (i.kind ?? 'issue') === 'issue',
    )
    if (!existing) {
      track.issues.push(issueLink)
    } else if (!existing.title || existing.title === `Issue #${existing.iid}`) {
      existing.title = issueLink.title
      existing.url = issueLink.url || existing.url
    }
    syncLocalTrackFile(track, this.store.data.sessions, { preserveState: true })
    this.store.upsertTrack(track)
  }

  /** Route a single explicit repo target to the GitHub or GitLab handler by `gh:`/`gl:` prefix or monitored-repo provider. */
  private async handleSingleRepoByProvider(card: UserRequestCard, target: string): Promise<void> {
    const raw = target.trim()
    if (raw.startsWith('gh:')) {
      await this.handleSingleGitHubRepoRequest(card, raw.slice(3))
      return
    }
    if (raw.startsWith('gl:')) {
      await this.handleSingleGitLabRepoRequest(card, raw.slice(3))
      return
    }
    const lower = raw.toLowerCase()
    const gl = this.store.data.gitlabRepos.find(r => r.repo.toLowerCase() === lower)
    if (gl) {
      await this.handleSingleGitLabRepoRequest(card, gl.repo)
      return
    }
    const gh = this.store.data.githubRepos.find(r => r.repo.toLowerCase() === lower)
    if (gh) {
      await this.handleSingleGitHubRepoRequest(card, gh.repo)
      return
    }
    await this.handleSingleGitLabRepoRequest(card, raw)
  }

  private async routeRequestCard(card: UserRequestCard, forceNew: boolean, issue?: GitLabIssueLink): Promise<void> {
    const text = card.text
    this.store.data.runtime.routerState = 'triaging'
    card.state = 'routing'
    card.updatedAt = Date.now()
    const trackHint = card.trackId
      ? (() => {
        const tr = this.store.getTrack(card.trackId)
        if (!tr) return ''
        const linked = this.store.data.sessions.filter(s => s.trackId === tr.id || tr.sessionIds.includes(s.id))
        const linkedInfo = linked.map(s => `${s.ticketKey}(${s.id})`).join(', ')
        return `[Pinned Track: ${tr.id}] (${tr.trackFile})${linkedInfo ? ` Linked sessions: ${linkedInfo}. Prefer attaching/updating inside this Track.` : ''}`
      })()
      : ''
    const issueHint = issue
      ? `Linked ${issue.provider === 'github' ? 'GitHub' : 'GitLab'} Issue: ${issue.repo}#${issue.iid} (${issue.url})`
      : ''

    // L1 deterministic candidate recall (zero LLM cost).
    const ranked = forceNew ? [] : rankSessionCandidates(text, this.store.data.sessions, Date.now(), this.store.data.tracks)
    if (ranked.length > 0) {
      card.candidateMatches = ranked.slice(0, 3).map(r => ({
        sessionId: r.session.id,
        ticketKey: r.session.ticketKey,
        score: r.score,
        reasons: r.reasons,
      }))
    }
    this.store.save()

    const triage = await this.decision.triageIntake(
      text,
      this.store.data.workspaces,
      this.store.data.sessions,
      card.id,
    )
    if (triage) {
      card.triage = triage
      this.telemetry.emit({
        event: 'router.triage',
        requestId: card.id,
        workerId: triage.targetWorkspaceId,
        data: {
          action: triage.action,
          confidence: triage.confidence,
          margin: triage.margin,
          backend: triage.backend,
          latencyMs: triage.latencyMs,
        },
      })
    }

    const sessionMatch = (!forceNew && ranked.length > 0)
      ? await this.decision.matchSession(text, ranked.slice(0, 3).map(r => r.session), card.id)
      : undefined

    try {
      this.store.data.runtime.routerState = 'routing'
      this.store.save()
      const router = await this.ensureRouterAgent()
      const targetHint = card.requestedWorkspaceId
        ? `User explicitly selected workspaceId="${card.requestedWorkspaceId}".`
        : (triage?.targetWorkspaceId ? `Decision triage suggested workspaceId="${triage.targetWorkspaceId}" (action=${triage.action ?? 'n/a'}, confidence=${triage.confidence ?? 'n/a'}).` : 'No workspace pre-selected; pick from the list below.')
      const orchHint = card.forceOrchestrator === false
        ? 'User toggled Orchestrator OFF for this request.'
        : 'Default: enable Orchestrator (useOrchestrator=true).'
      const forceNewHint = forceNew
        ? 'User confirmed: create a NEW session (do not attach to existing sessions).'
        : (sessionMatch?.matchedSessionId ? `Decision session_matcher suggested sessionId="${sessionMatch.matchedSessionId}" (confidence=${sessionMatch.confidence ?? 'n/a'}).` : '')

      const wsSummary = this.store.workspaceSnapshots().map(ws =>
        `- ${ws.id} | ${ws.name} | slots=${ws.activeSessions}/${ws.maxConcurrency} | wt=${ws.worktreeIsolation ?? this.settings.defaultWorktreeIsolation ? 'on' : 'off'} | ${ws.paused ? 'PAUSED' : ws.state} | ${ws.description || ws.cwd}`,
      ).join('\n') || '(none)'

      const openQs = this.store.data.questions.filter(q => isQuestionOpen(q.state))
      const formatSessionLine = (s: ManagedSession, matchExtra?: string) => {
        const qCount = openQs.filter(q => q.sessionId === s.id).length
        const tr = s.trackId ? this.store.getTrack(s.trackId) : undefined
        const tl = s.timeline ? ` tl=${s.timeline.doneCount}/${s.timeline.totalCount}${s.timeline.activeTask ? `:${redactText(s.timeline.activeTask, 32)}` : ''}` : ''
        const ent = s.entities?.length ? ` ent=[${s.entities.slice(0, 5).join(',')}]` : ''
        const files = s.touchedFiles?.length ? ` files=[${s.touchedFiles.slice(0, 3).join(',')}]` : ''
        const wt = s.worktree ? ` wt=${s.worktree.branch}(${s.worktree.state})` : ''
        const trTag = s.trackId ? ` track=${s.trackId}` : ''
        const issTag = s.issue ? ` issue=${s.issue.repo}#${s.issue.iid}` : ''
        const prTag = tr?.linkedPrs?.length ? ` prs=[${tr.linkedPrs.map(p => `#${p.number}${p.managedBySuperAgent ? '(SA)' : ''}`).join(',')}]` : ''
        const polTag = s.intakePolicy ? ` policy=${s.intakePolicy}` : ''
        return `- ${s.ticketKey} (${s.id}) | ws=${s.workspaceId} | ${s.state}${s.phase ? ` (${s.phase})` : ''}${s.currentTool ? ` tool=${s.currentTool}` : ''} | openQ=${qCount}${trTag}${issTag}${prTag}${polTag}${tl}${wt}${ent}${files} | goal="${redactText(s.goal || s.title, 64)}"${matchExtra ? ` | ${matchExtra}` : ''}`
      }

      const activeTracksSection = this.store.data.tracks
        .filter(t => t.state === 'active' || t.issues.length > 0 || (t.linkedPrs?.length ?? 0) > 0)
        .slice(-15)
        .map(t => {
          const iss = t.issues.map(i => `${i.repo}#${i.iid}`).join(', ') || 'none'
          const prs = (t.linkedPrs ?? []).map(p => `${p.repo} PR #${p.number}${p.managedBySuperAgent ? '(SA)' : ''}`).join(', ') || 'none'
          const sess = t.sessionIds.join(', ') || 'none'
          return `- ${t.id} | state=${t.state}${t.intakePolicy ? ` | policy=${t.intakePolicy}` : ''} | repos=[${t.repos.join(',')}] | issues=[${iss}] | prs=[${prs}] | sessions=[${sess}] | title="${redactText(t.title, 64)}"`
        })
        .join('\n') || '(none)'

      const trigger = card.sourceTrigger
      const sourceEventBlock = trigger
        ? [
          '[Source Event]',
          `provider=${trigger.provider} repo=${trigger.repo} type=${trigger.isPr ? 'PR' : 'Issue'} #${trigger.number} kind=${trigger.kind}`,
          `author=@${trigger.author} role=${trigger.authorRole} intakePolicy=${trigger.intakePolicy}`,
          ...(trigger.headBranch ? [`headBranch=${trigger.headBranch}`] : []),
          ...(trigger.linkedIssueNumbers?.length ? [`linkedIssues=[${trigger.linkedIssueNumbers.map(n => `#${n}`).join(', ')}]`] : []),
          ...(trigger.trackIdHint ? [`trackIdHint=${trigger.trackIdHint}`] : []),
          `url=${trigger.url}`,
        ].join('\n')
        : ''

      const rankedIds = new Set(ranked.map(r => r.session.id))
      const rankedLines = ranked.map(r => formatSessionLine(r.session, `matchScore=${r.score} reasons=${r.reasons.join(',')}`))
      const otherLines = this.store.data.sessions
        .filter(s => !rankedIds.has(s.id))
        .slice(-8)
        .map(s => formatSessionLine(s))
      const sessionSection = [...rankedLines, ...otherLines].join('\n') || '(none)'

      const recentReqs = this.store.data.requests
        .filter(r => r.id !== card.id)
        .slice(-8)
        .map(r => `- ${r.id} | ${r.state} | dispatches=${r.dispatchIds.length}${r.attachedSessionId ? ` attached=${r.attachedSessionId}` : ''} | ${redactText(r.text.replace(/\s+/g, ' '), 80)}`)
        .join('\n') || '(none)'

      const openQSummary = openQs
        .slice(0, 8)
        .map(q => `- ${q.id} | session=${q.sessionId} | ${redactText(q.items[0]?.question ?? '', 80)}`)
        .join('\n') || '(none)'

      const prompt = [
        `New Request Card: id=${card.id}`,
        `Mode: ${card.mode}`,
        ...(card.requestedSkills && card.requestedSkills.length > 0
          ? [formatSkillRequirementHint(card.requestedSkills).trim(), 'Preserve the user-specified skill names and the skill-reference hint in the Worker mandate when calling superagent_dispatch_task.']
          : []),
        ...(card.mode === 'wayfinder'
          ? ['[Intake Mode: wayfinder] 这是实质性需求，优先用 superagent_dispatch_task 派给 Worker 执行 wayfinder 需求澄清（grilling + wayfinder 技能）；不要在 Router 里当作闲聊用 superagent_resolve_request 直接答复。']
          : []),
        ...(trackHint ? [trackHint] : []),
        ...(issueHint ? [issueHint] : []),
        ...(sourceEventBlock ? [sourceEventBlock] : []),
        targetHint,
        orchHint,
        ...(forceNewHint ? [forceNewHint] : []),
        `Workspaces:\n${wsSummary}`,
        `Active Tracks (Issues & PRs):\n${activeTracksSection}`,
        `Recent Requests:\n${recentReqs}`,
        `Candidate & Recent Sessions (ranked matches first):\n${sessionSection}`,
        `Open Questions:\n${openQSummary}`,
        `User Request:\n${text}`,
        [
          'Routing Rules (choose exactly one tool action):',
          ...(trigger ? [
            'DEDUP RULE: First check Active Tracks and Candidate Sessions above. If this GitHub/GitLab Issue or PR is about the SAME task/bug/feature/matter as an existing Track or Session (even with different wording), you MUST call superagent_attach_session({ requestId, sessionId, message }) — NEVER create a duplicate Track or Issue.',
            `Only if genuinely new, call superagent_dispatch_task({ requestId, workspaceId, title, goal, entities, mandate, mode: "new" }) preserving intakePolicy="${trigger.intakePolicy}" (${trigger.intakePolicy === 'external_triage' ? 'read-only analysis report for human decision; do NOT edit/push/open PR/comment on GitHub' : trigger.intakePolicy === 'self_pr_review' ? 'identify which Issue this PR addresses and review for merge decision; do NOT auto-merge' : 'analyze, fix, verify, and open a PR with labels for human merge decision'}).`,
          ] : []),
          ...(forceNew
            ? ['0. User explicitly asked to start a NEW session -> call superagent_dispatch_task with mode="new".']
            : [
                '1. Follow-up / update / nudge / "继续" / "为什么不继续" / tweak for ONE existing session above -> MUST call superagent_attach_session({ requestId, sessionId, message, updatedGoal? }). NEVER spawn a duplicate worker.',
                '2. Ambiguous match across 2+ candidate sessions -> call superagent_clarify_attach({ requestId, message, candidateSessionIds }) so the user can choose in 1 click.',
              ]),
          '3. Status inquiry / casual question ("为啥都不动呢？", "进度怎样？") -> call superagent_resolve_request({ requestId, action: "reply", message }). NEVER spawn a worker.',
          '4. Stop / cancel request -> call superagent_resolve_request({ requestId, action: "stop", sessionId, message }).',
          '5. Genuinely new, unrelated task -> call superagent_dispatch_task({ requestId, workspaceId, title, goal, entities, mandate, mode: "new", ... }) with a concise Mandate and compact entity tags.',
          '6. Existing-Issue update: if the new request is a supplement, modification, or additional requirement for the SAME matter as an existing Issue (check Active Tracks linked Issues and Source Event context), attach/update that existing Issue’s Track/session — NEVER create a duplicate Issue for the same matter. When the match is uncertain or unrelated, conservatively create a new Issue/task instead of forcing it into an unrelated Issue.',
          '7. Parallel split: if the input contains 2 or more genuinely independent, weakly coupled sub-requirements with non-overlapping files/modules, split them into multiple superagent_dispatch_task({ mode: "new" }) units (separate title/mandate each) so they run in parallel. Strong dependencies or file/module overlap MUST stay combined (or keep order explicit); do not over-split a single cohesive feature.',
        ].join('\n'),
      ].join('\n\n')
      this.lastRouterReply = ''
      await this.sendToAgent(router, prompt, 'queue', card.attachments ?? [])
      card.routerNote = card.requestedWorkspaceId
        ? `已投递给 Router → 目标 ${this.store.getWorkspace(card.requestedWorkspaceId)?.name ?? card.requestedWorkspaceId}`
        : (triage?.targetWorkspaceId
          ? `Decision 预分诊 → ${this.store.getWorkspace(triage.targetWorkspaceId)?.name ?? triage.targetWorkspaceId}，Router 正在转化派单`
          : (ranked.length > 0
            ? `已召回 ${ranked.length} 个候选会话（Top: ${ranked[0].session.ticketKey}），Router 正在裁决`
            : 'Router 正在解析上下文并决定路由'))
      this.store.save()
    } catch (error) {
      // Strict Router policy: never bypass Router with a silent direct dispatch.
      const msg = error instanceof Error ? error.message : String(error)
      card.state = 'failed'
      card.error = msg
      card.updatedAt = Date.now()
      card.routerNote = `Router 失败：${redactText(msg, 100)}`
      this.store.data.runtime.routerState = 'error'
      this.store.data.runtime.routerError = msg
      this.store.save()
    }
  }

  /** Record a disambiguation prompt when 2+ sessions match ambiguously. */
  clarifyAttach(params: {
    requestId: string
    message: string
    candidateSessionIds: string[]
  }): Record<string, unknown> {
    const req = this.store.data.requests.find(r => r.id === params.requestId)
    if (!req) return { ok: false, error: `Request ${params.requestId} not found` }
    const options: DisambiguationOption[] = params.candidateSessionIds
      .map(id => this.store.getSession(id))
      .filter((s): s is ManagedSession => !!s)
      .slice(0, 4)
      .map(s => ({
        sessionId: s.id,
        ticketKey: s.ticketKey,
        title: s.title,
        workspaceName: this.store.getWorkspace(s.workspaceId)?.name ?? s.workspaceId,
        state: s.state,
      }))
    const now = Date.now()
    req.state = 'clarifying'
    req.routerNote = params.message
    req.disambiguationOptions = options
    req.updatedAt = now
    this.store.pushInbox({
      id: newId('inbox'),
      kind: 'clarify',
      title: '? 请确认目标会话',
      body: redactText(params.message, 240),
      requestId: req.id,
      createdAt: now,
    })
    this.store.data.runtime.routerState = 'idle'
    this.store.save()
    return { ok: true, options }
  }

  /** Resolve a user's disambiguation click (attach to existing ticket or create new). */
  async disambiguateRequest(params: {
    requestId: string
    choice: 'attach' | 'new'
    sessionId?: string
  }): Promise<Record<string, unknown>> {
    const req = this.store.data.requests.find(r => r.id === params.requestId)
    if (!req) return { ok: false, error: `Request ${params.requestId} not found` }
    req.disambiguationOptions = undefined
    req.updatedAt = Date.now()
    if (params.choice === 'attach') {
      if (!params.sessionId) return { ok: false, error: 'sessionId required for attach' }
      return await this.attachToSession({
        requestId: req.id,
        sessionId: params.sessionId,
        message: req.text,
      })
    }
    this.store.save()
    await this.routeRequestCard(req, true)
    return { ok: true, routedAsNew: true }
  }

  /** Record a follow-up request on a Track and invalidate its cached summary so it re-aggregates. */
  private recordTrackFollowUp(trackId: string, text: string): void {
    const track = this.store.getTrack(trackId)
    if (!track) return
    const trimmed = text.trim().slice(0, 600)
    if (!trimmed) return
    const next = [
      ...(track.followUps ?? []),
      { id: newId('fu'), text: trimmed, createdAt: Date.now() },
    ].slice(-15)
    track.followUps = next
    track.pendingFollowUpReport = true
    track.state = 'active'
    track.summaryUpdatedAt = 0
    syncLocalTrackFile(track, this.store.data.sessions, { preserveState: true })
    this.store.upsertTrack(track)
    this.store.save()
  }

  /** Attach a follow-up update or nudge to an existing managed Worker session. */
  async attachToSession(params: {
    requestId: string
    sessionId: string
    message: string
    summary?: string
    updatedGoal?: string
    images?: PromptImageRef[]
  }): Promise<Record<string, unknown>> {
    const session = this.store.getSession(params.sessionId)
    if (!session) return { ok: false, error: `Session ${params.sessionId} not found` }

    const ws = this.store.getWorkspace(session.workspaceId)
    const wsName = ws?.name ?? session.workspaceId
    const now = Date.now()
    if (params.updatedGoal?.trim()) {
      session.goal = params.updatedGoal.trim().slice(0, 120)
      session.entities = extractEntities(`${session.goal} ${params.message}`, session.entities)
      session.updatedAt = now
      this.store.upsertSession(session)
    }
    const req = this.store.data.requests.find(r => r.id === params.requestId)
    const images = params.images ?? req?.attachments ?? []
    if (req) {
      req.attachedSessionId = session.id
      req.attachedToRequestId = session.requestId
      if (session.trackId) req.trackId = session.trackId
      req.disambiguationOptions = undefined
      req.updatedAt = now
    }
    if (req?.sourceTrigger) {
      const tr = session.trackId ? this.store.getTrack(session.trackId) : undefined
      if (tr) {
        await this.attachTriggerMetadataToTrack(tr, req.sourceTrigger)
      }
      if (req.sourceTrigger.isPr) {
        const prev = session.artifactUrls ?? []
        if (!prev.includes(req.sourceTrigger.url)) {
          session.artifactUrls = [...prev, req.sourceTrigger.url].slice(-30)
          this.store.upsertSession(session)
        }
      }
    }

    const dispatchId = newId('dsp')
    const dispatch = this.store.addDispatch({
      id: dispatchId,
      requestId: params.requestId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      mode: 'continue',
      mandate: params.message,
      useOrchestrator: session.orchestratorEnabled,
      modelLabel: session.modelLabel ?? 'default',
      createdAt: now,
    })

    const openQuestions = this.store.data.questions.filter(q => q.sessionId === session.id && isQuestionOpen(q.state))
    if (session.state === 'pending' || openQuestions.length > 0) {
      if (req) {
        req.state = 'attention'
        req.routerNote = `已关联 ${session.ticketKey} · ${wsName} (${session.title}) · 等待人工答复提问`
        req.updatedAt = now
      }
      this.store.pushInbox({
        id: newId('inbox'),
        kind: 'update',
        title: `↻ ${session.ticketKey} ${wsName} · ${session.title}`,
        body: redactText(`会话正在等待提问队列答复（${openQuestions.length} 个未决问题），暂不重复插话。${params.summary || params.message}`, 240),
        requestId: params.requestId,
        workspaceId: session.workspaceId,
        sessionId: session.id,
        createdAt: now,
      })
      this.store.data.runtime.routerState = 'idle'
      this.store.save()
      return { ok: true, dispatch, waitingForHumanQuestion: true, openQuestions }
    }

    const followUpPrompt = `[Follow-up Update]\n${params.message}${formatSkillRequirementHint(req?.requestedSkills ?? [])}`
    let queued = false
    if (session.state === 'running' || session.state === 'starting') {
      session.awaitingReview = false
      session.updatedAt = now
      this.store.upsertSession(session)
      await this.steerSession(session.id, followUpPrompt, images)
      if (req) {
        req.routerNote = `已追加插话至 ${session.ticketKey} · ${wsName}`
      }
    } else {
      const activeSlots = this.store.activeSlotCount()
      const wsActive = this.store.data.sessions.filter(
        s => s.workspaceId === session.workspaceId && s.holdsSlot && (s.state === 'running' || s.state === 'starting'),
      ).length
      const hasSlot = !this.store.data.runtime.paused
        && !ws?.paused
        && activeSlots < this.settings.maxConcurrentWorkers
        && wsActive < Math.max(1, ws?.maxConcurrency ?? DEFAULT_WORKSPACE_CONCURRENCY)

      if (hasSlot) {
        session.state = 'starting'
        session.awaitingReview = false
        session.holdsSlot = true
        session.endedAt = undefined
        session.confirmedAt = undefined
        session.pendingPrompt = undefined
        session.pendingImages = undefined
        session.updatedAt = now
        this.store.upsertSession(session)
        const controller = this.ctx.get('sessionController')
        if (controller) {
          const resolved = await controller.resolveAgent(session.id as SessionId)
          if (!('error' in resolved)) {
            await this.sendToAgent(resolved.agent, followUpPrompt, 'queue', images)
          }
        }
        if (req) {
          req.routerNote = `已续跑原会话 ${session.ticketKey} · ${wsName}`
        }
        this.telemetry.emit({
          event: 'slot.acquired',
          requestId: params.requestId,
          dispatchId,
          workerId: session.workspaceId,
          sessionId: session.id,
        })
      } else {
        queued = true
        session.state = 'queued'
        session.awaitingReview = false
        session.holdsSlot = false
        session.pendingPrompt = followUpPrompt
        session.pendingImages = images.length > 0 ? [...images] : undefined
        session.updatedAt = now
        this.store.upsertSession(session)
        if (req) {
          req.routerNote = `已关联 ${session.ticketKey} · ${wsName} · 槽位已满，排队等待续跑`
        }
      }
    }

    if (req && req.state === 'routing') {
      req.state = queued ? 'queued' : 'in_progress'
      req.updatedAt = now
    }
    if (session.trackId) {
      const tr = this.store.getTrack(session.trackId)
      if (tr) {
        tr.state = 'active'
        tr.summaryUpdatedAt = 0
        syncLocalTrackFile(tr, this.store.data.sessions, { preserveState: true })
        this.store.upsertTrack(tr)
      }
    }
    if (session.worktree?.path) {
      this.syncTrackedWorktree(session.worktree, {
        sessionId: session.id,
        ticketKey: session.ticketKey,
        trackId: session.trackId,
        workspaceId: session.workspaceId,
        now,
      })
    }

    this.store.pushInbox({
      id: newId('inbox'),
      kind: 'update',
      title: `↻ ${session.ticketKey} ${wsName} · ${session.title}`,
      body: redactText(params.summary || params.message, 240),
      requestId: params.requestId,
      workspaceId: session.workspaceId,
      sessionId: session.id,
      createdAt: now,
    })

    this.telemetry.emit({
      event: 'router.attached',
      requestId: params.requestId,
      dispatchId,
      workerId: session.workspaceId,
      sessionId: session.id,
      data: { queued, ticketKey: session.ticketKey },
    })

    this.store.data.runtime.routerState = 'idle'
    this.store.recomputeRollups()
    this.store.save()
    return { ok: true, dispatch, sessionId: session.id, ticketKey: session.ticketKey, attached: true, queued }
  }

  /** Directly resolve a request card via Router reply or session stop without spawning a worker. */
  async resolveRequest(params: {
    requestId: string
    action: 'reply' | 'stop'
    message: string
    sessionId?: string
  }): Promise<Record<string, unknown>> {
    const now = Date.now()
    if (params.action === 'stop' && params.sessionId) {
      await this.stopSession(params.sessionId)
    }
    const req = this.store.data.requests.find(r => r.id === params.requestId)
    if (req) {
      req.state = 'done'
      req.completedAt = now
      req.updatedAt = now
      req.routerReply = params.message
      req.routerNote = redactText(params.message.replace(/\s+/g, ' '), 120)
    }
    this.store.pushInbox({
      id: newId('inbox'),
      kind: 'reply',
      title: params.action === 'stop' ? '■ 已停止任务' : '💬 Router 回复',
      body: redactText(params.message, 300),
      requestId: params.requestId,
      ...(params.sessionId ? { sessionId: params.sessionId } : {}),
      createdAt: now,
    })
    this.store.data.runtime.routerState = 'idle'
    this.store.save()
    return { ok: true, action: params.action }
  }

  /** Create or continue a managed Worker session and send the Mandate. */
  async dispatchTask(params: {
    requestId: string
    workspaceId: string
    title: string
    goal?: string
    entities?: string[]
    mandate: string
    mode: 'new' | 'continue'
    sessionId?: string
    useOrchestrator?: boolean
    trackId?: string
    targetMode?: ExecutionTargetMode
    issue?: GitLabIssueLink
  }): Promise<Record<string, unknown>> {
    if (params.mode === 'continue' && params.sessionId && this.store.getSession(params.sessionId)) {
      return await this.attachToSession({
        requestId: params.requestId,
        sessionId: params.sessionId,
        message: params.mandate,
        summary: params.title,
      })
    }

    const ws = this.store.getWorkspace(params.workspaceId)
    if (!ws) return { ok: false, error: `Workspace ${params.workspaceId} not found` }

    const controller = this.ctx.get('sessionController')
    const wsRegistry = this.ctx.get('workspaceRegistry') as ({
      create(cwd: string, title?: string): Promise<{ id: string }>
      list?(): Array<{ id: string; title: string; path?: string; defaultEnvironmentId?: string }>
      environments?: { mainDirectory?(envId: string): string | undefined }
    }) | undefined
    if (!controller) return { ok: false, error: 'Host session service unavailable' }

    const useOrchestrator = params.useOrchestrator ?? ws.defaultOrchestrator ?? this.settings.defaultWorkerOrchestrator
    const combo = normalizeOrchestratorCombo(ws.orchestratorCombo || this.settings.defaultOrchestratorCombo)
    const now = Date.now()
    const activeSlots = this.store.activeSlotCount()
    const wsActive = this.store.data.sessions.filter(s => s.workspaceId === ws.id && s.holdsSlot && (s.state === 'running' || s.state === 'starting')).length
    const hasSlot = !this.store.data.runtime.paused
      && !ws.paused
      && activeSlots < this.settings.maxConcurrentWorkers
      && wsActive < Math.max(1, ws.maxConcurrency)

    const ticketKey = this.store.allocateTicketKey()
    const goal = (params.goal?.trim() || params.title).slice(0, 120)
    const entities = extractEntities(`${params.title} ${goal} ${params.mandate}`, params.entities)
    let worktree: WorktreeInfo | undefined
    let targetCwd = ws.cwd

    const useWorktree = ws.worktreeIsolation ?? this.settings.defaultWorktreeIsolation
    if (params.mode !== 'continue' && useWorktree && await isGitRepo(ws.cwd)) {
      try {
        worktree = await createTicketWorktree({
          repoCwd: ws.cwd,
          stateDir: this.settings.stateDir,
          worktreeRoot: this.settings.worktreeRoot,
          workspaceName: ws.name,
          ticketKey,
          title: params.title,
        })
        targetCwd = worktree.path
        this.syncTrackedWorktree(worktree, {
          ticketKey,
          trackId: params.trackId,
          workspaceId: ws.id,
        })
      } catch (err) {
        worktree = {
          path: ws.cwd,
          branch: '',
          baseRepo: ws.cwd,
          state: 'failed',
          error: err instanceof Error ? err.message : String(err),
        }
      }
    }

    let sessionId: string
    if (params.mode === 'continue' && params.sessionId) {
      sessionId = params.sessionId
    } else {
      let created: { sessionId: SessionId }
      try {
        if (worktree && worktree.state === 'active') {
          // Option A: create isolated worktree session directly by cwd so DSH sidebar
          // Workspaces are never polluted with temporary worktree entries.
          created = await controller.create({
            cwd: worktree.path,
            agentPreset: WORKER_PRESET,
          })
        } else if (wsRegistry) {
          const resolvedBase = path.resolve(ws.cwd)
          const existingHostWs = wsRegistry.list?.().find(w => {
            const wPath = w.path ?? (w.defaultEnvironmentId ? wsRegistry.environments?.mainDirectory?.(w.defaultEnvironmentId) : undefined)
            return Boolean(wPath && path.resolve(wPath) === resolvedBase)
          })
          const hostWs = existingHostWs ?? await wsRegistry.create(ws.cwd, ws.name)
          created = await controller.create({
            workspaceId: hostWs.id as WorkspaceId,
            agentPreset: WORKER_PRESET,
          })
        } else {
          created = await controller.create({
            cwd: targetCwd,
            agentPreset: WORKER_PRESET,
          })
        }
      } catch (err) {
        if (worktree && worktree.state === 'active') {
          const cleaned = await cleanupWorktree(worktree, { force: true }).catch(() => worktree)
          this.syncTrackedWorktree(cleaned, {
            ticketKey,
            trackId: params.trackId,
            workspaceId: ws.id,
          })
        }
        throw err
      }
      sessionId = String(created.sessionId)
      if (worktree && worktree.state === 'active') {
        this.syncTrackedWorktree(worktree, {
          sessionId,
          ticketKey,
          trackId: params.trackId,
          workspaceId: ws.id,
        })
      }
      await controller.rename({ sessionId: created.sessionId, title: `${ticketKey} ${params.title}`.slice(0, 64) })
      if (useOrchestrator) {
        try {
          await controller.selectModel({
            sessionId: created.sessionId,
            provider: DEFAULT_ORCHESTRATOR_PROVIDER,
            model: combo,
          })
        } catch {
          // Orchestrator plugin may not expose combo under this name; continue on default model.
        }
      } else if (this.settings.workerProvider && this.settings.workerModel) {
        try {
          await controller.selectModel({
            sessionId: created.sessionId,
            provider: this.settings.workerProvider,
            model: this.settings.workerModel,
            ...(this.settings.workerEffort ? { reasoningEffort: ReasoningEffortId(this.settings.workerEffort) } : {}),
          })
        } catch {
          // Host may reject the configured worker model; continue on default model.
        }
      }
    }

    const modelLabel = useOrchestrator
      ? combo
      : (this.settings.workerProvider && this.settings.workerModel
        ? `${this.settings.workerProvider}/${this.settings.workerModel}`
        : 'default')
    const dispatchId = newId('dsp')
    const dispatch = this.store.addDispatch({
      id: dispatchId,
      requestId: params.requestId,
      workspaceId: ws.id,
      sessionId,
      mode: params.mode,
      mandate: params.mandate,
      useOrchestrator,
      modelLabel,
      createdAt: now,
    })

    const reqForTrack = this.store.data.requests.find(r => r.id === params.requestId)
    const trigger = reqForTrack?.sourceTrigger
    let effectiveTrackId = params.trackId ?? reqForTrack?.trackId
    let trackRecord = effectiveTrackId ? this.store.getTrack(effectiveTrackId) : undefined

    // Lazy Track creation: only allocate TRK-n when a genuinely new Worker is dispatched.
    if (!trackRecord && params.mode !== 'continue') {
      const trackRepos = trigger
        ? [trigger.repo]
        : (reqForTrack?.targetRepos?.length ? [...reqForTrack.targetRepos] : [ws.name])
      const trackTitle = trigger
        ? (trigger.isPr ? `[PR #${trigger.number}] ${trigger.title}` : `[GH #${trigger.number}] ${trigger.title}`)
        : params.title
      const initialIssues: GitLabIssueLink[] = []
      const initialPrs: LinkedPrRecord[] = []
      if (trigger) {
        if (trigger.isPr) {
          initialPrs.push({
            provider: trigger.provider,
            repo: trigger.repo,
            number: trigger.number,
            url: trigger.url,
            title: trigger.title,
            author: trigger.author,
            authorRole: trigger.authorRole,
            managedBySuperAgent: false,
          })
          for (const issNum of trigger.linkedIssueNumbers ?? []) {
            if (issNum === trigger.number) continue
            const issUrl = trigger.provider === 'github'
              ? `${normalizeGitHubHost(this.settings.githubHost)}/${trigger.repo}/issues/${issNum}`
              : `${normalizeGitLabHost(this.settings.gitlabHost)}/${trigger.repo}/-/issues/${issNum}`
            initialIssues.push({ repo: trigger.repo, iid: issNum, title: `Issue #${issNum}`, url: issUrl, provider: trigger.provider, kind: 'issue' })
          }
        } else {
          initialIssues.push({
            repo: trigger.repo,
            iid: trigger.number,
            title: trigger.title,
            url: trigger.url,
            provider: trigger.provider,
            kind: 'issue',
            author: trigger.author,
            authorRole: trigger.authorRole,
          })
        }
      } else if (params.issue) {
        initialIssues.push(params.issue)
      }
      trackRecord = createLocalTrack(this.settings.tracksDir, {
        id: this.store.allocateTrackId(),
        title: trackTitle.slice(0, 80),
        requirement: reqForTrack?.text || params.mandate,
        mode: 'single',
        repos: trackRepos,
        issues: initialIssues,
        linkedPrs: initialPrs,
        ...(trigger ? { intakePolicy: trigger.intakePolicy } : {}),
      })
      this.store.upsertTrack(trackRecord)
      effectiveTrackId = trackRecord.id
      if (reqForTrack) reqForTrack.trackId = trackRecord.id
    }

    const effectivePolicy: IntakePolicy | undefined = trigger?.intakePolicy ?? trackRecord?.intakePolicy
    const resolvedIssue: GitLabIssueLink | undefined = params.issue
      ?? (trigger && !trigger.isPr
        ? {
          repo: trigger.repo,
          iid: trigger.number,
          title: trigger.title,
          url: trigger.url,
          provider: trigger.provider,
          kind: 'issue',
          author: trigger.author,
          authorRole: trigger.authorRole,
        }
        : (trackRecord?.issues.find(i => i.kind !== 'pr')
          ?? (trigger?.isPr
            ? {
              repo: trigger.repo,
              iid: trigger.number,
              title: trigger.title,
              url: trigger.url,
              provider: trigger.provider,
              kind: 'pr',
              author: trigger.author,
              authorRole: trigger.authorRole,
            }
            : undefined)))

    const trackNote = trackRecord
      ? `\n\n[Local Track]\nTrack ID: ${trackRecord.id}\nShared Track file: ${trackRecord.trackFile}`
      : ''
    const wtNote = worktree?.state === 'active'
      ? `\n\n[Worktree Isolation]\nWorking in isolated git worktree ${worktree.path} on branch ${worktree.branch} (base ${worktree.baseRepo}).`
      : ''
    const prLabelName = this.settings.githubPrLabel || 'superagent'
    const linkedIssueHintNum = resolvedIssue && resolvedIssue.kind !== 'pr' ? resolvedIssue.iid : undefined
    const trackLabelLine = trackRecord ? `\`${formatTrackLabel(trackRecord.id)}\`` : '`track:<TRK-n>`'
    const issueLabelHint = linkedIssueHintNum ? `, \`${formatIssueLabel(linkedIssueHintNum)}\`` : ''
    const policyGuidance = effectivePolicy === 'external_triage'
      ? [
        '\n\n[GitHub Intake Policy: external_triage]',
        'This Issue/PR was opened by an EXTERNAL contributor.',
        '- Produce a thorough, read-only technical analysis report (root cause / feasibility / impact / risk / recommended decision options) for the maintainer to review in SuperAgent.',
        '- STRICTLY FORBIDDEN: `git push`, `gh pr create`, `gh pr merge`, `gh issue comment`, `gh pr comment`, or creating new GitHub issues.',
        '- Do NOT modify repository branches or post anything publicly to GitHub; stop after writing the report.',
      ].join('\n')
      : effectivePolicy === 'self_fix'
        ? [
          '\n\n[GitHub Intake Policy: self_fix]',
          'This Issue was opened by the repository owner.',
          '- Analyze the issue, implement the minimal clean fix in your worktree, run tests, and write `.proof/<ticket-key>-<slug>/report.md`.',
          `- Open a GitHub PR for human merge decision (DO NOT auto-merge).`,
          `- Apply GitHub labels: \`${prLabelName}\`, ${trackLabelLine}${issueLabelHint}.`,
          `- Include in the PR body: ${linkedIssueHintNum ? `\`Closes #${linkedIssueHintNum}\` (or \`Refs #${linkedIssueHintNum}\`), ` : ''}\`SuperAgent-Track: ${trackRecord?.id ?? 'TRK-n'}\`, and hidden marker \`${BOT_MARKER}\`.`,
        ].join('\n')
        : effectivePolicy === 'self_pr_review'
          ? [
            '\n\n[GitHub Intake Policy: self_pr_review]',
            'This PR was opened by the repository owner.',
            '- DO NOT auto-merge or push unsolicited code changes.',
            '- Determine which GitHub Issue this PR addresses (check PR title/body, branch name, commits, and repo issues). When identified, write an explicit line `Linked GitHub Issue: #<number>` in your report.',
            '- Review the diff, test status, and any risks, then finish with a concise report awaiting the owner\'s merge decision.',
          ].join('\n')
          : (trackRecord
            ? `\n\n[GitHub PR Convention]\nIf you open a GitHub PR for this task, apply labels \`${prLabelName}\` and ${trackLabelLine}${issueLabelHint}, and include ${linkedIssueHintNum ? `\`Closes #${linkedIssueHintNum}\` (or \`Refs #${linkedIssueHintNum}\`), ` : ''}\`SuperAgent-Track: ${trackRecord.id}\`, and \`${BOT_MARKER}\` in the PR body.`
            : '')
    const clarifyHint = effectivePolicy === 'external_triage' || effectivePolicy === 'self_pr_review'
      ? ''
      : (reqForTrack?.mode === 'wayfinder'
        ? '\n\n[Intake Mode: wayfinder] 请先使用 wayfinder 技能（加载/遵循 `wayfinder` 与 `grilling` 技能）澄清目的地与关键未知项：用 `ask_user_question` 提出 1–5 个带选项的问题并等待用户回答，再拆解执行。'
        : '\n\n[Requirement Clarification] 若需求存在用户才清楚的实质歧义（范围/交互/验收/优先级/安全边界），先读仓，再用一次 `ask_user_question` 集中发问（带具体 options 与推荐项）；用户希望被问到时不要自行假定。无实质歧义则直接推进。')
    const fullPrompt = `${PARALLEL_WORKER_GUIDANCE}${wtNote}${trackNote}${policyGuidance}${clarifyHint}\n\n# Mandate (${ticketKey})\n${params.mandate}${formatSkillRequirementHint(reqForTrack?.requestedSkills ?? [])}`
    const requestImages = reqForTrack?.attachments ?? []
    const existing = this.store.getSession(sessionId)
    const targetMode: ExecutionTargetMode = params.targetMode
      ?? (reqForTrack?.targetSpec === 'new-project' ? 'new-project'
        : reqForTrack?.targetSpec === 'scratch' ? 'scratch'
          : (worktree?.state === 'active' ? 'worktree' : 'local'))
    const initialArtifactUrls = trigger?.isPr ? [trigger.url] : undefined
    const managed: ManagedSession = existing
      ? {
        ...existing,
        requestId: params.requestId,
        dispatchId,
        ...(effectiveTrackId ? { trackId: effectiveTrackId } : {}),
        ...(resolvedIssue ? { issue: resolvedIssue } : {}),
        ...(effectivePolicy ? { intakePolicy: effectivePolicy } : {}),
        ...(initialArtifactUrls ? { artifactUrls: [...new Set([...(existing.artifactUrls ?? []), ...initialArtifactUrls])].slice(-30) } : {}),
        state: hasSlot ? 'starting' : 'queued',
        holdsSlot: hasSlot,
        ...(hasSlot ? { pendingPrompt: undefined } : { pendingPrompt: fullPrompt }),
        ...(hasSlot ? { pendingImages: undefined } : { pendingImages: requestImages.length > 0 ? [...requestImages] : undefined }),
        updatedAt: now,
      }
      : {
        id: sessionId,
        ticketKey,
        workspaceId: ws.id,
        requestId: params.requestId,
        dispatchId,
        ...(effectiveTrackId ? { trackId: effectiveTrackId } : {}),
        ...(resolvedIssue ? { issue: resolvedIssue } : {}),
        ...(effectivePolicy ? { intakePolicy: effectivePolicy } : {}),
        ...(initialArtifactUrls ? { artifactUrls: initialArtifactUrls } : {}),
        targetMode,
        title: params.title.slice(0, 64),
        goal,
        entities,
        ...(worktree ? { worktree } : {}),
        state: hasSlot ? 'starting' : 'queued',
        orchestratorEnabled: useOrchestrator,
        modelLabel,
        turns: 0,
        inputTokens: 0,
        outputTokens: 0,
        pendingQuestionCount: 0,
        holdsSlot: hasSlot,
        ...(hasSlot ? {} : { pendingPrompt: fullPrompt }),
        ...(hasSlot ? {} : { pendingImages: requestImages.length > 0 ? [...requestImages] : undefined }),
        createdAt: now,
        updatedAt: now,
      }
    this.store.upsertSession(managed)
    if (trackRecord) {
      if (!trackRecord.sessionIds.includes(sessionId)) trackRecord.sessionIds.push(sessionId)
      if (!trackRecord.primarySessionId) trackRecord.primarySessionId = sessionId
      if (effectivePolicy && !trackRecord.intakePolicy) trackRecord.intakePolicy = effectivePolicy
      if (resolvedIssue && !trackRecord.issues.some(i => i.repo.toLowerCase() === resolvedIssue.repo.toLowerCase() && i.iid === resolvedIssue.iid && (i.kind ?? 'issue') === (resolvedIssue.kind ?? 'issue'))) {
        if (resolvedIssue.kind !== 'pr') trackRecord.issues.push(resolvedIssue)
      }
      if (trigger?.isPr) {
        this.store.linkPrToTrack(trackRecord.id, {
          provider: trigger.provider,
          repo: trigger.repo,
          number: trigger.number,
          url: trigger.url,
          title: trigger.title,
          author: trigger.author,
          authorRole: trigger.authorRole,
          managedBySuperAgent: false,
        })
      }
      syncLocalTrackFile(trackRecord, this.store.data.sessions)
      this.store.upsertTrack(trackRecord)
      if (trigger?.provider === 'github') {
        const labelsForTrigger = [
          formatTrackLabel(trackRecord.id),
          ...(trigger.isPr ? (trigger.linkedIssueNumbers ?? []).map(formatIssueLabel) : []),
        ]
        void this.syncGitHubTrackingLabels(trigger.repo, trigger.number, labelsForTrigger).catch(() => {})
        if (trigger.isPr && trigger.linkedIssueNumbers?.length) {
          for (const issNum of trigger.linkedIssueNumbers) {
            void this.syncGitHubTrackingLabels(trigger.repo, issNum, [formatTrackLabel(trackRecord.id)]).catch(() => {})
          }
        }
      }
    }

    const req = this.store.data.requests.find(r => r.id === params.requestId)
    if (req) {
      req.routerNote = hasSlot
        ? `已派发 ${ticketKey} → ${ws.name} (${managed.title})${useOrchestrator ? ' · Orchestrator' : ''}`
        : `已入队 ${ticketKey} → ${ws.name} (${managed.title}) · 等待空闲槽位`
      req.updatedAt = now
    }
    this.store.pushInbox({
      id: newId('inbox'),
      kind: 'transform',
      title: `→ ${ticketKey} ${ws.name} · ${managed.title}`,
      body: redactText(params.mandate, 240),
      requestId: params.requestId,
      workspaceId: ws.id,
      sessionId,
      createdAt: now,
    })

    this.telemetry.emit({
      event: 'router.dispatched',
      requestId: params.requestId,
      dispatchId,
      workerId: ws.id,
      sessionId,
      data: { mode: params.mode, useOrchestrator, hasSlot },
    })
    if (hasSlot) {
      this.telemetry.emit({
        event: 'slot.acquired',
        requestId: params.requestId,
        dispatchId,
        workerId: ws.id,
        sessionId,
      })
      const resolved = await controller.resolveAgent(sessionId as SessionId)
      if (!('error' in resolved)) {
        await this.sendToAgent(resolved.agent, fullPrompt, 'queue', requestImages)
        this.telemetry.emit({
          event: 'session.started',
          requestId: params.requestId,
          dispatchId,
          workerId: ws.id,
          sessionId,
        })
      }
    } else {
      this.telemetry.emit({
        event: 'worker.saturated',
        requestId: params.requestId,
        workerId: ws.id,
        sessionId,
      })
    }

    this.store.data.runtime.routerState = 'idle'
    this.store.save()
    return { ok: true, dispatch, sessionId, queued: !hasSlot }
  }

  /** Start queued sessions in FIFO order as concurrency slots become available. */
  async drainQueuedSessions(): Promise<number> {
    if (this.draining || this.store.data.runtime.paused) return 0
    this.draining = true
    let started = 0
    try {
      const controller = this.ctx.get('sessionController')
      if (!controller) return 0
      const queued = this.store.data.sessions
        .filter(s => s.state === 'queued' && !!s.pendingPrompt)
        .sort((a, b) => a.createdAt - b.createdAt)
      for (const s of queued) {
        const ws = this.store.getWorkspace(s.workspaceId)
        if (!ws || ws.paused) continue
        const activeSlots = this.store.activeSlotCount()
        if (activeSlots >= this.settings.maxConcurrentWorkers) break
        const wsActive = this.store.data.sessions.filter(
          item => item.workspaceId === ws.id && item.holdsSlot && (item.state === 'running' || item.state === 'starting'),
        ).length
        if (wsActive >= Math.max(1, ws.maxConcurrency)) continue

        const prompt = s.pendingPrompt
        if (!prompt) continue
        const pendingImages = s.pendingImages ?? []
        s.state = 'starting'
        s.holdsSlot = true
        s.haltedForResume = false
        s.pendingPrompt = undefined
        s.pendingImages = undefined
        s.updatedAt = Date.now()
        this.store.upsertSession(s)

        const resolved = await controller.resolveAgent(s.id as SessionId)
        if (!('error' in resolved)) {
          await this.sendToAgent(resolved.agent, prompt, 'queue', pendingImages)
          this.telemetry.emit({
            event: 'slot.acquired',
            requestId: s.requestId,
            dispatchId: s.dispatchId,
            workerId: s.workspaceId,
            sessionId: s.id,
          })
          this.telemetry.emit({
            event: 'session.started',
            requestId: s.requestId,
            dispatchId: s.dispatchId,
            workerId: s.workspaceId,
            sessionId: s.id,
          })
          started++
        } else {
          s.state = 'failed'
          s.holdsSlot = false
          s.error = 'Failed to resolve queued session agent'
          s.updatedAt = Date.now()
          this.store.upsertSession(s)
        }
      }
    } finally {
      this.draining = false
    }
    return started
  }

  async steerSession(sessionId: string, message: string, images: readonly PromptImageRef[] = []): Promise<void> {
    const controller = this.ctx.get('sessionController')
    if (!controller) throw new Error('sessionController unavailable')
    const resolved = await controller.resolveAgent(sessionId as SessionId)
    if ('error' in resolved) throw new Error(`Cannot resolve session ${sessionId}`)
    await this.sendToAgent(resolved.agent, message, 'steer', images)
  }

  private abortOpenQuestionsFor(filter: { sessionId?: string; requestId?: string }): void {
    this.questions.abortOpenFor(filter)
    const now = Date.now()
    const touchedSessions = new Set<string>()
    for (const q of this.store.data.questions) {
      if (!isQuestionOpen(q.state)) continue
      const matchSession = Boolean(filter.sessionId && q.sessionId === filter.sessionId)
      const matchRequest = Boolean(filter.requestId && q.requestId === filter.requestId)
      if (!matchSession && !matchRequest) continue
      q.state = 'aborted'
      q.answeredAt = now
      q.answeredBy = 'dashboard'
      q.triage = {
        ...(q.triage ?? { category: q.category, riskLevel: 0 }),
        routerReason: 'Task cancelled or finished by user',
      }
      if (q.sessionId) touchedSessions.add(q.sessionId)
    }
    if (filter.sessionId) touchedSessions.add(filter.sessionId)
    for (const sid of touchedSessions) {
      const m = this.store.getSession(sid)
      if (m) m.pendingQuestionCount = 0
    }
  }

  /**
   * Gracefully halt all running work so the user can safely restart DSH Desktop
   * and resume later with preserved context and git worktrees.
   */
  async haltAllWork(): Promise<{
    haltedSessions: number
    queuedSessions: number
    haltedRequests: number
    resumableCount: number
  }> {
    const now = Date.now()
    this.store.data.runtime.paused = true
    this.store.data.runtime.routerState = 'paused'
    this.store.data.runtime.haltedAt = now
    if (this.gitlabPollTimer) {
      clearInterval(this.gitlabPollTimer)
      this.gitlabPollTimer = undefined
    }
    if (this.githubPollTimer) {
      clearInterval(this.githubPollTimer)
      this.githubPollTimer = undefined
    }

    const toCancelSessionIds: string[] = []
    let haltedSessions = 0
    let queuedSessions = 0

    // Transition running/starting sessions to queued BEFORE calling cancel so
    // idle/turn-end listeners never mark them awaitingReview or delete worktrees.
    for (const s of this.store.data.sessions) {
      if (s.state === 'running' || s.state === 'starting') {
        s.state = 'queued'
        s.holdsSlot = false
        s.awaitingReview = false
        s.currentTool = undefined
        s.haltedForResume = true
        s.pendingPrompt = s.pendingPrompt || RESUME_AFTER_HALT_PROMPT
        s.updatedAt = now
        this.store.upsertSession(s)
        toCancelSessionIds.push(s.id)
        haltedSessions++
      } else if (s.state === 'queued' && s.pendingPrompt) {
        s.haltedForResume = true
        s.updatedAt = now
        queuedSessions++
      }
    }

    let haltedRequests = 0
    for (const r of this.store.data.requests) {
      if (r.state === 'routing' && r.dispatchIds.length === 0 && !r.attachedSessionId) {
        r.state = 'queued'
        r.routerNote = '已暂停，等待续跑'
        r.updatedAt = now
        haltedRequests++
      }
    }

    this.store.save()

    const controller = this.ctx.get('sessionController')
    if (controller?.cancel) {
      for (const sid of toCancelSessionIds) {
        try { controller.cancel({ sessionId: sid as SessionId }) } catch { /* ignore */ }
      }
      if (this.store.data.runtime.routerSessionId) {
        try { controller.cancel({ sessionId: this.store.data.runtime.routerSessionId as SessionId }) } catch { /* ignore */ }
      }
    }

    const resumableCount = haltedSessions + queuedSessions + haltedRequests
    this.telemetry.emit({
      event: 'runtime.halted',
      data: { haltedSessions, queuedSessions, haltedRequests, resumableCount },
    })
    return { haltedSessions, queuedSessions, haltedRequests, resumableCount }
  }

  /** Resume execution after haltAllWork() or Desktop restart. */
  async resumeAllWork(): Promise<{
    resumedSessions: number
    resumedRequests: number
    remainingQueued: number
  }> {
    this.store.data.runtime.paused = false
    this.store.data.runtime.routerState = 'idle'
    this.store.data.runtime.haltedAt = undefined
    this.store.save()
    this.restartGitLabPoller()
    this.restartGitHubPoller()

    const resumedSessions = await this.drainQueuedSessions()

    let resumedRequests = 0
    const queuedReqs = this.store.data.requests.filter(
      r => r.state === 'queued' && r.dispatchIds.length === 0 && !r.attachedSessionId,
    )
    for (const r of queuedReqs) {
      resumedRequests++
      void this.routeRequestCard(r, false).catch(() => {})
    }

    const remainingQueued = this.store.data.sessions.filter(s => s.state === 'queued' && !!s.pendingPrompt).length
    this.telemetry.emit({
      event: 'runtime.resumed',
      data: { resumedSessions, resumedRequests, remainingQueued },
    })
    return { resumedSessions, resumedRequests, remainingQueued }
  }

  async stopSession(sessionId: string): Promise<void> {
    const controller = this.ctx.get('sessionController')
    if (controller?.cancel) {
      controller.cancel({ sessionId: sessionId as SessionId })
    }
    const now = Date.now()
    this.abortOpenQuestionsFor({ sessionId })
    const managed = this.store.getSession(sessionId)
    if (managed) {
      managed.state = 'aborted'
      managed.awaitingReview = false
      managed.holdsSlot = false
      managed.pendingPrompt = undefined
      managed.pendingImages = undefined
      managed.pendingQuestionCount = 0
      managed.endedAt = now
      managed.updatedAt = now
      this.store.upsertSession(managed)
      if (managed.trackId) {
        const tr = this.store.getTrack(managed.trackId)
        if (tr) {
          syncLocalTrackFile(tr, this.store.data.sessions)
          this.store.upsertTrack(tr)
        }
      }
      if (managed.worktree?.state === 'active' || managed.worktree?.state === 'dirty_retained') {
        void this.cleanupSessionWorktree(managed.id, false).catch(() => {})
      }
      void this.drainQueuedSessions()
    } else {
      this.store.save()
    }
  }

  async finishSession(sessionId: string): Promise<ManagedSession | undefined> {
    const managed = this.store.getSession(sessionId)
    if (!managed) return undefined
    const controller = this.ctx.get('sessionController')
    if ((managed.state === 'running' || managed.state === 'starting') && controller?.cancel) {
      controller.cancel({ sessionId: sessionId as SessionId })
    }
    const now = Date.now()
    this.abortOpenQuestionsFor({ sessionId })
    managed.state = 'done'
    managed.awaitingReview = false
    managed.holdsSlot = false
    managed.pendingPrompt = undefined
    managed.pendingImages = undefined
    managed.pendingQuestionCount = 0
    managed.endedAt = now
    managed.confirmedAt = now
    managed.updatedAt = now
    this.store.upsertSession(managed)
    if (managed.trackId) {
      const tr = this.store.getTrack(managed.trackId)
      if (tr) {
        syncLocalTrackFile(tr, this.store.data.sessions)
        this.store.upsertTrack(tr)
      }
    }
    if (managed.worktree?.state === 'active' || managed.worktree?.state === 'dirty_retained') {
      void this.cleanupSessionWorktree(managed.id, false).catch(() => {})
    }
    void this.drainQueuedSessions()
    return managed
  }

  async cancelRequest(requestId: string, reason?: string): Promise<UserRequestCard | undefined> {
    const req = this.store.data.requests.find(r => r.id === requestId)
    if (!req) return undefined
    const now = Date.now()
    req.state = 'cancelled'
    req.repoClarifyCandidates = undefined
    req.disambiguationOptions = undefined
    req.completedAt = now
    req.updatedAt = now
    req.routerNote = reason?.trim() || '已由用户取消'
    this.abortOpenQuestionsFor({ requestId })
    const linked = this.store.data.sessions.filter(
      s => (s.requestId === requestId || req.attachedSessionId === s.id) && s.state !== 'done' && s.state !== 'aborted',
    )
    for (const s of linked) {
      await this.stopSession(s.id)
    }
    this.store.addEval({
      id: newId('ev'),
      decision: 'stop',
      rule: 'user-cancel',
      reason: req.routerNote,
      requestId: req.id,
      ...(req.trackId ? { trackId: req.trackId } : {}),
      createdAt: now,
    })
    this.store.recomputeRollups()
    this.store.save()
    return req
  }

  /** Finish an entire local Track (all linked sub-sessions/worktrees) as one user task. */
  async finishTrack(trackId: string): Promise<LocalTrackRecord | undefined> {
    const track = this.store.getTrack(trackId)
    if (!track) return undefined
    const linked = this.store.data.sessions.filter(
      s => s.trackId === trackId || track.sessionIds.includes(s.id),
    )
    for (const s of linked) {
      if (s.state !== 'done' && s.state !== 'aborted') {
        await this.finishSession(s.id)
      } else if (s.worktree?.state === 'active' || s.worktree?.state === 'dirty_retained') {
        void this.cleanupSessionWorktree(s.id, false).catch(() => {})
      }
    }
    const now = Date.now()
    for (const s of linked) {
      if (s.state === 'done') {
        s.confirmedAt = now
        s.updatedAt = now
        this.store.upsertSession(s)
      }
    }
    for (const r of this.store.data.requests) {
      if (r.trackId === trackId && r.state !== 'done' && r.state !== 'cancelled') {
        r.state = 'done'
        r.completedAt = now
        r.updatedAt = now
      }
    }
    track.state = 'done'
    syncLocalTrackFile(track, this.store.data.sessions, { preserveState: true })
    this.store.upsertTrack(track)
    this.store.recomputeRollups()
    this.store.save()
    return track
  }

  /** Cancel an entire local Track (all linked sub-sessions/worktrees) as one user task. */
  async cancelTrack(trackId: string): Promise<LocalTrackRecord | undefined> {
    const track = this.store.getTrack(trackId)
    if (!track) return undefined
    const linked = this.store.data.sessions.filter(
      s => s.trackId === trackId || track.sessionIds.includes(s.id),
    )
    for (const s of linked) {
      if (s.state !== 'done' && s.state !== 'aborted') {
        await this.stopSession(s.id)
      } else if (s.worktree?.state === 'active' || s.worktree?.state === 'dirty_retained') {
        void this.cleanupSessionWorktree(s.id, false).catch(() => {})
      }
    }
    const now = Date.now()
    for (const r of this.store.data.requests) {
      if (r.trackId === trackId && r.state !== 'done' && r.state !== 'cancelled') {
        r.state = 'cancelled'
        r.completedAt = now
        r.updatedAt = now
        r.routerNote = '已由用户取消'
      }
    }
    track.state = 'failed'
    syncLocalTrackFile(track, this.store.data.sessions, { preserveState: true })
    this.store.upsertTrack(track)
    this.store.recomputeRollups()
    this.store.save()
    return track
  }

  /** Keep the persistent Worktree registry synced with every created/updated/cleaned worktree. */
  private syncTrackedWorktree(
    wt: WorktreeInfo,
    meta: { sessionId?: string; ticketKey?: string; trackId?: string; workspaceId?: string; now?: number },
  ): void {
    if (!wt.path) return
    const now = meta.now ?? Date.now()
    const existing = this.store.getWorktreeByPath(wt.path)
    this.store.upsertWorktree({
      id: existing?.id ?? newId('wt'),
      path: wt.path,
      branch: wt.branch || existing?.branch || '',
      baseRepo: wt.baseRepo || existing?.baseRepo || '',
      ...(wt.baseRef || existing?.baseRef ? { baseRef: wt.baseRef ?? existing?.baseRef } : {}),
      ...(meta.sessionId || existing?.sessionId ? { sessionId: meta.sessionId ?? existing?.sessionId } : {}),
      ...(meta.ticketKey || existing?.ticketKey ? { ticketKey: meta.ticketKey ?? existing?.ticketKey } : {}),
      ...(meta.trackId || existing?.trackId ? { trackId: meta.trackId ?? existing?.trackId } : {}),
      ...(meta.workspaceId || existing?.workspaceId ? { workspaceId: meta.workspaceId ?? existing?.workspaceId } : {}),
      state: wt.state,
      ...(typeof wt.dirtyCount === 'number' ? { dirtyCount: wt.dirtyCount } : {}),
      ...(typeof wt.unmergedCommits === 'number' ? { unmergedCommits: wt.unmergedCommits } : {}),
      createdAt: existing?.createdAt ?? now,
      lastUsedAt: now,
      ...(wt.cleanedAt ? { cleanedAt: wt.cleanedAt } : {}),
      ...(wt.error ? { error: wt.error } : {}),
    })
  }

  /** Run the 3-pass Worktree garbage collector (clean unused, TTL expired, orphan scan, maxCount cap). */
  async runWorktreeGc(): Promise<WorktreeGcResult> {
    const repoDirs = [
      ...this.store.data.workspaces.map(w => w.cwd),
      ...this.store.data.gitlabRepos.map(r => r.localPath).filter(Boolean),
      ...this.store.data.worktrees.map(w => w.baseRepo).filter(Boolean),
    ]
    const result = await gcWorktrees({
      stateDir: this.settings.stateDir,
      sessions: this.store.data.sessions,
      tracked: this.store.data.worktrees,
      repoDirs,
      worktreeRoot: this.settings.worktreeRoot,
      retentionDays: this.settings.worktreeRetentionDays,
      maxCount: this.settings.worktreeMaxCount,
    })
    // Sync cleaned state back onto matching session snapshots.
    const cleanedByPath = new Map(
      this.store.data.worktrees
        .filter(w => w.state === 'cleaned' || w.state === 'dirty_retained')
        .map(w => [path.resolve(w.path), w]),
    )
    for (const s of this.store.data.sessions) {
      if (!s.worktree?.path) continue
      const rec = cleanedByPath.get(path.resolve(s.worktree.path))
      if (!rec) continue
      s.worktree = {
        ...s.worktree,
        state: rec.state,
        dirtyCount: rec.dirtyCount ?? 0,
        unmergedCommits: rec.unmergedCommits ?? 0,
        ...(rec.cleanedAt ? { cleanedAt: rec.cleanedAt } : {}),
      }
    }
    this.store.save()
    if (result.totalCleaned > 0) {
      this.telemetry.emit({
        event: 'worktree.gc',
        data: { ...result },
      })
    }
    return result
  }

  /** Inspect a session's git worktree status (dirty files / unmerged commits). */
  async inspectSessionWorktree(sessionId: string): Promise<WorktreeInfo | undefined> {
    const managed = this.store.getSession(sessionId)
    if (!managed?.worktree || managed.worktree.state === 'failed' || managed.worktree.state === 'cleaned') {
      return managed?.worktree
    }
    const now = Date.now()
    const status = await inspectWorktree(managed.worktree)
    managed.worktree = {
      ...managed.worktree,
      dirtyCount: status.dirtyCount,
      unmergedCommits: status.unmergedCommits,
      state: status.cleanAndSafe ? managed.worktree.state : 'dirty_retained',
    }
    managed.updatedAt = now
    this.store.upsertSession(managed)
    this.syncTrackedWorktree(managed.worktree, {
      sessionId: managed.id,
      ticketKey: managed.ticketKey,
      trackId: managed.trackId,
      workspaceId: managed.workspaceId,
      now,
    })
    return managed.worktree
  }

  /** Clean up a session's git worktree safely (or forcefully when operator confirms). */
  async cleanupSessionWorktree(sessionId: string, force = false): Promise<WorktreeInfo | undefined> {
    const managed = this.store.getSession(sessionId)
    if (!managed?.worktree || managed.worktree.state === 'failed') return managed?.worktree
    const now = Date.now()
    const next = await cleanupWorktree(managed.worktree, { force })
    managed.worktree = next
    managed.updatedAt = now
    this.store.upsertSession(managed)
    this.syncTrackedWorktree(next, {
      sessionId: managed.id,
      ticketKey: managed.ticketKey,
      trackId: managed.trackId,
      workspaceId: managed.workspaceId,
      now,
    })
    this.telemetry.emit({
      event: next.state === 'cleaned' ? 'worktree.cleaned' : 'worktree.retained',
      requestId: managed.requestId,
      workerId: managed.workspaceId,
      sessionId: managed.id,
      data: { force, dirtyCount: next.dirtyCount ?? 0, unmergedCommits: next.unmergedCommits ?? 0 },
    })
    return next
  }

  async importDshWorkspaces(): Promise<WorkspaceConfig[]> {
    const wsRegistry = this.ctx.get('workspaceRegistry') as {
      list?(): Array<{ id: string; title: string; defaultEnvironmentId?: string }>
      environments?: { mainDirectory?(envId: string): string | undefined }
    } | undefined
    if (!wsRegistry?.list) return []
    const imported: WorkspaceConfig[] = []
    for (const hostWs of wsRegistry.list()) {
      const cwd = hostWs.defaultEnvironmentId
        ? wsRegistry.environments?.mainDirectory?.(hostWs.defaultEnvironmentId)
        : undefined
      if (!cwd || this.store.getWorkspaceByCwd(cwd)) continue
      const now = Date.now()
      const ws = this.store.upsertWorkspace({
        id: `ws_${hostWs.id.slice(0, 8)}`,
        name: hostWs.title || cwd.split('/').pop() || 'workspace',
        cwd,
        description: '',
        tags: [],
        defaultOrchestrator: this.settings.defaultWorkerOrchestrator,
        orchestratorCombo: this.settings.defaultOrchestratorCombo,
        maxConcurrency: DEFAULT_WORKSPACE_CONCURRENCY,
        createdAt: now,
        updatedAt: now,
      })
      imported.push(ws)
    }
    return imported
  }

  listDshWorkspaces(): Array<{ id: string; title: string; cwd: string }> {
    try {
      const wsRegistry = this.ctx.get('workspaceRegistry') as {
        list?(): Array<{ id: string; title: string; defaultEnvironmentId?: string }>
        environments?: { mainDirectory?(envId: string): string | undefined }
      } | undefined
      if (!wsRegistry?.list) return []
      return wsRegistry.list().flatMap(w => {
        const cwd = w.defaultEnvironmentId ? wsRegistry.environments?.mainDirectory?.(w.defaultEnvironmentId) : undefined
        return cwd ? [{ id: w.id, title: w.title, cwd }] : []
      })
    } catch {
      return []
    }
  }

  async listOrchestratorCombos(): Promise<{ combos: OrchestratorComboOption[]; available: boolean }> {
    const llm = this.ctx.get('llm') as {
      listModels?(provider: string): Promise<readonly { id: string; name?: string }[]>
    } | undefined
    if (typeof llm?.listModels === 'function') {
      try {
        const listed = await llm.listModels(DEFAULT_ORCHESTRATOR_PROVIDER)
        if (Array.isArray(listed) && listed.length > 0) {
          return {
            available: true,
            combos: listed.map(m => ({ id: m.id, name: m.name || m.id })),
          }
        }
      } catch {
        // Fall through to default placeholder when orchestrator plugin is unavailable.
      }
    }
    return {
      available: false,
      combos: [{ id: DEFAULT_ORCHESTRATOR_COMBO, name: 'Orchestrator（默认）' }],
    }
  }

  approveSession(sessionId: string): ManagedSession | undefined {
    const managed = this.store.getSession(sessionId)
    if (!managed) return undefined
    const now = Date.now()
    managed.awaitingReview = false
    managed.state = 'done'
    managed.endedAt ??= now
    managed.confirmedAt = now
    managed.updatedAt = now
    this.store.upsertSession(managed)
    if (managed.trackId) {
      const tr = this.store.getTrack(managed.trackId)
      if (tr) {
        syncLocalTrackFile(tr, this.store.data.sessions)
        this.store.upsertTrack(tr)
      }
    }
    if (managed.worktree?.state === 'active' || managed.worktree?.state === 'dirty_retained') {
      void this.cleanupSessionWorktree(managed.id, false).catch(() => {})
    }
    this.pushCompletionIfAllowed(managed, `验收通过：${managed.lastSummary || managed.title}`)
    return managed
  }

  private pushCompletionIfAllowed(managed: ManagedSession, summary: string): void {
    if (this.settings.notifyScope === 'mute') return
    const ws = this.store.getWorkspace(managed.workspaceId)
    this.store.addCompletion({
      id: newId('cmp'),
      ticketKey: managed.ticketKey,
      sessionId: managed.id,
      ...(managed.trackId ? { trackId: managed.trackId } : {}),
      ...(managed.issue ? { issueRef: `${managed.issue.repo}#${managed.issue.iid}` } : {}),
      repo: managed.issue?.repo ?? ws?.name ?? managed.workspaceId,
      summary: redactText(summary, 180),
      createdAt: Date.now(),
    })
  }

  private evaluateSessionSync(managed: ManagedSession, markdownOverride?: string) {
    const ws = this.store.getWorkspace(managed.workspaceId)
    const markdown = markdownOverride ?? readSessionReportFile(managed.reportFile) ?? managed.lastSummary ?? ''
    return evaluateSessionAcceptance(managed, markdown, ws?.cwd)
  }

  /** Fetch (or backfill from host session log) a session's full Markdown report & live Proof acceptance. */
  async getSessionReport(sessionId: string): Promise<{ session: ManagedSession; markdown: string; acceptance: NonNullable<ManagedSession['acceptance']>; qaHistory: IssueQaTurn[] } | undefined> {
    const managed = this.store.getSession(sessionId)
    if (!managed) return undefined
    let markdown = readSessionReportFile(managed.reportFile) ?? ''
    if (!markdown.trim()) {
      const controller = this.ctx.get('sessionController')
      if (controller?.resolveAgent) {
        try {
          const resolved = await controller.resolveAgent(sessionId as SessionId)
          if (resolved && !('error' in resolved) && typeof resolved.agent.session?.readEvents === 'function') {
            const events = await resolved.agent.session.readEvents()
            for (let i = events.length - 1; i >= 0; i--) {
              const ev = events[i] as unknown as { type?: string; data?: Record<string, unknown> }
              if (ev?.type !== 'assistant/message') continue
              const msg = ev.data?.message as { content?: Array<{ type: string; text?: string }> } | undefined
              const rawText = msg?.content?.filter(b => b.type === 'text').map(b => b.text ?? '').join('\n\n').trim()
              if (rawText) {
                markdown = rawText
                try {
                  managed.reportFile = writeSessionReport(this.settings.stateDir, managed.ticketKey, rawText)
                } catch { /* ignore */ }
                break
              }
            }
          }
        } catch {
          // Fall back to lastSummary below.
        }
      }
    }
    if (!markdown.trim()) {
      markdown = managed.lastSummary || ''
    }
    const ws = this.store.getWorkspace(managed.workspaceId)
    const acceptance = evaluateSessionAcceptance(managed, markdown, ws?.cwd)
    managed.acceptance = acceptance
    this.store.upsertSession(managed)
    const qaHistory = readQaHistory(getSessionQaPath(this.settings.stateDir, managed.ticketKey))
    return { session: managed, markdown, acceptance, qaHistory }
  }

  async readSessionProofFile(sessionId: string, filePath: string) {
    const managed = this.store.getSession(sessionId)
    if (!managed) throw new Error(`Session ${sessionId} not found`)
    const ws = this.store.getWorkspace(managed.workspaceId)
    const allowedDirs = getAllowedProofDirsForSession(managed, ws?.cwd)
    return readProofArtifactFile(allowedDirs, filePath)
  }

  /** Soft-gate action: send a worker back to collect proof-it-works evidence and report back. */
  async requestSessionProof(sessionId: string, note?: string): Promise<ManagedSession | undefined> {
    const managed = this.store.getSession(sessionId)
    if (!managed) return undefined
    const controller = this.ctx.get('sessionController')
    if (!controller) throw new Error('sessionController unavailable')
    const resolved = await controller.resolveAgent(sessionId as SessionId)
    if ('error' in resolved) throw new Error(`Cannot resolve session ${sessionId}`)
    const slug = `${managed.ticketKey.toLowerCase()}-verify`
    const lines = [
      `[SuperAgent Proof Request — ${managed.ticketKey}]`,
      '请按 proof-it-works 流程补充实测验收证据，不要只做口头总结：',
      `1. 在当前仓库/worktree 的 \`.proof/${slug}/report.md\` 写入验收报告（包含 Gate、Result、Profile、Change ref、Assertion status 与证据文件清单）。`,
      '2. 保存真实命令原始输出日志或关键界面截图到同一目录。',
      '3. 完成后输出完整的 Markdown 结论报告。',
    ]
    if (note?.trim()) lines.push('', `补充说明：${note.trim()}`)
    const prompt = lines.join('\n')
    const mode = managed.state === 'running' ? 'steer' : 'queue'
    managed.awaitingReview = false
    managed.acceptance = undefined
    managed.state = mode === 'steer' ? 'running' : 'starting'
    managed.holdsSlot = true
    managed.updatedAt = Date.now()
    this.store.upsertSession(managed)
    await this.sendToAgent(resolved.agent, prompt, mode)
    return managed
  }

  private getRepoShortDescription(monitor: GitLabRepoMonitor | GitHubRepoMonitor): string {
    if (monitor.localPath) {
      const ws = this.store.getWorkspaceByCwd(monitor.localPath)
      if (ws?.description?.trim()) return ws.description.trim().replace(/\s+/g, ' ').slice(0, 90)
      const cached = this.repoDescCache.get(monitor.localPath)
      if (cached !== undefined) return cached
      let desc = ''
      try {
        const pkgPath = path.join(monitor.localPath, 'package.json')
        if (existsSync(pkgPath)) {
          const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { description?: unknown }
          if (typeof pkg.description === 'string' && pkg.description.trim()) {
            desc = pkg.description.trim()
          }
        }
      } catch { /* ignore */ }
      if (!desc) {
        try {
          for (const readmeName of ['README.md', 'README.zh-CN.md', 'readme.md']) {
            const readmePath = path.join(monitor.localPath, readmeName)
            if (!existsSync(readmePath)) continue
            const lines = readFileSync(readmePath, 'utf8').split(/\r?\n/)
            for (const rawLine of lines) {
              const line = rawLine.trim()
              if (!line || line.startsWith('#') || line.startsWith('![') || line.startsWith('[!') || line.startsWith('```') || line.startsWith('<!--') || line.startsWith('>')) continue
              desc = line
              break
            }
            if (desc) break
          }
        } catch { /* ignore */ }
      }
      const normalized = desc.replace(/\s+/g, ' ').slice(0, 90)
      this.repoDescCache.set(monitor.localPath, normalized)
      return normalized
    }
    return ''
  }

  private async resolveReposWithLlm(
    text: string,
    enabledRepos: ReadonlyArray<GitLabRepoMonitor | GitHubRepoMonitor>,
  ): Promise<{
    decision: 'single' | 'multi' | 'clarify' | 'scratch' | 'new_project'
    repos: string[]
    candidates: string[]
    confidence: number
    reason: string
    model: string
  } | undefined> {
    if (enabledRepos.length === 0) return undefined

    const docFreq = new Map<string, number>()
    for (const r of enabledRepos) {
      const seen = new Set((r.aliases ?? []).map(a => a.trim().toLowerCase()).filter(Boolean))
      for (const tok of seen) docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1)
    }
    const noiseThreshold = enabledRepos.length >= 4 ? Math.max(3, Math.ceil(enabledRepos.length * 0.25)) : Number.POSITIVE_INFINITY

    const catalogLines = enabledRepos.map((r) => {
      const parts = r.repo.split('/')
      const leaf = parts[parts.length - 1] || r.repo
      const aliases = (r.aliases ?? [])
        .map(a => a.trim())
        .filter(a => a.length >= 2 && (docFreq.get(a.toLowerCase()) ?? 0) < noiseThreshold)
        .slice(0, 6)
      const desc = this.getRepoShortDescription(r)
      const chunks = [`- ${r.repo}`, `dir: ${leaf}`]
      if (aliases.length > 0) chunks.push(`aliases: ${aliases.join(', ')}`)
      if (desc) chunks.push(`desc: ${desc}`)
      return chunks.join(' | ')
    })

    const systemPrompt = [
      '你是 SuperAgent 的仓库路由器。请根据用户的自然语言需求，从给定的候选仓库列表中识别目标仓库。',
      '严格只输出一段合法 JSON，不要包含解释文字或 Markdown 围栏：',
      '{"decision":"single"|"multi"|"clarify"|"scratch"|"new_project","repos":["..."],"candidates":["..."],"confidence":0.0,"reason":"简短中文理由"}',
      '规则：',
      '1. repos 和 candidates 中的仓库名必须逐字来自给定列表，严禁编造。',
      '2. 结合中英文语义、简称、功能描述和目录说明判断（例如“语音插件”→dsh-voice，“审批策略”→fan56/dsh-approval-policy）。',
      '3. 明确指向单个仓库时返回 decision="single"，repos 放 1 个仓库。',
      '4. 明确跨 2 个及以上仓库协作时返回 decision="multi"，repos 放对应仓库。',
      '5. 与现有仓库都无关的调研/文档/临时脚本返回 decision="scratch"；全新独立项目返回 decision="new_project"。',
      '6. 确实存在歧义时返回 decision="clarify"，candidates 最多只放 5 个最相关的仓库，绝不要返回全部仓库。',
      '7. confidence 取值 0 到 1。',
    ].join('\n')

    const userPrompt = [
      '可用仓库列表：',
      ...catalogLines,
      '',
      '用户需求：',
      text,
    ].join('\n')

    let res: { text: string; model: string } | undefined
    try {
      res = await this.callHostLlm(userPrompt, systemPrompt, { maxTokens: 512, timeoutMs: 20_000 })
    } catch (err) {
      this.ctx.logger?.warn?.(`dsh-superagent: LLM repo matching failed, falling back to fuzzy match: ${err instanceof Error ? err.message : String(err)}`)
      return undefined
    }
    if (!res?.text) return undefined

    const stripped = res.text.trim()
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/\s*```$/, '')
    const jsonMatch = stripped.match(/\{[\s\S]*\}/)
    if (!jsonMatch) return undefined

    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>
    } catch {
      return undefined
    }

    const decisionRaw = typeof parsed.decision === 'string' ? parsed.decision.trim().toLowerCase() : ''
    const validDecisions = new Set(['single', 'multi', 'clarify', 'scratch', 'new_project'])
    if (!validDecisions.has(decisionRaw)) return undefined

    const canonicalByLower = new Map<string, string>()
    const leafCounts = new Map<string, number>()
    for (const r of enabledRepos) {
      const leaf = r.repo.split('/').pop()?.toLowerCase()
      if (leaf) leafCounts.set(leaf, (leafCounts.get(leaf) ?? 0) + 1)
    }
    for (const r of enabledRepos) {
      canonicalByLower.set(r.repo.toLowerCase(), r.repo)
      const leaf = r.repo.split('/').pop()?.toLowerCase()
      if (leaf && leafCounts.get(leaf) === 1 && !canonicalByLower.has(leaf)) canonicalByLower.set(leaf, r.repo)
    }

    const normalizeRepoList = (val: unknown, cap: number): string[] => {
      if (!Array.isArray(val)) return []
      const out: string[] = []
      const seen = new Set<string>()
      for (const item of val) {
        if (typeof item !== 'string') continue
        const key = item.trim().toLowerCase()
        const canonical = canonicalByLower.get(key)
        if (!canonical || seen.has(canonical)) continue
        seen.add(canonical)
        out.push(canonical)
        if (out.length >= cap) break
      }
      return out
    }

    const repos = normalizeRepoList(parsed.repos, 5)
    const candidates = normalizeRepoList(parsed.candidates, 5)
    const confidenceNum = Number(parsed.confidence)
    const confidence = Number.isFinite(confidenceNum) ? Math.max(0, Math.min(1, confidenceNum)) : 0
    const reason = typeof parsed.reason === 'string' ? parsed.reason.trim().slice(0, 120) : ''

    return {
      decision: decisionRaw as 'single' | 'multi' | 'clarify' | 'scratch' | 'new_project',
      repos,
      candidates,
      confidence,
      reason,
      model: res.model,
    }
  }

  private async callSummaryLlm(prompt: string, systemPrompt?: string): Promise<{ text: string; model: string } | undefined> {
    return await this.callHostLlm(prompt, systemPrompt, { maxTokens: 4096, timeoutMs: 60_000 })
  }

  private async callHostLlm(
    prompt: string,
    systemPrompt?: string,
    opts?: { maxTokens?: number; timeoutMs?: number },
  ): Promise<{ text: string; model: string } | undefined> {
    const maxTokens = opts?.maxTokens ?? 4096
    const timeoutMs = opts?.timeoutMs ?? 60_000
    const hasCallableProviders = (cand?: ScopedLlmLike): cand is ScopedLlmLike => {
      if (!cand) return false
      if (typeof cand.stream !== 'function' && typeof cand.generate !== 'function') return false
      if (typeof cand.listProviders !== 'function') return true
      try {
        return cand.listProviders().length > 0
      } catch {
        return false
      }
    }

    const pickLlm = async (): Promise<ScopedLlmLike | undefined> => {
      if (hasCallableProviders(this.scopedLlm)) {
        return this.scopedLlm
      }
      const controller = this.ctx.get('sessionController')
      const probeIds: string[] = []
      if (this.store.data.runtime.routerSessionId) probeIds.push(this.store.data.runtime.routerSessionId)
      for (const s of [...this.store.data.sessions].reverse().slice(0, 3)) {
        if (!probeIds.includes(s.id)) probeIds.push(s.id)
      }
      if (controller?.resolveAgent) {
        for (const sid of probeIds) {
          try {
            const resolved = await controller.resolveAgent(sid as SessionId)
            if (resolved && !('error' in resolved)) {
              const cand = (resolved.agent as unknown as { ctx?: { get?(k: string): unknown } }).ctx?.get?.('llm') as ScopedLlmLike | undefined
              if (hasCallableProviders(cand)) {
                this.scopedLlm = cand
                return cand
              }
            }
          } catch { /* ignore */ }
        }
      }
      const rootLlm = this.ctx.get('llm') as ScopedLlmLike | undefined
      if (hasCallableProviders(rootLlm)) return rootLlm

      if (controller?.create) {
        try {
          const agent = await this.ensureRouterAgent()
          const cand = (agent as unknown as { ctx?: { get?(k: string): unknown } }).ctx?.get?.('llm') as ScopedLlmLike | undefined
          if (hasCallableProviders(cand)) {
            this.scopedLlm = cand
            return cand
          }
        } catch { /* ignore */ }
      }
      return rootLlm
    }

    const llm = await pickLlm()
    if (!llm) throw new Error('host llm service unavailable')

    const candidates: Array<{ provider: string; model: string }> = []
    const pushCandidate = (provider?: string, model?: string) => {
      if (!provider || !model || provider === DEFAULT_ORCHESTRATOR_PROVIDER) return
      if (candidates.some(c => c.provider === provider && c.model === model)) return
      candidates.push({ provider, model })
    }

    pushCandidate(this.settings.routerProvider, this.settings.routerModel)
    pushCandidate(this.settings.workerProvider, this.settings.workerModel)

    // Probe live Agent.model.current() (method, not property) on Router and recent sessions.
    const controller = this.ctx.get('sessionController')
    const modelProbeIds: string[] = []
    if (this.store.data.runtime.routerSessionId) modelProbeIds.push(this.store.data.runtime.routerSessionId)
    for (const s of [...this.store.data.sessions].reverse().slice(0, 3)) {
      if (!modelProbeIds.includes(s.id)) modelProbeIds.push(s.id)
    }
    if (controller?.resolveAgent) {
      for (const sid of modelProbeIds) {
        try {
          const resolved = await controller.resolveAgent(sid as SessionId)
          if (resolved && !('error' in resolved)) {
            const modelSvc = resolved.agent.model as unknown as { current?: (() => { provider?: string; model?: string } | undefined) | { provider?: string; model?: string } }
            const sel = typeof modelSvc?.current === 'function' ? modelSvc.current() : modelSvc?.current
            pushCandidate(sel?.provider, sel?.model)
          }
        } catch { /* ignore */ }
      }
    }

    // Add the first model of every registered non-orchestrator provider.
    try {
      const providers = typeof llm.listProviders === 'function'
        ? llm.listProviders().filter(p => p.id !== DEFAULT_ORCHESTRATOR_PROVIDER)
        : []
      for (const p of providers) {
        if (typeof llm.listModels !== 'function') continue
        const models = await llm.listModels(p.id).catch(() => [])
        if (models.length > 0) pushCandidate(p.id, models[0].id)
        if (candidates.length >= 10) break
      }
    } catch { /* ignore */ }

    if (candidates.length === 0) {
      throw new Error('no registered LLM provider/model found')
    }

    const errors: string[] = []
    const userMsg = createUserMessage({
      content: [{ type: 'text', text: prompt }],
      source: { kind: 'dsh-superagent' } as never,
    })

    for (const { provider, model } of candidates) {
      try {
        const signal = AbortSignal.timeout(timeoutMs)
        if (typeof llm.stream === 'function') {
          const options = deepFreezeObj({
            provider,
            model,
            ...(systemPrompt ? { system: systemPrompt } : {}),
            messages: [userMsg],
            maxTokens,
            signal,
          })
          let out = ''
          let blockText = ''
          let errorMsg = ''
          for await (const rawChunk of llm.stream(options)) {
            const chunk = rawChunk as {
              type?: string
              text?: string
              delta?: string
              block?: { type?: string; text?: string }
              reason?: { kind?: string; failure?: { message?: string } } | string
            }
            if (chunk.type === 'text-delta') {
              out += chunk.text ?? chunk.delta ?? ''
            } else if (chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
              blockText += chunk.block.text
            } else if (chunk.type === 'finish') {
              const kind = typeof chunk.reason === 'string' ? chunk.reason : chunk.reason?.kind
              if (kind === 'error' || kind === 'aborted') {
                errorMsg = (typeof chunk.reason === 'object' ? chunk.reason?.failure?.message : undefined) || `finish:${kind}`
              }
            }
          }
          const finalText = (out || blockText).trim()
          if (finalText && !errorMsg) {
            return { text: finalText, model: `${provider}/${model}` }
          }
          if (errorMsg) errors.push(`${provider}/${model}: ${errorMsg}`)
          else errors.push(`${provider}/${model}: empty response`)
        } else if (typeof llm.generate === 'function') {
          const res = await llm.generate({
            provider,
            model,
            ...(systemPrompt ? { system: systemPrompt } : {}),
            messages: [userMsg],
            maxTokens,
            signal,
          })
          const text = typeof res?.text === 'string' ? res.text.trim() : ''
          if (text) return { text, model: `${provider}/${model}` }
          errors.push(`${provider}/${model}: empty response`)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        errors.push(`${provider}/${model}: ${msg.slice(0, 80)}`)
      }
    }
    throw new Error(errors[0] || 'all LLM candidates failed')
  }

  private async prewarmPendingTrackSummaries(): Promise<void> {
    for (const tr of this.store.data.tracks) {
      const linked = this.store.data.sessions.filter(
        s => s.trackId === tr.id || tr.sessionIds.includes(s.id),
      )
      if (linked.length < 2 && tr.mode !== 'cross-repo') continue
      const stillActive = linked.some(s => s.state === 'running' || s.state === 'starting' || s.state === 'queued')
      const needsReview = linked.some(s => s.state === 'idle' && s.awaitingReview !== false)
      if (stillActive || !needsReview) continue
      const latestSubTs = linked.reduce((max, s) => Math.max(max, s.updatedAt || 0), 0)
      const hasFreshRealSummary = Boolean(
        tr.summaryFile
        && existsSync(tr.summaryFile)
        && tr.summaryModel
        && tr.summaryModel !== 'deterministic'
        && tr.summaryModel !== 'cached'
        && (tr.summaryUpdatedAt ?? 0) >= latestSubTs,
      )
      if (hasFreshRealSummary) continue
      try {
        await this.generateTrackSummary(tr.id, false)
      } catch {
        // Best-effort background pre-warm.
      }
    }
  }

  async generateTrackSummary(trackId: string, force = false): Promise<{
    track: LocalTrackRecord
    summaryMarkdown: string
    summaryModel: string
    summaryUpdatedAt: number
    subReports: Array<{ session: ManagedSession; repo: string; markdown: string; acceptance: NonNullable<ManagedSession['acceptance']> }>
    qaHistory: IssueQaTurn[]
  } | undefined> {
    if (!force && this.summaryInFlight.has(trackId)) {
      return await this.summaryInFlight.get(trackId)!
    }

    const work = (async () => {
      const track = this.store.getTrack(trackId)
      if (!track) return undefined
      const linked = this.store.data.sessions.filter(
        s => s.trackId === trackId || track.sessionIds.includes(s.id),
      )
      const subReports: TrackSubReportInput[] = []
      for (const s of linked) {
        const rep = await this.getSessionReport(s.id)
        const ws = this.store.getWorkspace(s.workspaceId)
        const repo = (s.issue?.repo ? String(s.issue.repo) : '') || ws?.name || s.title.slice(0, 28)
        if (rep) {
          subReports.push({ session: rep.session, repo, markdown: rep.markdown, acceptance: rep.acceptance })
        } else {
          const acceptance = this.evaluateSessionSync(s)
          subReports.push({ session: s, repo, markdown: s.lastSummary || '', acceptance })
        }
      }

      let qaHistory = readQaHistory(getTrackQaPath(track.trackDir))
      const latestSubTs = linked.reduce((max, s) => Math.max(max, s.updatedAt || 0), 0)
      const hasRealLlmCache = Boolean(
        track.summaryModel
        && track.summaryModel !== 'deterministic'
        && track.summaryModel !== 'cached',
      )
      if (
        !force
        && hasRealLlmCache
        && track.summaryFile
        && existsSync(track.summaryFile)
        && (track.summaryUpdatedAt ?? 0) >= latestSubTs
      ) {
        const cached = readSessionReportFile(track.summaryFile)
        if (cached) {
          return {
            track,
            summaryMarkdown: cached,
            summaryModel: track.summaryModel || 'cached',
            summaryUpdatedAt: track.summaryUpdatedAt ?? Date.now(),
            subReports,
            qaHistory,
          }
        }
      }

      const result = await synthesizeTrackSummaryWithLlm({
        track,
        items: subReports,
        callLlm: (prompt, systemPrompt) => this.callSummaryLlm(prompt, systemPrompt),
      })
      const now = Date.now()
      track.summaryFile = result.summaryFile
      track.summaryUpdatedAt = now
      track.summaryModel = result.model
      track.summaryVerdict = result.verdict
      if (track.pendingFollowUpReport) {
        track.pendingFollowUpReport = false
        const lead = extractSummaryLead(result.markdown, 600)
        qaHistory = appendQaTurns(getTrackQaPath(track.trackDir), [{
          id: newId('qa'),
          role: 'assistant',
          kind: 'result',
          model: result.model,
          content: `核查与跟进已完成，综合验收总结已更新（可直接在上方查阅或关闭 Issue）：\n\n${lead}`,
          createdAt: now,
        }])
      }
      syncLocalTrackFile(track, this.store.data.sessions)
      this.store.upsertTrack(track)
      this.store.save()
      return {
        track,
        summaryMarkdown: result.markdown,
        summaryModel: result.model,
        summaryUpdatedAt: now,
        subReports,
        qaHistory,
      }
    })()

    this.summaryInFlight.set(trackId, work)
    try {
      return await work
    } finally {
      this.summaryInFlight.delete(trackId)
    }
  }

  async getTrackReport(trackId: string, regenerate = false) {
    return await this.generateTrackSummary(trackId, regenerate)
  }

  async askTrack(
    trackId: string,
    question: string,
    opts?: { mode?: 'auto' | 'ask_only' | 'dispatch' },
  ): Promise<{
    answer: string
    model: string
    dispatched: boolean
    dispatchedRepos?: string[]
    requestId?: string
    qaHistory: IssueQaTurn[]
  } | undefined> {
    const qText = question.trim()
    if (!qText) throw new Error('question is required')
    const mode = opts?.mode ?? 'auto'
    const rep = await this.getTrackReport(trackId, false)
    if (!rep) return undefined
    const qaFile = getTrackQaPath(rep.track.trackDir)
    const now = Date.now()

    if (mode === 'dispatch') {
      const card = await this.submitRequest({ text: qText, targetTrackId: trackId })
      const answer = `已将你的要求派发为跟进任务（#${trackId}），执行完成后会自动更新总结并重新推回「需要你处理」。`
      const qaHistory = appendQaTurns(qaFile, [
        { id: newId('qa'), role: 'user', content: qText, createdAt: now },
        {
          id: newId('qa'),
          role: 'assistant',
          kind: 'dispatch',
          model: 'dispatch',
          dispatchedRequestId: card.id,
          content: answer,
          createdAt: now + 1,
        },
      ])
      return { answer, model: 'dispatch', dispatched: true, requestId: card.id, qaHistory }
    }

    const history = readQaHistory(qaFile)
    const allowDispatch = mode !== 'ask_only'
    const res = await answerIssueQuestionWithLlm({
      issueKey: rep.track.id,
      title: rep.track.title,
      requirement: rep.track.requirement,
      summaryMarkdown: rep.summaryMarkdown,
      items: rep.subReports,
      history,
      question: qText,
      allowDispatch,
      availableRepos: rep.subReports.map(x => x.repo),
      callLlm: (prompt, systemPrompt) => this.callSummaryLlm(prompt, systemPrompt),
    })

    if (allowDispatch && res.dispatch) {
      const card = await this.submitRequest({
        text: res.dispatch.mandate || qText,
        targetTrackId: trackId,
        targetRepos: res.dispatch.targetRepos,
      })
      const qaHistory = appendQaTurns(qaFile, [
        { id: newId('qa'), role: 'user', content: qText, createdAt: now },
        {
          id: newId('qa'),
          role: 'assistant',
          kind: 'dispatch',
          model: res.model,
          ...(res.dispatch.targetRepos.length > 0 ? { dispatchedRepos: res.dispatch.targetRepos } : {}),
          dispatchedRequestId: card.id,
          content: res.answer,
          createdAt: now + 1,
        },
      ])
      return {
        answer: res.answer,
        model: res.model,
        dispatched: true,
        ...(res.dispatch.targetRepos.length > 0 ? { dispatchedRepos: res.dispatch.targetRepos } : {}),
        requestId: card.id,
        qaHistory,
      }
    }

    const qaHistory = appendQaTurns(qaFile, [
      { id: newId('qa'), role: 'user', content: qText, createdAt: now },
      { id: newId('qa'), role: 'assistant', kind: 'qa', content: res.answer, model: res.model, createdAt: now + 1 },
    ])
    return { answer: res.answer, model: res.model, dispatched: false, qaHistory }
  }

  async askSession(
    sessionId: string,
    question: string,
    opts?: { mode?: 'auto' | 'ask_only' | 'dispatch' },
  ): Promise<{
    answer: string
    model: string
    dispatched: boolean
    dispatchedRepos?: string[]
    requestId?: string
    qaHistory: IssueQaTurn[]
  } | undefined> {
    const qText = question.trim()
    if (!qText) throw new Error('question is required')
    const mode = opts?.mode ?? 'auto'
    const rep = await this.getSessionReport(sessionId)
    if (!rep) return undefined
    const ws = this.store.getWorkspace(rep.session.workspaceId)
    const repo = (rep.session.issue?.repo ? String(rep.session.issue.repo) : '') || ws?.name || rep.session.title.slice(0, 28)
    const qaFile = getSessionQaPath(this.settings.stateDir, rep.session.ticketKey)
    const now = Date.now()

    if (mode === 'dispatch') {
      const card = await this.submitRequest({ text: qText, targetSessionId: sessionId })
      const answer = `已将你的要求派发回 #${rep.session.ticketKey} 继续执行，完成后会自动回传结果并重新推回「需要你处理」。`
      const qaHistory = appendQaTurns(qaFile, [
        { id: newId('qa'), role: 'user', content: qText, createdAt: now },
        {
          id: newId('qa'),
          role: 'assistant',
          kind: 'dispatch',
          model: 'dispatch',
          dispatchedRequestId: card.id,
          content: answer,
          createdAt: now + 1,
        },
      ])
      return { answer, model: 'dispatch', dispatched: true, requestId: card.id, qaHistory }
    }

    const history = readQaHistory(qaFile)
    const allowDispatch = mode !== 'ask_only'
    const res = await answerIssueQuestionWithLlm({
      issueKey: rep.session.ticketKey,
      title: rep.session.title,
      requirement: rep.session.goal || rep.session.title,
      items: [{ session: rep.session, repo, markdown: rep.markdown, acceptance: rep.acceptance }],
      history,
      question: qText,
      allowDispatch,
      availableRepos: [repo],
      callLlm: (prompt, systemPrompt) => this.callSummaryLlm(prompt, systemPrompt),
    })

    if (allowDispatch && res.dispatch) {
      const card = await this.submitRequest({
        text: res.dispatch.mandate || qText,
        targetSessionId: sessionId,
      })
      const qaHistory = appendQaTurns(qaFile, [
        { id: newId('qa'), role: 'user', content: qText, createdAt: now },
        {
          id: newId('qa'),
          role: 'assistant',
          kind: 'dispatch',
          model: res.model,
          dispatchedRepos: [repo],
          dispatchedRequestId: card.id,
          content: res.answer,
          createdAt: now + 1,
        },
      ])
      return {
        answer: res.answer,
        model: res.model,
        dispatched: true,
        dispatchedRepos: [repo],
        requestId: card.id,
        qaHistory,
      }
    }

    const qaHistory = appendQaTurns(qaFile, [
      { id: newId('qa'), role: 'user', content: qText, createdAt: now },
      { id: newId('qa'), role: 'assistant', kind: 'qa', content: res.answer, model: res.model, createdAt: now + 1 },
    ])
    return { answer: res.answer, model: res.model, dispatched: false, qaHistory }
  }

  /**
   * Send a free-text reply from the Issue detail composer. The Issue (LocalTrack)
   * stays the durable business carrier; the reply goes to its bound primary
   * execution session (or answers the single open question) — never a new session.
   */
  async replyInIssue(params: {
    trackId?: string
    sessionId?: string
    text: string
    images?: PromptImageRef[]
  }): Promise<{
    ok: boolean
    error?: string
    answer: string
    model: string
    dispatched: boolean
    requestId?: string
    replySessionId?: string
    answeredQuestionId?: string
    qaHistory?: IssueQaTurn[]
  }> {
    const text = params.text.trim()
    const images = Array.isArray(params.images) ? params.images : []
    if (!text && images.length === 0) {
      return { ok: false, error: '回复内容不能为空', answer: '', model: '', dispatched: false }
    }
    let target: ManagedSession | undefined
    if (params.sessionId) {
      target = this.store.getSession(params.sessionId)
    } else if (params.trackId) {
      const track = this.store.getTrack(params.trackId)
      if (!track) {
        return { ok: false, error: `Track ${params.trackId} not found`, answer: '', model: '', dispatched: false }
      }
      const linked = this.store.data.sessions.filter(s => s.trackId === track.id || track.sessionIds.includes(s.id))
      if (track.primarySessionId) {
        const primary = linked.find(s => s.id === track.primarySessionId)
        if (primary && primary.state !== 'aborted') target = primary
      }
      if (!target) {
        target = linked.find(s => this.store.data.questions.some(q => q.sessionId === s.id && isQuestionOpen(q.state)))
      }
      if (!target) {
        target = linked.find(s => s.state === 'running' || s.state === 'starting' || s.state === 'pending' || s.state === 'queued')
      }
      if (!target) {
        target = [...linked].filter(s => s.state !== 'aborted').sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0]
      }
    }
    if (!target) {
      return { ok: false, error: '该 Issue 暂无可交互的执行会话', answer: '', model: '', dispatched: false }
    }
    const ownerTrack = target.trackId
      ? this.store.getTrack(target.trackId)
      : (params.trackId ? this.store.getTrack(params.trackId) : undefined)
    const qaFile = ownerTrack
      ? getTrackQaPath(ownerTrack.trackDir)
      : getSessionQaPath(this.settings.stateDir, target.ticketKey)
    const openQs = this.store.data.questions.filter(q => q.sessionId === target!.id && isQuestionOpen(q.state))
    if (openQs.length === 1 && openQs[0].items.length === 1) {
      const q = openQs[0]
      const item = q.items[0]
      const res = await this.questions.answer(q.id, {
        answers: [{ id: item.id, selected: [], custom: text }],
      }, 'dashboard')
      if (!res.ok) {
        return { ok: false, error: res.error, answer: '', model: 'question/answer', dispatched: false, replySessionId: target.id, qaHistory: readQaHistory(qaFile) }
      }
      return {
        ok: true,
        answer: '已将回复作为答案提交给等待中的提问，执行会话将继续。',
        model: 'question/answer',
        dispatched: false,
        replySessionId: target.id,
        answeredQuestionId: q.id,
        qaHistory: readQaHistory(qaFile),
      }
    }
    if (openQs.length > 0) {
      return {
        ok: false,
        error: '该 Issue 有待回答的提问，请先在上方的待回答问题卡片中逐项作答后再发送自由回复。',
        answer: '',
        model: '',
        dispatched: false,
        replySessionId: target.id,
        qaHistory: readQaHistory(qaFile),
      }
    }
    const card = await this.submitRequest({
      text: text || '请查看并处理这些图片。',
      targetSessionId: target.id,
      ...(images.length > 0 ? { attachments: images } : {}),
    })
    const answer = `已直接发送至执行会话 #${target.ticketKey}（${target.id}），结果将在完成后回传汇总。`
    const now = Date.now()
    const qaHistory = appendQaTurns(qaFile, [
      { id: newId('qa'), role: 'user', content: text || '[图片附件]', createdAt: now },
      {
        id: newId('qa'),
        role: 'assistant',
        kind: 'dispatch',
        model: 'session',
        dispatchedRequestId: card.id,
        content: answer,
        createdAt: now + 1,
      },
    ])
    return {
      ok: true,
      answer,
      model: 'session',
      dispatched: true,
      requestId: card.id,
      replySessionId: target.id,
      qaHistory,
    }
  }

  /** Append an answered ask_user question to the Issue/session QA journal. */
  private recordQuestionAnswer(question: QueuedQuestion, answer: QuestionAnswerPayload, by: string): void {
    try {
      const session = this.store.getSession(question.sessionId)
      const track = session?.trackId ? this.store.getTrack(session.trackId) : undefined
      const qaFile = track
        ? getTrackQaPath(track.trackDir)
        : getSessionQaPath(this.settings.stateDir, session?.ticketKey ?? question.sessionId)
      const qText = question.items.map(it => it.question).join(' / ') || 'Worker 提问'
      const answerText = answer.answers.map((a) => {
        const item = question.items.find(it => it.id === a.id)
        const parts = [...a.selected, ...(a.custom ? [a.custom] : [])].join(', ')
        return `${item?.question ? `${item.question} → ` : ''}${parts || '(空)'}`
      }).join('\n')
      appendQaTurns(qaFile, [{
        id: newId('qa'),
        role: 'assistant',
        kind: 'clarify',
        model: 'ask_user',
        content: `**需求澄清（${by === 'router' ? 'Router 代答' : '你的回答'}）**\n\n提问：${qText}\n\n回答：${answerText}`,
        createdAt: Date.now(),
      }])
    } catch (err) {
      this.ctx.logger?.warn?.(`dsh-superagent: failed to record clarify QA: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  private async syncSessionTrackAndNotify(managed: ManagedSession): Promise<void> {
    // Ensure any GitHub PR URLs captured on this session are linked & labeled.
    for (const ref of this.sessionArtifactRefs(managed)) {
      if (ref.provider === 'github' && ref.kind === 'pr') {
        await this.onSessionGitHubPrDetected(managed, ref).catch(() => {})
      }
    }

    // For self_pr_review sessions, extract explicit Linked GitHub Issue from the report/summary.
    if (managed.intakePolicy === 'self_pr_review' && managed.trackId) {
      const tr = this.store.getTrack(managed.trackId)
      if (tr) {
        const text = readSessionReportFile(managed.reportFile) ?? managed.lastSummary ?? ''
        const explicitMatch = /Linked\s+GitHub\s+Issue\s*:\s*#(\d+)/i.exec(text)
        const extracted = explicitMatch
          ? [Number.parseInt(explicitMatch[1], 10)]
          : parseLinkedIssuesFromText(text)
        const prRec = tr.linkedPrs?.find(p => p.provider === 'github')
        const repo = prRec?.repo ?? tr.repos[0] ?? managed.issue?.repo
        const prNum = prRec?.number ?? (managed.issue?.kind === 'pr' ? managed.issue.iid : undefined)
        if (repo && extracted.length > 0) {
          let linkedAny = false
          const newlyLinkedNums: number[] = []
          for (const num of extracted) {
            if (!Number.isFinite(num) || num <= 0 || num === prNum) continue
            const url = `${normalizeGitHubHost(this.settings.githubHost)}/${repo}/issues/${num}`
            const added = this.store.linkIssueToTrack(tr.id, {
              repo,
              iid: num,
              title: `Issue #${num}`,
              url,
              provider: 'github',
              kind: 'issue',
            })
            if (added) {
              linkedAny = true
              newlyLinkedNums.push(num)
            }
          }
          if (linkedAny) {
            syncLocalTrackFile(tr, this.store.data.sessions, { preserveState: true })
            this.store.upsertTrack(tr)
          }
          if (prNum && newlyLinkedNums.length > 0) {
            await this.syncGitHubTrackingLabels(repo, prNum, [
              formatTrackLabel(tr.id),
              ...newlyLinkedNums.map(formatIssueLabel),
            ]).catch(() => {})
            for (const num of newlyLinkedNums) {
              await this.syncGitHubTrackingLabels(repo, num, [formatTrackLabel(tr.id)]).catch(() => {})
            }
          }
        }
      }
    }

    if (managed.trackId) {
      const tr = this.store.getTrack(managed.trackId)
      if (tr) {
        syncLocalTrackFile(tr, this.store.data.sessions)
        this.store.upsertTrack(tr)
        if (tr.state === 'done') {
          if (tr.mode === 'cross-repo') {
            this.pushCompletionIfAllowed(managed, `跨仓追踪 ${tr.id} 已全部完成（${tr.repos.length} 个仓库）`)
          } else {
            this.pushCompletionIfAllowed(managed, managed.lastSummary || `${managed.title} 已完成`)
          }
          const needsSummary = !tr.summaryFile
            || !tr.summaryModel
            || tr.summaryModel === 'deterministic'
            || (tr.summaryUpdatedAt ?? 0) < managed.updatedAt
          if (needsSummary) {
            void this.generateTrackSummary(tr.id, false).catch(() => {})
          }
        } else if (tr.mode !== 'cross-repo') {
          this.pushCompletionIfAllowed(managed, managed.lastSummary || `${managed.title} 已完成`)
        }
      }
    } else {
      this.pushCompletionIfAllowed(managed, managed.lastSummary || `${managed.title} 已完成`)
      if (managed.state === 'idle') {
        const qaFile = getSessionQaPath(this.settings.stateDir, managed.ticketKey)
        const hist = readQaHistory(qaFile)
        const last = hist[hist.length - 1]
        if (last && last.kind === 'dispatch') {
          const lead = extractSummaryLead(managed.lastSummary || '已完成执行，请查看上方完整报告。', 500)
          appendQaTurns(qaFile, [{
            id: newId('qa'),
            role: 'assistant',
            kind: 'result',
            model: managed.modelLabel || 'worker',
            content: `核查与跟进已完成，最新结果：\n\n${lead}`,
            createdAt: Date.now(),
          }])
        }
      }
    }

    if (managed.issue && (!managed.issue.provider || managed.issue.provider === 'gitlab')
      && this.settings.notifyGitlabComment && this.isGitLabConfigured()) {
      try {
        const note = await commentGitLabIssue(
          this.getGitLabClientOptions(),
          managed.issue.repo,
          managed.issue.iid,
          `SuperAgent (${managed.ticketKey}) 已完成本轮执行：\n\n${managed.lastSummary || managed.title}\n\n${BOT_MARKER}`,
        )
        this.store.markNoteSeen(`gl:${managed.issue.repo}#${managed.issue.iid}:note-${note.id}`)
        this.store.save()
      } catch {
        // Non-fatal optional回写.
      }
    }
    const suppressGitHubComment = managed.intakePolicy === 'external_triage'
      || managed.intakePolicy === 'self_pr_review'
      || managed.issue?.kind === 'pr'
    if (managed.issue && managed.issue.provider === 'github'
      && !suppressGitHubComment
      && this.settings.notifyGitHubComment && this.isGitHubConfigured()) {
      try {
        const comment = await commentGitHubIssue(
          this.getGitHubClientOptions(),
          managed.issue.repo,
          managed.issue.iid,
          `SuperAgent (${managed.ticketKey}) 已完成本轮执行：\n\n${managed.lastSummary || managed.title}\n\n${BOT_MARKER}`,
        )
        this.store.markNoteSeen(`gh:${managed.issue.repo}#${managed.issue.iid}:note-${comment.id}`)
        this.store.save()
      } catch {
        // Non-fatal optional回写.
      }
    }
  }

  private isGitLabConfigured(): boolean {
    if (!this.settings.gitlabEnabled || !normalizeGitLabHost(this.settings.gitlabHost)) return false
    if (this.settings.gitlabAuthMode === 'glab') return true
    return Boolean(readGitLabToken(this.settings.stateDir))
  }

  private getGitLabClientOptions() {
    return {
      host: this.settings.gitlabHost,
      authMode: this.settings.gitlabAuthMode,
      token: readGitLabToken(this.settings.stateDir),
      allowInsecureTls: this.settings.gitlabAllowInsecureTls,
    }
  }

  private isGitHubConfigured(): boolean {
    if (!this.settings.githubEnabled || !normalizeGitHubHost(this.settings.githubHost)) return false
    return Boolean(readGitHubToken(this.settings.stateDir))
  }

  private getGitHubClientOptions() {
    return {
      host: this.settings.githubHost,
      token: readGitHubToken(this.settings.stateDir),
      allowInsecureTls: this.settings.githubAllowInsecureTls,
    }
  }

  setGitHubToken(token: string): { configured: boolean; mask: string } {
    writeGitHubToken(this.settings.stateDir, token)
    const current = readGitHubToken(this.settings.stateDir)
    return { configured: Boolean(current), mask: maskToken(current) }
  }

  async listSkills(cwd?: string): Promise<SkillCatalogResult> {
    return await listAvailableSkills(this.ctx, cwd)
  }

  private async resolveRequestedSkills(text: string, explicit?: string[]): Promise<string[]> {
    const knownNames = await this.loadKnownSkillNames()
    const out: string[] = []
    const push = (raw: string) => {
      const name = String(raw ?? '').trim()
      if (!name || !isValidSkillName(name) || out.includes(name)) return
      if (knownNames.length > 0 && !knownNames.includes(name)) return
      out.push(name)
    }
    for (const s of explicit ?? []) push(s)
    for (const s of extractSkillTokensFromText(text, knownNames)) push(s)
    return out
  }

  private async loadKnownSkillNames(): Promise<string[]> {
    const cached = this.skillNamesCache
    if (cached && Date.now() - cached.at < 60_000) return cached.names
    try {
      const catalog = await listAvailableSkills(this.ctx)
      const names = catalog.skills.map(s => s.name)
      this.skillNamesCache = { names, at: Date.now() }
      return names
    } catch {
      return cached?.names ?? []
    }
  }

  setGitLabToken(token: string): { configured: boolean; mask: string } {
    writeGitLabToken(this.settings.stateDir, token)
    const current = readGitLabToken(this.settings.stateDir)
    return { configured: Boolean(current), mask: maskToken(current) }
  }

  private computeSyncDecisionKeyStatus(provider: DecisionProviderId): DashboardSnapshot['decisionKeyStatus'][DecisionProviderId] {
    const saved = readDecisionKeys(this.settings.stateDir)[provider]
    if (saved) return { configured: true, mask: maskToken(saved), source: 'saved' }
    const keyEnv = DECISION_PROVIDER_PRESETS[provider]?.keyEnv
    const fromEnv = keyEnv ? process.env[keyEnv]?.trim() : undefined
    if (fromEnv) return { configured: true, mask: maskToken(fromEnv), source: 'env' }
    return { configured: false, mask: '', source: 'none' }
  }

  getDecisionKeyStatus(provider: DecisionProviderId): DashboardSnapshot['decisionKeyStatus'][DecisionProviderId] {
    return this.decisionKeyStatusCache[provider] ?? this.computeSyncDecisionKeyStatus(provider)
  }

  async refreshDecisionKeyStatus(force = false): Promise<void> {
    const now = Date.now()
    const pending = force
      ? [...DECISION_PROVIDER_IDS]
      : DECISION_PROVIDER_IDS.filter(provider =>
          !this.decisionKeyStatusCache[provider]
          || now - (this.decisionKeyStatusCacheAt[provider] ?? 0) >= DECISION_KEY_STATUS_TTL_MS
        )
    if (pending.length === 0) return

    const prior = this.decisionKeyStatusInflight
    if (prior && !force) return prior

    const run = async (): Promise<void> => {
      const entries = await Promise.all(pending.map(async (provider) => {
        try {
          return [provider, await this.decision.describeKey(provider)] as const
        } catch {
          return [provider, this.computeSyncDecisionKeyStatus(provider)] as const
        }
      }))
      const completedAt = Date.now()
      for (const [provider, status] of entries) {
        this.decisionKeyStatusCache[provider] = status
        this.decisionKeyStatusCacheAt[provider] = completedAt
      }
    }

    let tracked: Promise<void>
    tracked = (prior ?? Promise.resolve()).then(run).finally(() => {
      if (this.decisionKeyStatusInflight === tracked) this.decisionKeyStatusInflight = undefined
    })
    this.decisionKeyStatusInflight = tracked
    return tracked
  }

  setDecisionApiKey(provider: DecisionProviderId, apiKey: string): DashboardSnapshot['decisionKeyStatus'][DecisionProviderId] {
    if (!isDecisionProviderId(provider)) throw new Error(`Unknown decision provider: ${String(provider)}`)
    writeDecisionKey(this.settings.stateDir, provider, apiKey)
    const status = this.computeSyncDecisionKeyStatus(provider)
    delete this.decisionKeyStatusCache[provider]
    delete this.decisionKeyStatusCacheAt[provider]
    return status
  }

  async testDecisionConnection(): Promise<{ ok: boolean; provider: DecisionProviderId; model: string; latencyMs: number; error?: string }> {
    return await this.decision.testConnection()
  }

  async testGitLabConnection() {
    const res = await testGitLabConnection(this.getGitLabClientOptions())
    this.gitlabConnection = {
      ok: res.ok,
      host: res.host,
      testedAt: Date.now(),
      ...(res.username ? { username: res.username } : {}),
      ...(res.error ? { error: res.error } : {}),
    }
    if (res.ok && res.username && !this.settings.gitlabUsername) {
      this.updateSettings({ gitlabUsername: res.username })
    }
    return res
  }

  async testGitHubConnection() {
    const res = await testGitHubConnection(this.getGitHubClientOptions())
    this.githubConnection = {
      ok: res.ok,
      host: res.host,
      testedAt: Date.now(),
      ...(res.username ? { username: res.username } : {}),
      ...(res.error ? { error: res.error } : {}),
    }
    if (res.ok && res.username && !this.settings.githubUsername) {
      this.updateSettings({ githubUsername: res.username })
    }
    return res
  }

  async getGlabStatus(): Promise<GlabStatus> {
    const status = await detectGlab(this.settings.gitlabHost)
    this.cachedGlabStatus = status
    return status
  }

  async installGlabCli(syncLogin = false) {
    const token = syncLogin ? readGitLabToken(this.settings.stateDir) : undefined
    const res = await installGlab({
      syncLogin,
      host: this.settings.gitlabHost,
      token,
    })
    this.cachedGlabStatus = res.status
    return res
  }

  private getDefaultScanRoots(): string[] {
    const home = homedir()
    const raw = [
      this.settings.newProjectRoot,
      path.join(home, 'workspace'),
      path.join(home, 'github'),
      path.join(home, 'projects'),
      path.join(home, 'code'),
      path.join(home, 'repo-linux'),
      path.join(home, 'vcc-repo'),
    ]
    const seen = new Set<string>()
    const out: string[] = []
    for (const dir of raw) {
      if (!dir) continue
      const resolved = path.resolve(dir)
      if (seen.has(resolved) || !existsSync(resolved)) continue
      seen.add(resolved)
      out.push(resolved)
    }
    return out
  }

  private getExplicitWorkspaceDirs(): string[] {
    return [
      ...this.listDshWorkspaces().map(w => w.cwd),
      ...this.store.data.workspaces.map(w => w.cwd),
    ].filter(Boolean)
  }

  private sourceHosts(): { gitlabHost: string; githubHost: string } {
    return { gitlabHost: this.settings.gitlabHost, githubHost: this.settings.githubHost }
  }

  private localOriginHost(localPath: string): Promise<string | undefined> {
    const key = path.resolve(localPath)
    let pending = this.originHostCache.get(key)
    if (!pending) {
      pending = readLocalOriginHost(key)
      this.originHostCache.set(key, pending)
    }
    return pending
  }

  async searchLocalRepoDirs(query = '', limit = 80, provider?: SourceProvider): Promise<LocalRepoDirCandidate[]> {
    const hostFilter = provider === 'github'
      ? (this.settings.githubHost || 'https://github.com')
      : (this.settings.gitlabHost || undefined)
    const dirs = await scanLocalGitDirs({
      roots: this.getDefaultScanRoots(),
      explicitDirs: this.getExplicitWorkspaceDirs(),
      query,
      hostFilter,
      limit,
    })
    if (!provider) return dirs
    const hosts = this.sourceHosts()
    return dirs.filter(item => !item.isGit || classifyRemoteHost(item.host, hosts) === provider)
  }

  async searchGitLabRemoteProjects(query = ''): Promise<{ projects: GitLabRemoteProject[]; error?: string }> {
    const localDirs = await this.searchLocalRepoDirs('', 120, 'gitlab')
    const localByRepo = new Map<string, string>()
    for (const d of localDirs) {
      if (d.repo) localByRepo.set(d.repo.toLowerCase(), d.localPath)
    }

    if (!normalizeGitLabHost(this.settings.gitlabHost)) {
      return { projects: [], error: '未配置 GitLab Host，仅展示本地扫描结果' }
    }
    if (this.settings.gitlabAuthMode !== 'glab' && !readGitLabToken(this.settings.stateDir)) {
      return { projects: [], error: '未配置 GitLab Token，仅展示本地扫描结果' }
    }

    try {
      const remote = await searchGitLabProjects(this.getGitLabClientOptions(), query)
      const projects = remote.map(p => {
        const matchedLocalPath = localByRepo.get(p.repo.toLowerCase())
        return matchedLocalPath ? { ...p, matchedLocalPath } : p
      })
      return { projects }
    } catch (err) {
      return {
        projects: [],
        error: redactText(err instanceof Error ? err.message : String(err), 180),
      }
    }
  }

  async searchGitHubRemoteRepos(query = ''): Promise<{ projects: GitHubRemoteRepo[]; error?: string }> {
    const localDirs = await this.searchLocalRepoDirs('', 120, 'github')
    const localByRepo = new Map<string, string>()
    for (const d of localDirs) {
      if (d.repo) localByRepo.set(d.repo.toLowerCase(), d.localPath)
    }
    if (!normalizeGitHubHost(this.settings.githubHost)) {
      return { projects: [], error: '未配置 GitHub Host，仅展示本地扫描结果' }
    }
    if (!readGitHubToken(this.settings.stateDir)) {
      return { projects: [], error: '未配置 GitHub Token，仅展示本地扫描结果' }
    }
    try {
      const remote = await searchGitHubRepos(this.getGitHubClientOptions(), query, this.settings.githubScope || undefined)
      const projects = remote.map(p => {
        const matchedLocalPath = localByRepo.get(p.repo.toLowerCase())
        return matchedLocalPath ? { ...p, matchedLocalPath } : p
      })
      return { projects }
    } catch (err) {
      return {
        projects: [],
        error: redactText(err instanceof Error ? err.message : String(err), 180),
      }
    }
  }

  async cloneGitLabRepoLocal(params: { repo: string; targetDir?: string; cloneUrl?: string }) {
    const repo = String(params.repo ?? '').trim()
    if (!repo) throw new Error('repo is required')
    const baseName = repo.split('/').filter(Boolean).pop() || repo.replace(/[^\w.-]+/g, '-')
    const defaultRoot = this.settings.newProjectRoot || path.join(homedir(), 'workspace')
    const targetDir = params.targetDir?.trim() || path.join(defaultRoot, baseName)
    return await cloneGitLabRepo(this.getGitLabClientOptions(), {
      repo,
      targetDir,
      ...(params.cloneUrl ? { cloneUrl: params.cloneUrl } : {}),
    })
  }

  async discoverGitLabRepos() {
    const scanned = await scanLocalGitDirs({
      roots: this.getDefaultScanRoots(),
      explicitDirs: this.getExplicitWorkspaceDirs(),
      hostFilter: this.settings.gitlabHost || undefined,
      limit: 100,
    })
    const gitRepos = scanned.filter((d): d is LocalRepoDirCandidate & { host: string; repo: string } =>
      Boolean(d.isGit && d.repo && d.host),
    )
    const hosts = this.sourceHosts()
    const glKey = hostKeyOfHost(this.settings.gitlabHost)
    const chosen = gitRepos.filter(d => {
      if (classifyRemoteHost(d.host, hosts) !== 'gitlab') return false
      if (glKey && hostKeyOfHost(d.host) !== glKey) return false
      return true
    })
    const seen = new Set<string>()
    const out: Array<{ host: string; repo: string; localPath: string; branch: string }> = []
    for (const d of chosen) {
      const key = `${d.host}/${d.repo}`.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        host: d.host,
        repo: d.repo,
        localPath: d.localPath,
        branch: d.branch || 'main',
      })
    }
    return out
  }

  async discoverGitHubRepos() {
    const scanned = await scanLocalGitDirs({
      roots: this.getDefaultScanRoots(),
      explicitDirs: this.getExplicitWorkspaceDirs(),
      hostFilter: this.settings.githubHost || 'https://github.com',
      limit: 100,
    })
    const gitRepos = scanned.filter((d): d is LocalRepoDirCandidate & { host: string; repo: string } =>
      Boolean(d.isGit && d.repo && d.host),
    )
    const hosts = this.sourceHosts()
    const ghKey = hostKeyOfHost(this.settings.githubHost || 'https://github.com') || 'github.com'
    const chosen = gitRepos.filter(d => {
      if (classifyRemoteHost(d.host, hosts) !== 'github') return false
      if (ghKey && hostKeyOfHost(d.host) !== ghKey) return false
      return true
    })
    const seen = new Set<string>()
    const out: Array<{ host: string; repo: string; localPath: string; branch: string }> = []
    for (const d of chosen) {
      const key = `${d.host}/${d.repo}`.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        host: d.host,
        repo: d.repo,
        localPath: d.localPath,
        branch: d.branch || 'main',
      })
    }
    return out
  }

  async reconcileSourceRepos(): Promise<void> {
    const key = `${this.settings.gitlabHost}|${this.settings.githubHost}`
    if (this.sourceReconcilePromise) {
      await this.sourceReconcilePromise
      if (this.sourceReconcileKey === key) return
    } else if (this.sourceReconcileKey === key) {
      return
    }
    this.sourceReconcileKey = key
    const pending = this.reconcileSourceReposInner().finally(() => {
      if (this.sourceReconcilePromise === pending) this.sourceReconcilePromise = undefined
    })
    this.sourceReconcilePromise = pending
    await pending
  }

  private async reconcileSourceReposInner(): Promise<void> {
    const hosts = this.sourceHosts()
    const originHostOf = async (r: { localPath?: string; host?: string }): Promise<string | undefined> => {
      if (typeof r.host === 'string' && r.host.trim()) return r.host
      if (typeof r.localPath === 'string' && r.localPath.trim()) return await this.localOriginHost(r.localPath)
      return undefined
    }
    const keepGitlab: GitLabRepoMonitor[] = []
    const keepGithub: GitHubRepoMonitor[] = []
    const movedToGithub: GitHubRepoMonitor[] = []
    const movedToGitlab: GitLabRepoMonitor[] = []
    let changed = false

    for (const raw of this.store.data.gitlabRepos) {
      const r = raw as GitLabRepoMonitor & { host?: string }
      const cls = classifyRemoteHost(await originHostOf(r), hosts)
      const explicitGithub = (r as { provider?: string }).provider === 'github'
      if (explicitGithub || cls === 'github') {
        movedToGithub.push({ ...r, provider: 'github' })
        changed = true
      } else {
        if (r.provider !== 'gitlab') changed = true
        keepGitlab.push({ ...r, provider: 'gitlab' })
      }
    }
    for (const raw of this.store.data.githubRepos) {
      const r = raw as GitHubRepoMonitor & { host?: string }
      const cls = classifyRemoteHost(await originHostOf(r), hosts)
      const explicitGitlab = (r as { provider?: string }).provider === 'gitlab'
      if (explicitGitlab || cls === 'gitlab') {
        movedToGitlab.push({ ...r, provider: 'gitlab' })
        changed = true
      } else {
        if (r.provider !== 'github') changed = true
        keepGithub.push({ ...r, provider: 'github' })
      }
    }

    const mergeIntoGithub = (incoming: GitHubRepoMonitor) => {
      const idx = keepGithub.findIndex(x => x.repo.toLowerCase() === incoming.repo.toLowerCase())
      if (idx < 0) {
        keepGithub.push(incoming)
        return
      }
      const target = keepGithub[idx]
      keepGithub[idx] = {
        ...incoming,
        ...target,
        provider: 'github',
        localPath: target.localPath || incoming.localPath,
        labelOverride: target.labelOverride || incoming.labelOverride,
      }
    }
    const mergeIntoGitlab = (incoming: GitLabRepoMonitor) => {
      const idx = keepGitlab.findIndex(x => x.repo.toLowerCase() === incoming.repo.toLowerCase())
      if (idx < 0) {
        keepGitlab.push(incoming)
        return
      }
      const target = keepGitlab[idx]
      keepGitlab[idx] = {
        ...incoming,
        ...target,
        provider: 'gitlab',
        localPath: target.localPath || incoming.localPath,
        labelOverride: target.labelOverride || incoming.labelOverride,
      }
    }
    for (const m of movedToGithub) mergeIntoGithub(m)
    for (const m of movedToGitlab) mergeIntoGitlab(m)

    if (changed) {
      this.store.data.gitlabRepos = keepGitlab
      this.store.data.githubRepos = keepGithub
      this.store.save()
    }
  }

  async pollGitLabNow(repoFilter?: string): Promise<{ pulled: number; filtered: number; errors: string[] }> {
    if (this.gitlabPolling) return { pulled: 0, filtered: 0, errors: [] }
    if (!this.isGitLabConfigured()) return { pulled: 0, filtered: 0, errors: ['GitLab 未启用或未配置地址/认证'] }
    this.gitlabPolling = true
    let pulled = 0
    let filteredCount = 0
    const errors: string[] = []
    try {
      const targets = this.store.data.gitlabRepos.filter(r => r.enabled && (!repoFilter || r.repo === repoFilter))
      for (const monitor of targets) {
        try {
          const res = await pollGitLabRepo(
            this.getGitLabClientOptions(),
            monitor,
            {
              watchIssueCreate: this.settings.gitlabWatchIssueCreate,
              watchIssueComment: this.settings.gitlabWatchIssueComment,
              requireLabelOrMention: this.settings.gitlabRequireLabelOrMention,
              globalLabels: this.settings.gitlabIssueLabels,
              username: this.settings.gitlabUsername,
            },
            (k) => this.store.hasSeenNote(k),
          )
          for (const k of res.seenKeysToMark) this.store.markNoteSeen(k)
          for (const f of res.filtered) {
            this.store.addGitLabFiltered({ id: newId('flt'), repo: f.repo, title: f.title, reason: f.reason, createdAt: Date.now() })
            filteredCount++
          }
          monitor.lastPollAt = Date.now()
          monitor.cursorIso = res.nextCursorIso
          monitor.status = 'healthy'
          monitor.statusNote = undefined
          monitor.arrived24h += res.accepted.length
          monitor.filtered24h += res.filtered.length
          for (const trg of res.accepted) {
            pulled++
            await this.submitRequest({
              text: `[GitLab ${trg.repo}#${trg.issueIid}] ${trg.body}`,
              targetSpec: `gl:${trg.repo}`,
              issueTitle: trg.issueTitle,
              issuePolicy: 'auto',
            })
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          monitor.lastPollAt = Date.now()
          monitor.status = 'warn'
          monitor.statusNote = redactText(msg, 120)
          errors.push(`${monitor.repo}: ${msg}`)
        }
      }
      this.store.save()
    } finally {
      this.gitlabPolling = false
    }
    return { pulled, filtered: filteredCount, errors }
  }

  private async syncGitHubTrackingLabels(
    repo: string,
    number: number,
    labels: readonly string[],
  ): Promise<boolean> {
    if (!this.isGitHubConfigured() || !repo || !Number.isFinite(number) || number <= 0) return false
    const clean = [...new Set(labels.map(l => String(l ?? '').trim()).filter(Boolean))]
    if (clean.length === 0) return false
    const cacheKey = `${repo.toLowerCase()}#${Math.floor(number)}:${clean.map(l => l.toLowerCase()).sort().join(',')}`
    if (this.syncedGitHubLabels.has(cacheKey)) return true
    try {
      const ok = await addGitHubIssueLabels(this.getGitHubClientOptions(), repo, Math.floor(number), clean)
      if (ok) this.syncedGitHubLabels.add(cacheKey)
      return ok
    } catch {
      return false
    }
  }

  private async attachTriggerMetadataToTrack(track: LocalTrackRecord, trigger: SourceTriggerMeta): Promise<void> {
    let changed = false
    if (trigger.isPr) {
      const addedPr = this.store.linkPrToTrack(track.id, {
        provider: trigger.provider,
        repo: trigger.repo,
        number: trigger.number,
        url: trigger.url,
        title: trigger.title,
        author: trigger.author,
        authorRole: trigger.authorRole,
        managedBySuperAgent: false,
      })
      if (addedPr) changed = true
      for (const issNum of trigger.linkedIssueNumbers ?? []) {
        if (issNum === trigger.number) continue
        const issUrl = trigger.provider === 'github'
          ? `${normalizeGitHubHost(this.settings.githubHost)}/${trigger.repo}/issues/${issNum}`
          : `${normalizeGitLabHost(this.settings.gitlabHost)}/${trigger.repo}/-/issues/${issNum}`
        if (this.store.linkIssueToTrack(track.id, {
          repo: trigger.repo,
          iid: issNum,
          title: `Issue #${issNum}`,
          url: issUrl,
          provider: trigger.provider,
          kind: 'issue',
        })) changed = true
      }
      if (trigger.provider === 'github') {
        const labels = [
          formatTrackLabel(track.id),
          ...(trigger.linkedIssueNumbers ?? []).filter(n => n !== trigger.number).map(formatIssueLabel),
        ]
        void this.syncGitHubTrackingLabels(trigger.repo, trigger.number, labels).catch(() => {})
        for (const issNum of trigger.linkedIssueNumbers ?? []) {
          if (issNum !== trigger.number) {
            void this.syncGitHubTrackingLabels(trigger.repo, issNum, [formatTrackLabel(track.id)]).catch(() => {})
          }
        }
      }
    } else {
      const addedIss = this.store.linkIssueToTrack(track.id, {
        repo: trigger.repo,
        iid: trigger.number,
        title: trigger.title,
        url: trigger.url,
        provider: trigger.provider,
        kind: 'issue',
        author: trigger.author,
        authorRole: trigger.authorRole,
      })
      if (addedIss) changed = true
      if (trigger.provider === 'github') {
        void this.syncGitHubTrackingLabels(trigger.repo, trigger.number, [formatTrackLabel(track.id)]).catch(() => {})
      }
    }
    if (changed) {
      syncLocalTrackFile(track, this.store.data.sessions, { preserveState: true })
      this.store.upsertTrack(track)
    }
  }

  private async onSessionGitHubPrDetected(managed: ManagedSession, ref: ArtifactRef): Promise<void> {
    if (ref.provider !== 'github' || ref.kind !== 'pr' || ref.number === undefined) return
    this.store.markNoteSeen(`gh:${ref.repo}#${ref.number}:pr`)
    const req = managed.requestId ? this.store.data.requests.find(r => r.id === managed.requestId) : undefined
    const trigger = req?.sourceTrigger
    const isIncomingReviewPr = Boolean(
      trigger?.isPr
      && trigger.number === ref.number
      && trigger.repo.toLowerCase() === ref.repo.toLowerCase()
      && (managed.intakePolicy === 'external_triage' || managed.intakePolicy === 'self_pr_review'),
    )
    const tr = managed.trackId
      ? this.store.getTrack(managed.trackId)
      : this.store.data.tracks.find(t => t.sessionIds.includes(managed.id))
    if (tr) {
      const added = this.store.linkPrToTrack(tr.id, {
        provider: 'github',
        repo: ref.repo,
        number: ref.number,
        url: ref.url,
        managedBySuperAgent: !isIncomingReviewPr,
      })
      if (added) {
        syncLocalTrackFile(tr, this.store.data.sessions, { preserveState: true })
        this.store.upsertTrack(tr)
      }
    }
    if (!isIncomingReviewPr) {
      const linkedIssueNums = new Set<number>()
      if (managed.issue && managed.issue.kind !== 'pr' && managed.issue.repo.toLowerCase() === ref.repo.toLowerCase()) {
        linkedIssueNums.add(managed.issue.iid)
      }
      if (tr) {
        for (const iss of tr.issues) {
          if (iss.kind !== 'pr' && iss.repo.toLowerCase() === ref.repo.toLowerCase()) {
            linkedIssueNums.add(iss.iid)
          }
        }
      }
      linkedIssueNums.delete(ref.number)
      const labels = [
        this.settings.githubPrLabel || 'superagent',
        ...(tr ? [formatTrackLabel(tr.id)] : []),
        ...[...linkedIssueNums].map(formatIssueLabel),
      ]
      await this.syncGitHubTrackingLabels(ref.repo, ref.number, labels)
      if (tr) {
        for (const issNum of linkedIssueNums) {
          await this.syncGitHubTrackingLabels(ref.repo, issNum, [formatTrackLabel(tr.id)])
        }
      }
    }
  }

  private async reconcilePolledSuperAgentPr(trg: GitHubPolledTrigger): Promise<void> {
    const track = this.store.findTrackByRemoteRef({
      provider: 'github',
      repo: trg.repo,
      ...(trg.trackIdHint ? { trackId: trg.trackIdHint } : {}),
      ...(trg.ticketKeyHint ? { ticketKey: trg.ticketKeyHint } : {}),
      prNumber: trg.issueIid,
      issueNumbers: trg.linkedIssueNumbers,
      url: trg.issueUrl,
    })
    if (!track) {
      this.store.addGitHubFiltered({
        id: newId('flt'),
        repo: trg.repo,
        title: `PR #${trg.issueIid} ${trg.issueTitle}`,
        reason: `忽略 SuperAgent 自建 PR #${trg.issueIid}（未找到本地 Track）`,
        createdAt: Date.now(),
      })
      return
    }
    this.store.linkPrToTrack(track.id, {
      provider: 'github',
      repo: trg.repo,
      number: trg.issueIid,
      url: trg.issueUrl,
      title: trg.issueTitle,
      author: trg.author,
      authorRole: trg.authorRole,
      managedBySuperAgent: true,
    })
    const primarySession = (track.primarySessionId ? this.store.getSession(track.primarySessionId) : undefined)
      ?? this.store.data.sessions.filter(s => s.trackId === track.id || track.sessionIds.includes(s.id)).slice(-1)[0]
    if (primarySession) {
      const prev = primarySession.artifactUrls ?? []
      if (!prev.includes(trg.issueUrl)) {
        primarySession.artifactUrls = [...prev, trg.issueUrl].slice(-30)
        this.store.upsertSession(primarySession)
      }
    }
    const allIssueNums = new Set<number>()
    for (const n of trg.linkedIssueNumbers) {
      if (n !== trg.issueIid) allIssueNums.add(n)
    }
    for (const iss of track.issues) {
      if (iss.kind !== 'pr' && iss.repo.toLowerCase() === trg.repo.toLowerCase() && iss.iid !== trg.issueIid) {
        allIssueNums.add(iss.iid)
      }
    }
    for (const num of allIssueNums) {
      const issUrl = `${normalizeGitHubHost(this.settings.githubHost)}/${trg.repo}/issues/${num}`
      this.store.linkIssueToTrack(track.id, {
        repo: trg.repo,
        iid: num,
        title: `Issue #${num}`,
        url: issUrl,
        provider: 'github',
        kind: 'issue',
      })
    }
    syncLocalTrackFile(track, this.store.data.sessions, { preserveState: true })
    this.store.upsertTrack(track)

    const labels = [
      this.settings.githubPrLabel || 'superagent',
      formatTrackLabel(track.id),
      ...[...allIssueNums].map(formatIssueLabel),
    ]
    await this.syncGitHubTrackingLabels(trg.repo, trg.issueIid, labels)
    for (const num of allIssueNums) {
      await this.syncGitHubTrackingLabels(trg.repo, num, [formatTrackLabel(track.id)])
    }
    this.store.addGitHubFiltered({
      id: newId('flt'),
      repo: trg.repo,
      title: `PR #${trg.issueIid} ${trg.issueTitle}`,
      reason: `忽略 SuperAgent 自建 PR #${trg.issueIid}（已关联 ${track.id}）`,
      createdAt: Date.now(),
    })
    this.store.addEval({
      id: newId('ev'),
      decision: 'attach',
      rule: 'github-pr-self-linked',
      reason: `SuperAgent 自建 PR ${trg.repo}#${trg.issueIid} 已自动关联至 ${track.id}`,
      trackId: track.id,
      issueRef: `${trg.repo}#${trg.issueIid}`,
      createdAt: Date.now(),
    })
  }

  async pollGitHubNow(repoFilter?: string): Promise<{ pulled: number; filtered: number; errors: string[] }> {
    if (this.githubPolling) return { pulled: 0, filtered: 0, errors: [] }
    if (!this.isGitHubConfigured()) return { pulled: 0, filtered: 0, errors: ['GitHub 未启用或未配置地址/认证'] }
    this.githubPolling = true
    let pulled = 0
    let filteredCount = 0
    const errors: string[] = []
    try {
      const targets = this.store.data.githubRepos.filter(r => r.enabled && (!repoFilter || r.repo === repoFilter))
      for (const monitor of targets) {
        try {
          const res = await pollGitHubRepo(
            this.getGitHubClientOptions(),
            monitor,
            {
              watchIssueCreate: this.settings.githubWatchIssueCreate,
              watchIssueComment: this.settings.githubWatchIssueComment,
              watchPrCreate: this.settings.githubWatchPrCreate,
              requireLabelOrMention: this.settings.githubRequireLabelOrMention,
              globalLabels: this.settings.githubIssueLabels,
              prLabel: this.settings.githubPrLabel,
              username: this.settings.githubUsername,
              autoIntakeNewItems: true,
            },
            (k) => this.store.hasSeenNote(k),
          )
          for (const k of res.seenKeysToMark) this.store.markNoteSeen(k)
          for (const f of res.filtered) {
            this.store.addGitHubFiltered({ id: newId('flt'), repo: f.repo, title: f.title, reason: f.reason, createdAt: Date.now() })
            filteredCount++
          }
          for (const prTrg of res.linkedPrs) {
            await this.reconcilePolledSuperAgentPr(prTrg)
            filteredCount++
          }
          monitor.lastPollAt = Date.now()
          monitor.cursorIso = res.nextCursorIso
          monitor.status = 'healthy'
          monitor.statusNote = undefined
          monitor.filtered24h += res.filtered.length + res.linkedPrs.length
          for (const trg of res.accepted) {
            if (trg.isPr) {
              const existingPrTrack = this.store.findTrackByRemoteRef({
                provider: 'github',
                repo: trg.repo,
                prNumber: trg.issueIid,
                url: trg.issueUrl,
              })
              const alreadyOwnedBySa = existingPrTrack && (
                existingPrTrack.linkedPrs?.some(p =>
                  p.provider === 'github'
                  && p.repo.toLowerCase() === trg.repo.toLowerCase()
                  && p.number === trg.issueIid
                  && p.managedBySuperAgent,
                )
                || this.store.data.sessions.some(s =>
                  (s.trackId === existingPrTrack.id || existingPrTrack.sessionIds.includes(s.id))
                  && s.intakePolicy !== 'external_triage'
                  && s.intakePolicy !== 'self_pr_review'
                  && s.artifactUrls?.some(u => u.toLowerCase().includes(`/pull/${trg.issueIid}`)),
                )
              )
              if (alreadyOwnedBySa) {
                await this.reconcilePolledSuperAgentPr(trg)
                filteredCount++
                monitor.filtered24h += 1
                continue
              }
            }
            const intakePolicy: IntakePolicy = trg.authorRole === 'external'
              ? 'external_triage'
              : (trg.isPr ? 'self_pr_review' : 'self_fix')
            pulled++
            monitor.arrived24h += 1
            await this.submitRequest({
              text: trg.isPr
                ? `[GitHub ${trg.repo} PR #${trg.issueIid}] ${trg.body}`
                : `[GitHub ${trg.repo}#${trg.issueIid}] ${trg.body}`,
              targetSpec: `gh:${trg.repo}`,
              issueTitle: trg.issueTitle,
              issuePolicy: 'auto',
              sourceTrigger: {
                provider: 'github',
                kind: trg.kind,
                repo: trg.repo,
                number: trg.issueIid,
                title: trg.issueTitle,
                url: trg.issueUrl,
                isPr: trg.isPr,
                author: trg.author,
                authorRole: trg.authorRole,
                ...(trg.linkedIssueNumbers.length > 0 ? { linkedIssueNumbers: trg.linkedIssueNumbers } : {}),
                ...(trg.trackIdHint ? { trackIdHint: trg.trackIdHint } : {}),
                ...(trg.ticketKeyHint ? { ticketKeyHint: trg.ticketKeyHint } : {}),
                ...(trg.headBranch ? { headBranch: trg.headBranch } : {}),
                intakePolicy,
              },
            })
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err)
          monitor.lastPollAt = Date.now()
          monitor.status = 'warn'
          monitor.statusNote = redactText(msg, 120)
          errors.push(`${monitor.repo}: ${msg}`)
        }
      }
      this.store.save()
    } finally {
      this.githubPolling = false
    }
    return { pulled, filtered: filteredCount, errors }
  }

  markCompletionsRead(): number {
    return this.store.markCompletionsRead()
  }

  readTrack(trackId: string): { track: LocalTrackRecord; content: string } | undefined {
    const track = this.store.getTrack(trackId)
    if (!track) return undefined
    return { track, content: readLocalTrackFile(track) }
  }

  private readReportCached(reportFile?: string): string {
    if (!reportFile) return ''
    try {
      const st = statSync(reportFile)
      const cached = this.artifactReportCache.get(reportFile)
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.text
      const raw = readSessionReportFile(reportFile) ?? ''
      const text = raw.length > 524_288 ? raw.slice(-524_288) : raw
      this.artifactReportCache.set(reportFile, { mtimeMs: st.mtimeMs, size: st.size, text })
      return text
    } catch {
      this.artifactReportCache.delete(reportFile)
      return ''
    }
  }

  private sessionArtifactRefs(s: ManagedSession): ArtifactRef[] {
    return extractArtifactRefsFromTexts([
      this.readReportCached(s.reportFile),
      s.lastSummary ?? '',
      (s.artifactUrls ?? []).join('\n'),
    ])
  }

  private relatedIssueOk(iss?: { repo?: string; iid?: number; url?: string; provider?: string }): boolean {
    if (!iss?.repo || !iss.iid || iss.iid <= 0 || iss.provider === 'github') return false
    const cls = classifyRemoteHost(iss.url, {
      gitlabHost: this.settings.gitlabHost,
      githubHost: this.settings.githubHost,
    })
    return cls !== 'github'
  }

  private isArtifactStatusFresh(entry: { ok: boolean; checkedAt: number; status?: TaskArtifactStatus }, now: number): boolean {
    const terminal = entry.status === 'Merged' || entry.status === 'Closed' || entry.status === 'Released'
    const ttl = entry.ok ? (terminal ? ARTIFACT_TTL_CLOSED_MS : ARTIFACT_TTL_OPEN_MS) : ARTIFACT_TTL_FAIL_MS
    return now - entry.checkedAt < ttl
  }

  private isRelatedMrCacheFresh(entry: { ok: boolean; checkedAt: number; artifacts: TaskArtifact[] }, now: number): boolean {
    const terminal = entry.artifacts.length > 0 && entry.artifacts.every(a => a.status === 'Merged' || a.status === 'Closed')
    const ttl = entry.ok ? (terminal ? ARTIFACT_TTL_CLOSED_MS : ARTIFACT_TTL_OPEN_MS) : ARTIFACT_TTL_FAIL_MS
    return now - entry.checkedAt < ttl
  }

  private artifactFromRef(ref: ArtifactRef): TaskArtifact {
    const cached = this.artifactStatusCache.get(ref.key)
    const defaultStatus: TaskArtifactStatus = ref.kind === 'release' ? 'Released' : 'Unknown'
    return {
      key: ref.key,
      provider: ref.provider,
      kind: ref.kind,
      repo: ref.repo,
      host: ref.host,
      ...(ref.number !== undefined ? { number: ref.number } : {}),
      ...(ref.tag !== undefined ? { tag: ref.tag } : {}),
      label: ref.label,
      url: ref.url,
      status: cached?.status ?? defaultStatus,
      ...(cached?.title ? { title: cached.title } : {}),
    }
  }

  private artifactFromDeliverableMr(mr: { iid: string; title: string; status: TaskArtifactStatus; url?: string }, fallbackRepo?: string): TaskArtifact | undefined {
    const m = /(\d+)/.exec(String(mr.iid ?? ''))
    const number = m ? Number(m[1]) : NaN
    if (!Number.isFinite(number) || number <= 0) return undefined
    let url = mr.url || ''
    let host = ''
    let repo = ''
    if (url) {
      try {
        const u = new URL(url)
        if (u.protocol !== 'http:' && u.protocol !== 'https:') {
          url = ''
        } else {
          host = u.host.toLowerCase()
          const gm = /^\/(.+?)\/-\/merge_requests\/(\d+)/.exec(u.pathname)
          if (gm) repo = gm[1]
          const origin = u.origin
          if (!repo && fallbackRepo) repo = fallbackRepo
          if (!repo || !host) return undefined
          const canonical = `${origin}/${repo}/-/merge_requests/${number}`
          const key = artifactKeyOf({ kind: 'mr', host, repo, number })
          return {
            key,
            provider: 'gitlab',
            kind: 'mr',
            repo,
            host,
            number,
            label: `MR !${number}`,
            url: canonical,
            status: mr.status,
            ...(mr.title ? { title: mr.title } : {}),
          }
        }
      } catch {
        url = ''
        host = ''
        repo = ''
      }
    }
    if (!fallbackRepo) return undefined
    repo = fallbackRepo
    const origin = normalizeGitLabHost(this.settings.gitlabHost)
    if (!origin) return undefined
    host = hostKeyOfHost(origin)
    const key = artifactKeyOf({ kind: 'mr', host, repo, number })
    return {
      key,
      provider: 'gitlab',
      kind: 'mr',
      repo,
      host,
      number,
      label: `MR !${number}`,
      url: `${origin}/${repo}/-/merge_requests/${number}`,
      status: mr.status,
      ...(mr.title ? { title: mr.title } : {}),
    }
  }

  private computeSnapshotArtifacts(
    sessions: readonly ManagedSession[],
    tracks: readonly LocalTrackRecord[],
  ): { bySession: Map<string, TaskArtifact[]>; byTrack: Map<string, TaskArtifact[]> } {
    const bySession = new Map<string, TaskArtifact[]>()
    const byTrack = new Map<string, TaskArtifact[]>()
    for (const s of sessions) {
      const lists: TaskArtifact[][] = []
      const refs = this.sessionArtifactRefs(s)
      if (refs.length > 0) lists.push(refs.map(r => this.artifactFromRef(r)))
      const issueRepo = this.relatedIssueOk(s.issue) ? s.issue!.repo : undefined
      if (s.deliverables?.mrs?.length) {
        const mrs = s.deliverables.mrs.flatMap(mr => {
          const a = this.artifactFromDeliverableMr(mr, issueRepo)
          return a ? [a] : []
        })
        if (mrs.length > 0) lists.push(mrs)
      }
      if (s.issue && this.relatedIssueOk(s.issue)) {
        const rel = this.artifactRelatedMrCache.get(`${String(s.issue.repo).toLowerCase()}#${s.issue.iid}`)
        if (rel?.artifacts.length) lists.push(rel.artifacts)
      }
      const merged = mergeTaskArtifacts(lists)
      if (merged.length > 0) bySession.set(s.id, merged)
    }
    for (const t of tracks) {
      const lists: TaskArtifact[][] = []
      const linked = sessions.filter(x => x.trackId === t.id || (t.sessionIds ?? []).includes(x.id))
      for (const s of linked) {
        const list = bySession.get(s.id)
        if (list?.length) lists.push(list)
      }
      for (const iss of t.issues ?? []) {
        if (!this.relatedIssueOk(iss)) continue
        const rel = this.artifactRelatedMrCache.get(`${String(iss.repo).toLowerCase()}#${iss.iid}`)
        if (rel?.artifacts.length) lists.push(rel.artifacts)
      }
      if (t.linkedPrs?.length) {
        const linkedArts: TaskArtifact[] = []
        for (const pr of t.linkedPrs) {
          const host = hostKeyOfHost(pr.url) || (pr.provider === 'github' ? hostKeyOfHost(this.settings.githubHost) || 'github.com' : hostKeyOfHost(this.settings.gitlabHost))
          if (!host) continue
          const kind = pr.provider === 'github' ? 'pr' : 'mr'
          const key = artifactKeyOf({ kind, host, repo: pr.repo, number: pr.number })
          const cached = this.artifactStatusCache.get(key)
          linkedArts.push({
            key,
            provider: pr.provider,
            kind,
            repo: pr.repo,
            host,
            number: pr.number,
            label: kind === 'pr' ? `PR #${pr.number}` : `MR !${pr.number}`,
            url: pr.url,
            status: cached?.status ?? 'Unknown',
            ...(cached?.title || pr.title ? { title: cached?.title || pr.title } : {}),
          })
        }
        if (linkedArts.length > 0) lists.push(linkedArts)
      }
      const merged = mergeTaskArtifacts(lists)
      if (merged.length > 0) byTrack.set(t.id, merged)
    }
    return { bySession, byTrack }
  }

  private async backfillArtifactUrlsOnce(): Promise<void> {
    const controller = this.ctx.get('sessionController') as {
      resolveAgent?: (id: SessionId) => Promise<{
        agent?: { session?: { readEvents?: () => Promise<readonly unknown[]> } }
        error?: unknown
      }>
    } | undefined
    if (typeof controller?.resolveAgent !== 'function') return
    const cutoff = Date.now() - 300_000
    const pending = this.store.data.sessions
      .filter(s => (this.artifactBackfillAt.get(s.id) ?? 0) <= cutoff)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, 3)
    for (const s of pending) {
      this.artifactBackfillAt.set(s.id, Date.now())
      try {
        const resolved = await controller.resolveAgent(s.id as SessionId)
        if (!resolved || 'error' in resolved) continue
        const session = resolved.agent?.session
        const readEvents = session?.readEvents
        if (typeof readEvents !== 'function') continue
        const events = await readEvents.call(session)
        if (!Array.isArray(events) || events.length === 0) continue
        const urls: string[] = []
        for (const raw of events.slice(-1500)) {
          const ev = raw as { type?: string; data?: unknown }
          const text = extractTextFromEvent(ev)
          if (!text) continue
          for (const ref of extractArtifactRefsFromText(text)) urls.push(ref.url)
        }
        if (urls.length === 0) continue
        const prev = s.artifactUrls ?? []
        const merged = [...new Set([...prev, ...urls])].slice(-30)
        if (merged.length !== prev.length || merged.some((u, i) => u !== prev[i])) {
          s.artifactUrls = merged
          this.store.save()
        }
      } catch {
        // Non-fatal: URL tags from reports/summary remain available.
      }
    }
  }

  private async enrichArtifactStatusesOnce(): Promise<void> {
    const now = Date.now()
    const refsByKey = new Map<string, ArtifactRef>()
    for (const s of this.store.data.sessions) {
      for (const ref of this.sessionArtifactRefs(s)) {
        if (ref.kind !== 'pr' && ref.kind !== 'mr') continue
        if (!refsByKey.has(ref.key)) refsByKey.set(ref.key, ref)
      }
    }
    for (const t of this.store.data.tracks) {
      for (const pr of t.linkedPrs ?? []) {
        for (const ref of extractArtifactRefsFromText(pr.url)) {
          if (ref.kind !== 'pr' && ref.kind !== 'mr') continue
          if (!refsByKey.has(ref.key)) refsByKey.set(ref.key, ref)
        }
      }
    }
    const due: ArtifactRef[] = []
    for (const ref of refsByKey.values()) {
      const cached = this.artifactStatusCache.get(ref.key)
      if (cached && this.isArtifactStatusFresh(cached, now)) continue
      due.push(ref)
      if (due.length >= 24) break
    }
    if (due.length === 0) return
    const ghExpected = hostKeyOfHost(this.settings.githubHost) || 'github.com'
    const glExpected = hostKeyOfHost(this.settings.gitlabHost)
    for (let i = 0; i < due.length; i += 8) {
      const batch = due.slice(i, i + 8)
      await Promise.all(batch.map(async ref => {
        const prev = this.artifactStatusCache.get(ref.key)
        if (ref.number === undefined) return
        if (ref.provider === 'github') {
          if (ref.kind !== 'pr' || !this.isGitHubConfigured() || hostKeyOfHost(ref.origin) !== ghExpected) return
          try {
            const pr = await fetchGitHubPull({ ...this.getGitHubClientOptions(), timeoutMs: 8_000 }, ref.repo, ref.number)
            this.artifactStatusCache.set(ref.key, {
              status: pr.status,
              ...(pr.title ? { title: pr.title } : {}),
              checkedAt: Date.now(),
              ok: true,
            })
          } catch {
            this.artifactStatusCache.set(ref.key, {
              status: prev?.status ?? 'Unknown',
              ...(prev?.title ? { title: prev.title } : {}),
              checkedAt: Date.now(),
              ok: false,
            })
          }
        } else if (ref.provider === 'gitlab') {
          if (ref.kind !== 'mr' || !glExpected || !this.isGitLabConfigured() || hostKeyOfHost(ref.origin) !== glExpected) return
          try {
            const mr = await fetchMergeRequest({ ...this.getGitLabClientOptions(), timeoutMs: 8_000 }, ref.repo, ref.number)
            if (!mr) throw new Error('merge request not found')
            this.artifactStatusCache.set(ref.key, {
              status: mr.status,
              ...(mr.title ? { title: mr.title } : {}),
              checkedAt: Date.now(),
              ok: true,
            })
          } catch {
            this.artifactStatusCache.set(ref.key, {
              status: prev?.status ?? 'Unknown',
              ...(prev?.title ? { title: prev.title } : {}),
              checkedAt: Date.now(),
              ok: false,
            })
          }
        }
      }))
    }
  }

  private async refreshRelatedMrsOnce(): Promise<void> {
    if (!this.isGitLabConfigured()) return
    const expectedHost = hostKeyOfHost(this.settings.gitlabHost)
    if (!expectedHost) return
    const issues = new Map<string, { repo: string; iid: number }>()
    const addIssue = (iss?: { repo?: string; iid?: number; url?: string; provider?: string }) => {
      if (!iss || !this.relatedIssueOk(iss)) return
      if (iss.url && hostKeyOfHost(iss.url) !== expectedHost) return
      const key = `${String(iss.repo).toLowerCase()}#${iss.iid}`
      if (!issues.has(key)) issues.set(key, { repo: String(iss.repo), iid: Number(iss.iid) })
    }
    for (const s of this.store.data.sessions) addIssue(s.issue)
    for (const t of this.store.data.tracks) for (const iss of t.issues ?? []) addIssue(iss)
    const now = Date.now()
    const due: Array<{ key: string; repo: string; iid: number }> = []
    for (const [key, iss] of issues) {
      const cached = this.artifactRelatedMrCache.get(key)
      if (cached && this.isRelatedMrCacheFresh(cached, now)) continue
      due.push({ key, ...iss })
      if (due.length >= 6) break
    }
    if (due.length === 0) return
    const opts = { ...this.getGitLabClientOptions(), timeoutMs: 8_000 }
    await Promise.all(due.map(async ({ key, repo, iid }) => {
      const prev = this.artifactRelatedMrCache.get(key)
      try {
        const mrs = await fetchIssueRelatedMrs(opts, repo, iid)
        const artifacts = mrs.flatMap(mr => {
          const a = this.artifactFromDeliverableMr(mr, repo)
          return a ? [a] : []
        })
        this.artifactRelatedMrCache.set(key, { artifacts: mergeTaskArtifacts([artifacts]), checkedAt: Date.now(), ok: true })
      } catch {
        this.artifactRelatedMrCache.set(key, { artifacts: prev?.artifacts ?? [], checkedAt: Date.now(), ok: false })
      }
    }))
  }

  /** Non-throwing single-flight refresh: backfill event URLs, live statuses & GitLab related MRs. */
  async refreshArtifactsNow(): Promise<void> {
    if (this.artifactRefreshPromise) return await this.artifactRefreshPromise
    const pending = Promise.allSettled([
      this.backfillArtifactUrlsOnce(),
      this.enrichArtifactStatusesOnce(),
      this.refreshRelatedMrsOnce(),
    ]).then(() => undefined).catch(() => {})
    this.artifactRefreshPromise = pending
    try {
      await pending
    } finally {
      if (this.artifactRefreshPromise === pending) this.artifactRefreshPromise = undefined
    }
  }

  snapshot(): DashboardSnapshot {
    const sortedQs = sortQuestions(this.store.data.questions)
    const pendingQuestionsTotal = sortedQs.filter(q => isQuestionOpen(q.state)).length
    const token = readGitLabToken(this.settings.stateDir)
    const ghToken = readGitHubToken(this.settings.stateDir)
    const decisionKeyStatus = {} as DashboardSnapshot['decisionKeyStatus']
    for (const provider of DECISION_PROVIDER_IDS) {
      decisionKeyStatus[provider] = this.getDecisionKeyStatus(provider)
    }
    const { bySession, byTrack } = this.computeSnapshotArtifacts(this.store.data.sessions, this.store.data.tracks)
    return {
      now: Date.now(),
      runtime: { ...this.store.data.runtime },
      activeSlots: this.store.activeSlotCount(),
      maxSlots: this.settings.maxConcurrentWorkers,
      pendingQuestionsTotal,
      workspaces: this.store.workspaceSnapshots(),
      requests: [...this.store.data.requests].reverse(),
      dispatches: [...this.store.data.dispatches].reverse(),
      sessions: [...this.store.data.sessions].reverse().map(s => {
        const artifacts = bySession.get(s.id)
        return artifacts?.length ? { ...s, artifacts } : s
      }),
      questions: sortedQs,
      routerInbox: [...this.store.data.routerInbox].reverse(),
      gitlabRepos: this.store.data.gitlabRepos
        .filter(r => (r as { provider?: string }).provider !== 'github')
        .map(r => ({ ...r, provider: 'gitlab' as const })),
      gitlabFiltered: [...this.store.data.gitlabFiltered].reverse(),
      githubRepos: this.store.data.githubRepos
        .filter(r => (r as { provider?: string }).provider !== 'gitlab')
        .map(r => ({ ...r, provider: 'github' as const })),
      githubFiltered: [...this.store.data.githubFiltered].reverse(),
      tracks: [...this.store.data.tracks].reverse().map(t => {
        const artifacts = byTrack.get(t.id)
        return {
          ...t,
          ...(artifacts?.length ? { artifacts } : {}),
          summaryGenerating: this.summaryInFlight.has(t.id),
        }
      }),
      worktrees: [...this.store.data.worktrees].reverse(),
      evals: [...this.store.data.evals].reverse(),
      completions: [...this.store.data.completions].reverse(),
      recentCompleted: buildRecentCompleted(this.store.data.sessions, this.store.data.tracks),
      gitlabTokenConfigured: Boolean(token),
      gitlabTokenMask: maskToken(token),
      githubTokenConfigured: Boolean(ghToken),
      githubTokenMask: maskToken(ghToken),
      ...(this.githubConnection ? { githubConnection: { ...this.githubConnection } } : {}),
      ...(this.gitlabConnection ? { gitlabConnection: { ...this.gitlabConnection } } : {}),
      decisionKeyStatus,
      ...(this.cachedGlabStatus ? { glabStatus: this.cachedGlabStatus } : {}),
      settings: { ...this.settings },
      decisionHealth: this.decision.health(),
      dshWorkspaces: this.listDshWorkspaces(),
    }
  }

  async applyRouterModel(): Promise<void> {
    const rid = this.store.data.runtime.routerSessionId
    if (!rid || !this.settings.routerProvider || !this.settings.routerModel) return
    const controller = this.ctx.get('sessionController')
    if (!controller?.selectModel) return
    try {
      await controller.selectModel({
        sessionId: rid as SessionId,
        provider: this.settings.routerProvider,
        model: this.settings.routerModel,
        ...(this.settings.routerEffort ? { reasoningEffort: ReasoningEffortId(this.settings.routerEffort) } : {}),
      })
    } catch {
      // Non-fatal if host rejects the model selection.
    }
  }

  async listLlmCatalog(): Promise<LlmCatalogProvider[]> {
    const llm = this.ctx.get('llm') as {
      listProviders?(): readonly { id: string; name?: string }[]
      listModels?(provider: string): Promise<readonly { id: string; name?: string }[]>
      resolveModelInfo?(provider: string, model: string): Promise<{
        reasoning?: {
          efforts?: readonly { id: string; name?: string }[]
          defaultEffort?: string
        }
      }>
    } | undefined
    if (typeof llm?.listProviders !== 'function') return []
    let providers: readonly { id: string; name?: string }[] = []
    try {
      providers = llm.listProviders().filter(p => p.id !== DEFAULT_ORCHESTRATOR_PROVIDER)
    } catch {
      return []
    }
    return await Promise.all(providers.map(async (p): Promise<LlmCatalogProvider> => {
      const listed = typeof llm.listModels === 'function'
        ? await llm.listModels(p.id).catch(() => [])
        : []
      const models = await Promise.all(listed.map(async (m) => {
        if (typeof llm.resolveModelInfo !== 'function') {
          return { id: m.id, name: m.name || m.id }
        }
        const info = await llm.resolveModelInfo(p.id, m.id).catch(() => undefined)
        const efforts = (info?.reasoning?.efforts ?? []).map(e => ({
          id: String(e.id),
          name: e.name || String(e.id),
        }))
        const defaultEffort = info?.reasoning?.defaultEffort ? String(info.reasoning.defaultEffort) : ''
        return {
          id: m.id,
          name: m.name || m.id,
          efforts,
          defaultEffort,
        }
      }))
      return {
        id: p.id,
        name: p.name || p.id,
        models,
      }
    }))
  }

  async snapshotAsync(): Promise<DashboardSnapshot> {
    await this.reconcileSourceRepos().catch(() => {})
    void this.refreshArtifactsNow().catch(() => {})
    const staleNow = Date.now()
    if (this.store.data.sessions.some(s => s.state === 'running' && staleNow - s.updatedAt > 15_000)) {
      await this.reconcileRunningSessions({ includeStarting: false, minSilentMs: 15_000 }).catch(() => 0)
    }
    await this.refreshDecisionKeyStatus().catch(() => {})
    const base = this.snapshot()
    const [{ combos, available }, llmCatalog] = await Promise.all([
      this.listOrchestratorCombos(),
      this.listLlmCatalog(),
    ])
    return {
      ...base,
      orchestratorCombos: combos,
      orchestratorAvailable: available,
      llmCatalog,
    }
  }

  private async promptRouterForQuestion(question: QueuedQuestion): Promise<void> {
    try {
      this.store.data.runtime.routerState = 'reviewing_question'
      this.store.save()
      const router = await this.ensureRouterAgent()
      const req = question.requestId
        ? this.store.data.requests.find(r => r.id === question.requestId)
        : undefined
      const prompt = [
        `Worker Question Triage: questionId=${question.id}`,
        `Original Request: ${req?.text ?? '(unknown)'}`,
        `Category hint: ${question.category} (risk=${question.triage?.riskLevel ?? 'n/a'})`,
        `Questions: ${JSON.stringify(question.items)}`,
        'Call superagent_triage_question with action="answer" ONLY if directly answerable from the original request with zero security risk; otherwise call action="escalate" with a short recommendedOption and reason.',
      ].join('\n\n')
      await this.sendToAgent(router, prompt, 'steer')
    } catch {
      this.questions.escalate(question.id, undefined, 'Router triage unavailable')
    }
  }

  private async notifyRouterWorkerFinished(session: ManagedSession): Promise<void> {
    try {
      if (!this.store.data.runtime.routerSessionId) return
      const router = await this.ensureRouterAgent()
      const msg = `[Internal Worker Notice — Do NOT dispatch a new worker unless an explicit user request requires it] workspace=${session.workspaceId} session=${session.id} title="${session.title}" state=${session.state} summary=${session.lastSummary ?? 'done'}`
      await this.sendToAgent(router, msg, 'queue')
    } catch {
      // Non-fatal notification.
    }
  }

  private async deliverContinuedAnswer(question: QueuedQuestion, payload: QuestionAnswerPayload): Promise<boolean> {
    try {
      const controller = this.ctx.get('sessionController')
      if (!controller) return false
      const resolved = await controller.resolveAgent(question.sessionId as SessionId)
      if ('error' in resolved) return false
      const uq = this.ctx.get('userQuestions') as {
        answer?(agent: Agent, callId: string, ans: QuestionAnswerPayload): boolean
      } | undefined
      let deliveredByHost = false
      try {
        deliveredByHost = Boolean(uq?.answer?.(resolved.agent, question.callId, payload))
      } catch {
        deliveredByHost = false
      }
      if (deliveredByHost) {
        return true
      }
      const questionSummary = question.items.map(it => it.question).join(' / ').slice(0, 300)
      const summary = payload.answers
        .map(a => `${a.id}: ${[...a.selected, ...(a.custom ? [a.custom] : [])].join(', ')}`)
        .join('; ')
      await this.sendToAgent(
        resolved.agent,
        `[Late Answer to ${question.callId}]${questionSummary ? ` 之前的问题：${questionSummary}` : ''}\n用户的回答：${summary}`,
        'steer',
      )
      return true
    } catch {
      return false
    }
  }

  private async sendToAgent(agent: Agent, text: string, mode: 'queue' | 'steer' = 'queue', images: readonly PromptImageRef[] = []): Promise<void> {
    const msg = createUserMessage({
      content: buildPromptContent(text, images) as never,
      source: { kind: 'user' } as never,
    })
    const a = agent as unknown as {
      followup?(m: unknown): void | Promise<void>
      steer?(m: unknown): void | Promise<void>
    }
    if (mode === 'steer' && typeof a.steer === 'function') {
      await a.steer(msg)
      return
    }
    if (typeof a.followup === 'function') {
      await a.followup(msg)
      return
    }
    const controller = this.ctx.get('sessionController')
    if (controller?.prompt) {
      const promptContent = images.length > 0
        ? [
            { type: 'text', text },
            ...images.map(img => ({ type: 'image', attachment: img, encodedBytes: img.bytes })),
          ]
        : [{ type: 'text', text }]
      await controller.prompt({
        requestId: newId('prm') as never,
        sessionId: agent.id,
        mode,
        content: promptContent as never,
      }, { kind: 'user' } as never)
      return
    }
    void ReasoningEffortId
    throw new Error('No prompt delivery path available on agent')
  }
}
