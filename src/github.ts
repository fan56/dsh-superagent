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
import type { GitHubAuthorRole, GitHubRepoMonitor, GitHubTriggerKind, TrustAuthorRole } from './types.ts'
import {
  STATUS_CARD_MARKER,
  deterministicRequestId,
  evaluateTrust,
  parseAskMarker,
  parseMessageMarker,
  parseTicketAnchorFromBranch,
  parseTicketIdFromBody,
} from './tickets.ts'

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

type GitHubRawResponse = { status: number; statusMessage: string; headers: http.IncomingHttpHeaders; data: string }

const githubRateLimitCooldown = new Map<string, number>()

/** Test hook: clear provider-level rate-limit cooldowns. */
export function resetGitHubRateLimitCooldown(): void {
  githubRateLimitCooldown.clear()
}

function headerValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

function parseGitHubRetryDelayMs(headers: http.IncomingHttpHeaders, now = Date.now()): number {
  const clamp = (ms: number) => Math.max(0, Math.min(60_000, Math.floor(ms)))
  const retryAfter = headerValue(headers['retry-after']).trim()
  if (retryAfter !== '') {
    const secs = Number(retryAfter)
    if (Number.isFinite(secs)) return clamp(secs * 1000)
    const at = Date.parse(retryAfter)
    if (Number.isFinite(at)) return clamp(at - now)
  }
  const reset = Number(headerValue(headers['x-ratelimit-reset']).trim())
  if (Number.isFinite(reset) && reset > 0) return clamp(reset * 1000 - now)
  return 60_000
}

function isGitHubRateLimitResponse(status: number, headers: http.IncomingHttpHeaders, body: string): boolean {
  if (status === 429) return true
  if (status !== 403) return false
  if (headerValue(headers['retry-after']).trim() !== '') return true
  if (headerValue(headers['x-ratelimit-remaining']).trim() === '0') return true
  return /rate limit/i.test(body)
}

async function waitForRateLimitCooldown(cooldown: Map<string, number>, key: string): Promise<void> {
  for (let guard = 0; guard < 4; guard++) {
    const wait = (cooldown.get(key) ?? 0) - Date.now()
    if (wait <= 0) return
    await new Promise(resolve => setTimeout(resolve, Math.min(60_000, wait)))
  }
}

export async function githubApiRequest<T>(
  opts: GitHubClientOptions,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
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

  const doRequest = (): Promise<GitHubRawResponse> => new Promise<GitHubRawResponse>((resolve, reject) => {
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
        resolve({ status: res.statusCode ?? 0, statusMessage: res.statusMessage ?? '', headers: res.headers, data })
      })
    })
    req.on('timeout', () => { req.destroy(new Error(`GitHub API timed out after ${Math.round(timeoutMs / 1000)}s`)) })
    req.on('error', (err) => { reject(new Error(redactSecret(err.message, opts.token))) })
    if (payload !== undefined) req.write(payload)
    req.end()
  })

  const maxAttempts = method === 'GET' ? 3 : 1
  let lastError: Error | undefined
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await waitForRateLimitCooldown(githubRateLimitCooldown, apiBase)
    const res = await doRequest()
    if (res.status >= 200 && res.status < 300) {
      try {
        return (res.data.trim() ? JSON.parse(res.data) : {}) as T
      } catch (err) {
        throw new Error(`Invalid JSON from GitHub API: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    let message = res.data.trim().slice(0, 220)
    try {
      const parsed = JSON.parse(res.data) as { message?: string }
      if (typeof parsed.message === 'string' && parsed.message.trim()) message = parsed.message.slice(0, 220)
    } catch { /* raw body */ }
    const safe = redactSecret(message, opts.token)
    const error = new Error(`GitHub API HTTP ${res.status}: ${safe || res.statusMessage || 'error'}`)
    if (!isGitHubRateLimitResponse(res.status, res.headers, res.data)) throw error
    const delayMs = parseGitHubRetryDelayMs(res.headers)
    githubRateLimitCooldown.set(apiBase, Math.max(githubRateLimitCooldown.get(apiBase) ?? 0, Date.now() + delayMs))
    lastError = error
    if (attempt < maxAttempts - 1) continue
  }
  throw lastError ?? new Error('GitHub API request failed')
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
  /** Trust classification from the two-condition whitelist (author account + label/subscription). */
  authorRoleLabel?: TrustAuthorRole
  trustedHumanInstruction?: boolean
  allowedAccount?: boolean
  isPr: boolean
  labels: string[]
  headBranch?: string
  linkedIssueNumbers: number[]
  /** Deterministic Request id derived from native coordinates. */
  requestId?: string
  ticketKeyHint?: string
  /** Retained for type compatibility only; label-derived routing hints are no longer produced. */
  trackIdHint?: string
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
  // A `superagent` label is a static marker also applied by humans to external PRs,
  // so it never proves ownership. Ownership comes from the hidden ticket marker,
  // the bot body marker, or the `sa/t-<n>-...` branch anchor only.
  const body = String(input.body ?? '')
  if (body.includes(BOT_MARKER) || parseTicketIdFromBody(body) !== undefined) return true
  if (input.headBranch && parseTicketAnchorFromBranch(input.headBranch) !== undefined) return true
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
  const defaultColor = '0E8A16'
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
  headSha?: string
  headRepo?: string
  mergeCommitSha?: string
  baseRef?: string
  body?: string
  labels?: string[]
  author?: string
  draft?: boolean
  mergeable?: boolean
  state?: string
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
    mergeable?: boolean | null
    body?: string | null
    merge_commit_sha?: string | null
    base?: { ref?: string }
    head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null }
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
  const headRepo = typeof raw?.head?.repo?.full_name === 'string' ? raw.head.repo.full_name : undefined
  const headSha = typeof raw?.head?.sha === 'string' ? raw.head.sha : undefined
  const mergeCommitSha = typeof raw?.merge_commit_sha === 'string' && raw.merge_commit_sha.trim() ? raw.merge_commit_sha.trim() : undefined
  const baseRef = typeof raw?.base?.ref === 'string' && raw.base.ref.trim() ? raw.base.ref.trim() : undefined
  return {
    number: Number(raw?.number ?? number),
    title: raw?.title ?? '',
    status: mapGitHubPrStatus(raw ?? {}),
    url: raw?.html_url ?? `${normalizeGitHubHost(opts.host)}/${repo}/pull/${number}`,
    ...(headBranch ? { headBranch } : {}),
    ...(headSha ? { headSha } : {}),
    ...(headRepo ? { headRepo } : {}),
    ...(mergeCommitSha ? { mergeCommitSha } : {}),
    ...(baseRef ? { baseRef } : {}),
    ...(body !== undefined ? { body } : {}),
    ...(labels ? { labels } : {}),
    ...(author ? { author } : {}),
    ...(raw?.draft !== undefined ? { draft: raw.draft === true } : {}),
    ...(typeof raw?.mergeable === 'boolean' ? { mergeable: raw.mergeable } : {}),
    ...(typeof raw?.state === 'string' ? { state: raw.state } : {}),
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

/** Fetch every page of issue/PR comments (per_page=100, bounded; stops on short/duplicate pages). */
async function listAllGitHubIssueCommentsRaw(
  opts: GitHubClientOptions,
  repo: string,
  number: number,
): Promise<RawGitHubComment[]> {
  const out: RawGitHubComment[] = []
  const seen = new Set<number>()
  const maxPages = 100
  for (let page = 1; page <= maxPages; page++) {
    const raw = await githubApiRequest<RawGitHubComment[]>(
      opts,
      'GET',
      `/repos/${repo}/issues/${number}/comments?per_page=100&page=${page}`,
    )
    if (!Array.isArray(raw) || raw.length === 0) break
    let added = 0
    for (const comment of raw) {
      const id = Number(comment.id)
      if (!Number.isFinite(id) || seen.has(id)) continue
      seen.add(id)
      out.push(comment)
      added++
    }
    if (raw.length < 100 || added === 0) break
  }
  return out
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
    trustedLabels?: string
    prLabel?: string
    username?: string
    autoIntakeNewItems?: boolean
    allowedAccounts?: readonly string[] | string
    isThreadSubscribed?: (repo: string, number: number, kind: 'issue' | 'pr') => boolean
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
  const trustedLabelsList = String(rules.trustedLabels ?? '')
    .split(',')
    .map(l => l.trim().toLowerCase())
    .filter(Boolean)
  const matchLabels = [...new Set([...effectiveLabels, ...trustedLabelsList])]
  const ownerLower = String(rules.username ?? '').trim().replace(/^@/, '').toLowerCase()
  const mentionToken = ownerLower ? `@${ownerLower}` : ''
  const watchPrCreate = rules.watchPrCreate !== false
  const autoIntakeNewItems = rules.autoIntakeNewItems === true
  const trustBase = {
    selfLogin: ownerLower || undefined,
    allowedAccounts: rules.allowedAccounts ?? [],
    allowedLabels: matchLabels,
  }
  const trustFor = (author: string, labels: readonly string[], number: number, kind: 'issue' | 'pr') => evaluateTrust({
    ...trustBase,
    author,
    labels,
    threadSubscribed: rules.isThreadSubscribed?.(monitor.repo, number, kind) === true,
  })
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
    const hasLabel = matchLabels.length > 0 && matchLabels.some(l => issueLabels.includes(l))
    const desc = String(iss.body ?? '')
    const hasMentionInDesc = Boolean(mentionToken && desc.toLowerCase().includes(mentionToken))
    const author = iss.user?.login ?? iss.author?.login ?? 'unknown'
    const authorRole: GitHubAuthorRole = (ownerLower && author.toLowerCase() === ownerLower) ? 'self' : 'external'
    const trust = trustFor(author, issueLabels, iss.number, isPr ? 'pr' : 'issue')
    const isSelfAuthor = trust.authorRole === 'self_user'
    const bodyHasTicketMarker = parseTicketIdFromBody(desc) !== undefined
    const bodyHasOwnBotMarker = desc.includes(BOT_MARKER)
    // Label-derived routing hints must never influence ownership or routing.
    const baseLinkedIssues = mergeLinkedIssueNumbers([], parseLinkedIssuesFromText(`${iss.title}\n${desc}`), iss.number)

    if (isPr && watchPrCreate && !hasSeenNote(itemKey)) {
      let headBranch: string | undefined
      try {
        const prSummary = await fetchGitHubPull(opts, monitor.repo, iss.number)
        headBranch = prSummary.headBranch
      } catch {
        // Non-fatal: body/branch may still be present on list payloads.
      }
      const ticketKeyHint = parseTicketAnchorFromBranch(headBranch ?? '') ?? undefined
      const managed = isSuperAgentManagedPr({ body: desc, headBranch })
      if (managed && (bodyHasTicketMarker || bodyHasOwnBotMarker || ticketKeyHint)) {
        seenKeysToMark.push(itemKey)
        linkedPrs.push({
          kind: 'pr_created',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          author,
          authorRole,
          authorRoleLabel: trust.authorRole,
          trustedHumanInstruction: trust.trustedHumanInstruction,
          allowedAccount: trust.allowedAccount,
          isPr: true,
          labels: rawLabels,
          ...(headBranch ? { headBranch } : {}),
          linkedIssueNumbers: baseLinkedIssues,
          ...(ticketKeyHint ? { ticketKeyHint } : {}),
          requestId: deterministicRequestId({ provider: 'github', kind: 'pr', host: opts.host, repo: monitor.repo, number: iss.number }),
          isSuperAgentManaged: true,
          body: `${iss.title}\n\n${desc}`.trim(),
          createdAt: iss.created_at ?? nextCursorIso,
        })
      } else if (isBotUser(iss.user) && !trust.allowedAccount) {
        seenKeysToMark.push(itemKey)
        filtered.push({ repo: monitor.repo, title: `PR #${iss.number} ${iss.title}`, reason: '忽略机器人创建' })
      } else if (!autoIntakeNewItems && rules.requireLabelOrMention && !isSelfAuthor && !hasLabel && !hasMentionInDesc) {
        // Do NOT mark itemKey seen when filtered only by label/@ rule so later rule/label changes can re-intake it.
        filtered.push({ repo: monitor.repo, title: `PR #${iss.number} ${iss.title}`, reason: '未命中 label 或 @提及' })
      } else {
        seenKeysToMark.push(itemKey)
        accepted.push({
          kind: 'pr_created',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          author,
          authorRole,
          authorRoleLabel: trust.authorRole,
          trustedHumanInstruction: trust.trustedHumanInstruction,
          allowedAccount: trust.allowedAccount,
          isPr: true,
          labels: rawLabels,
          ...(headBranch ? { headBranch } : {}),
          linkedIssueNumbers: baseLinkedIssues,
          ...(ticketKeyHint ? { ticketKeyHint } : {}),
          requestId: deterministicRequestId({ provider: 'github', kind: 'pr', host: opts.host, repo: monitor.repo, number: iss.number }),
          isSuperAgentManaged: false,
          body: `${iss.title}\n\n${desc}`.trim(),
          createdAt: iss.created_at ?? nextCursorIso,
        })
      }
    } else if (!isPr && rules.watchIssueCreate && !hasSeenNote(itemKey)) {
      if (bodyHasOwnBotMarker || bodyHasTicketMarker) {
        // Ticket-marked or bot-marked issues are already accounted for locally: never create a new Ticket.
        seenKeysToMark.push(itemKey)
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} ${iss.title}`, reason: '已带 Ticket/Bot marker，跳过建单' })
      } else if (isBotUser(iss.user) && !trust.allowedAccount) {
        seenKeysToMark.push(itemKey)
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} ${iss.title}`, reason: '忽略机器人创建' })
      } else if (!autoIntakeNewItems && rules.requireLabelOrMention && !isSelfAuthor && !hasLabel && !hasMentionInDesc) {
        // Do NOT mark itemKey seen when filtered only by label/@ rule so later rule/label changes can re-intake it.
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} ${iss.title}`, reason: '未命中 label 或 @提及' })
      } else {
        seenKeysToMark.push(itemKey)
        accepted.push({
          kind: 'issue_created',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          author,
          authorRole,
          authorRoleLabel: trust.authorRole,
          trustedHumanInstruction: trust.trustedHumanInstruction,
          allowedAccount: trust.allowedAccount,
          isPr: false,
          labels: rawLabels,
          linkedIssueNumbers: baseLinkedIssues,
          requestId: deterministicRequestId({ provider: 'github', kind: 'issue', host: opts.host, repo: monitor.repo, number: iss.number }),
          body: `${iss.title}\n\n${desc}`.trim(),
          createdAt: iss.created_at ?? nextCursorIso,
        })
      }
    }

    if (rules.watchIssueComment) {
      let comments: RawGitHubComment[] = []
      try {
        comments = await listAllGitHubIssueCommentsRaw(opts, monitor.repo, iss.number)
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
        // Plugin outbound comments always carry one of our markers; ignore only marked echoes,
        // never all comments written by the authenticated account (a human may share it).
        if (body.includes(BOT_MARKER) || parseMessageMarker(body) || parseAskMarker(body) || body.includes(STATUS_CARD_MARKER)) {
          filtered.push({ repo: monitor.repo, title: `${kindLabel} #${iss.number} 评论 #${comment.id}`, reason: '忽略自身回声（marker）' })
          continue
        }
        const commentAuthor = comment.user?.login ?? 'unknown'
        const commentAuthorRole: GitHubAuthorRole = (ownerLower && commentAuthor.toLowerCase() === ownerLower) ? 'self' : 'external'
        const isSubscribed = rules.isThreadSubscribed?.(monitor.repo, iss.number, isPr ? 'pr' : 'issue') === true
        const commentTrust = trustFor(commentAuthor, issueLabels, iss.number, isPr ? 'pr' : 'issue')
        const mentioned = Boolean(mentionToken && body.toLowerCase().includes(mentionToken))
        if (rules.requireLabelOrMention && commentTrust.authorRole !== 'self_user' && !isSubscribed && !hasLabel && !mentioned) {
          filtered.push({ repo: monitor.repo, title: `${kindLabel} #${iss.number} 评论 #${comment.id}`, reason: '未命中 label 或 @提及' })
          continue
        }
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
          authorRoleLabel: commentTrust.authorRole,
          trustedHumanInstruction: commentTrust.trustedHumanInstruction,
          allowedAccount: commentTrust.allowedAccount,
          isPr,
          labels: rawLabels,
          linkedIssueNumbers: commentLinkedIssues,
          requestId: deterministicRequestId({ provider: 'github', kind: 'comment', host: opts.host, commentId: comment.id }),
          body,
          createdAt: comment.created_at ?? nextCursorIso,
        })
      }
    }
  }

  return { accepted, linkedPrs, filtered, seenKeysToMark, nextCursorIso }
}


export interface GitHubCommentRecord { id: number; body: string; author?: string }

export async function listGitHubIssueComments(
  opts: GitHubClientOptions,
  repo: string,
  number: number,
): Promise<GitHubCommentRecord[]> {
  const raw = await listAllGitHubIssueCommentsRaw(opts, repo, number)
  return raw.map(c => ({ id: Number(c.id), body: String(c.body ?? ''), ...(c.user?.login ? { author: c.user.login } : {}) }))
}

export async function createGitHubCommentRaw(
  opts: GitHubClientOptions,
  repo: string,
  number: number,
  body: string,
): Promise<{ id: number; body: string }> {
  const raw = await githubApiRequest<{ id: number; body?: string }>(opts, 'POST', `/repos/${repo}/issues/${number}/comments`, { body })
  return { id: Number(raw.id), body: String(raw.body ?? body) }
}

export async function updateGitHubIssueComment(
  opts: GitHubClientOptions,
  repo: string,
  commentId: number | string,
  body: string,
): Promise<boolean> {
  await githubApiRequest(opts, 'PATCH', `/repos/${repo}/issues/comments/${encodeURIComponent(String(commentId))}`, { body })
  return true
}

export async function closeGitHubIssue(opts: GitHubClientOptions, repo: string, number: number): Promise<void> {
  await githubApiRequest(opts, 'PATCH', `/repos/${repo}/issues/${number}`, { state: 'closed' })
}

export async function mergeGitHubPull(
  opts: GitHubClientOptions,
  repo: string,
  number: number,
  params: { sha?: string; method?: 'merge' | 'squash' | 'rebase' } = {},
): Promise<{ merged: boolean; message?: string }> {
  const raw = await githubApiRequest<{ merged?: boolean; message?: string }>(
    opts,
    'PUT',
    `/repos/${repo}/pulls/${number}/merge`,
    { merge_method: params.method ?? 'squash', ...(params.sha ? { sha: params.sha } : {}) },
  )
  return { merged: raw?.merged !== false, ...(raw?.message ? { message: raw.message } : {}) }
}

/** Aggregates GitHub check-runs for a commit into a tri-state CI status. */
export async function fetchGitHubCheckState(
  opts: GitHubClientOptions,
  repo: string,
  ref: string,
): Promise<'success' | 'failure' | 'pending' | 'unknown'> {
  const raw = await githubApiRequest<{ total_count?: number; check_runs?: Array<{ status?: string; conclusion?: string | null }> }>(
    opts,
    'GET',
    `/repos/${repo}/commits/${encodeURIComponent(ref)}/check-runs?per_page=100`,
  )
  const runs = Array.isArray(raw?.check_runs) ? raw.check_runs : []
  if (runs.length === 0) return 'unknown'
  if (runs.some(r => ['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure'].includes(String(r.conclusion ?? '')))) return 'failure'
  if (runs.some(r => String(r.status ?? '') !== 'completed')) return 'pending'
  // Only a clean all-`success` run counts as green. skipped/neutral carry no
  // verification signal; do not report 'success' for them.
  if (runs.every(r => String(r.conclusion ?? '') === 'success')) return 'success'
  if (runs.every(r => ['success', 'neutral', 'skipped'].includes(String(r.conclusion ?? '')))) return 'unknown'
  return 'pending'
}

export async function listOpenGitHubPulls(
  opts: GitHubClientOptions,
  repo: string,
): Promise<GitHubPullSummary[]> {
  const raw = await githubApiRequest<Array<{
    number?: number; title?: string; html_url?: string; state?: string; draft?: boolean; mergeable?: boolean | null
    body?: string | null; head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null }
    user?: { login?: string }
  }>>(opts, 'GET', `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=30`)
  if (!Array.isArray(raw)) return []
  return raw.map((pr) => {
    const n = Number(pr.number ?? 0)
    return {
      number: n,
      title: pr.title ?? '',
      status: mapGitHubPrStatus(pr),
      url: pr.html_url ?? `${normalizeGitHubHost(opts.host)}/${repo}/pull/${n}`,
      ...(pr.head?.ref ? { headBranch: pr.head.ref } : {}),
      ...(pr.head?.sha ? { headSha: pr.head.sha } : {}),
      ...(pr.head?.repo?.full_name ? { headRepo: pr.head.repo.full_name } : {}),
      ...(typeof pr.body === 'string' ? { body: pr.body } : {}),
      ...(pr.user?.login ? { author: pr.user.login } : {}),
      ...(pr.draft !== undefined ? { draft: pr.draft === true } : {}),
      ...(typeof pr.mergeable === 'boolean' ? { mergeable: pr.mergeable } : {}),
      ...(pr.state ? { state: pr.state } : {}),
    }
  }).filter(pr => pr.number > 0)
}

export async function githubRefExists(opts: GitHubClientOptions, repo: string, ref: string): Promise<boolean> {
  try {
    await githubApiRequest(opts, 'GET', `/repos/${repo}/git/ref/${ref.replace(/^\/+/, '')}`)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/HTTP 404/.test(msg)) return false
    throw err
  }
}

export async function createGitHubRelease(
  opts: GitHubClientOptions,
  repo: string,
  params: { tag: string; name?: string; body?: string; targetCommitish?: string },
): Promise<{ id?: number; url?: string }> {
  const raw = await githubApiRequest<{ id?: number; html_url?: string }>(opts, 'POST', `/repos/${repo}/releases`, {
    tag_name: params.tag,
    name: params.name ?? params.tag,
    body: params.body ?? '',
    ...(params.targetCommitish ? { target_commitish: params.targetCommitish } : {}),
  })
  return { ...(raw?.id ? { id: raw.id } : {}), ...(raw?.html_url ? { url: raw.html_url } : {}) }
}
