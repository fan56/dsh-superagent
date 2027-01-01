#!/usr/bin/env node
/**
 * One-shot cleanup of legacy relationship labels (track:TRK-* / issue:#*).
 *
 * Default mode is DRY-RUN: only GET requests, prints the planned removals.
 * Pass --apply to DELETE matching labels from issues/PRs and delete the matching
 * repository label definitions. Static labels (superagent, bug, enhancement, ...)
 * are NEVER touched. Run only after the new code version is deployed and active.
 *
 * Usage:
 *   node scripts/cleanup-legacy-labels.mjs [--repo owner/name] [--apply] [--api https://api.github.com]
 * Token: GITHUB_TOKEN or GH_TOKEN. Repo defaults to the git `origin` remote.
 */
import { execFileSync } from 'node:child_process'

const args = process.argv.slice(2)
const apply = args.includes('--apply')
const repoArgIdx = args.indexOf('--repo')
const apiArgIdx = args.indexOf('--api')
const apiBase = (apiArgIdx >= 0 ? args[apiArgIdx + 1] : process.env.GITHUB_API_URL || 'https://api.github.com').replace(/\/+$/, '')
const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || ''

const LEGACY = /^(track:TRK-\d+|issue:#?\d+)$/i

function resolveRepo() {
  if (repoArgIdx >= 0 && args[repoArgIdx + 1]) return args[repoArgIdx + 1]
  let url = ''
  try {
    url = execFileSync('git', ['remote', 'get-url', 'origin'], { encoding: 'utf8' }).trim()
  } catch {
    throw new Error('cannot resolve repository from git remote; pass --repo owner/name')
  }
  const m = /github\.com[:/]([^/]+\/[^/\s]+?)(?:\.git)?$/.exec(url)
  if (!m) throw new Error(`cannot parse GitHub repo from origin url: ${url}; pass --repo owner/name`)
  return m[1]
}

const repo = resolveRepo()
if (!/^[^/\s]+\/[^/\s]+$/.test(repo)) throw new Error(`invalid repo: ${repo}`)

async function api(method, path, body) {
  if (method !== 'GET' && !apply) {
    throw new Error(`refusing ${method} ${path} in dry-run mode`)
  }
  const res = await fetch(`${apiBase}${path}`, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'dsh-superagent-cleanup',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`${method} ${path} -> HTTP ${res.status} ${text.slice(0, 200)}`)
  }
  if (res.status === 204) return undefined
  const text = await res.text()
  return text.trim() ? JSON.parse(text) : undefined
}

async function listIssues() {
  const out = []
  for (let page = 1; page <= 50; page++) {
    const batch = await api('GET', `/repos/${repo}/issues?state=all&per_page=100&page=${page}`)
    if (!Array.isArray(batch) || batch.length === 0) break
    out.push(...batch)
    if (batch.length < 100) break
  }
  return out
}

async function listLabels() {
  const out = []
  for (let page = 1; page <= 20; page++) {
    const batch = await api('GET', `/repos/${repo}/labels?per_page=100&page=${page}`)
    if (!Array.isArray(batch) || batch.length === 0) break
    out.push(...batch)
    if (batch.length < 100) break
  }
  return out
}

const mode = apply ? 'APPLY' : 'DRY-RUN'
console.log(`[cleanup-legacy-labels] repo=${repo} api=${apiBase} mode=${mode}`)
let plannedIssueRemovals = 0
let plannedLabelDeletes = 0

const issues = await listIssues()
for (const issue of issues) {
  const legacy = (issue.labels ?? []).map(l => (typeof l === 'string' ? l : l?.name)).filter(n => typeof n === 'string' && LEGACY.test(n))
  for (const name of legacy) {
    plannedIssueRemovals++
    console.log(`${apply ? 'DELETE' : 'plan  '} issue/PR #${issue.number} (${issue.pull_request ? 'PR' : 'Issue'}) label "${name}"`)
    if (apply) await api('DELETE', `/repos/${repo}/issues/${issue.number}/labels/${encodeURIComponent(name)}`)
  }
}

const labels = await listLabels()
for (const label of labels) {
  const name = String(label?.name ?? '')
  if (!LEGACY.test(name)) continue
  plannedLabelDeletes++
  console.log(`${apply ? 'DELETE' : 'plan  '} repository label definition "${name}"`)
  if (apply) await api('DELETE', `/repos/${repo}/labels/${encodeURIComponent(name)}`)
}

// Ensure the static superagent label exists (never delete it); only in apply mode.
if (apply && !labels.some(l => String(l?.name ?? '').toLowerCase() === 'superagent')) {
  const created = await api('POST', `/repos/${repo}/labels`, {
    name: 'superagent', color: '0E8A16', description: 'SuperAgent tracked work (static marker)',
  })
  console.log(`create  repository label "superagent" (${created?.name ?? ''})`)
}

console.log(`[cleanup-legacy-labels] ${mode}: issue/PR removals=${plannedIssueRemovals}, label definitions=${plannedLabelDeletes}`)
if (!apply) console.log('[cleanup-legacy-labels] dry-run only — re-run with --apply to execute.')
