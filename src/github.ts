/**
 * GitHub integration (REST v3 / GitHub.com REST + GitHub Enterprise Server).
 *
 * - Supports github.com and self-hosted GHES base URLs (https/http, custom port).
 * - Stores Personal Access Tokens separately at `<stateDir>/github-token.secret`
 *   with `0600` permissions; UI only receives a masked hint.
 * - TLS opt-out (`allowInsecureTls`) is scoped strictly per HTTPS request and never
 *   mutates process-wide `NODE_TLS_REJECT_UNAUTHORIZED`.
 * - Outbound Issues and comments carry `BOT_MARKER` so the poller suppresses self-echoes.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { BOT_MARKER } from './gitlab.ts'
import type { GitLabPolledFiltered } from './gitlab.ts'
import type { GitHubAuthorRole, GitHubRepoMonitor, GitHubTriggerKind } from './types.ts'

const TOKEN_FILE_NAME = 'github-token.secret'

export interface GitHubClientOptions {
  host: string
  token?: string
  allowInsecureTls?: boolean
  timeoutMs?: number
}

export interface GitHubConnectionResult {
  ok: boolean
  host: string
  username?: string
  name?: string
  error?: string
}

export interface GitHubCreatedIssue {
  id: number
  number: number
  iid: number
  title: string
  webUrl: string
  state?: 'opened' | 'closed'
}

export interface GitHubCreatedComment {
  id: number
  body: string
}

export interface GitHubRemoteRepo {
  id: number
  repo: string
  name: string
  description: string
  defaultBranch: string
  sshUrl: string
  httpUrl: string
  webUrl: string
  matchedLocalPath?: string
}

export function tokenFilePath(stateDir: string): string {
  return path.join(stateDir, TOKEN_FILE_NAME)
}

export function readGitHubToken(stateDir: string): string {
  const fp = tokenFilePath(stateDir)
  if (!existsSync(fp)) return ''
  try {
    return readFileSync(fp, 'utf8').trim()
  } catch {
    return ''
  }
}

export function writeGitHubToken(stateDir: string, token: string): void {
  const fp = tokenFilePath(stateDir)
  const trimmed = String(token ?? '').trim()
  if (!trimmed) {
    if (existsSync(fp)) rmSync(fp, { force: true })
    return
  }
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(fp, `${trimmed}\n`, { encoding: 'utf8', mode: 0o600 })
  try { chmodSync(fp, 0o600) } catch { /* ignore on non-POSIX */ }
}

export function normalizeGitHubHost(raw?: string): string {
  const trimmed = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!trimmed) return 'https://github.com'
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`
  try {
    const u = new URL(withScheme)
    return `${u.protocol}//${u.host}`
  } catch {
    return ''
  }
}

export function githubApiBase(host: string): string {
  const normalized = normalizeGitHubHost(host)
  if (!normalized) return ''
  try {
    const u = new URL(normalized)
    if (u.protocol === 'https:' && u.hostname.toLowerCase() === 'github.com') return 'https://api.github.com'
    return `${normalized}/api/v3`
  } catch {
    return ''
  }
}

function redactSecret(text: string, token?: string): string {
  if (!token) return text
  return text.split(token).join('***')
}

export async function githubApiRequest<T>(
  opts: GitHubClientOptions,
  method: 'GET' | 'POST',
  apiPath: string,
  body?: unknown,
): Promise<T> {
  const normalized = normalizeGitHubHost(opts.host)
  if (!normalized) throw new Error('GitHub Host is not configured')
  const apiBase = githubApiBase(normalized)
  if (!apiBase) throw new Error('GitHub Host is invalid')
  const timeoutMs = opts.timeoutMs ?? 15_000
  const url = new URL(`${apiBase}${apiPath.startsWith('/') ? apiPath : `/${apiPath}`}`)
  const payload = body !== undefined ? JSON.stringify(body) : undefined
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'dsh-superagent',
  }
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'))
  }
  const isHttps = url.protocol === 'https:'
  const transport = isHttps ? https : http

  return await new Promise<T>((resolve, reject) => {
    const req = transport.request(url, {
      method,
      headers,
      timeout: timeoutMs,
      ...(isHttps ? { rejectUnauthorized: !opts.allowInsecureTls } : {}),
    }, (res) => {
      let data = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { data += chunk })
      res.on('end', () => {
        const status = res.statusCode ?? 0
        if (status >= 200 && status < 300) {
          try {
            resolve((data.trim() ? JSON.parse(data) : {}) as T)
          } catch (err) {
            reject(new Error(`Invalid JSON from GitHub API: ${err instanceof Error ? err.message : String(err)}`))
          }
          return
        }
        let message = data.trim().slice(0, 220)
        try {
          const parsed = JSON.parse(data) as { message?: string }
          if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message.slice(0, 220)
        } catch { /* raw body */ }
        const safe = redactSecret(message, opts.token)
        reject(new Error(`GitHub API HTTP ${status}: ${safe || res.statusMessage || 'error'}`))
      })
    })
    req.on('timeout', () => { req.destroy(new Error(`GitHub API timed out after ${Math.round(timeoutMs / 1000)}s`)) })
    req.on('error', (err) => { reject(new Error(redactSecret(err.message, opts.token))) })
    if (payload !== undefined) req.write(payload)
    req.end()
  })
}

export async function testGitHubConnection(opts: GitHubClientOptions): Promise<GitHubConnectionResult> {
  const host = normalizeGitHubHost(opts.host)
  if (!host) return { ok: false, host: opts.host, error: '请先填写 GitHub 地址' }
  try {
    const user = await githubApiRequest<{ login?: string; name?: string }>(opts, 'GET', '/user')
    return { ok: true, host, username: user.login, name: user.name }
  } catch (err) {
    return { ok: false, host, error: redactSecret(err instanceof Error ? err.message : String(err), opts.token) }
  }
}

interface RawGitHubRepo {
  id?: number
  full_name?: string
  name?: string
  description?: string | null
  default_branch?: string | null
  clone_url?: string
  ssh_url?: string
  html_url?: string
}

function mapRepo(p: RawGitHubRepo, host: string): GitHubRemoteRepo | undefined {
  const full = typeof p.full_name === 'string' && p.full_name.includes('/') ? p.full_name : ''
  if (!full) return undefined
  return {
    id: Number(p.id ?? 0),
    repo: full,
    name: p.name || full.split('/').pop() || full,
    description: p.description ?? '',
    defaultBranch: p.default_branch || 'main',
    sshUrl: p.ssh_url ?? '',
    httpUrl: p.clone_url ?? `https://github.com/${full}.git`,
    webUrl: p.html_url ?? `${host}/${full}`,
  }
}

export async function searchGitHubRepos(
  opts: GitHubClientOptions,
  query: string,
  scope?: string,
): Promise<GitHubRemoteRepo[]> {
  const q = String(query ?? '').trim()
  const org = String(scope ?? '').trim()
  const host = normalizeGitHubHost(opts.host)
  let pathName = ''
  if (q) {
    const qualifiers = [q, org ? `org:${org}` : ''].filter(Boolean).join(' ')
    pathName = `/search/repositories?q=${encodeURIComponent(qualifiers)}&per_page=50`
  } else if (org) {
    pathName = `/orgs/${encodeURIComponent(org)}/repos?per_page=50&sort=updated`
  } else {
    pathName = '/user/repos?sort=updated&per_page=50&membership=true'
  }
  const raw = await githubApiRequest<RawGitHubRepo[] | { items?: RawGitHubRepo[] }>(opts, 'GET', pathName)
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : [])
  return list.map(p => mapRepo(p, host)).filter((r): r is GitHubRemoteRepo => Boolean(r))
}

export async function createGitHubIssue(
  opts: GitHubClientOptions,
  repo: string,
  params: { title: string; description: string; labels?: string[] },
): Promise<GitHubCreatedIssue> {
  const desc = params.description.includes(BOT_MARKER)
    ? params.description
    : `${params.description.trim()}\n\n${BOT_MARKER}`
  const created = await githubApiRequest<{ id: number; number: number; title: string; html_url?: string; state?: string }>(
    opts,
    'POST',
    `/repos/${repo}/issues`,
    {
      title: params.title.trim().slice(0, 200),
      body: desc,
      ...(params.labels && params.labels.length > 0 ? { labels: params.labels } : {}),
    },
  )
  return {
    id: created.id,
    number: created.number,
    iid: created.number,
    title: created.title,
    webUrl: created.html_url ?? `${normalizeGitHubHost(opts.host)}/${repo}/issues/${created.number}`,
    state: normalizeGitHubIssueState(created.state),
  }
}

export interface GitHubIssueSummary {
  number: number
  title: string
  body: string
  state: string
  htmlUrl: string
  labels: string[]
  updatedAt?: string
}

export async function listGitHubIssues(
  opts: GitHubClientOptions,
  repo: string,
  params?: { state?: 'open' | 'all' | 'closed'; perPage?: number },
): Promise<GitHubIssueSummary[]> {
  const state = params?.state ?? 'all'
  const perPage = Math.max(1, Math.min(100, Math.floor(params?.perPage ?? 30)))
  const raw = await githubApiRequest<RawGitHubIssue[]>(
    opts,
    'GET',
    `/repos/${repo}/issues?state=${state}&sort=updated&direction=desc&per_page=${perPage}`,
  )
  if (!Array.isArray(raw)) return []
  return raw
    .filter(iss => !iss.pull_request)
    .map((iss) => ({
      number: iss.number,
      title: String(iss.title ?? ''),
      body: String(iss.body ?? ''),
      state: String(iss.state ?? 'open'),
      htmlUrl: iss.html_url ?? `${normalizeGitHubHost(opts.host)}/${repo}/issues/${iss.number}`,
      labels: issueLabelNamesRaw(iss.labels),
      ...(iss.updated_at ? { updatedAt: iss.updated_at } : {}),
    }))
}

export async function commentGitHubIssue(
  opts: GitHubClientOptions,
  repo: string,
  issueNumber: number,
  body: string,
): Promise<GitHubCreatedComment> {
  const marked = body.includes(BOT_MARKER) ? body : `${body.trim()}\n\n${BOT_MARKER}`
  return await githubApiRequest<GitHubCreatedComment>(
    opts,
    'POST',
    `/repos/${repo}/issues/${issueNumber}/comments`,
    { body: marked },
  )
}

export function normalizeGitHubIssueState(state?: string): 'opened' | 'closed' {
  return String(state ?? '').toLowerCase() === 'open' ? 'opened' : 'closed'
}

export function mapGitHubPrStatus(pr: { state?: string; merged_at?: string | null; draft?: boolean }): 'Merged' | 'Closed' | 'Draft' | 'Open' {
  const state = String(pr.state ?? '').toLowerCase()
  if (pr.merged_at || state === 'merged') return 'Merged'
  if (state === 'closed') return 'Closed'
  if (pr.draft) return 'Draft'
  return 'Open'
}

export interface GitHubPolledTrigger {
  kind: GitHubTriggerKind
  repo: string
  issueIid: number
  issueTitle: string
  issueUrl: string
  noteId?: number
  author: string
  authorRole: GitHubAuthorRole
  isPr: boolean
  labels: string[]
  headBranch?: string
  linkedIssueNumbers: number[]
  trackIdHint?: string
  ticketKeyHint?: string
  isSuperAgentManaged?: boolean
  body: string
  createdAt: string
}

export function formatTrackLabel(trackId: string): string {
  return `track:${String(trackId ?? '').trim().toUpperCase()}`
}

export function formatIssueLabel(issueNumber: number): string {
  return `issue:#${Math.floor(Number(issueNumber))}`
}

export function parseTrackIdFromLabels(labels: readonly string[]): string | undefined {
  for (const raw of labels ?? []) {
    const m = /^track:(TRK-\d+)$/i.exec(String(raw ?? '').trim())
    if (m) return m[1].toUpperCase()
  }
  return undefined
}

export function parseLinkedIssuesFromLabels(labels: readonly string[]): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  for (const raw of labels ?? []) {
    const m = /^issue:#?(\d+)$/i.exec(String(raw ?? '').trim())
    if (!m) continue
    const num = Number.parseInt(m[1], 10)
    if (Number.isFinite(num) && num > 0 && !seen.has(num)) {
      seen.add(num)
      out.push(num)
    }
  }
  return out
}

export function parseLinkedIssuesFromText(text: string): number[] {
  const src = String(text ?? '')
  if (!src) return []
  const out: number[] = []
  const seen = new Set<number>()
  const push = (raw: string | undefined) => {
    if (!raw) return
    const num = Number.parseInt(raw, 10)
    if (Number.isFinite(num) && num > 0 && !seen.has(num)) {
      seen.add(num)
      out.push(num)
    }
  }
  const keywordRe = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|refs?|related\s+to|issue)\s*:?\s*#(\d+)\b/gi
  let m: RegExpExecArray | null
  while ((m = keywordRe.exec(src)) !== null) push(m[1])
  const urlRe = /\/issues\/(\d+)\b/gi
  while ((m = urlRe.exec(src)) !== null) push(m[1])
  const repoRefRe = /\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#(\d+)\b/g
  while ((m = repoRefRe.exec(src)) !== null) push(m[1])
  return out
}

export function parseTrackIdFromText(text: string): string | undefined {
  const m = /\b(TRK-\d+)\b/i.exec(String(text ?? ''))
  return m ? m[1].toUpperCase() : undefined
}

export function parseTicketKeyFromText(text: string): string | undefined {
  const src = String(text ?? '')
  const branchMatch = /^sa\/(t-\d+)-/i.exec(src.trim())
  if (branchMatch) return branchMatch[1].toUpperCase()
  const m = /\b(T-\d+)\b/i.exec(src)
  return m ? m[1].toUpperCase() : undefined
}

export function isSuperAgentManagedPr(input: {
  body?: string | null
  labels?: readonly string[]
  headBranch?: string
  prLabel?: string
}): boolean {
  const body = String(input.body ?? '')
  if (
    body.includes(BOT_MARKER)
    || /\bSuperAgent-Track\s*:/i.test(body)
    || /\bLocal\s+Track\s*:/i.test(body)
  ) {
    return true
  }
  const prLabelLower = String(input.prLabel ?? 'superagent').trim().toLowerCase() || 'superagent'
  for (const raw of input.labels ?? []) {
    const lower = String(raw ?? '').trim().toLowerCase()
    if (!lower) continue
    if (lower === prLabelLower || /^track:trk-\d+$/.test(lower)) return true
  }
  if (input.headBranch && /^sa\/t-\d+-/i.test(input.headBranch.trim())) {
    return true
  }
  return false
}

export async function ensureGitHubLabel(
  opts: GitHubClientOptions,
  repo: string,
  name: string,
  color?: string,
  description?: string,
): Promise<boolean> {
  const cleanName = String(name ?? '').trim().slice(0, 50)
  if (!cleanName) return false
  const lower = cleanName.toLowerCase()
  const defaultColor = lower.startsWith('track:')
    ? '1D76DB'
    : (lower.startsWith('issue:#') || lower.startsWith('issue:'))
      ? '5319E7'
      : '0E8A16'
  try {
    await githubApiRequest(
      opts,
      'POST',
      `/repos/${repo}/labels`,
      {
        name: cleanName,
        color: (color ?? defaultColor).replace(/^#/, ''),
        ...(description ? { description: description.slice(0, 100) } : {}),
      },
    )
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/\b422\b/.test(msg) || /already_exists/i.test(msg)) return true
    return false
  }
}

export async function addGitHubIssueLabels(
  opts: GitHubClientOptions,
  repo: string,
  issueOrPrNumber: number,
  labels: readonly string[],
): Promise<boolean> {
  const deduped: string[] = []
  const seen = new Set<string>()
  for (const raw of labels ?? []) {
    const clean = String(raw ?? '').trim().slice(0, 50)
    if (!clean) continue
    const key = clean.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    deduped.push(clean)
  }
  if (deduped.length === 0) return false
  for (const lbl of deduped) {
    await ensureGitHubLabel(opts, repo, lbl)
  }
  await githubApiRequest(
    opts,
    'POST',
    `/repos/${repo}/issues/${issueOrPrNumber}/labels`,
    { labels: deduped },
  )
  return true
}

export interface GitHubPullSummary {
  number: number
  title: string
  status: 'Merged' | 'Closed' | 'Draft' | 'Open'
  url: string
  headBranch?: string
  body?: string
  labels?: string[]
  author?: string
}

/** Fetch one PR's live state for task artifact tags (uses the existing REST helper). */
export async function fetchGitHubPull(
  opts: GitHubClientOptions,
  repo: string,
  number: number,
): Promise<GitHubPullSummary> {
  const raw = await githubApiRequest<{
    number?: number
    title?: string
    html_url?: string
    state?: string
    merged_at?: string | null
    draft?: boolean
    body?: string | null
    head?: { ref?: string }
    labels?: Array<string | { name?: string }>
    user?: { login?: string; type?: string }
  }>(
    opts,
    'GET',
    `/repos/${repo}/pulls/${number}`,
  )
  const headBranch = typeof raw?.head?.ref === 'string' && raw.head.ref.trim() ? raw.head.ref.trim() : undefined
  const body = typeof raw?.body === 'string' ? raw.body : undefined
  const labels = Array.isArray(raw?.labels)
    ? raw.labels
      .map(l => (typeof l === 'string' ? l : (l && typeof l.name === 'string' ? l.name : '')))
      .map(s => s.trim())
      .filter(Boolean)
    : undefined
  const author = typeof raw?.user?.login === 'string' && raw.user.login.trim() ? raw.user.login.trim() : undefined
  return {
    number: Number(raw?.number ?? number),
    title: raw?.title ?? '',
    status: mapGitHubPrStatus(raw ?? {}),
    url: raw?.html_url ?? `${normalizeGitHubHost(opts.host)}/${repo}/pull/${number}`,
    ...(headBranch ? { headBranch } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(labels ? { labels } : {}),
    ...(author ? { author } : {}),
  }
}

interface RawGitHubIssue {
  id?: number
  number: number
  title: string
  body?: string | null
  labels?: Array<string | { name?: string }>
  html_url?: string
  state?: string
  created_at?: string
  updated_at?: string
  user?: { login?: string; type?: string }
  author?: { login?: string; type?: string }
  pull_request?: unknown
}

interface RawGitHubComment {
  id: number
  body?: string | null
  created_at?: string
  user?: { login?: string; type?: string }
}

function isBotUser(user?: { login?: string; type?: string }): boolean {
  if (!user) return false
  if (String(user.type ?? '').toLowerCase() === 'bot') return true
  return String(user.login ?? '').toLowerCase().endsWith('[bot]')
}

function issueLabelNamesRaw(labels: RawGitHubIssue['labels']): string[] {
  if (!Array.isArray(labels)) return []
  const out: string[] = []
  for (const l of labels) {
    if (typeof l === 'string') {
      if (l.trim()) out.push(l.trim())
    } else if (l && typeof l.name === 'string' && l.name.trim()) {
      out.push(l.name.trim())
    }
  }
  return out
}

function issueLabelNames(labels: RawGitHubIssue['labels']): string[] {
  return issueLabelNamesRaw(labels).map(l => l.toLowerCase())
}

function mergeLinkedIssueNumbers(a: readonly number[], b: readonly number[], excludeNumber: number): number[] {
  const out: number[] = []
  const seen = new Set<number>()
  for (const n of [...a, ...b]) {
    if (!Number.isFinite(n) || n <= 0 || n === excludeNumber || seen.has(n)) continue
    seen.add(n)
    out.push(n)
  }
  return out
}

export async function pollGitHubRepo(
  opts: GitHubClientOptions,
  monitor: GitHubRepoMonitor,
  rules: {
    watchIssueCreate: boolean
    watchIssueComment: boolean
    watchPrCreate?: boolean
    requireLabelOrMention: boolean
    globalLabels: string
    prLabel?: string
    username?: string
    autoIntakeNewItems?: boolean
  },
  hasSeenNote: (key: string) => boolean,
): Promise<{
  accepted: GitHubPolledTrigger[]
  linkedPrs: GitHubPolledTrigger[]
  filtered: GitLabPolledFiltered[]
  seenKeysToMark: string[]
  nextCursorIso: string
}> {
  const afterParam = monitor.cursorIso ? `&since=${encodeURIComponent(monitor.cursorIso)}` : ''
  const issues = await githubApiRequest<RawGitHubIssue[]>(
    opts,
    'GET',
    `/repos/${monitor.repo}/issues?state=open&sort=updated&direction=desc&per_page=15${afterParam}`,
  )
  const effectiveLabels = (monitor.labelOverride?.trim() || rules.globalLabels || '')
    .split(',')
    .map(l => l.trim().toLowerCase())
    .filter(Boolean)
  const ownerLower = String(rules.username ?? '').trim().replace(/^@/, '').toLowerCase()
  const mentionToken = ownerLower ? `@${ownerLower}` : ''
  const watchPrCreate = rules.watchPrCreate !== false
  const autoIntakeNewItems = rules.autoIntakeNewItems !== false
  const prLabel = String(rules.prLabel ?? 'superagent').trim() || 'superagent'
  const accepted: GitHubPolledTrigger[] = []
  const linkedPrs: GitHubPolledTrigger[] = []
  const filtered: GitLabPolledFiltered[] = []
  const seenKeysToMark: string[] = []
  const nextCursorIso = new Date().toISOString()

  if (!Array.isArray(issues)) {
    return { accepted, linkedPrs, filtered, seenKeysToMark, nextCursorIso }
  }

  for (const iss of issues) {
    const isPr = Boolean(iss.pull_request)
    if (isPr && !watchPrCreate) continue
    const itemKey = `gh:${monitor.repo}#${iss.number}:${isPr ? 'pr' : 'issue'}`
    const issueUrl = iss.html_url ?? `${normalizeGitHubHost(opts.host)}/${monitor.repo}/${isPr ? 'pull' : 'issues'}/${iss.number}`
    const rawLabels = issueLabelNamesRaw(iss.labels)
    const issueLabels = rawLabels.map(l => l.toLowerCase())
    const hasLabel = effectiveLabels.length > 0 && effectiveLabels.some(l => issueLabels.includes(l))
    const desc = String(iss.body ?? '')
    const hasMentionInDesc = Boolean(mentionToken && desc.toLowerCase().includes(mentionToken))
    const isBotAuthor = isBotUser(iss.user) || isBotUser(iss.author)
    const isBotIssue = desc.includes(BOT_MARKER) || isBotAuthor
    const author = iss.user?.login ?? iss.author?.login ?? 'unknown'
    const authorRole: GitHubAuthorRole = (ownerLower && author.toLowerCase() === ownerLower) ? 'self' : 'external'
    const baseTrackIdHint = parseTrackIdFromLabels(rawLabels) ?? parseTrackIdFromText(`${iss.title}\n${desc}`)
    const baseLinkedIssues = mergeLinkedIssueNumbers(
      parseLinkedIssuesFromLabels(rawLabels),
      parseLinkedIssuesFromText(`${iss.title}\n${desc}`),
      iss.number,
    )

    if (isPr && watchPrCreate && !hasSeenNote(itemKey)) {
      seenKeysToMark.push(itemKey)
      let headBranch: string | undefined
      try {
        const prSummary = await fetchGitHubPull(opts, monitor.repo, iss.number)
        headBranch = prSummary.headBranch
      } catch {
        // Non-fatal: fall back to body/label signals.
      }
      const ticketKeyHint = parseTicketKeyFromText(headBranch ?? '') ?? parseTicketKeyFromText(`${iss.title}\n${desc}`)
      const managed = isSuperAgentManagedPr({
        body: desc,
        labels: rawLabels,
        headBranch,
        prLabel,
      })
      if (managed) {
        linkedPrs.push({
          kind: 'pr_created',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          author,
          authorRole,
          isPr: true,
          labels: rawLabels,
          ...(headBranch ? { headBranch } : {}),
          linkedIssueNumbers: baseLinkedIssues,
          ...(baseTrackIdHint ? { trackIdHint: baseTrackIdHint } : {}),
          ...(ticketKeyHint ? { ticketKeyHint } : {}),
          isSuperAgentManaged: true,
          body: `${iss.title}\n\n${desc}`.trim(),
          createdAt: iss.created_at ?? nextCursorIso,
        })
      } else if (isBotAuthor) {
        filtered.push({ repo: monitor.repo, title: `PR #${iss.number} ${iss.title}`, reason: '忽略机器人创建' })
      } else if (!autoIntakeNewItems && rules.requireLabelOrMention && !hasLabel && !hasMentionInDesc) {
        filtered.push({ repo: monitor.repo, title: `PR #${iss.number} ${iss.title}`, reason: '未命中 label 或 @提及' })
      } else {
        accepted.push({
          kind: 'pr_created',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          author,
          authorRole,
          isPr: true,
          labels: rawLabels,
          ...(headBranch ? { headBranch } : {}),
          linkedIssueNumbers: baseLinkedIssues,
          ...(baseTrackIdHint ? { trackIdHint: baseTrackIdHint } : {}),
          ...(ticketKeyHint ? { ticketKeyHint } : {}),
          isSuperAgentManaged: false,
          body: `${iss.title}\n\n${desc}`.trim(),
          createdAt: iss.created_at ?? nextCursorIso,
        })
      }
    } else if (!isPr && rules.watchIssueCreate && !hasSeenNote(itemKey)) {
      seenKeysToMark.push(itemKey)
      if (isBotIssue) {
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} ${iss.title}`, reason: '忽略 SuperAgent/机器人创建' })
      } else if (!autoIntakeNewItems && rules.requireLabelOrMention && !hasLabel && !hasMentionInDesc) {
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} ${iss.title}`, reason: '未命中 label 或 @提及' })
      } else {
        accepted.push({
          kind: 'issue_created',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          author,
          authorRole,
          isPr: false,
          labels: rawLabels,
          linkedIssueNumbers: baseLinkedIssues,
          ...(baseTrackIdHint ? { trackIdHint: baseTrackIdHint } : {}),
          body: `${iss.title}\n\n${desc}`.trim(),
          createdAt: iss.created_at ?? nextCursorIso,
        })
      }
    }

    if (rules.watchIssueComment) {
      let comments: RawGitHubComment[] = []
      try {
        comments = await githubApiRequest<RawGitHubComment[]>(
          opts,
          'GET',
          `/repos/${monitor.repo}/issues/${iss.number}/comments?per_page=30`,
        )
      } catch {
        continue
      }
      if (!Array.isArray(comments)) continue
      for (const comment of comments) {
        const noteKey = `gh:${monitor.repo}#${iss.number}:note-${comment.id}`
        if (hasSeenNote(noteKey)) continue
        seenKeysToMark.push(noteKey)
        const body = String(comment.body ?? '')
        const kindLabel = isPr ? 'PR' : 'Issue'
        if (body.includes(BOT_MARKER) || isBotUser(comment.user)) {
          filtered.push({ repo: monitor.repo, title: `${kindLabel} #${iss.number} 评论 #${comment.id}`, reason: '忽略自身回声/机器人评论' })
          continue
        }
        const mentioned = Boolean(mentionToken && body.toLowerCase().includes(mentionToken))
        if (rules.requireLabelOrMention && !hasLabel && !mentioned) {
          filtered.push({ repo: monitor.repo, title: `${kindLabel} #${iss.number} 评论 #${comment.id}`, reason: '未命中 label 或 @提及' })
          continue
        }
        const commentAuthor = comment.user?.login ?? 'unknown'
        const commentAuthorRole: GitHubAuthorRole = (ownerLower && commentAuthor.toLowerCase() === ownerLower) ? 'self' : 'external'
        const commentTrackHint = parseTrackIdFromText(body) ?? baseTrackIdHint
        const commentLinkedIssues = mergeLinkedIssueNumbers(baseLinkedIssues, parseLinkedIssuesFromText(body), iss.number)
        accepted.push({
          kind: isPr ? 'pr_comment' : 'issue_comment',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          noteId: comment.id,
          author: commentAuthor,
          authorRole: commentAuthorRole,
          isPr,
          labels: rawLabels,
          linkedIssueNumbers: commentLinkedIssues,
          ...(commentTrackHint ? { trackIdHint: commentTrackHint } : {}),
          body,
          createdAt: comment.created_at ?? nextCursorIso,
        })
      }
    }
  }

  return { accepted, linkedPrs, filtered, seenKeysToMark, nextCursorIso }
}
