import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime } from '../lib/index.js'

function createFakeHost() {
  const listeners = new Map()
  const agents = new Map()
  let seq = 0
  const calls = {
    created: [],
    selectedModels: [],
    steered: [],
    followedUp: [],
    cancelled: [],
  }

  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        steer: async (msg) => { calls.steered.push({ id, msg }) },
        followup: async (msg) => { calls.followedUp.push({ id, msg }) },
      })
    }
    return agents.get(id)
  }

  const controller = {
    create: async ({ agentPreset }) => {
      const id = `sess_${++seq}`
      calls.created.push({ id, agentPreset })
      ensureAgent(id)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async (req) => {
      calls.selectedModels.push(req)
      return { selected: req }
    },
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    cancel: ({ sessionId }) => { calls.cancelled.push(String(sessionId)) },
  }

  const wsRegistry = {
    create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }),
  }

  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return wsRegistry
      return undefined
    },
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {}
    },
    logger: { info: () => {} },
  }

  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) {
      fn(...args)
    }
  }

  return { ctx, calls, emit, ensureAgent }
}

test('attachToSession steers running session without creating duplicates and resumes idle session', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-route-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 2 })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_1', name: 'repo', cwd: dir, description: 'main repo', tags: [],
      defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })

    runtime.store.addRequest({
      id: 'req_1', text: 'initial task', mode: 'fast', state: 'routing',
      createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    const d1 = await runtime.dispatchTask({
      requestId: 'req_1', workspaceId: 'ws_1', title: 'Task A', mandate: 'do A', mode: 'new',
    })
    assert.equal(d1.ok, true)
    assert.equal(d1.queued, false)
    assert.equal(host.calls.created.length, 1)
    assert.equal(host.calls.followedUp.length, 1)

    // Simulate running state.
    host.emit('agent/status', { agent: host.ensureAgent(d1.sessionId), status: 'running' })
    assert.equal(runtime.store.activeSlotCount(), 1)

    // Follow-up while running should steer in-place without creating a new session.
    runtime.store.addRequest({
      id: 'req_2', text: 'why not continue?', mode: 'fast', state: 'routing',
      createdAt: 2, updatedAt: 2, dispatchIds: [],
    })
    const att1 = await runtime.attachToSession({
      requestId: 'req_2', sessionId: d1.sessionId, message: 'please continue',
    })
    assert.equal(att1.ok, true)
    assert.equal(host.calls.created.length, 1)
    assert.equal(host.calls.steered.length, 1)
    assert.equal(runtime.store.activeSlotCount(), 1)
    assert.equal(runtime.store.data.requests.find(r => r.id === 'req_2').attachedSessionId, d1.sessionId)

    // Simulate token usage arriving at ev.data.usage (DSH real shape).
    host.emit('session/event', { id: d1.sessionId }, {
      type: 'assistant/message',
      data: {
        usage: { inputTokens: 1200, outputTokens: 350 },
        message: { content: [{ type: 'text', text: 'progress update' }] },
      },
    })
    const sess = runtime.store.getSession(d1.sessionId)
    assert.equal(sess.inputTokens, 1200)
    assert.equal(sess.outputTokens, 350)
    assert.equal(sess.turns, 1)

    // Transition to idle, then attach again -> resumes in-place via followup queue.
    host.emit('agent/status', { agent: host.ensureAgent(d1.sessionId), status: 'idle' })
    assert.equal(runtime.store.activeSlotCount(), 0)
    runtime.store.addRequest({
      id: 'req_3', text: 'also check edge case', mode: 'fast', state: 'routing',
      createdAt: 3, updatedAt: 3, dispatchIds: [],
    })
    const att2 = await runtime.attachToSession({
      requestId: 'req_3', sessionId: d1.sessionId, message: 'check edge case',
    })
    assert.equal(att2.ok, true)
    assert.equal(att2.queued, false)
    assert.equal(host.calls.created.length, 1)
    assert.equal(host.calls.followedUp.length, 2)
    assert.equal(runtime.store.activeSlotCount(), 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveRequest and stranded routing recovery settle cards cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-resolve-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtime.start()
    runtime.store.data.runtime.routerSessionId = 'router_1'

    runtime.store.addRequest({
      id: 'req_reply', text: 'how is it going?', mode: 'fast', state: 'routing',
      createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    const res = await runtime.resolveRequest({
      requestId: 'req_reply', action: 'reply', message: 'all tasks are idle',
    })
    assert.equal(res.ok, true)
    assert.equal(runtime.store.data.requests[0].state, 'done')
    assert.equal(runtime.store.data.requests[0].routerReply, 'all tasks are idle')

    // Stranded routing request settled when Router emits text and goes idle without dispatching.
    runtime.store.addRequest({
      id: 'req_stranded', text: 'why nothing moving?', mode: 'fast', state: 'routing',
      createdAt: 2, updatedAt: 2, dispatchIds: [],
    })
    host.emit('session/event', { id: 'router_1' }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'no pending workers right now' }] } },
    })
    host.emit('agent/status', { agent: { id: 'router_1' }, status: 'idle' })
    const settled = runtime.store.data.requests.find(r => r.id === 'req_stranded')
    assert.equal(settled.state, 'done')
    assert.equal(settled.routerReply, 'no pending workers right now')
    assert.equal(host.calls.created.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('concurrency saturation queues without sending and drains FIFO on slot release', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-drain-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 1 })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_1', name: 'repo', cwd: dir, description: 'main repo', tags: [],
      defaultOrchestrator: true, maxConcurrency: 1, createdAt: 1, updatedAt: 1,
    })

    runtime.store.addRequest({
      id: 'req_a', text: 'task A', mode: 'fast', state: 'routing',
      createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    runtime.store.addRequest({
      id: 'req_b', text: 'task B', mode: 'fast', state: 'routing',
      createdAt: 2, updatedAt: 2, dispatchIds: [],
    })

    const da = await runtime.dispatchTask({
      requestId: 'req_a', workspaceId: 'ws_1', title: 'A', mandate: 'run A', mode: 'new',
    })
    assert.equal(da.queued, false)
    assert.equal(host.calls.followedUp.length, 1)

    const db = await runtime.dispatchTask({
      requestId: 'req_b', workspaceId: 'ws_1', title: 'B', mandate: 'run B', mode: 'new',
    })
    assert.equal(db.queued, true)
    assert.equal(host.calls.followedUp.length, 1)
    assert.ok(runtime.store.getSession(db.sessionId).pendingPrompt)

    // Finishing A frees the slot and automatically drains B.
    host.emit('agent/status', { agent: host.ensureAgent(da.sessionId), status: 'idle' })
    await new Promise(r => setTimeout(r, 20))

    assert.equal(runtime.store.getSession(db.sessionId).state, 'starting')
    assert.equal(runtime.store.getSession(db.sessionId).holdsSlot, true)
    assert.equal(runtime.store.getSession(db.sessionId).pendingPrompt, undefined)
    assert.equal(host.calls.followedUp.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
