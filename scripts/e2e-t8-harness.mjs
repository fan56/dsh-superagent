#!/usr/bin/env node
/**
 * Local browser E2E harness for TRK-10 / T-8.
 *
 * Serves the real compiled SuperAgent client (lib/client.js) against a real
 * SuperAgentRuntime (with real mock HTTP provider endpoints for GitHub and
 * GitLab test-connection calls), so a real Chromium can verify:
 *  - compact GitHub/GitLab source page (tab switch, folded advanced options)
 *  - composer `/` skill picker (filter/keyboard/Esc -> reference token, not execution)
 *  - composer image paste/drop/file-picker preview, removal, and attachment flow
 *
 * Not part of the npm package (package.json `files` does not include scripts/).
 */

import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.env.PORT || 47321)
const outDir = process.env.E2E_OUT || path.join(tmpdir(), 'dsh-superagent-t8-e2e')
mkdirSync(outDir, { recursive: true })
const stateDir = mkdtempSync(path.join(tmpdir(), 'sa-t8-e2e-state-'))
const logPath = path.join(outDir, 'harness.log')

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}\n`
  try { writeFileSync(logPath, readFileSync(logPath, 'utf8') + text) } catch { writeFileSync(logPath, text) }
}

const GH_TOKEN = 'ghp_e2e_secret_token_123456'
const GL_TOKEN = 'glpat-e2e-secret-token-123456'

const providerMock = createServer((req, res) => {
  res.setHeader('content-type', 'application/json')
  if (req.url === '/api/v3/user') {
    if (req.headers.authorization !== `Bearer ${GH_TOKEN}`) {
      res.statusCode = 401
      res.end(JSON.stringify({ message: 'Bad credentials' }))
      return
    }
    res.end(JSON.stringify({ login: 'octocat', name: 'Octo Cat' }))
    return
  }
  if (req.url === '/api/v4/user') {
    if (req.headers['private-token'] !== GL_TOKEN) {
      res.statusCode = 401
      res.end(JSON.stringify({ message: '401 Unauthorized' }))
      return
    }
    res.end(JSON.stringify({ username: 'gluser', name: 'GL User' }))
    return
  }
  res.statusCode = 404
  res.end(JSON.stringify({ message: 'not found' }))
})
await new Promise(resolve => providerMock.listen(0, '127.0.0.1', resolve))
const providerPort = providerMock.address().port

const ctx = new Context()
const agents = new Map()
const calls = { created: [], followedUp: [], steered: [], savedImages: 0 }
function ensureAgent(id) {
  if (!agents.has(id)) {
    agents.set(id, {
      id,
      session: { header: { origin: 'user', cwd: stateDir }, projections: {} },
      steer(msg) { calls.steered.push({ id, msg }); return undefined },
      followup(msg) { calls.followedUp.push({ id, msg }); return undefined },
    })
  }
  return agents.get(id)
}
ctx.provide('sessionController', {
  create: async () => {
    const id = `sess_${calls.created.length + 1}`
    calls.created.push({ id })
    ensureAgent(id)
    return { sessionId: id }
  },
  resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
  rename: async () => ({}),
  selectModel: async () => ({}),
  cancel: () => {},
  prompt: async () => ({ accepted: true }),
})
ctx.provide('skills', {
  list: async () => [
    { name: 'agent-browser', description: '真实浏览器自动化与页面级验证', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'code-review', description: '按规范与需求双轴审查改动', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'domain-modeling', description: '梳理并锐化领域模型与术语', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'dsh-plugin-panel-design', description: '设计、验证 DSH 插件设置面板', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'grilling', description: '需求澄清：逐项敲定范围与验收边界', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'proof-it-works', description: '在真实表面验证改动并留存证据', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'tdd', description: '测试驱动开发：先红后绿再重构', invocation: { modelInvocable: true, userInvocable: true } },
    { name: 'wayfinder', description: '把模糊的大需求拆成可决策地图', invocation: { modelInvocable: true, userInvocable: true } },
  ],
})
ctx.provide('attachments', {
  imageLimits: { maxImagesPerMessage: 8, maxImageBytes: 10 * 1024 * 1024 },
  saveImages: async (inputs) => inputs.map((input) => {
    calls.savedImages++
    return {
      attachmentId: `att_e2e_${calls.savedImages}`,
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
      ...(input.name ? { name: input.name } : {}),
    }
  }),
})

const runtime = new SuperAgentRuntime(ctx, {
  stateDir,
  maxConcurrentWorkers: 4,
  defaultWorktreeIsolation: false,
  githubEnabled: true,
  githubHost: `http://127.0.0.1:${providerPort}`,
  githubScope: 'fan56',
  githubUsername: 'octocat',
  githubAllowInsecureTls: true,
  githubPollIntervalSec: 600,
  githubIssueLabels: 'superagent',
  gitlabEnabled: false,
  gitlabHost: `http://127.0.0.1:${providerPort}`,
  gitlabUsername: 'gluser',
  gitlabAllowInsecureTls: true,
  gitlabPollIntervalSec: 600,
  gitlabIssueLabels: 'superagent',
})
runtime.setGitHubToken(GH_TOKEN)
runtime.setGitLabToken(GL_TOKEN)
runtime.start()

const now = Date.now()
runtime.store.upsertWorkspace({
  id: 'ws_e2e', name: 'dsh-superagent', cwd: repoRoot,
  description: 'E2E harness workspace', tags: [], defaultOrchestrator: true,
  maxConcurrency: 4, worktreeIsolation: false, createdAt: now, updatedAt: now,
})
runtime.store.upsertGitHubRepo({
  provider: 'github', repo: 'fan56/dsh-superagent', localPath: repoRoot, branch: 'main',
  enabled: true, status: 'healthy', arrived24h: 2, filtered24h: 0, aliases: [],
})
runtime.store.upsertGitHubRepo({
  provider: 'github', repo: 'fan56/broken-repo', localPath: '', branch: 'main',
  enabled: true, status: 'warn', statusNote: 'HTTP 401 bad token', arrived24h: 0, filtered24h: 0, aliases: [],
})
runtime.store.upsertGitLabRepo({
  repo: 'fan56/legacy-repo', localPath: repoRoot, branch: 'main',
  enabled: true, status: 'healthy', arrived24h: 1, filtered24h: 0, aliases: [],
})

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>SuperAgent T-8 E2E Harness</title>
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
    const url = new URL(req.url || '/', `http://127.0.0.1:${port}`)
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
      res.end(JSON.stringify({ ...snapshot, calls }, null, 2))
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

server.listen(port, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${port}`
  writeFileSync(path.join(outDir, 'url.txt'), url, 'utf8')
  console.log(`T-8 E2E harness listening on ${url}`)
  log(`listening ${url}; providerMock=${providerPort}; stateDir=${stateDir}; outDir=${outDir}`)
})

async function shutdown() {
  try { server.close() } catch { /* ignore */ }
  try { providerMock.close() } catch { /* ignore */ }
  try { runtime.stop() } catch { /* ignore */ }
  try { ctx.registry?.dispose?.() } catch { /* ignore */ }
  process.exit(0)
}
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
