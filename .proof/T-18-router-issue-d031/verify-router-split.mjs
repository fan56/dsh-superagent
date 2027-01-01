import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SuperAgentRuntime,
  BOT_MARKER,
  buildRequirementSplitPrompt,
  extractSplitPlanJson,
  normalizeRequirementSplitPlan,
  dispatchRpc,
} from '../../lib/index.js'

const here = path.dirname(fileURLToPath(import.meta.url))
const results = []
const check = (id, condition, detail) => {
  results.push({ id, pass: Boolean(condition), detail })
  console.log(`${condition ? 'PASS' : 'FAIL'} ${id} — ${detail}`)
}

function makeGitHubMock(initialIssues = []) {
  const state = {
    issues: initialIssues.map(i => ({ ...i })),
    nextIssueNumber: Math.max(100, ...initialIssues.map(i => Number(i.number) || 0)) + 1,
    createdIssues: [],
    comments: [],
    requests: [],
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url, 'http://127.0.0.1')
      state.requests.push({ method: req.method, path: url.pathname, query: url.search })
      res.setHeader('content-type', 'application/json')
      const commentsMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname)
      if (commentsMatch) {
        const num = Number(commentsMatch[2])
        if (req.method === 'GET') {
          res.end(JSON.stringify(state.comments.filter(c => c.number === num).map((c, i) => ({ id: 500 + i, body: c.body }))))
          return
        }
        if (req.method === 'POST') {
          const parsed = JSON.parse(rawBody || '{}')
          state.comments.push({ number: num, body: parsed.body })
          res.end(JSON.stringify({ id: 900 + state.comments.length, body: parsed.body }))
          return
        }
      }
      const issuesMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (issuesMatch) {
        if (req.method === 'GET') {
          res.end(JSON.stringify(state.issues))
          return
        }
        if (req.method === 'POST') {
          const parsed = JSON.parse(rawBody || '{}')
          const num = state.nextIssueNumber++
          const issue = {
            id: num, number: num, title: parsed.title ?? '', body: parsed.body ?? '', state: 'open',
            labels: (parsed.labels ?? []).map(name => ({ name })),
            html_url: `http://local/fan56/demo/issues/${num}`,
            user: { login: 'fan56', type: 'User' },
          }
          state.issues.push(issue)
          state.createdIssues.push({ number: num, title: issue.title, body: issue.body, labels: parsed.labels ?? [] })
          res.end(JSON.stringify({ id: num, number: num, title: issue.title, state: 'open', html_url: issue.html_url }))
          return
        }
      }
      const labelsMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/labels$/.exec(url.pathname)
      if (labelsMatch && req.method === 'POST') {
        res.end(rawBody || '{}')
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: `unhandled ${req.method} ${url.pathname}` }))
    })
  })
  return { server, state }
}

function createFakeHost() {
  const agents = new Map()
  const created = []
  const prompts = []
  const llmCalls = []
  const toolSets = new Map()
  let seq = 0
  let nextResponse = '{}'
  const record = (sessionId, kind, msg) => {
    prompts.push({ sessionId, kind, text: typeof msg === 'string' ? msg : JSON.stringify(msg) })
  }
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      const tools = new Map()
      toolSets.set(id, tools)
      agents.set(id, {
        id,
        ctx: {
          tools: {
            register(def) {
              tools.set(def.name, def)
              return () => { tools.delete(def.name) }
            },
          },
        },
        steer: async (msg) => record(id, 'steer', msg),
        followup: async (msg) => record(id, 'followup', msg),
      })
    }
    return agents.get(id)
  }
  const controller = {
    create: async (opts = {}) => {
      const id = `sess_${++seq}`
      created.push({ id, ...opts })
      ensureAgent(id)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async () => ({}),
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    cancel: () => {},
  }
  const llm = {
    listProviders: () => [{ id: 'mock', name: 'Mock' }],
    listModels: async () => [{ id: 'm1', name: 'M1' }],
    stream: async function* (opts) {
      llmCalls.push({ system: opts.system, messages: opts.messages, maxTokens: opts.maxTokens })
      const raw = nextResponse
      nextResponse = null
      yield { type: 'text-delta', text: typeof raw === 'string' ? raw : JSON.stringify(raw) }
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
  return {
    ctx, created, prompts, llmCalls, toolSets,
    setNext: (value) => { nextResponse = value },
  }
}

async function setup(initialIssues = []) {
  const mock = makeGitHubMock(initialIssues)
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-proof-split-'))
  const host = createFakeHost()
  const runtime = new SuperAgentRuntime(host.ctx, {
    stateDir: dir,
    maxConcurrentWorkers: 8,
    defaultWorktreeIsolation: false,
    routerProvider: 'mock',
    routerModel: 'm1',
  })
  runtime.start()
  await dispatchRpc(runtime, 'github/token/set', { token: 'tok' })
  await dispatchRpc(runtime, 'config/update', {
    githubEnabled: true,
    githubHost: `http://127.0.0.1:${port}`,
    githubUsername: 'fan56',
  })
  await dispatchRpc(runtime, 'github/repo/upsert', { repo: 'fan56/demo', localPath: dir, branch: 'main' })
  return {
    runtime, host, mock,
    async cleanup() {
      runtime.stop()
      await new Promise(resolve => mock.server.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const existing10 = {
  number: 10,
  title: '语音输入热键支持',
  body: '现有热键 Ctrl+Space 需要扩展',
  state: 'open',
  labels: [{ name: 'feature' }],
  html_url: 'http://local/fan56/demo/issues/10',
  user: { login: 'fan56', type: 'User' },
}

// Static prompt/guardrail checks
{
  const prompt = buildRequirementSplitPrompt({
    text: '补充热键冲突提示',
    repo: 'fan56/demo',
    provider: 'github',
    existingIssues: [{ repo: 'fan56/demo', iid: 10, title: existing10.title, body: existing10.body, state: 'open', url: existing10.html_url, provider: 'github', labels: ['feature'] }],
  })
  check('A-prompt', ['targetIssueId', 'dependsOn', 'parallelizable', 'files', 'force_new'].every(k => prompt.systemPrompt.includes(k)) && prompt.userPrompt.includes('#10 [open] 语音输入热键支持') && prompt.userPrompt.includes('现有热键 Ctrl+Space 需要扩展'), 'prompt contains schema fields + issue #10 title/body context')
  check('A-json', extractSplitPlanJson('{"subRequirements":[{"mandate":"x"}]}') !== undefined && extractSplitPlanJson('{"decision":"single"}') === undefined, 'only subRequirements JSON accepted; unrelated JSON rejected')
  const noTarget = normalizeRequirementSplitPlan({
    subRequirements: [{ mandate: '补充', action: 'update', targetIssueId: 99999, confidence: 0.99, reason: '猜测' }],
  }, { text: '补充', repo: 'fan56/demo', provider: 'github', existingIssues: [{ repo: 'fan56/demo', iid: 10, title: 'x', state: 'open', url: 'http://x', provider: 'github' }] })
  check('A-invalid-id', noTarget.subRequirements[0].action === 'create' && noTarget.subRequirements[0].targetIssueId === undefined && noTarget.adjustments.some(a => a.includes('不存在')), 'nonexistent targetIssueId downgraded to create')
  const lowConf = normalizeRequirementSplitPlan({
    subRequirements: [{ mandate: '补充', action: 'update', targetIssueId: 10, confidence: 0.4, reason: '可能' }],
  }, { text: '补充', repo: 'fan56/demo', provider: 'github', existingIssues: [{ repo: 'fan56/demo', iid: 10, title: 'x', state: 'open', url: 'http://x', provider: 'github' }] })
  check('A-low-conf', lowConf.subRequirements[0].action === 'create' && lowConf.adjustments.some(a => a.includes('低于阈值')), 'low confidence update downgraded to create')
}

// Scenario A: update existing issue
{
  const s = await setup([existing10])
  try {
    s.host.setNext({
      subRequirements: [{
        title: '补充热键冲突提示', mandate: '在语音输入热键冲突时显示提示', action: 'update',
        targetIssueId: 10, confidence: 0.95, reason: '明确是在语音输入热键 Issue 上追加要求',
        dependsOn: [], parallelizable: true, files: ['src/hotkey.ts'],
      }],
    })
    const card = await s.runtime.submitRequest({
      text: '补充：语音输入热键冲突时显示提示', targetSpec: 'gh:fan56/demo', issuePolicy: 'issue_only',
    })
    check('A-update',
      card.state === 'done' && card.issueRefs?.includes('fan56/demo#10') && s.mock.state.createdIssues.length === 0 && s.mock.state.comments.length === 1 && s.mock.state.comments[0].number === 10 && s.mock.state.comments[0].body.includes('语音输入热键冲突时显示提示') && s.mock.state.comments[0].body.includes(BOT_MARKER) && s.runtime.store.data.evals.some(e => e.rule === 'router-issue-update') && s.host.llmCalls.length === 1 && JSON.stringify(s.host.llmCalls[0].messages).includes('语音输入热键支持'),
      `state=${card.state} createdIssues=${s.mock.state.createdIssues.length} comments=${s.mock.state.comments.length} llmCalls=${s.host.llmCalls.length} refs=${JSON.stringify(card.issueRefs)}`)
    s.host.setNext({
      subRequirements: [{
        title: '补充冲突日志', mandate: '再追加：记录热键冲突日志', action: 'update',
        targetIssueId: 10, confidence: 0.9, reason: '同一 Issue 继续补充',
        dependsOn: [], parallelizable: true, files: ['src/hotkey.ts'],
      }],
    })
    const card2 = await s.runtime.submitRequest({
      text: '再追加：记录热键冲突日志', targetSpec: 'gh:fan56/demo', issuePolicy: 'auto',
    })
    const workers = s.host.created.filter(c => c.agentPreset === 'superagent-worker')
    check('A-auto-update-reuse',
      s.mock.state.createdIssues.length === 0 && s.mock.state.comments.length === 2 && workers.length === 1 && card2.state === 'in_progress' && card2.issueRefs?.includes('fan56/demo#10'),
      `createdIssues=${s.mock.state.createdIssues.length} comments=${s.mock.state.comments.length} workers=${workers.length} state=${card2.state}`)
  } finally {
    await s.cleanup()
  }
}

// Scenario B: independent parallel split
{
  const s = await setup([])
  try {
    s.host.setNext({
      subRequirements: [
        { title: '修复搜索排序', mandate: '修复搜索结果的排序逻辑', action: 'create', confidence: 0.9, reason: '独立模块', dependsOn: [], parallelizable: true, files: ['src/search.ts'] },
        { title: '修复导出编码', mandate: '修复 CSV 导出的编码问题', action: 'create', confidence: 0.9, reason: '独立模块', dependsOn: [], parallelizable: true, files: ['src/export.ts'] },
        { title: '补齐设置页文案', mandate: '补齐设置页的中文文案', action: 'create', confidence: 0.9, reason: '独立模块', dependsOn: [], parallelizable: true, files: ['src/settings.ts'] },
      ],
    })
    const card = await s.runtime.submitRequest({
      text: '同时处理三件事：修复搜索排序；修复导出编码；补齐设置页文案',
      targetSpec: 'gh:fan56/demo', issuePolicy: 'auto',
    })
    const workers = s.host.created.filter(c => c.agentPreset === 'superagent-worker')
    const dispatches = s.runtime.store.data.dispatches.filter(d => d.requestId === card.id)
    const tracks = s.runtime.store.data.tracks.filter(t => t.issues.length === 1)
    check('B-parallel-split',
      s.mock.state.createdIssues.length === 3 && s.mock.state.comments.length === 0 && card.issueRefs?.length === 3 && card.state === 'in_progress' && workers.length === 3 && dispatches.length === 3 && tracks.length === 3 && new Set(tracks.map(t => t.issues[0].iid)).size === 3,
      `createdIssues=${s.mock.state.createdIssues.length} tracks=${tracks.length} dispatches=${dispatches.length} workers=${workers.length} state=${card.state} refs=${JSON.stringify(card.issueRefs)}`)
    const followups = s.host.prompts.filter(p => p.kind === 'followup' && workers.some(w => w.id === p.sessionId))
    check('B-worker-mandates',
      followups.length === 3 && ['修复搜索结果的排序逻辑', '修复 CSV 导出的编码问题', '补齐设置页的中文文案'].every(t => followups.some(p => p.text.includes(t))),
      `worker followups=${followups.length}; each carries one distinct mandate`)
    s.host.setNext({
      subRequirements: [
        { title: '更新 README', mandate: '更新 README 安装说明', action: 'create', confidence: 0.9, reason: '独立', dependsOn: [], parallelizable: true, files: ['README.md'] },
        { title: '更新 LICENSE', mandate: '澄清 LICENSE 许可说明', action: 'create', confidence: 0.9, reason: '独立', dependsOn: [], parallelizable: true, files: ['LICENSE'] },
      ],
    })
    const card2 = await s.runtime.submitRequest({
      text: '另做两件事：更新 README 安装说明；澄清 LICENSE 许可说明',
      targetSpec: 'gh:fan56/demo', issuePolicy: 'issue_only',
    })
    check('B-issue-only',
      card2.state === 'done' && s.mock.state.createdIssues.length === 5 && card2.issueRefs?.length === 2 && s.host.created.filter(c => c.agentPreset === 'superagent-worker').length === 3,
      `issue_only createdIssues=${s.mock.state.createdIssues.length} refs=${JSON.stringify(card2.issueRefs)} workers=${s.host.created.filter(c => c.agentPreset === 'superagent-worker').length}`)
  } finally {
    await s.cleanup()
  }
}

// Scenario C: strongly coupled requirements stay combined
{
  const s = await setup([])
  try {
    s.host.setNext({
      subRequirements: [
        { title: '核心状态机', mandate: '重构核心状态机的转换规则', action: 'create', confidence: 0.9, reason: '有依赖', dependsOn: [], parallelizable: true, files: ['src/core.ts'] },
        { title: '状态机调用方', mandate: '同步调整状态机调用方的处理', action: 'create', confidence: 0.9, reason: '有依赖', dependsOn: [], parallelizable: true, files: ['./src/core.ts'] },
      ],
    })
    const card = await s.runtime.submitRequest({
      text: '重构核心状态机，并同步调整调用方', targetSpec: 'gh:fan56/demo', issuePolicy: 'force_new',
    })
    const workers = s.host.created.filter(c => c.agentPreset === 'superagent-worker')
    const followup = s.host.prompts.find(p => p.kind === 'followup' && workers.some(w => w.id === p.sessionId))
    check('C-coupled-merge',
      s.mock.state.createdIssues.length === 1 && s.mock.state.createdIssues[0].body.includes('重构核心状态机的转换规则') && s.mock.state.createdIssues[0].body.includes('同步调整状态机调用方的处理') && s.runtime.store.data.tracks.length === 1 && workers.length === 1 && followup.text.includes('同步调整状态机调用方的处理') && card.routerNote.includes('确定性校验调整 1 处'),
      `createdIssues=${s.mock.state.createdIssues.length} tracks=${s.runtime.store.data.tracks.length} workers=${workers.length} note=${card.routerNote}`)
  } finally {
    await s.cleanup()
  }
}

// Scenario D: pathological LLM output fallback
{
  const s = await setup([existing10])
  try {
    s.host.setNext({
      subRequirements: [{ title: '不存在更新', mandate: '尝试更新不存在的 Issue', action: 'update', targetIssueId: 99999, confidence: 0.99, reason: '模型误判', dependsOn: [], parallelizable: true, files: [] }],
    })
    const card1 = await s.runtime.submitRequest({ text: '尝试更新不存在的 Issue', targetSpec: 'gh:fan56/demo', issuePolicy: 'issue_only' })
    check('D-bad-id-fallback',
      s.mock.state.comments.filter(c => c.number === 99999).length === 0 && s.mock.state.comments.length === 0 && s.mock.state.createdIssues.length === 1 && card1.state === 'done' && card1.routerNote.includes('确定性校验调整'),
      `comments=${s.mock.state.comments.length} createdIssues=${s.mock.state.createdIssues.length} note=${card1.routerNote}`)
    s.host.setNext({
      subRequirements: [{ title: '低置信更新', mandate: '低置信补充', action: 'update', targetIssueId: 10, confidence: 0.2, reason: '可能相关', dependsOn: [], parallelizable: true, files: [] }],
    })
    const card2 = await s.runtime.submitRequest({ text: '低置信补充', targetSpec: 'gh:fan56/demo', issuePolicy: 'issue_only' })
    check('D-low-conf-fallback',
      s.mock.state.comments.length === 0 && s.mock.state.createdIssues.length === 2 && card2.state === 'done',
      `comments=${s.mock.state.comments.length} createdIssues=${s.mock.state.createdIssues.length}`)
    s.host.setNext('{"decision":"single","repos":["fan56/demo"],"candidates":[],"confidence":0.9,"reason":"非拆分 JSON"}')
    const card3 = await s.runtime.submitRequest({ text: '普通单一新需求', targetSpec: 'gh:fan56/demo', issuePolicy: 'auto' })
    check('D-invalid-json-router-fallback',
      s.mock.state.createdIssues.length === 2 && s.mock.state.comments.length === 0 && card3.state === 'routing' && s.host.created.some(c => c.agentPreset === 'superagent-router'),
      `createdIssues=${s.mock.state.createdIssues.length} routerSessions=${s.host.created.filter(c => c.agentPreset === 'superagent-router').length} state=${card3.state}`)
    const routerAgent = s.host.created.find(c => c.agentPreset === 'superagent-router')
    const toolCount = s.host.toolSets.get(routerAgent.id)?.size ?? 0
    check('D-router-tool-count', toolCount === 9, `router scoped tools=${toolCount}`)
  } finally {
    await s.cleanup()
  }
}

const passed = results.filter(r => r.pass).length
console.log(`SUMMARY ${passed}/${results.length} PASS`)
writeFileSync(path.join(here, 'assertions.json'), JSON.stringify({ total: results.length, passed, results }, null, 2))
if (passed !== results.length) process.exit(1)
