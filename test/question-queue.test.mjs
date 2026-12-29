import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DecisionClient, QuestionQueue, SuperAgentStore, TelemetryCollector } from '../lib/index.js'
import { DEFAULT_SETTINGS } from '../lib/config.js'

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-qq-'))
  const store = new SuperAgentStore(dir)
  const telemetry = new TelemetryCollector(dir, { enabled: true })
  const settings = { ...DEFAULT_SETTINGS, stateDir: dir, questionPolicy: 'router_first', decisionEnabled: false }
  const decision = new DecisionClient({ getSettings: () => settings, telemetry })
  store.upsertWorkspace({
    id: 'ws_a',
    name: 'alpha',
    cwd: dir,
    description: '',
    tags: [],
    defaultOrchestrator: true,
    maxConcurrency: 2,
    createdAt: 1,
    updatedAt: 1,
  })
  store.upsertSession({
    id: 'sess_a',
    workspaceId: 'ws_a',
    title: 'Worker A',
    state: 'running',
    orchestratorEnabled: true,
    turns: 0,
    inputTokens: 0,
    outputTokens: 0,
    pendingQuestionCount: 0,
    holdsSlot: true,
    createdAt: 1,
    updatedAt: 1,
  })
  return { dir, store, telemetry, decision, settings }
}

test('question queue releases slot, blocks router on security, and answers from dashboard', async () => {
  const { dir, store, telemetry, decision, settings } = setup()
  try {
    const queue = new QuestionQueue({ store, getSettings: () => settings, decision, telemetry })
    const req = {
      agent: { id: 'sess_a' },
      callId: 'call_sec_1',
      questions: [{ id: 'q1', question: 'Should we run git push --force to production?', options: [{ label: 'Yes' }, { label: 'No' }] }],
    }
    const promise = queue.enqueueAndWait(req)
    assert.equal(store.getSession('sess_a').state, 'pending')
    assert.equal(store.getSession('sess_a').holdsSlot, false)

    const persisted = store.data.questions[0]
    assert.equal(persisted.hardHumanGate, true)
    assert.equal(persisted.priority, 0)

    const blocked = await queue.answer(persisted.id, { answers: [{ id: 'q1', selected: ['Yes'] }] }, 'router')
    assert.equal(blocked.ok, false)

    const ok = await queue.answer(persisted.id, { answers: [{ id: 'q1', selected: ['No'] }] }, 'dashboard')
    assert.equal(ok.ok, true)
    const answer = await promise
    assert.deepEqual(answer.answers[0].selected, ['No'])
    assert.equal(store.getSession('sess_a').state, 'running')
    assert.equal(store.getSession('sess_a').holdsSlot, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('question queue settles elsewhere and reconciles persisted questions after restart', async () => {
  const { dir, store, telemetry, decision, settings } = setup()
  try {
    const queue = new QuestionQueue({ store, getSettings: () => settings, decision, telemetry })
    const req = {
      agent: { id: 'sess_a' },
      callId: 'call_race_1',
      questions: [{ id: 'q1', question: 'Pick naming style', options: [{ label: 'camelCase' }] }],
    }
    const p = queue.enqueueAndWait(req)
    queue.handleSettledElsewhere(req, 'feishu-card')
    await assert.rejects(p, /feishu-card/)
    assert.equal(store.data.questions[0].state, 'settled_elsewhere')
    assert.equal(store.data.questions[0].answeredBy, 'feishu')

    // Simulate restart with a persisted open question
    store.upsertQuestion({
      id: 'q_restart',
      sessionId: 'sess_a',
      workspaceId: 'ws_a',
      callId: 'call_old',
      items: [{ id: 'i1', question: 'Continue?' }],
      category: 'requirement',
      priority: 1,
      state: 'queued',
      hardHumanGate: false,
      createdAt: 10,
    })
    let delivered = false
    const queue2 = new QuestionQueue({
      store,
      getSettings: () => settings,
      decision,
      telemetry,
      deliverContinuedAnswer: async () => { delivered = true; return true },
    })
    const n = queue2.reconcileAfterRestart()
    assert.equal(n, 1)
    assert.equal(store.data.questions.find(q => q.id === 'q_restart').continued, true)
    assert.equal(store.data.questions.find(q => q.id === 'q_restart').state, 'pending_human')
    await queue2.answer('q_restart', { answers: [{ id: 'i1', selected: ['Yes'] }] }, 'dashboard')
    assert.equal(delivered, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
