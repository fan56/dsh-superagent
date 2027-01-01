/**
 * One-shot, idempotent migration from the legacy Tracks/Sessions/Requests shape
 * to the Ticket-centric model.
 *
 * The caller backs up state.json before invoking this pure function. The original
 * legacy tracks remain available as a non-authoritative compatibility projection,
 * but their `linkedPrs` ownership list is cleared after conservative offline
 * cleaning. No network access is performed here.
 */

import {
  isLoopbackOrTestHost,
  normalizeHostKey,
  normalizeTicketId,
  parseLegacyTrackMarker,
  parseTicketAnchorFromBranch,
  parseTicketIdFromBody,
} from './tickets.ts'
import type {
  LocalTrackRecord,
  RemoteThreadRef,
  SuperAgentStateData,
  TicketAssignment,
  TicketPrRecord,
  TicketRecord,
  TicketRelatedRef,
  TrustAuthorRole,
} from './types.ts'

type Raw = Record<string, any>

export interface MigrationOptions {
  now?: number
  githubHost?: string
  gitlabHost?: string
}

export interface MigrationReport {
  ticketsCreated: number
  ownPrsKept: number
  uncertainPrsRelated: number
  invalidRefsDropped: number
  artifactUrlsRemoved: number
  tracksMigrated: number
  sessionsCovered: number
}

export interface MigrationResult {
  data: SuperAgentStateData
  changed: boolean
  report: MigrationReport
}

/**
 * One-shot ownership fixes for the known dirty legacy state (handoff §9.1.3).
 * Real `LinkedPrRecord` entries carry no body/branch evidence, so these PRs
 * are placed on the legacy Tracks that actually produced them. This table is
 * consumed only by the migration below and must never be used at runtime.
 */
export const LEGACY_KNOWN_PR_OWNERSHIP: Readonly<Record<string, string>> = Object.freeze({
  'github:fan56/dsh-superagent#11': 'TRK-24',
  'github:fan56/dsh-superagent#10': 'TRK-25',
  'github:fan56/dsh-superagent#13': 'TRK-26',
  'github:fan56/dsh-superagent#14': 'TRK-26',
})

function validTicketId(value: unknown): string | undefined {
  return normalizeTicketId(typeof value === 'string' ? value : undefined)
}

function ticketNumber(id: string): number {
  const m = /^T-(\d+)$/i.exec(id)
  return m ? Number.parseInt(m[1], 10) : 0
}

function legacyTrackNumber(id: string): number {
  const m = /^TRK-(\d+)$/i.exec(String(id ?? ''))
  return m ? Number.parseInt(m[1], 10) : Number.MAX_SAFE_INTEGER
}

function normalizeProvider(value: unknown, fallback: 'github' | 'gitlab' = 'github'): 'github' | 'gitlab' {
  return value === 'gitlab' ? 'gitlab' : (value === 'github' ? 'github' : fallback)
}

function hostFor(provider: 'github' | 'gitlab', opts: MigrationOptions): string {
  return provider === 'gitlab'
    ? (opts.gitlabHost || 'https://gitlab.com')
    : (opts.githubHost || 'https://github.com')
}

function collapsed(s: string): string {
  return String(s ?? '').replace(/\s+/g, ' ').trim()
}

interface PrClaim {
  track: Raw
  pr: Raw
}

function prKey(provider: string, repo: string, number: number): string {
  return `${provider}:${String(repo).toLowerCase()}#${number}`
}

function inferPrHost(pr: Raw): string | undefined {
  if (typeof pr.url !== 'string' || pr.url.trim() === '') return undefined
  try {
    const u = new URL(pr.url)
    return u.host.toLowerCase()
  } catch {
    return undefined
  }
}

function allowedHost(host: string, provider: 'github' | 'gitlab', opts: MigrationOptions): boolean {
  const key = normalizeHostKey(host)
  if (!key || isLoopbackOrTestHost(host)) return false
  // A GitHub reference must use the configured GitHub host, and a GitLab one
  // the configured GitLab host; a host from the other provider is not evidence.
  return key === normalizeHostKey(hostFor(provider, opts))
}

/**
 * Pure migration. Calling it on already-migrated data is a no-op and returns
 * structurally equal data.
 */
export function migrateStateToTicketModel(input: unknown, opts: MigrationOptions = {}): MigrationResult {
  const now = opts.now ?? Date.now()
  const report: MigrationReport = {
    ticketsCreated: 0,
    ownPrsKept: 0,
    uncertainPrsRelated: 0,
    invalidRefsDropped: 0,
    artifactUrlsRemoved: 0,
    tracksMigrated: 0,
    sessionsCovered: 0,
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { data: input as SuperAgentStateData, changed: false, report }
  }
  const raw = structuredClone(input) as Raw
  if (raw.schemaVersion === 2 && raw.ticketModelMigratedAt && Array.isArray(raw.tickets)) {
    return { data: raw as SuperAgentStateData, changed: false, report }
  }

  const sessions: Raw[] = Array.isArray(raw.sessions) ? raw.sessions : []
  const tracks: Raw[] = Array.isArray(raw.tracks) ? raw.tracks : []
  const requests: Raw[] = Array.isArray(raw.requests) ? raw.requests : []
  const existingTickets: Raw[] = Array.isArray(raw.tickets) ? raw.tickets : []

  // Normalize session ticket keys first; they are real historical Work IDs and
  // must never be handed out a second time.
  const usedIds = new Set<string>()
  const sessionById = new Map<string, Raw>()
  let maxSeq = 0
  sessions.forEach((s, idx) => {
    const key = validTicketId(s.ticketKey) ?? `T-${idx + 1}`
    s.ticketKey = key
    usedIds.add(key)
    maxSeq = Math.max(maxSeq, ticketNumber(key))
    if (typeof s.id === 'string') sessionById.set(s.id, s)
  })
  for (const t of existingTickets) {
    const id = validTicketId(t.id)
    if (id) {
      t.id = id
      usedIds.add(id)
      maxSeq = Math.max(maxSeq, ticketNumber(id))
    }
  }

  const trackToTicketId = new Map<string, string>()
  const ticketById = new Map<string, TicketRecord>()
  for (const t of existingTickets) {
    if (typeof t.id === 'string') ticketById.set(t.id, t as TicketRecord)
  }

  const allocate = (): string => {
    let seq = Math.max(1, Number(raw.nextTicketSeq) || 1)
    while (usedIds.has(`T-${seq}`)) seq += 1
    const id = `T-${seq}`
    usedIds.add(id)
    maxSeq = Math.max(maxSeq, seq)
    return id
  }

  const resolveTicketForTrack = (track: Raw): string => {
    const primary = track.primarySessionId ? sessionById.get(String(track.primarySessionId)) : undefined
    const linked = Array.isArray(track.sessionIds)
      ? track.sessionIds.map((id: string) => sessionById.get(String(id))).filter(Boolean)
      : []
    const candidate = validTicketId(primary?.ticketKey) ?? validTicketId(linked.find(s => validTicketId(s?.ticketKey))?.ticketKey)
    if (candidate && !trackToTicketIdHasValue(trackToTicketId, candidate)) return candidate
    return allocate()
  }

  // Build one ticket per legacy track first.
  const linkedSessionCovered = new Set<string>()
  for (const track of tracks) {
    const legacyId = typeof track.id === 'string' ? track.id.toUpperCase() : ''
    const id = resolveTicketForTrack(track)
    if (legacyId) trackToTicketId.set(legacyId, id)
    if (legacyId && track.ticketId === undefined) track.ticketId = id

    const linkedSessions = sessions.filter(s =>
      s.trackId === track.id || (Array.isArray(track.sessionIds) && track.sessionIds.includes(s.id)),
    )
    for (const s of linkedSessions) {
      if (typeof s.id === 'string') linkedSessionCovered.add(s.id)
    }

    const issues: Raw[] = Array.isArray(track.issues) ? track.issues : []
    const repoScopes = new Map<string, { provider: 'github' | 'gitlab'; host: string; repo: string }>()
    const repos: string[] = Array.isArray(track.repos) ? track.repos.map((r: unknown) => String(r)) : []
    for (const repo of repos) {
      const issuer = issues.find(i => String(i.repo ?? '').toLowerCase() === repo.toLowerCase() && i.provider)
      const provider = normalizeProvider(issuer?.provider)
      const host = issuer?.url ? (() => { try { return new URL(String(issuer.url)).host.toLowerCase() } catch { return normalizeHostKey(hostFor(provider, opts)) } })() : normalizeHostKey(hostFor(provider, opts))
      repoScopes.set(`${provider}:${repo.toLowerCase()}`, { provider, host, repo })
    }

    const threads: TicketRecord['threads'] = []
    for (const iss of issues) {
      const provider = normalizeProvider(iss.provider)
      const repo = String(iss.repo ?? repos[0] ?? '')
      const number = Number(iss.iid ?? iss.number)
      if (!repo || !Number.isFinite(number) || number <= 0) continue
      let host = normalizeHostKey(hostFor(provider, opts))
      try { if (iss.url) host = new URL(String(iss.url)).host.toLowerCase() } catch { /* keep config host */ }
      const ref: RemoteThreadRef = {
        provider,
        host,
        repo,
        number,
        kind: (iss.kind === 'pr' ? 'pr' : 'issue'),
      }
      if (!threads.some(t => t.ref.provider === ref.provider && t.ref.host === ref.host && t.ref.repo.toLowerCase() === ref.repo.toLowerCase() && t.ref.number === ref.number && t.ref.kind === ref.kind)) {
        threads.push({ ref, mode: ref.kind === 'pr' ? 'incoming' : 'own', addedAt: Number(track.createdAt) || now, addedBy: 'migration' })
      }
      if (!repoScopes.has(`${provider}:${repo.toLowerCase()}`)) {
        repoScopes.set(`${provider}:${repo.toLowerCase()}`, { provider, host, repo })
      }
    }

    const firstIssue = issues.find(i => (i.kind ?? 'issue') !== 'pr')
    const request = requests.find(r => r.trackId === track.id)
    const provider = normalizeProvider(firstIssue?.provider ?? [...repoScopes.values()][0]?.provider)
    const originThread: RemoteThreadRef | undefined = firstIssue
      ? {
        provider,
        host: normalizeHostKey((() => { try { return new URL(String(firstIssue.url)).host.toLowerCase() } catch { return hostFor(provider, opts) } })()),
        repo: String(firstIssue.repo ?? repos[0] ?? ''),
        number: Number(firstIssue.iid ?? 0),
        kind: 'issue',
      }
      : undefined
    const assignments: TicketAssignment[] = linkedSessions.map((s) => {
      const sessionId = String(s.id ?? '')
      const at = Number(s.updatedAt ?? s.endedAt ?? s.createdAt) || now
      const reportState = s.state === 'failed' ? 'failed'
        : (s.state === 'idle' || s.state === 'done') ? 'ready'
          : s.state === 'pending' ? 'waiting' : 'progress'
      return {
        id: `assign_${sessionId || Math.random().toString(36).slice(2)}`,
        ...(sessionId ? { sessionId } : {}),
        startedAt: Number(s.startedAt ?? s.createdAt) || now,
        ...(s.endedAt ? { endedAt: Number(s.endedAt) } : {}),
        ...(s.lastSummary || reportState ? {
          report: { state: reportState, summary: String(s.lastSummary || s.title || ''), at, ...(sessionId ? { sessionId } : {}) },
        } : {}),
      }
    })
    const latestReport = [...assignments].map(a => a.report).filter(Boolean).sort((a, b) => b!.at - a!.at)[0]

    // Conservative permissions: only an explicit self_fix policy (on the Track or
    // a linked Session) or an Issue explicitly authored by the local user grants
    // write access. Legacy records without an intakePolicy stay read-only; an
    // explicit external_triage always wins.
    const trackWriteAccess = track.intakePolicy === 'external_triage'
      ? false
      : track.intakePolicy === 'self_fix'
        || linkedSessions.some(s => s.intakePolicy === 'self_fix')
        || issues.some(i => i?.authorRole === 'self')
    const originAuthorRole: TrustAuthorRole = firstIssue?.authorRole === 'self' ? 'self_user' : 'untrusted'

    const ticket: TicketRecord = {
      id,
      legacyTrackIds: legacyId ? [legacyId] : [],
      legacyMigrated: true,
      title: String(track.title ?? firstIssue?.title ?? 'Imported ticket'),
      requirement: String(track.requirement ?? ''),
      kindHint: 'execution',
      repos,
      ...(repoScopes.size > 0 ? { repoScopes: [...repoScopes.values()] } : {}),
      writeAccess: trackWriteAccess,
      origin: {
        requestId: String(request?.id ?? (legacyId ? `legacy:${legacyId}` : `legacy:${id}`)),
        provider: firstIssue ? provider : 'chat',
        ...(originThread ? { thread: originThread, channel: originThread } : {}),
        ...(firstIssue?.author ? { author: String(firstIssue.author) } : {}),
        authorRole: originAuthorRole,
      },
      threads,
      ownPrs: [],
      relatedRefs: [],
      assignments,
      ...(latestReport ? { lastReport: latestReport } : {}),
      ...(firstIssue ? {
        remoteIssue: {
          provider,
          host: originThread?.host ?? normalizeHostKey(hostFor(provider, opts)),
          repo: String(firstIssue.repo ?? repos[0] ?? ''),
          number: Number(firstIssue.iid ?? 0),
          kind: 'issue',
          ...(firstIssue.url ? { url: String(firstIssue.url) } : {}),
          ...(firstIssue.title ? { title: String(firstIssue.title) } : {}),
        },
      } : {}),
      // Finalized after PR ownership is resolved: only a done Track with no
      // pending work may be ended; active/failed Tracks stay open.
      status: 'open',
      mode: track.mode === 'cross-repo' || track.mode === 'new-project' || track.mode === 'scratch' || track.mode === 'local' ? track.mode : 'single',
      ...(track.trackDir ? { trackDir: String(track.trackDir) } : {}),
      ...(track.trackFile ? { trackFile: String(track.trackFile), ticketFile: String(track.trackFile) } : {}),
      createdAt: Number(track.createdAt) || now,
      updatedAt: Number(track.updatedAt) || now,
    }
    ticketById.set(id, ticket)
    report.ticketsCreated += 1
  }

  // Sessions not represented by a legacy Track still become local Tickets.
  for (const s of sessions) {
    const sid = String(s.id ?? '')
    if (!sid || linkedSessionCovered.has(sid)) continue
    const id = validTicketId(s.ticketKey)!
    if (ticketById.has(id)) continue
    const repo = s.issue?.repo ? String(s.issue.repo) : ''
    const provider = normalizeProvider(s.issue?.provider)
    const host = (() => {
      try {
        if (s.issue?.url) return new URL(String(s.issue.url)).host.toLowerCase()
      } catch { /* fall through to configured host */ }
      return normalizeHostKey(hostFor(provider, opts))
    })()
    const thread: RemoteThreadRef | undefined = repo && s.issue?.iid
      ? { provider, host, repo, number: Number(s.issue.iid), kind: s.issue.kind === 'pr' ? 'pr' : 'issue' }
      : undefined
    const sessionWriteAccess = s.intakePolicy === 'external_triage'
      ? false
      : s.intakePolicy === 'self_fix' || s.issue?.authorRole === 'self'
    const sessionAuthorRole: TrustAuthorRole = s.issue?.authorRole === 'self' ? 'self_user' : 'untrusted'
    const ticket: TicketRecord = {
      id,
      legacyTrackIds: [],
      legacyMigrated: true,
      title: String(s.title ?? id),
      requirement: String(s.goal ?? s.title ?? ''),
      kindHint: 'execution',
      repos: repo ? [repo] : [],
      ...(repo ? { repoScopes: [{ provider, host, repo }] } : {}),
      writeAccess: sessionWriteAccess,
      origin: {
        requestId: String(s.requestId ?? `legacy:${sid}`),
        provider: thread ? provider : 'chat',
        ...(thread ? { thread, channel: thread } : {}),
        authorRole: sessionAuthorRole,
      },
      threads: thread ? [{ ref: thread, mode: thread.kind === 'pr' ? 'incoming' : 'own', addedAt: Number(s.createdAt) || now, addedBy: 'migration' }] : [],
      ownPrs: [],
      relatedRefs: [],
      assignments: [{
        id: `assign_${sid}`,
        sessionId: sid,
        startedAt: Number(s.startedAt ?? s.createdAt) || now,
        ...(s.endedAt ? { endedAt: Number(s.endedAt) } : {}),
        report: {
          state: s.state === 'failed' ? 'failed' : (s.state === 'idle' || s.state === 'done') ? 'ready' : s.state === 'pending' ? 'waiting' : 'progress',
          summary: String(s.lastSummary ?? s.title ?? ''),
          at: Number(s.updatedAt) || now,
          sessionId: sid,
        },
      }],
      lastReport: {
        state: s.state === 'failed' ? 'failed' : (s.state === 'idle' || s.state === 'done') ? 'ready' : s.state === 'pending' ? 'waiting' : 'progress',
        summary: String(s.lastSummary ?? s.title ?? ''),
        at: Number(s.updatedAt) || now,
        sessionId: sid,
      },
      // Session state (idle/done) is never evidence that the Ticket is finished.
      status: 'open',
      createdAt: Number(s.createdAt) || now,
      updatedAt: Number(s.updatedAt) || now,
    }
    ticketById.set(id, ticket)
    linkedSessionCovered.add(sid)
    report.ticketsCreated += 1
  }
  report.sessionsCovered = linkedSessionCovered.size

  // Conservative offline cleaning of legacy linkedPrs.
  const claims = new Map<string, PrClaim[]>()
  for (const track of tracks) {
    const linked: Raw[] = Array.isArray(track.linkedPrs) ? track.linkedPrs : []
    for (const pr of linked) {
      const provider = normalizeProvider(pr.provider)
      const repo = String(pr.repo ?? '')
      const number = Number(pr.number)
      if (!repo || !Number.isFinite(number) || number <= 0) {
        report.invalidRefsDropped += 1
        continue
      }
      const key = prKey(provider, repo, number)
      const list = claims.get(key) ?? []
      list.push({ track, pr })
      claims.set(key, list)
    }
  }

  const trackByLegacyId = new Map<string, Raw>()
  for (const t of tracks) if (typeof t.id === 'string') trackByLegacyId.set(t.id.toUpperCase(), t)

  for (const [key, claimList] of claims) {
    const { pr } = claimList[0]
    const provider = normalizeProvider(pr.provider)
    const repo = String(pr.repo)
    const number = Number(pr.number)
    const host = inferPrHost(pr)
    const bodyText = [pr.body, pr.description, pr.text].filter(v => typeof v === 'string').join('\n')
    const branch = String(pr.headBranch ?? pr.headRef ?? pr.branch ?? pr.head?.ref ?? '')
    const markerTicket = parseTicketIdFromBody(bodyText)
    const markerLegacy = parseLegacyTrackMarker(bodyText)
    const anchor = parseTicketAnchorFromBranch(branch)
    const anchorTicket = anchor && ticketById.has(anchor) ? anchor : undefined
    const explicitTicketId = validTicketId(pr.ticketId) ?? markerTicket
      ?? anchorTicket
      ?? (markerLegacy ? trackToTicketId.get(markerLegacy) : undefined)

    const firstTrack = claimList[0].track
    let ownerTrack: Raw | undefined
    if (explicitTicketId) {
      const target = tracks.find(t => trackToTicketId.get(String(t.id ?? '').toUpperCase()) === explicitTicketId)
      // Explicit evidence must point at a ticket that actually claims this PR;
      // otherwise it is a cross-reference only.
      if (target && claimList.some(c => c.track === target)) ownerTrack = target
    }
    // Real LinkedPrRecord data has no body/branch, so the one-shot known-ownership
    // table (handoff §9.1.3) resolves the dirty legacy rows. It is only consulted
    // when the record itself carries no marker/branch/ticket evidence, so explicit
    // evidence in fixtures or partially-populated data always wins.
    if (!ownerTrack && !explicitTicketId) {
      const knownOwner = LEGACY_KNOWN_PR_OWNERSHIP[key]
      const target = knownOwner ? trackByLegacyId.get(knownOwner) : undefined
      if (knownOwner && target && trackToTicketId.has(knownOwner)) ownerTrack = target
    }

    const ownerTicketId = ownerTrack ? trackToTicketId.get(String(ownerTrack.id ?? '').toUpperCase()) : undefined
    const ownerTicket = ownerTicketId ? ticketById.get(ownerTicketId) : undefined
    const repoAllowed = ownerTicket ? ownerTicket.repos.some(r => r.toLowerCase() === repo.toLowerCase()) : false
    const hostAllowed = host !== undefined && allowedHost(host, provider, opts)

    // Host-invalid references (loopback/test ports and foreign hosts) are dropped entirely.
    if (!hostAllowed || !host) {
      report.invalidRefsDropped += 1
      continue
    }
    if (ownerTicket && repoAllowed && ownerTrack) {
      const stateRaw = String(pr.state ?? (pr.mergedAt ? 'merged' : 'open')).toLowerCase()
      const state: TicketPrRecord['state'] = stateRaw === 'merged' ? 'merged' : stateRaw === 'closed' ? 'closed' : 'open'
      const existing = ownerTicket.ownPrs.find(p => p.provider === provider && p.host === host && p.repo.toLowerCase() === repo.toLowerCase() && p.number === number)
      if (!existing) {
        ownerTicket.ownPrs.push({
          provider,
          host,
          repo,
          number,
          url: String(pr.url ?? `${hostFor(provider, opts)}/${repo}/${provider === 'github' ? 'pull' : '-/merge_requests'}/${number}`),
          branch: branch || `sa/${ownerTicket.id.toLowerCase()}-legacy-${number}`,
          ...(pr.title ? { title: String(pr.title) } : {}),
          ...(pr.author ? { author: String(pr.author) } : {}),
          state,
          ...(pr.mergedAt ? { mergedAt: Number(pr.mergedAt) || now } : {}),
          ...(pr.closedAt ? { closedAt: Number(pr.closedAt) || now } : {}),
          claimedAt: Number(ownerTicket.createdAt) || now,
          ...(bodyText || branch ? { draft: false } : {}),
        })
        report.ownPrsKept += 1
      }
    } else {
      // Foreign repository, non-managed PR, or ambiguous claim: keep as related-only facts.
      const relatedTrack = ownerTrack ?? firstTrack
      const relatedTicketId = trackToTicketId.get(String(relatedTrack.id ?? '').toUpperCase())
      const relatedTicket = relatedTicketId ? ticketById.get(relatedTicketId) : undefined
      if (relatedTicket) {
        if (!relatedTicket.relatedRefs.some(r => r.provider === provider && r.repo.toLowerCase() === repo.toLowerCase() && r.number === number && r.kind === 'pr')) {
          relatedTicket.relatedRefs.push({
            provider,
            host,
            repo,
            number,
            kind: 'pr',
            ...(pr.url ? { url: String(pr.url) } : {}),
            ...(pr.title ? { title: String(pr.title) } : {}),
            reason: repoAllowed ? 'legacy-uncertain-ownership' : 'foreign-repository',
          })
          report.uncertainPrsRelated += 1
        }
      } else {
        report.invalidRefsDropped += 1
      }
    }
  }

  // Only a done legacy Track with no pending work may close its Ticket. Session
  // state is not ownership evidence, and active/failed Tracks stay open for the
  // Ticket model to finish (their original Track state is preserved in tracks[]).
  for (const track of tracks) {
    const ticketId = trackToTicketId.get(String(track.id ?? '').toUpperCase())
    const ticket = ticketId ? ticketById.get(ticketId) : undefined
    if (!ticket) continue
    if (track.state !== 'done') {
      ticket.status = 'open'
      delete ticket.ended
      continue
    }
    const pendingIssue = (Array.isArray(track.issues) ? track.issues : []).some((iss: Raw) => {
      const state = String(iss?.state ?? '').toLowerCase()
      return state !== 'closed' && state !== 'merged'
    })
    const openOwnPr = ticket.ownPrs.some(p => p.state === 'open')
    if (pendingIssue || openOwnPr) {
      ticket.status = 'open'
      delete ticket.ended
      continue
    }
    ticket.status = 'ended'
    ticket.ended = {
      at: Number(track.updatedAt) || now,
      by: 'system',
      outcome: 'completed',
      reason: 'legacy-track-state',
    }
  }

  // The old relationship labels are no longer ownership sources.
  for (const track of tracks) {
    track.linkedPrs = []
    track.legacyLinkedPrsCleared = true
  }

  // Remove local/test and non-configured host URLs from display artifacts.
  const allowedHostKeys = new Set<string>(
    [opts.githubHost || 'https://github.com', opts.gitlabHost || ''].map(h => normalizeHostKey(h)).filter(Boolean),
  )
  for (const s of sessions) {
    if (!Array.isArray(s.artifactUrls)) continue
    const before = s.artifactUrls.length
    s.artifactUrls = s.artifactUrls.filter((u: unknown) => {
      try {
        const host = new URL(String(u)).host.toLowerCase()
        if (isLoopbackOrTestHost(host)) return false
        return allowedHostKeys.has(host)
      } catch {
        return false
      }
    })
    report.artifactUrlsRemoved += Math.max(0, before - s.artifactUrls.length)
  }

  // Map request -> ticket references while keeping the raw legacy trackId for display compatibility.
  for (const req of requests) {
    if (req.trackId && trackToTicketId.has(String(req.trackId).toUpperCase()) && !req.ticketId) {
      req.ticketId = trackToTicketId.get(String(req.trackId).toUpperCase())
    }
  }
  for (const track of tracks) {
    const id = trackToTicketId.get(String(track.id ?? '').toUpperCase())
    if (id) track.ticketId = id
    report.tracksMigrated += 1
  }

  const tickets = [...ticketById.values()]
  const maxTicketSeq = Math.max(maxSeq, ...tickets.map(t => ticketNumber(t.id)), ...sessions.map(s => ticketNumber(String(s.ticketKey))))
  raw.tickets = tickets
  raw.tracks = tracks
  raw.sessions = sessions
  raw.requests = requests
  raw.outbox = Array.isArray(raw.outbox) ? raw.outbox : []
  raw.remoteQueue = raw.remoteQueue && typeof raw.remoteQueue === 'object'
    ? { queue: [], running: [], starts: [], ...raw.remoteQueue }
    : { queue: [], running: [], starts: [] }
  raw.version = 1
  raw.schemaVersion = 2
  raw.ticketModelMigratedAt = now
  raw.nextTicketSeq = Math.max(Number(raw.nextTicketSeq) || 1, maxTicketSeq + 1)
  return { data: raw as SuperAgentStateData, changed: true, report }
}

function trackToTicketIdHasValue(map: Map<string, string>, id: string): boolean {
  for (const value of map.values()) if (value === id) return true
  return false
}
