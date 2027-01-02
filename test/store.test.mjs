import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import {
  SuperAgentStore,
  deriveWorkerState,
  deriveRequestState,
} from '../lib/index.js'
import { withTempDir, makeTestTicket, makeTestSession } from './helpers/test-fixtures.mjs'

test('SuperAgentStore refuses to overwrite corrupt JSON or non-object state files (fail-closed)', async () => {
  await withTempDir('sa-store-corrupt-', (dir) => {
    const stateFile = path.join(dir, 'state.json')
    writeFileSync(stateFile, '{not valid json', 'utf8')
    assert.throws(() => new SuperAgentStore(dir), /unreadable or invalid JSON; refusing to replace/)
    assert.equal(readFileSync(stateFile, 'utf8'), '{not valid json')

    writeFileSync(stateFile, '[1, 2, 3]', 'utf8')
    assert.throws(() => new SuperAgentStore(dir), /state root is not a JSON object/)
    assert.equal(readFileSync(stateFile, 'utf8'), '[1, 2, 3]')
    assert.equal(existsSync(stateFile), true)
  })
})

test('SuperAgentStore normalizes ticket IDs, isolates context threads, and resolves refs', async () => {
  await withTempDir('sa-store-refs-', (dir) => {
    const store = new SuperAgentStore(dir, { githubHost: 'https://github.com' })
    const ownRef = { provider: 'github', host: 'github.com', repo: 'fan56/demo', number: 12, kind: 'issue' }
    const ctxRef = { provider: 'github', host: 'github.com', repo: 'fan56/demo', number: 99, kind: 'issue' }
    const t5 = makeTestTicket({
      id: 'T-5',
      legacyTrackIds: ['TRK-5'],
      repos: ['fan56/demo'],
      threads: [
        { ref: ownRef, mode: 'own', addedAt: 1, addedBy: 'intake' },
        { ref: ctxRef, mode: 'context', addedAt: 1, addedBy: 'observer' },
      ],
      ownPrs: [
        { provider: 'github', host: 'github.com', repo: 'fan56/demo', number: 55, url: 'https://github.com/fan56/demo/pull/55', branch: 'sa/t-5-fix', state: 'open', claimedAt: 1 },
      ],
    })
    store.upsertTicket(t5)

    assert.equal(store.getTicket('t-5')?.id, 'T-5')
    assert.equal(store.getTicket('#T-5')?.id, 'T-5')
    assert.equal(store.getTicket('TRK-5')?.id, 'T-5')
    assert.equal(store.getTicket('nonexistent'), undefined)

    assert.deepEqual(store.findTicketsByThread(ownRef).map(t => t.id), ['T-5'])
    assert.deepEqual(store.findTicketsByThread(ctxRef), [])
    assert.deepEqual(store.findContextTicketsByThread(ctxRef).map(t => t.id), ['T-5'])
    assert.equal(store.findTicketByThread(ownRef)?.id, 'T-5')

    assert.equal(store.findTicketByRef({ ticketId: 'T-5' })?.id, 'T-5')
    assert.equal(store.findTicketByRef({ legacyTrackId: 'trk-5' })?.id, 'T-5')
    assert.equal(store.findTicketByRef({ thread: ownRef })?.id, 'T-5')
    assert.equal(store.findTicketByRef({ repo: 'fan56/demo', issueNumbers: [12] })?.id, 'T-5')
    assert.equal(store.findTicketByRef({ repo: 'fan56/demo', prNumber: 55 })?.id, 'T-5')
    assert.equal(store.findTicketByRef({ url: 'https://github.com/fan56/demo/pull/55' })?.id, 'T-5')
  })
})

test('deriveWorkerState and deriveRequestState cover all state transitions', () => {
  const ws = { id: 'ws_1', name: 'demo', cwd: '/tmp', description: '', tags: [], defaultOrchestrator: false, maxConcurrency: 2, createdAt: 1, updatedAt: 1 }

  assert.equal(deriveWorkerState({ ...ws, paused: true }, [], []), 'paused')
  assert.equal(deriveWorkerState(ws, [], [{ id: 'q1', sessionId: 's1', workspaceId: 'ws_1', callId: 'c1', items: [], category: 'technical', priority: 1, state: 'pending_human', hardHumanGate: false, createdAt: 1 }]), 'attention')
  assert.equal(deriveWorkerState(ws, [makeTestSession({ id: 's1', workspaceId: 'ws_1', state: 'pending' })], []), 'attention')
  assert.equal(deriveWorkerState(ws, [
    makeTestSession({ id: 's1', workspaceId: 'ws_1', state: 'running', holdsSlot: true }),
    makeTestSession({ id: 's2', workspaceId: 'ws_1', state: 'starting', holdsSlot: true }),
  ], []), 'saturated')
  assert.equal(deriveWorkerState(ws, [makeTestSession({ id: 's1', workspaceId: 'ws_1', state: 'running', holdsSlot: true })], []), 'active')
  assert.equal(deriveWorkerState(ws, [], []), 'idle')

  const req = { id: 'req_1', text: 'do work', mode: 'fast', state: 'queued', createdAt: 1, updatedAt: 1, dispatchIds: [] }
  assert.equal(deriveRequestState({ ...req, state: 'cancelled' }, [], []), 'cancelled')
  assert.equal(deriveRequestState(req, [], []), 'queued')
  assert.equal(deriveRequestState(req, [makeTestSession({ requestId: 'req_1', state: 'pending' })], []), 'attention')
  assert.equal(deriveRequestState(req, [makeTestSession({ requestId: 'req_1', state: 'idle', awaitingReview: true })], []), 'attention')
  assert.equal(deriveRequestState(req, [makeTestSession({ requestId: 'req_1', state: 'running' })], []), 'in_progress')
  assert.equal(deriveRequestState(req, [makeTestSession({ requestId: 'req_1', state: 'queued' })], []), 'dispatched')
  assert.equal(deriveRequestState(req, [makeTestSession({ requestId: 'req_1', state: 'done' })], []), 'done')
  assert.equal(deriveRequestState(req, [makeTestSession({ requestId: 'req_1', state: 'failed' })], []), 'failed')
})
