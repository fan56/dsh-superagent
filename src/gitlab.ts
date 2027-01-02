/**
 * Optional self-hosted GitLab integration (REST API v4 + `glab` CLI detection/install).
 *
 * - Supports any company GitLab host (http/https, custom port).
 * - Stores Personal/Project Access Tokens separately at `<stateDir>/gitlab-token.secret`
 *   with `0600` permissions; UI only receives a masked hint.
 * - TLS opt-out (`allowInsecureTls`) is scoped strictly per HTTPS request and never
 *   mutates process-wide `NODE_TLS_REJECT_UNAUTHORIZED`.
 * - Outbound Issues and comments carry `BOT_MARKER` so the poller suppresses self-echoes.
 */

import { execFile, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import { homedir } from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expandHome } from './config.ts'
import type {
  GitLabAuthMode,
  GitLabDeliverableMr,
  GitLabRepoMonitor,
  GlabStatus,
  TrustAuthorRole,
} from './types.ts'
import {
  STATUS_CARD_MARKER,
  deterministicRequestId,
  evaluateTrust,
  parseAskMarker,
  parseMessageMarker,
  parseTicketIdFromBody,
} from './tickets.ts'

const execFileAsync = promisify(execFile)

export const BOT_MARKER = '<!-- superagent:bot -->'
const TOKEN_FILE_NAME = 'gitlab-token.secret'

const EXTRA_BIN_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', path.join(homedir(), '.local', 'bin')]

function augmentedPath(): string {
  const parts = new Set((process.env.PATH ?? '').split(':').filter(Boolean))
  for (const d of EXTRA_BIN_DIRS) parts.add(d)
  return [...parts].join(':')
}

export interface GitLabClientOptions {
  host: string
  authMode: GitLabAuthMode
  token?: string
  allowInsecureTls?: boolean
  timeoutMs?: number
}

export interface GitLabConnectionResult {
  ok: boolean
  host: string
  username?: string
  name?: string
  error?: string
}

export interface GitLabCreatedIssue {
  iid: number
  title: string
  webUrl: string
}

export interface GitLabCreatedNote {
  id: number
  body: string
}

export interface GitLabPolledTrigger {
  kind: 'issue_created' | 'issue_comment'
  repo: string
  issueIid: number
  issueTitle: string
  issueUrl: string
  noteId?: number
  author: string
  body: string
  createdAt: string
  labels?: string[]
  authorRoleLabel?: TrustAuthorRole
  trustedHumanInstruction?: boolean
  allowedAccount?: boolean
  requestId?: string
  headBranch?: string
  linkedIssueNumbers?: number[]
}

export interface GitLabPolledFiltered {
  repo: string
  title: string
  reason: string
}

export interface GitLabRemoteProject {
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

export interface LocalRepoDirCandidate {
  localPath: string
  name: string
  isGit: boolean
  host?: string
  repo?: string
  branch?: string
}

function expandHomePath(p: string): string {
  const s = String(p ?? '').trim()
  if (!s) return ''
  return expandHome(s)
}

function isDirSafe(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

async function inspectLocalGitDir(dirPath: string): Promise<LocalRepoDirCandidate> {
  const name = path.basename(dirPath) || dirPath
  const isGit = existsSync(path.join(dirPath, '.git'))
  if (!isGit) return { localPath: dirPath, name, isGit: false }
  let host: string | undefined
  let repo: string | undefined
  let branch: string | undefined
  try {
    const { stdout: remote } = await execFileAsync('git', ['-C', dirPath, 'remote', 'get-url', 'origin'], { timeout: 3_500 })
    const parsed = parseGitLabRemoteUrl(remote)
    if (parsed) {
      host = parsed.host
      repo = parsed.repo
    }
  } catch { /* no origin remote */ }
  try {
    const { stdout: b } = await execFileAsync('git', ['-C', dirPath, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3_500 })
    const trimmed = b.trim()
    if (trimmed && trimmed !== 'HEAD') branch = trimmed
  } catch { /* detached or empty repo */ }
  return {
    localPath: dirPath,
    name,
    isGit: true,
    ...(host ? { host } : {}),
    ...(repo ? { repo } : {}),
    ...(branch ? { branch } : {}),
  }
}

export async function scanLocalGitDirs(params: {
  roots: readonly string[]
  explicitDirs?: readonly string[]
  query?: string
  hostFilter?: string
  limit?: number
}): Promise<LocalRepoDirCandidate[]> {
  const limit = Math.max(1, Math.min(120, params.limit ?? 80))
  const filterHost = params.hostFilter ? hostOnly(normalizeGitLabHost(params.hostFilter)).toLowerCase() : ''
  const rawQuery = String(params.query ?? '').trim()
  const isPathQuery = rawQuery.startsWith('/') || rawQuery.startsWith('~')
  const lq = rawQuery.toLowerCase()
  const seen = new Set<string>()
  const rawPaths: string[] = []

  const addPath = (p: string) => {
    const resolved = path.resolve(expandHomePath(p))
    if (seen.has(resolved) || !isDirSafe(resolved)) return
    seen.add(resolved)
    rawPaths.push(resolved)
  }

  // Live path-prefix completion when user types `/` or `~/...`
  if (isPathQuery) {
    const expanded = expandHomePath(rawQuery)
    const trailingSlash = rawQuery.endsWith('/')
    const parentDir = trailingSlash ? expanded : path.dirname(expanded)
    const prefix = trailingSlash ? '' : path.basename(expanded).toLowerCase()
    if (existsSync(expanded) && isDirSafe(expanded) && trailingSlash) {
      // List children of the typed directory
      try {
        for (const ent of readdirSync(parentDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue
          addPath(path.join(parentDir, ent.name))
          if (rawPaths.length >= 120) break
        }
      } catch { /* ignore unreadable dir */ }
      if (existsSync(path.join(expanded, '.git'))) addPath(expanded)
    } else if (existsSync(expanded) && isDirSafe(expanded) && !existsSync(path.join(expanded, '.git'))) {
      // Existing non-git container directory (e.g. `~/vcc-repo` without trailing slash):
      // immediately surface its depth-1 subdirectories for one-click Select All + batch add.
      try {
        for (const ent of readdirSync(expanded, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue
          addPath(path.join(expanded, ent.name))
          if (rawPaths.length >= 120) break
        }
      } catch { /* ignore unreadable dir */ }
      if (rawPaths.length === 0) addPath(expanded)
    } else if (existsSync(parentDir) && isDirSafe(parentDir)) {
      if (existsSync(expanded) && isDirSafe(expanded)) addPath(expanded)
      try {
        for (const ent of readdirSync(parentDir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue
          if (prefix && !ent.name.toLowerCase().includes(prefix)) continue
          addPath(path.join(parentDir, ent.name))
          if (rawPaths.length >= 120) break
        }
      } catch { /* ignore unreadable dir */ }
    }
  } else {
    for (const d of params.explicitDirs ?? []) {
      if (d) addPath(d)
    }
    for (const root of params.roots) {
      if (rawPaths.length >= 120) break
      const expRoot = expandHomePath(root)
      if (!expRoot || !isDirSafe(expRoot)) continue
      try {
        for (const ent of readdirSync(expRoot, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name.startsWith('.') || ent.name === 'node_modules') continue
          addPath(path.join(expRoot, ent.name))
          if (rawPaths.length >= 120) break
        }
      } catch { /* ignore unreadable root */ }
    }
  }

  const inspected: LocalRepoDirCandidate[] = []
  for (const p of rawPaths) {
    inspected.push(await inspectLocalGitDir(p))
  }

  const filtered = (!isPathQuery && lq)
    ? inspected.filter(item =>
      item.localPath.toLowerCase().includes(lq)
      || item.name.toLowerCase().includes(lq)
      || (item.repo ?? '').toLowerCase().includes(lq)
      || (item.host ?? '').toLowerCase().includes(lq),
    )
    : inspected

  const score = (item: LocalRepoDirCandidate): number => {
    const hostMatch = Boolean(
      filterHost
      && item.host
      && (item.host.toLowerCase() === filterHost || item.host.toLowerCase().includes(filterHost)),
    )
    if (hostMatch) return 0
    if (item.isGit && item.repo) return 1
    if (item.isGit) return 2
    return 3
  }

  filtered.sort((a, b) => {
    const sa = score(a)
    const sb = score(b)
    if (sa !== sb) return sa - sb
    return a.localPath.localeCompare(b.localPath)
  })
  return filtered.slice(0, limit)
}

export function tokenFilePath(stateDir: string): string {
  return path.join(stateDir, TOKEN_FILE_NAME)
}

export function readGitLabToken(stateDir: string): string {
  const fp = tokenFilePath(stateDir)
  if (!existsSync(fp)) return ''
  try {
    return readFileSync(fp, 'utf8').trim()
  } catch {
    return ''
  }
}

export function writeGitLabToken(stateDir: string, token: string): void {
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

export function maskToken(token: string): string {
  const t = String(token ?? '').trim()
  if (!t) return ''
  if (t.length <= 8) return `${t.slice(0, 2)}***`
  return `${t.slice(0, 6)}...${t.slice(-4)}`
}

export function normalizeGitLabHost(raw: string): string {
  let s = String(raw ?? '').trim().replace(/\/+$/, '')
  if (!s) return ''
  if (!/^https?:\/\//i.test(s)) s = `https://${s}`
  try {
    const u = new URL(s)
    return `${u.protocol}//${u.host}`
  } catch {
    return ''
  }
}

function hostOnly(normalizedHost: string): string {
  try {
    return new URL(normalizedHost).host
  } catch {
    return normalizedHost.replace(/^https?:\/\//i, '').replace(/\/.*$/, '')
  }
}

export function parseGitLabRemoteUrl(remoteUrl: string): { host: string; repo: string } | undefined {
  const s = String(remoteUrl ?? '').trim()
  if (!s) return undefined

  // SSH SCP-like: git@gitlab.corp.internal:group/subgroup/repo.git
  const scp = /^[^@]+@([^:]+):(.+?)(?:\.git)?\/?$/i.exec(s)
  if (scp && !s.includes('://')) {
    return {
      host: scp[1].toLowerCase(),
      repo: scp[2].replace(/^\/+/, '').replace(/\.git$/i, ''),
    }
  }

  try {
    const u = new URL(s)
    const repo = u.pathname.replace(/^\/+/, '').replace(/\/+$/, '').replace(/\.git$/i, '')
    if (!u.hostname || !repo.includes('/')) return undefined
    return {
      host: u.host.toLowerCase(),
      repo,
    }
  } catch {
    return undefined
  }
}

/** Extract a lowercase host[:port] key from a remote URL or bare hostname. */
export function hostKeyOfHost(raw: string | undefined): string {
  const s = String(raw ?? '').trim()
  if (!s) return ''
  if (!s.includes('://') && /^[^@\s]+@[^:\s]+:/.test(s)) {
    const parsed = parseGitLabRemoteUrl(s)
    if (parsed?.host) return parsed.host.toLowerCase()
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`
  try {
    return new URL(withScheme).host.toLowerCase()
  } catch {
    return ''
  }
}

export type RemoteHostClass = 'gitlab' | 'github' | 'other' | 'unknown'

/** Classify a remote host against the configured GitHub/GitLab hosts. */
export function classifyRemoteHost(
  rawHost: string | undefined,
  hosts: { gitlabHost?: string; githubHost?: string },
): RemoteHostClass {
  const h = hostKeyOfHost(rawHost)
  if (!h) return 'unknown'
  const ghKey = hostKeyOfHost(hosts.githubHost || 'https://github.com') || 'github.com'
  const glKey = hostKeyOfHost(hosts.gitlabHost)
  const isGh = h === 'github.com' || (h === ghKey && h !== glKey)
  const isGl = (Boolean(glKey) && h === glKey) || (h === 'gitlab.com' && h !== ghKey)
  if (isGh) return 'github'
  if (isGl) return 'gitlab'
  return 'other'
}

/** Whether a local scan candidate can belong to the given source provider. */
export function isLocalCandidateForProvider(
  candidate: { isGit?: boolean; repo?: string; host?: string },
  provider: 'github' | 'gitlab',
  hosts: { gitlabHost?: string; githubHost?: string },
): boolean {
  if (!candidate?.isGit || !candidate.repo) return false
  const cls = classifyRemoteHost(candidate.host, hosts)
  if (cls === 'unknown') return true
  return cls === provider
}

/** Read the origin remote host of a local git working tree, if any. */
export async function readLocalOriginHost(localPath: string | undefined): Promise<string | undefined> {
  const dir = String(localPath ?? '').trim()
  if (!dir || !existsSync(dir)) return undefined
  try {
    const { stdout: remote } = await execFileAsync('git', ['-C', dir, 'remote', 'get-url', 'origin'], { timeout: 3_000 })
    const parsed = parseGitLabRemoteUrl(remote)
    return parsed?.host ? parsed.host.toLowerCase() : undefined
  } catch {
    return undefined
  }
}

export async function discoverLocalGitLabRepos(
  candidates: readonly { cwd: string; label?: string }[],
  hostFilter?: string,
): Promise<Array<{ host: string; repo: string; localPath: string; branch: string }>> {
  const filterHost = hostFilter ? hostOnly(normalizeGitLabHost(hostFilter)).toLowerCase() : ''
  const seen = new Set<string>()
  const out: Array<{ host: string; repo: string; localPath: string; branch: string }> = []
  for (const c of candidates) {
    if (!c.cwd || !existsSync(c.cwd)) continue
    try {
      const { stdout: remote } = await execFileAsync('git', ['-C', c.cwd, 'remote', 'get-url', 'origin'], { timeout: 5_000 })
      const parsed = parseGitLabRemoteUrl(remote)
      if (!parsed) continue
      if (filterHost && parsed.host !== filterHost && !parsed.host.includes(filterHost)) continue
      const key = `${parsed.host}/${parsed.repo}`.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      let branch = 'main'
      try {
        const { stdout: b } = await execFileAsync('git', ['-C', c.cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5_000 })
        if (b.trim() && b.trim() !== 'HEAD') branch = b.trim()
      } catch { /* default main */ }
      out.push({ host: parsed.host, repo: parsed.repo, localPath: c.cwd, branch })
    } catch {
      // Not a git repo or no origin remote.
    }
  }
  return out
}

export function matchGitLabReposFuzzy<T extends { repo: string; aliases?: readonly string[] }>(text: string, repos: readonly T[]): T[] {
  const lq = String(text ?? '').toLowerCase()
  if (!lq.trim() || repos.length === 0) return []

  const docFreq = new Map<string, number>()
  const repoTokens = repos.map((r) => {
    const parts = r.repo.toLowerCase().split('/')
    const leaf = parts[parts.length - 1] ?? ''
    const leafSegs = leaf.split(/[_-]+/).filter(w => w.length >= 2)
    const aliases = (r.aliases ?? []).map(a => a.trim().toLowerCase()).filter(a => a.length >= 2)
    const tokenSet = new Set<string>([...leafSegs, ...aliases])
    for (const tok of tokenSet) {
      docFreq.set(tok, (docFreq.get(tok) ?? 0) + 1)
    }
    return { repo: r, full: r.repo.toLowerCase(), leaf, tokenSet }
  })

  const noiseThreshold = repos.length >= 4 ? Math.max(3, Math.ceil(repos.length * 0.25)) : Number.POSITIVE_INFINITY
  const scored: Array<{ repo: T; score: number }> = []
  for (const item of repoTokens) {
    let score = 0
    if (item.full.length >= 2 && lq.includes(item.full)) {
      score += 100
    } else if (item.leaf.length >= 3 && lq.includes(item.leaf)) {
      score += 80
    }
    for (const tok of item.tokenSet) {
      if ((docFreq.get(tok) ?? 0) >= noiseThreshold) continue
      if (lq.includes(tok)) {
        score += 30
      }
    }
    if (score > 0) scored.push({ repo: item.repo, score })
  }

  if (scored.length === 0) return []
  scored.sort((a, b) => b.score - a.score)
  const topScore = scored[0].score
  const filtered = topScore >= 80 ? scored.filter(s => s.score >= 60) : scored
  return filtered.map(s => s.repo)
}

async function resolveGlabBinary(): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('which', ['glab'], {
      env: { ...process.env, PATH: augmentedPath() },
      timeout: 5_000,
    })
    const found = stdout.trim().split('\n')[0]
    if (found && existsSync(found)) return found
  } catch { /* check fallback dirs */ }
  for (const dir of EXTRA_BIN_DIRS) {
    const candidate = path.join(dir, 'glab')
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

async function resolveBrewBinary(): Promise<string | undefined> {
  for (const p of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    if (existsSync(p)) return p
  }
  try {
    const { stdout } = await execFileAsync('which', ['brew'], {
      env: { ...process.env, PATH: augmentedPath() },
      timeout: 5_000,
    })
    const found = stdout.trim().split('\n')[0]
    if (found && existsSync(found)) return found
  } catch { /* unavailable */ }
  return undefined
}

export async function detectGlab(host?: string): Promise<GlabStatus> {
  const bin = await resolveGlabBinary()
  if (!bin) return { installed: false }
  let version = ''
  try {
    const { stdout, stderr } = await execFileAsync(bin, ['--version'], {
      env: { ...process.env, PATH: augmentedPath() },
      timeout: 8_000,
    })
    version = (stdout || stderr).trim().split('\n')[0] ?? ''
  } catch {
    version = 'unknown'
  }
  const status: GlabStatus = { installed: true, path: bin, version }
  const normalized = host ? normalizeGitLabHost(host) : ''
  if (normalized) {
    const h = hostOnly(normalized)
    status.authHost = h
    try {
      const { stdout, stderr } = await execFileAsync(bin, ['auth', 'status', '--hostname', h], {
        env: { ...process.env, PATH: augmentedPath() },
        timeout: 10_000,
      })
      status.authenticated = true
      status.authMessage = (stdout || stderr).trim().split('\n')[0] ?? 'ok'
    } catch (err) {
      status.authenticated = false
      status.authMessage = (err instanceof Error ? err.message : String(err)).split('\n')[0]?.slice(0, 160)
    }
  }
  return status
}

export async function installGlab(opts?: {
  syncLogin?: boolean
  host?: string
  token?: string
}): Promise<{ ok: boolean; status: GlabStatus; log: string; error?: string }> {
  const existing = await resolveGlabBinary()
  let log = ''
  if (existing) {
    log = `glab already installed at ${existing}`
  } else {
    const brew = await resolveBrewBinary()
    if (!brew) {
      return {
        ok: false,
        status: { installed: false },
        log: '',
        error: 'Homebrew not found on this machine. Install Homebrew or place `glab` in ~/.local/bin/glab.',
      }
    }
    try {
      const { stdout, stderr } = await execFileAsync(brew, ['install', 'glab'], {
        env: { ...process.env, PATH: augmentedPath(), HOMEBREW_NO_AUTO_UPDATE: '1' },
        timeout: 180_000,
        maxBuffer: 4 * 1024 * 1024,
      })
      log = `${stdout}\n${stderr}`.trim().slice(-2000)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        ok: false,
        status: await detectGlab(opts?.host),
        log: msg.slice(-1500),
        error: `brew install glab failed: ${msg.split('\n')[0]?.slice(0, 180)}`,
      }
    }
  }

  const bin = await resolveGlabBinary()
  if (opts?.syncLogin && bin && opts.host && opts.token) {
    const normalized = normalizeGitLabHost(opts.host)
    if (normalized) {
      const h = hostOnly(normalized)
      await new Promise<void>((resolve, reject) => {
        const child = spawn(bin, ['auth', 'login', '--hostname', h, '--stdin'], {
          env: { ...process.env, PATH: augmentedPath() },
          stdio: ['pipe', 'pipe', 'pipe'],
        })
        let stderr = ''
        child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8') })
        child.on('error', reject)
        child.on('close', (code) => {
          if (code === 0) resolve()
          else reject(new Error(stderr.trim() || `glab auth login exited ${code}`))
        })
        child.stdin.write(`${opts.token}\n`)
        child.stdin.end()
      }).then(() => {
        log = `${log}\nglab auth login configured for ${h}`.trim()
      }).catch((err) => {
        log = `${log}\nglab auth login warning: ${err instanceof Error ? err.message : String(err)}`.trim()
      })
    }
  }

  const status = await detectGlab(opts?.host)
  return { ok: status.installed, status, log }
}

function redactSecret(text: string, token?: string): string {
  if (!token) return text
  return text.split(token).join('***')
}

type GitLabRawResponse = { status: number; statusMessage: string; headers: http.IncomingHttpHeaders; data: string }

const gitlabRateLimitCooldown = new Map<string, number>()

/** Test hook: clear provider-level rate-limit cooldowns. */
export function resetGitLabRateLimitCooldown(): void {
  gitlabRateLimitCooldown.clear()
}

function gitlabHeaderValue(value: string | string[] | undefined): string {
  if (Array.isArray(value)) return value[0] ?? ''
  return value ?? ''
}

function parseGitLabRetryDelayMs(headers: http.IncomingHttpHeaders, now = Date.now()): number {
  const clamp = (ms: number) => Math.max(0, Math.min(60_000, Math.floor(ms)))
  const retryAfter = gitlabHeaderValue(headers['retry-after']).trim()
  if (retryAfter !== '') {
    const secs = Number(retryAfter)
    if (Number.isFinite(secs)) return clamp(secs * 1000)
    const at = Date.parse(retryAfter)
    if (Number.isFinite(at)) return clamp(at - now)
  }
  const reset = Number(gitlabHeaderValue(headers['ratelimit-reset']).trim())
  if (Number.isFinite(reset) && reset > 0) return clamp(reset * 1000 - now)
  return 60_000
}

function isGitLabRateLimitResponse(status: number, headers: http.IncomingHttpHeaders, body: string): boolean {
  if (status === 429) return true
  if (status !== 403) return false
  if (gitlabHeaderValue(headers['retry-after']).trim() !== '') return true
  if (gitlabHeaderValue(headers['ratelimit-remaining']).trim() === '0') return true
  return /rate limit/i.test(body)
}

async function waitForGitLabRateLimitCooldown(key: string): Promise<void> {
  for (let guard = 0; guard < 4; guard++) {
    const wait = (gitlabRateLimitCooldown.get(key) ?? 0) - Date.now()
    if (wait <= 0) return
    await new Promise(resolve => setTimeout(resolve, Math.min(60_000, wait)))
  }
}

export async function gitlabApiRequest<T>(
  opts: GitLabClientOptions,
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  apiPath: string,
  body?: unknown,
): Promise<T> {
  const normalized = normalizeGitLabHost(opts.host)
  if (!normalized) throw new Error('GitLab Host is not configured')
  const timeoutMs = opts.timeoutMs ?? 15_000

  if (opts.authMode === 'glab') {
    await waitForGitLabRateLimitCooldown(normalized)
    const bin = await resolveGlabBinary()
    if (!bin) throw new Error('glab CLI is not installed')
    const h = hostOnly(normalized)
    const args = ['api', '--hostname', h, '--method', method, apiPath]
    const payload = body !== undefined ? JSON.stringify(body) : undefined
    if (payload !== undefined) args.push('--input', '-', '-H', 'Content-Type: application/json')
    return await new Promise<T>((resolve, reject) => {
      const child = spawn(bin, args, {
        env: { ...process.env, PATH: augmentedPath() },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const timer = setTimeout(() => { child.kill('SIGTERM'); reject(new Error('glab api timed out')) }, timeoutMs)
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8') })
      child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8') })
      child.on('error', (err) => { clearTimeout(timer); reject(err) })
      child.on('close', (code) => {
        clearTimeout(timer)
        if (code !== 0) {
          const text = stderr.trim() || stdout.trim()
          if (/HTTP 429\b|rate limit exceeded|too many requests/i.test(text)) {
            gitlabRateLimitCooldown.set(normalized, Math.max(gitlabRateLimitCooldown.get(normalized) ?? 0, Date.now() + 60_000))
          }
          reject(new Error(`glab api failed (${code}): ${redactSecret(text, opts.token).slice(0, 200)}`))
          return
        }
        try {
          resolve((stdout.trim() ? JSON.parse(stdout) : {}) as T)
        } catch (err) {
          reject(new Error(`Invalid JSON from glab api: ${err instanceof Error ? err.message : String(err)}`))
        }
      })
      if (payload !== undefined) child.stdin.write(payload)
      child.stdin.end()
    })
  }

  const url = new URL(`/api/v4/${apiPath.replace(/^\/+/, '')}`, normalized)
  const payload = body !== undefined ? JSON.stringify(body) : undefined
  const headers: Record<string, string> = {
    Accept: 'application/json',
    'User-Agent': 'dsh-superagent/0.2',
  }
  if (opts.token) headers['PRIVATE-TOKEN'] = opts.token
  if (payload !== undefined) {
    headers['Content-Type'] = 'application/json'
    headers['Content-Length'] = String(Buffer.byteLength(payload, 'utf8'))
  }

  const isHttps = url.protocol === 'https:'
  const transport = isHttps ? https : http

  const doRequest = (): Promise<GitLabRawResponse> => new Promise<GitLabRawResponse>((resolve, reject) => {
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
    req.on('timeout', () => { req.destroy(new Error(`GitLab API timed out after ${Math.round(timeoutMs / 1000)}s`)) })
    req.on('error', (err) => { reject(new Error(redactSecret(err.message, opts.token))) })
    if (payload !== undefined) req.write(payload)
    req.end()
  })

  const maxAttempts = method === 'GET' ? 3 : 1
  let lastError: Error | undefined
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await waitForGitLabRateLimitCooldown(normalized)
    const res = await doRequest()
    if (res.status >= 200 && res.status < 300) {
      try {
        return (res.data.trim() ? JSON.parse(res.data) : {}) as T
      } catch (err) {
        throw new Error(`Invalid JSON from GitLab API: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    const safe = redactSecret(res.data.trim().slice(0, 220), opts.token)
    const error = new Error(`GitLab API HTTP ${res.status}: ${safe || res.statusMessage || 'error'}`)
    if (!isGitLabRateLimitResponse(res.status, res.headers, res.data)) throw error
    const delayMs = parseGitLabRetryDelayMs(res.headers)
    gitlabRateLimitCooldown.set(normalized, Math.max(gitlabRateLimitCooldown.get(normalized) ?? 0, Date.now() + delayMs))
    lastError = error
    if (attempt < maxAttempts - 1) continue
  }
  throw lastError ?? new Error('GitLab API request failed')
}

interface RawGitLabProject {
  id: number
  path_with_namespace?: string
  name?: string
  description?: string | null
  default_branch?: string | null
  ssh_url_to_repo?: string
  http_url_to_repo?: string
  web_url?: string
}

export async function searchGitLabProjects(
  opts: GitLabClientOptions,
  query: string,
): Promise<GitLabRemoteProject[]> {
  const q = String(query ?? '').trim()
  const filter = q
    ? `&search=${encodeURIComponent(q)}`
    : '&membership=true'
  const list = await gitlabApiRequest<RawGitLabProject[]>(
    opts,
    'GET',
    `projects?simple=true&order_by=last_activity_at&per_page=50${filter}`,
  )
  if (!Array.isArray(list)) return []
  return list
    .filter(p => typeof p?.path_with_namespace === 'string' && p.path_with_namespace.length > 0)
    .map(p => ({
      id: p.id,
      repo: p.path_with_namespace!,
      name: p.name || p.path_with_namespace!.split('/').pop() || p.path_with_namespace!,
      description: p.description ?? '',
      defaultBranch: p.default_branch || 'main',
      sshUrl: p.ssh_url_to_repo ?? '',
      httpUrl: p.http_url_to_repo ?? '',
      webUrl: p.web_url ?? `${normalizeGitLabHost(opts.host)}/${p.path_with_namespace}`,
    }))
}

export async function cloneGitLabRepo(
  opts: GitLabClientOptions,
  params: { repo: string; targetDir: string; cloneUrl?: string },
): Promise<{ ok: boolean; localPath: string; skipped?: boolean; branch?: string; error?: string }> {
  const targetDir = path.resolve(expandHomePath(params.targetDir))
  if (existsSync(path.join(targetDir, '.git'))) {
    let branch = 'main'
    try {
      const { stdout } = await execFileAsync('git', ['-C', targetDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5_000 })
      if (stdout.trim() && stdout.trim() !== 'HEAD') branch = stdout.trim()
    } catch { /* default main */ }
    return { ok: true, localPath: targetDir, skipped: true, branch }
  }
  const normalized = normalizeGitLabHost(opts.host)
  const url = params.cloneUrl?.trim() || (normalized ? `${normalized}/${params.repo}.git` : '')
  if (!url) return { ok: false, localPath: targetDir, error: 'GitLab Host 未配置且未提供 clone URL' }
  try {
    mkdirSync(path.dirname(targetDir), { recursive: true })
    await execFileAsync('git', ['clone', url, targetDir], {
      env: { ...process.env, PATH: augmentedPath(), GIT_TERMINAL_PROMPT: '0' },
      timeout: 120_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    let branch = 'main'
    try {
      const { stdout } = await execFileAsync('git', ['-C', targetDir, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 5_000 })
      if (stdout.trim() && stdout.trim() !== 'HEAD') branch = stdout.trim()
    } catch { /* default main */ }
    return { ok: true, localPath: targetDir, branch }
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err)
    return { ok: false, localPath: targetDir, error: redactSecret(raw, opts.token).slice(0, 300) }
  }
}

export async function testGitLabConnection(opts: GitLabClientOptions): Promise<GitLabConnectionResult> {
  const host = normalizeGitLabHost(opts.host)
  if (!host) return { ok: false, host: opts.host, error: '请先填写 GitLab 地址' }
  try {
    const user = await gitlabApiRequest<{ username?: string; name?: string }>(opts, 'GET', 'user')
    return { ok: true, host, username: user.username, name: user.name }
  } catch (err) {
    return { ok: false, host, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function createGitLabIssue(
  opts: GitLabClientOptions,
  repo: string,
  params: { title: string; description: string; labels?: string[] },
): Promise<GitLabCreatedIssue> {
  const enc = encodeURIComponent(repo)
  const desc = params.description.includes(BOT_MARKER)
    ? params.description
    : `${params.description.trim()}\n\n${BOT_MARKER}`
  const created = await gitlabApiRequest<{ iid: number; title: string; web_url?: string }>(
    opts,
    'POST',
    `projects/${enc}/issues`,
    {
      title: params.title.trim().slice(0, 200),
      description: desc,
      ...(params.labels && params.labels.length > 0 ? { labels: params.labels.join(',') } : {}),
    },
  )
  return {
    iid: created.iid,
    title: created.title,
    webUrl: created.web_url ?? `${normalizeGitLabHost(opts.host)}/${repo}/-/issues/${created.iid}`,
  }
}

export async function listGitLabIssues(
  opts: GitLabClientOptions,
  repo: string,
  params?: { state?: 'open' | 'all' | 'closed'; perPage?: number },
): Promise<Array<{
  iid: number
  title: string
  description: string
  state: string
  webUrl: string
  labels: string[]
  updatedAt?: string
}>> {
  const state = params?.state === 'open' ? 'opened' : (params?.state ?? 'all')
  const perPage = Math.max(1, Math.min(100, Math.floor(params?.perPage ?? 30)))
  const enc = encodeURIComponent(repo)
  const list = await gitlabApiRequest<RawGitLabIssue[]>(
    opts,
    'GET',
    `projects/${enc}/issues?state=${state}&order_by=updated_at&sort=desc&per_page=${perPage}`,
  )
  if (!Array.isArray(list)) return []
  return list.map(iss => ({
    iid: iss.iid,
    title: String(iss.title ?? ''),
    description: String(iss.description ?? ''),
    state: String(iss.state ?? 'opened'),
    webUrl: iss.web_url ?? `${normalizeGitLabHost(opts.host)}/${repo}/-/issues/${iss.iid}`,
    labels: Array.isArray(iss.labels) ? iss.labels : [],
    ...(iss.updated_at ? { updatedAt: iss.updated_at } : {}),
  }))
}

export async function commentGitLabIssue(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
  body: string,
): Promise<GitLabCreatedNote> {
  const enc = encodeURIComponent(repo)
  const marked = body.includes(BOT_MARKER) ? body : `${body.trim()}\n\n${BOT_MARKER}`
  return await gitlabApiRequest<GitLabCreatedNote>(
    opts,
    'POST',
    `projects/${enc}/issues/${iid}/notes`,
    { body: marked },
  )
}

export function mapGitLabMrStatus(mr: { state?: string; draft?: boolean }): GitLabDeliverableMr['status'] {
  const state = String(mr?.state ?? '').toLowerCase()
  if (state === 'merged') return 'Merged'
  if (state === 'closed') return 'Closed'
  if (mr?.draft) return 'Draft'
  return 'Open'
}

export async function fetchMergeRequest(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
): Promise<GitLabDeliverableMr | undefined> {
  const enc = encodeURIComponent(repo)
  const raw = await gitlabApiRequest<{ iid?: number; title?: string; state?: string; draft?: boolean; web_url?: string }>(
    opts,
    'GET',
    `projects/${enc}/merge_requests/${iid}`,
  )
  const num = Number(raw?.iid ?? iid)
  if (!Number.isFinite(num) || num <= 0) return undefined
  return {
    iid: `!${num}`,
    title: raw?.title ?? '',
    status: mapGitLabMrStatus(raw ?? {}),
    commits: 0,
    url: raw?.web_url ?? `${normalizeGitLabHost(opts.host)}/${repo}/-/merge_requests/${num}`,
  }
}

export async function fetchIssueRelatedMrs(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
): Promise<GitLabDeliverableMr[]> {
  const enc = encodeURIComponent(repo)
  const list = await gitlabApiRequest<Array<{ iid: number; title: string; state: string; draft?: boolean; web_url?: string }>>(
    opts,
    'GET',
    `projects/${enc}/issues/${iid}/related_merge_requests`,
  )
  if (!Array.isArray(list)) return []
  return list.map(mr => ({
    iid: `!${mr.iid}`,
    title: mr.title,
    status: mapGitLabMrStatus(mr),
    commits: 0,
    url: mr.web_url,
  }))
}

interface RawGitLabIssue {
  iid: number
  title: string
  description?: string
  state?: string
  labels?: string[]
  web_url?: string
  created_at?: string
  updated_at?: string
  author?: { username?: string; bot?: boolean }
}

interface RawGitLabNote {
  id: number
  body?: string
  system?: boolean
  created_at?: string
  author?: { username?: string; bot?: boolean }
}

/** Fetch every page of issue notes (per_page=100, bounded; stops on short/duplicate pages). */
async function listAllGitLabIssueNotesRaw(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
): Promise<RawGitLabNote[]> {
  const enc = encodeURIComponent(repo)
  const out: RawGitLabNote[] = []
  const seen = new Set<number>()
  const maxPages = 100
  for (let page = 1; page <= maxPages; page++) {
    const raw = await gitlabApiRequest<RawGitLabNote[]>(
      opts,
      'GET',
      `projects/${enc}/issues/${iid}/notes?sort=asc&per_page=100&page=${page}`,
    )
    if (!Array.isArray(raw) || raw.length === 0) break
    let added = 0
    for (const note of raw) {
      const id = Number(note.id)
      if (!Number.isFinite(id) || seen.has(id)) continue
      seen.add(id)
      out.push(note)
      added++
    }
    if (raw.length < 100 || added === 0) break
  }
  return out
}

export async function pollGitLabRepo(
  opts: GitLabClientOptions,
  monitor: GitLabRepoMonitor,
  rules: {
    watchIssueCreate: boolean
    watchIssueComment: boolean
    requireLabelOrMention: boolean
    globalLabels: string
    trustedLabels?: string
    username?: string
    allowedAccounts?: readonly string[] | string
    isThreadSubscribed?: (repo: string, number: number, kind: 'issue') => boolean
  },
  hasSeenNote: (key: string) => boolean,
): Promise<{
  accepted: GitLabPolledTrigger[]
  filtered: GitLabPolledFiltered[]
  seenKeysToMark: string[]
  nextCursorIso: string
}> {
  const enc = encodeURIComponent(monitor.repo)
  const afterParam = monitor.cursorIso ? `&updated_after=${encodeURIComponent(monitor.cursorIso)}` : ''
  const issues = await gitlabApiRequest<RawGitLabIssue[]>(
    opts,
    'GET',
    `projects/${enc}/issues?state=opened&order_by=updated_at&sort=desc&per_page=15${afterParam}`,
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
  const trustBase = {
    selfLogin: ownerLower || undefined,
    allowedAccounts: rules.allowedAccounts ?? [],
    allowedLabels: matchLabels,
  }
  const accepted: GitLabPolledTrigger[] = []
  const filtered: GitLabPolledFiltered[] = []
  const seenKeysToMark: string[] = []
  const nextCursorIso = new Date().toISOString()

  if (!Array.isArray(issues)) {
    return { accepted, filtered, seenKeysToMark, nextCursorIso }
  }

  for (const iss of issues) {
    const issueKey = `gl:${monitor.repo}#${iss.iid}:issue`
    const issueUrl = iss.web_url ?? `${normalizeGitLabHost(opts.host)}/${monitor.repo}/-/issues/${iss.iid}`
    const rawLabels = (iss.labels ?? []).map(l => String(l ?? '').trim()).filter(Boolean)
    const issueLabels = rawLabels.map(l => l.toLowerCase())
    const hasLabel = matchLabels.length > 0 && matchLabels.some(l => issueLabels.includes(l))
    const desc = String(iss.description ?? '')
    const hasMentionInDesc = Boolean(mentionToken && desc.toLowerCase().includes(mentionToken))
    const authorName = iss.author?.username ?? 'unknown'
    const isSubscribed = rules.isThreadSubscribed?.(monitor.repo, iss.iid, 'issue') === true
    const trustFor = (author: string) => evaluateTrust({
      ...trustBase,
      author,
      labels: issueLabels,
      threadSubscribed: isSubscribed,
    })
    const trust = trustFor(authorName)
    const isSelfAuthor = trust.authorRole === 'self_user'
    const bodyHasTicketMarker = parseTicketIdFromBody(desc) !== undefined
    const bodyHasOwnBotMarker = desc.includes(BOT_MARKER)

    if (rules.watchIssueCreate && !hasSeenNote(issueKey)) {
      if (bodyHasOwnBotMarker || bodyHasTicketMarker) {
        // Already tracked locally: never create a second Ticket from our own issue.
        seenKeysToMark.push(issueKey)
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.iid} ${iss.title}`, reason: '已带本地 Ticket marker，跳过建单' })
      } else if (iss.author?.bot && !trust.allowedAccount) {
        seenKeysToMark.push(issueKey)
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.iid} ${iss.title}`, reason: '忽略机器人创建' })
      } else if (rules.requireLabelOrMention && !isSelfAuthor && !hasLabel && !hasMentionInDesc) {
        // Do NOT mark issueKey seen when filtered only by label/@ rule so later rule/label changes can re-intake it.
        filtered.push({ repo: monitor.repo, title: `Issue #${iss.iid} ${iss.title}`, reason: '未命中 label 或 @提及' })
      } else {
        seenKeysToMark.push(issueKey)
        accepted.push({
          kind: 'issue_created',
          repo: monitor.repo,
          issueIid: iss.iid,
          issueTitle: iss.title,
          issueUrl,
          author: authorName,
          labels: rawLabels,
          authorRoleLabel: trust.authorRole,
          trustedHumanInstruction: trust.trustedHumanInstruction,
          allowedAccount: trust.allowedAccount,
          requestId: deterministicRequestId({ provider: 'gitlab', kind: 'issue', host: opts.host, repo: monitor.repo, number: iss.iid }),
          body: `${iss.title}\n\n${desc}`.trim(),
          createdAt: iss.created_at ?? nextCursorIso,
        })
      }
    }

    if (rules.watchIssueComment) {
      let notes: RawGitLabNote[] = []
      try {
        notes = await listAllGitLabIssueNotesRaw(opts, monitor.repo, iss.iid)
      } catch {
        continue
      }
      if (!Array.isArray(notes)) continue
      for (const note of notes) {
        if (note.system) continue
        const noteKey = `gl:${monitor.repo}#${iss.iid}:note-${note.id}`
        if (hasSeenNote(noteKey)) continue
        seenKeysToMark.push(noteKey)
        const body = String(note.body ?? '')
        if (body.includes(BOT_MARKER) || parseMessageMarker(body) || parseAskMarker(body) || body.includes(STATUS_CARD_MARKER)) {
          filtered.push({ repo: monitor.repo, title: `Issue #${iss.iid} 评论 #${note.id}`, reason: '忽略自身回声（marker）' })
          continue
        }
        const commentAuthor = note.author?.username ?? 'unknown'
        const commentTrust = trustFor(commentAuthor)
        const mentioned = Boolean(mentionToken && body.toLowerCase().includes(mentionToken))
        if (rules.requireLabelOrMention && commentTrust.authorRole !== 'self_user' && !isSubscribed && !hasLabel && !mentioned) {
          filtered.push({ repo: monitor.repo, title: `Issue #${iss.iid} 评论 #${note.id}`, reason: '未命中 label 或 @提及' })
          continue
        }
        accepted.push({
          kind: 'issue_comment',
          repo: monitor.repo,
          issueIid: iss.iid,
          issueTitle: iss.title,
          issueUrl,
          noteId: note.id,
          author: commentAuthor,
          labels: rawLabels,
          authorRoleLabel: commentTrust.authorRole,
          trustedHumanInstruction: commentTrust.trustedHumanInstruction,
          allowedAccount: commentTrust.allowedAccount,
          requestId: deterministicRequestId({ provider: 'gitlab', kind: 'comment', host: opts.host, commentId: note.id }),
          body,
          createdAt: note.created_at ?? nextCursorIso,
        })
      }
    }
  }

  return { accepted, filtered, seenKeysToMark, nextCursorIso }
}


export interface GitLabNoteRecord { id: number; body: string; author?: string }

export async function listGitLabIssueNotes(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
): Promise<GitLabNoteRecord[]> {
  const raw = await listAllGitLabIssueNotesRaw(opts, repo, iid)
  return raw.map(n => ({ id: Number(n.id), body: String(n.body ?? ''), ...(n.author?.username ? { author: n.author.username } : {}) }))
}

export async function createGitLabIssueNoteRaw(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
  body: string,
): Promise<{ id: number; body: string }> {
  const enc = encodeURIComponent(repo)
  const raw = await gitlabApiRequest<{ id: number; body?: string }>(opts, 'POST', `projects/${enc}/issues/${iid}/notes`, { body })
  return { id: Number(raw.id), body: String(raw.body ?? body) }
}

export async function updateGitLabIssueNote(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
  noteId: number | string,
  body: string,
): Promise<boolean> {
  const enc = encodeURIComponent(repo)
  await gitlabApiRequest(opts, 'PUT', `projects/${enc}/issues/${iid}/notes/${encodeURIComponent(String(noteId))}`, { body })
  return true
}

export async function closeGitLabIssue(opts: GitLabClientOptions, repo: string, iid: number): Promise<void> {
  const enc = encodeURIComponent(repo)
  await gitlabApiRequest(opts, 'PUT', `projects/${enc}/issues/${iid}`, { state_event: 'close' })
}

export async function mergeGitLabMr(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
  params: { sha?: string } = {},
): Promise<{ merged: boolean; message?: string }> {
  const enc = encodeURIComponent(repo)
  const raw = await gitlabApiRequest<{ state?: string; message?: string }>(
    opts, 'PUT', `projects/${enc}/merge_requests/${iid}/merge`,
    { ...(params.sha ? { sha: params.sha } : {}), should_remove_source_branch: false },
  )
  return { merged: String(raw?.state ?? 'merged') === 'merged', ...(raw?.message ? { message: raw.message } : {}) }
}

export interface GitLabMergeRequestSnapshot {
  number: number
  title: string
  url: string
  branch: string
  sha?: string
  mergeCommitSha?: string
  author?: string
  body?: string
  state: 'open' | 'merged' | 'closed'
  draft?: boolean
  mergeable?: boolean
  sourceRepo?: string
}

export async function fetchGitLabMergeRequestSnapshot(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
): Promise<GitLabMergeRequestSnapshot> {
  const enc = encodeURIComponent(repo)
  const raw = await gitlabApiRequest<{
    iid?: number; title?: string; web_url?: string; source_branch?: string; sha?: string; state?: string
    merge_commit_sha?: string | null
    description?: string | null; draft?: boolean; work_in_progress?: boolean; has_conflicts?: boolean
    author?: { username?: string }; source_project?: { path_with_namespace?: string }
  }>(opts, 'GET', `projects/${enc}/merge_requests/${iid}`)
  const stateRaw = String(raw?.state ?? 'opened')
  const state: GitLabMergeRequestSnapshot['state'] = stateRaw === 'merged' ? 'merged' : stateRaw === 'closed' ? 'closed' : 'open'
  return {
    number: Number(raw?.iid ?? iid),
    title: raw?.title ?? '',
    url: raw?.web_url ?? `${normalizeGitLabHost(opts.host)}/${repo}/-/merge_requests/${iid}`,
    branch: String(raw?.source_branch ?? ''),
    ...(raw?.sha ? { sha: raw.sha } : {}),
    ...(raw?.merge_commit_sha ? { mergeCommitSha: raw.merge_commit_sha } : {}),
    ...(raw?.author?.username ? { author: raw.author.username } : {}),
    ...(typeof raw?.description === 'string' ? { body: raw.description } : {}),
    state,
    ...(raw?.draft !== undefined || raw?.work_in_progress !== undefined ? { draft: raw.draft === true || raw.work_in_progress === true } : {}),
    ...(raw?.has_conflicts !== undefined ? { mergeable: raw.has_conflicts === false } : {}),
    ...(raw?.source_project?.path_with_namespace ? { sourceRepo: raw.source_project.path_with_namespace } : {}),
  }
}

export async function fetchGitLabMergeRequestPipelineState(
  opts: GitLabClientOptions,
  repo: string,
  iid: number,
  expectedSha?: string,
): Promise<'success' | 'failure' | 'pending' | 'unknown'> {
  const enc = encodeURIComponent(repo)
  // API/network errors are NOT swallowed into 'unknown': callers must be able to
  // distinguish "CI not green" from "CI lookup failed" and fail closed without
  // accepting textual test evidence.
  const pipelines = await gitlabApiRequest<Array<{ status?: string; sha?: string }>>(
    opts, 'GET', `projects/${enc}/merge_requests/${iid}/pipelines?per_page=1`,
  )
  let liveSha = String(expectedSha ?? '').trim()
  if (!liveSha) {
    // No live head supplied by the caller: read the MR's current head itself.
    const mr = await gitlabApiRequest<{ sha?: string }>(opts, 'GET', `projects/${enc}/merge_requests/${iid}`)
    liveSha = String(mr?.sha ?? '').trim()
  }
  const latest = Array.isArray(pipelines) ? pipelines[0] : undefined
  const pipelineSha = String(latest?.sha ?? '').trim()
  // No pipeline at all: only treat as "no CI" when the repo provably has no CI
  // config at this head. Any other case fails closed (throw -> ciCheckError, no
  // textual-evidence fallback).
  if (!latest) {
    if (!liveSha) throw new Error('GitLab current head sha is unavailable; cannot verify CI')
    let hasConfig = false
    try {
      await gitlabApiRequest<unknown>(
        opts, 'GET',
        `projects/${enc}/repository/files/${encodeURIComponent('.gitlab-ci.yml')}?ref=${encodeURIComponent(liveSha)}`,
      )
      hasConfig = true
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/(HTTP\s+404|404\s+Not\s+Found|\b404\b)/.test(msg)) {
        hasConfig = false
      } else {
        throw err
      }
    }
    if (hasConfig) throw new Error('GitLab pipeline is missing for current head although .gitlab-ci.yml exists')
    return 'unknown'
  }
  // A pipeline for an older commit (or missing shas) cannot vouch for the current head.
  if (!liveSha || !pipelineSha || pipelineSha !== liveSha) {
    throw new Error(`GitLab pipeline head mismatch: pipeline ${pipelineSha || '(missing)'} != current head ${liveSha || '(missing)'}`)
  }
  const status = String(latest?.status ?? '').toLowerCase()
  if (status === 'success') return 'success'
  if (['failed', 'canceled', 'cancelled'].includes(status)) return 'failure'
  // A skipped pipeline gives no verification signal: reject explicitly instead of
  // falling back to textual test evidence.
  if (status === 'skipped') throw new Error('GitLab pipeline was skipped for current head')
  if (['running', 'pending', 'created', 'waiting_for_resource', 'preparing', 'manual', 'scheduled'].includes(status)) return 'pending'
  // Every other / unknown status fails closed as well.
  throw new Error(`GitLab pipeline status for current head is unrecognized (${status || 'missing'})`)
}

export async function gitlabTagExists(opts: GitLabClientOptions, repo: string, tag: string): Promise<boolean> {
  const enc = encodeURIComponent(repo)
  try {
    await gitlabApiRequest(opts, 'GET', `projects/${enc}/repository/tags/${encodeURIComponent(tag)}`)
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (/404/.test(msg)) return false
    throw err
  }
}

export async function createGitLabRelease(
  opts: GitLabClientOptions,
  repo: string,
  params: { tag: string; name?: string; description?: string; ref?: string },
): Promise<{ url?: string }> {
  const enc = encodeURIComponent(repo)
  const raw = await gitlabApiRequest<{ _links?: { self?: string } }>(opts, 'POST', `projects/${enc}/releases`, {
    tag_name: params.tag,
    name: params.name ?? params.tag,
    description: params.description ?? '',
    ...(params.ref ? { ref: params.ref } : {}),
  })
  return { ...(raw?._links?.self ? { url: raw._links.self } : {}) }
}
