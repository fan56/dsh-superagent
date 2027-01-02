/**
 * Ticket ↔ remote Issue synchronization over the durable Outbox.
 *
 * - One coalesced status card per remote Issue (PATCH in place via saved comment id).
 * - One ask comment per pending decision, updated with a ✅ banner when consumed.
 * - Only trusted Tickets ever write publicly; stranger Tickets stay silent.
 * - syncDecisionRequestsToRemote controls decision sync independently of legacy notify flags.
 */

import {
  createGitHubCommentRaw,
  createGitHubIssue,
  closeGitHubIssue,
  createGitHubRelease,
  fetchGitHubCheckState,
  fetchGitHubPull,
  githubApiRequest,
  listGitHubIssueComments,
  listOpenGitHubPulls,
  mergeGitHubPull,
  updateGitHubIssueComment,
  githubRefExists,
} from './github.ts'
import type { GitHubClientOptions } from './github.ts'
import {
  createGitLabIssue,
  createGitLabIssueNoteRaw,
  createGitLabRelease,
  closeGitLabIssue,
  fetchGitLabMergeRequestPipelineState,
  fetchGitLabMergeRequestSnapshot,
  gitlabTagExists,
  gitlabApiRequest,
  listGitLabIssueNotes,
  mergeGitLabMr,
  updateGitLabIssueNote,
} from './gitlab.ts'
import type { GitLabClientOptions } from './gitlab.ts'
import { Outbox } from './outbox.ts'
import type { OutboxTransport } from './outbox.ts'
import { buildAskComment, buildConsumedAskText, buildStatusCard, msgMarker, ticketDecisionPending } from './tickets.ts'
import type { OutboundMessage, SuperAgentSettings, TicketRecord } from './types.ts'

export interface SourceClientOptions {
  github(): GitHubClientOptions | undefined
  gitlab(): GitLabClientOptions | undefined
}

function markerNeedle(msg: OutboundMessage): string {
  const key = msg.bodyMarkerKey
  if (key === 'status-card') return 'dsh-superagent:status-card'
  if (key && (key.startsWith('msg=') || key.startsWith('ask='))) return `dsh-superagent:${key}`
  return `dsh-superagent:msg=${msg.id}`
}

/** Real GitHub/GitLab transport used by the runtime Outbox. */
export function createSourceOutboxTransport(clients: SourceClientOptions): OutboxTransport {
  return {
    async createComment(msg) {
      if (msg.provider === 'github') {
        const opts = clients.github()
        if (!opts) throw new Error('GitHub is not configured')
        const created = await createGitHubCommentRaw(opts, msg.repo, msg.number ?? 0, msg.text)
        return { commentId: String(created.id) }
      }
      const opts = clients.gitlab()
      if (!opts) throw new Error('GitLab is not configured')
      const created = await createGitLabIssueNoteRaw(opts, msg.repo, msg.number ?? 0, msg.text)
      return { commentId: String(created.id) }
    },
    async updateComment(msg, commentId) {
      try {
        if (msg.provider === 'github') {
          const opts = clients.github()
          if (!opts) throw new Error('GitHub is not configured')
          await updateGitHubIssueComment(opts, msg.repo, commentId, msg.text)
          return 'updated'
        }
        const opts = clients.gitlab()
        if (!opts) throw new Error('GitLab is not configured')
        await updateGitLabIssueNote(opts, msg.repo, msg.number ?? 0, commentId, msg.text)
        return 'updated'
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err)
        if (/\b404\b/.test(text) || /\b410\b/.test(text)) return 'gone'
        if (/locked/i.test(text)) return 'gone'
        throw err
      }
    },
    async findComment(msg) {
      if (msg.number === undefined) return undefined
      const needle = markerNeedle(msg)
      if (msg.provider === 'github') {
        const opts = clients.github()
        if (!opts) return undefined
        const comments = await listGitHubIssueComments(opts, msg.repo, msg.number)
        return comments.find(c => c.body.includes(needle))?.id !== undefined
          ? String(comments.find(c => c.body.includes(needle))!.id)
          : undefined
      }
      const opts = clients.gitlab()
      if (!opts) return undefined
      const notes = await listGitLabIssueNotes(opts, msg.repo, msg.number)
      const hit = notes.find(n => n.body.includes(needle))
      return hit ? String(hit.id) : undefined
    },
    async createIssue(msg) {
      if (msg.provider === 'github') {
        const opts = clients.github()
        if (!opts) throw new Error('GitHub is not configured')
        const created = await createGitHubIssue(opts, msg.repo, {
          title: msg.title ?? msg.text.slice(0, 80),
          description: msg.text,
          ...(msg.labels?.length ? { labels: msg.labels } : {}),
        })
        return { number: created.number, url: created.webUrl }
      }
      const opts = clients.gitlab()
      if (!opts) throw new Error('GitLab is not configured')
      const created = await createGitLabIssue(opts, msg.repo, {
        title: msg.title ?? msg.text.slice(0, 80),
        description: msg.text,
        ...(msg.labels?.length ? { labels: msg.labels } : {}),
      })
      return { number: created.iid, url: created.webUrl }
    },
    async closeIssue(msg) {
      if (msg.provider === 'github') {
        const opts = clients.github()
        if (!opts) throw new Error('GitHub is not configured')
        await closeGitHubIssue(opts, msg.repo, msg.number ?? 0)
        return
      }
      const opts = clients.gitlab()
      if (!opts) throw new Error('GitLab is not configured')
      await closeGitLabIssue(opts, msg.repo, msg.number ?? 0)
    },
  }
}

export function ticketRemoteIssueTarget(ticket: TicketRecord): { provider: 'github' | 'gitlab'; host: string; repo: string; number: number; kind: 'issue' } | undefined {
  if (ticket.remoteIssue) {
    return { provider: ticket.remoteIssue.provider, host: ticket.remoteIssue.host, repo: ticket.remoteIssue.repo, number: ticket.remoteIssue.number, kind: 'issue' }
  }
  const t = ticket.origin.thread
  if (t && t.kind === 'issue') return { provider: t.provider, host: t.host, repo: t.repo, number: t.number, kind: 'issue' }
  return undefined
}

/** True when public remote comments on this Ticket are allowed (stranger triage Tickets stay silent). */
export function ticketMayWritePublicly(ticket: TicketRecord): boolean {
  if (ticket.origin.provider === 'chat') return true
  if (ticket.origin.authorRole === 'self_user' || ticket.origin.authorRole === 'whitelisted_bot' || ticket.origin.authorRole === 'system') return true
  if (ticket.origin.trustedHumanInstruction === true) return true
  return ticket.writeAccess === true
}

export interface TicketSyncDeps {
  settings(): SuperAgentSettings
  now?: () => number
  transport?: OutboxTransport
  clients?: SourceClientOptions
}

/** Manages the Outbox for Ticket status cards, ask comments and milestones. */
export class TicketRemoteSync {
  readonly outbox: Outbox
  private readonly deps: TicketSyncDeps
  private readonly store: { data: { outbox: OutboundMessage[]; tickets: TicketRecord[]; save?(): void }; save?(): void }

  constructor(store: { data: { outbox: OutboundMessage[]; tickets: TicketRecord[]; save?(): void }; save?(): void }, deps: TicketSyncDeps) {
    this.store = store
    this.deps = deps
    const transport = deps.transport ?? createSourceOutboxTransport(deps.clients ?? {
      github: () => undefined,
      gitlab: () => undefined,
    })
    this.outbox = new Outbox(this.store.data as never, transport, {
      ...(deps.now ? { now: deps.now } : {}),
      onIssueCreated: (msg, created) => {
        const ticket = msg.ticketId ? this.store.data.tickets.find(t => t.id === msg.ticketId) : undefined
        if (!ticket) return
        ticket.remoteIssue = {
          provider: msg.provider, host: msg.host, repo: msg.repo, number: created.number, kind: 'issue', url: created.url,
        }
        ticket.updatedAt = deps.now ? deps.now() : Date.now()
        this.store.save?.()
      },
      onCommentUpdated: (msg, commentId) => {
        const ticket = msg.ticketId ? this.store.data.tickets.find(t => t.id === msg.ticketId) : undefined
        if (!ticket) return
        if (msg.bodyMarkerKey === 'status-card') ticket.remoteStatusCommentId = commentId
        else if (msg.bodyMarkerKey?.startsWith('ask=')) {
          const askId = msg.bodyMarkerKey.slice(4)
          const rec = ticket.remoteAskComments?.[askId]
          if (rec) rec.commentId = commentId
          else ticket.remoteAskComments = { ...(ticket.remoteAskComments ?? {}), [askId]: { commentId, state: 'open', updatedAt: Date.now() } }
        }
        this.store.save?.()
      },
    })
  }

  private now(): number { return this.deps.now ? this.deps.now() : Date.now() }

  /** Queue (coalesced) status card refresh for a trusted Ticket with a remote Issue. */
  queueStatusCard(ticketId: string, opts: { summary?: string; pendingDecision?: string; prSummaries?: string[]; now?: number } = {}): OutboundMessage | undefined {
    const ticket = this.store.data.tickets.find(t => t.id === ticketId)
    if (!ticket || !ticketMayWritePublicly(ticket)) return undefined
    const target = ticketRemoteIssueTarget(ticket)
    if (!target) return undefined
    const allowDecisionSync = this.deps.settings().syncDecisionRequestsToRemote !== false
    const pending = allowDecisionSync ? (opts.pendingDecision ?? ticketDecisionPending(ticket)) : undefined
    const text = buildStatusCard(ticket, {
      ...(opts.summary ? { summary: opts.summary } : {}),
      ...(pending ? { pendingDecision: pending } : {}),
      ...(opts.prSummaries ? { prSummaries: opts.prSummaries } : {}),
      now: opts.now ?? this.now(),
    })
    const coalesceKey = `status:${ticket.id}`
    const priorStatusMessages = this.store.data.outbox.filter(m => m.coalesceKey === coalesceKey).length
    return this.outbox.enqueue({
      id: priorStatusMessages === 0 ? `status:${ticket.id}` : `status:${ticket.id}:${priorStatusMessages + 1}`,
      op: 'updateComment',
      provider: target.provider,
      host: target.host,
      repo: target.repo,
      number: target.number,
      kind: 'issue',
      ...(ticket.remoteStatusCommentId ? { targetCommentId: ticket.remoteStatusCommentId } : {}),
      bodyMarkerKey: 'status-card',
      coalesceKey,
      ticketId: ticket.id,
      text,
    })
  }

  /** Queue a new ask comment for a decision that needs a human (unless syncDecisionRequestsToRemote is off). */
  queueAskComment(ticketId: string, askId: string, opts: {
    background: string
    question: string
    options?: Array<{ label: string; description?: string }>
    recommendation?: string
    replyHint?: string
  }): OutboundMessage | undefined {
    const ticket = this.store.data.tickets.find(t => t.id === ticketId)
    if (!ticket || !ticketMayWritePublicly(ticket)) return undefined
    if (this.deps.settings().syncDecisionRequestsToRemote === false) return undefined
    const target = ticketRemoteIssueTarget(ticket)
    if (!target) return undefined
    const text = `${buildAskComment({ ticketId: ticket.id, questionId: askId, ...opts })}\n${msgMarker(`ask-${ticket.id}-${askId}`)}`
    const existing = ticket.remoteAskComments?.[askId]
    const msg = this.outbox.enqueue({
      id: `ask-${ticket.id}-${askId}`,
      op: 'createComment',
      provider: target.provider,
      host: target.host,
      repo: target.repo,
      number: target.number,
      kind: 'issue',
      ...(existing?.commentId ? { targetCommentId: existing.commentId } : {}),
      bodyMarkerKey: `ask=${askId}`,
      ticketId: ticket.id,
      text,
    })
    if (!existing) {
      ticket.remoteAskComments = { ...(ticket.remoteAskComments ?? {}), [askId]: { commentId: '', state: 'open', updatedAt: this.now() } }
      this.store.save?.()
    }
    return msg
  }

  /** Rewrite the ask comment's banner once a trusted human decision was consumed. */
  queueAskAnswered(ticketId: string, askId: string, opts: { by: string; decision: string }): OutboundMessage | undefined {
    if (this.deps.settings().syncDecisionRequestsToRemote === false) return undefined
    const ticket = this.store.data.tickets.find(t => t.id === ticketId)
    if (!ticket || !ticketMayWritePublicly(ticket)) return undefined
    const target = ticketRemoteIssueTarget(ticket)
    if (!target) return undefined
    const rec = ticket.remoteAskComments?.[askId]
    const original = [...this.store.data.outbox].reverse().find(m => m.ticketId === ticket.id && m.bodyMarkerKey === `ask=${askId}` && m.op === 'createComment')
    const baseText = original?.text ?? buildAskComment({ ticketId: ticket.id, questionId: askId, background: '', question: '（见原评论）' })
    const consumed = `${buildConsumedAskText(baseText, { by: opts.by, decision: opts.decision, at: this.now() })}\n${msgMarker(`answered-${ticket.id}-${askId}`)}`
    const msg = this.outbox.enqueue({
      id: `ask-answer-${ticket.id}-${askId}`,
      op: 'updateComment',
      provider: target.provider,
      host: target.host,
      repo: target.repo,
      number: target.number,
      kind: 'issue',
      ...(rec?.commentId ? { targetCommentId: rec.commentId } : {}),
      bodyMarkerKey: `ask=${askId}`,
      coalesceKey: `ask-answer:${ticket.id}:${askId}`,
      ticketId: ticket.id,
      text: consumed,
    })
    if (rec) { rec.state = 'answered'; rec.answeredBy = opts.by; rec.updatedAt = this.now() }
    this.store.save?.()
    return msg
  }

  /** Queue a one-off milestone comment (PR merged, released, failure note). */
  queueMilestone(ticketId: string, text: string): OutboundMessage | undefined {
    const ticket = this.store.data.tickets.find(t => t.id === ticketId)
    if (!ticket || !ticketMayWritePublicly(ticket)) return undefined
    const target = ticketRemoteIssueTarget(ticket) ?? ((): { provider: 'github' | 'gitlab'; host: string; repo: string; number: number; kind: 'issue' } | undefined => {
      const t = ticket.origin.thread
      if (t) {
        return { provider: t.provider, host: t.host, repo: t.repo, number: t.number, kind: 'issue' }
      }
      return undefined
    })()
    if (!target) return undefined
    const id = `milestone-${ticket.id}-${this.now()}`
    return this.outbox.enqueue({
      id,
      op: 'createComment',
      provider: target.provider,
      host: target.host,
      repo: target.repo,
      number: target.number,
      kind: 'issue',
      bodyMarkerKey: `msg=${id}`,
      ticketId: ticket.id,
      text: `${text.trim()}\n${msgMarker(id)}`,
    })
  }

  /** Queue closing the Ticket's remote Issue (only when autoCloseRemoteIssueOnComplete is enabled). */
  queueCloseRemoteIssue(ticketId: string): OutboundMessage | undefined {
    const ticket = this.store.data.tickets.find(t => t.id === ticketId)
    if (!ticket || !ticketMayWritePublicly(ticket)) return undefined
    const target = ticketRemoteIssueTarget(ticket)
    if (!target) return undefined
    return this.outbox.enqueue({
      id: `close-${ticket.id}`,
      op: 'closeIssue',
      provider: target.provider,
      host: target.host,
      repo: target.repo,
      number: target.number,
      kind: 'issue',
      ticketId: ticket.id,
      text: 'close',
    })
  }

  /** Queue creation of a remote ledger Issue for a chat-sourced Ticket (opt-in or explicit request). */
  queueCreateRemoteIssue(ticketId: string, opts: { explicit?: boolean } | boolean = {}): OutboundMessage | undefined {
    const ticket = this.store.data.tickets.find(t => t.id === ticketId)
    if (!ticket || ticket.remoteIssue) return undefined
    const explicit = typeof opts === 'boolean' ? opts : opts.explicit === true
    if (!explicit && ticket.origin.provider === 'chat' && this.deps.settings().syncLocalTicketsToRemoteIssue !== true) return undefined
    if (!ticket.repos.length) return undefined
    const repoSpec = ticket.repos[0]
    const repo = repoSpec.replace(/^gh:|^gl:/, '')
    const provider: 'github' | 'gitlab' = repoSpec.startsWith('gl:')
      ? 'gitlab'
      : repoSpec.startsWith('gh:')
        ? 'github'
        : (ticket.origin.provider === 'gitlab' || ticket.origin.thread?.provider === 'gitlab' ? 'gitlab' : 'github')
    const host = provider === 'github' ? this.deps.settings().githubHost : this.deps.settings().gitlabHost
    const label = (provider === 'github' ? this.deps.settings().githubIssueLabels : this.deps.settings().gitlabIssueLabels) || 'superagent'
    const labels = [...new Set([...label.split(',').map(l => l.trim()).filter(Boolean), 'superagent'])]
    const text = `${ticket.requirement}\n\n<!-- dsh-superagent:ticket=${ticket.id} -->\n${BOT_TRAILER}`
    return this.outbox.enqueue({
      id: `issue-${ticket.id}`,
      op: 'createIssue',
      provider,
      host,
      repo,
      title: ticket.title,
      labels,
      ticketId: ticket.id,
      text,
    })
  }

  flush(): Promise<{ sent: number; dropped: number; pending: number; errors: string[] }> {
    return this.outbox.drain()
  }
}

const BOT_TRAILER = '<!-- superagent:bot -->'

/** Fetch a real PR/MR snapshot from the provider API for claimPull. */
export async function fetchPullSnapshotForOpportunity(clients: SourceClientOptions, provider: 'github' | 'gitlab', repo: string, number: number) {
  if (provider === 'github') {
    const opts = clients.github()
    if (!opts) throw new Error('GitHub is not configured')
    const pr = await fetchGitHubPull(opts, repo, number)
    return {
      summary: pr,
    }
  }
  const opts = clients.gitlab()
  if (!opts) throw new Error('GitLab is not configured')
  const mr = await fetchGitLabMergeRequestSnapshot(opts, repo, number)
  return { summary: mr }
}

/** Polls recently updated open PRs/MRs for `sa/t-<n>-...` branches (observePull fallback). */
export async function observeOpenPulls(clients: SourceClientOptions, provider: 'github' | 'gitlab', repo: string) {
  if (provider === 'github') {
    const opts = clients.github()
    if (!opts) return []
    return (await listOpenGitHubPulls(opts, repo)).map(pr => ({
      provider: 'github' as const,
      host: opts.host,
      repo,
      number: pr.number,
      url: pr.url,
      title: pr.title,
      author: pr.author ?? '',
      branch: pr.headBranch ?? '',
      body: pr.body,
      state: 'open' as const,
      isFork: Boolean(pr.headRepo && pr.headRepo.toLowerCase() !== repo.toLowerCase()),
      headSha: pr.headSha,
      draft: pr.draft,
      mergeable: pr.mergeable,
    }))
  }
  const opts = clients.gitlab()
  if (!opts) return []
  const enc = encodeURIComponent(repo)
  try {
    const list = await gitlabApiRequest<Array<{
      iid?: number; title?: string; web_url?: string; source_branch?: string; sha?: string
      description?: string | null; state?: string; draft?: boolean; work_in_progress?: boolean
      author?: { username?: string }; source_project?: { path_with_namespace?: string }
    }>>(opts, 'GET', `projects/${enc}/merge_requests?state=opened&order_by=updated_at&sort=desc&per_page=30`)
    if (!Array.isArray(list)) return []
    return list.filter(mr => Number(mr.iid) > 0).map(mr => ({
      provider: 'gitlab' as const,
      host: opts.host,
      repo,
      number: Number(mr.iid),
      url: mr.web_url ?? `${opts.host}/${repo}/-/merge_requests/${mr.iid}`,
      title: mr.title ?? '',
      author: mr.author?.username ?? '',
      branch: String(mr.source_branch ?? ''),
      ...(typeof mr.description === 'string' ? { body: mr.description } : {}),
      state: (mr.state === 'merged' ? 'merged' : mr.state === 'closed' ? 'closed' : 'open') as 'open' | 'merged' | 'closed',
      isFork: Boolean(mr.source_project?.path_with_namespace && mr.source_project.path_with_namespace.toLowerCase() !== repo.toLowerCase()),
      ...(mr.sha ? { headSha: mr.sha } : {}),
      ...(mr.draft !== undefined || mr.work_in_progress !== undefined ? { draft: mr.draft === true || mr.work_in_progress === true } : {}),
    }))
  } catch { return [] }
}

/** CI status for a PR/MR via provider APIs. */
export async function fetchPullCiState(clients: SourceClientOptions, provider: 'github' | 'gitlab', repo: string, number: number, ref?: string) {
  if (provider === 'github') {
    const opts = clients.github()
    if (!opts) return 'unknown' as const
    const sha = ref ?? (await fetchGitHubPull(opts, repo, number)).headSha
    if (!sha) return 'unknown' as const
    return await fetchGitHubCheckState(opts, repo, sha)
  }
  const opts = clients.gitlab()
  if (!opts) return 'unknown' as const
  return await fetchGitLabMergeRequestPipelineState(opts, repo, number, ref)
}

/** Executes the provider's preferred merge API with an expected head sha. */
export async function mergeProviderPull(clients: SourceClientOptions, provider: 'github' | 'gitlab', repo: string, number: number, sha?: string) {
  if (provider === 'github') {
    const opts = clients.github()
    if (!opts) throw new Error('GitHub is not configured')
    return await mergeGitHubPull(opts, repo, number, sha ? { sha } : {})
  }
  const opts = clients.gitlab()
  if (!opts) throw new Error('GitLab is not configured')
  return await mergeGitLabMr(opts, repo, number, sha ? { sha } : {})
}

/** Releases a tag idempotently via provider API (checks existing tag first). */
export async function remoteTagExists(clients: SourceClientOptions, provider: 'github' | 'gitlab', repo: string, tag: string): Promise<boolean> {
  if (provider === 'github') {
    const opts = clients.github()
    if (!opts) throw new Error('GitHub is not configured')
    return githubRefExists(opts, repo, `tags/${tag}`)
  }
  const opts = clients.gitlab()
  if (!opts) throw new Error('GitLab is not configured')
  return gitlabTagExists(opts, repo, tag)
}

/** Reads package.json `version` from the provider at the given ref (fail-closed on missing/empty). */
export async function fetchRemotePackageJsonVersion(
  clients: SourceClientOptions,
  provider: 'github' | 'gitlab',
  repo: string,
  ref?: string,
): Promise<string> {
  let content: string | undefined
  let encoding: string | undefined
  if (provider === 'github') {
    const opts = clients.github()
    if (!opts) throw new Error('GitHub is not configured')
    const raw = await githubApiRequest<{ content?: string; encoding?: string }>(
      opts,
      'GET',
      `/repos/${repo}/contents/package.json${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`,
    )
    content = raw?.content
    encoding = raw?.encoding
  } else {
    const opts = clients.gitlab()
    if (!opts) throw new Error('GitLab is not configured')
    const raw = await gitlabApiRequest<{ content?: string; encoding?: string }>(
      opts,
      'GET',
      `projects/${encodeURIComponent(repo)}/repository/files/package.json?ref=${encodeURIComponent(ref ?? 'main')}`,
    )
    content = raw?.content
    encoding = raw?.encoding
  }
  if (!content) throw new Error(`remote package.json missing on ${repo}@${ref ?? 'default'}`)
  const text = encoding === 'base64'
    ? Buffer.from(content.replace(/\s+/g, ''), 'base64').toString('utf8')
    : content
  const version = String(JSON.parse(text)?.version ?? '').trim()
  if (!version) throw new Error(`remote package.json has no version on ${repo}`)
  return version
}

/** Releases a tag idempotently via provider API (checks existing tag first). */
export async function releaseProviderTag(
  clients: SourceClientOptions,
  provider: 'github' | 'gitlab',
  repo: string,
  tag: string,
  body = '',
  targetCommitish?: string,
) {
  if (provider === 'github') {
    const opts = clients.github()
    if (!opts) throw new Error('GitHub is not configured')
    if (await githubRefExists(opts, repo, `tags/${tag}`)) return { skipped: true as const, tag }
    await createGitHubRelease(opts, repo, { tag, body, ...(targetCommitish ? { targetCommitish } : {}) })
    return { skipped: false as const, tag }
  }
  const opts = clients.gitlab()
  if (!opts) throw new Error('GitLab is not configured')
  if (await gitlabTagExists(opts, repo, tag)) return { skipped: true as const, tag }
  await createGitLabRelease(opts, repo, { tag, description: body, ...(targetCommitish ? { ref: targetCommitish } : {}) })
  return { skipped: false as const, tag }
}

/** List provider comments/notes for trust consumption/idempotent lookups. */
export async function listRemoteComments(clients: SourceClientOptions, provider: 'github' | 'gitlab', repo: string, number: number) {
  if (provider === 'github') {
    const opts = clients.github()
    if (!opts) return []
    return (await listGitHubIssueComments(opts, repo, number)).map(c => ({ id: String(c.id), body: c.body, author: c.author ?? '' }))
  }
  const opts = clients.gitlab()
  if (!opts) return []
  return (await listGitLabIssueNotes(opts, repo, number)).map(n => ({ id: String(n.id), body: n.body, author: n.author ?? '' }))
}
