/**
 * PR/MR ownership claim: the ONLY controlled path that may write `ticket.ownPrs`.
 *
 * Ownership is decided from API-verified coordinates, repository scope, the hidden
 * ticket marker / branch anchor, the agent author identity and exclusivity across
 * open Tickets. Labels and URLs scraped from session text never grant ownership.
 */

import { isLoopbackOrTestHost, normalizeHostKey, parseTicketAnchorFromBranch, parseTicketIdFromBody } from './tickets.ts'
import type { RemoteThreadRef, SourceProvider, TicketPrRecord, TicketRecord } from './types.ts'

export interface PullSnapshot {
  provider: SourceProvider
  host: string
  /** Repository the pull request is opened from (head.repo.full_name). */
  repo: string
  number: number
  url: string
  author: string
  branch: string
  body?: string | null
  state?: 'open' | 'merged' | 'closed'
  isFork?: boolean
  headSha?: string
  title?: string
  draft?: boolean
  mergeable?: boolean
}

export type ClaimCode =
  | 'ok'
  | 'ticket-not-open'
  | 'host-mismatch'
  | 'repo-not-in-scope'
  | 'fork-rejected'
  | 'author-mismatch'
  | 'marker-branch-conflict'
  | 'missing-ticket-identity'
  | 'already-owned'
  | 'incoming-pr'

export interface ClaimResult {
  ok: boolean
  code: ClaimCode
  reason?: string
  /** `incoming` means the PR is the Ticket's origin PR: subscribe it, never add to ownPrs. */
  mode?: 'own' | 'incoming'
  conflict?: { bodyTicketId?: string; branchTicketId?: string }
}

export interface ClaimOptions {
  configuredHost: string
  agentLogin?: string | null
  /** Other open tickets for the exclusivity invariant. */
  otherTickets?: ReadonlyArray<Pick<TicketRecord, 'id' | 'status' | 'ownPrs'>>
  /** Explicit user-confirmed takeover of an externally authored PR (still must satisfy every other rule). */
  allowTakeover?: boolean
}

function normalizeRepo(repo: string): string {
  return String(repo ?? '').trim().replace(/^\/+|\/+$/g, '').toLowerCase()
}

function repoInScope(ticket: TicketRecord, pull: PullSnapshot, hostKey: string): boolean {
  const repo = normalizeRepo(pull.repo)
  if (ticket.repos.some(r => normalizeRepo(r) === repo || normalizeRepo(r).endsWith(`:${repo}`))) return true
  for (const scope of ticket.repoScopes ?? []) {
    if (normalizeRepo(scope.repo) === repo && normalizeHostKey(scope.host) === hostKey && scope.provider === pull.provider) return true
  }
  if (ticket.origin.thread) {
    const t = ticket.origin.thread
    if (t.provider === pull.provider && normalizeRepo(t.repo) === repo && normalizeHostKey(t.host) === hostKey) return true
  }
  if (ticket.remoteIssue && normalizeRepo(ticket.remoteIssue.repo) === repo && normalizeHostKey(ticket.remoteIssue.host) === hostKey) return true
  return false
}

function isOriginPull(ticket: TicketRecord, pull: PullSnapshot, hostKey: string): boolean {
  if (ticket.origin.thread?.kind === 'pr') {
    const t = ticket.origin.thread
    if (t.provider === pull.provider && t.number === pull.number && normalizeRepo(t.repo) === normalizeRepo(pull.repo) && normalizeHostKey(t.host) === hostKey) return true
  }
  return false
}

/** Deterministic claim predicate. Performs no I/O and never mutates its inputs. */
export function claimPull(pull: PullSnapshot, ticket: TicketRecord, opts: ClaimOptions): ClaimResult {
  const hostKey = normalizeHostKey(pull.host)
  const configured = normalizeHostKey(opts.configuredHost)
  if (!hostKey || hostKey !== configured) {
    return { ok: false, code: 'host-mismatch', reason: `PR host ${hostKey || '(missing)'} does not match configured host ${configured || '(missing)'}` }
  }
  // A loopback/test coordinate is only acceptable when the configured host itself is that local test host.
  if (isLoopbackOrTestHost(hostKey) && !isLoopbackOrTestHost(configured)) {
    return { ok: false, code: 'host-mismatch', reason: `test/loopback host ${hostKey} is not the configured host` }
  }
  if (ticket.status !== 'open') {
    return { ok: false, code: 'ticket-not-open', reason: `Ticket ${ticket.id} is not open` }
  }
  if (!repoInScope(ticket, pull, hostKey)) {
    return { ok: false, code: 'repo-not-in-scope', reason: `repository ${pull.repo} is outside Ticket ${ticket.id} scope` }
  }
  if (isOriginPull(ticket, pull, hostKey)) {
    return { ok: true, code: 'incoming-pr', mode: 'incoming', reason: 'origin PR is subscribed as an incoming thread, not an own PR' }
  }

  const bodyTicketId = parseTicketIdFromBody(pull.body ?? undefined)
  const branchTicketId = parseTicketAnchorFromBranch(pull.branch)
  if (bodyTicketId && branchTicketId && bodyTicketId.toUpperCase() !== branchTicketId.toUpperCase()) {
    return {
      ok: false,
      code: 'marker-branch-conflict',
      reason: `PR body marker ${bodyTicketId} conflicts with branch anchor ${branchTicketId}`,
      conflict: { bodyTicketId, branchTicketId },
    }
  }
  const claimedId = bodyTicketId ?? branchTicketId
  if (!claimedId || claimedId.toUpperCase() !== ticket.id.toUpperCase()) {
    return { ok: false, code: 'missing-ticket-identity', reason: `PR does not carry Ticket ${ticket.id} marker or branch anchor` }
  }
  if (pull.isFork) {
    return { ok: false, code: 'fork-rejected', reason: 'PR head is a fork, not a branch of the tracked repository' }
  }
  const agent = String(opts.agentLogin ?? '').trim().replace(/^@/, '').toLowerCase()
  const author = String(pull.author ?? '').trim().replace(/^@/, '').toLowerCase()
  if (!opts.allowTakeover && (!agent || author !== agent)) {
    return { ok: false, code: 'author-mismatch', reason: `PR author ${author || '(missing)'} is not the configured agent account` }
  }
  const repo = normalizeRepo(pull.repo)
  for (const other of opts.otherTickets ?? []) {
    if (other.id === ticket.id || other.status !== 'open') continue
    if (other.ownPrs.some(p =>
      p.provider === pull.provider
      && normalizeRepo(p.repo) === repo
      && p.number === pull.number
      && normalizeHostKey(p.host) === hostKey)) {
      return { ok: false, code: 'already-owned', reason: `PR already belongs to another active ticket (${other.id})` }
    }
  }
  return { ok: true, code: 'ok', mode: 'own' }
}

/** Applies a validated claim to a Ticket, keeping the open-PR exclusivity invariant. */
export function applyPullClaim(
  ticket: TicketRecord,
  pull: PullSnapshot,
  opts: ClaimOptions,
  now = Date.now(),
): ClaimResult {
  const result = claimPull(pull, ticket, opts)
  if (!result.ok) return result
  const hostKey = normalizeHostKey(pull.host)
  const repo = normalizeRepo(pull.repo)
  const state: TicketPrRecord['state'] = pull.state === 'merged'
    ? 'merged'
    : pull.state === 'closed' ? 'closed' : 'open'
  const existing = ticket.ownPrs.find(p =>
    p.provider === pull.provider && normalizeRepo(p.repo) === repo && p.number === pull.number && normalizeHostKey(p.host) === hostKey)
  if (result.mode === 'incoming') return result
  const record: TicketPrRecord = {
    provider: pull.provider,
    host: hostKey,
    repo: pull.repo,
    number: pull.number,
    url: pull.url,
    branch: pull.branch,
    ...(pull.headSha ? { headSha: pull.headSha } : {}),
    ...(pull.title ? { title: pull.title } : {}),
    ...(pull.author ? { author: pull.author } : {}),
    state,
    ...(pull.draft !== undefined ? { draft: pull.draft } : {}),
    ...(pull.mergeable !== undefined ? { mergeable: pull.mergeable } : {}),
    claimedAt: existing?.claimedAt ?? now,
    ...(pull.state === 'merged' ? { mergedAt: now } : {}),
    ...(pull.state === 'closed' ? { closedAt: now } : {}),
  }
  if (existing) {
    Object.assign(existing, record)
  } else {
    ticket.ownPrs.push(record)
  }
  const ref: RemoteThreadRef = { provider: pull.provider, host: hostKey, repo: pull.repo, number: pull.number, kind: 'pr' }
  if (!ticket.threads.some(t => t.ref.provider === ref.provider && normalizeHostKey(t.ref.host) === hostKey && normalizeRepo(t.ref.repo) === repo && t.ref.number === ref.number && t.ref.kind === 'pr')) {
    ticket.threads.push({ ref, mode: 'own', addedAt: now, addedBy: 'claimPull' })
  }
  ticket.updatedAt = now
  return result
}
