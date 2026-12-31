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
import type { GitLabPolledFiltered, GitLabPolledTrigger } from './gitlab.ts'
import type { GitHubRepoMonitor } from './types.ts'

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

export interface GitHubPullSummary {
  number: number
  title: string
  status: 'Merged' | 'Closed' | 'Draft' | 'Open'
  url: string
}

/** Fetch one PR's live state for task artifact tags (uses the existing REST helper). */
export async function fetchGitHubPull(
  opts: GitHubClientOptions,
  repo: string,
  number: number,
): Promise<GitHubPullSummary> {
  const raw = await githubApiRequest<{ number?: number; title?: string; html_url?: string; state?: string; merged_at?: string | null; draft?: boolean }>(
    opts,
    'GET',
    `/repos/${repo}/pulls/${number}`,
  )
  return {
    number: Number(raw?.number ?? number),
    title: raw?.title ?? '',
    status: mapGitHubPrStatus(raw ?? {}),
    url: raw?.html_url ?? `${normalizeGitHubHost(opts.host)}/${repo}/pull/${number}`,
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

function issueLabelNames(labels: RawGitHubIssue['labels']): string[] {
  if (!Array.isArray(labels)) return []
  const out: string[] = []
  for (const l of labels) {
    if (typeof l === 'string') out.push(l.toLowerCase())
    else if (l && typeof l.name === 'string') out.push(l.name.toLowerCase())
  }
  return out
}

export async function pollGitHubRepo(
  opts: GitHubClientOptions,
  monitor: GitHubRepoMonitor,
  rules: {
    watchIssueCreate: boolean
    watchIssueComment: boolean
    requireLabelOrMention: boolean
    globalLabels: string
    username?: string
  },
  hasSeenNote: (key: string) => boolean,
): Promise<{
  accepted: GitLabPolledTrigger[]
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
  const mentionToken = rules.username ? `@${rules.username.toLowerCase()}` : ''
  const accepted: GitLabPolledTrigger[] = []
  const filtered: GitLabPolledFiltered[] = []
  const seenKeysToMark: string[] = []
  const nextCursorIso = new Date().toISOString()

  if (!Array.isArray(issues)) {
    return { accepted, filtered, seenKeysToMark, nextCursorIso }
  }

  for (const iss of issues) {
    // The /issues endpoint also lists pull requests; only real issues are polled.
    if (iss.pull_request) continue
    const issueKey = `gh:${monitor.repo}#${iss.number}:issue`
    const issueUrl = iss.html_url ?? `${normalizeGitHubHost(opts.host)}/${monitor.repo}/issues/${iss.number}`
    const issueLabels = issueLabelNames(iss.labels)
    const hasLabel = effectiveLabels.length > 0 && effectiveLabels.some(l => issueLabels.includes(l))
    const desc = String(iss.body ?? '')
    const hasMentionInDesc = Boolean(mentionToken && desc.toLowerCase().includes(mentionToken))
    const isBotIssue = desc.includes(BOT_MARKER) || isBotUser(iss.user) || isBotUser(iss.author)
    const author = iss.user?.login ?? iss.author?.login ?? 'unknown'

    if (rules.watchIssueCreate && !hasSeenNote(issueKey)) {
      seenKeysToMark.push(issueKey)
      if (isBotIssue) {
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} ${iss.title}`, reason: '忽略 SuperAgent/机器人创建' })
      } else if (rules.requireLabelOrMention && !hasLabel && !hasMentionInDesc) {
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} ${iss.title}`, reason: '未命中 label 或 @提及' })
      } else {
        accepted.push({
          kind: 'issue_created',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          author,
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
        if (body.includes(BOT_MARKER) || isBotUser(comment.user)) {
          filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} 评论 #${comment.id}`, reason: '忽略自身回声/机器人评论' })
          continue
        }
        const mentioned = Boolean(mentionToken && body.toLowerCase().includes(mentionToken))
        if (rules.requireLabelOrMention && !hasLabel && !mentioned) {
          filtered.push({ repo: monitor.repo, title: `Issue #${iss.number} 评论 #${comment.id}`, reason: '未命中 label 或 @提及' })
          continue
        }
        accepted.push({
          kind: 'issue_comment',
          repo: monitor.repo,
          issueIid: iss.number,
          issueTitle: iss.title,
          issueUrl,
          noteId: comment.id,
          author: comment.user?.login ?? 'unknown',
          body,
          createdAt: comment.created_at ?? nextCursorIso,
        })
      }
    }
  }

  return { accepted, filtered, seenKeysToMark, nextCursorIso }
}
