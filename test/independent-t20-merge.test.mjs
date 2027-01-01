// Independent T-20 acceptance: merge/release authorization boundary.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { dispatchRpc } from '../lib/index.js'
import {
  createFakeHost, createMockGitHub, listen, close, bootRuntime, waitFor, makeTicket, tick,
} from './independent-t20-helpers.mjs'

test('merge/release gates: no auth stops, external PR rejected, own+auth+CI green merges once with tag/release, consumedPrs idempotent', async () => {
  const mock = createMockGitHub({
    pulls: {
      50: { title: 'own fix', state: 'open', headBranch: 'sa/t-50-fix', body: 'Fix\n<!-- dsh-superagent:ticket=T-50 -->', author: 'fan56', headSha: 'sha50', headRepo: 'fan56/dsh-superagent' },
      51: { title: 'external PR', state: 'open', headBranch: 'feature/ext', body: 'external', author: 'stranger', headSha: 'sha51', headRepo: 'fan56/dsh-superagent' },
    },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: ['fan56/dsh-superagent'] })
  try {
    writeFileSync(path.join(stateDir, 'package.json'), JSON.stringify({ name: 'ind', version: '0.3.25' }, null, 2))
    const t50 = makeTicket({ id: 'T-50', title: 'own work', repos: ['fan56/dsh-superagent'], writeAccess: true, origin: { requestId: 'r50', provider: 'chat' } })
    runtime.store.upsertTicket(t50)
    const started = await runtime.startTicketWorker(runtime.store.getTicket('T-50'))
    assert.equal(started.ok, true)
    const sess = runtime.store.data.sessions.find(s => s.ticketId === 'T-50')
    assert.ok(sess)
    await runtime.reportTicketProgress({
      ticketId: 'T-50', sessionId: sess.id, state: 'ready', summary: 'ready, tests pass',
      prs: [{ repo: 'fan56/dsh-superagent', number: 50 }],
    })
    assert.equal(runtime.store.getTicket('T-50').ownPrs.length, 1)
    // No authorization: no merge/tag/release.
    const noAuth = await runtime.processMergeAuthorization('T-50')
    assert.equal(noAuth.ok, false)
    assert.match(String(noAuth.error ?? ''), /authorization/i)
    assert.equal(mock.state.merges.length, 0)
    assert.equal(mock.state.releases.length, 0)
    assert.equal(runtime.store.getTicket('T-50').ownPrs[0].state, 'open')

    // External PR not in ownPrs: user authorization can never merge it.
    runtime.store.upsertTicket(makeTicket({ id: 'T-51', title: 'external PR ticket', repos: ['fan56/dsh-superagent'], writeAccess: false, ownPrs: [], origin: { requestId: 'r51', provider: 'chat' } }))
    const ext = await dispatchRpc(runtime, 'ticket/merge-authorize', { ticketId: 'T-51', scope: 'merge' })
    assert.equal(ext.merged?.length ?? 0, 0)
    assert.equal(mock.state.merges.length, 0, 'never merge a PR outside ownPrs')
    assert.equal(mock.state.requests.some(r => r.method === 'PUT' && /\/pulls\/51\/merge/.test(r.path)), false)

    // Own PR + authorization + green CI -> controlled merge + release v0.3.26.
    const res = await dispatchRpc(runtime, 'ticket/merge-authorize', { ticketId: 'T-50', scope: 'merge_and_release' })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(res.merged, ['fan56/dsh-superagent#50'])
    assert.ok(res.released?.includes('v0.3.26'), `released=${JSON.stringify(res.released)}`)
    assert.equal(mock.state.merges.length, 1)
    assert.equal(mock.state.merges[0].number, 50)
    assert.equal(mock.state.releases.length, 1)
    assert.equal(mock.state.releases[0].tag, 'v0.3.26')
    const t = runtime.store.getTicket('T-50')
    assert.equal(t.ownPrs[0].state, 'merged')
    assert.equal(t.mergeAuthorization.consumedPrs.length, 1)
    assert.equal(JSON.parse(readFileSync(path.join(stateDir, 'package.json'), 'utf8')).version, '0.3.26', 'local package version bumped')
    // Repeated processing / re-grant must not merge or release twice.
    await runtime.processMergeAuthorization('T-50')
    await dispatchRpc(runtime, 'ticket/merge-authorize', { ticketId: 'T-50', scope: 'merge_and_release' })
    await tick(50)
    assert.equal(mock.state.merges.length, 1, 'consumed PR never merged twice')
    assert.equal(mock.state.releases.length, 1, 'tag/release never duplicated')
    // No legacy relationship labels in any provider write.
    for (const req of mock.state.requests) {
      assert.equal(/track:TRK-|issue:#/i.test(JSON.stringify(req.body?.labels ?? '')), false)
    }
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('CI red blocks merge, writes rejection into remote status card, notifies Worker, then merges after CI turns green', async () => {
  const issueThread = { provider: 'github', host: '127.0.0.1', repo: 'fan56/dsh-superagent', number: 60, kind: 'issue' }
  const mock = createMockGitHub({
    issues: [{ number: 60, title: 'tracked issue', body: 'fix it', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/issues/60', created_at: new Date().toISOString() }],
    pulls: {
      52: { title: 'own fix 52', state: 'open', headBranch: 'sa/t-53-fix', body: 'Fix\n<!-- dsh-superagent:ticket=T-53 -->\nRefs #60', author: 'fan56', headSha: 'sha52', headRepo: 'fan56/dsh-superagent' },
    },
    checks: { sha52: [{ status: 'completed', conclusion: 'failure' }] },
  })
  const base = await listen(mock.server)
  issueThread.host = new URL(base).host
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: ['fan56/dsh-superagent'] })
  try {
    const ticket = makeTicket({
      id: 'T-53', title: 'CI red ticket', repos: ['fan56/dsh-superagent'], writeAccess: true,
      origin: { requestId: 'r53', provider: 'github', thread: issueThread, channel: issueThread, author: 'fan56', authorRole: 'self_user' },
      threads: [{ ref: issueThread, mode: 'own', addedAt: 1, addedBy: 'test' }],
    })
    runtime.store.upsertTicket(ticket)
    const started = await runtime.startTicketWorker(runtime.store.getTicket('T-53'))
    assert.equal(started.ok, true)
    const sess = runtime.store.data.sessions.find(s => s.ticketId === 'T-53')
    await runtime.reportTicketProgress({
      ticketId: 'T-53', sessionId: sess.id, state: 'ready', summary: 'ready, tests pass',
      prs: [{ repo: 'fan56/dsh-superagent', number: 52 }],
    })
    await runtime.flushOutbox()
    const initialStatus = mock.state.postedComments.find(c => c.number === 60 && /status-card/.test(c.body))
    const promptsBefore = host.prompts.filter(p => p.id === sess.id).length
    const res = await dispatchRpc(runtime, 'ticket/merge-authorize', { ticketId: 'T-53', scope: 'merge_and_release' })
    assert.equal(res.ok, false)
    assert.match(String(res.error ?? ''), /CI|ci-not-green/i)
    assert.equal(mock.state.merges.length, 0, 'CI red must never merge')
    assert.equal(mock.state.releases.length, 0)
    assert.equal(runtime.store.getTicket('T-53').mergeAuthorization.consumedPrs, undefined, 'authorization not consumed on block')
    await runtime.flushOutbox()
    await waitFor(() => initialStatus && mock.state.updatedComments.some(u => u.id === initialStatus.id && /CI 失败/.test(u.body ?? '') && /禁止合并/.test(u.body ?? '')), 2000, 'status card rejection (PATCH in place)')
    const promptsAfter = host.prompts.filter(p => p.id === sess.id).length
    // Now CI turns green: the same persisted authorization resumes and finishes the merge/release.
    mock.state.checks.sha52 = [{ status: 'completed', conclusion: 'success' }]
    const ok = await runtime.processMergeAuthorization('T-53')
    assert.equal(ok.ok, true, JSON.stringify(ok))
    assert.deepEqual(ok.merged, ['fan56/dsh-superagent#52'])
    assert.equal(mock.state.merges.length, 1)
    assert.equal(mock.state.releases.length, 1)
    assert.equal(runtime.store.getTicket('T-53').mergeAuthorization.consumedPrs.length, 1)
    // Handoff requirement: CI failure must also notify the Worker (not only the remote status card).
    assert.ok(promptsAfter > promptsBefore, 'CI red should deliver a controlled failure input to the Worker session')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})
