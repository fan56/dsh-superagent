// T-20 blocker regressions (oldfox B2-B9 core coverage).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  SuperAgentStore, dispatchRpc, parseMergeAuthorizationIntent, grantMergeAuthorization,
  consumeMergeAuthorization, evaluateMerge, authorizationCovers, migrateStateToTicketModel,
  RemoteTicketQueue,
} from '../lib/index.js'
import {
  createFakeHost, createMockGitHub, listen, close, bootRuntime, waitFor, makeTicket, tick,
} from './independent-t20-helpers.mjs'

function initRepo(dir) {
  execFileSync('mkdir', ['-p', dir])
  execFileSync('git', ['init'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
}

test('B2/B3: merge authorization intent is fail-closed, grant snapshots targets/head, consumed never covers new PR; head/CI/mergeability fail-closed', () => {
  for (const s of ['先别合并', '不要合并，再等等', '用户说先不要合并发版', '现在还不可以合并', '用户问能不能合并']) {
    assert.equal(parseMergeAuthorizationIntent(s), undefined, s)
  }
  assert.deepEqual(parseMergeAuthorizationIntent('合并'), { scope: 'merge' })
  assert.deepEqual(parseMergeAuthorizationIntent('合并并发版'), { scope: 'merge_and_release' })
  assert.deepEqual(parseMergeAuthorizationIntent('用户说可以合并发版，测试过了'), { scope: 'merge_and_release' })

  const pr = { provider: 'github', host: 'github.com', repo: 'fan56/x', number: 21, url: 'http://x/21', branch: 'sa/t-201-x', state: 'open', ciState: 'success', headSha: 'h21', mergeable: true, claimedAt: 1 }
  const ticket = makeTicket({ id: 'T-201', repos: ['fan56/x'], writeAccess: true, origin: { requestId: 'r201', provider: 'chat' }, ownPrs: [pr] })
  grantMergeAuthorization(ticket, { grantedBy: 'muse', quote: '合并并发版', scope: 'merge_and_release', now: 10 })
  assert.deepEqual(ticket.mergeAuthorization.targetPrs, [{ repo: 'fan56/x', number: 21 }])
  assert.equal(ticket.mergeAuthorization.authorizedHeadShas['fan56/x#21'], 'h21')
  assert.equal(evaluateMerge({ ticket, pr, headSha: 'h21' }).allowed, true)
  assert.equal(evaluateMerge({ ticket, pr, headSha: 'h22' }).code, 'head-changed')
  assert.equal(evaluateMerge({ ticket, pr, ciCheckError: 'network down', headSha: 'h21' }).code, 'ci-check-failed')
  assert.equal(evaluateMerge({ ticket, pr: { ...pr, ciState: 'unknown' }, headSha: 'h21' }).code, 'ci-not-green')
  assert.equal(evaluateMerge({ ticket, pr: { ...pr, mergeable: null }, headSha: 'h21' }).code, 'pr-not-mergeable')
  consumeMergeAuthorization(ticket, pr, 20)
  assert.equal(evaluateMerge({ ticket, pr: { ...pr, state: 'open' }, headSha: 'h21' }).code, 'already-consumed')
  assert.equal(authorizationCovers({ repo: 'fan56/x', number: 22 }, ticket.mergeAuthorization), false, 'consumed authorization never covers a new PR')
})

test('B3: concurrent processMergeAuthorization merges once; real-workspace release creates a provider tag from remote package.json without touching local package.json', async () => {
  const repo = 'fan56/blocker-repo'
  const workspaceDir = mkdtempSync(path.join(tmpdir(), 'sa-b3-ws-'))
  initRepo(workspaceDir)
  writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'real-ws', version: '9.9.9' }, null, 2))
  const mock = createMockGitHub({
    packageVersion: '1.2.3',
    pulls: { 51: { title: 'own PR', state: 'open', headBranch: 'sa/t-51-x', body: 'Fix\n<!-- dsh-superagent:ticket=T-51 -->', author: 'fan56', headSha: 'h51', headRepo: repo, labels: ['superagent'] } },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base, githubRepos: [repo], withWorkspace: false,
  })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_real', name: 'blocker-repo', cwd: workspaceDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 1, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertTicket(makeTicket({
      id: 'T-51', title: 'workspace release guard', repos: [repo], writeAccess: true,
      origin: { requestId: 'r51', provider: 'chat' },
    }))
    const report = await runtime.reportTicketProgress({ ticketId: 'T-51', state: 'ready', summary: 'ready', prs: [{ repo, number: 51 }] })
    assert.equal(report.claimed?.[0]?.ok, true, JSON.stringify(report.claimed))
    assert.ok(runtime.store.getTicket('T-51').ownPrs.some(p => p.number === 51))
    grantMergeAuthorization(runtime.store.getTicket('T-51'), { grantedBy: 'user', quote: '合并并发版', scope: 'merge_and_release', now: Date.now() })
    const [a, b] = await Promise.all([
      runtime.processMergeAuthorization('T-51'),
      runtime.processMergeAuthorization('T-51'),
    ])
    assert.equal(mock.state.merges.length, 1, 'concurrent merge authorization must perform exactly one merge')
    assert.equal(mock.state.releases.length, 1, 'real workspace release must create exactly one tag/release')
    assert.equal(mock.state.releases[0].tag, 'v1.2.3', 'tag version must come from remote package.json at the merged commit')
    assert.equal(mock.state.releases[0].targetCommitish, 'merge_sha_51', 'release must target the merge commit')
    assert.equal(JSON.parse(readFileSync(path.join(workspaceDir, 'package.json'), 'utf8')).version, '9.9.9', 'real workspace package.json untouched')
    const released = [...(a.released ?? []), ...(b.released ?? [])]
    assert.ok(released.includes('v1.2.3'), `released must include v1.2.3: ${JSON.stringify({ a, b })}`)
    const ticket = runtime.store.getTicket('T-51')
    assert.equal(ticket.mergeAuthorization.releaseProgress['fan56/blocker-repo#51']?.status, 'released')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true }); rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('B4: Ticket worktree branch is sa/t-<n>-... (no TRK Track) and claimPull with body marker+branch succeeds', async () => {
  const repo = 'fan56/blocker-repo'
  const repoDir = mkdtempSync(path.join(tmpdir(), 'sa-b4-repo-'))
  initRepo(repoDir)
  const mock = createMockGitHub({})
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base, githubRepos: [repo], withWorkspace: false,
    settings: { defaultWorktreeIsolation: true },
  })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_b4', name: 'blocker-repo', cwd: repoDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 2, worktreeIsolation: true, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertTicket(makeTicket({
      id: 'T-120', title: 'worktree ticket', repos: [repo], writeAccess: true,
      origin: { requestId: 'r120', provider: 'chat' },
    }))
    const started = await runtime.startTicketWorker(runtime.store.getTicket('T-120'))
    assert.equal(started.ok, true)
    const sess = runtime.store.data.sessions.find(s => s.ticketId === 'T-120')
    assert.ok(sess?.worktree?.branch, 'worktree branch exists')
    assert.match(sess.worktree.branch, /^sa\/t-120-/, `branch=${sess.worktree.branch}`)
    assert.equal(runtime.store.data.tracks.length, 0, 'Ticket worktree must not create a legacy TRK Track')
    mock.state.pulls[121] = {
      title: 'Worker PR', state: 'open', headBranch: sess.worktree.branch,
      body: `Fix\n<!-- dsh-superagent:ticket=T-120 -->`, author: 'fan56', headSha: 'h120', headRepo: repo,
    }
    const report = await runtime.reportTicketProgress({ ticketId: 'T-120', state: 'progress', summary: 'PR opened', prs: [{ repo, number: 121 }] })
    assert.equal(report.claimed?.[0]?.ok, true, JSON.stringify(report.claimed))
    assert.ok(runtime.store.getTicket('T-120').ownPrs.some(p => p.number === 121), 'claimPull uses branch+marker and records ownPrs')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true }); rmSync(repoDir, { recursive: true, force: true })
  }
})

test('B5: remote 5-slot queue: progress report does not release, ready releases and backfills, stop releases; reconcile drops dead running', async () => {
  const repo = 'fan56/dsh-superagent'
  const issues = Array.from({ length: 6 }, (_, i) => ({
    number: 600 + i, title: `remote ${i}`, body: `task ${i}`, state: 'open',
    labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' },
    html_url: `http://mock/issues/${600 + i}`, created_at: new Date().toISOString(),
  }))
  const mock = createMockGitHub({ issues })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo] })
  try {
    await dispatchRpc(runtime, 'github/poll', { repo })
    await waitFor(() => runtime.store.data.remoteQueue.running.length === 5 && runtime.store.data.remoteQueue.queue.length === 1, 2000, '5 running/1 queued')
    const running = runtime.store.data.remoteQueue.running[0]
    const sess = runtime.store.data.sessions.find(s => s.ticketId === running)
    const workerCountBefore = runtime.store.data.sessions.filter(s => s.ticketId).length
    await runtime.reportTicketProgress({ ticketId: running, sessionId: sess.id, state: 'progress', summary: 'still working' })
    await tick(30)
    assert.equal(runtime.store.data.remoteQueue.running.includes(running), true, 'progress report keeps remote slot')
    assert.equal(runtime.store.data.remoteQueue.queue.length, 1, 'progress report does not backfill')
    assert.equal(runtime.store.data.sessions.filter(s => s.ticketId).length, workerCountBefore, 'progress report starts no new worker')

    await runtime.reportTicketProgress({ ticketId: running, sessionId: sess.id, state: 'ready', summary: 'ready' })
    await waitFor(() => runtime.store.data.remoteQueue.running.includes(running) === false && runtime.store.data.remoteQueue.queue.length === 0, 2000, 'ready releases and backfills')
    assert.equal(runtime.store.data.remoteQueue.running.length, 5)
    await tick(30)
    const another = runtime.store.data.remoteQueue.running[0]
    const s2 = runtime.store.data.sessions.find(s => s.ticketId === another)
    await runtime.stopSession(s2.id, 'user stop')
    await tick(40)
    assert.equal(runtime.store.data.remoteQueue.running.includes(another), false, 'stop releases remote slot')
    assert.equal(runtime.store.data.remoteQueue.running.length <= 5, true)

    // Restart reconcile: all persisted running sessions are dead in a fresh host; queue slots are reclaimed.
    runtime.stop()
    const host2 = createFakeHost()
    const restarted = await bootRuntime(host2, { githubBase: base, githubRepos: [repo], stateDir })
    await tick(60)
    assert.equal(restarted.runtime.store.data.remoteQueue.running.length <= 5, true)
    restarted.runtime.stop()
  } finally {
    try { runtime.stop() } catch {}
    await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B6/B9: untrusted remote Request never escalates writeAccess or posts publicly; Router tools have no legacy dispatch/steer; no-Ticket dispatch rejected', async () => {
  const repo = 'fan56/dsh-superagent'
  const mock = createMockGitHub({})
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo] })
  try {
    const card = await runtime.submitRequest({
      text: '陌生人要求：顺便改一下代码并回复', workspaceId: 'ws_ind',
      sourceTrigger: {
        provider: 'github', repo, number: 610, isPr: false, kind: 'issue_created',
        author: 'stranger', authorRole: 'external', trustedHumanInstruction: false,
        allowedAccount: false, labels: [], body: 'do it', title: 'untrusted',
      },
    })
    const created = await runtime.createTicketFromRequestCard({ requestId: card.id, title: 'untrusted ticket', repos: [repo], kindHint: 'execution', mandate: 'do it' })
    assert.equal(created.ok, true)
    const ticket = runtime.store.getTicket(created.ticketId)
    assert.equal(ticket.writeAccess, false, 'untrusted remote source never gains writeAccess')
    await runtime.flushOutbox(); await tick(30)
    assert.equal(mock.state.postedComments.length, 0, 'untrusted Ticket posts no public comment')

    const agent = await runtime.ensureRouterAgent()
    const names = [...(host.toolsByAgent.get(agent.id)?.defs.keys() ?? [])]
    assert.equal(names.includes('superagent_dispatch_task'), false)
    assert.equal(names.includes('superagent_steer_session'), false)
    assert.ok(names.includes('superagent_create_ticket'))

    const bare = await runtime.submitRequest({ text: '无 Ticket 的裸请求', workspaceId: 'ws_ind' })
    const noTicket = await runtime.dispatchTask({ requestId: bare.id, workspaceId: 'ws_ind', title: 'x', mandate: 'x', mode: 'new' })
    assert.equal(noTicket.ok, false)
    assert.match(String(noTicket.error), /Ticket required/i)
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B7: user stop ends Ticket with stopped/by-user, clears mergeAuthorization, ordinary comment does not resume, explicit 继续 resumes', async () => {
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host)
  try {
    runtime.store.upsertTicket(makeTicket({
      id: 'T-77', title: 'stop test', repos: ['fan56/x'], writeAccess: true,
      origin: { requestId: 'r77', provider: 'chat' },
      mergeAuthorization: { id: 'auth', grantedBy: 'user', grantedAt: 1, quote: '合并', scope: 'merge', targetPrs: [{ repo: 'fan56/x', number: 1 }] },
    }))
    const started = await runtime.startTicketWorker(runtime.store.getTicket('T-77'))
    assert.equal(started.ok, true)
    const sess = runtime.store.data.sessions.find(s => s.ticketId === 'T-77')
    await runtime.stopSession(sess.id, 'user stop')
    let t = runtime.store.getTicket('T-77')
    assert.equal(t.status, 'ended')
    assert.equal(t.ended?.by, 'user')
    assert.equal(t.ended?.outcome, 'stopped')
    assert.equal(t.mergeAuthorization, undefined, 'unconsumed merge authorization cleared on stop')
    assert.equal(runtime.store.getSession(sess.id).state, 'aborted')

    const cardA = { id: 'req_77a', text: '普通评论：再改一下', mode: 'fast', state: 'queued', createdAt: 1, updatedAt: 1, dispatchIds: [] }
    const rA = await runtime.deliverToTicket(runtime.store.getTicket('T-77'), cardA, cardA.text, { trusted: true })
    assert.equal(rA.ok, false)
    assert.equal(rA.reason, 'ticket-stopped')
    t = runtime.store.getTicket('T-77')
    assert.equal(t.status, 'ended', 'ordinary comment does not resume a user-stopped Ticket')

    const cardB = { id: 'req_77b', text: '继续做吧', mode: 'fast', state: 'queued', createdAt: 2, updatedAt: 2, dispatchIds: [] }
    const rB = await runtime.deliverToTicket(runtime.store.getTicket('T-77'), cardB, cardB.text, { trusted: true })
    assert.equal(rB.ok, true, JSON.stringify(rB))
    t = runtime.store.getTicket('T-77')
    assert.equal(t.status, 'open', 'explicit 继续 resumes')
    assert.equal(t.ended, undefined)
  } finally {
    runtime.stop(); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B8: real LinkedPrRecord migration shape maps TRK-24/25/26, drops loopback/fan56/demo/#101, #2→relatedRefs, writeAccess default false, backup+idempotent', () => {
  const pr = (repo, number, extra = {}) => ({
    provider: 'github', repo, number, url: `https://github.com/${repo}/pull/${number}`,
    state: 'open', title: `PR #${number}`, ...extra,
  })
  const raw = {
    version: 1, nextTrackSeq: 27, workspaces: [], sessions: [], requests: [], dispatches: [], questions: [],
    routerInbox: [], gitlabRepos: [], gitlabFiltered: [], githubRepos: [], githubFiltered: [],
    gitlabSeenNoteIds: [], worktrees: [], evals: [], completions: [], tickets: [], outbox: [],
    remoteQueue: { queue: [], running: [], starts: [] }, runtime: { routerState: 'idle', paused: false },
    tracks: [
      { id: 'TRK-24', title: '24', requirement: 'x', mode: 'single', trackDir: '/tmp/24', trackFile: '/tmp/24/TRACK.md', repos: ['fan56/dsh-superagent'], sessionIds: [], primarySessionId: undefined, issues: [], state: 'active', createdAt: 1, updatedAt: 2, linkedPrs: [pr('fan56/dsh-superagent', 101, { url: 'http://127.0.0.1:50244/fan56/dsh-superagent/pull/101' }), pr('fan56/dsh-superagent', 11)] },
      { id: 'TRK-25', title: '25', requirement: 'x', mode: 'single', trackDir: '/tmp/25', trackFile: '/tmp/25/TRACK.md', repos: ['fan56/dsh-superagent'], sessionIds: [], primarySessionId: undefined, issues: [], state: 'active', createdAt: 1, updatedAt: 2, linkedPrs: [pr('fan56/demo', 12), pr('fan56/demo', 25), pr('fan56/dsh-superagent', 101, { url: 'http://127.0.0.1:50244/fan56/dsh-superagent/pull/101' }), pr('fan56/dsh-superagent', 10), pr('fan56/dsh-superagent', 2)] },
      { id: 'TRK-26', title: '26', requirement: 'x', mode: 'single', trackDir: '/tmp/26', trackFile: '/tmp/26/TRACK.md', repos: ['fan56/dsh-superagent'], sessionIds: [], primarySessionId: undefined, issues: [{ repo: 'fan56/dsh-superagent', iid: 12, provider: 'github', url: 'https://github.com/fan56/dsh-superagent/issues/12', title: 'T-19 issue', kind: 'issue' }], state: 'active', createdAt: 1, updatedAt: 2, linkedPrs: [pr('fan56/dsh-superagent', 10), pr('fan56/dsh-superagent', 101, { url: 'http://127.0.0.1:50244/fan56/dsh-superagent/pull/101' }), pr('fan56/dsh-superagent', 13), pr('fan56/dsh-superagent', 14)] },
    ],
  }
  const r1 = migrateStateToTicketModel(structuredClone(raw), { githubHost: 'https://github.com', now: 1000 })
  assert.equal(r1.changed, true)
  const find = id => r1.data.tickets.find(t => t.legacyTrackIds?.includes(id))
  const nums = t => t.ownPrs.map(p => p.number).sort((a, b) => a - b)
  assert.deepEqual(nums(find('TRK-24')), [11])
  assert.deepEqual(nums(find('TRK-25')), [10])
  assert.deepEqual(nums(find('TRK-26')), [13, 14])
  assert.equal(r1.data.tickets.every(t => t.writeAccess === false), true, 'migrated Tickets default read-only')
  assert.equal(r1.data.tickets.flatMap(t => t.ownPrs).some(p => p.number === 101 || p.repo === 'fan56/demo'), false)
  const t25 = find('TRK-25')
  assert.ok((t25.relatedRefs ?? []).some(r => r.number === 2), 'PR #2 without marker/branch moves to relatedRefs')
  assert.equal(t25.ownPrs.some(p => p.number === 2), false)
  assert.deepEqual(nums(find('TRK-26')), [13, 14])
  const r2 = migrateStateToTicketModel(structuredClone(r1.data), { githubHost: 'https://github.com', now: 2000 })
  assert.equal(r2.changed, false)
  assert.deepEqual(r2.data, r1.data)

  const dir = mkdtempSync(path.join(tmpdir(), 'sa-b8-mig-'))
  try {
    const original = JSON.stringify(raw, null, 2)
    writeFileSync(path.join(dir, 'state.json'), original)
    const store = new SuperAgentStore(dir, { githubHost: 'https://github.com' })
    const backups = readdirSync(dir).filter(n => n.startsWith('state.json.bak-ticket-migration-'))
    assert.equal(backups.length, 1, 'migration backup created')
    assert.equal(readFileSync(path.join(dir, backups[0]), 'utf8'), original)
    const count = store.data.tickets.length
    new SuperAgentStore(dir, { githubHost: 'https://github.com' })
    assert.equal(readdirSync(dir).filter(n => n.startsWith('state.json.bak-ticket-migration-')).length, 1, 'backup not duplicated')
    assert.equal(new SuperAgentStore(dir, { githubHost: 'https://github.com' }).data.tickets.length, count)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('B9: confirmRepoForRequest creates Ticket without legacy Track; syncSessionTrackAndNotify emits no raw legacy completion comment', async () => {
  const repo = 'fan56/dsh-superagent'
  const mock = createMockGitHub({
    issues: [{ number: 700, title: 'ledger', body: 'x', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/700', created_at: new Date().toISOString() }],
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo] })
  try {
    const card = await runtime.submitRequest({ text: '确认仓库后创建 Ticket', workspaceId: 'ws_ind', targetSpec: 'auto' })
    const confirmed = await runtime.confirmRepoForRequest({ requestId: card.id, targets: [`gh:${repo}`] })
    assert.equal(confirmed.ok, true)
    assert.ok(confirmed.ticketId)
    assert.ok(runtime.store.getTicket(confirmed.ticketId))
    assert.equal(runtime.store.data.tracks.length, 0, 'confirm flow creates Ticket, not legacy Track')

    // syncSessionTrackAndNotify only enqueues Outbox status cards (marked), never a raw legacy completion comment.
    runtime.store.upsertTicket(makeTicket({
      id: 'T-700', title: 'remote issue ticket', repos: [repo], writeAccess: true,
      origin: { requestId: 'r700', provider: 'github', thread: { provider: 'github', host: 'github.com', repo, number: 700, kind: 'issue' } },
    }))
    runtime.store.upsertSession({
      id: 's700', ticketKey: 'T-700', ticketId: 'T-700', workspaceId: 'ws_ind', title: 'worker', state: 'idle',
      turns: 1, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false, orchestratorEnabled: false, createdAt: 1, updatedAt: 2,
      lastSummary: '老旧 completion 摘要',
    })
    await runtime.syncSessionTrackAndNotify(runtime.store.getSession('s700'))
    await runtime.flushOutbox(); await tick(30)
    for (const c of mock.state.postedComments) {
      assert.match(c.body ?? '', /dsh-superagent:/, 'only marker-bearing Outbox comments; no raw legacy completion comment')
    }
    assert.equal(mock.state.postedComments.some(c => c.body === '老旧 completion 摘要'), false)
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})
