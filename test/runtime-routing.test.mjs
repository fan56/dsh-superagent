import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime } from '../lib/index.js'


function ensureTicket(runtime, requestId, over = {}) {
  const req = runtime.store.data.requests.find(r => r.id === requestId)
  const res = runtime.store.createTicketForRequest({
    requestId,
    title: over.title ?? (req?.text ?? 'ticket').slice(0, 60),
    requirement: over.requirement ?? req?.text ?? 'requirement',
    repos: over.repos ?? [],
    writeAccess: over.writeAccess ?? true,
    originProvider: 'chat',
  })
  return res.ticket
}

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
    const t1 = ensureTicket(runtime, 'req_1', { title: 'Task A' })
    const d1 = await runtime.dispatchTask({
      requestId: 'req_1', ticketId: t1.id, workspaceId: 'ws_1', title: 'Task A', mandate: 'do A', mode: 'new',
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
    assert.equal(settled.state, 'queued', 'B6: unconsumed stranded Request is requeued, not silently settled')
    assert.equal(settled.routingStatus, 'queued')
    assert.match(settled.routerNote ?? '', /重新排队/)
    assert.equal(settled.routerReply, undefined)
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

    const ta = ensureTicket(runtime, 'req_a', { title: 'A' })
    const da = await runtime.dispatchTask({
      requestId: 'req_a', ticketId: ta.id, workspaceId: 'ws_1', title: 'A', mandate: 'run A', mode: 'new',
    })
    assert.equal(da.queued, false)
    assert.equal(host.calls.followedUp.length, 1)

    const tb = ensureTicket(runtime, 'req_b', { title: 'B' })
    const db = await runtime.dispatchTask({
      requestId: 'req_b', ticketId: tb.id, workspaceId: 'ws_1', title: 'B', mandate: 'run B', mode: 'new',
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

test('strict router mode, L0 #T-n attach, clarify disambiguation, timeline/touchedFiles, and router rotation', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-smart-'))
  try {
    const listeners = new Map()
    const agents = new Map()
    let seq = 0
    const created = []
    const steered = []
    const followedUp = []

    const ensureAgent = (id) => {
      if (!agents.has(id)) {
        agents.set(id, {
          id,
          steer: async (m) => { steered.push({ id, m }) },
          followup: async (m) => { followedUp.push({ id, m }) },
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
      selectModel: async (r) => ({ selected: r }),
      resolveAgent: async (id) => {
        if (String(id) === 'broken_router') return { error: { code: 'boom', message: 'router exploded' } }
        return { agent: ensureAgent(String(id)) }
      },
      cancel: () => {},
    }

    const timelineState = {
      view: {
        trees: [{
          title: 'Upgrade Plan',
          tasks: [
            { title: 'Read logs', status: 'done' },
            { title: 'Verify pods', status: 'active' },
            { title: 'Write report', status: 'pending' },
            { title: 'Old step', status: 'retired' },
          ],
        }],
      },
    }

    const ctx = {
      get: (name) => {
        if (name === 'sessionController') return controller
        if (name === 'workspaceRegistry') return { create: async (cwd, n) => ({ id: `hw_${n}`, title: n, cwd }) }
        if (name === 'sessionProjections') return { stateOf: (_s, k) => (k === 'timeline' ? timelineState : undefined) }
        return undefined
      },
      on: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, [])
        listeners.get(ev).push(fn)
        return () => {}
      },
      logger: { info: () => {} },
    }
    const emit = (ev, ...args) => { for (const fn of listeners.get(ev) ?? []) fn(...args) }

    const runtime = new SuperAgentRuntime(ctx, {
      stateDir: dir,
      routerRotateTurns: 5,
      defaultWorktreeIsolation: false,
    })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_1', name: 'repo', cwd: dir, description: 'main', tags: [],
      defaultOrchestrator: true, maxConcurrency: 10, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })

    // 1. Strict Router policy: broken router fails card even when workspaceId is specified.
    runtime.store.data.runtime.routerSessionId = 'broken_router'
    const failedCard = await runtime.submitRequest({ text: 'do something', workspaceId: 'ws_1' })
    // Async routing: the card returns immediately; the background pump settles the failure.
    await runtime.pumpRouterQueue()
    assert.equal(failedCard.state, 'failed')
    assert.equal(created.length, 0)

    // 2. Dispatch T-1 and test timeline + touchedFiles tracking.
    runtime.store.data.runtime.routerSessionId = 'router_ok'
    const tAlert = ensureTicket(runtime, failedCard.id, { title: 'Alert check' })
    const d1 = await runtime.dispatchTask({
      requestId: failedCard.id, ticketId: tAlert.id, workspaceId: 'ws_1', title: 'Alert check',
      goal: 'Check prod alerts', entities: ['cs-geely', 'cn.prod'],
      mandate: 'check alerts', mode: 'new',
    })
    const sess1 = runtime.store.getSession(d1.sessionId)
    assert.equal(sess1.ticketKey, 'T-1')
    assert.equal(sess1.goal, 'Check prod alerts')

    emit('session/event', { id: d1.sessionId }, {
      type: 'tool/call',
      data: { name: 'read_file', input: { path: '/repo/src/alert.ts' } },
    })
    emit('session/event', { id: d1.sessionId }, {
      type: 'assistant/message',
      data: { usage: { inputTokens: 100, outputTokens: 50 }, message: { content: [{ type: 'text', text: 'checking' }] } },
    })
    const updated1 = runtime.store.getSession(d1.sessionId)
    assert.deepEqual(updated1.touchedFiles, ['src/alert.ts'])
    assert.equal(updated1.toolCalls, 1)
    assert.equal(updated1.timeline.doneCount, 1)
    assert.equal(updated1.timeline.totalCount, 3)
    assert.equal(updated1.timeline.activeTask, 'Verify pods')

    // 3. L0 explicit `#T-1` attach routes straight to T-1 without waking router or creating session.
    const countBefore = created.length
    const followCard = await runtime.submitRequest({ text: '#T-1 顺便查一下昨天的' })
    assert.equal(followCard.ticketId, tAlert.id, 'L0 #T-n resolves to the real Ticket')
    assert.equal(followCard.disposition, 'attached')
    assert.equal(followCard.attachedSessionId, d1.sessionId)
    assert.equal(created.length, countBefore)

    // 4. clarifyAttach + disambiguateRequest attach path.
    const ambigReq = runtime.store.addRequest({
      id: 'req_ambig', text: '改一下 alert', mode: 'fast', state: 'routing',
      createdAt: 10, updatedAt: 10, dispatchIds: [],
    })
    const cl = runtime.clarifyAttach({
      requestId: ambigReq.id, message: '请选择目标', candidateSessionIds: [d1.sessionId],
    })
    assert.equal(cl.ok, true)
    assert.equal(runtime.store.data.requests.find(r => r.id === 'req_ambig').state, 'clarifying')
    const dis = await runtime.disambiguateRequest({ requestId: 'req_ambig', choice: 'attach', sessionId: d1.sessionId })
    assert.equal(dis.ok, true)
    assert.equal(runtime.store.data.requests.find(r => r.id === 'req_ambig').attachedSessionId, d1.sessionId)

    // 5. Router auto-rotation triggers on idle after crossing routerRotateTurns (5).
    for (let i = 0; i < 5; i++) {
      emit('session/event', { id: 'router_ok' }, {
        type: 'assistant/message',
        data: { usage: { inputTokens: 200, outputTokens: 20 }, message: { content: [{ type: 'text', text: 'ok' }] } },
      })
    }
    emit('agent/status', { agent: { id: 'router_ok' }, status: 'idle' })
    assert.equal(runtime.store.data.runtime.routerSessionId, undefined)
    assert.equal(runtime.store.data.runtime.routerTurns, 0)
    assert.equal(runtime.store.data.runtime.routerTokens, 0)
    assert.equal(runtime.store.data.runtime.routerRotations, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dispatchTask with worktreeIsolation uses cwd directly without creating DSH sidebar workspaces', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-dispatch-'))
  try {
    const repoDir = path.join(dir, 'repo')
    execFileSync('mkdir', ['-p', repoDir])
    execFileSync('git', ['init'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    const createdCalls = []
    let wsCreateCalls = 0
    const ensureAgent = (id) => ({ id, steer: async () => {}, followup: async () => {} })
    const fakeCtx = {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            create: async (req) => {
              createdCalls.push(req)
              return { sessionId: `sess_wt_${createdCalls.length}` }
            },
            rename: async () => ({}),
            selectModel: async () => ({}),
            resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
          }
        }
        if (name === 'workspaceRegistry') {
          return {
            create: async () => {
              wsCreateCalls++
              return { id: `ws_${wsCreateCalls}` }
            },
          }
        }
        return undefined
      },
      on: () => () => {},
      logger: { info: () => {} },
    }

    const runtime = new SuperAgentRuntime(fakeCtx, {
      stateDir: path.join(dir, 'state'),
      defaultWorktreeIsolation: true,
    })
    const ws = runtime.store.upsertWorkspace({
      id: 'ws_git',
      name: 'demo-git',
      cwd: repoDir,
      description: '',
      tags: [],
      defaultOrchestrator: false,
      orchestratorCombo: '',
      maxConcurrency: 2,
      worktreeIsolation: true,
      createdAt: 1,
      updatedAt: 1,
    })
    const req = runtime.store.addRequest({
      id: 'req_wt',
      text: 'fix issue',
      mode: 'fast',
      state: 'routing',
      createdAt: 1,
      updatedAt: 1,
      dispatchIds: [],
    })

    const tFix = ensureTicket(runtime, req.id, { title: 'fix alert' })
    const res = await runtime.dispatchTask({
      requestId: req.id,
      ticketId: tFix.id,
      workspaceId: ws.id,
      title: 'fix alert',
      mandate: 'check it',
      mode: 'new',
    })
    assert.equal(res.ok, true)
    assert.equal(wsCreateCalls, 0)
    assert.equal(createdCalls.length, 1)
    assert.equal(createdCalls[0].workspaceId, undefined)
    assert.ok(createdCalls[0].cwd.startsWith(path.join(realpathSync(repoDir), '.superagent-worktrees')))
    assert.equal(runtime.store.getSession(res.sessionId).worktree.path, createdCalls[0].cwd)
    await runtime.cleanupSessionWorktree(res.sessionId, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reconcileRunningSessions marks idle host agents as idle awaitingReview and leaves running agents alone', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-reconcile-'))
  try {
    const statuses = {
      sess_idle: 'idle',
      sess_busy: 'running',
    }
    const fakeCtx = {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            resolveAgent: async (id) => {
              const sid = String(id)
              if (!(sid in statuses)) return { error: { code: 'session/not-found', message: 'missing' } }
              return { agent: { id: sid, status: statuses[sid], steer: async () => {}, followup: async () => {} } }
            },
          }
        }
        return undefined
      },
      on: () => () => {},
      logger: { info: () => {} },
    }

    const runtime = new SuperAgentRuntime(fakeCtx, { stateDir: dir, defaultWorktreeIsolation: false })
    runtime.store.upsertSession({
      id: 'sess_idle',
      ticketKey: 'T-1',
      workspaceId: 'ws_1',
      title: 'Finished while host restarted',
      state: 'running',
      phase: 'planner',
      holdsSlot: true,
      turns: 10,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: 1000,
      startedAt: 1000,
      updatedAt: 1000,
    })
    runtime.store.upsertSession({
      id: 'sess_busy',
      ticketKey: 'T-2',
      workspaceId: 'ws_1',
      title: 'Still working',
      state: 'running',
      phase: 'executor R1',
      holdsSlot: true,
      turns: 5,
      inputTokens: 0,
      outputTokens: 0,
      createdAt: 1000,
      startedAt: 1000,
      updatedAt: 1000,
    })

    const count = await runtime.reconcileRunningSessions({ includeStarting: true })
    assert.equal(count, 1)

    const sIdle = runtime.store.getSession('sess_idle')
    assert.equal(sIdle.state, 'idle')
    assert.equal(sIdle.awaitingReview, true)
    assert.equal(sIdle.holdsSlot, false)
    assert.ok(sIdle.endedAt > 0)

    const sBusy = runtime.store.getSession('sess_busy')
    assert.equal(sBusy.state, 'running')
    assert.equal(sBusy.holdsSlot, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('submitRequest with targetTrackId attaches to matching repo session inside Track without creating duplicates', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-trk-attach-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 4 })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_a', name: 'svc-alpha', cwd: dir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertWorkspace({
      id: 'ws_b', name: 'svc-beta', cwd: dir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertTrack({
      id: 'TRK-9',
      title: 'Multi repo QA check',
      requirement: 'Check alpha and beta',
      mode: 'cross-repo',
      trackDir: path.join(dir, 'tracks', 'TRK-9'),
      trackFile: path.join(dir, 'tracks', 'TRK-9', 'TRACK.md'),
      repos: ['group/svc-alpha', 'group/svc-beta'],
      sessionIds: ['sess_alpha', 'sess_beta'],
      issues: [],
      state: 'active',
      createdAt: 1,
      updatedAt: 1,
    })
    runtime.store.upsertSession({
      id: 'sess_alpha', ticketKey: 'T-20', workspaceId: 'ws_a', trackId: 'TRK-9',
      title: 'alpha check', state: 'idle', orchestratorEnabled: false,
      turns: 2, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false,
      createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertSession({
      id: 'sess_beta', ticketKey: 'T-21', workspaceId: 'ws_b', trackId: 'TRK-9',
      title: 'beta check', state: 'idle', orchestratorEnabled: false,
      turns: 2, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false,
      createdAt: 1, updatedAt: 1,
    })

    const card = await runtime.submitRequest({
      text: '顺便把 svc-beta 的日志再核对一下',
      targetTrackId: 'TRK-9',
    })
    assert.equal(card.trackId, 'TRK-9')
    assert.equal(card.attachedSessionId, 'sess_beta')
    assert.notEqual(card.state, 'routing')
    assert.equal(card.state, 'in_progress')
    const updatedTrack = runtime.store.getTrack('TRK-9')
    assert.equal(updatedTrack.summaryUpdatedAt, 0)
    assert.ok(Array.isArray(updatedTrack.followUps) && updatedTrack.followUps.length === 1)
    assert.ok(updatedTrack.followUps[0].text.includes('svc-beta'))
    assert.equal(host.calls.created.length, 0)
    assert.equal(host.calls.followedUp.length, 1)
    assert.equal(host.calls.followedUp[0].id, 'sess_beta')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('generateTrackSummary deduplicates concurrent calls for the same track', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-sum-dedup-'))
  try {
    let llmCalls = 0
    const fakeCtx = {
      get: (name) => {
        if (name === 'llm') {
          return {
            listProviders: () => [{ id: 'mock', name: 'Mock' }],
            listModels: async () => [{ id: 'm1', name: 'M1' }],
            stream: async function* () {
              llmCalls++
              await new Promise(r => setTimeout(r, 40))
              yield { type: 'text-delta', text: '## 总结\n\n一切正常，可以关闭。\n\n## 各仓结论速览\n\n| 任务 | 仓库 | 验收状态 | Proof | 真实结论 |\n|---|---|---|---|---|\n| T-30 | svc | 通过 | — | 正常 |' }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        }
        return undefined
      },
      on: () => () => {},
      logger: { info: () => {} },
    }
    const runtime = new SuperAgentRuntime(fakeCtx, { stateDir: dir, routerProvider: 'mock', routerModel: 'm1' })
    runtime.store.upsertTrack({
      id: 'TRK-5',
      title: 'Dedup test',
      requirement: 'Check dedup',
      mode: 'cross-repo',
      trackDir: path.join(dir, 'tracks', 'TRK-5'),
      trackFile: path.join(dir, 'tracks', 'TRK-5', 'TRACK.md'),
      repos: ['svc'],
      sessionIds: ['s_30'],
      issues: [],
      state: 'done',
      createdAt: 1,
      updatedAt: 1,
    })
    runtime.store.upsertSession({
      id: 's_30', ticketKey: 'T-30', workspaceId: 'ws_1', trackId: 'TRK-5',
      title: 'svc check', state: 'idle', orchestratorEnabled: false,
      lastSummary: 'svc healthy', turns: 1, inputTokens: 0, outputTokens: 0,
      pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1,
    })

    const [r1, r2] = await Promise.all([
      runtime.generateTrackSummary('TRK-5', false),
      runtime.generateTrackSummary('TRK-5', false),
    ])
    assert.equal(llmCalls, 1)
    assert.equal(r1.summaryModel, 'mock/m1')
    assert.equal(r2.summaryModel, 'mock/m1')
    assert.equal(r1.summaryMarkdown, r2.summaryMarkdown)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('askTrack auto-dispatches via SUPERAGENT_ACTION, sets pendingFollowUpReport, and appends result turn on summary regen', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ask-auto-'))
  try {
    const followedUp = []
    const steered = []
    let llmMode = 'dispatch'
    const ensureAgent = (id) => ({
      id,
      steer: async (msg) => { steered.push({ id, msg }) },
      followup: async (msg) => { followedUp.push({ id, msg }) },
    })
    const fakeCtx = {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
            cancel: () => {},
          }
        }
        if (name === 'llm') {
          return {
            listProviders: () => [{ id: 'mock', name: 'Mock' }],
            listModels: async () => [{ id: 'm1', name: 'M1' }],
            stream: async function* () {
              if (llmMode === 'dispatch') {
                yield {
                  type: 'text-delta',
                  text: '现有报告未覆盖 svc-beta 重启记录，正在自动派单核查。\n<!--SUPERAGENT_ACTION:{"action":"dispatch","targetRepos":["svc-beta"],"mandate":"核查 svc-beta 最近重启记录"}-->',
                }
              } else {
                yield {
                  type: 'text-delta',
                  text: '## 总结\n\nsvc-beta 最近 24h 无重启，状态正常。\n\n## 各仓结论速览\n\n| 任务 | 仓库 | 验收状态 | Proof | 真实结论 |\n|---|---|---|---|---|\n| T-41 | svc-beta | 通过 | — | 无重启 |',
                }
              }
              yield { type: 'finish', reason: { kind: 'stop' } }
            },
          }
        }
        return undefined
      },
      on: () => () => {},
      logger: { info: () => {} },
    }

    const runtime = new SuperAgentRuntime(fakeCtx, {
      stateDir: dir,
      routerProvider: 'mock',
      routerModel: 'm1',
      maxConcurrentWorkers: 4,
    })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_a', name: 'svc-alpha', cwd: dir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertWorkspace({
      id: 'ws_b', name: 'svc-beta', cwd: dir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })
    const trkDir = path.join(dir, 'tracks', 'TRK-8')
    runtime.store.upsertTrack({
      id: 'TRK-8',
      title: 'QA check',
      requirement: 'Check alpha and beta',
      mode: 'cross-repo',
      trackDir: trkDir,
      trackFile: path.join(trkDir, 'TRACK.md'),
      repos: ['svc-alpha', 'svc-beta'],
      sessionIds: ['s_a', 's_b'],
      issues: [],
      state: 'done',
      createdAt: 1,
      updatedAt: 1,
    })
    runtime.store.upsertSession({
      id: 's_a', ticketKey: 'T-40', workspaceId: 'ws_a', trackId: 'TRK-8',
      title: 'alpha check', state: 'idle', orchestratorEnabled: false,
      lastSummary: 'alpha ok', turns: 1, inputTokens: 0, outputTokens: 0,
      pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertSession({
      id: 's_b', ticketKey: 'T-41', workspaceId: 'ws_b', trackId: 'TRK-8',
      title: 'beta check', state: 'idle', orchestratorEnabled: false,
      lastSummary: 'beta ok', turns: 1, inputTokens: 0, outputTokens: 0,
      pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1,
    })

    // Seed summary first so askTrack skips summary generation LLM call and invokes ask LLM directly.
    const sumFile = path.join(trkDir, 'SUMMARY.md')
    execFileSync('mkdir', ['-p', trkDir])
    writeFileSync(sumFile, '## 总结\n\n初始总结', 'utf8')
    const trkSeed = runtime.store.getTrack('TRK-8')
    trkSeed.summaryFile = sumFile
    trkSeed.summaryModel = 'mock/m1'
    trkSeed.summaryUpdatedAt = Date.now() + 10_000
    runtime.store.upsertTrack(trkSeed)

    const askRes = await runtime.askTrack('TRK-8', 'svc-beta 最近有重启吗？', { mode: 'auto' })
    assert.equal(askRes.dispatched, true)
    assert.deepEqual(askRes.dispatchedRepos, ['svc-beta'])
    assert.equal(followedUp.length, 1)
    assert.equal(followedUp[0].id, 's_b')
    assert.equal(steered.length, 0)
    const trkAfter = runtime.store.getTrack('TRK-8')
    assert.equal(trkAfter.pendingFollowUpReport, true)
    assert.ok(trkAfter.followUps.length === 1)
    assert.equal(askRes.qaHistory.at(-1).kind, 'dispatch')

    // Now regenerate summary -> clears pendingFollowUpReport and appends kind:'result' turn.
    llmMode = 'summary'
    const sumRes = await runtime.generateTrackSummary('TRK-8', true)
    assert.equal(runtime.store.getTrack('TRK-8').pendingFollowUpReport, false)
    const lastTurn = sumRes.qaHistory.at(-1)
    assert.equal(lastTurn.kind, 'result')
    assert.ok(lastTurn.content.includes('svc-beta 最近 24h 无重启'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('askSession with mode dispatch wakes idle standalone session via submitRequest instead of raw steer', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ask-sess-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 2 })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_solo', name: 'solo-repo', cwd: dir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertSession({
      id: 'sess_solo', ticketKey: 'T-50', workspaceId: 'ws_solo',
      title: 'Solo check', state: 'idle', awaitingReview: true, orchestratorEnabled: false,
      lastSummary: 'initial ok', turns: 2, inputTokens: 0, outputTokens: 0,
      pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1,
    })

    const res = await runtime.askSession('sess_solo', '再确认一下错误日志', { mode: 'dispatch' })
    assert.equal(res.dispatched, true)
    assert.equal(host.calls.steered.length, 0)
    assert.equal(host.calls.followedUp.length, 1)
    assert.equal(host.calls.followedUp[0].id, 'sess_solo')
    const sess = runtime.store.getSession('sess_solo')
    assert.equal(sess.state, 'starting')
    assert.equal(sess.holdsSlot, true)
    assert.equal(sess.awaitingReview, false)
    assert.equal(res.qaHistory.at(-1).kind, 'dispatch')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('dispatchTask tracks worktrees, cleans up on create failure, and approveSession cleans up clean worktree', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-track-'))
  try {
    const repoDir = path.join(dir, 'repo')
    const customRoot = path.join(dir, 'wt-root')
    execFileSync('mkdir', ['-p', repoDir])
    execFileSync('git', ['init'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(path.join(repoDir, 'README.md'), 'hi\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    let failCreate = true
    let seq = 0
    const fakeCtx = {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            create: async () => {
              if (failCreate) throw new Error('host create failed')
              return { sessionId: `sess_ok_${++seq}` }
            },
            rename: async () => ({}),
            selectModel: async () => ({}),
            resolveAgent: async (id) => ({ agent: { id: String(id), steer: async () => {}, followup: async () => {} } }),
          }
        }
        return undefined
      },
      on: () => () => {},
      logger: { info: () => {} },
    }

    const runtime = new SuperAgentRuntime(fakeCtx, {
      stateDir: path.join(dir, 'state'),
      defaultWorktreeIsolation: true,
      worktreeRoot: customRoot,
    })
    const ws = runtime.store.upsertWorkspace({
      id: 'ws_g', name: 'g', cwd: repoDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, worktreeIsolation: true, createdAt: 1, updatedAt: 1,
    })
    const req1 = runtime.store.addRequest({
      id: 'req_fail', text: 'fail task', mode: 'fast', state: 'routing', createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    const tFail = ensureTicket(runtime, req1.id, { title: 'will fail' })
    await assert.rejects(
      () => runtime.dispatchTask({ requestId: req1.id, ticketId: tFail.id, workspaceId: ws.id, title: 'will fail', mandate: 'm', mode: 'new' }),
      /host create failed/,
    )
    assert.equal(runtime.store.data.worktrees.length, 1)
    assert.equal(runtime.store.data.worktrees[0].state, 'cleaned')

    failCreate = false
    const req2 = runtime.store.addRequest({
      id: 'req_ok', text: 'ok task', mode: 'fast', state: 'routing', createdAt: 2, updatedAt: 2, dispatchIds: [],
    })
    const tOk = ensureTicket(runtime, req2.id, { title: 'succeed' })
    const d2 = await runtime.dispatchTask({ requestId: req2.id, ticketId: tOk.id, workspaceId: ws.id, title: 'succeed', mandate: 'm', mode: 'new' })
    const tracked2 = runtime.store.getWorktreeBySession(d2.sessionId)
    assert.ok(tracked2)
    assert.equal(tracked2.state, 'active')
    assert.ok(tracked2.path.startsWith(realpathSync(customRoot) + path.sep))

    runtime.approveSession(d2.sessionId)
    const deadline = Date.now() + 3000
    while (Date.now() < deadline && runtime.store.getWorktreeBySession(d2.sessionId)?.state !== 'cleaned') {
      await new Promise(r => setTimeout(r, 50))
    }
    assert.equal(runtime.store.getWorktreeBySession(d2.sessionId).state, 'cleaned')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('haltAllWork cancels running sessions, preserves worktrees across restart, and resumeAllWork drains them', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-halt-'))
  try {
    const repoDir = path.join(dir, 'repo')
    const customRoot = path.join(dir, 'wt-root')
    const stateDir = path.join(dir, 'state')
    execFileSync('mkdir', ['-p', repoDir])
    execFileSync('git', ['init'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(path.join(repoDir, 'README.md'), 'hi\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    const makeHost = () => {
      const listeners = new Map()
      const calls = { cancelled: [], followedUp: [] }
      let seq = 0
      const ensureAgent = (id) => ({
        id,
        status: 'running',
        steer: async () => {},
        followup: async (msg) => { calls.followedUp.push({ id, msg }) },
      })
      const ctx = {
        get: (name) => {
          if (name === 'sessionController') {
            return {
              create: async () => ({ sessionId: `sess_h_${++seq}` }),
              rename: async () => ({}),
              selectModel: async () => ({}),
              resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
              cancel: ({ sessionId }) => { calls.cancelled.push(String(sessionId)) },
            }
          }
          return undefined
        },
        on: (ev, fn) => {
          if (!listeners.has(ev)) listeners.set(ev, [])
          listeners.get(ev).push(fn)
          return () => {}
        },
        logger: { info: () => {} },
      }
      const emit = (ev, ...args) => { for (const fn of listeners.get(ev) ?? []) fn(...args) }
      return { ctx, calls, emit, ensureAgent }
    }

    const host1 = makeHost()
    const rt1 = new SuperAgentRuntime(host1.ctx, { stateDir, defaultWorktreeIsolation: true, worktreeRoot: customRoot })
    rt1.start()
    const ws = rt1.store.upsertWorkspace({
      id: 'ws_h', name: 'h', cwd: repoDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, worktreeIsolation: true, createdAt: 1, updatedAt: 1,
    })
    const req = rt1.store.addRequest({
      id: 'req_h', text: 'long task', mode: 'fast', state: 'routing', createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    const tLong = ensureTicket(rt1, req.id, { title: 'long work' })
    const d = await rt1.dispatchTask({ requestId: req.id, ticketId: tLong.id, workspaceId: ws.id, title: 'long work', mandate: 'run', mode: 'new' })
    host1.emit('agent/status', { agent: host1.ensureAgent(d.sessionId), status: 'running' })
    const wtPath = rt1.store.getSession(d.sessionId).worktree.path

    const haltRes = await rt1.haltAllWork()
    assert.equal(haltRes.haltedSessions, 1)
    assert.equal(rt1.store.data.runtime.paused, true)
    assert.ok(host1.calls.cancelled.includes(d.sessionId))
    const sHalted = rt1.store.getSession(d.sessionId)
    assert.equal(sHalted.state, 'queued')
    assert.equal(sHalted.haltedForResume, true)
    assert.ok(sHalted.pendingPrompt.includes('Resume After Pause/Restart'))

    // Stray idle event after cancel must NOT mark awaitingReview or delete worktree.
    host1.emit('agent/status', { agent: host1.ensureAgent(d.sessionId), status: 'idle' })
    await new Promise(r => setTimeout(r, 80))
    assert.equal(rt1.store.getSession(d.sessionId).awaitingReview, false)
    assert.equal(rt1.store.getSession(d.sessionId).state, 'queued')
    assert.equal(rt1.store.getWorktreeBySession(d.sessionId).state, 'active')
    rt1.stop()

    // Simulate restart with fresh runtime instance pointing at same stateDir.
    const host2 = makeHost()
    const rt2 = new SuperAgentRuntime(host2.ctx, { stateDir, defaultWorktreeIsolation: true, worktreeRoot: customRoot })
    rt2.start()
    await rt2.runWorktreeGc()
    assert.equal(rt2.store.data.runtime.paused, true)
    assert.equal(rt2.store.getSession(d.sessionId).state, 'queued')
    assert.equal(rt2.store.getWorktreeBySession(d.sessionId).state, 'active')
    assert.equal(rt2.store.getWorktreeBySession(d.sessionId).path, wtPath)

    const resumeRes = await rt2.resumeAllWork()
    assert.equal(rt2.store.data.runtime.paused, false)
    assert.equal(resumeRes.resumedSessions, 1)
    assert.equal(host2.calls.followedUp.length, 1)
    assert.equal(host2.calls.followedUp[0].id, d.sessionId)
    const msgText = JSON.stringify(host2.calls.followedUp[0].msg)
    assert.ok(msgText.includes('Resume After Pause/Restart'))
    assert.equal(rt2.store.getSession(d.sessionId).state, 'starting')
    assert.equal(rt2.store.getSession(d.sessionId).haltedForResume, false)
    rt2.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('submitRequest intake is async (zero LLM await) and preserves contextTicketId in the Router batch', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-async-intake-'))
  try {
    const created = []
    const followed = []
    let llmStreams = 0
    const ensureAgent = (id) => ({ id, steer: async () => {}, followup: async (msg) => { followed.push({ id, msg }) } })
    const fakeCtx = {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            create: async ({ agentPreset }) => {
              const id = `sess_async_${created.length + 1}`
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
            stream: async function* () { llmStreams += 1; await new Promise(() => {}) },
          }
        }
        return undefined
      },
      on: () => () => {},
      logger: { info: () => {}, warn: () => {} },
    }
    const runtime = new SuperAgentRuntime(fakeCtx, {
      stateDir: dir, routerProvider: 'mock', routerModel: 'm1', defaultWorktreeIsolation: false, decisionEnabled: true,
    })
    runtime.start()
    runtime.store.data.runtime.routerSessionId = 'router_async'
    runtime.store.upsertTicket({
      id: 'T-20', title: 'CI fix', requirement: 'fix CI', repos: ['fan56/dsh-superagent'],
      writeAccess: true, origin: { requestId: 'origin', provider: 'chat' }, threads: [], ownPrs: [], relatedRefs: [],
      assignments: [], status: 'open', createdAt: 1, updatedAt: 1,
    })
    const started = Date.now()
    const card = await runtime.submitRequest({ text: '顺便把刚才那个 CI 也修一下', contextTicketId: 'T-20' })
    assert.ok(Date.now() - started < 500, 'submitRequest must not await LLM')
    assert.equal(llmStreams, 0)
    assert.ok(['queued', 'routing'].includes(card.routingStatus))
    assert.equal(card.contextTicketId, 'T-20')
    // Pump sends one Router batch with the contextTicket candidate card.
    await runtime.pumpRouterQueue()
    const routerMsg = followed.find(m => m.id === 'router_async')
    assert.ok(routerMsg, 'pre-existing Router session receives the batch prompt')
    const text = JSON.stringify(routerMsg.msg)
    assert.ok(text.includes('contextTicket'))
    assert.ok(text.includes('T-20'))
    assert.ok(text.includes('superagent_create_ticket') || text.includes('superagent_attach_ticket'))
    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function createStrictScopedHost(options = {}) {
  const listeners = new Map()
  const agents = new Map()
  let seq = 0
  const calls = {
    created: [],
    selectedModels: [],
    steered: [],
    followedUp: [],
    cancelled: [],
    registerCalls: 0,
  }

  const createStrictTools = () => {
    const tools = new Map()
    const reg = {
      tools,
      register(def) {
        calls.registerCalls++
        if (typeof options.onRegister === 'function') {
          options.onRegister(def, calls.registerCalls, tools)
        }
        if (tools.has(def.name)) {
          throw new Error(`tool "${def.name}" is already registered in this scope`)
        }
        tools.set(def.name, def)
        return () => {
          if (tools.get(def.name) === def) {
            tools.delete(def.name)
          }
        }
      },
    }
    return reg
  }

  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        ctx: { tools: createStrictTools() },
        steer: async (msg) => { calls.steered.push({ id, msg }) },
        followup: async (msg) => { calls.followedUp.push({ id, msg }) },
      })
    }
    return agents.get(id)
  }

  const controller = {
    create: async ({ agentPreset }) => {
      const id = `router_${++seq}`
      calls.created.push({ id, agentPreset })
      ensureAgent(id)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async (req) => {
      calls.selectedModels.push(req)
      return { selected: req }
    },
    resolveAgent: async (id) => {
      const sid = String(id)
      if (!agents.has(sid)) return { error: { code: 'session/not-found', message: 'not found' } }
      return { agent: agents.get(sid) }
    },
    cancel: ({ sessionId }) => { calls.cancelled.push(String(sessionId)) },
  }

  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      return undefined
    },
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event)
        if (!list) return
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    logger: { info: () => {}, warn: () => {} },
  }

  return { ctx, calls, agents, ensureAgent }
}

test('router tool lifecycle: stop() disposes all 9 tools so reloaded runtime rebinds cleanly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-router-reload-'))
  try {
    const host = createStrictScopedHost()
    const runtimeA = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtimeA.start()
    runtimeA.store.upsertWorkspace({
      id: 'ws_a', name: 'repo-a', cwd: dir, description: 'A', tags: [],
      defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })

    const agentA = await runtimeA.ensureRouterAgent()
    assert.equal(agentA.ctx.tools.tools.size, 9)
    runtimeA.stop()
    assert.equal(agentA.ctx.tools.tools.size, 0)

    const runtimeB = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtimeB.start()
    runtimeB.store.upsertWorkspace({
      id: 'ws_b', name: 'repo-b', cwd: dir, description: 'B', tags: [],
      defaultOrchestrator: true, maxConcurrency: 2, createdAt: 2, updatedAt: 2,
    })
    const agentB = await runtimeB.ensureRouterAgent()
    assert.equal(agentB, agentA)
    assert.equal(agentB.ctx.tools.tools.size, 9)
    const listWs = agentB.ctx.tools.tools.get('superagent_list_workspaces')
    const out = await listWs.execute({})
    assert.ok(out.workspaces.some(w => w.id === 'ws_b'))
    runtimeB.stop()
    assert.equal(agentB.ctx.tools.tools.size, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('router tool lifecycle: cross-instance replace cleans prior disposer without stop()', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-router-replace-'))
  try {
    const host = createStrictScopedHost()
    const runtimeA = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtimeA.start()
    const agentA = await runtimeA.ensureRouterAgent()
    assert.equal(agentA.ctx.tools.tools.size, 9)
    assert.equal(host.calls.created.length, 1)

    // Simulate reload where runtimeA.stop() was never called.
    const runtimeB = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtimeB.start()
    runtimeB.store.upsertWorkspace({
      id: 'ws_new', name: 'new-ws', cwd: dir, description: 'new', tags: [],
      defaultOrchestrator: true, maxConcurrency: 2, createdAt: 2, updatedAt: 2,
    })
    const agentB = await runtimeB.ensureRouterAgent()
    assert.equal(agentB, agentA)
    assert.equal(host.calls.created.length, 1)
    assert.equal(agentB.ctx.tools.tools.size, 9)
    const out = await agentB.ctx.tools.tools.get('superagent_list_workspaces').execute({})
    assert.ok(out.workspaces.some(w => w.id === 'ws_new'))
    runtimeB.stop()
    runtimeA.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('router tool lifecycle: legacy leaked scope rotates routerSessionId and clears routerError', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-router-stale-'))
  try {
    const host = createStrictScopedHost()
    const staleAgent = host.ensureAgent('router_stale')
    // Pre-populate without the disposer symbol to simulate 0.3.17/0.3.18 leaked tools.
    staleAgent.ctx.tools.register({ name: 'superagent_list_workspaces', execute: async () => ({ workspaces: [] }) })

    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtime.start()
    runtime.store.data.runtime.routerSessionId = 'router_stale'
    runtime.store.data.runtime.routerError = 'tool "superagent_list_workspaces" is already registered in this scope'
    runtime.store.save()

    const freshAgent = await runtime.ensureRouterAgent()
    assert.notEqual(freshAgent.id, 'router_stale')
    assert.equal(runtime.store.data.runtime.routerSessionId, freshAgent.id)
    assert.equal(runtime.store.data.runtime.routerError, undefined)
    assert.equal(runtime.store.data.runtime.routerRotations, 1)
    assert.equal(freshAgent.ctx.tools.tools.size, 9)
    const rotated = runtime.telemetry.readEvents(1).filter(e => e.event === 'router.rotated')
    assert.ok(rotated.some(e => e.sessionId === 'router_stale' && e.data?.reason === 'stale_tool_scope'))
    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('router tool lifecycle: stopped runtime closure rejects tool calls without mutating state', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-router-stopped-'))
  try {
    const host = createStrictScopedHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_1', name: 'repo', cwd: dir, description: 'main', tags: [],
      defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
    })
    runtime.store.addRequest({
      id: 'req_1', text: 'do work', mode: 'fast', state: 'routing',
      createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    const agent = await runtime.ensureRouterAgent()
    const dispatchTool = agent.ctx.tools.tools.get('superagent_create_ticket')
    assert.ok(dispatchTool, 'retired dispatch/steer tools are gone; create_ticket remains')

    runtime.stop()
    const out = await dispatchTool.execute({
      requestId: 'req_1',
      workspaceId: 'ws_1',
      title: 'Should not run',
      mandate: 'noop',
    })
    assert.equal(out.ok, false)
    assert.match(String(out.error), /stopped\/reloading/i)
    assert.equal(runtime.store.data.sessions.length, 0)
    assert.equal(runtime.store.data.dispatches.length, 0)
    assert.equal(host.calls.created.length, 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('router tool lifecycle: concurrent ensureRouterAgent calls deduplicate to one session', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-router-dedupe-'))
  try {
    const host = createStrictScopedHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtime.start()
    const [a, b] = await Promise.all([runtime.ensureRouterAgent(), runtime.ensureRouterAgent()])
    assert.equal(a, b)
    assert.equal(host.calls.created.length, 1)
    assert.equal(host.calls.registerCalls, 9)
    assert.equal(a.ctx.tools.tools.size, 9)
    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('router tool lifecycle: partial registration error rolls back earlier tools', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-router-rollback-'))
  try {
    let shouldFail = true
    const host = createStrictScopedHost({
      onRegister: (_def, count) => {
        if (shouldFail && count === 3) {
          throw new Error('simulated registration boom')
        }
      },
    })
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    runtime.start()
    await assert.rejects(() => runtime.ensureRouterAgent(), /simulated registration boom/)
    const createdId = runtime.store.data.runtime.routerSessionId
    assert.ok(createdId)
    assert.equal(host.agents.get(createdId).ctx.tools.tools.size, 0)

    // Subsequent call after transient error succeeds cleanly.
    shouldFail = false
    const agent = await runtime.ensureRouterAgent()
    assert.equal(agent.id, createdId)
    assert.equal(agent.ctx.tools.tools.size, 9)
    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worktree survives idle & turn/end error, restores on attachToSession, and fails closed if baseRepo missing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-missing-cwd-'))
  try {
    const repoDir = path.join(dir, 'repo')
    const customRoot = path.join(dir, 'wt-root')
    execFileSync('mkdir', ['-p', repoDir])
    execFileSync('git', ['init'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(path.join(repoDir, 'README.md'), 'hi\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    const listeners = new Map()
    const sentMessages = []
    let seq = 0
    const fakeCtx = {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            create: async () => ({ sessionId: `sess_wt_${++seq}` }),
            rename: async () => ({}),
            selectModel: async () => ({}),
            resolveAgent: async (id) => ({
              agent: {
                id: String(id),
                steer: async (msg) => { sentMessages.push({ id: String(id), mode: 'steer', msg }) },
                followup: async (msg) => { sentMessages.push({ id: String(id), mode: 'followup', msg }) },
              },
            }),
          }
        }
        return undefined
      },
      on: (eventName, fn) => {
        const list = listeners.get(eventName) ?? []
        list.push(fn)
        listeners.set(eventName, list)
        return () => {}
      },
      logger: { info: () => {} },
    }

    const emit = (eventName, ...args) => {
      for (const fn of listeners.get(eventName) ?? []) fn(...args)
    }

    const runtime = new SuperAgentRuntime(fakeCtx, {
      stateDir: path.join(dir, 'state'),
      defaultWorktreeIsolation: true,
      worktreeRoot: customRoot,
    })
    runtime.start()
    const ws = runtime.store.upsertWorkspace({
      id: 'ws_wt', name: 'wt-repo', cwd: repoDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, worktreeIsolation: true, createdAt: 1, updatedAt: 1,
    })

    // 1. Worker goes idle -> clean worktree stays on disk while awaitingReview; approveSession cleans it up.
    const req1 = runtime.store.addRequest({
      id: 'req_wt_1', text: 'initial task', mode: 'fast', state: 'routing', createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    const t1 = ensureTicket(runtime, req1.id, { title: 't1' })
    const d1 = await runtime.dispatchTask({
      requestId: req1.id, ticketId: t1.id, workspaceId: ws.id, title: 't1', mandate: 'm', mode: 'new',
    })
    const s1 = runtime.store.getSession(d1.sessionId)
    const wt1Path = s1.worktree.path
    assert.equal(existsSync(wt1Path), true)

    emit('agent/status', { agent: { id: d1.sessionId }, status: 'idle' })
    await new Promise(r => setTimeout(r, 100))
    assert.equal(runtime.store.getSession(d1.sessionId).state, 'idle')
    assert.equal(runtime.store.getSession(d1.sessionId).awaitingReview, true)
    assert.equal(existsSync(wt1Path), true)
    assert.equal(runtime.store.getSession(d1.sessionId).worktree.state, 'active')

    const req1Follow = runtime.store.addRequest({
      id: 'req_wt_1_f', text: 'follow up', mode: 'fast', state: 'routing', createdAt: 2, updatedAt: 2, dispatchIds: [],
    })
    const att1 = await runtime.attachToSession({
      requestId: req1Follow.id, sessionId: d1.sessionId, message: 'follow up',
    })
    assert.equal(att1.ok, true)
    assert.equal(existsSync(wt1Path), true)

    runtime.approveSession(d1.sessionId)
    const deadline1 = Date.now() + 3000
    while (Date.now() < deadline1 && runtime.store.getWorktreeBySession(d1.sessionId)?.state !== 'cleaned') {
      await new Promise(r => setTimeout(r, 50))
    }
    assert.equal(runtime.store.getWorktreeBySession(d1.sessionId).state, 'cleaned')

    // 2. Already-cleaned worktree (T-28 state) is restored on attachToSession BEFORE sendToAgent.
    const req2 = runtime.store.addRequest({
      id: 'req_wt_2', text: 't28 task', mode: 'fast', state: 'routing', createdAt: 3, updatedAt: 3, dispatchIds: [],
    })
    const t2 = ensureTicket(runtime, req2.id, { title: 't28' })
    const d2 = await runtime.dispatchTask({
      requestId: req2.id, ticketId: t2.id, workspaceId: ws.id, title: 't28', mandate: 'm', mode: 'new',
    })
    const wt2Path = runtime.store.getSession(d2.sessionId).worktree.path
    await runtime.cleanupSessionWorktree(d2.sessionId, true)
    assert.equal(existsSync(wt2Path), false)
    assert.equal(runtime.store.getSession(d2.sessionId).worktree.state, 'cleaned')
    const s2 = runtime.store.getSession(d2.sessionId)
    s2.state = 'idle'
    s2.holdsSlot = false
    runtime.store.upsertSession(s2)

    const beforeRestoreSends = sentMessages.length
    const req2Follow = runtime.store.addRequest({
      id: 'req_wt_2_f', text: 'retry after cleanup', mode: 'fast', state: 'routing', createdAt: 4, updatedAt: 4, dispatchIds: [],
    })
    const att2 = await runtime.attachToSession({
      requestId: req2Follow.id, sessionId: d2.sessionId, message: 'retry after cleanup',
    })
    assert.equal(att2.ok, true)
    assert.equal(existsSync(wt2Path), true)
    assert.equal(runtime.store.getSession(d2.sessionId).worktree.state, 'active')
    assert.equal(sentMessages.length, beforeRestoreSends + 1)

    // 3. Missing baseRepo -> attachToSession fails closed and NEVER calls sendToAgent.
    const s2Missing = runtime.store.getSession(d2.sessionId)
    s2Missing.state = 'idle'
    s2Missing.holdsSlot = false
    s2Missing.worktree = {
      path: path.join(customRoot, 'gone-worktree'),
      branch: 'sa/t-28-gone',
      baseRepo: path.join(dir, 'gone-repo'),
      state: 'cleaned',
    }
    runtime.store.upsertSession(s2Missing)
    const beforeBlockedSends = sentMessages.length
    const req2Fail = runtime.store.addRequest({
      id: 'req_wt_2_fail', text: 'blocked retry', mode: 'fast', state: 'routing', createdAt: 5, updatedAt: 5, dispatchIds: [],
    })
    const attFail = await runtime.attachToSession({
      requestId: req2Fail.id, sessionId: d2.sessionId, message: 'blocked retry',
    })
    assert.equal(attFail.ok, false)
    assert.match(String(attFail.error), /Worktree directory unavailable/i)
    assert.equal(sentMessages.length, beforeBlockedSends)
    assert.equal(runtime.store.getSession(d2.sessionId).state, 'failed')

    // 4. Structured turn/end error marks failed, stores error, keeps worktree, and ignores trailing idle.
    const req3 = runtime.store.addRequest({
      id: 'req_wt_3', text: 'model error task', mode: 'fast', state: 'routing', createdAt: 6, updatedAt: 6, dispatchIds: [],
    })
    const t3 = ensureTicket(runtime, req3.id, { title: 't3' })
    const d3 = await runtime.dispatchTask({
      requestId: req3.id, ticketId: t3.id, workspaceId: ws.id, title: 't3', mandate: 'm', mode: 'new',
    })
    const wt3Path = runtime.store.getSession(d3.sessionId).worktree.path
    const doneInboxBefore = runtime.store.data.routerInbox.filter(i => i.kind === 'worker_done' && i.sessionId === d3.sessionId).length

    emit('session/event', { id: d3.sessionId }, {
      type: 'turn/end',
      data: {
        turn: 1,
        reason: {
          kind: 'error',
          error: {
            message: 'provider "opencode-go-chat" model "kimi-k3.2-flash" does not support reasoning effort "xhigh"',
            code: 'UNSUPPORTED_REASONING_EFFORT',
          },
        },
      },
    })
    emit('agent/status', { agent: { id: d3.sessionId }, status: 'idle' })
    await new Promise(r => setTimeout(r, 100))

    const s3 = runtime.store.getSession(d3.sessionId)
    assert.equal(s3.state, 'failed')
    assert.match(String(s3.error), /UNSUPPORTED_REASONING_EFFORT/)
    assert.match(String(s3.error), /xhigh/)
    assert.equal(existsSync(wt3Path), true)
    assert.equal(
      runtime.store.data.routerInbox.filter(i => i.kind === 'worker_done' && i.sessionId === d3.sessionId).length,
      doneInboxBefore,
    )
    assert.equal(
      runtime.store.data.routerInbox.filter(i => i.kind === 'worker_failed' && i.sessionId === d3.sessionId).length,
      1,
    )

    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T-28: Router/Worker model errors keep Ticket open, record error details, and support retry/fresh-retry', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-t28-errors-'))
  try {
    const repoDir = path.join(dir, 'repo')
    execFileSync('mkdir', ['-p', repoDir])
    execFileSync('git', ['init'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
    execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
    writeFileSync(path.join(repoDir, 'README.md'), 'hi\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })

    const listeners = new Map()
    let seq = 0
    const fakeCtx = {
      get: (name) => {
        if (name === 'sessionController') {
          return {
            create: async () => ({ sessionId: `sess_t28_${++seq}` }),
            rename: async () => ({}),
            selectModel: async () => ({}),
            cancel: () => {},
            resolveAgent: async (id) => ({
              agent: {
                id: String(id),
                steer: async () => {},
                followup: async () => {},
              },
            }),
          }
        }
        return undefined
      },
      on: (eventName, fn) => {
        const list = listeners.get(eventName) ?? []
        list.push(fn)
        listeners.set(eventName, list)
        return () => {}
      },
      logger: { info: () => {}, warn: () => {} },
    }
    const emit = (eventName, ...args) => {
      for (const fn of listeners.get(eventName) ?? []) fn(...args)
    }

    const runtime = new SuperAgentRuntime(fakeCtx, {
      stateDir: path.join(dir, 'state'),
      defaultWorktreeIsolation: false,
    })
    runtime.start()
    runtime.store.upsertWorkspace({
      id: 'ws_t28', name: 't28-repo', cwd: repoDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 4, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })

    // 1. Router non-retryable model error: keeps Ticket open, stops retry loop, records router error.
    const routerId = 'router_t28'
    runtime.store.data.runtime.routerSessionId = routerId
    const reqRouter = runtime.store.addRequest({
      id: 'req_r_err', text: 'route me', mode: 'fast', state: 'routing', routingStatus: 'routing',
      routingAttempts: 1, createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    const tRouter = ensureTicket(runtime, reqRouter.id, { title: 'router error ticket' })
    reqRouter.ticketId = tRouter.id

    emit('session/event', { id: routerId }, {
      type: 'turn/end',
      data: {
        turn: 1,
        reason: {
          kind: 'error',
          error: {
            message: 'provider "opencode-go-chat" model "kimi-k3.2-flash" does not support reasoning effort "xhigh"',
            code: 'UNSUPPORTED_REASONING_EFFORT',
          },
        },
      },
    })
    emit('agent/status', { agent: { id: routerId }, status: 'idle' })
    await new Promise(r => setTimeout(r, 50))

    assert.equal(runtime.store.data.runtime.routerState, 'error')
    assert.equal(runtime.store.data.runtime.routerErrorCode, 'UNSUPPORTED_REASONING_EFFORT')
    assert.ok(runtime.store.data.runtime.routerErrorAt > 0)
    assert.equal(runtime.store.data.requests.find(r => r.id === reqRouter.id).state, 'failed')
    assert.equal(runtime.store.data.requests.find(r => r.id === reqRouter.id).routingStatus, 'failed')
    assert.equal(runtime.store.getTicket(tRouter.id).status, 'open')
    assert.equal(runtime.store.getTicket(tRouter.id).lastError.source, 'router')
    assert.equal(runtime.store.getTicket(tRouter.id).lastError.code, 'UNSUPPORTED_REASONING_EFFORT')
    assert.equal(runtime.store.getTicket(tRouter.id).lastError.sessionId, routerId)

    // Retry resets request & clears router error.
    const retried = await runtime.retryFailedRequests(reqRouter.id)
    assert.equal(retried.ok, true)
    assert.equal(retried.retried, 1)
    assert.equal(runtime.store.data.runtime.routerError, undefined)
    assert.equal(runtime.store.data.runtime.routerState, 'idle')
    assert.equal(runtime.store.getTicket(tRouter.id).lastError, undefined)

    // 2. Router retryable error (RATE_LIMITED): re-queues with backoff, then clears on assistant/message.
    const reqRetry = runtime.store.addRequest({
      id: 'req_r_429', text: 'rate limited', mode: 'fast', state: 'routing', routingStatus: 'routing',
      routingAttempts: 1, createdAt: 2, updatedAt: 2, dispatchIds: [],
    })
    emit('session/event', { id: routerId }, {
      type: 'turn/end',
      data: {
        turn: 2,
        reason: { kind: 'error', error: { message: '429 rate limit exceeded', code: 'RATE_LIMITED' } },
      },
    })
    assert.equal(runtime.store.data.requests.find(r => r.id === reqRetry.id).routingStatus, 'queued')
    emit('session/event', { id: routerId }, {
      type: 'assistant/message',
      data: { message: { content: [{ type: 'text', text: 'recovered' }] } },
    })
    assert.equal(runtime.store.data.runtime.routerState, 'idle')
    assert.equal(runtime.store.data.runtime.routerError, undefined)

    // 3. Worker model error: keeps Ticket open, snapshot exposes blocked-failed + activeSessionId, retryTicketFresh spawns new session.
    const reqWorker = runtime.store.addRequest({
      id: 'req_w_err', text: 'worker task', mode: 'fast', state: 'routing', createdAt: 3, updatedAt: 3, dispatchIds: [],
    })
    const tWorker = ensureTicket(runtime, reqWorker.id, { title: 'worker error ticket' })
    const startRes = await runtime.startTicketWorker(tWorker)
    assert.equal(startRes.ok, true)
    const oldSid = startRes.sessionId

    emit('session/event', { id: oldSid }, {
      type: 'turn/end',
      data: {
        turn: 1,
        reason: {
          kind: 'error',
          error: { message: 'model unavailable (xhigh unsupported)', code: 'UNSUPPORTED_REASONING_EFFORT' },
        },
      },
    })
    assert.equal(runtime.store.getTicket(tWorker.id).status, 'open')
    assert.equal(runtime.store.getTicket(tWorker.id).lastError.source, 'worker')
    assert.equal(runtime.store.getTicket(tWorker.id).lastError.sessionId, oldSid)
    assert.equal(runtime.store.getSession(oldSid).acceptance.verdict, 'fail')

    const snap = runtime.snapshot()
    const snapTicket = snap.tickets.find(t => t.id === tWorker.id)
    assert.equal(snapTicket.stage, 'blocked-failed')
    assert.equal(snapTicket.activeSessionId, oldSid)

    const freshRes = await runtime.retryTicketFresh(tWorker.id, 'retry with high effort')
    assert.equal(freshRes.ok, true)
    assert.notEqual(freshRes.sessionId, oldSid)
    assert.equal(runtime.store.getSession(oldSid).state, 'aborted')
    assert.equal(runtime.store.getTicket(tWorker.id).lastError, undefined)

    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
