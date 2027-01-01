/**
 * Atomic persistent store and deterministic state-derivation helpers.
 *
 * All four entity state machines derive rollups cleanly from primary records:
 * - Question priority: security/approval/plan-review (0) > requirement (1) > other (2)
 * - Worker state: paused > attention (pending questions) > saturated > active > idle
 * - Request state: terminal > attention > in_progress > dispatched > clarifying/routing/queued
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type {
  CompletionNotice,
  DispatchRecord,
  EvalRecord,
  GitHubRepoMonitor,
  GitLabFilteredItem,
  GitLabIssueLink,
  GitLabRepoMonitor,
  LinkedPrRecord,
  LocalTrackRecord,
  ManagedSession,
  OutboundMessage,
  QuestionCategory,
  QuestionItemSnapshot,
  QuestionPriority,
  QuestionState,
  QueuedQuestion,
  RequestState,
  RouterInboxItem,
  SourceProvider,
  SuperAgentStateData,
  TicketRecord,
  TicketRelatedRef,
  RemoteThreadRef,
  TrackedWorktreeRecord,
  UserRequestCard,
  WorkerSnapshot,
  WorkerState,
  WorkspaceConfig,
} from './types.ts'
import { completionDedupeKey } from './recent.ts'
import { migrateStateToTicketModel } from './migration.ts'
import { isLoopbackOrTestHost, normalizeHostKey, normalizeTicketId, threadKey } from './tickets.ts'

const MAX_REQUESTS = 200
const MAX_DISPATCHES = 400
const MAX_SESSIONS = 400
const MAX_QUESTIONS = 500
const MAX_INBOX = 200
const MAX_FILTERED = 200
const MAX_SEEN_NOTES = 1000
const MAX_EVALS = 300
const MAX_COMPLETIONS = 100
const MAX_TRACKS = 200
const MAX_WORKTREES = 2500
const MAX_TICKETS = 500
const MAX_OUTBOX = 1000

export function createEmptyState(): SuperAgentStateData {
  return {
    version: 1,
    nextTicketSeq: 1,
    nextTrackSeq: 1,
    workspaces: [],
    requests: [],
    dispatches: [],
    sessions: [],
    questions: [],
    routerInbox: [],
    gitlabRepos: [],
    gitlabFiltered: [],
    githubRepos: [],
    githubFiltered: [],
    gitlabSeenNoteIds: [],
    tracks: [],
    worktrees: [],
    evals: [],
    completions: [],
    tickets: [],
    outbox: [],
    remoteQueue: { queue: [], running: [], starts: [] },
    schemaVersion: 2,
    runtime: {
      routerState: 'idle',
      paused: false,
    },
  }
}

export function priorityForCategory(category: QuestionCategory, hardHumanGate: boolean): QuestionPriority {
  if (hardHumanGate || category === 'security') return 0
  if (category === 'requirement') return 1
  return 2
}

const SECURITY_PATTERN = /\b(rm\s+-rf|drop\s+table|delete|force\s+push|git\s+push|prod|production|secret|token|key|password|credential|sudo|permission|approve|deploy|billing|payment)\b|删除|强推|生产环境|密钥|凭证|权限|部署|扣费|覆盖|不可逆/i

export function detectHardHumanGate(items: readonly QuestionItemSnapshot[]): boolean {
  for (const item of items) {
    if (item.intentKind === 'approval' || item.intentKind === 'plan-review') return true
    if (SECURITY_PATTERN.test(item.question) || (item.detail && SECURITY_PATTERN.test(item.detail))) return true
  }
  return false
}

export function isQuestionOpen(state: QuestionState): boolean {
  return state === 'queued' || state === 'triaging' || state === 'pending_human'
}

export function sortQuestions(questions: readonly QueuedQuestion[]): QueuedQuestion[] {
  return [...questions].sort((a, b) => {
    const aOpen = isQuestionOpen(a.state) ? 0 : 1
    const bOpen = isQuestionOpen(b.state) ? 0 : 1
    if (aOpen !== bOpen) return aOpen - bOpen
    if (aOpen === 0) {
      if (a.priority !== b.priority) return a.priority - b.priority
      return a.createdAt - b.createdAt
    }
    return (b.answeredAt ?? b.createdAt) - (a.answeredAt ?? a.createdAt)
  })
}

export function deriveWorkerState(
  workspace: WorkspaceConfig,
  sessions: readonly ManagedSession[],
  openQuestions: readonly QueuedQuestion[],
): WorkerState {
  if (workspace.paused) return 'paused'
  const wsPending = openQuestions.filter(q => q.workspaceId === workspace.id && isQuestionOpen(q.state)).length
  const wsSessions = sessions.filter(s => s.workspaceId === workspace.id)
  if (wsPending > 0 || wsSessions.some(s => s.state === 'pending')) return 'attention'
  const active = wsSessions.filter(s => s.holdsSlot && (s.state === 'running' || s.state === 'starting')).length
  if (active >= Math.max(1, workspace.maxConcurrency)) return 'saturated'
  if (active > 0) return 'active'
  return 'idle'
}

export function deriveRequestState(
  request: UserRequestCard,
  sessions: readonly ManagedSession[],
  questions: readonly QueuedQuestion[],
): RequestState {
  if (request.state === 'cancelled') return 'cancelled'
  const linked = sessions.filter(s => s.requestId === request.id || request.attachedSessionId === s.id)
  if (linked.length === 0) return request.state
  const openQ = questions.some(q => (q.requestId === request.id || linked.some(s => s.id === q.sessionId)) && isQuestionOpen(q.state))
  if (openQ || linked.some(s => s.state === 'pending')) return 'attention'
  if (linked.some(s => s.state === 'running' || s.state === 'starting')) return 'in_progress'
  if (linked.some(s => s.state === 'queued')) return 'dispatched'
  if (linked.some(s => isSessionAwaitingReview(s))) return 'attention'
  if (linked.every(s => s.state === 'done' || s.state === 'idle')) return 'done'
  if (linked.some(s => s.state === 'failed' || s.state === 'aborted')) return 'failed'
  return request.state
}

export function isSessionAwaitingReview(s: Pick<ManagedSession, 'state' | 'awaitingReview'>): boolean {
  if (s.state === 'done' || s.state === 'aborted' || s.state === 'failed') return false
  return s.awaitingReview === true || (s.state === 'idle' && s.awaitingReview !== false)
}

export interface StoreOptions {
  githubHost?: string
  gitlabHost?: string
}

export class SuperAgentStore {
  readonly filePath: string
  data: SuperAgentStateData
  private readonly options: StoreOptions

  constructor(stateDir: string, options: StoreOptions = {}) {
    this.options = options
    this.filePath = path.join(stateDir, 'state.json')
    mkdirSync(stateDir, { recursive: true })
    this.data = this.load()
  }

  private load(): SuperAgentStateData {
    if (!existsSync(this.filePath)) return createEmptyState()
    let raw: Partial<SuperAgentStateData> & Record<string, unknown>
    try {
      const parsed: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'))
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('state root is not a JSON object')
      }
      raw = parsed as Partial<SuperAgentStateData> & Record<string, unknown>
    } catch (error) {
      // Never fall back to an empty state here: the next save() would overwrite
      // the only copy of the user's real state.
      throw new Error(`SuperAgent state file ${this.filePath} is unreadable or invalid JSON; refusing to replace it with an empty state: ${errorMessage(error)}`, { cause: error })
    }
    let migration: ReturnType<typeof migrateStateToTicketModel>
    try {
      migration = migrateStateToTicketModel(raw, {
        ...(this.options.githubHost ? { githubHost: this.options.githubHost } : {}),
        ...(this.options.gitlabHost ? { gitlabHost: this.options.gitlabHost } : {}),
      })
    } catch (error) {
      throw new Error(`Ticket migration failed for ${this.filePath}; the original state was left untouched: ${errorMessage(error)}`, { cause: error })
    }
    const migrated = migration.data as Partial<SuperAgentStateData> & Record<string, unknown>
    if (migration.changed) {
      const timestamp = Date.now()
      // Back up everything that this migration may rewrite before touching state.
      copyFileSync(this.filePath, `${this.filePath}.bak-ticket-migration-${timestamp}`)
      this.backupLegacyTrackFiles(raw, timestamp)
      this.data = this.normalizeLoaded(migrated)
      this.writeRaw()
      return this.data
    }
    this.data = this.normalizeLoaded(migrated)
    return this.data
  }

  /** Copy every existing legacy TRACK.md so a migration can always be rolled back. */
  private backupLegacyTrackFiles(raw: Partial<SuperAgentStateData> & Record<string, unknown>, timestamp: number): void {
    const tracks = Array.isArray(raw.tracks) ? raw.tracks : []
    const tracksRoot = path.join(path.dirname(this.filePath), 'tracks')
    let backupDir: string | undefined
    for (const track of tracks) {
      if (!track || typeof track !== 'object') continue
      const rec = track as { id?: unknown; trackFile?: unknown; trackDir?: unknown }
      const rawId = typeof rec.id === 'string' && rec.id ? rec.id : 'track'
      const safeId = rawId.replace(/[^A-Za-z0-9_.-]/g, '_') || 'track'
      const candidates = [
        typeof rec.trackFile === 'string' && rec.trackFile ? rec.trackFile : undefined,
        typeof rec.trackDir === 'string' && rec.trackDir ? path.join(rec.trackDir, 'TRACK.md') : undefined,
        path.join(tracksRoot, safeId, 'TRACK.md'),
      ].filter((candidate): candidate is string => Boolean(candidate))
      const source = candidates.find(candidate => existsSync(candidate))
      if (!source) continue
      backupDir ??= path.join(tracksRoot, `.bak-ticket-migration-${timestamp}`)
      mkdirSync(backupDir, { recursive: true })
      copyFileSync(source, path.join(backupDir, `${safeId}-TRACK.md`))
    }
  }

  private writeRaw(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8')
    renameSync(tmp, this.filePath)
  }

  private normalizeLoaded(raw: Partial<SuperAgentStateData> & Record<string, unknown>): SuperAgentStateData {
      const rawSessions = Array.isArray(raw.sessions) ? raw.sessions : []
      let maxSeq = 0
      const sessions: ManagedSession[] = rawSessions.map((s, idx) => {
        const existingKey = typeof s.ticketKey === 'string' && /^T-\d+$/i.test(s.ticketKey.trim())
          ? s.ticketKey.trim().toUpperCase()
          : undefined
        const ticketKey = existingKey ?? `T-${idx + 1}`
        const num = Number.parseInt(ticketKey.slice(2), 10)
        if (Number.isFinite(num) && num > maxSeq) maxSeq = num
        return { ...s, ticketKey }
      })
      const tracks = Array.isArray(raw.tracks) ? raw.tracks : []
      const rawWorktrees: TrackedWorktreeRecord[] = Array.isArray(raw.worktrees) ? raw.worktrees : []
      const wtByPath = new Set(rawWorktrees.filter(w => w && w.path).map(w => path.resolve(w.path)))
      const worktrees: TrackedWorktreeRecord[] = [...rawWorktrees]
      for (const s of sessions) {
        if (!s.worktree?.path) continue
        const resolved = path.resolve(s.worktree.path)
        if (wtByPath.has(resolved)) continue
        wtByPath.add(resolved)
        worktrees.push({
          id: `wt_${s.ticketKey.toLowerCase()}`,
          path: s.worktree.path,
          branch: s.worktree.branch,
          baseRepo: s.worktree.baseRepo,
          ...(s.worktree.baseRef ? { baseRef: s.worktree.baseRef } : {}),
          sessionId: s.id,
          ticketKey: s.ticketKey,
          ...(s.trackId ? { trackId: s.trackId } : {}),
          workspaceId: s.workspaceId,
          state: s.worktree.state,
          ...(typeof s.worktree.dirtyCount === 'number' ? { dirtyCount: s.worktree.dirtyCount } : {}),
          ...(typeof s.worktree.unmergedCommits === 'number' ? { unmergedCommits: s.worktree.unmergedCommits } : {}),
          createdAt: s.createdAt || Date.now(),
          lastUsedAt: s.updatedAt || s.createdAt || Date.now(),
          ...(s.worktree.cleanedAt ? { cleanedAt: s.worktree.cleanedAt } : {}),
          ...(s.worktree.error ? { error: s.worktree.error } : {}),
        })
      }
      let maxTrackSeq = 0
      for (const tr of tracks) {
        const m = typeof tr.id === 'string' ? /^TRK-(\d+)$/i.exec(tr.id.trim()) : null
        if (m) maxTrackSeq = Math.max(maxTrackSeq, Number.parseInt(m[1], 10))
      }
      const nextTrackSeq = typeof raw.nextTrackSeq === 'number' && raw.nextTrackSeq > maxTrackSeq
        ? Math.floor(raw.nextTrackSeq)
        : Math.max(1, maxTrackSeq + 1)
      const tickets = Array.isArray(raw.tickets) ? raw.tickets as TicketRecord[] : []
      for (const t of tickets) {
        const n = Number.parseInt(String(t.id).replace(/^T-/i, ''), 10)
        if (Number.isFinite(n) && n > maxSeq) maxSeq = n
      }
      const nextTicketSeq = typeof raw.nextTicketSeq === 'number' && raw.nextTicketSeq > maxSeq
        ? Math.floor(raw.nextTicketSeq)
        : Math.max(1, maxSeq + 1)
      const remoteQueueRaw = raw.remoteQueue && typeof raw.remoteQueue === 'object'
        ? raw.remoteQueue as Partial<SuperAgentStateData['remoteQueue']>
        : {}
      return {
        version: 1,
        nextTicketSeq,
        nextTrackSeq,
        workspaces: Array.isArray(raw.workspaces) ? raw.workspaces : [],
        requests: Array.isArray(raw.requests) ? raw.requests : [],
        dispatches: Array.isArray(raw.dispatches) ? raw.dispatches : [],
        sessions,
        questions: Array.isArray(raw.questions) ? raw.questions : [],
        routerInbox: Array.isArray(raw.routerInbox) ? raw.routerInbox : [],
        gitlabRepos: Array.isArray(raw.gitlabRepos)
          ? raw.gitlabRepos.map(r => ({
            ...r,
            provider: (r as { provider?: string })?.provider === 'github' ? 'github' as const : 'gitlab' as const,
          } as unknown as GitLabRepoMonitor))
          : [],
        gitlabFiltered: Array.isArray(raw.gitlabFiltered) ? raw.gitlabFiltered : [],
        githubRepos: Array.isArray(raw.githubRepos)
          ? raw.githubRepos.map(r => ({
            ...r,
            provider: (r as { provider?: string })?.provider === 'gitlab' ? 'gitlab' as const : 'github' as const,
          } as unknown as GitHubRepoMonitor))
          : [],
        githubFiltered: Array.isArray(raw.githubFiltered) ? raw.githubFiltered : [],
        gitlabSeenNoteIds: Array.isArray(raw.gitlabSeenNoteIds) ? raw.gitlabSeenNoteIds : [],
        tracks,
        worktrees,
        evals: Array.isArray(raw.evals) ? raw.evals : [],
        completions: Array.isArray(raw.completions) ? raw.completions : [],
        tickets,
        outbox: Array.isArray(raw.outbox) ? raw.outbox as OutboundMessage[] : [],
        remoteQueue: {
          queue: Array.isArray(remoteQueueRaw.queue) ? remoteQueueRaw.queue.filter((v): v is string => typeof v === 'string') : [],
          running: Array.isArray(remoteQueueRaw.running) ? remoteQueueRaw.running.filter((v): v is string => typeof v === 'string') : [],
          starts: Array.isArray(remoteQueueRaw.starts) ? remoteQueueRaw.starts.filter((v): v is number => typeof v === 'number') : [],
          ...(typeof remoteQueueRaw.drainedAt === 'number' ? { drainedAt: remoteQueueRaw.drainedAt } : {}),
          ...(typeof remoteQueueRaw.rateLimitNotifiedAt === 'number' ? { rateLimitNotifiedAt: remoteQueueRaw.rateLimitNotifiedAt } : {}),
        },
        schemaVersion: 2,
        ...(typeof raw.ticketModelMigratedAt === 'number' ? { ticketModelMigratedAt: raw.ticketModelMigratedAt } : {}),
        runtime: {
          routerState: raw.runtime?.routerState ?? 'idle',
          paused: raw.runtime?.paused ?? false,
          ...(raw.runtime?.routerSessionId ? { routerSessionId: raw.runtime.routerSessionId } : {}),
          ...(raw.runtime?.routerError ? { routerError: raw.runtime.routerError } : {}),
          ...(typeof raw.runtime?.routerTurns === 'number' ? { routerTurns: raw.runtime.routerTurns } : {}),
          ...(typeof raw.runtime?.routerTokens === 'number' ? { routerTokens: raw.runtime.routerTokens } : {}),
          ...(typeof raw.runtime?.routerRotations === 'number' ? { routerRotations: raw.runtime.routerRotations } : {}),
          ...(raw.runtime?.haltedAt ? { haltedAt: raw.runtime.haltedAt } : {}),
          ...(raw.runtime?.lastTickAt ? { lastTickAt: raw.runtime.lastTickAt } : {}),
        },
      }
  }

  save(): void {
    this.prune()
    this.writeRaw()
  }

  private prune(): void {
    if (this.data.requests.length > MAX_REQUESTS) {
      this.data.requests = this.data.requests.slice(-MAX_REQUESTS)
    }
    if (this.data.dispatches.length > MAX_DISPATCHES) {
      this.data.dispatches = this.data.dispatches.slice(-MAX_DISPATCHES)
    }
    if (this.data.sessions.length > MAX_SESSIONS) {
      const keepActive = this.data.sessions.filter(s => s.state === 'running' || s.state === 'pending' || s.state === 'queued' || s.state === 'starting')
      const rest = this.data.sessions.filter(s => !keepActive.includes(s)).slice(-(MAX_SESSIONS - keepActive.length))
      this.data.sessions = [...rest, ...keepActive]
    }
    if (this.data.questions.length > MAX_QUESTIONS) {
      const open = this.data.questions.filter(q => isQuestionOpen(q.state))
      const closed = this.data.questions.filter(q => !isQuestionOpen(q.state)).slice(-(MAX_QUESTIONS - open.length))
      this.data.questions = [...closed, ...open]
    }
    if (this.data.routerInbox.length > MAX_INBOX) {
      this.data.routerInbox = this.data.routerInbox.slice(-MAX_INBOX)
    }
    if (this.data.gitlabFiltered.length > MAX_FILTERED) {
      this.data.gitlabFiltered = this.data.gitlabFiltered.slice(-MAX_FILTERED)
    }
    if (this.data.githubFiltered.length > MAX_FILTERED) {
      this.data.githubFiltered = this.data.githubFiltered.slice(-MAX_FILTERED)
    }
    if (this.data.gitlabSeenNoteIds.length > MAX_SEEN_NOTES) {
      this.data.gitlabSeenNoteIds = this.data.gitlabSeenNoteIds.slice(-MAX_SEEN_NOTES)
    }
    if (this.data.evals.length > MAX_EVALS) {
      this.data.evals = this.data.evals.slice(-MAX_EVALS)
    }
    if (this.data.completions.length > MAX_COMPLETIONS) {
      this.data.completions = this.data.completions.slice(-MAX_COMPLETIONS)
    }
    if (this.data.tracks.length > MAX_TRACKS) {
      const keepActive = this.data.tracks.filter(t => t.state === 'active')
      const rest = this.data.tracks.filter(t => t.state !== 'active').slice(-(MAX_TRACKS - keepActive.length))
      this.data.tracks = [...rest, ...keepActive]
    }
    if (this.data.worktrees.length > MAX_WORKTREES) {
      const keepLive = this.data.worktrees.filter(w => w.state === 'active' || w.state === 'dirty_retained')
      const rest = this.data.worktrees
        .filter(w => w.state !== 'active' && w.state !== 'dirty_retained')
        .sort((a, b) => (a.cleanedAt || a.lastUsedAt || a.createdAt) - (b.cleanedAt || b.lastUsedAt || b.createdAt))
        .slice(-Math.max(0, MAX_WORKTREES - keepLive.length))
      this.data.worktrees = [...rest, ...keepLive]
    }
    if (this.data.tickets.length > MAX_TICKETS) {
      const keepOpen = this.data.tickets.filter(t => t.status === 'open')
      const rest = this.data.tickets.filter(t => t.status !== 'open').slice(-(Math.max(0, MAX_TICKETS - keepOpen.length)))
      this.data.tickets = [...rest, ...keepOpen]
    }
    if (this.data.outbox.length > MAX_OUTBOX) {
      const pending = this.data.outbox.filter(m => m.state === 'pending')
      const rest = this.data.outbox.filter(m => m.state !== 'pending').slice(-(Math.max(0, MAX_OUTBOX - pending.length)))
      this.data.outbox = [...rest, ...pending]
    }
  }

  hasSession(sessionId: string): boolean {
    return this.data.sessions.some(s => s.id === sessionId)
  }

  getSession(sessionId: string): ManagedSession | undefined {
    return this.data.sessions.find(s => s.id === sessionId)
  }

  getSessionByTicketKey(key: string): ManagedSession | undefined {
    const normalized = key.trim().replace(/^#/, '').toUpperCase()
    if (!normalized) return undefined
    return this.data.sessions.find(s => s.ticketKey.toUpperCase() === normalized)
  }

  allocateTicketKey(): string {
    const seq = Math.max(1, Math.floor(this.data.nextTicketSeq ?? 1))
    this.data.nextTicketSeq = seq + 1
    return `T-${seq}`
  }

  getWorkspace(workspaceId: string): WorkspaceConfig | undefined {
    return this.data.workspaces.find(w => w.id === workspaceId)
  }

  getWorkspaceByCwd(cwd: string): WorkspaceConfig | undefined {
    const resolved = path.resolve(cwd)
    return this.data.workspaces.find(w => path.resolve(w.cwd) === resolved)
  }

  upsertWorkspace(ws: WorkspaceConfig): WorkspaceConfig {
    const idx = this.data.workspaces.findIndex(item => item.id === ws.id)
    if (idx >= 0) this.data.workspaces[idx] = ws
    else this.data.workspaces.push(ws)
    this.save()
    return ws
  }

  removeWorkspace(workspaceId: string): boolean {
    const before = this.data.workspaces.length
    this.data.workspaces = this.data.workspaces.filter(w => w.id !== workspaceId)
    if (this.data.workspaces.length !== before) {
      this.save()
      return true
    }
    return false
  }

  addRequest(card: UserRequestCard): UserRequestCard {
    this.data.requests.push(card)
    this.save()
    return card
  }

  addDispatch(record: DispatchRecord): DispatchRecord {
    this.data.dispatches.push(record)
    const req = this.data.requests.find(r => r.id === record.requestId)
    if (req && !req.dispatchIds.includes(record.id)) {
      req.dispatchIds.push(record.id)
      req.updatedAt = Date.now()
    }
    this.save()
    return record
  }

  upsertSession(session: ManagedSession): ManagedSession {
    const idx = this.data.sessions.findIndex(s => s.id === session.id)
    if (idx >= 0) this.data.sessions[idx] = session
    else this.data.sessions.push(session)
    this.recomputeRollups()
    this.save()
    return session
  }

  upsertQuestion(question: QueuedQuestion): QueuedQuestion {
    const idx = this.data.questions.findIndex(q => q.id === question.id)
    if (idx >= 0) this.data.questions[idx] = question
    else this.data.questions.push(question)
    this.recomputeRollups()
    this.save()
    return question
  }

  pushInbox(item: RouterInboxItem): RouterInboxItem {
    this.data.routerInbox.push(item)
    this.save()
    return item
  }

  allocateTrackId(): string {
    const seq = Math.max(1, Math.floor(this.data.nextTrackSeq ?? 1))
    this.data.nextTrackSeq = seq + 1
    return `TRK-${seq}`
  }

  upsertGitLabRepo(monitor: GitLabRepoMonitor): GitLabRepoMonitor {
    const next: GitLabRepoMonitor = { ...monitor, provider: 'gitlab' }
    const idx = this.data.gitlabRepos.findIndex(r => r.repo.toLowerCase() === monitor.repo.toLowerCase())
    if (idx >= 0) this.data.gitlabRepos[idx] = next
    else this.data.gitlabRepos.push(next)
    this.save()
    return next
  }

  removeGitLabRepo(repo: string): boolean {
    const before = this.data.gitlabRepos.length
    this.data.gitlabRepos = this.data.gitlabRepos.filter(r => r.repo.toLowerCase() !== repo.toLowerCase())
    if (this.data.gitlabRepos.length !== before) {
      this.save()
      return true
    }
    return false
  }

  addGitLabFiltered(item: GitLabFilteredItem): GitLabFilteredItem {
    this.data.gitlabFiltered.push(item)
    this.save()
    return item
  }

  upsertGitHubRepo(monitor: GitHubRepoMonitor): GitHubRepoMonitor {
    const next: GitHubRepoMonitor = { ...monitor, provider: 'github' }
    const idx = this.data.githubRepos.findIndex(r => r.repo.toLowerCase() === monitor.repo.toLowerCase())
    if (idx >= 0) this.data.githubRepos[idx] = next
    else this.data.githubRepos.push(next)
    this.save()
    return next
  }

  removeGitHubRepo(repo: string): boolean {
    const before = this.data.githubRepos.length
    this.data.githubRepos = this.data.githubRepos.filter(r => r.repo.toLowerCase() !== repo.toLowerCase())
    if (this.data.githubRepos.length !== before) {
      this.save()
      return true
    }
    return false
  }

  addGitHubFiltered(item: GitLabFilteredItem): GitLabFilteredItem {
    this.data.githubFiltered.push(item)
    this.save()
    return item
  }

  hasSeenNote(noteKey: string): boolean {
    return this.data.gitlabSeenNoteIds.includes(noteKey)
  }

  markNoteSeen(noteKey: string): void {
    if (!this.data.gitlabSeenNoteIds.includes(noteKey)) {
      this.data.gitlabSeenNoteIds.push(noteKey)
    }
  }

  upsertTrack(track: LocalTrackRecord): LocalTrackRecord {
    const idx = this.data.tracks.findIndex(t => t.id === track.id)
    if (idx >= 0) this.data.tracks[idx] = track
    else this.data.tracks.push(track)
    this.save()
    return track
  }

  getTrack(trackId: string): LocalTrackRecord | undefined {
    return this.data.tracks.find(t => t.id === trackId)
  }

  allocateTicketId(): string {
    const used = new Set<string>([
      ...this.data.sessions.map(s => s.ticketKey.toUpperCase()),
      ...this.data.tickets.map(t => t.id.toUpperCase()),
      ...this.data.tracks.map(t => t.ticketId?.toUpperCase() ?? ''),
    ].filter(Boolean))
    let seq = Math.max(1, Math.floor(this.data.nextTicketSeq ?? 1))
    while (used.has(`T-${seq}`)) seq += 1
    this.data.nextTicketSeq = seq + 1
    return `T-${seq}`
  }

  createTicketForRequest(input: {
    requestId: string
    title: string
    requirement: string
    repos?: string[]
    kindHint?: TicketRecord['kindHint']
    writeAccess?: boolean
    originProvider?: TicketRecord['origin']['provider']
    originThread?: RemoteThreadRef
    originAuthor?: string
    originAuthorRole?: TicketRecord['origin']['authorRole']
    trustedHumanInstruction?: boolean
    repoScopes?: TicketRecord['repoScopes']
    remoteSource?: boolean
    legacyTrackIds?: string[]
    now?: number
  }): { ok: true; ticket: TicketRecord; created: boolean } {
    const existing = this.data.tickets.find(t => t.origin.requestId === input.requestId)
      ?? (() => {
        const req = this.data.requests.find(r => r.id === input.requestId)
        return req?.ticketId ? this.getTicket(req.ticketId) : undefined
      })()
    if (existing) return { ok: true, ticket: existing, created: false }
    const now = input.now ?? Date.now()
    const id = this.allocateTicketId()
    const ticket: TicketRecord = {
      id,
      title: input.title.trim().slice(0, 120) || id,
      requirement: input.requirement,
      kindHint: input.kindHint ?? 'execution',
      repos: [...new Set((input.repos ?? []).map(r => r.trim()).filter(Boolean))],
      ...(input.repoScopes?.length ? { repoScopes: input.repoScopes } : {}),
      writeAccess: input.writeAccess === true,
      origin: {
        requestId: input.requestId,
        provider: input.originProvider ?? (input.originThread?.provider ?? 'chat'),
        ...(input.originThread ? { thread: input.originThread, channel: input.originThread } : {}),
        ...(input.originAuthor ? { author: input.originAuthor } : {}),
        ...(input.originAuthorRole ? { authorRole: input.originAuthorRole } : {}),
        ...(input.trustedHumanInstruction !== undefined ? { trustedHumanInstruction: input.trustedHumanInstruction } : {}),
      },
      threads: input.originThread
        ? [{ ref: input.originThread, mode: input.originThread.kind === 'pr' ? 'incoming' : 'own', addedAt: now, addedBy: 'origin' }]
        : [],
      ownPrs: [],
      relatedRefs: [],
      assignments: [],
      status: 'open',
      ...(input.remoteSource ? { remoteSource: true } : {}),
      ...(input.legacyTrackIds?.length ? { legacyTrackIds: input.legacyTrackIds } : {}),
      createdAt: now,
      updatedAt: now,
    }
    this.data.tickets.push(ticket)
    const req = this.data.requests.find(r => r.id === input.requestId)
    if (req) {
      req.ticketId = id
      req.updatedAt = now
    }
    this.save()
    return { ok: true, ticket, created: true }
  }

  upsertTicket(ticket: TicketRecord): TicketRecord {
    const idx = this.data.tickets.findIndex(t => t.id === ticket.id)
    ticket.updatedAt = Date.now()
    if (idx >= 0) this.data.tickets[idx] = ticket
    else this.data.tickets.push(ticket)
    this.save()
    return ticket
  }

  getTicket(ticketId: string | undefined | null): TicketRecord | undefined {
    const raw = String(ticketId ?? '').trim()
    if (!raw) return undefined
    const normalized = normalizeTicketId(raw)
    if (normalized) {
      const exact = this.data.tickets.find(t => t.id.toUpperCase() === normalized)
      if (exact) return exact
    }
    const legacy = raw.replace(/^#/, '').toUpperCase()
    return this.data.tickets.find(t => (t.legacyTrackIds ?? []).some(id => id.toUpperCase() === legacy))
  }

  /** All formal subscribers (own/incoming) of a remote Thread. Context-only subscriptions are not owners. */
  findTicketsByThread(ref: RemoteThreadRef): TicketRecord[] {
    const key = threadKey(ref)
    if (!key) return []
    return this.data.tickets.filter(t => t.threads.some(th =>
      threadKey(th.ref) === key && (th.mode === 'own' || th.mode === 'incoming')))
  }

  /** Context-only subscribers of a remote Thread: receive input for context, never ownership/reply rights. */
  findContextTicketsByThread(ref: RemoteThreadRef): TicketRecord[] {
    const key = threadKey(ref)
    if (!key) return []
    return this.data.tickets.filter(t => t.threads.some(th =>
      threadKey(th.ref) === key && th.mode === 'context'))
  }

  findTicketByThread(ref: RemoteThreadRef): TicketRecord | undefined {
    return this.findTicketsByThread(ref)[0]
  }

  findTicketByRef(params: {
    ticketId?: string
    legacyTrackId?: string
    ticketKey?: string
    provider?: SourceProvider
    host?: string
    repo?: string
    issueNumbers?: readonly number[]
    prNumber?: number
    url?: string
    thread?: RemoteThreadRef
  }): TicketRecord | undefined {
    const id = params.ticketId?.trim() || params.ticketKey?.trim()
    if (id) {
      const byId = this.getTicket(id)
      if (byId) return byId
    }
    if (params.legacyTrackId) {
      const legacy = params.legacyTrackId.trim().toUpperCase()
      const byLegacy = this.data.tickets.find(t => (t.legacyTrackIds ?? []).some(x => x.toUpperCase() === legacy))
      if (byLegacy) return byLegacy
    }
    if (params.thread) {
      const byThread = this.findTicketByThread(params.thread)
      if (byThread) return byThread
      if (!params.repo) return byThread
    }
    const repoLower = params.repo?.trim().toLowerCase() ?? ''
    let hostKey = normalizeHostKey(params.host)
    if (!hostKey && params.url) hostKey = normalizeHostKey(params.url)
    const matches = (candidate: { provider?: SourceProvider; host?: string; repo?: string }): boolean => {
      if (params.provider && candidate.provider && candidate.provider !== params.provider) return false
      if (repoLower && String(candidate.repo ?? '').toLowerCase() !== repoLower) return false
      // When a host is supplied, a candidate without a host cannot be proven equal; never match across hosts.
      if (hostKey && normalizeHostKey(candidate.host) !== hostKey) return false
      return true
    }
    const issueNums = new Set((params.issueNumbers ?? []).filter(n => Number.isFinite(n) && n > 0))
    const prNum = params.prNumber && params.prNumber > 0 ? params.prNumber : undefined
    const urlNorm = params.url ? String(params.url).trim().replace(/\/+$/, '').toLowerCase() : ''
    for (const t of this.data.tickets) {
      if (issueNums.size > 0) {
        if (t.remoteIssue && issueNums.has(t.remoteIssue.number) && matches(t.remoteIssue)) return t
        if (t.origin?.thread?.kind === 'issue' && issueNums.has(t.origin.thread.number) && matches(t.origin.thread)) return t
        for (const th of t.threads) {
          if (th.mode !== 'context' && th.ref.kind === 'issue' && issueNums.has(th.ref.number) && matches(th.ref)) return t
        }
      }
      if (prNum !== undefined || urlNorm) {
        for (const p of t.ownPrs) {
          if (prNum !== undefined && p.number === prNum && matches(p)) return t
          if (urlNorm && p.url.trim().replace(/\/+$/, '').toLowerCase() === urlNorm) return t
        }
        if (t.origin?.thread?.kind === 'pr' && prNum !== undefined && t.origin.thread.number === prNum && matches(t.origin.thread)) return t
        for (const th of t.threads) {
          if (th.mode !== 'context' && th.ref.kind === 'pr' && prNum !== undefined && th.ref.number === prNum && matches(th.ref)) return t
        }
      }
    }
    return undefined
  }

  findTrackByRemoteRef(params: {
    provider?: SourceProvider
    repo?: string
    issueNumbers?: readonly number[]
    prNumber?: number
    trackId?: string
    ticketKey?: string
    url?: string
  }): LocalTrackRecord | undefined {
    // Legacy compatibility accessor: ownership is resolved from the Ticket model
    // (legacyTrackIds / T-n / remote coordinates), never from labels or artifact URLs.
    const ticket = this.findTicketByRef({
      ...(params.trackId ? { legacyTrackId: params.trackId } : {}),
      ...(params.ticketKey ? { ticketId: params.ticketKey } : {}),
      ...(params.provider ? { provider: params.provider } : {}),
      ...(params.repo ? { repo: params.repo } : {}),
      ...(params.issueNumbers ? { issueNumbers: params.issueNumbers } : {}),
      ...(params.prNumber ? { prNumber: params.prNumber } : {}),
      ...(params.url ? { url: params.url } : {}),
    })
    if (ticket) {
      const byLegacy = modelTrackId(this.data.tracks, ticket)
      if (byLegacy) return byLegacy
    }
    if (params.trackId) {
      const tr = this.data.tracks.find(t => t.id.toUpperCase() === params.trackId!.trim().toUpperCase())
      if (tr) return tr
    }
    if (params.ticketKey) {
      const sess = this.getSessionByTicketKey(params.ticketKey)
      if (sess?.trackId) return this.getTrack(sess.trackId)
    }
    return undefined
  }

  linkPrToTrack(trackId: string, pr: LinkedPrRecord): boolean {
    const tr = this.getTrack(trackId)
    if (!tr) return false
    const list = tr.linkedPrs ?? (tr.linkedPrs = [])
    const idx = list.findIndex(p =>
      p.provider === pr.provider
      && p.repo.toLowerCase() === pr.repo.toLowerCase()
      && p.number === pr.number,
    )
    if (idx >= 0) {
      const prev = list[idx]
      list[idx] = {
        ...prev,
        ...pr,
        title: pr.title || prev.title,
        author: pr.author || prev.author,
        authorRole: pr.authorRole ?? prev.authorRole,
        managedBySuperAgent: prev.managedBySuperAgent || pr.managedBySuperAgent || undefined,
      }
      tr.updatedAt = Date.now()
      this.save()
      return false
    }
    list.push({ ...pr })
    tr.updatedAt = Date.now()
    this.save()
    return true
  }

  linkIssueToTrack(trackId: string, issue: GitLabIssueLink): boolean {
    const tr = this.getTrack(trackId)
    if (!tr) return false
    const idx = tr.issues.findIndex(i =>
      i.repo.toLowerCase() === issue.repo.toLowerCase()
      && i.iid === issue.iid
      && (i.kind ?? 'issue') === (issue.kind ?? 'issue'),
    )
    if (idx >= 0) {
      const prev = tr.issues[idx]
      tr.issues[idx] = {
        ...prev,
        ...issue,
        title: issue.title || prev.title,
        url: issue.url || prev.url,
        provider: issue.provider ?? prev.provider,
        author: issue.author || prev.author,
        authorRole: issue.authorRole ?? prev.authorRole,
      }
      tr.updatedAt = Date.now()
      this.save()
      return false
    }
    tr.issues.push({ ...issue })
    tr.updatedAt = Date.now()
    this.save()
    return true
  }

  addEval(record: EvalRecord): EvalRecord {
    this.data.evals.push(record)
    this.save()
    return record
  }

  getWorktreeByPath(wtPath: string): TrackedWorktreeRecord | undefined {
    const resolved = path.resolve(wtPath)
    return this.data.worktrees.find(w => path.resolve(w.path) === resolved)
  }

  getWorktreeBySession(sessionId: string): TrackedWorktreeRecord | undefined {
    return this.data.worktrees.find(w => w.sessionId === sessionId)
  }

  upsertWorktree(rec: TrackedWorktreeRecord): TrackedWorktreeRecord {
    const resolved = path.resolve(rec.path)
    const idx = this.data.worktrees.findIndex(w => path.resolve(w.path) === resolved)
    if (idx >= 0) {
      const merged: TrackedWorktreeRecord = { ...this.data.worktrees[idx], ...rec, path: rec.path }
      this.data.worktrees[idx] = merged
      this.save()
      return merged
    }
    this.data.worktrees.push(rec)
    this.save()
    return rec
  }

  addCompletion(notice: CompletionNotice): CompletionNotice {
    const key = completionDedupeKey(notice)
    const idx = this.data.completions.findIndex(c => completionDedupeKey(c) === key)
    if (idx >= 0) {
      const merged: CompletionNotice = {
        ...this.data.completions[idx],
        ...notice,
        id: this.data.completions[idx].id,
        read: false,
      }
      this.data.completions[idx] = merged
      this.save()
      return merged
    }
    this.data.completions.push(notice)
    this.save()
    return notice
  }

  markCompletionsRead(): number {
    let count = 0
    for (const c of this.data.completions) {
      if (!c.read) { c.read = true; count++ }
    }
    if (count > 0) this.save()
    return count
  }

  recomputeRollups(): void {
    const openQs = this.data.questions.filter(q => isQuestionOpen(q.state))
    for (const s of this.data.sessions) {
      s.pendingQuestionCount = openQs.filter(q => q.sessionId === s.id).length
    }
    for (const req of this.data.requests) {
      const next = deriveRequestState(req, this.data.sessions, this.data.questions)
      if (next !== req.state) {
        req.state = next
        req.updatedAt = Date.now()
        if (next === 'done' || next === 'failed' || next === 'cancelled') {
          req.completedAt ??= Date.now()
        }
      }
    }
  }

  activeSlotCount(): number {
    return this.data.sessions.filter(s => s.holdsSlot && (s.state === 'running' || s.state === 'starting')).length
  }

  workspaceSnapshots(): WorkerSnapshot[] {
    const openQs = this.data.questions.filter(q => isQuestionOpen(q.state))
    return this.data.workspaces.map(ws => {
      const sessions = this.data.sessions.filter(s => s.workspaceId === ws.id)
      const pendingQuestions = openQs.filter(q => q.workspaceId === ws.id).length
      return {
        ...ws,
        state: deriveWorkerState(ws, this.data.sessions, openQs),
        activeSessions: sessions.filter(s => s.holdsSlot && (s.state === 'running' || s.state === 'starting')).length,
        pendingQuestions,
        totalSessions: sessions.length,
        doneSessions: sessions.filter(s => s.state === 'done').length,
        failedSessions: sessions.filter(s => s.state === 'failed' || s.state === 'aborted').length,
      }
    })
  }
}

function modelTrackId(tracks: readonly LocalTrackRecord[], ticket: TicketRecord): LocalTrackRecord | undefined {
  for (const legacyId of ticket.legacyTrackIds ?? []) {
    const found = tracks.find(t => t.id.toUpperCase() === legacyId.toUpperCase())
    if (found) return found
  }
  return tracks.find(t => t.ticketId === ticket.id)
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
