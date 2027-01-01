import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, cleanRouterReason } from '../lib/index.js'

function createHost() {
  const created = []
  const ensureAgent = (id) => ({ id, steer: async () => {}, followup: async () => {} })
  const state = {
    llmMode: 'json', // 'json' | 'throw'
    llmJson: null,
    llmError: '',
    lastPrompt: '',
    prompts: [],
    lastOptions: null,
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') {
        return {
          create: async ({ agentPreset }) => {
            const id = `sess_gh_${created.length + 1}`
            created.push({ id, agentPreset })
            return { sessionId: id }
          },
          rename: async () => ({}),
          selectModel: async () => ({}),
          resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
          cancel: () => {},
        }
      }
      if (name === 'workspaceRegistry') {
        return { create: async (cwd, n) => ({ id: `hw_${n}`, title: n, cwd }) }
      }
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'mock', name: 'Mock' }],
          listModels: async () => [{ id: 'm1', name: 'M1' }],
          stream: async function* (options) {
            state.lastOptions = options
            const messages = Array.isArray(options?.messages) ? options.messages : []
            state.lastPrompt = messages.map(m => (m?.content ?? []).map(p => p?.text ?? '').join('')).join('\n')
            state.prompts.push(state.lastPrompt)
            if (state.llmMode === 'throw') throw new Error(state.llmError || 'llm unavailable')
            yield { type: 'text-delta', text: JSON.stringify(state.llmJson) }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        }
      }
      return undefined
    },
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, state, created }
}

function seedRuntime(dir) {
  const host = createHost()
  const runtime = new SuperAgentRuntime(host.ctx, {
    stateDir: dir,
    routerProvider: 'mock',
    routerModel: 'm1',
    defaultWorktreeIsolation: false,
    decisionEnabled: false,
  })
  runtime.start()
  runtime.store.data.runtime.routerSessionId = 'router_mock'

  // Mirror the user's real state: GitLab monitors hold docs / topics / skills;
  // the target GitHub repo lives in githubRepos (plus a disabled GitHub repo).
  const glRepos = [
    { repo: 'docs', aliases: ['docs'] },
    { repo: 'fan56/dsh-topics-memory', aliases: ['fan56', 'dsh', 'topics', 'memory'] },
    { repo: 'fan56/skills', aliases: ['fan56', 'skills'] },
  ]
  for (const r of glRepos) {
    runtime.store.upsertGitLabRepo({
      repo: r.repo, localPath: path.join(dir, 'gl', r.repo.replace(/\W+/g, '_')), branch: 'main',
      enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: r.aliases,
    })
  }
  const ghSuperagent = path.join(dir, 'gh', 'dsh-superagent')
  mkdirSync(ghSuperagent, { recursive: true })
  runtime.store.upsertGitHubRepo({
    repo: 'fan56/dsh-superagent', localPath: ghSuperagent, branch: 'main',
    enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['fan56', 'dsh', 'superagent'],
  })
  runtime.store.upsertGitHubRepo({
    repo: 'fan56/disabled-gh-repo', localPath: path.join(dir, 'gh', 'disabled'), branch: 'main',
    enabled: false, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['disabled'],
  })

  const calls = { github: [], gitlab: [] }
  const origGh = runtime.handleSingleGitHubRepoRequest.bind(runtime)
  const origGl = runtime.handleSingleGitLabRepoRequest.bind(runtime)
  runtime.handleSingleGitHubRepoRequest = async (card, repoName) => {
    calls.github.push({ requestId: card.id, repoName })
    return await origGh(card, repoName)
  }
  runtime.handleSingleGitLabRepoRequest = async (card, repoName) => {
    calls.gitlab.push({ requestId: card.id, repoName })
    return await origGl(card, repoName)
  }
  return { host, runtime, calls }
}

test('cleanRouterReason trims boundary punctuation and collapses duplicates', () => {
  assert.equal(cleanRouterReason('可用仓库列表中未包含该仓库，无法确定目标仓库。'), '可用仓库列表中未包含该仓库，无法确定目标仓库')
  assert.equal(cleanRouterReason('，理由，，'), '理由')
  assert.equal(cleanRouterReason('  明确指向 SuperAgent。  '), '明确指向 SuperAgent')
  assert.equal(cleanRouterReason(''), '')
})

test('LLM candidate prompt includes enabled GitHub repos; keyword fallback routes dsh-SuperAgent to GitHub handler', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-repo-a-'))
  const { host, runtime, calls } = seedRuntime(dir)
  try {
    host.state.llmJson = {
      decision: 'clarify',
      repos: [],
      candidates: [],
      confidence: 0.4,
      reason: '需求指向 dsh-SuperAgent 的 ask user UI 重构，但可用仓库列表中未包含该仓库，无法确定目标仓库。',
    }
    const text = '重构一下 dsh-SuperAgent 的 ask user UI，现在有点乱。 应该和 dsh 的 ui 保持一致，我说的是 issue 里面的交互'
    const card = await runtime.submitRequest({ text, targetSpec: 'auto' })

    // LLM repo-matching prompt must list enabled GitHub + GitLab repos, never disabled ones.
    // (Downstream single-repo handling may issue further LLM calls, so inspect every captured prompt.)
    const repoPrompts = host.state.prompts.filter(p => p.includes('可用仓库列表：'))
    assert.equal(repoPrompts.length, 1, 'one repo-matching prompt expected')
    const repoPrompt = repoPrompts[0]
    assert.ok(repoPrompt.includes('fan56/dsh-superagent'), 'prompt should include GitHub repo')
    assert.ok(repoPrompt.includes('fan56/dsh-topics-memory'), 'prompt should include GitLab repo')
    assert.ok(!repoPrompt.includes('fan56/disabled-gh-repo'), 'prompt must exclude disabled repo')

    // LLM answered clarify/empty, but the explicit dsh-SuperAgent keyword uniquely hits the GitHub repo.
    assert.notEqual(card.state, 'clarifying')
    assert.deepEqual(card.targetRepos, ['fan56/dsh-superagent'])
    assert.equal(calls.github.length, 1)
    assert.equal(calls.github[0].repoName, 'fan56/dsh-superagent')
    assert.equal(calls.gitlab.length, 0)
    assert.ok(!String(card.routerNote ?? '').includes('未能匹配到已监控仓库'))
    assert.ok(runtime.store.data.evals.some(ev => ev.requestId === card.id && ev.rule === 'keyword-repo-match'))
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('bare SuperAgent keyword routes to GitHub even when LLM is unavailable', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-repo-b-'))
  const { host, runtime, calls } = seedRuntime(dir)
  try {
    host.state.llmMode = 'throw'
    const card = await runtime.submitRequest({ text: '重构 SuperAgent 的 ask user UI', targetSpec: 'auto' })
    assert.notEqual(card.state, 'clarifying')
    assert.deepEqual(card.targetRepos, ['fan56/dsh-superagent'])
    assert.equal(calls.github.length, 1)
    assert.equal(calls.gitlab.length, 0)
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('LLM single match on GitHub repo routes to GitHub handler and cleans trailing period from eval reason', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-repo-c-'))
  const { host, runtime, calls } = seedRuntime(dir)
  try {
    host.state.llmJson = {
      decision: 'single',
      repos: ['FAN56/DSH-SUPERAGENT'],
      candidates: [],
      confidence: 0.92,
      reason: '明确指向 SuperAgent。',
    }
    // Text deliberately has no repo leaf or alias substring so routing depends on the LLM choice.
    const card = await runtime.submitRequest({ text: '优化一下那个面板的交互布局', targetSpec: 'auto' })
    assert.notEqual(card.state, 'clarifying')
    assert.deepEqual(card.targetRepos, ['fan56/dsh-superagent'])
    assert.equal(calls.github.length, 1)
    assert.equal(calls.gitlab.length, 0)
    const ev = runtime.store.data.evals.find(e => e.requestId === card.id && e.rule === 'llm-repo-match')
    assert.ok(ev)
    assert.ok(!ev.reason.includes('。，'))
    assert.ok(!ev.reason.includes('，，'))
    assert.ok(ev.reason.includes('明确指向 SuperAgent）'))
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unmatched request stays clarifying with punctuation-clean routerNote', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-repo-d-'))
  const { host, runtime, calls } = seedRuntime(dir)
  try {
    host.state.llmJson = {
      decision: 'clarify',
      repos: [],
      candidates: [],
      confidence: 0.3,
      reason: '可用仓库列表中未包含该仓库，无法确定目标仓库。',
    }
    const card = await runtime.submitRequest({ text: '随便聊聊整体架构演进方向', targetSpec: 'auto' })
    assert.equal(card.state, 'clarifying')
    assert.deepEqual(card.repoClarifyCandidates, [])
    assert.equal(
      card.routerNote,
      'LLM 未能匹配到已监控仓库：可用仓库列表中未包含该仓库，无法确定目标仓库，请搜索仓库或选择新建项目/沙箱',
    )
    assert.ok(!card.routerNote.includes('。，'))
    assert.ok(!card.routerNote.includes('，，'))
    assert.equal(calls.github.length, 0)
    assert.equal(calls.gitlab.length, 0)
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('confirmRepoForRequest dispatches bare GitHub candidates to GitHub handler and gl: prefix to GitLab', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-repo-e-'))
  const { host, runtime, calls } = seedRuntime(dir)
  try {
    host.state.llmJson = {
      decision: 'clarify',
      repos: [],
      candidates: ['fan56/dsh-superagent', 'docs'],
      confidence: 0.4,
      reason: '两个候选仓库',
    }
    const card = await runtime.submitRequest({ text: '看下整体展示风格是否需要统一', targetSpec: 'auto' })
    assert.equal(card.state, 'clarifying')
    assert.ok(card.repoClarifyCandidates.includes('fan56/dsh-superagent'))
    assert.ok(card.repoClarifyCandidates.includes('docs'))

    await runtime.confirmRepoForRequest({ requestId: card.id, targets: ['fan56/dsh-superagent'] })
    assert.equal(card.repoClarifyCandidates, undefined)
    assert.equal(calls.github.length, 1)
    assert.equal(calls.github[0].repoName, 'fan56/dsh-superagent')
    assert.deepEqual(card.targetRepos, ['fan56/dsh-superagent'])
    assert.equal(calls.gitlab.length, 0)

    const card2 = await runtime.submitRequest({ text: '看下整体展示风格是否需要统一', targetSpec: 'auto' })
    assert.equal(card2.state, 'clarifying')
    await runtime.confirmRepoForRequest({ requestId: card2.id, targets: ['gl:docs'] })
    assert.equal(calls.gitlab.length, 1)
    assert.equal(calls.gitlab[0].repoName, 'docs')
    assert.equal(calls.github.length, 1)
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
