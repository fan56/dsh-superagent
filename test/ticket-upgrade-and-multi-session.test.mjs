// Tests for Option A in-place Ticket execution upgrade + per-Ticket parallel child Worker sessions.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { dispatchRpc } from '../lib/index.js'
import { resolveSettings } from '../lib/config.js'
import {
  createFakeHost, createMockGitHub, listen, close, bootRuntime, waitFor, tick,
} from './independent-t20-helpers.mjs'

test('defaults for per-Ticket session concurrency and queue limits are 4 and 100 and configurable', async () => {
  const defaults = resolveSettings({})
  assert.equal(defaults.maxConcurrentSessionsPerTicket, 4)
  assert.equal(defaults.maxQueuedSessionsPerTicket, 100)
  const clamped = resolveSettings({ maxConcurrentSessionsPerTicket: 99, maxQueuedSessionsPerTicket: -5 })
  assert.equal(clamped.maxConcurrentSessionsPerTicket, 32)
  assert.equal(clamped.maxQueuedSessionsPerTicket, 0)

  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {})
  try {
    const res = await dispatchRpc(runtime, 'config/update', {
      maxConcurrentSessionsPerTicket: 2,
      maxQueuedSessionsPerTicket: 3,
    })
    assert.equal(res.settings.maxConcurrentSessionsPerTicket, 2)
    assert.equal(res.settings.maxQueuedSessionsPerTicket, 3)
  } finally {
    runtime.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('Option A: inquiry Ticket unlocks in-place via broad phrasing or ticket/enable-execution with PR + spawn guidance and zero Router', async () => {
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubRepos: ['fan56/repo-a'] })
  try {
    // 1) Broad natural-language phrasing unlocks writeAccess & upgrades kindHint -> execution
    const card1 = await runtime.submitRequest({ text: '调研一下 login 超时原因', targetRepos: ['fan56/repo-a'] })
    const t1Res = await runtime.createTicketFromRequestCard({
      requestId: card1.id, title: 'login 超时调研', repos: ['fan56/repo-a'], kindHint: 'inquiry', mandate: '只读调研',
    })
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === t1Res.ticketId), 2000, 'lead 1 started')
    const lead1 = runtime.store.data.sessions.find(s => s.ticketId === t1Res.ticketId)
    assert.equal(runtime.store.getTicket(t1Res.ticketId).writeAccess, false)
    assert.equal(runtime.store.getTicket(t1Res.ticketId).kindHint, 'inquiry')

    const routerBefore = host.created.filter(c => c.agentPreset?.includes('router')).length
    const reply = await dispatchRpc(runtime, 'ticket/reply', { ticketId: t1Res.ticketId, text: '行，做一个 change 并新开一个 PR 吧' })
    assert.equal(reply.ok, true)
    assert.equal(host.created.filter(c => c.agentPreset?.includes('router')).length, routerBefore, 'no Router call')
    assert.equal(runtime.store.data.tickets.length, 1, 'still 1 Ticket')
    const t1After = runtime.store.getTicket(t1Res.ticketId)
    assert.equal(t1After.writeAccess, true)
    assert.equal(t1After.kindHint, 'execution')
    const unlockPrompt = host.prompts.find(p => p.id === lead1.id && /Write Access Unlocked/.test(p.text))
    assert.ok(unlockPrompt, 'Lead receives Write Access Unlocked guidance')
    assert.match(unlockPrompt.text, /sa\/t-\d+-<slug>/)
    assert.match(unlockPrompt.text, /dsh-superagent:ticket=/)
    assert.match(unlockPrompt.text, /superagent_spawn_session/)

    // 2) Explicit ticket/enable-execution RPC unlocks in-place and adds monitored repo scope
    const repoBDir = mkdtempSync(path.join(tmpdir(), 'sa-repo-b-'))
    try {
      runtime.store.upsertGitHubRepo({
        provider: 'github', repo: 'fan56/repo-b', localPath: repoBDir, branch: 'main',
        enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['repo-b'],
      })
      const card2 = await runtime.submitRequest({ text: '分析缓存穿透', targetRepos: ['fan56/repo-a'] })
      const t2Res = await runtime.createTicketFromRequestCard({
        requestId: card2.id, title: '缓存穿透调研', repos: ['fan56/repo-a'], kindHint: 'inquiry', mandate: '只读调研',
      })
      await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === t2Res.ticketId), 2000, 'lead 2 started')
      const lead2 = runtime.store.data.sessions.find(s => s.ticketId === t2Res.ticketId)
      const up = await dispatchRpc(runtime, 'ticket/enable-execution', {
        ticketId: t2Res.ticketId,
        repos: ['fan56/repo-b'],
        note: '开始落地修复',
      })
      assert.equal(up.ok, true)
      assert.equal(up.unlocked, true)
      const t2 = runtime.store.getTicket(t2Res.ticketId)
      assert.equal(t2.writeAccess, true)
      assert.equal(t2.kindHint, 'execution')
      assert.ok(t2.repos.includes('fan56/repo-b'), 'added monitored repo-b to Ticket scope')
      assert.ok(host.prompts.some(p => p.id === lead2.id && /Write Access Unlocked/.test(p.text) && /开始落地修复/.test(p.text)))
    } finally {
      rmSync(repoBDir, { recursive: true, force: true })
    }
  } finally {
    runtime.stop()
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('Lead spawns parallel child sessions across any monitored repo, enforces non-recursive/read-only/monitored guards, and claims cross-repo PR', async () => {
  const mock = createMockGitHub({
    pulls: {
      42: {
        number: 42,
        title: 'Fix repo-b from T-1',
        body: 'Cross repo fix\n\n<!-- dsh-superagent:ticket=T-1 -->',
        state: 'open',
        draft: false,
        mergeable: true,
        author: 'fan56',
        headBranch: 'sa/t-1-repo-b-fix',
        headSha: 'abc123',
        headRepo: 'fan56/repo-b',
        html_url: 'http://mock/fan56/repo-b/pull/42',
      },
    },
  })
  const base = await listen(mock.server)
  const repoADir = mkdtempSync(path.join(tmpdir(), 'sa-multi-a-'))
  const repoBDir = mkdtempSync(path.join(tmpdir(), 'sa-multi-b-'))
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base,
    githubRepos: [],
  })
  try {
    runtime.store.upsertGitHubRepo({
      provider: 'github', repo: 'fan56/repo-a', localPath: repoADir, branch: 'main',
      enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['repo-a'],
    })
    runtime.store.upsertGitHubRepo({
      provider: 'github', repo: 'fan56/repo-b', localPath: repoBDir, branch: 'main',
      enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['repo-b'],
    })
    runtime.store.upsertWorkspace({
      id: 'ws_a', name: 'repo-a', cwd: repoADir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 10, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })

    // Read-only inquiry Ticket cannot spawn child sessions
    const cardRO = await runtime.submitRequest({ text: '只读分析', targetRepos: ['fan56/repo-a'] })
    const tRORes = await runtime.createTicketFromRequestCard({
      requestId: cardRO.id, title: 'readonly', repos: ['fan56/repo-a'], kindHint: 'inquiry', mandate: 'readonly',
    })
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === tRORes.ticketId), 2000, 'ro lead')
    const roLead = runtime.store.data.sessions.find(s => s.ticketId === tRORes.ticketId)
    const roSpawn = await host.toolsByAgent.get(roLead.id).defs.get('superagent_spawn_session').execute({
      repo: 'fan56/repo-b', title: 'should fail', mandate: 'no write access',
    })
    assert.equal(roSpawn.ok, false)
    assert.equal(roSpawn.code, 'read_only')

    // Writable Ticket T-1 originally scoped ONLY to repo-a
    const card1 = await runtime.submitRequest({ text: '修复多仓问题', targetRepos: ['fan56/repo-a'] })
    const t1Res = await runtime.createTicketFromRequestCard({
      requestId: card1.id, title: '多仓修复', repos: ['fan56/repo-a'], kindHint: 'execution', mandate: 'fix both repos',
    })
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === t1Res.ticketId), 2000, 'lead started')
    const lead = runtime.store.data.sessions.find(s => s.ticketId === t1Res.ticketId)
    const leadTools = host.toolsByAgent.get(lead.id).defs
    assert.ok(leadTools.has('superagent_spawn_session'))
    assert.ok(leadTools.has('superagent_list_ticket_sessions'))

    // Unmonitored repo rejected (fail-closed)
    const badRepo = await leadTools.get('superagent_spawn_session').execute({
      repo: 'unknown/secret-repo', title: 'bad', mandate: 'nope',
    })
    assert.equal(badRepo.ok, false)
    assert.equal(badRepo.code, 'repo_not_monitored')

    // Spawn child targeting monitored repo-b (NOT originally in ticket.repos)
    const spawnRes = await leadTools.get('superagent_spawn_session').execute({
      repo: 'fan56/repo-b', title: 'Fix repo-b', mandate: 'Fix bug in repo-b and open PR',
    })
    assert.equal(spawnRes.ok, true, JSON.stringify(spawnRes))
    assert.equal(spawnRes.state, 'starting')
    const childId = spawnRes.sessionId
    const child = runtime.store.getSession(childId)
    assert.equal(child.ticketRole, 'worker')
    assert.equal(child.targetRepo, 'fan56/repo-b')
    assert.equal(child.parentSessionId, lead.id)
    assert.ok(runtime.store.getTicket(t1Res.ticketId).repos.includes('fan56/repo-b'), 'repo-b added to Ticket repos')
    assert.ok(runtime.store.getTicket(t1Res.ticketId).repoScopes.some(s => s.repo === 'fan56/repo-b'), 'repo-b added to Ticket repoScopes')

    // Child worker cannot recursively spawn
    const childTools = host.toolsByAgent.get(childId).defs
    const nested = await childTools.get('superagent_spawn_session').execute({
      repo: 'fan56/repo-a', title: 'nested', mandate: 'no recursion',
    })
    assert.equal(nested.ok, false)
    assert.match(String(nested.error ?? ''), /不可递归/)

    // List ticket sessions returns both Lead and Child plus monitoredRepos
    const listed = await leadTools.get('superagent_list_ticket_sessions').execute({})
    assert.equal(listed.ok, true)
    assert.equal(listed.sessions.length, 2)
    assert.ok(listed.monitoredRepos.includes('fan56/repo-b'))

    // Spawn a second child on repo-a so we can verify Ticket stays working when child #1 reports ready
    const spawn2 = await leadTools.get('superagent_spawn_session').execute({
      repo: 'fan56/repo-a', title: 'Fix repo-a', mandate: 'Fix bug in repo-a',
    })
    assert.equal(spawn2.ok, true)

    // Child #1 reports ready with cross-repo PR #42 -> claimed into ticket.ownPrs, Lead notified, Ticket NOT prematurely ended/review
    // Update ticket id marker in mock pull if t1Res.ticketId !== T-1
    mock.state.pulls[42].body = `Cross repo fix\n\n<!-- dsh-superagent:ticket=${t1Res.ticketId} -->`
    mock.state.pulls[42].headBranch = `sa/${t1Res.ticketId.toLowerCase()}-repo-b-fix`
    const rep = await childTools.get('superagent_report').execute({
      state: 'ready',
      summary: 'repo-b fix ready',
      prs: [{ repo: 'fan56/repo-b', number: 42 }],
    })
    assert.equal(rep.ok, true)
    assert.equal(rep.claimed?.[0]?.ok, true, JSON.stringify(rep.claimed))
    const tAfter = runtime.store.getTicket(t1Res.ticketId)
    assert.equal(tAfter.ownPrs.length, 1)
    assert.equal(tAfter.ownPrs[0].repo, 'fan56/repo-b')
    assert.equal(tAfter.ownPrs[0].number, 42)
    assert.equal(tAfter.status, 'open')
    assert.equal(tAfter.lastReport?.state, 'progress', 'child ready does not prematurely mark whole Ticket ready')
    assert.ok(host.prompts.some(p => p.id === lead.id && /Child Session Report/.test(p.text)), 'Lead notified of child report')
    const snapTicket = runtime.snapshot().tickets.find(t => t.id === t1Res.ticketId)
    assert.equal(snapTicket.stage, 'working', 'Ticket stage remains working while sibling is running')
  } finally {
    runtime.stop()
    await close(mock.server)
    rmSync(repoADir, { recursive: true, force: true })
    rmSync(repoBDir, { recursive: true, force: true })
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('Per-Ticket concurrency (2) and lazy queue (3): enforces queue cap, child stop keeps Ticket open & drains FIFO, Lead stop aborts all', async () => {
  const repoDir = mkdtempSync(path.join(tmpdir(), 'sa-q-repo-'))
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    settings: {
      maxConcurrentSessionsPerTicket: 2,
      maxQueuedSessionsPerTicket: 3,
      maxConcurrentWorkers: 10,
    },
  })
  try {
    runtime.store.upsertGitHubRepo({
      provider: 'github', repo: 'fan56/repo-q', localPath: repoDir, branch: 'main',
      enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['repo-q'],
    })
    runtime.store.upsertWorkspace({
      id: 'ws_q', name: 'repo-q', cwd: repoDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 10, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    const card = await runtime.submitRequest({ text: '批量拆解 5 个任务', targetRepos: ['fan56/repo-q'] })
    const tRes = await runtime.createTicketFromRequestCard({
      requestId: card.id, title: '批量任务', repos: ['fan56/repo-q'], kindHint: 'execution', mandate: 'spawn 5 tasks',
    })
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === tRes.ticketId), 2000, 'lead started')
    const createdBeforeSpawn = host.created.length

    const spawned = []
    for (let i = 1; i <= 5; i++) {
      const res = await dispatchRpc(runtime, 'ticket/spawn-session', {
        ticketId: tRes.ticketId,
        repo: 'fan56/repo-q',
        title: `Task ${i}`,
        mandate: `Do task ${i}`,
      })
      assert.equal(res.ok, true, `spawn ${i} ok`)
      spawned.push(res)
    }
    assert.equal(spawned[0].state, 'starting')
    assert.equal(spawned[1].state, 'starting')
    assert.equal(spawned[2].state, 'queued')
    assert.equal(spawned[3].state, 'queued')
    assert.equal(spawned[4].state, 'queued')
    assert.ok(spawned[2].sessionId.startsWith('qws_'), 'queued child is lazy placeholder')
    assert.equal(host.created.length, createdBeforeSpawn + 2, 'only 2 host sessions eagerly created for 5 spawned children')

    // 6th child rejected with ticket_session_queue_full
    const sixth = await runtime.spawnTicketWorkerSession({
      ticketId: tRes.ticketId,
      repo: 'fan56/repo-q',
      title: 'Task 6',
      mandate: 'Should exceed queue',
    })
    assert.equal(sixth.ok, false)
    assert.equal(sixth.code, 'ticket_session_queue_full')

    // Stopping one active child keeps Ticket OPEN and drains Task 3 (FIFO) into a real host session
    await dispatchRpc(runtime, 'session/stop', { sessionId: spawned[0].sessionId })
    await waitFor(() => runtime.ticketWorkerSessionCounts(tRes.ticketId).activeWorkers === 2, 2000, 'Task 3 drained')
    await tick(30)
    assert.equal(runtime.store.getTicket(tRes.ticketId).status, 'open', 'stopping child never ends Ticket')
    assert.equal(runtime.ticketWorkerSessionCounts(tRes.ticketId).queuedWorkers, 2)
    assert.ok(runtime.store.data.sessions.some(s => s.ticketId === tRes.ticketId && s.title === 'Task 3' && !s.id.startsWith('qws_') && s.state === 'starting'), 'Task 3 materialized in FIFO order')
    assert.equal(runtime.store.getSession(spawned[2].sessionId), undefined, 'lazy placeholder replaced by real session')

    // Stopping Lead session / Ticket aborts ALL active & queued children
    const lead = runtime.store.data.sessions.find(s => s.ticketId === tRes.ticketId && s.ticketRole === 'lead')
    await dispatchRpc(runtime, 'session/stop', { sessionId: lead.id })
    assert.equal(runtime.store.getTicket(tRes.ticketId).status, 'ended')
    const alive = runtime.store.data.sessions.filter(s => s.ticketId === tRes.ticketId && ['running', 'starting', 'queued'].includes(s.state))
    assert.equal(alive.length, 0, 'all active and queued children aborted on Ticket stop')
  } finally {
    runtime.stop()
    rmSync(repoDir, { recursive: true, force: true })
    rmSync(stateDir, { recursive: true, force: true })
  }
})
