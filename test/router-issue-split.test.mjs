import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  SuperAgentRuntime,
  BOT_MARKER,
  MIN_UPDATE_CONFIDENCE,
  MAX_SPLIT_SUBTASKS,
  buildRequirementSplitPrompt,
  extractSplitPlanJson,
  normalizeRequirementSplitPlan,
  listGitHubIssues,
  listGitLabIssues,
  dispatchRpc,
} from '../lib/index.js'

function makeGitHubMock(initialIssues = []) {
  const state = {
    issues: initialIssues.map(i => ({ ...i })),
    nextIssueNumber: Math.max(100, ...initialIssues.map(i => Number(i.number) || 0)) + 1,
    createdIssues: [],
    comments: [],
    labelRequests: [],
    requests: [],
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url, 'http://127.0.0.1')
      state.requests.push({ method: req.method, path: url.pathname, query: url.search, auth: req.headers.authorization ?? '' })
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
            id: num,
            number: num,
            title: parsed.title ?? '',
            body: parsed.body ?? '',
            state: 'open',
            labels: (parsed.labels ?? []).map(name => ({ name })),
            html_url: `http://local/repos/fan56/demo/issues/${num}`,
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
        const parsed = JSON.parse(rawBody || '{}')
        state.labelRequests.push(parsed)
        res.end(JSON.stringify(parsed))
        return
      }

      if (url.pathname === '/api/v3/user') {
        res.end(JSON.stringify({ login: 'fan56', name: 'Owner' }))
        return
      }

      res.statusCode = 404
      res.end(JSON.stringify({ message: `unhandled ${req.method} ${url.pathname}` }))
    })
  })
  return { server, state }
}

function createFakeHost(getLlmResponse) {
  const agents = new Map()
  const created = []
  const prompts = []
  const llmCalls = []
  let seq = 0
  let pendingResponse = null

  const emitPrompt = (sessionId, kind, msg) => {
    const text = typeof msg === 'string' ? msg : JSON.stringify(msg)
    prompts.push({ sessionId, kind, text })
  }
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        steer: async (msg) => { emitPrompt(id, 'steer', msg) },
        followup: async (msg) => { emitPrompt(id, 'followup', msg) },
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
      const raw = pendingResponse !== null
        ? pendingResponse
        : (typeof getLlmResponse === 'function' ? getLlmResponse() : '{}')
      const text = typeof raw === 'string' ? raw : JSON.stringify(raw)
      pendingResponse = null
      yield { type: 'text-delta', text }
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
    ctx,
    created,
    prompts,
    llmCalls,
    setNextResponse: (value) => { pendingResponse = value },
  }
}

async function setupRuntime(initialIssues, llmResponse) {
  const mock = makeGitHubMock(initialIssues)
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-split-'))
  const host = createFakeHost(typeof llmResponse === 'function' ? llmResponse : () => llmResponse)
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
    githubRequireLabelOrMention: false,
  })
  await dispatchRpc(runtime, 'github/repo/upsert', { repo: 'fan56/demo', localPath: dir, branch: 'main' })
  return {
    mock,
    host,
    runtime,
    dir,
    async cleanup() {
      runtime.stop()
      await new Promise(resolve => mock.server.close(resolve))
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

test('split planner prompt includes existing issue context and strict schema fields', () => {
  const { systemPrompt, userPrompt } = buildRequirementSplitPrompt({
    text: '补充：语音输入热键冲突时给出提示',
    repo: 'fan56/demo',
    provider: 'github',
    issuePolicy: 'auto',
    requestedSkills: ['grilling'],
    existingIssues: [{
      repo: 'fan56/demo',
      iid: 10,
      title: '语音输入热键支持',
      body: '现有热键 Ctrl+Space 需要扩展',
      state: 'open',
      url: 'http://local/issues/10',
      provider: 'github',
      labels: ['feature'],
    }],
  })
  assert.match(systemPrompt, /targetIssueId/)
  assert.match(systemPrompt, /dependsOn/)
  assert.match(systemPrompt, /parallelizable/)
  assert.match(systemPrompt, /files/)
  assert.match(systemPrompt, /force_new/)
  assert.match(systemPrompt, /最多输出 4 个子项/)
  assert.match(userPrompt, /#10 \[open\] 语音输入热键支持/)
  assert.match(userPrompt, /现有热键 Ctrl\+Space 需要扩展/)
  assert.match(userPrompt, /Requested skills: grilling/)
  assert.match(userPrompt, /补充：语音输入热键冲突时给出提示/)
})

test('extractSplitPlanJson only accepts objects with non-empty subRequirements', () => {
  const fenced = '```json\n{"subRequirements":[{"title":"a","mandate":"do a"}]}\n```'
  assert.ok(extractSplitPlanJson(fenced))
  assert.equal(extractSplitPlanJson('{"decision":"single","repos":["fan56/demo"]}'), undefined)
  assert.equal(extractSplitPlanJson('not json at all'), undefined)
  assert.equal(extractSplitPlanJson('{"subRequirements":[]}'), undefined)
})

test('normalizeRequirementSplitPlan enforces update guardrails, coupling merges, and limits', () => {
  const existing = [
    { repo: 'fan56/demo', iid: 10, title: 'Feature A', state: 'open', url: 'http://local/issues/10', provider: 'github' },
    { repo: 'fan56/demo', iid: 8, title: 'Closed issue', state: 'closed', url: 'http://local/issues/8', provider: 'github' },
  ]
  const baseOpts = { text: 'do the thing', repo: 'fan56/demo', provider: 'github', existingIssues: existing }

  const validUpdate = normalizeRequirementSplitPlan({
    subRequirements: [{ title: '追加提示', mandate: '在已有 Feature A 上追加提示', action: 'update', targetIssueId: 10, confidence: 0.92, reason: '同一功能追加要求', dependsOn: [], parallelizable: true, files: ['src/a.ts'] }],
  }, baseOpts)
  assert.equal(validUpdate.kind, 'update_existing')
  assert.equal(validUpdate.subRequirements[0].action, 'update')
  assert.equal(validUpdate.subRequirements[0].targetIssueId, 10)
  assert.equal(validUpdate.adjustments.length, 0)
  assert.equal(MIN_UPDATE_CONFIDENCE, 0.7)

  const stringId = normalizeRequirementSplitPlan({
    subRequirements: [{ title: '追加', mandate: '补充', action: 'update', targetIssueId: '#10', confidence: 0.9, reason: '同一功能' }],
  }, baseOpts)
  assert.equal(stringId.subRequirements[0].action, 'update')
  assert.equal(stringId.subRequirements[0].targetIssueId, 10)

  const badId = normalizeRequirementSplitPlan({
    subRequirements: [{ title: '追加', mandate: '补充', action: 'update', targetIssueId: 99999, confidence: 0.99, reason: '看起来很相关' }],
  }, baseOpts)
  assert.equal(badId.kind, 'single_create')
  assert.equal(badId.subRequirements[0].action, 'create')
  assert.equal(badId.subRequirements[0].targetIssueId, undefined)
  assert.ok(badId.adjustments.some(a => a.includes('不存在')))

  const closedId = normalizeRequirementSplitPlan({
    subRequirements: [{ title: '追加', mandate: '补充', action: 'update', targetIssueId: 8, confidence: 0.99, reason: '旧 issue' }],
  }, baseOpts)
  assert.equal(closedId.subRequirements[0].action, 'create')
  assert.ok(closedId.adjustments.some(a => a.includes('已关闭')))

  const lowConf = normalizeRequirementSplitPlan({
    subRequirements: [{ title: '追加', mandate: '补充', action: 'update', targetIssueId: 10, confidence: 0.4, reason: '可能相关' }],
  }, baseOpts)
  assert.equal(lowConf.subRequirements[0].action, 'create')
  assert.ok(lowConf.adjustments.some(a => a.includes('低于阈值')))

  const noReason = normalizeRequirementSplitPlan({
    subRequirements: [{ title: '追加', mandate: '补充', action: 'update', targetIssueId: 10, confidence: 0.95, reason: '' }],
  }, baseOpts)
  assert.equal(noReason.subRequirements[0].action, 'create')
  assert.ok(noReason.adjustments.some(a => a.includes('缺少判断依据')))

  const forceNew = normalizeRequirementSplitPlan({
    subRequirements: [{ title: '追加', mandate: '补充', action: 'update', targetIssueId: 10, confidence: 0.95, reason: '同一功能' }],
  }, { ...baseOpts, issuePolicy: 'force_new' })
  assert.equal(forceNew.subRequirements[0].action, 'create')
  assert.ok(forceNew.adjustments.some(a => a.includes('force_new')))

  const independent = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: '改搜索', mandate: '修改搜索模块', action: 'create', confidence: 0.9, reason: '独立', dependsOn: [], parallelizable: true, files: ['src/search.ts'] },
      { title: '改导出', mandate: '修改导出模块', action: 'create', confidence: 0.9, reason: '独立', dependsOn: [], parallelizable: true, files: ['src/export.ts'] },
    ],
  }, baseOpts)
  assert.equal(independent.kind, 'parallel_split')
  assert.equal(independent.subRequirements.length, 2)
  assert.equal(independent.adjustments.length, 0)
  assert.ok(independent.subRequirements.every(u => u.parallelizable))

  const sharedFile = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'A', mandate: '第一部分', action: 'create', confidence: 0.9, reason: 'x', files: ['src/core.ts'] },
      { title: 'B', mandate: '第二部分', action: 'create', confidence: 0.9, reason: 'x', files: ['./src/core.ts'] },
    ],
  }, baseOpts)
  assert.equal(sharedFile.subRequirements.length, 1)
  assert.match(sharedFile.subRequirements[0].mandate, /第一部分/)
  assert.match(sharedFile.subRequirements[0].mandate, /第二部分/)
  assert.ok(sharedFile.adjustments.some(a => a.includes('文件重叠')))

  const dependency = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'API', mandate: '先写 API', action: 'create', confidence: 0.9, reason: 'x', dependsOn: [], files: ['src/api.ts'] },
      { title: 'UI', mandate: '再接入 UI', action: 'create', confidence: 0.9, reason: 'x', dependsOn: [0], parallelizable: false, files: ['src/ui.ts'] },
    ],
  }, baseOpts)
  assert.equal(dependency.subRequirements.length, 1)
  assert.ok(dependency.adjustments.some(a => a.includes('依赖')))
  assert.ok(dependency.subRequirements[0].mandate.indexOf('先写 API') < dependency.subRequirements[0].mandate.indexOf('再接入 UI'))

  const sameTarget = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: '补充1', mandate: '补充点一', action: 'update', targetIssueId: 10, confidence: 0.9, reason: '同一', files: ['src/a.ts'] },
      { title: '补充2', mandate: '补充点二', action: 'update', targetIssueId: 10, confidence: 0.95, reason: '同一', files: ['src/b.ts'] },
    ],
  }, baseOpts)
  assert.equal(sameTarget.subRequirements.length, 1)
  assert.equal(sameTarget.subRequirements[0].action, 'update')
  assert.equal(sameTarget.subRequirements[0].targetIssueId, 10)
  assert.ok(sameTarget.adjustments.some(a => a.includes('同一已有 Issue')))

  const badDeps = normalizeRequirementSplitPlan({
    subRequirements: [
      { title: 'A', mandate: 'A 任务', action: 'create', dependsOn: [0, 5, -1], files: ['src/a.ts'] },
      { title: 'B', mandate: 'B 任务', action: 'create', dependsOn: [], files: ['src/b.ts'] },
    ],
  }, baseOpts)
  assert.equal(badDeps.subRequirements.length, 2)
  assert.ok(badDeps.adjustments.some(a => a.includes('自依赖')))
  assert.ok(badDeps.adjustments.some(a => a.includes('非法依赖下标')))

  const overflow = normalizeRequirementSplitPlan({
    subRequirements: Array.from({ length: 5 }, (_, i) => ({
      title: `任务${i + 1}`,
      mandate: `独立内容 ${i + 1}`,
      action: 'create',
      files: [`src/f${i}.ts`],
    })),
  }, baseOpts)
  assert.ok(overflow.subRequirements.length <= MAX_SPLIT_SUBTASKS)
  assert.equal(overflow.subRequirements.length, 4)
  assert.ok(overflow.adjustments.some(a => a.includes('超过并行上限')))
  assert.match(overflow.subRequirements[3].mandate, /独立内容 5/)

  const invalid = normalizeRequirementSplitPlan({ decision: 'single' }, baseOpts)
  assert.equal(invalid.fallbackUsed, true)
  assert.equal(invalid.subRequirements.length, 1)
  assert.equal(invalid.subRequirements[0].action, 'create')
})

test('listGitHubIssues filters PRs and sends correct query and auth header', async () => {
  const mock = makeGitHubMock([
    { number: 1, title: 'Open issue', body: 'body', state: 'open', labels: [{ name: 'bug' }, 'feature'], html_url: 'http://local/issues/1', updated_at: '2027-01-01T00:00:00Z' },
    { number: 2, title: 'A PR', body: 'pr', state: 'open', labels: [], html_url: 'http://local/pull/2', pull_request: {} },
    { number: 3, title: 'Closed issue', body: '', state: 'closed', labels: [], updated_at: '2026-12-01T00:00:00Z' },
  ])
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  try {
    const list = await listGitHubIssues(
      { host: `http://127.0.0.1:${port}`, token: 'tok' },
      'fan56/demo',
      { state: 'open', perPage: 10 },
    )
    assert.equal(list.length, 2)
    assert.deepEqual(list.map(i => i.number), [1, 3])
    assert.equal(list[0].htmlUrl, 'http://local/issues/1')
    assert.deepEqual(list[0].labels, ['bug', 'feature'])
    assert.equal(list[1].htmlUrl, `http://127.0.0.1:${port}/fan56/demo/issues/3`)
    assert.ok(mock.state.requests.some(r => r.method === 'GET' && r.path === '/api/v3/repos/fan56/demo/issues' && r.query.includes('state=open') && r.query.includes('sort=updated') && r.query.includes('direction=desc') && r.query.includes('per_page=10') && r.auth === 'Bearer tok'))
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
  }
})

test('listGitLabIssues maps state=open to opened and normalizes GitLab issue fields', async () => {
  const seen = []
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    seen.push({ path: url.pathname, query: url.search, token: req.headers['private-token'] })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify([
      {
        iid: 7,
        title: 'GitLab issue',
        description: 'from gitlab',
        state: 'opened',
        labels: ['feature'],
        web_url: 'http://local/fan56/demo/-/issues/7',
        updated_at: '2027-01-01T00:00:00Z',
      },
    ]))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const list = await listGitLabIssues(
      { host: `http://127.0.0.1:${port}`, token: 'gltok', authMode: 'token' },
      'fan56/demo',
      { state: 'open', perPage: 5 },
    )
    assert.equal(list.length, 1)
    assert.equal(list[0].iid, 7)
    assert.equal(list[0].description, 'from gitlab')
    assert.equal(list[0].webUrl, 'http://local/fan56/demo/-/issues/7')
    assert.deepEqual(list[0].labels, ['feature'])
    assert.equal(seen.length, 1)
    assert.equal(seen[0].token, 'gltok')
    assert.ok(seen[0].path.includes('projects/'))
    assert.ok(seen[0].query.includes('state=opened'))
    assert.ok(seen[0].query.includes('order_by=updated_at'))
    assert.ok(seen[0].query.includes('sort=desc'))
    assert.ok(seen[0].query.includes('per_page=5'))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('runtime scenario a: explicit update appends a comment to the existing issue and reuses its track', async () => {
  const setup = await setupRuntime([
    {
      number: 10,
      title: '语音输入热键支持',
      body: '现有热键 Ctrl+Space 需要扩展',
      state: 'open',
      labels: [{ name: 'feature' }],
      html_url: 'http://local/issues/10',
      user: { login: 'fan56', type: 'User' },
    },
  ], {
    subRequirements: [{
      title: '补充热键冲突提示',
      mandate: '在语音输入热键冲突时显示提示',
      action: 'update',
      targetIssueId: 10,
      confidence: 0.95,
      reason: '明确是在语音输入热键 Issue 上追加提示要求',
      dependsOn: [],
      parallelizable: true,
      files: ['src/hotkey.ts'],
    }],
  })
  try {
    const { runtime, mock, host } = setup
    const card = await runtime.submitRequest({
      text: '补充：语音输入热键冲突时显示提示',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'issue_only',
    })
    assert.equal(card.state, 'done')
    assert.ok(card.issueRefs?.includes('fan56/demo#10'))
    assert.match(card.routerNote, /追加到已有 Issue/)
    assert.equal(mock.state.createdIssues.length, 0)
    assert.equal(mock.state.comments.length, 1)
    assert.equal(mock.state.comments[0].number, 10)
    assert.match(mock.state.comments[0].body, /在语音输入热键冲突时显示提示/)
    assert.ok(mock.state.comments[0].body.includes(BOT_MARKER))
    assert.ok(runtime.store.data.evals.some(ev => ev.requestId === card.id && ev.rule === 'router-issue-update'))
    assert.ok(runtime.store.data.tracks.some(t => t.issues.some(i => i.iid === 10)))
    assert.equal(host.llmCalls.length, 1)
    assert.match(host.llmCalls[0].system, /targetIssueId/)
    assert.ok(JSON.stringify(host.llmCalls[0].messages).includes('语音输入热键支持'))
    assert.ok(JSON.stringify(host.llmCalls[0].messages).includes('#10'))

    // Auto policy update on the same existing issue: still no duplicate new issue; no linked session yet -> one worker dispatched.
    host.setNextResponse({
      subRequirements: [{
        title: '补充冲突日志',
        mandate: '再追加：记录热键冲突日志',
        action: 'update',
        targetIssueId: 10,
        confidence: 0.9,
        reason: '同一语音输入热键 Issue 的继续补充',
        dependsOn: [],
        parallelizable: true,
        files: ['src/hotkey.ts'],
      }],
    })
    const card2 = await runtime.submitRequest({
      text: '再追加：记录热键冲突日志',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'auto',
    })
    assert.equal(mock.state.createdIssues.length, 0)
    assert.equal(mock.state.comments.length, 2)
    assert.ok(card2.issueRefs?.includes('fan56/demo#10'))
    assert.equal(card2.state, 'in_progress')
    const workers = host.created.filter(c => c.agentPreset === 'superagent-worker')
    assert.equal(workers.length, 1)
    assert.ok(runtime.store.data.dispatches.some(d => d.requestId === card2.id))
  } finally {
    await setup.cleanup()
  }
})

test('runtime scenario b: independent sub-requirements create separate issues and run workers in parallel', async () => {
  const plan = {
    subRequirements: [
      { title: '修复搜索排序', mandate: '修复搜索结果的排序逻辑', action: 'create', confidence: 0.9, reason: '独立模块', dependsOn: [], parallelizable: true, files: ['src/search.ts'] },
      { title: '修复导出编码', mandate: '修复 CSV 导出的编码问题', action: 'create', confidence: 0.9, reason: '独立模块', dependsOn: [], parallelizable: true, files: ['src/export.ts'] },
      { title: '补齐设置页文案', mandate: '补齐设置页的中文文案', action: 'create', confidence: 0.9, reason: '独立模块', dependsOn: [], parallelizable: true, files: ['src/settings.ts'] },
    ],
  }
  const setup = await setupRuntime([], plan)
  try {
    const { runtime, mock, host } = setup
    const card = await runtime.submitRequest({
      text: '同时处理三件事：修复搜索排序；修复导出编码；补齐设置页文案',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'auto',
    })
    assert.equal(mock.state.createdIssues.length, 3)
    assert.deepEqual(mock.state.createdIssues.map(i => i.title).sort(), ['修复导出编码', '修复搜索排序', '补齐设置页文案'].sort())
    assert.equal(mock.state.comments.length, 0)
    assert.equal(card.issueRefs?.length, 3)
    assert.equal(card.state, 'in_progress')
    const tracks = runtime.store.data.tracks.filter(t => t.issues.length === 1)
    assert.equal(tracks.length, 3)
    assert.equal(new Set(tracks.map(t => t.id)).size, 3)
    const dispatches = runtime.store.data.dispatches.filter(d => d.requestId === card.id)
    assert.equal(dispatches.length, 3)
    const workers = host.created.filter(c => c.agentPreset === 'superagent-worker')
    assert.equal(workers.length, 3)
    const followups = host.prompts.filter(p => p.kind === 'followup' && workers.some(w => w.id === p.sessionId))
    assert.equal(followups.length, 3)
    for (const text of ['修复搜索结果的排序逻辑', '修复 CSV 导出的编码问题', '补齐设置页的中文文案']) {
      assert.ok(followups.some(p => p.text.includes(text)))
    }
    assert.ok(runtime.store.data.evals.some(ev => ev.requestId === card.id && ev.rule === 'router-split-plan'))

    // issue_only parallel creation: 2 more independent issues, no new worker sessions.
    host.setNextResponse({
      subRequirements: [
        { title: '更新 README', mandate: '更新 README 安装说明', action: 'create', confidence: 0.9, reason: '独立', dependsOn: [], parallelizable: true, files: ['README.md'] },
        { title: '更新 LICENSE', mandate: '澄清 LICENSE 许可说明', action: 'create', confidence: 0.9, reason: '独立', dependsOn: [], parallelizable: true, files: ['LICENSE'] },
      ],
    })
    const workersBefore = host.created.filter(c => c.agentPreset === 'superagent-worker').length
    const card2 = await runtime.submitRequest({
      text: '另做两件事：更新 README 安装说明；澄清 LICENSE 许可说明',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'issue_only',
    })
    assert.equal(card2.state, 'done')
    assert.equal(mock.state.createdIssues.length, 5)
    assert.equal(card2.issueRefs?.length, 2)
    assert.equal(host.created.filter(c => c.agentPreset === 'superagent-worker').length, workersBefore)
  } finally {
    await setup.cleanup()
  }
})

test('runtime scenario c: strongly coupled / file-overlapping sub-requirements are not hard-split', async () => {
  const setup = await setupRuntime([], {
    subRequirements: [
      { title: '核心状态机', mandate: '重构核心状态机的转换规则', action: 'create', confidence: 0.9, reason: '有依赖', dependsOn: [], parallelizable: true, files: ['src/core.ts'] },
      { title: '状态机调用方', mandate: '同步调整状态机调用方的处理', action: 'create', confidence: 0.9, reason: '有依赖', dependsOn: [], parallelizable: true, files: ['src/core.ts'] },
    ],
  })
  try {
    const { runtime, mock, host } = setup
    const card = await runtime.submitRequest({
      text: '重构核心状态机，并同步调整调用方',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'force_new',
    })
    assert.equal(mock.state.createdIssues.length, 1)
    assert.match(mock.state.createdIssues[0].body, /重构核心状态机的转换规则/)
    assert.match(mock.state.createdIssues[0].body, /同步调整状态机调用方的处理/)
    assert.equal(runtime.store.data.tracks.length, 1)
    const workers = host.created.filter(c => c.agentPreset === 'superagent-worker')
    assert.equal(workers.length, 1)
    assert.match(card.routerNote, /确定性校验调整 1 处/)
    const followup = host.prompts.find(p => p.kind === 'followup' && workers.some(w => w.id === p.sessionId))
    assert.ok(followup.text.includes('重构核心状态机的转换规则'))
    assert.ok(followup.text.includes('同步调整状态机调用方的处理'))
  } finally {
    await setup.cleanup()
  }
})

test('runtime scenario d: nonexistent targetIssueId, low confidence, and unexpected JSON fall back safely', async () => {
  const setup = await setupRuntime([
    {
      number: 10,
      title: '已有功能',
      body: '已有描述',
      state: 'open',
      labels: [],
      html_url: 'http://local/issues/10',
      user: { login: 'fan56', type: 'User' },
    },
  ], {
    subRequirements: [{
      title: '不存在的更新',
      mandate: '尝试更新不存在的 issue',
      action: 'update',
      targetIssueId: 99999,
      confidence: 0.99,
      reason: '模型误判',
      dependsOn: [],
      parallelizable: true,
      files: [],
    }],
  })
  try {
    const { runtime, mock, host } = setup
    const card1 = await runtime.submitRequest({
      text: '尝试更新不存在的 issue',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'issue_only',
    })
    assert.equal(mock.state.comments.length, 0)
    assert.equal(mock.state.comments.filter(c => c.number === 99999).length, 0)
    assert.equal(mock.state.createdIssues.length, 1)
    assert.equal(card1.state, 'done')
    assert.match(card1.routerNote, /确定性校验调整/)

    host.setNextResponse({
      subRequirements: [{
        title: '低置信更新',
        mandate: '低置信补充',
        action: 'update',
        targetIssueId: 10,
        confidence: 0.2,
        reason: '可能相关',
        dependsOn: [],
        parallelizable: true,
        files: [],
      }],
    })
    const card2 = await runtime.submitRequest({
      text: '低置信补充',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'issue_only',
    })
    assert.equal(mock.state.comments.length, 0)
    assert.equal(mock.state.createdIssues.length, 2)
    assert.equal(card2.state, 'done')

    host.setNextResponse('{"decision":"single","repos":["fan56/demo"],"candidates":[],"confidence":0.9,"reason":"不是拆分计划"}')
    const card3 = await runtime.submitRequest({
      text: '普通单一新需求',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'auto',
    })
    assert.equal(mock.state.createdIssues.length, 2)
    assert.equal(mock.state.comments.length, 0)
    assert.equal(card3.state, 'routing')
    assert.ok(host.created.some(c => c.agentPreset === 'superagent-router'))
    assert.equal(host.llmCalls.length, 3)
    const routerPrompt = host.prompts.find(p => p.kind === 'followup' && host.created.some(c => c.agentPreset === 'superagent-router' && c.id === p.sessionId))
    assert.ok(routerPrompt)
  } finally {
    await setup.cleanup()
  }
})
