import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SuperAgentRuntime,
  createLocalTrack,
  deriveRequestState,
  formatOrchestratorPhase,
  isSessionAwaitingReview,
  syncLocalTrackFile,
} from '../lib/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function extractFunctionSource(code, name) {
  const start = code.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `missing function ${name} in lib/client.js`)
  let depth = 0
  let i = code.indexOf('{', start)
  const bodyStart = i
  for (; i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  assert.ok(depth === 0, `unbalanced braces for ${name}`)
  return code.slice(start, i + 1)
}

function loadClientReviewHelpers() {
  const code = readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
  const helperFn = new Function(`${extractFunctionSource(code, 'isSessionInReviewStage')}; return isSessionInReviewStage;`)()
  const labelFn = new Function(
    `${extractFunctionSource(code, 'isSessionInReviewStage')};
     ${extractFunctionSource(code, 'sessionStateLabel')};
     return sessionStateLabel;`,
  )()
  const start = code.indexOf('const phaseText =')
  assert.ok(start >= 0, 'missing phaseText declaration in lib/client.js')
  const end = code.indexOf('const repoName =', start)
  assert.ok(end > start, 'missing repoName anchor in lib/client.js')
  const snippet = code.slice(start, end)
  const stageFn = new Function('s', 'openQ', 'isSessionInReviewStage', `${snippet}\nreturn stage;`)
  return { code, helperFn, labelFn, deriveStage: (s, openQ) => stageFn(s, openQ, helperFn) }
}

test('formatOrchestratorPhase maps planner review passes and other roles', () => {
  assert.equal(formatOrchestratorPhase({ role: 'planner', reason: 'review', plan: '# p', reviewRound: 1 }), 'review R1')
  assert.equal(formatOrchestratorPhase({ role: 'planner', reason: 'handoff', plan: '# p', reviewRound: 0 }), 'review')
  assert.equal(formatOrchestratorPhase({ role: 'planner', reason: 'activate', plan: null, reviewRound: 0 }), 'planner')
  assert.equal(formatOrchestratorPhase({ role: 'planner', reason: 'done', plan: '# p', reviewRound: 2 }), 'planner R2')
  assert.equal(formatOrchestratorPhase({ role: 'executor', reason: 'handoff', reviewRound: 1 }), 'executor R1')
  assert.equal(formatOrchestratorPhase({ role: 'executor', reason: 'review', plan: '# p', reviewRound: 0 }), 'executor')
  assert.equal(formatOrchestratorPhase({ role: null }), undefined)
  assert.equal(formatOrchestratorPhase(undefined), undefined)
  assert.equal(formatOrchestratorPhase(null), undefined)
})

test('isSessionAwaitingReview and deriveRequestState treat idle awaitingReview as attention', () => {
  const req = {
    id: 'req_1',
    text: 't',
    mode: 'fast',
    state: 'in_progress',
    createdAt: 1,
    updatedAt: 1,
    dispatchIds: [],
  }
  const base = {
    id: 's1',
    ticketKey: 'T-1',
    workspaceId: 'ws',
    requestId: req.id,
    title: 'task',
    orchestratorEnabled: true,
    turns: 1,
    inputTokens: 0,
    outputTokens: 0,
    pendingQuestionCount: 0,
    holdsSlot: false,
    createdAt: 1,
    updatedAt: 1,
  }

  assert.equal(isSessionAwaitingReview({ state: 'idle', awaitingReview: true }), true)
  assert.equal(isSessionAwaitingReview({ state: 'idle', awaitingReview: undefined }), true)
  assert.equal(isSessionAwaitingReview({ state: 'done', awaitingReview: false }), false)
  assert.equal(isSessionAwaitingReview({ state: 'failed', awaitingReview: true }), false)
  assert.equal(isSessionAwaitingReview({ state: 'running', awaitingReview: true }), true)

  assert.equal(
    deriveRequestState(req, [{ ...base, state: 'idle', awaitingReview: true }], []),
    'attention',
  )
  assert.equal(
    deriveRequestState(req, [{ ...base, state: 'idle' }], []),
    'attention',
  )
  assert.equal(
    deriveRequestState(req, [{ ...base, state: 'running', awaitingReview: false }], []),
    'in_progress',
  )
  assert.equal(
    deriveRequestState(req, [{ ...base, state: 'done', awaitingReview: false }], []),
    'done',
  )
})

test('syncLocalTrackFile marks awaiting-review sessions unchecked and review-labelled', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-trk-review-'))
  try {
    const track = createLocalTrack(dir, {
      id: 'TRK-R',
      title: 'Review track',
      requirement: 'check review label',
      mode: 'single',
      repos: ['org/repo'],
    })
    const session = {
      id: 's1',
      ticketKey: 'T-1',
      workspaceId: 'w1',
      trackId: 'TRK-R',
      title: 'x',
      state: 'idle',
      awaitingReview: true,
      orchestratorEnabled: true,
      turns: 1,
      inputTokens: 0,
      outputTokens: 0,
      pendingQuestionCount: 0,
      holdsSlot: false,
      createdAt: 1,
      updatedAt: 1,
    }
    syncLocalTrackFile(track, [session])
    let md = readFileSync(track.trackFile, 'utf8')
    assert.ok(md.includes('- [ ] **T-1** (review)'), md)

    syncLocalTrackFile(track, [{ ...session, state: 'done', awaitingReview: false }])
    md = readFileSync(track.trackFile, 'utf8')
    assert.ok(md.includes('- [x] **T-1** (done)'), md)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('runtime syncs orchestrator review phase on events, enters idle review, and reaches done on approve', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-rt-review-'))
  try {
    const listeners = new Map()
    const orchState = { value: undefined }
    const ctx = {
      get: (name) => {
        if (name === 'sessionProjections') {
          return { stateOf: (_s, key) => (key === 'orchestrator' ? orchState.value : undefined) }
        }
        if (name === 'sessionController') {
          return {
            resolveAgent: async (id) => ({ agent: { id: String(id), status: 'running', steer: async () => {}, followup: async () => {} } }),
          }
        }
        return undefined
      },
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
        return () => {}
      },
      logger: { info: () => {}, warn: () => {} },
    }
    const emit = (event, ...args) => {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    }

    const runtime = new SuperAgentRuntime(ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    runtime.start()
    try {
      runtime.store.upsertWorkspace({
        id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [],
        defaultOrchestrator: true, maxConcurrency: 2, createdAt: 1, updatedAt: 1,
      })
      runtime.store.addRequest({
        id: 'req_1', text: 'review flow', mode: 'fast', state: 'in_progress',
        createdAt: 1, updatedAt: 1, dispatchIds: [],
      })
      runtime.store.upsertSession({
        id: 'sess_1', ticketKey: 'T-1', workspaceId: 'ws_1', requestId: 'req_1',
        title: 'review flow', state: 'running', phase: 'executor',
        orchestratorEnabled: true, turns: 1, inputTokens: 0, outputTokens: 0,
        pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 1,
      })

      orchState.value = { role: 'planner', reason: 'review', plan: '# plan', reviewRound: 1 }
      emit('session/event', { id: 'sess_1' }, { type: 'tool/result', data: {} })
      let s = runtime.store.getSession('sess_1')
      assert.equal(s.state, 'running')
      assert.equal(s.phase, 'review R1')

      const { code, deriveStage, labelFn } = loadClientReviewHelpers()
      assert.equal(deriveStage(s, undefined), 'review')
      assert.equal(labelFn(s), '评审中')

      orchState.value = { role: 'planner', reason: 'done', plan: '# plan', reviewRound: 1 }
      emit('agent/status', { agent: { id: 'sess_1', status: 'idle', session: {} }, status: 'idle' })
      s = runtime.store.getSession('sess_1')
      assert.equal(s.state, 'idle')
      assert.equal(s.awaitingReview, true)
      assert.equal(s.phase, 'planner R1')
      assert.equal(runtime.store.data.requests[0].state, 'attention')
      assert.equal(deriveStage(s, undefined), 'review')
      assert.equal(labelFn(s), '评审中')

      runtime.approveSession('sess_1')
      s = runtime.store.getSession('sess_1')
      assert.equal(s.state, 'done')
      assert.equal(s.awaitingReview, false)
      assert.equal(runtime.store.data.requests[0].state, 'done')
      assert.ok(runtime.store.data.requests[0].completedAt > 0)
      assert.equal(deriveStage(s, undefined), 'done')
      assert.equal(labelFn(s), '已完成')

      assert.equal(code.includes('sessionStateLabel'), true)
      assert.equal(code.includes('评审中'), true)
    } finally {
      runtime.stop()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('compiled client derives review stage for both awaitingReview and orchestrator review phase', () => {
  const { deriveStage } = loadClientReviewHelpers()
  assert.equal(deriveStage({ state: 'idle', awaitingReview: true, phase: 'planner R1' }, undefined), 'review')
  assert.equal(deriveStage({ state: 'running', phase: 'review R1' }, undefined), 'review')
  assert.equal(deriveStage({ state: 'running', phase: 'planner' }, undefined), 'planning')
  assert.equal(deriveStage({ state: 'running', phase: 'executor R1' }, undefined), 'executing')
  assert.equal(deriveStage({ state: 'done', awaitingReview: false }, undefined), 'done')
  assert.equal(deriveStage({ state: 'idle', awaitingReview: false }, undefined), 'done')
  assert.equal(deriveStage({ state: 'failed' }, undefined), 'error')
  assert.equal(deriveStage({ state: 'pending' }, undefined), 'ask')
  assert.equal(deriveStage({ state: 'idle', awaitingReview: true }, { id: 'q1' }), 'ask')
})
