import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const libEntry = process.argv[2] || path.resolve('lib/index.js')
const lib = await import(pathToFileURL(libEntry).href)

function makeGitHubMock(initialIssues = []) {
  const state = { issues: initialIssues.map(i => ({ ...i })), createdIssues: [], comments: [], next: 101 }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url, 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')
      const commentsMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname)
      if (commentsMatch && req.method === 'POST') {
        const parsed = JSON.parse(raw || '{}')
        state.comments.push({ number: Number(commentsMatch[2]), body: parsed.body })
        res.end(JSON.stringify({ id: 900 + state.comments.length, body: parsed.body })); return
      }
      const issuesMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (issuesMatch) {
        if (req.method === 'GET') { res.end(JSON.stringify(state.issues)); return }
        if (req.method === 'POST') {
          const parsed = JSON.parse(raw || '{}')
          const num = state.next++
          const issue = { id: num, number: num, title: parsed.title, body: parsed.body, state: 'open', labels: [], html_url: `http://local/fan56/demo/issues/${num}` }
          state.issues.push(issue)
          state.createdIssues.push({ number: num, title: issue.title })
          res.end(JSON.stringify({ id: num, number: num, title: issue.title, state: 'open', html_url: issue.html_url })); return
        }
      }
      if (/\/labels$/.test(url.pathname) && req.method === 'POST') { res.end(raw || '{}'); return }
      res.statusCode = 404
      res.end(JSON.stringify({ message: 'unhandled' }))
    })
  })
  return { server, state }
}

function createHost() {
  const created = []
  const llmCalls = []
  let seq = 0
  let planResponse = {}
  const agents = new Map()
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        steer: async () => {},
        followup: async () => {},
      })
    }
    return agents.get(id)
  }
  const controller = {
    create: async (opts = {}) => { const id = `sess_${++seq}`; created.push({ id, ...opts }); ensureAgent(id); return { sessionId: id } },
    rename: async () => ({}),
    selectModel: async () => ({}),
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    cancel: () => {},
  }
  const llm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    stream: async function* () {
      llmCalls.push(1)
      yield { type: 'text-delta', text: JSON.stringify(planResponse) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return { create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }) }
      if (name === 'llm') return llm
      return undefined
    },
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, created, llmCalls, setPlan: (v) => { planResponse = v } }
}

async function runScenario(initialIssues, plan, request) {
  const mock = makeGitHubMock(initialIssues)
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-baseline-'))
  const host = createHost()
  host.setPlan(plan)
  const runtime = new lib.SuperAgentRuntime(host.ctx, {
    stateDir: dir, maxConcurrentWorkers: 8, defaultWorktreeIsolation: false, routerProvider: 'mock', routerModel: 'm1',
  })
  runtime.start()
  await lib.dispatchRpc(runtime, 'github/token/set', { token: 'tok' })
  await lib.dispatchRpc(runtime, 'config/update', { githubEnabled: true, githubHost: `http://127.0.0.1:${port}`, githubUsername: 'fan56' })
  await lib.dispatchRpc(runtime, 'github/repo/upsert', { repo: 'fan56/demo', localPath: dir, branch: 'main' })
  try {
    const card = await runtime.submitRequest(request)
    return {
      cardState: card.state,
      createdIssues: mock.state.createdIssues.length,
      comments: mock.state.comments.length,
      workers: host.created.filter(c => c.agentPreset === 'superagent-worker').length,
      routerSessions: host.created.filter(c => c.agentPreset === 'superagent-router').length,
      planLlmCalls: host.llmCalls.length,
    }
  } finally {
    runtime.stop()
    await new Promise(resolve => mock.server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
}

const issue10 = {
  number: 10, title: '语音输入热键支持', body: '现有热键 Ctrl+Space 需要扩展', state: 'open',
  labels: [], html_url: 'http://local/fan56/demo/issues/10',
}
const updatePlan = {
  subRequirements: [{
    title: '补充热键冲突提示', mandate: '在语音输入热键冲突时显示提示', action: 'update', targetIssueId: 10,
    confidence: 0.95, reason: '同一 Issue 追加', dependsOn: [], parallelizable: true, files: ['src/hotkey.ts'],
  }],
}
const splitPlan = {
  subRequirements: [
    { title: '搜索排序', mandate: '修复搜索排序', action: 'create', confidence: 0.9, reason: '独立', dependsOn: [], parallelizable: true, files: ['src/search.ts'] },
    { title: '导出编码', mandate: '修复导出编码', action: 'create', confidence: 0.9, reason: '独立', dependsOn: [], parallelizable: true, files: ['src/export.ts'] },
  ],
}

const out = {
  lib: libEntry,
  updateScenario: await runScenario([issue10], updatePlan, {
    text: '补充：语音输入热键冲突时显示提示', targetSpec: 'gh:fan56/demo', issuePolicy: 'issue_only',
  }),
  splitScenario: await runScenario([], splitPlan, {
    text: '同时做两件事：修复搜索排序；修复导出编码', targetSpec: 'gh:fan56/demo', issuePolicy: 'auto',
  }),
}
console.log(JSON.stringify(out, null, 2))
