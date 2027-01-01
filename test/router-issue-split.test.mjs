import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime } from '../lib/index.js'

function createHost() {
  const agents = new Map()
  const created = []
  const prompts = []
  let seq = 0
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        steer: async (m) => { prompts.push({ kind: 'steer', id, msg: m }) },
        followup: async (m) => { prompts.push({ kind: 'followup', id, msg: m }) },
      })
    }
    return agents.get(id)
  }
  const controller = {
    create: async ({ agentPreset }) => {
      const id = `sess_${++seq}`
      created.push({ id, agentPreset })
      ensureAgent(id)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async () => ({}),
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    cancel: () => {},
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return { create: async (cwd, name) => ({ id: `hs_${name}`, title: name, cwd }) }
      if (name === 'llm') return undefined
      return undefined
    },
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, agents, created, prompts, ensureAgent }
}

function seedRuntime(dir) {
  const host = createHost()
  const runtime = new SuperAgentRuntime(host.ctx, {
    stateDir: dir, routerProvider: 'mock', routerModel: 'm1', maxConcurrentWorkers: 6, defaultWorktreeIsolation: false,
  })
  runtime.start()
  runtime.store.data.runtime.routerSessionId = 'router_t'
  host.ensureAgent('router_t')
  runtime.store.upsertWorkspace({
    id: 'ws_demo', name: 'demo', cwd: dir, description: 'demo', tags: [],
    defaultOrchestrator: false, maxConcurrency: 6, createdAt: 1, updatedAt: 1,
  })
  return { host, runtime }
}

test('explicit repo request is queued asynchronously: no synchronous split LLM, issue comment, or worker fan-out', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-split-a-'))
  const { host, runtime } = seedRuntime(dir)
  try {
    const card = await runtime.submitRequest({
      text: '同时处理三件事：修复搜索排序；修复导出编码；补齐设置页文案',
      targetSpec: 'gh:fan56/demo',
      issuePolicy: 'auto',
    })
    assert.ok(['queued', 'routing'].includes(card.routingStatus))
    assert.equal(card.disposition, 'pending')
    assert.equal(runtime.store.data.dispatches.length, 0, 'no synchronous Worker dispatch at intake')
    const workers = host.created.filter(c => c.agentPreset === 'superagent-worker')
    assert.equal(workers.length, 0)
    // Async Router batch carries no legacy split-plan instruction; routing happens via ticket tools.
    await runtime.pumpRouterQueue()
    const routerMsg = host.prompts.find(p => p.id === 'router_t')
    assert.ok(routerMsg)
    const text = JSON.stringify(routerMsg.msg)
    assert.ok(text.includes('superagent_create_ticket'))
    assert.ok(!text.includes('planRequirementSplitWithLlm'))
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Router create_ticket is idempotent per requestId and dispatches one Worker with ticket marker mandate', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-split-b-'))
  const { host, runtime } = seedRuntime(dir)
  try {
    const card = await runtime.submitRequest({ text: '实现导出编码修复', workspaceId: 'ws_demo' })
    const first = await runtime.createTicketFromRequestCard({
      requestId: card.id, title: '导出编码', repos: ['fan56/demo'], kindHint: 'execution', workspaceId: 'ws_demo', mandate: '实现导出编码修复',
    })
    assert.equal(first.ok, true)
    assert.equal(first.idempotent, false)
    const second = await runtime.createTicketFromRequestCard({ requestId: card.id, title: '重复标题', repos: ['fan56/demo'] })
    assert.equal(second.ok, true)
    assert.equal(second.idempotent, true)
    assert.equal(second.ticketId, first.ticketId)
    assert.equal(runtime.store.data.tickets.filter(t => t.origin.requestId === card.id).length, 1)
    const ticket = runtime.store.getTicket(first.ticketId)
    assert.equal(ticket.writeAccess, true)
    assert.equal(ticket.repos.includes('fan56/demo'), true)
    assert.equal(card.disposition, 'ticket')
    assert.equal(runtime.routerPump.inflight().length, 0, 'request resolved for the pump')
    const workerPrompt = host.prompts.find(p => p.kind === 'followup' && host.created.some(c => c.id === p.id && c.agentPreset === 'superagent-worker'))
    assert.ok(workerPrompt)
    const text = JSON.stringify(workerPrompt.msg)
    assert.ok(text.includes(`<!-- dsh-superagent:ticket=${ticket.id} -->`))
    assert.ok(!text.includes('track:'))
    assert.ok(!text.includes('SuperAgent-Track'))
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Router attach_ticket delivers the follow-up to the existing Ticket Worker without creating another Worker', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-split-c-'))
  const { host, runtime } = seedRuntime(dir)
  try {
    const card1 = await runtime.submitRequest({ text: '实现导出编码修复', workspaceId: 'ws_demo' })
    const created = await runtime.createTicketFromRequestCard({ requestId: card1.id, title: '导出编码', repos: ['fan56/demo'] })
    const ticketId = created.ticketId
    const workersBefore = host.created.filter(c => c.agentPreset === 'superagent-worker').length
    const card2 = await runtime.submitRequest({ text: '顺便把测试也补上', contextTicketId: ticketId })
    const attached = await runtime.attachRequestToTicket({ requestId: card2.id, ticketId, message: card2.text })
    assert.equal(attached.ok, true)
    assert.equal(attached.ticketId, ticketId)
    assert.equal(card2.disposition, 'attached')
    assert.equal(host.created.filter(c => c.agentPreset === 'superagent-worker').length, workersBefore, 'no duplicate Worker')
    const ticket = runtime.store.getTicket(ticketId)
    assert.ok((ticket.inputs ?? []).some(i => i.text.includes('把测试也补上')))
  } finally {
    runtime.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
