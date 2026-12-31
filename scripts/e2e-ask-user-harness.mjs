#!/usr/bin/env node
/**
 * Local browser E2E harness for TRK-9 / T-7.
 *
 * Serves the real compiled SuperAgent client (lib/client.js) against a real
 * SuperAgentRuntime + real Cordis UserQuestionService, so an Orchestrator/Worker
 * `ctx.userQuestions.ask(...)` clarification round-trips through the browser UI:
 * overview -> Issue detail -> option answer -> question/answer RPC -> ask resolves.
 *
 * Not part of the npm package (package.json `files` does not include scripts/).
 */

import { createServer } from 'node:http'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import { SuperAgentRuntime, dispatchRpc, readQaHistory } from '../lib/index.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const port = Number(process.env.PORT || 47319)
const outDir = process.env.E2E_OUT || path.join(tmpdir(), 'dsh-superagent-e2e')
mkdirSync(outDir, { recursive: true })
const stateDir = mkdtempSync(path.join(tmpdir(), 'sa-e2e-state-'))
const logPath = path.join(outDir, 'server.log')
const statusPath = path.join(outDir, 'status.json')

function log(line) {
  const text = `[${new Date().toISOString()}] ${line}\n`
  try { writeFileSync(logPath, readFileSync(logPath, 'utf8') + text) } catch { writeFileSync(logPath, text) }
}

const ctx = new Context()
const agents = new Map()
const calls = { steered: [], followed: [] }
ctx.provide('agents', { get: (id) => agents.get(id) })

function makeAgent(id) {
  const agent = {
    id,
    session: { header: { origin: 'user', cwd: stateDir }, projections: {} },
    steer(msg) { calls.steered.push({ id, msg }); return undefined },
    followup(msg) { calls.followed.push({ id, msg }); return undefined },
  }
  agents.set(id, agent)
  return agent
}

ctx.provide('sessionController', {
  resolveAgent: async (id) => {
    const agent = agents.get(String(id))
    if (!agent) return { error: { code: 'session/not-found', message: `session ${String(id)} not found` } }
    return { agent }
  },
  create: async () => { throw new Error('e2e harness must not create a new host session') },
  rename: async () => ({}),
  selectModel: async () => ({}),
  cancel: () => {},
  prompt: async () => ({ accepted: true }),
})

const uqFiber = ctx.plugin(UserQuestionService)
await uqFiber.await()
const runtime = new SuperAgentRuntime(ctx, {
  stateDir,
  maxConcurrentWorkers: 4,
  questionPolicy: 'human_only',
  decisionEnabled: false,
  defaultWorktreeIsolation: false,
  worktreeRoot: stateDir,
})
runtime.start()

const now = Date.now()
runtime.store.upsertWorkspace({
  id: 'ws_e2e', name: 'dsh-superagent', cwd: repoRoot,
  description: 'E2E harness workspace', tags: [], defaultOrchestrator: true,
  maxConcurrency: 4, worktreeIsolation: false, createdAt: now, updatedAt: now,
})

const repos = [
  'fan56/dsh-superagent',
  'fan56/dsh-voice',
  'fan56/dsh-orchestrator',
  'fan56/dsh-ask-router',
  'fan56/dsh-topics-memory',
  'fan56/dsh-dcp',
  'fan56/dsh-workflow',
  'fan56/dsh-vault',
]
for (const repo of repos) {
  runtime.store.upsertGitLabRepo({
    repo, localPath: repoRoot, branch: 'main', enabled: true, status: 'healthy',
    arrived24h: 0, filtered24h: 0, aliases: [],
  })
}

const trackDir = path.join(stateDir, 'tracks', 'TRK-E2E')
runtime.store.upsertTrack({
  id: 'TRK-E2E',
  title: 'Issue 内需求澄清闭环',
  requirement: '提了 Issue 后能在 Issue 详情内收到并回答 ask_user 需求澄清问题，并能看到运行中的 session。',
  mode: 'single',
  trackDir,
  trackFile: path.join(trackDir, 'TRACK.md'),
  repos: ['fan56/dsh-superagent'],
  sessionIds: ['sess_done', 'sess_run', 'sess_pend'],
  primarySessionId: 'sess_run',
  issues: [],
  state: 'active',
  createdAt: now - 120_000,
  updatedAt: now - 1_000,
})

runtime.store.upsertSession({
  id: 'sess_done', ticketKey: 'T-801', workspaceId: 'ws_e2e', trackId: 'TRK-E2E',
  title: '已完成的子任务（淡灰展示）', state: 'done', awaitingReview: false, orchestratorEnabled: true,
  turns: 3, toolCalls: 5, inputTokens: 1200, outputTokens: 300, pendingQuestionCount: 0, holdsSlot: false,
  modelLabel: 'orchestrator', phase: 'review',
  createdAt: now - 600_000, startedAt: now - 600_000, endedAt: now - 300_000, updatedAt: now - 300_000,
  confirmedAt: now - 300_000,
  lastSummary: '已完成子任务并在实时执行动态的完成环中保留。',
})
runtime.store.upsertSession({
  id: 'sess_run', ticketKey: 'T-802', workspaceId: 'ws_e2e', trackId: 'TRK-E2E',
  title: '运行中的主执行会话', state: 'running', awaitingReview: false, orchestratorEnabled: true,
  turns: 2, toolCalls: 3, inputTokens: 900, outputTokens: 180, pendingQuestionCount: 0, holdsSlot: true,
  modelLabel: 'orchestrator', phase: 'executor',
  createdAt: now - 60_000, startedAt: now - 60_000, updatedAt: now - 1_000,
  lastSummary: '正在执行需求澄清后的实现步骤。',
})
runtime.store.upsertSession({
  id: 'sess_pend', ticketKey: 'T-803', workspaceId: 'ws_e2e', trackId: 'TRK-E2E',
  title: '待回答澄清问题的会话', state: 'pending', awaitingReview: false, orchestratorEnabled: true,
  turns: 1, toolCalls: 1, inputTokens: 400, outputTokens: 90, pendingQuestionCount: 0, holdsSlot: false,
  modelLabel: 'orchestrator', phase: 'planner',
  createdAt: now - 30_000, startedAt: now - 30_000, updatedAt: now - 2_000,
  lastSummary: '等待用户在 Issue 详情的需求澄清卡片中选择答案。',
})
runtime.store.upsertSession({
  id: 'sess_review', ticketKey: 'T-804', workspaceId: 'ws_e2e',
  title: '独立验收会话', state: 'idle', awaitingReview: true, orchestratorEnabled: true,
  turns: 2, toolCalls: 2, inputTokens: 500, outputTokens: 120, pendingQuestionCount: 0, holdsSlot: false,
  modelLabel: 'orchestrator',
  createdAt: now - 90_000, startedAt: now - 90_000, endedAt: now - 20_000, updatedAt: now - 20_000,
  lastSummary: '已完成改动，等待你确认通过。',
})

// Extra user-confirmed done sessions (no track) exercising the 10m orbit TTL and the
// "latest 2 completed, rest folded" list rule.
runtime.store.upsertSession({
  id: 'sess_c1', ticketKey: 'T-811', workspaceId: 'ws_e2e',
  title: '刚确认完成的任务甲', state: 'done', awaitingReview: false, orchestratorEnabled: true,
  turns: 2, toolCalls: 2, inputTokens: 300, outputTokens: 100, pendingQuestionCount: 0, holdsSlot: false,
  modelLabel: 'orchestrator', phase: 'review',
  createdAt: now - 3_000_000, startedAt: now - 3_000_000, endedAt: now - 2_400_000, updatedAt: now - 120_000,
  confirmedAt: now - 120_000,
  lastSummary: '已完成并刚被用户确认完成。',
})
runtime.store.upsertSession({
  id: 'sess_c2', ticketKey: 'T-812', workspaceId: 'ws_e2e',
  title: '刚确认完成的任务乙', state: 'done', awaitingReview: false, orchestratorEnabled: true,
  turns: 2, toolCalls: 2, inputTokens: 300, outputTokens: 100, pendingQuestionCount: 0, holdsSlot: false,
  modelLabel: 'orchestrator', phase: 'review',
  createdAt: now - 3_000_000, startedAt: now - 3_000_000, endedAt: now - 240_000, updatedAt: now - 240_000,
  confirmedAt: now - 240_000,
  lastSummary: '已完成并被用户确认完成。',
})
runtime.store.upsertSession({
  id: 'sess_old1', ticketKey: 'T-813', workspaceId: 'ws_e2e',
  title: '超时已确认任务一', state: 'done', awaitingReview: false, orchestratorEnabled: true,
  turns: 2, toolCalls: 2, inputTokens: 300, outputTokens: 100, pendingQuestionCount: 0, holdsSlot: false,
  modelLabel: 'orchestrator', phase: 'review',
  createdAt: now - 3_000_000, startedAt: now - 3_000_000, endedAt: now - 2_400_000, updatedAt: now - 720_000,
  confirmedAt: now - 720_000,
  lastSummary: '确认已满 10 分钟，应移出星轨。',
})
runtime.store.upsertSession({
  id: 'sess_old2', ticketKey: 'T-814', workspaceId: 'ws_e2e',
  title: '超时已确认任务二', state: 'done', awaitingReview: false, orchestratorEnabled: true,
  turns: 2, toolCalls: 2, inputTokens: 300, outputTokens: 100, pendingQuestionCount: 0, holdsSlot: false,
  modelLabel: 'orchestrator', phase: 'review',
  createdAt: now - 3_000_000, startedAt: now - 3_000_000, endedAt: now - 1_500_000, updatedAt: now - 1_500_000,
  confirmedAt: now - 1_500_000,
  lastSummary: '确认已久，应移出星轨。',
})

for (let i = 1; i <= 4; i++) {
  runtime.store.addRequest({
    id: `req_clar_${i}`,
    text: `请确认第 ${i} 个仓库范围与交付边界`,
    targetSpec: 'auto',
    mode: 'fast',
    state: 'clarifying',
    routerNote: '需求仓库存在歧义，点击 Issue 查看并确认目标范围',
    createdAt: now - 10_000 + i * 1000,
    updatedAt: now - 10_000 + i * 1000,
    dispatchIds: [],
  })
}

const agentPend = makeAgent('sess_pend')
makeAgent('sess_run')
makeAgent('sess_done')
makeAgent('sess_review')

const harnessState = {
  startedAt: now,
  questionId: '',
  answerStatus: 'pending',
  answer: null,
  error: null,
}

function persistStatus() {
  const track = runtime.store.getTrack('TRK-E2E')
  const payload = {
    ready: true,
    url: `http://127.0.0.1:${port}`,
    questionId: harnessState.questionId,
    trackId: 'TRK-E2E',
    answerStatus: harnessState.answerStatus,
    answer: harnessState.answer,
    error: harnessState.error,
    trackState: track?.state ?? null,
    sessionStates: Object.fromEntries(
      ['sess_done', 'sess_run', 'sess_pend', 'sess_review'].map(id => [id, runtime.store.getSession(id)?.state ?? null]),
    ),
    questions: runtime.store.data.questions.map(q => ({
      id: q.id, sessionId: q.sessionId, state: q.state, answeredBy: q.answeredBy, answer: q.answer,
    })),
    qa: readQaHistory(path.join(trackDir, 'QA.json')),
    steered: calls.steered.length,
    followed: calls.followed.length,
    pendingQuestionsTotal: runtime.snapshot().pendingQuestionsTotal,
  }
  writeFileSync(statusPath, JSON.stringify(payload, null, 2), 'utf8')
  return payload
}

// Real Orchestrator/Worker `ask_user_question` seam: ask on the real Cordis UserQuestionService.
const askPromise = ctx.get('userQuestions').ask({
  agent: agentPend,
  questions: [{
    id: 'scope',
    header: '需求范围',
    question: '这次需求澄清要包含哪些范围？',
    detail: '来自 Orchestrator grilling + wayfinder 的结构化提问，请在 Issue 详情内选择一个答案。',
    options: [
      { label: '仅前端与文档', description: '只澄清 UI 与说明文档' },
      { label: '前后端与测试 (Recommended)', description: '完整闭环，包含集成测试与发布验证' },
      { label: '先只澄清不改代码', description: '仅澄清需求，不进入实现' },
    ],
  }],
})
askPromise.then((answer) => {
  harnessState.answer = answer
  harnessState.answerStatus = 'resolved'
  log(`ask_user resolved: ${JSON.stringify(answer)}`)
  persistStatus()
}, (err) => {
  harnessState.answerStatus = 'rejected'
  harnessState.error = err instanceof Error ? err.message : String(err)
  log(`ask_user rejected: ${harnessState.error}`)
  persistStatus()
})
await new Promise(resolve => setImmediate(resolve))
harnessState.questionId = runtime.store.data.questions[0]?.id ?? ''

const usage = {
  'fan56/dsh-voice': { count: 5, lastUsedAt: now - 60_000 },
  'fan56/dsh-ask-router': { count: 2, lastUsedAt: now - 120_000 },
  'fan56/dsh-topics-memory': { count: 1, lastUsedAt: now - 300_000 },
  'fan56/dsh-dcp': { count: 0, lastUsedAt: now - 10_000 },
  'fan56/dsh-workflow': { count: 0, lastUsedAt: now - 200_000 },
  'fan56/dsh-vault': { count: 0, lastUsedAt: now - 400_000 },
}

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>SuperAgent E2E Harness</title>
  <style>
    html, body { margin: 0; padding: 0; height: 100%; background: #F4F6F8; }
    #app { height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
  </style>
</head>
<body>
  <div id="app"></div>
  <script>window.__ModuleLoader__ = { load: function (entry) { window.__entry = entry } };</script>
  <script>try { localStorage.setItem('dsh-superagent-repo-usage', ${JSON.stringify(JSON.stringify(usage))}); } catch (e) {}</script>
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
      res.end(readFileSync(path.join(repoRoot, 'scripts', 'e2e-client-runtime.js'), 'utf8'))
      return
    }
    if (req.method === 'GET' && url.pathname === '/harness/status') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify(persistStatus(), null, 2))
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
  persistStatus()
  console.log(`E2E harness listening on ${url}`)
  log(`listening ${url}; stateDir=${stateDir}; outDir=${outDir}`)
})

async function shutdown() {
  try { server.close() } catch { /* ignore */ }
  try { runtime.stop() } catch { /* ignore */ }
  try { await uqFiber.dispose() } catch { /* ignore */ }
  try { ctx.registry?.dispose?.() } catch { /* ignore */ }
  process.exit(0)
}
process.on('SIGTERM', () => { void shutdown() })
process.on('SIGINT', () => { void shutdown() })
