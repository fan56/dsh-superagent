/**
 * Confirmed-completion projection for the Overview "最近完成" panel.
 *
 * Only work that reached an explicit terminal confirmation is eligible:
 * - a Track whose linked sessions are all `done` (aggregated as one item);
 * - an individual `done` session, deduplicated by issue (then ticket/session).
 *
 * Idle/awaitingReview/running/failed work and unread notification records are
 * intentionally excluded: those are not confirmation that work is complete.
 */

import type {
  CompletionNotice,
  LocalTrackRecord,
  ManagedSession,
  RecentCompletedItem,
} from './types.ts'

function completedAtOf(session: ManagedSession): number {
  return session.endedAt || session.updatedAt || session.createdAt || 0
}

function issueRefOf(session: ManagedSession): string | undefined {
  return session.issue ? `${session.issue.repo}#${session.issue.iid}` : undefined
}

/** Stable dedupe key for notification records (track > issue > ticket > session). */
export function completionDedupeKey(notice: CompletionNotice): string {
  if (notice.trackId) return `track:${notice.trackId}`
  if (notice.issueRef) return `issue:${notice.issueRef}`
  if (notice.ticketKey) return `ticket:${notice.ticketKey}`
  return `session:${notice.sessionId ?? notice.id}`
}

export function buildRecentCompleted(
  sessions: readonly ManagedSession[],
  tracks: readonly LocalTrackRecord[],
): RecentCompletedItem[] {
  const items: RecentCompletedItem[] = []
  const completedSessionIds = new Set<string>()
  const coveredIssueRefs = new Set<string>()

  for (const track of tracks) {
    const linked = sessions.filter(s =>
      s.trackId === track.id || (track.sessionIds ?? []).includes(s.id),
    )
    if (linked.length === 0) continue
    if (!linked.every(s => s.state === 'done')) continue

    for (const s of linked) completedSessionIds.add(s.id)
    const latest = [...linked].sort((a, b) => completedAtOf(b) - completedAtOf(a))[0]!
    const issueRefs = [...new Set([
      ...(track.issues ?? []).map(i => `${i.repo}#${i.iid}`),
      ...linked.map(issueRefOf).filter((v): v is string => Boolean(v)),
    ])]
    const completedAt = Math.max(
      ...linked.map(completedAtOf),
      track.updatedAt || 0,
    )
    for (const ref of issueRefs) coveredIssueRefs.add(ref)
    items.push({
      id: `completed:track:${track.id}`,
      key: `track:${track.id}`,
      title: track.title || latest.title,
      summary: latest.lastSummary || track.requirement || track.title,
      repo: track.repos[0] || latest.issue?.repo || '',
      ticketKey: track.id,
      sessionId: latest.id,
      trackId: track.id,
      ...(issueRefs[0] ? { issueRef: issueRefs[0] } : {}),
      ...(issueRefs.length > 0 ? { issueRefs } : {}),
      completedAt,
    })
  }

  const byKey = new Map<string, RecentCompletedItem>()
  for (const session of sessions) {
    if (session.state !== 'done') continue
    if (completedSessionIds.has(session.id)) continue
    const issueRef = issueRefOf(session)
    if (issueRef && coveredIssueRefs.has(issueRef)) continue
    const key = issueRef
      ? `issue:${issueRef}`
      : (session.ticketKey ? `ticket:${session.ticketKey}` : `session:${session.id}`)
    const completedAt = completedAtOf(session)
    const issueRefs = issueRef ? [issueRef] : []
    const existing = byKey.get(key)
    if (existing) {
      const mergedIssueRefs = [...new Set([...(existing.issueRefs ?? []), ...issueRefs])]
      if (completedAt >= existing.completedAt) {
        existing.title = session.title || existing.title
        existing.summary = session.lastSummary || session.goal || existing.summary
        existing.repo = session.issue?.repo || existing.repo
        existing.ticketKey = session.ticketKey || existing.ticketKey
        existing.sessionId = session.id
        existing.completedAt = completedAt
      }
      if (mergedIssueRefs.length > 0) {
        existing.issueRefs = mergedIssueRefs
        existing.issueRef = mergedIssueRefs[0]
      }
      continue
    }
    byKey.set(key, {
      id: `completed:${key}`,
      key,
      title: session.title || session.ticketKey,
      summary: session.lastSummary || session.goal || session.title || '已完成',
      repo: session.issue?.repo || '',
      ticketKey: session.ticketKey,
      sessionId: session.id,
      ...(session.trackId ? { trackId: session.trackId } : {}),
      ...(issueRef ? { issueRef, issueRefs } : {}),
      completedAt,
    })
  }

  items.push(...byKey.values())
  return items.sort((a, b) => b.completedAt - a.completedAt)
}
