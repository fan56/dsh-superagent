import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, cleanRouterReason } from '../lib/index.js'

function createHost() {
  const created = []
  const followed = []
  const steered = []
  const ensureAgent = (id) => ({
    id,
    steer: async (m) => { steered.push({ id, m }) },
    followup: async (m) => { followed.push({ id, m }) },
  })
  const state = { llmStreams: 0 }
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
      if (name === 'workspaceRegistry') return { create: async (cwd, n) => ({ id: `hw_${n}`, title: n, cwd }) }
      if (name === 'llm') {
        return {
          listProviders: () => [{ id: 'mock', name: 'Mock' }],
          listModels: async () => [{ id: 'm1', name: 'M1' }],
          stream: async function* () { state.llmStreams += 1; await new Promise(() => {}) },
        }
      }
      return undefined
    },
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, state, created, followed, steered }
}

function seedRuntime(dir) {
  const host = createHost()
  const runtime = new SuperAgentRuntime(host.ctx, {
    stateDir: dir, routerProvider: 'mock', routerModel: 'm1', defaultWorktreeIsolation: false, decisionEnabled: true,
  })
  runtime.start()
  runtime.store.data.runtime.routerSessionId = 'router_mock'
  runtime.store.upsertGitLabRepo({
    repo: 'docs', localPath: path.join(dir, 'gl', 'docs'), branch: 'main',
    enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['docs'],
  })
  const ghSuperagent = path.join(dir, 'gh', 'dsh-superagent')
  mkdirSync(ghSuperagent, { recursive: true })
  runtime.store.upsertGitHubRepo({
    repo: 'fan56/dsh-superagent', localPath: ghSuperagent, branch: 'main',
    enabled: true, status: 'healthy', arrived24h: 24, filtered24h: 0, aliases: ['fan56', 'dsh', 'superagent'],
  })
  return { host, runtime }
}

test('cleanRouterReason trims boundary punctuation and collapses duplicates', () => {
  assert.equal(cleanRouterReason('可用仓库列表中未包含该仓库，无法确定目标仓库。'), '可用仓库列表中未包含该仓库，无法确定目标仓库')
  assert.equal(cleanRouterReason('，理由，，'), '理由')
  assert.equal(cleanRouterReason('  明确指向 SuperAgent。  '), '明确指向 SuperAgent')
  assert.equal(cleanRouterReason(''), '')
})

test('submitRequest with natural language is persisted immediately and never awaits an LLM repo-matching call', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-repo-a-'))
  const { host, runtime } = seedRuntime(dir)
  try {
    const started = Date.now()
    const card = await runtime.submitRequest({
      text: '重构一下 dsh-SuperAgent 的 ask user UI，现在有点乱。 应该和 dsh 的 ui 保持一致，我说的是 issue 里面的交互',
      targetSpec: 'auto',
    })
    assert.ok(Date.now() - started < 500, 'intake must return quickly without awaiting LLM')
    assert.equal(host.state.llmStreams, 0, 'no synchronous repo-matching/decision LLM awaits at intake')
    assert.ok(['queued', 'routing'].includes(card.routingStatus))
    assert.equal(runtime.store.data.requests.some(r => r.id === card.id), true)
    // The async Router batch is surfaced with the candidate repos/workspaces and routing tools.
    await runtime.pumpRouterQueue()
    const routerCall = host.followed.find(m => m.id === 'router_mock')
    assert.ok(routerCall, 'pre-existing Router session receives the batch prompt')
    const prompt = routerCall.m
    const text = JSON.stringify(prompt)
    assert.ok(text.includes('superagent_create_ticket'))
    assert.ok(text.includes('superagent_attach_ticket'))
    assert.ok(text.includes(card.id))
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a hanging Router LLM does not block submitRequest or intake bookkeeping', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-repo-b-'))
  const { host, runtime } = seedRuntime(dir)
  try {
    // Point the router at a different session whose followup never resolves (simulated LLM hang).
    runtime.store.data.runtime.routerSessionId = 'router_hanging'
    const cards = await Promise.all([
      runtime.submitRequest({ text: '优化一下那个面板的交互布局', targetSpec: 'auto' }),
      runtime.submitRequest({ text: '顺便看下另一个问题', targetSpec: 'auto' }),
    ])
    assert.equal(cards.length, 2)
    for (const c of cards) assert.ok(['queued', 'routing'].includes(c.routingStatus))
    assert.equal(host.state.llmStreams, 0)
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
