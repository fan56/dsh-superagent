import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import {
  DecisionClient,
  QuestionQueue,
  SuperAgentRuntime,
  SuperAgentStore,
  TelemetryCollector,
  dispatchRpc,
  syncLocalTrackFile,
} from '../lib/index.js'
import { DEFAULT_SETTINGS } from '../lib/config.js'

function seedRuntime(dir, extra = {}) {
  const store = new SuperAgentStore(dir)
  const telemetry = new TelemetryCollector(dir, { enabled: true })
  const settings = { ...DEFAULT_SETTINGS, stateDir: dir, questionPolicy: 'human_only', decisionEnabled: false }
  const decision = new DecisionClient({ getSettings: () => settings, telemetry })
  store.upsertWorkspace({
    id: 'ws_a', name: 'alpha', cwd: dir, description: '', tags: [],
    defaultOrchestrator: true, maxConcurrency: 4, createdAt: 1, updatedAt: 1,
  })
  store.upsertSession({
    id: 'sess_a', ticketKey: 'T-101', workspaceId: 'ws_a', title: 'Worker A',
    state: 'running', orchestratorEnabled: true, turns: 0, inputTokens: 0, outputTokens: 0,
    pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 1, ...extra,
  })
  return { dir, store, telemetry, settings, decision }
}

function makeQueueContext() {
  const listeners = []
  const surfaces = []
  const askSurfaces = {
    register(surface) {
      surfaces.push(surface)
      return () => {
        const idx = surfaces.indexOf(surface)
        if (idx >= 0) surfaces.splice(idx, 1)
      }
    },
  }
  const ctx = {
    get(name) { return name === 'askSurfaces' ? askSurfaces : undefined },
    on(event, fn, opts) {
      const entry = { event, fn, opts }
      listeners.push(entry)
      return () => {
        const idx = listeners.indexOf(entry)
        if (idx >= 0) listeners.splice(idx, 1)
      }
    },
  }
  return { ctx, listeners, surfaces }
}

test('question queue registers prepended waterfall next to ask surface and dedupes a router race', async () => {
  const { dir, store, telemetry, decision, settings } = seedRuntime(mkdtempSync(path.join(tmpdir(), 'sa-q-race-')))
  try {
    const queue = new QuestionQueue({ store, getSettings: () => settings, decision, telemetry })
    const fake = makeQueueContext()
    const dispose = queue.install(fake.ctx)
    assert.equal(fake.listeners.length, 1)
    assert.equal(fake.listeners[0].event, 'user-questions/request')
    assert.equal(fake.listeners[0].opts.prepend, true)
    assert.equal(fake.listeners[0].opts.global, true)
    assert.equal(fake.surfaces.length, 1)
    assert.equal(fake.surfaces[0].name, 'superagent-dashboard')

    const request = {
      agent: { id: 'sess_a' },
      callId: 'call_race_clarify',
      questions: [
        {
          id: 'q1', question: 'Pick target repos', header: 'Range',
          options: [{ label: 'A', description: 'repo A' }, { label: 'B' }],
          multiSelect: true,
        },
        { id: 'q2', question: 'Anything else?' },
      ],
    }
    const handler = fake.listeners[0].fn
    const viaWaterfall = handler(request, () => { throw new Error('next should not be called for a claimed session') })
    const viaSurface = fake.surfaces[0].ask(request)
    // Both entries must resolve to the exact same pending question record.
    assert.equal(store.data.questions.length, 1)
    const q = store.data.questions[0]
    assert.equal(q.sessionId, 'sess_a')
    assert.equal(q.items.length, 2)
    assert.equal(q.items[0].options.length, 2)
    assert.equal(q.items[0].multiSelect, true)
    assert.equal(store.getSession('sess_a').state, 'pending')
    assert.equal(store.getSession('sess_a').holdsSlot, false)

    const payload = {
      answers: [
        { id: 'q1', selected: ['A', 'B'], custom: 'prefer A' },
        { id: 'q2', selected: [], custom: 'just this' },
      ],
    }
    const answered = await queue.answer(q.id, payload, 'dashboard')
    assert.equal(answered.ok, true)
    const [a1, a2] = await Promise.all([viaWaterfall, viaSurface])
    assert.deepEqual(a1.answers, payload.answers)
    assert.deepEqual(a2.answers, payload.answers)
    assert.equal(store.data.questions.length, 1)
    assert.equal(store.data.questions[0].state, 'answered_human')
    assert.deepEqual(store.data.questions[0].answer, payload)
    assert.equal(store.getSession('sess_a').state, 'running')
    assert.equal(store.getSession('sess_a').holdsSlot, true)
    dispose()
    assert.equal(fake.listeners.length, 0)
    assert.equal(fake.surfaces.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('question queue waterfall delegates unclaimed sessions to next()', async () => {
  const { dir, store, telemetry, decision, settings } = seedRuntime(mkdtempSync(path.join(tmpdir(), 'sa-q-deleg-')))
  try {
    const queue = new QuestionQueue({ store, getSettings: () => settings, decision, telemetry })
    const fake = makeQueueContext()
    const dispose = queue.install(fake.ctx)
    const handler = fake.listeners[0].fn
    const foreignRequest = { agent: { id: 'other-agent' }, questions: [{ id: 'x', question: 'hi' }] }
    const delegated = await handler(foreignRequest, async () => ({ answers: [{ id: 'x', selected: ['delegated'] }] }))
    assert.deepEqual(delegated.answers[0].selected, ['delegated'])
    assert.equal(store.data.questions.length, 0)
    dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('abortOpenFor rejects the pending waiter and marks the question aborted', async () => {
  const { dir, store, telemetry, decision, settings } = seedRuntime(mkdtempSync(path.join(tmpdir(), 'sa-q-abort-')))
  try {
    const queue = new QuestionQueue({ store, getSettings: () => settings, decision, telemetry })
    let observed
    const pending = queue.enqueueAndWait({
      agent: { id: 'sess_a' },
      callId: 'call_abort_1',
      questions: [{ id: 'q1', question: 'Continue?' }],
    }).catch((err) => { observed = err; throw err })
    pending.catch(() => {})
    await new Promise(resolve => setImmediate(resolve))
    const q = store.data.questions[0]
    assert.equal(q.state, 'pending_human')
    queue.abortOpenFor({ sessionId: 'sess_a' })
    await assert.rejects(pending, /question aborted/)
    assert.ok(observed instanceof Error)
    assert.equal(observed.code, 'ASK_ABORTED')
    assert.equal(store.data.questions.find(item => item.id === q.id).state, 'aborted')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeFakeRuntimeHost() {
  const listeners = new Map()
  const agents = new Map()
  const calls = { created: [], steered: [], followedUp: [], selectedModels: [] }
  let seq = 0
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
    selectModel: async (req) => { calls.selectedModels.push(req); return { selected: req } },
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    cancel: () => {},
    prompt: async () => ({ accepted: true }),
  }
  const services = {
    sessionController: controller,
    workspaceRegistry: { create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }) },
  }
  const ctx = {
    get: (name) => services[name],
    on: (event, fn, opts) => {
      if (!listeners.has(event)) listeners.set(event, [])
      const entry = { fn, opts }
      listeners.get(event).push(entry)
      return () => {
        const list = listeners.get(event) ?? []
        const idx = list.indexOf(entry)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
  }
  const emit = (event, ...args) => {
    for (const item of listeners.get(event) ?? []) item.fn(...args)
  }
  return { ctx, calls, emit, ensureAgent, agents, services }
}

test('managed worker prompts are user-sourced and instruct grilling/wayfinder clarification', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-guidance-'))
  try {
    const host = makeFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 2, worktreeRoot: dir, defaultWorktreeIsolation: false })
    runtime.start()
    try {
      runtime.store.upsertWorkspace({
        id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [],
        defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
      })
      runtime.store.addRequest({
        id: 'req_1', text: '请实现一个新界面', mode: 'fast', state: 'routing',
        createdAt: 1, updatedAt: 1, dispatchIds: [],
      })
      const tUi = runtime.store.createTicketForRequest({ requestId: 'req_1', title: 'UI work', requirement: '请实现一个新界面', repos: [] }).ticket
      const res = await runtime.dispatchTask({
        requestId: 'req_1', ticketId: tUi.id, workspaceId: 'ws_1', title: 'UI work', mandate: 'do the UI', mode: 'new',
      })
      assert.equal(res.ok, true)
      assert.equal(host.calls.followedUp.length, 1)
      const prompt = host.calls.followedUp[0].msg.content.map(part => part.text ?? '').join('\n')
      assert.equal(host.calls.followedUp[0].msg.source.kind, 'user')
      assert.ok(prompt.includes('ask_user_question'))
      assert.ok(prompt.includes('grilling'))
      assert.ok(prompt.includes('wayfinder'))
      assert.ok(prompt.includes('[Requirement Clarification]'))
      assert.ok(prompt.includes('Do NOT call ask_user_question') === false)

      // Wayfinder intake mode injects an explicit wayfinder clarification instruction.
      runtime.store.addRequest({
        id: 'req_way', text: '探索一个新的多仓方案', mode: 'wayfinder', state: 'routing',
        createdAt: 2, updatedAt: 2, dispatchIds: [],
      })
      const before = host.calls.followedUp.length
      const tWay = runtime.store.createTicketForRequest({ requestId: 'req_way', title: 'Wayfinder work', requirement: '探索一个新的多仓方案', repos: [] }).ticket
      const resW = await runtime.dispatchTask({
        requestId: 'req_way', ticketId: tWay.id, workspaceId: 'ws_1', title: 'Wayfinder work', mandate: 'explore', mode: 'new',
      })
      assert.equal(resW.ok, true)
      const wayPrompt = host.calls.followedUp[before].msg.content.map(part => part.text ?? '').join('\n')
      assert.ok(wayPrompt.includes('[Intake Mode: wayfinder]'))
      assert.ok(wayPrompt.includes('wayfinder'))
      assert.ok(wayPrompt.includes('grilling'))
      assert.equal(host.calls.followedUp[before].msg.source.kind, 'user')

      // Ticket binding: dispatches are bound to real Tickets, never legacy Tracks.
      const trackDir = path.join(dir, 'tracks', 'TRK-P')
      runtime.store.upsertTrack({
        id: 'TRK-P', title: 'Legacy track', requirement: 'x', mode: 'single',
        trackDir, trackFile: path.join(trackDir, 'TRACK.md'), repos: [], sessionIds: [], issues: [],
        state: 'active', createdAt: 1, updatedAt: 1,
      })
      runtime.store.addRequest({
        id: 'req_p1', text: 'one', mode: 'fast', state: 'routing', trackId: 'TRK-P',
        createdAt: 3, updatedAt: 3, dispatchIds: [],
      })
      const tP1 = runtime.store.createTicketForRequest({ requestId: 'req_p1', title: 'P1', requirement: 'one', repos: [] }).ticket
      const p1 = await runtime.dispatchTask({ requestId: 'req_p1', ticketId: tP1.id, workspaceId: 'ws_1', title: 'P1', mandate: 'a', mode: 'new' })
      assert.equal(p1.ok, true)
      assert.equal(runtime.store.getSession(p1.sessionId).ticketId, tP1.id)
      assert.equal(runtime.store.getSession(p1.sessionId).ticketKey, tP1.id)
      assert.equal(runtime.store.getTrack('TRK-P').primarySessionId, undefined, 'legacy Track is never bound by Ticket dispatch')
      runtime.store.addRequest({
        id: 'req_p2', text: 'two', mode: 'fast', state: 'routing', trackId: 'TRK-P',
        createdAt: 4, updatedAt: 4, dispatchIds: [],
      })
      const tP2 = runtime.store.createTicketForRequest({ requestId: 'req_p2', title: 'P2', requirement: 'two', repos: [] }).ticket
      const p2 = await runtime.dispatchTask({ requestId: 'req_p2', ticketId: tP2.id, workspaceId: 'ws_1', title: 'P2', mandate: 'b', mode: 'new' })
      assert.equal(p2.ok, true)
      assert.notEqual(p2.sessionId, p1.sessionId)
      assert.equal(runtime.store.getSession(p2.sessionId).ticketId, tP2.id)
      assert.equal(runtime.store.getTrack('TRK-P').primarySessionId, undefined)
    } finally {
      runtime.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('continuing/aborted session aborts open questions and late continued answers fall back to steer', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-cont-'))
  try {
    const host = makeFakeRuntimeHost()
    let answerBehavior = 'throw'
    host.services.userQuestions = {
      answer: () => {
        if (answerBehavior === 'throw') throw new Error('host projection unavailable')
        return false
      },
    }
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 2, worktreeRoot: dir, defaultWorktreeIsolation: false })
    runtime.start()
    try {
      runtime.store.upsertWorkspace({
        id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [],
        defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
      })
      runtime.store.upsertSession({
        id: 'sess_cont', ticketKey: 'T-200', workspaceId: 'ws_1', title: 'Continued worker',
        state: 'running', orchestratorEnabled: true, turns: 1, inputTokens: 0, outputTokens: 0,
        pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 1,
      })
      const q = {
        id: 'q_cont', sessionId: 'sess_cont', workspaceId: 'ws_1', callId: 'call_old',
        items: [{ id: 'i1', question: 'Which mode?' }], category: 'requirement', priority: 1,
        state: 'pending_human', hardHumanGate: false, continued: true, createdAt: 1,
      }
      runtime.store.upsertQuestion(q)
      const ok1 = await runtime.deliverContinuedAnswer(q, { answers: [{ id: 'i1', selected: [], custom: 'Thrown fallback' }] })
      assert.equal(ok1, true)
      assert.equal(host.calls.steered.length, 1)
      assert.equal(host.calls.steered[0].id, 'sess_cont')
      assert.equal(host.calls.steered[0].msg.source.kind, 'user')
      const txt1 = host.calls.steered[0].msg.content.map(p => p.text ?? '').join('\n')
      assert.ok(txt1.includes('Which mode?'))
      assert.ok(txt1.includes('Thrown fallback'))

      answerBehavior = 'false'
      const ok2 = await runtime.deliverContinuedAnswer(q, { answers: [{ id: 'i1', selected: ['OptA'] }] })
      assert.equal(ok2, true)
      assert.equal(host.calls.steered.length, 2)
      assert.ok(host.calls.steered[1].msg.content.map(p => p.text ?? '').join('\n').includes('OptA'))

      // finishSession rejects a pending waiter through abortOpenFor.
      const pending = runtime.questions.enqueueAndWait({
        agent: { id: 'sess_cont' },
        callId: 'call_finish',
        questions: [{ id: 'f1', question: 'Still there?' }],
      })
      assert.equal(runtime.store.getSession('sess_cont').state, 'pending')
      await runtime.finishSession('sess_cont')
      await assert.rejects(pending, /aborted|ASK_ABORTED/)
      assert.equal(runtime.store.getSession('sess_cont').state, 'done')
    } finally {
      runtime.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('syncLocalTrackFile keeps idle awaiting-review sessions active; finishTrack closes only explicitly', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-track-state-'))
  try {
    const host = makeFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 2, worktreeRoot: dir, defaultWorktreeIsolation: false })
    runtime.start()
    try {
      runtime.store.upsertWorkspace({
        id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [],
        defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
      })
      const trackDir = path.join(dir, 'tracks', 'TRK-9')
      const track = {
        id: 'TRK-9', title: 'State machine', requirement: 'x', mode: 'single',
        trackDir, trackFile: path.join(trackDir, 'TRACK.md'), repos: [], sessionIds: ['sess_i'], issues: [],
        state: 'active', createdAt: 1, updatedAt: 1,
      }
      const idleSess = {
        id: 'sess_i', ticketKey: 'T-9', workspaceId: 'ws_1', trackId: 'TRK-9', title: 'Idle awaiting review',
        state: 'idle', awaitingReview: true, orchestratorEnabled: true, turns: 1, inputTokens: 0, outputTokens: 0,
        pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1,
      }
      syncLocalTrackFile(track, [idleSess])
      assert.equal(track.state, 'active')
      syncLocalTrackFile(track, [{ ...idleSess, state: 'done', awaitingReview: false }])
      assert.equal(track.state, 'done')
      syncLocalTrackFile(track, [{ ...idleSess, state: 'aborted' }])
      assert.equal(track.state, 'failed')

      runtime.store.upsertTrack({ ...track, state: 'active' })
      runtime.store.upsertSession(idleSess)
      await runtime.finishTrack('TRK-9')
      const finished = runtime.store.getTrack('TRK-9')
      assert.equal(finished.state, 'done')
      assert.equal(readFileSync(finished.trackFile, 'utf8').includes('**State**: `done`'), true)
    } finally {
      runtime.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('replyInIssue answers a single open question with the reply and rejects while multiple questions remain', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-reply-'))
  try {
    const host = makeFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 2, worktreeRoot: dir, defaultWorktreeIsolation: false })
    runtime.start()
    try {
      runtime.store.upsertWorkspace({
        id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [],
        defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
      })
      const trackDir = path.join(dir, 'tracks', 'TRK-1')
      runtime.store.upsertTrack({
        id: 'TRK-1', title: 'Issue carrier', requirement: 'x', mode: 'single',
        trackDir, trackFile: path.join(trackDir, 'TRACK.md'), repos: [], sessionIds: ['sess_1'], issues: [],
        primarySessionId: 'sess_1', state: 'active', createdAt: 1, updatedAt: 1,
      })
      runtime.store.upsertSession({
        id: 'sess_1', ticketKey: 'T-1', workspaceId: 'ws_1', trackId: 'TRK-1', title: 'Primary worker',
        state: 'running', orchestratorEnabled: true, turns: 0, inputTokens: 0, outputTokens: 0,
        pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 1,
      })

      // Two open questions -> free reply is refused, nothing is created.
      const pA = runtime.questions.enqueueAndWait({ agent: { id: 'sess_1' }, callId: 'cA', questions: [{ id: 'a1', question: 'Q A?' }] })
      const pB = runtime.questions.enqueueAndWait({ agent: { id: 'sess_1' }, callId: 'cB', questions: [{ id: 'b1', question: 'Q B?' }] })
      const pendingByCall = new Map([['cA', pA], ['cB', pB]])
      await assert.rejects(
        dispatchRpc(runtime, 'issue/reply', { trackId: 'TRK-1', text: '答案' }),
        /逐项作答/,
      )
      // Answer both directly; first answer clears one question.
      const qs = runtime.store.data.questions.slice().sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id))
      await runtime.questions.answer(qs[0].id, { answers: [{ id: qs[0].items[0].id, selected: ['a'] }] }, 'dashboard')
      // One question left, single item -> issue/reply custom answer unlocks it.
      const replyRes = await dispatchRpc(runtime, 'issue/reply', { trackId: 'TRK-1', text: '用方案 B' })
      assert.equal(replyRes.ok, true)
      assert.equal(replyRes.dispatched, false)
      assert.equal(replyRes.model, 'question/answer')
      assert.equal(replyRes.answeredQuestionId, qs[1].id)
      const ans = await pendingByCall.get(qs[1].callId)
      const singleAnswer = ans.answers[0]
      assert.equal(singleAnswer.custom, '用方案 B')
      assert.equal(runtime.store.getSession('sess_1').state, 'running')
      const trackQa = JSON.parse(readFileSync(path.join(trackDir, 'QA.json'), 'utf8'))
      assert.ok(trackQa.some(t => t.kind === 'clarify' && t.content.includes('用方案 B')))

      // No open question -> direct reply is attached to the primary session without creating a new one.
      const createdBefore = host.calls.created.length
      const steerBefore = host.calls.steered.length
      const reply2 = await dispatchRpc(runtime, 'issue/reply', { trackId: 'TRK-1', text: '请继续检查测试' })
      assert.equal(reply2.ok, true)
      assert.equal(reply2.dispatched, true)
      assert.equal(reply2.replySessionId, 'sess_1')
      assert.equal(host.calls.created.length, createdBefore)
      assert.equal(host.calls.steered.length, steerBefore + 1)
      assert.equal(host.calls.steered.at(-1).id, 'sess_1')
      assert.equal(host.calls.steered.at(-1).msg.source.kind, 'user')
      const trackQa2 = JSON.parse(readFileSync(path.join(trackDir, 'QA.json'), 'utf8'))
      const lastTwo = trackQa2.slice(-2)
      assert.equal(lastTwo[0].role, 'user')
      assert.ok(lastTwo[0].content.includes('请继续检查测试'))
      assert.equal(lastTwo[1].kind, 'dispatch')
    } finally {
      runtime.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('real Cordis userQuestions.ask -> SuperAgent queue -> issue question/answer -> QA clarification', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-real-cordis-'))
  const ctx = new Context()
  try {
    const agents = new Map()
    const steered = []
    ctx.provide('agents', { get: (id) => agents.get(id) })
    const uqFiber = ctx.plugin(UserQuestionService)
    await uqFiber.await()
    assert.ok(ctx.get('userQuestions'))

    const agent = {
      id: 'sess_live',
      session: { header: { origin: 'user', cwd: dir }, projections: {} },
      steer: (msg) => { steered.push({ id: 'sess_live', msg }) },
      followup: (msg) => { steered.push({ id: 'sess_live', msg }) },
    }
    agents.set('sess_live', agent)
    ctx.provide('sessionController', {
      resolveAgent: async (id) => ({ agent: agents.get(String(id)) }),
      create: async () => { throw new Error('issue reply must not create a new session') },
      cancel: () => {},
    })

    const runtime = new SuperAgentRuntime(ctx, {
      stateDir: dir, maxConcurrentWorkers: 2, questionPolicy: 'human_only',
      decisionEnabled: false, defaultWorktreeIsolation: false,
    })
    runtime.start()
    try {
      runtime.store.upsertWorkspace({
        id: 'ws_live', name: 'repo', cwd: dir, description: '', tags: [],
        defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
      })
      const trackDir = path.join(dir, 'tracks', 'TRK-LIVE')
      runtime.store.upsertTrack({
        id: 'TRK-LIVE', title: 'Live clarifications', requirement: 'x', mode: 'single',
        trackDir, trackFile: path.join(trackDir, 'TRACK.md'), repos: [], sessionIds: ['sess_live'], issues: [],
        primarySessionId: 'sess_live', state: 'active', createdAt: 1, updatedAt: 1,
      })
      runtime.store.upsertSession({
        id: 'sess_live', ticketKey: 'T-777', workspaceId: 'ws_live', trackId: 'TRK-LIVE',
        title: 'Live worker', state: 'running', orchestratorEnabled: true, turns: 0,
        inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 1,
      })
      runtime.store.addRequest({
        id: 'req_live', text: '请确定范围', mode: 'wayfinder', state: 'routing',
        trackId: 'TRK-LIVE', createdAt: 1, updatedAt: 1, dispatchIds: [],
      })

      const askPromise = ctx.get('userQuestions').ask({
        agent,
        questions: [{
          id: 'scope', header: 'Range', question: '这个需求要包含哪些仓库？',
          detail: '需求范围存在实质歧义，需要用户决定。',
          options: [{ label: '只改前端' }, { label: '前后端都改' }],
        }],
      })
      askPromise.catch(() => {})
      // Let the waterfall listener persist the question.
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(runtime.store.data.questions.length, 1)
      const q = runtime.store.data.questions[0]
      assert.equal(q.state, 'pending_human')
      assert.equal(q.sessionId, 'sess_live')
      assert.equal(q.category, 'other')
      assert.equal(runtime.store.getSession('sess_live').state, 'pending')
      assert.equal(runtime.store.getSession('sess_live').holdsSlot, false)
      const snap = runtime.snapshot()
      assert.equal(snap.pendingQuestionsTotal, 1)
      assert.equal(snap.questions[0].id, q.id)
      assert.equal(snap.sessions.find(s => s.id === 'sess_live').state, 'pending')
      assert.equal(runtime.store.data.routerInbox.some(i => i.kind === 'question_escalated' && i.questionId === q.id), true)

      // User answers the option inside the Issue detail (same RPC the UI calls).
      const answerRes = await dispatchRpc(runtime, 'question/answer', {
        questionId: q.id,
        answers: [{ id: 'scope', selected: ['前后端都改'] }],
      })
      assert.equal(answerRes.question.state, 'answered_human')
      const toolAnswer = await askPromise
      assert.deepEqual(toolAnswer.answers, [{ id: 'scope', selected: ['前后端都改'] }])
      assert.equal(runtime.store.getSession('sess_live').state, 'running')
      assert.equal(runtime.store.getSession('sess_live').holdsSlot, true)
      const trackQa = JSON.parse(readFileSync(path.join(trackDir, 'QA.json'), 'utf8'))
      assert.ok(trackQa.some(t => t.kind === 'clarify' && t.content.includes('前后端都改')))

      // Follow-up reply inside the Issue goes to the bound primary session; no new session.
      const replyRes = await dispatchRpc(runtime, 'issue/reply', { trackId: 'TRK-LIVE', text: '请补充安全边界测试' })
      assert.equal(replyRes.ok, true)
      assert.equal(replyRes.replySessionId, 'sess_live')
      assert.equal(steered.length, 1)
      assert.equal(steered[0].msg.source.kind, 'user')
      assert.ok(steered[0].msg.content.map(p => p.text ?? '').join('\n').includes('请补充安全边界测试'))
    } finally {
      runtime.stop()
      await uqFiber.dispose()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
