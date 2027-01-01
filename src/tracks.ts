/**
 * Local-first SuperAgent Track directory & greenfield/scratch sandbox helpers.
 *
 * Every requirement (single-repo, cross-repo multi-workspace, pure local,
 * greenfield new project, or temporary scratch) can anchor on a local Track
 * directory under `~/.dsh/superagent/tracks/<TRK-n>/TRACK.md` with zero
 * dependency on external GitLab Epics or cross-repo issue services.
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { LocalTrackRecord, ManagedSession } from './types.ts'

const execFileAsync = promisify(execFile)

export function slugifyProjectName(input: string, fallback = 'project'): string {
  const cleaned = String(input ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, ' ')
    .trim()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 36)
  return cleaned || fallback
}

function renderTrackMarkdown(track: LocalTrackRecord, sessions: readonly ManagedSession[]): string {
  const linked = sessions.filter(s => track.sessionIds.includes(s.id) || s.trackId === track.id)
  const lines: string[] = [
    `# ${track.id} — ${track.title}`,
    '',
    `- **Mode**: \`${track.mode}\``,
    `- **State**: \`${track.state}\``,
    ...(track.intakePolicy ? [`- **Intake Policy**: \`${track.intakePolicy}\``] : []),
    `- **Repos**: ${track.repos.length > 0 ? track.repos.map(r => `\`${r}\``).join(', ') : '_(none / local)_'}`,
    `- **Updated**: ${new Date(track.updatedAt).toISOString()}`,
    '',
    '## Requirement',
    '',
    track.requirement.trim() || '_(empty)_',
  ]

  if (track.followUps && track.followUps.length > 0) {
    lines.push('', '## Follow-up Requests', '')
    for (const fu of track.followUps) {
      lines.push(`- (${new Date(fu.createdAt).toISOString()}) ${fu.text.replace(/\s+/g, ' ').trim()}`)
    }
  }

  lines.push(
    '',
    '## Sub-Tickets',
    '',
  )

  if (linked.length === 0) {
    lines.push('- _(pending dispatch)_')
  } else {
    for (const s of linked) {
      const check = s.state === 'done' ? 'x' : ' '
      const providerLabel = s.issue?.provider === 'github' ? 'GitHub' : 'GitLab'
      const issue = s.issue ? ` · ${providerLabel} \`${s.issue.repo}#${s.issue.iid}\`` : ''
      const mrCount = s.deliverables ? ` · ${s.deliverables.mrs.length} MR / ${s.deliverables.commitCount} commits` : ''
      const verdict = s.acceptance ? ` · [${s.acceptance.verdictLabel}]` : ''
      const proof = s.acceptance?.proof ? ` · Proof: \`${s.acceptance.proof.reportPath}\`` : ''
      const displayState = s.state === 'idle' && s.awaitingReview !== false ? 'review' : s.state
      lines.push(`- [${check}] **${s.ticketKey}** (${displayState}) — ${s.title}${verdict}${issue}${mrCount}${proof}`)
    }
  }

  if (track.issues.length > 0) {
    lines.push('', '## Linked Issues', '')
    for (const iss of track.issues) {
      const prov = iss.provider === 'github' ? 'GitHub' : 'GitLab'
      const roleTag = iss.authorRole ? ` · ${iss.authorRole}` : ''
      const kindTag = iss.kind === 'pr' ? ' PR' : ''
      lines.push(`- ${prov}${kindTag} \`${iss.repo}#${iss.iid}\`${roleTag} — [${iss.title}](${iss.url})`)
    }
  }

  if (track.linkedPrs && track.linkedPrs.length > 0) {
    lines.push('', '## Linked PRs / MRs', '')
    for (const pr of track.linkedPrs) {
      const prov = pr.provider === 'github' ? 'GitHub' : 'GitLab'
      const label = pr.provider === 'github' ? `PR #${pr.number}` : `MR !${pr.number}`
      const managedTag = pr.managedBySuperAgent ? ' · SuperAgent' : ''
      const roleTag = pr.authorRole ? ` · ${pr.authorRole}` : ''
      lines.push(`- ${prov} \`${pr.repo}\` ${label}${managedTag}${roleTag} — [${pr.title || label}](${pr.url})`)
    }
  }

  lines.push(
    '',
    '## Shared Contract & Notes',
    '',
    '- Put shared specs, API schemas, or scratch artifacts inside `./artifacts/`.',
    '- SuperAgent updates this file automatically as sub-tickets progress.',
    '',
  )
  return lines.join('\n')
}

function writeAtomic(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true })
  const tmp = `${filePath}.tmp.${process.pid}`
  writeFileSync(tmp, content, 'utf8')
  renameSync(tmp, filePath)
}

export function createLocalTrack(
  tracksDir: string,
  params: {
    id: string
    title: string
    requirement: string
    mode: LocalTrackRecord['mode']
    repos: string[]
    issues?: LocalTrackRecord['issues']
    linkedPrs?: LocalTrackRecord['linkedPrs']
    intakePolicy?: LocalTrackRecord['intakePolicy']
  },
): LocalTrackRecord {
  const now = Date.now()
  const safeId = slugifyProjectName(params.id, 'trk').toUpperCase()
  const trackDir = path.join(tracksDir, safeId)
  const trackFile = path.join(trackDir, 'TRACK.md')
  mkdirSync(path.join(trackDir, 'artifacts'), { recursive: true })
  const record: LocalTrackRecord = {
    id: params.id,
    title: params.title.trim() || params.id,
    requirement: params.requirement,
    mode: params.mode,
    trackDir,
    trackFile,
    repos: [...params.repos],
    sessionIds: [],
    issues: params.issues ? [...params.issues] : [],
    ...(params.linkedPrs && params.linkedPrs.length > 0 ? { linkedPrs: [...params.linkedPrs] } : {}),
    ...(params.intakePolicy ? { intakePolicy: params.intakePolicy } : {}),
    state: 'active',
    createdAt: now,
    updatedAt: now,
  }
  writeAtomic(trackFile, renderTrackMarkdown(record, []))
  return record
}

export function syncLocalTrackFile(
  track: LocalTrackRecord,
  sessions: readonly ManagedSession[],
  opts?: { preserveState?: boolean },
): void {
  const linked = sessions.filter(s => track.sessionIds.includes(s.id) || s.trackId === track.id)
  if (!opts?.preserveState && linked.length > 0) {
    if (linked.every(s => s.state === 'done')) {
      track.state = 'done'
    } else if (linked.some(s => s.state === 'failed' || s.state === 'aborted') && linked.every(s => s.state === 'failed' || s.state === 'aborted' || s.state === 'done')) {
      track.state = 'failed'
    } else {
      track.state = 'active'
    }
  }
  track.updatedAt = Date.now()
  writeAtomic(track.trackFile, renderTrackMarkdown(track, sessions))
}

export function readLocalTrackFile(track: LocalTrackRecord): string {
  if (!existsSync(track.trackFile)) return ''
  return readFileSync(track.trackFile, 'utf8')
}

export async function provisionNewProjectDir(
  newProjectRoot: string,
  slugInput: string,
  fallback = 'new-project',
): Promise<{ cwd: string; slug: string }> {
  const slug = slugifyProjectName(slugInput, fallback)
  const cwd = path.join(newProjectRoot, slug)
  mkdirSync(cwd, { recursive: true })
  if (!existsSync(path.join(cwd, '.git'))) {
    try {
      await execFileAsync('git', ['init', '-b', 'main'], { cwd, timeout: 10_000 })
    } catch {
      try {
        await execFileAsync('git', ['init'], { cwd, timeout: 10_000 })
      } catch {
        // Non-fatal if git is unavailable in minimal environments.
      }
    }
  }
  return { cwd, slug }
}

export function provisionScratchDir(scratchRoot: string, ticketKey: string): { cwd: string } {
  const safe = ticketKey.trim().replace(/[^a-zA-Z0-9_-]/g, '') || 'scratch'
  const cwd = path.join(scratchRoot, safe)
  mkdirSync(cwd, { recursive: true })
  return { cwd }
}

export function gcExpiredScratchDirs(
  scratchRoot: string,
  retentionDays: number,
  sessions: readonly ManagedSession[],
): string[] {
  if (!existsSync(scratchRoot)) return []
  const cutoff = Date.now() - Math.max(1, retentionDays) * 86_400_000
  const activeDirs = new Set(
    sessions
      .filter(s => s.targetMode === 'scratch' && (s.state === 'running' || s.state === 'starting' || s.state === 'queued' || s.state === 'pending'))
      .map(s => s.ticketKey.trim().replace(/[^a-zA-Z0-9_-]/g, '')),
  )
  const removed: string[] = []
  for (const name of readdirSync(scratchRoot)) {
    if (activeDirs.has(name)) continue
    const full = path.join(scratchRoot, name)
    try {
      const st = statSync(full)
      if (!st.isDirectory()) continue
      if (st.mtimeMs < cutoff) {
        rmSync(full, { recursive: true, force: true })
        removed.push(full)
      }
    } catch {
      // Ignore concurrent deletion.
    }
  }
  return removed
}
