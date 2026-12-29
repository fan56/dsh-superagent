import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  SuperAgentStore,
  deriveRequestState,
  deriveWorkerState,
  detectHardHumanGate,
  sortQuestions,
} from '../lib/index.js'

test('state machine derives worker and request states deterministically', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-store-'))
  try {
    const store = new SuperAgentStore(dir)
    const ws = store.upsertWorkspace({
      id: 'ws_1',
      name: 'demo',
      cwd: dir,
      description: 'demo repo',
      tags: [],
      defaultOrchestrator: true,
      maxConcurrency: 2,
      createdAt: 1000,
      updatedAt: 1000,
    })

    const req = store.addRequest({
      id: 'req_1',
      text: 'fix bug',
      mode: 'fast',
      state: 'dispatched',
      createdAt: 1000,
      updatedAt: 1000,
      dispatchIds: [],
    })

    const s1 = store.upsertSession({
      id: 'sess_1',
      workspaceId: ws.id,
      requestId: req.id,
      title: 'Fix bug',
      state: 'running',
      orchestratorEnabled: true,
      turns: 1,
      inputTokens: 100,
      outputTokens: 50,
      pendingQuestionCount: 0,
      holdsSlot: true,
      createdAt: 1000,
      updatedAt: 1000,
    })

    assert.equal(deriveWorkerState(ws, [s1], []), 'active')
    assert.equal(deriveRequestState(req, [s1], []), 'in_progress')

    const s2 = { ...s1, id: 'sess_2', holdsSlot: true, state: 'running' }
    assert.equal(deriveWorkerState(ws, [s1, s2], []), 'saturated')

    const q = {
      id: 'q_1',
      sessionId: s1.id,
      workspaceId: ws.id,
      requestId: req.id,
      callId: 'c1',
      items: [{ id: 'i1', question: 'Confirm prod deploy?' }],
      category: 'security',
      priority: 0,
      state: 'pending_human',
      hardHumanGate: true,
      createdAt: 1200,
    }
    assert.equal(detectHardHumanGate(q.items), true)
    assert.equal(deriveWorkerState(ws, [s1, s2], [q]), 'attention')
    assert.equal(deriveRequestState(req, [s1], [q]), 'attention')

    const sorted = sortQuestions([
      { ...q, id: 'q_other', priority: 2, createdAt: 1000 },
      { ...q, id: 'q_req', priority: 1, createdAt: 900 },
      { ...q, id: 'q_sec', priority: 0, createdAt: 1500 },
    ])
    assert.deepEqual(sorted.map(x => x.id), ['q_sec', 'q_req', 'q_other'])

    // Persistence round-trip
    const reloaded = new SuperAgentStore(dir)
    assert.equal(reloaded.data.workspaces.length, 1)
    assert.equal(reloaded.data.requests[0].state, 'in_progress')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
