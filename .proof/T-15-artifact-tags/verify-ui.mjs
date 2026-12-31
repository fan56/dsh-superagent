#!/usr/bin/env node
/**
 * T-15 artifact tags real-surface UI harness.
 *
 * Serves the REAL compiled lib/client.js against a REAL SuperAgentRuntime with a
 * mock GitHub/GitLab provider HTTP server, so Chromium can verify:
 *  - PR / MR / Release tags with live status tones on Issue and Session cards
 *  - no tags on artifacts-free cards
 *  - multi-tag wrap, click opens external target in a new tab, bubble stopped
 *  - normal card click still opens Issue detail
 *  - provider status TTL cache prevents repeated API calls on 5s snapshot polls
 */

import { createServer } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SuperAgentRuntime, dispatchRpc } from '../../lib/index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '..', '..')
const stateDir = mkdtempSync(path.join(tmpdir(), 'sa-t15-e2e-state-'))
const logPath = path.join(here, 'harness.log')

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}\n`
  try { writeFileSync(logPath, readFileSync(logPath, 'utf8') + text) } catch { writeFileSync(logPath, text) }
}
try { rmSync(logPath, { force: true }) } catch { /* ignore */ }

const GH_TOKEN = 'ghp_t15_e2e_secret_123456'
const GL_TOKEN = 'glpat-t15-e2e-secret-123456'
const providerRequests = []

const providerMock = createServer((req, res) => {
  providerRequests.push(`${req.method} ${req.url}`)
  res.setHeader('content-type', 'application/json')
  const pathname = req.url.split('?')[0]
  const base = `http://127.0.0.1:${providerMock.address().port}`
  if (pathname.startsWith('/api/v3/') && req.headers.authorization !== `Bearer ${GH_TOKEN}`) {
    res.statusCode = 401
    res.end(JSON.stringify({ message: 'Bad credentials' }))
    return
  }
  if (pathname.startsWith('/api/v4/') && req.headers['private-token'] !== GL_TOKEN) {
    res.statusCode = 401
    res.end(JSON.stringify({ message: '401 Unauthorized' }))
    return
  }
  const pr = (number, title, state, draft, mergedAt) => ({
    number, title, state, draft,
    ...(mergedAt ? { merged_at: mergedAt } : { merged_at: null }),
    html_url: `${base}/fan56/dsh-superagent/pull/${number}`,
  })
  if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/101') {
    res.end(JSON.stringify(pr(101, 'Add task artifact tags', 'open', false)))
    return
  }
  if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/102') {
    res.end(JSON.stringify(pr(102, 'Merge artifact extraction', 'closed', false, '2026-12-20T08:00:00Z')))
    return
  }
  if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/103') {
    res.end(JSON.stringify(pr(103, 'Draft release docs', 'open', true)))
    return
  }
  if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/104') {
    res.end(JSON.stringify(pr(104, 'Superseded fix', 'closed', false)))
    return
  }
  if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/777') {
    res.end(JSON.stringify(pr(777, 'Event PR', 'open', false)))
    return
  }
  if (pathname === '/api/v4/projects/gl%2Frepo/merge_requests/77') {
    res.end(JSON.stringify({
      iid: 77, title: 'Draft GitLab MR', state: 'opened', draft: true,
      web_url: `${base}/gl/repo/-/merge_requests/77`,
    }))
    return
  }
  if (pathname === '/api/v4/projects/gl%2Frepo/issues/9/related_merge_requests') {
    res.end(JSON.stringify([{
      iid: 55, title: 'Related merged MR', state: 'merged',
      web_url: `${base}/gl/repo/-/merge_requests/55`,
    }]))
    return
  }
  res.statusCode = 404
  res.end(JSON.stringify({ message: 'not found' }))
})
await new Promise(resolve => providerMock.listen(0, '127.0.0.1', resolve))
const providerBase = `http://127.0.0.1:${providerMock.address().port}`

const runtime = new SuperAgentRuntime(
  {
    get: () => undefined,
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  },
  {
    stateDir,
    maxConcurrentWorkers: 4,
    defaultWorktreeIsolation: false,
    githubEnabled: true,
    githubHost: providerBase,
    githubAllowInsecureTls: true,
    githubPollIntervalSec: 3600,
    gitlabEnabled: true,
    gitlabHost: providerBase,
    gitlabAuthMode: 'token',
    gitlabAllowInsecureTls: true,
    gitlabPollIntervalSec: 3600,
    decisionEnabled: false,
  },
)
runtime.setGitHubToken(GH_TOKEN)
runtime.setGitLabToken(GL_TOKEN)

const now = Date.now()
runtime.store.upsertWorkspace({
  id: 'ws_ui', name: 'dsh-superagent', cwd: repoRoot, description: 'T-15 UI workspace', tags: [],
  defaultOrchestrator: true, maxConcurrency: 4, worktreeIsolation: false, createdAt: now, updatedAt: now,
})
// Main Issue: 2 linked sessions, artifacts spread across them (dedupe PR #101, PR #102, PR #103, PR #104, MR !55, MR !77, Release v0.1.2)
runtime.store.upsertSession({
  id: 'sess_ui_a', ticketKey: 'T-UI1', workspaceId: 'ws_ui', title: 'Artifact tags worker A',
  state: 'idle', awaitingReview: true, orchestratorEnabled: false, turns: 3, inputTokens: 1200, outputTokens: 320,
  pendingQuestionCount: 0, holdsSlot: false, createdAt: now - 60_000, updatedAt: now - 1000,
  trackId: 'TRK-M1',
  issue: { repo: 'gl/repo', iid: 9, title: 'GitLab issue', url: `${providerBase}/gl/repo/-/issues/9`, provider: 'gitlab' },
  lastSummary: [
    'Implemented PR/MR/Release tags.',
    `Open PR: ${providerBase}/fan56/dsh-superagent/pull/101`,
    `Merged PR: [PR #102](${providerBase}/fan56/dsh-superagent/pull/102)`,
    `Draft PR: ${providerBase}/fan56/dsh-superagent/pull/103/files`,
    `Release: ${providerBase}/fan56/dsh-superagent/releases/tag/v0.1.2`,
    `Duplicate: ${providerBase}/fan56/dsh-superagent/pull/101`,
    `Ignored issue link: ${providerBase}/gl/repo/-/issues/9`,
  ].join(' '),
})
runtime.store.upsertSession({
  id: 'sess_ui_b', ticketKey: 'T-UI2', workspaceId: 'ws_ui', title: 'Artifact tags worker B',
  state: 'done', awaitingReview: false, orchestratorEnabled: false, turns: 2, inputTokens: 800, outputTokens: 180,
  pendingQuestionCount: 0, holdsSlot: false, createdAt: now - 50_000, updatedAt: now - 2000, endedAt: now - 2000,
  trackId: 'TRK-M1',
  lastSummary: [
    `Closed PR: ${providerBase}/fan56/dsh-superagent/pull/104`,
    `Draft MR: ${providerBase}/gl/repo/-/merge_requests/77`,
    `Duplicate PR: ${providerBase}/fan56/dsh-superagent/pull/101`,
  ].join(' '),
})
runtime.store.upsertTrack({
  id: 'TRK-M1', title: '产物标签演示 Issue', requirement: 'Show PR/MR/Release artifact tags on task cards',
  mode: 'single', trackDir: path.join(stateDir, 'tracks', 'TRK-M1'), trackFile: path.join(stateDir, 'tracks', 'TRK-M1', 'TRACK.md'),
  repos: ['fan56/dsh-superagent'], sessionIds: ['sess_ui_a', 'sess_ui_b'], primarySessionId: 'sess_ui_a',
  issues: [], state: 'active', createdAt: now - 70_000, updatedAt: now - 1000,
})
// Control Issue: no PR/MR/Release artifacts at all
runtime.store.upsertSession({
  id: 'sess_ui_empty', ticketKey: 'T-UI3', workspaceId: 'ws_ui', title: 'Plain worker (对照)',
  state: 'idle', awaitingReview: false, orchestratorEnabled: false, turns: 1, inputTokens: 300, outputTokens: 80,
  pendingQuestionCount: 0, holdsSlot: false, createdAt: now - 40_000, updatedAt: now - 3000,
  trackId: 'TRK-EMPTY', lastSummary: '普通总结，没有 PR、MR 或 Release 链接。',
})
runtime.store.upsertTrack({
  id: 'TRK-EMPTY', title: '无产物对照任务', requirement: 'No artifacts',
  mode: 'single', trackDir: path.join(stateDir, 'tracks', 'TRK-EMPTY'), trackFile: path.join(stateDir, 'tracks', 'TRK-EMPTY', 'TRACK.md'),
  repos: [], sessionIds: ['sess_ui_empty'], primarySessionId: 'sess_ui_empty',
  issues: [], state: 'active', createdAt: now - 45_000, updatedAt: now - 3000,
})

await runtime.refreshArtifactsNow()
const warmedRequests = providerRequests.length
log(`provider warmed with ${warmedRequests} requests`)

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>SuperAgent T-15 Artifact Tags Harness</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100%; background: #F4F6F8; }
    #app { height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  </style>
</head>
<body>
  <div id="app"></div>
  <script>window.__ModuleLoader__ = { load: function (entry) { window.__entry = entry } };</script>
  <script src="/client.js"></script>
  <script src="/app.js"></script>
</body>
</html>`

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(html)
      return
    }
    if (req.method === 'GET' && url.pathname === '/client.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      res.end(readFileSync(path.join(repoRoot, 'lib', 'client.js'), 'utf8'))
      return
    }
    if (req.method === 'GET' && url.pathname === '/app.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' })
      res.end(readFileSync(path.join(repoRoot, 'scripts', 'e2e-t8-runtime.js'), 'utf8'))
      return
    }
    if (req.method === 'GET' && url.pathname === '/harness/state') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      const snapshot = runtime.snapshot()
      res.end(JSON.stringify({
        providerRequests: providerRequests.slice(),
        providerRequestCount: providerRequests.length,
        warmedRequests,
        sessions: snapshot.sessions.map(s => ({ id: s.id, artifacts: s.artifacts ?? [] })),
        tracks: snapshot.tracks.map(t => ({ id: t.id, artifacts: t.artifacts ?? [] })),
      }, null, 2))
      return
    }
    if (req.method === 'POST' && url.pathname.startsWith('/api/superagent/')) {
      const endpoint = url.pathname.slice('/api/superagent/'.length)
      let raw = ''
      for await (const chunk of req) raw += chunk
      let envelope = {}
      try { envelope = JSON.parse(raw) } catch { /* handled below */ }
      const rpcId = typeof envelope.rpcId === 'string' ? envelope.rpcId : 'unknown'
      try {
        const value = await dispatchRpc(runtime, endpoint, envelope.payload)
        log(`rpc ${endpoint} ok`)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: true, value } }))
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        log(`rpc ${endpoint} error: ${message}`)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ type: 'server-response', rpcId, result: { ok: false, error: { code: 'INTERNAL_ERROR', message } } }))
      }
      return
    }
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  } catch (err) {
    res.writeHead(500, { 'content-type': 'text/plain' })
    res.end(String(err))
  }
})

server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}`
  writeFileSync(path.join(here, 'harness-url.txt'), url, 'utf8')
  console.log(`T-15 artifact tags harness listening on ${url}`)
  log(`listening ${url}; providerMock=${providerBase}; stateDir=${stateDir}`)
})

async function shutdown() {
  try { server.close() } catch { /* ignore */ }
  try { providerMock.close() } catch { /* ignore */ }
  try { runtime.stop() } catch { /* ignore */ }
  try { rmSync(stateDir, { recursive: true, force: true }) } catch { /* ignore */ }
  process.exit(0)
}
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
