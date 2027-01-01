/**
 * Atomic persistent store and deterministic state-derivation helpers.
 *
 * All four entity state machines derive rollups cleanly from primary records:
 * - Question priority: security/approval/plan-review (0) > requirement (1) > other (2)
 * - Worker state: paused > attention (pending questions) > saturated > active > idle
 * - Request state: terminal > attention > in_progress > dispatched > clarifying/routing/queued
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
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
  QuestionCategory,
  QuestionItemSnapshot,
  QuestionPriority,
  QuestionState,
  QueuedQuestion,
  RequestState,
  RouterInboxItem,
  SourceProvider,
  SuperAgentStateData,
  TrackedWorktreeRecord,
  UserRequestCard,
  WorkerSnapshot,
  WorkerState,
  WorkspaceConfig,
} from './types.ts'
import { completionDedupeKey } from './recent.ts'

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

export class SuperAgentStore {
  readonly filePath: string
  data: SuperAgentStateData

  constructor(stateDir: string) {
    this.filePath = path.join(stateDir, 'state.json')
    mkdirSync(stateDir, { recursive: true })
    this.data = this.load()
  }

  private load(): SuperAgentStateData {
    if (!existsSync(this.filePath)) return createEmptyState()
    try {
      const raw = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<SuperAgentStateData>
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
      const nextTicketSeq = typeof raw.nextTicketSeq === 'number' && raw.nextTicketSeq > maxSeq
        ? Math.floor(raw.nextTicketSeq)
        : Math.max(1, maxSeq + 1)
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
    } catch {
      return createEmptyState()
    }
  }

  save(): void {
    this.prune()
    mkdirSync(path.dirname(this.filePath), { recursive: true })
    const tmp = `${this.filePath}.tmp.${process.pid}`
    writeFileSync(tmp, JSON.stringify(this.data, null, 2), 'utf8')
    renameSync(tmp, this.filePath)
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

  findTrackByRemoteRef(params: {
    provider?: SourceProvider
    repo?: string
    issueNumbers?: readonly number[]
    prNumber?: number
    trackId?: string
    ticketKey?: string
    url?: string
  }): LocalTrackRecord | undefined {
    const repoLower = params.repo ? params.repo.trim().toLowerCase() : ''
    const urlNorm = params.url ? params.url.trim().replace(/\/+$/, '').toLowerCase() : ''
    const matchesRepo = (candidateRepo?: string): boolean => {
      if (!repoLower) return true
      if (!candidateRepo) return false
      return candidateRepo.trim().toLowerCase() === repoLower
    }

    // 1. Exact trackId (TRK-n)
    if (params.trackId) {
      const tr = this.data.tracks.find(t => t.id.toUpperCase() === params.trackId!.trim().toUpperCase())
      if (tr) return tr
    }

    // 2. Exact ticketKey (T-n) -> session.trackId
    if (params.ticketKey) {
      const sess = this.getSessionByTicketKey(params.ticketKey)
      if (sess?.trackId) {
        const tr = this.getTrack(sess.trackId)
        if (tr) return tr
      }
      if (sess) {
        const tr = this.data.tracks.find(t => t.sessionIds.includes(sess.id))
        if (tr) return tr
      }
    }

    // 3. Exact PR match across linkedPrs, issues(kind==='pr'), url, and session.artifactUrls
    if ((params.prNumber && params.prNumber > 0) || urlNorm) {
      const prNum = params.prNumber && params.prNumber > 0 ? params.prNumber : undefined
      const prPathSuffix = prNum ? `/pull/${prNum}` : ''
      const mrPathSuffix = prNum ? `/-/merge_requests/${prNum}` : ''
      const urlMatchesPr = (rawUrl?: string): boolean => {
        if (!rawUrl) return false
        const norm = rawUrl.trim().replace(/\/+$/, '').toLowerCase()
        if (urlNorm && norm === urlNorm) return true
        if (!prNum) return false
        const hasPath = norm.endsWith(prPathSuffix) || norm.includes(`${prPathSuffix}/`)
          || norm.endsWith(mrPathSuffix) || norm.includes(`${mrPathSuffix}/`)
        if (!hasPath) return false
        if (!repoLower) return true
        return norm.includes(`/${repoLower}${prPathSuffix}`) || norm.includes(`/${repoLower}${mrPathSuffix}`)
      }
      for (const tr of this.data.tracks) {
        if (params.provider && tr.linkedPrs?.some(p =>
          p.provider === params.provider
          && matchesRepo(p.repo)
          && ((prNum && p.number === prNum) || (urlNorm && p.url.trim().replace(/\/+$/, '').toLowerCase() === urlNorm))
        )) return tr
        if (!params.provider && tr.linkedPrs?.some(p =>
          matchesRepo(p.repo)
          && ((prNum && p.number === prNum) || (urlNorm && p.url.trim().replace(/\/+$/, '').toLowerCase() === urlNorm))
        )) return tr
        if (tr.issues.some(iss =>
          iss.kind === 'pr'
          && matchesRepo(iss.repo)
          && ((prNum && iss.iid === prNum) || (urlNorm && iss.url.trim().replace(/\/+$/, '').toLowerCase() === urlNorm))
        )) return tr
        if (urlNorm && tr.issues.some(iss => iss.url.trim().replace(/\/+$/, '').toLowerCase() === urlNorm)) {
          return tr
        }
      }
      for (const sess of this.data.sessions) {
        if (!sess.artifactUrls?.length) continue
        if (sess.artifactUrls.some(u => urlMatchesPr(u))) {
          const tr = sess.trackId
            ? this.getTrack(sess.trackId)
            : this.data.tracks.find(t => t.sessionIds.includes(sess.id))
          if (tr) return tr
        }
      }
    }

    // 4. Exact Issue match across track.issues, session.issue, and legacy requirement prefix
    const issueNums = (params.issueNumbers ?? []).filter(n => Number.isFinite(n) && n > 0)
    if (issueNums.length > 0) {
      const numSet = new Set(issueNums)
      for (const tr of this.data.tracks) {
        if (tr.issues.some(iss =>
          iss.kind !== 'pr'
          && (!params.provider || !iss.provider || iss.provider === params.provider)
          && matchesRepo(iss.repo)
          && numSet.has(iss.iid)
        )) return tr
      }
      for (const sess of this.data.sessions) {
        const iss = sess.issue
        if (!iss || iss.kind === 'pr') continue
        if (params.provider && iss.provider && iss.provider !== params.provider) continue
        if (!matchesRepo(iss.repo) || !numSet.has(iss.iid)) continue
        const tr = sess.trackId
          ? this.getTrack(sess.trackId)
          : this.data.tracks.find(t => t.sessionIds.includes(sess.id))
        if (tr) return tr
      }
      for (const tr of this.data.tracks) {
        const reqText = tr.requirement ?? ''
        const legacyMatch = /^\[(GitHub|GitLab)\s+([^\s#\]]+)#(\d+)\]/i.exec(reqText.trim())
        if (!legacyMatch) continue
        const legProvider: SourceProvider = legacyMatch[1].toLowerCase() === 'github' ? 'github' : 'gitlab'
        const legRepo = legacyMatch[2]
        const legNum = Number.parseInt(legacyMatch[3], 10)
        if (params.provider && legProvider !== params.provider) continue
        if (matchesRepo(legRepo) && numSet.has(legNum)) return tr
      }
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
