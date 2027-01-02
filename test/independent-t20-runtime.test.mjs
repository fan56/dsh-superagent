// Independent T-20 acceptance: intake fan-out, async router, remote concurrency queue.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'
import {
  createFakeHost, createMockGitHub, listen, close, bootRuntime, waitFor, makeTicket, tick,
} from './independent-t20-helpers.mjs'

function threadOf(base, number, kind = 'issue', repo = 'fan56/dsh-superagent') {
  return { provider: 'github', host: new URL(base).host, repo, number, kind }
}

async function setupSubscribed(base, host, runtime, number, ticketId, opts = {}) {
  const thread = threadOf(base, number, 'issue')
  runtime.store.upsertTicket(makeTicket({
    id: ticketId, title: `ticket ${ticketId}`, repos: ['fan56/dsh-superagent'], writeAccess: true,
    origin: { requestId: `r_${ticketId}`, provider: 'github', thread, channel: thread, author: 'fan56', authorRole: 'self_user' },
    threads: [{ ref: thread, mode: 'own', addedAt: 1, addedBy: 'test' }],
    status: opts.status ?? 'open', ...(opts.ended ? { ended: opts.ended } : {}),
  }))
  runtime.store.upsertSession({
    id: `sess_${ticketId}`, ticketKey: ticketId, ticketId, workspaceId: 'ws_ind', title: ticketId,
    state: opts.sessionState ?? 'idle', turns: 0, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0,
    holdsSlot: false, orchestratorEnabled: false, createdAt: 1, updatedAt: 1,
  })
  runtime.store.markNoteSeen(`gh:fan56/dsh-superagent#${number}:issue`)
}

test('subscription fan-out, trust gating, stop/resume semantics, self-echo and same-account human comments', async () => {
  const mock = createMockGitHub({
    issues: [
      { number: 12, title: 'A', body: 'issue 12', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/issues/12', created_at: new Date().toISOString() },
      { number: 13, title: 'B', body: 'issue 13', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/issues/13', created_at: new Date().toISOString() },
      { number: 14, title: 'C', body: 'issue 14', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/issues/14', created_at: new Date().toISOString() },
      { number: 60, title: 'unrelated', body: 'unrelated issue', state: 'open', labels: [], user: { login: 'rando', type: 'User' }, html_url: 'http://mock/issues/60', created_at: new Date().toISOString() },
    ],
    commentsByNumber: {
      12: [{ id: 101, body: '请继续处理', user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString() }],
      13: [{ id: 102, body: 'ci failed context', user: { login: 'otherbot[bot]', type: 'Bot' }, created_at: new Date().toISOString() }],
      14: [{ id: 104, body: '普通评论', user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString() }],
      60: [{ id: 107, body: '继续吧', user: { login: 'muse', type: 'Bot' }, created_at: new Date().toISOString() }],
    },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: ['fan56/dsh-superagent'] })
  try {
    await setupSubscribed(base, host, runtime, 12, 'T-101')
    await setupSubscribed(base, host, runtime, 13, 'T-102', { status: 'ended', ended: { at: 1, by: 'system', outcome: 'completed' }, sessionState: 'done' })
    await setupSubscribed(base, host, runtime, 14, 'T-103', { status: 'ended', ended: { at: 1, by: 'user', outcome: 'stopped' }, sessionState: 'done' })
    runtime.store.markNoteSeen('gh:fan56/dsh-superagent#60:issue')

    const polls = await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/dsh-superagent' })
    assert.equal(polls.errors?.length ?? 0, 0)
    // T-A: human comment direct to worker, zero router session.
    const promptA = host.prompts.filter(p => p.id === 'sess_T-101')
    assert.equal(promptA.length, 1, JSON.stringify(host.prompts.map(p => p.id)))
    assert.match(promptA[0].text, /请继续处理/)
    assert.equal(host.created.filter(c => c.agentPreset?.includes('router')).length, 0, 'no Router session created for fan-out')
    const tA = runtime.store.getTicket('T-101')
    assert.equal(tA.inputs?.at(-1)?.trustedHumanInstruction, true)
    assert.equal(tA.inputs?.at(-1)?.authorRole, 'self_user')
    assert.equal(tA.status, 'open')
    assert.equal(runtime.store.data.tickets.length, 3, 'subscription comment never creates a new Ticket')

    // T-B ended (system completed): non-whitelisted bot is context only; must NOT resume.
    assert.equal(runtime.store.getTicket('T-102').status, 'ended')
    assert.equal(host.prompts.filter(p => p.id === 'sess_T-102').length, 0)
    assert.equal(runtime.store.getTicket('T-102').inputs?.at(-1)?.trustedHumanInstruction, false)
    assert.equal(runtime.store.getTicket('T-102').inputs?.at(-1)?.context, true)

    // T-C user-stopped: ordinary fan56 comment must NOT resume.
    assert.equal(runtime.store.getTicket('T-103').status, 'ended')
    assert.equal(host.prompts.filter(p => p.id === 'sess_T-103').length, 0)

    // muse comment on unsubscribed unlabeled issue is never delivered to T-A.
    assert.equal(host.prompts.filter(p => p.id === 'sess_T-101').length, 1)

    // Now a trusted human comment on ended T-B resumes the same worker session.
    mock.state.comments[13].push({ id: 103, body: '继续修一下', user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString() })
    // A marker-bearing self echo on T-A is ignored.
    mock.state.comments[12].push({ id: 106, body: 'echo <!-- dsh-superagent:msg=echo-1 -->', user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString() })
    // An explicit resume comment on stopped T-C resumes.
    mock.state.comments[14].push({ id: 105, body: '继续', user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString() })
    await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/dsh-superagent' })
    assert.equal(runtime.store.getTicket('T-102').status, 'open', 'trusted human comment resumes ended (non-stopped) Ticket')
    assert.equal(host.prompts.filter(p => p.id === 'sess_T-102').length, 1)
    assert.equal(host.prompts.filter(p => p.id === 'sess_T-101').length, 1, 'marker echo never triggers delivery')
    assert.equal(runtime.store.data.requests.some(r => r.sourceTrigger?.number === 12 && r.sourceTrigger?.number && r.text.includes('echo-1')), false)
    assert.equal(runtime.store.getTicket('T-103').status, 'open')
    assert.equal(host.prompts.filter(p => p.id === 'sess_T-103').length, 1)
    assert.equal(mock.state.postedComments.length, 0, 'fan-out alone never posts remote comments')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('async intake: hanging LLM does not block submitRequest or 5 remote intakes (<500ms), L0/context/router recovery/idempotency', async () => {
  const mock = createMockGitHub({})
  const base = await listen(mock.server)
  const host = createFakeHost({ hangLlm: true })
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: ['fan56/dsh-superagent'] })
  try {
    runtime.store.upsertTicket(makeTicket({
      id: 'T-20', title: 'context ticket', repos: ['fan56/dsh-superagent'], writeAccess: true,
      origin: { requestId: 'r20', provider: 'chat' },
    }))
    runtime.store.upsertSession({
      id: 'sess_ctx', ticketKey: 'T-20', ticketId: 'T-20', workspaceId: 'ws_ind', title: 'ctx', state: 'idle',
      turns: 0, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false, orchestratorEnabled: false, createdAt: 1, updatedAt: 1,
    })
    const t0 = Date.now()
    const card = await runtime.submitRequest({ text: '帮我实现一个新功能' })
    const submitMs = Date.now() - t0
    assert.ok(submitMs < 500, `submitRequest took ${submitMs}ms with hanging LLM`)
    assert.ok(runtime.store.data.requests.some(r => r.id === card.id))
    assert.equal(card.state, 'queued')

    // Five different remote Issue events, each must persist+enqueue quickly.
    const times = []
    for (let i = 0; i < 5; i++) {
      const start = Date.now()
      const trg = {
        kind: 'issue_created', repo: 'fan56/dsh-superagent', issueIid: 200 + i, issueTitle: `async ${i}`,
        issueUrl: `http://mock/issues/${200 + i}`, author: 'muse', authorRole: 'external', authorRoleLabel: 'whitelisted_bot',
        trustedHumanInstruction: true, allowedAccount: true, isPr: false, labels: ['superagent'],
        linkedIssueNumbers: [], body: `do ${i}`, createdAt: new Date().toISOString(),
        requestId: `gh:issue:${new URL(base).host}:fan56/dsh-superagent#${200 + i}`,
      }
      const res = await runtime.intakeRemoteTrigger('github', trg)
      times.push(Date.now() - start)
      assert.equal(res.intake, 'ticket')
    }
    assert.ok(Math.max(...times) < 500, `remote intake times=${JSON.stringify(times)}`)

    // L0 #T-n: direct delivery with zero Router LLM.
    const routerBefore = host.created.filter(c => c.agentPreset?.includes('router')).length
    const l0 = await runtime.submitRequest({ text: '请看看 #T-20 的进度' })
    assert.equal(l0.disposition, 'attached')
    assert.equal(l0.ticketId, 'T-20')
    assert.equal(host.created.filter(c => c.agentPreset?.includes('router')).length, routerBefore, 'L0 must not create Router')
    const ctxPrompt = host.prompts.filter(p => p.id === 'sess_ctx')
    assert.ok(ctxPrompt.length >= 1)

    // Wait for the async Router prompt of the first chat request; it must not include contextTicket (none supplied).
    await waitFor(() => host.prompts.some(p => p.kind === 'followup' && p.text.includes('SuperAgent Router: route each Request Card')), 2000, 'router prompt')
    const firstRouterPrompt = host.prompts.find(p => p.text.includes('SuperAgent Router: route each Request Card'))
    assert.equal(firstRouterPrompt.text.includes('contextTicket='), false)

    // create_ticket idempotent by requestId.
    const first = await runtime.createTicketFromRequestCard({ requestId: card.id, title: 'async feature', repos: ['fan56/dsh-superagent'], kindHint: 'execution', mandate: 'm' })
    const second = await runtime.createTicketFromRequestCard({ requestId: card.id, title: 'async feature', repos: ['fan56/dsh-superagent'], kindHint: 'execution', mandate: 'm' })
    assert.equal(first.ok, true)
    assert.equal(second.idempotent, true)
    assert.equal(second.ticketId, first.ticketId)
    assert.equal(runtime.store.data.tickets.filter(t => t.origin.requestId === card.id).length, 1)

    // contextTicketId A (enabled): prompt carries contextTicket.
    const c1 = await runtime.submitRequest({ text: '继续刚才那个', contextTicketId: 'T-20' })
    await waitFor(() => host.prompts.filter(p => p.text.includes('SuperAgent Router: route each Request Card')).length >= 2, 2000, 'second router prompt')
    let routerPrompts = host.prompts.filter(p => p.text.includes('SuperAgent Router: route each Request Card'))
    assert.match(routerPrompts[1].text, /contextTicket=\{"id":"T-20"/)
    // Resolve c1 so the pump can send the next batch.
    await runtime.createTicketFromRequestCard({ requestId: c1.id, title: 'ctx followup', repos: ['fan56/dsh-superagent'], kindHint: 'execution', mandate: 'm' })
    // routerContextAwareAttach=false: context is not included in candidate.
    runtime.updateSettings({ routerContextAwareAttach: false })
    const c2 = await runtime.submitRequest({ text: '再继续一下', contextTicketId: 'T-20' })
    await waitFor(() => host.prompts.filter(p => p.text.includes('SuperAgent Router: route each Request Card')).length >= 3, 2000, 'third router prompt')
    routerPrompts = host.prompts.filter(p => p.text.includes('SuperAgent Router: route each Request Card'))
    assert.equal(routerPrompts[2].text.includes('contextTicket='), false)
    assert.match(routerPrompts[2].text, /Context-aware attach is DISABLED/i)

    // Recovery: a persisted `routing` request without disposition is requeued and can complete.
    runtime.store.addRequest({
      id: 'req_recover', text: 'recover me', mode: 'fast', state: 'routing', routingStatus: 'routing',
      disposition: 'pending', createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    runtime.routerPump.recover()
    const recovered = runtime.store.data.requests.find(r => r.id === 'req_recover')
    assert.equal(recovered.routingStatus, 'queued')
    assert.equal(runtime.routerPump.pending().some(r => r.id === 'req_recover'), true)
    // Simulate the tool replay completing it idempotently.
    const r1 = await runtime.createTicketFromRequestCard({ requestId: 'req_recover', title: 'recovered', repos: ['fan56/dsh-superagent'], kindHint: 'execution', mandate: 'm' })
    assert.equal(r1.ok, true)
    assert.equal(runtime.store.data.tickets.filter(t => t.origin.requestId === 'req_recover').length, 1)
    assert.equal(recovered.routingStatus, 'dispatched')
    assert.equal(recovered.disposition, 'ticket')
    runtime.stop()
  } finally {
    await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('remote 5-concurrency queue: 10 issues -> 5 running/5 queued, ask/ready release, chat bypass, filters, promote, restart recovery', async () => {
  const issues = Array.from({ length: 10 }, (_, i) => ({
    number: 300 + i, title: `remote ${i}`, body: `task ${i}`, state: 'open',
    labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' },
    html_url: `http://mock/issues/${300 + i}`, created_at: new Date().toISOString(),
  }))
  const mock = createMockGitHub({ issues })
  const base = await listen(mock.server)
  const host = createFakeHost()
  let stateDir
  let runtime
  try {
    const booted = await bootRuntime(host, { githubBase: base, githubRepos: ['fan56/dsh-superagent'] })
    runtime = booted.runtime; stateDir = booted.stateDir
    await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/dsh-superagent' })
    assert.equal(runtime.store.data.tickets.length, 10, '10 remote issues -> 10 local Tickets')
    assert.equal(runtime.store.data.remoteQueue.running.length, 5)
    assert.equal(runtime.store.data.remoteQueue.queue.length, 5)
    await waitFor(() => runtime.store.data.sessions.filter(s => s.ticketId).length >= 5, 2000, '5 workers')
    await tick(30)
    assert.equal(runtime.store.data.sessions.filter(s => s.ticketId).length, 5, 'only 5 Worker sessions created')
    assert.equal(host.llmCalls.stream, 0, 'zero LLM calls for queue')
    const queued = runtime.store.data.tickets.filter(t => t.queueReason === 'remote_quota')
    assert.equal(queued.length, 5)
    assert.equal(queued.every(t => t.assignments.length === 0), true)

    // Two running tickets ask_user -> slots released and next two start.
    const runningBefore = [...runtime.store.data.remoteQueue.running]
    const sessOf = ticketId => runtime.store.data.sessions.find(s => s.ticketId === ticketId)
    const s0 = sessOf(runningBefore[0]); const s1 = sessOf(runningBefore[1])
    const p0 = runtime.questions.enqueueAndWait({ agent: { id: s0.id }, callId: 'c0', questions: [{ id: 'i0', question: '选 A 还是 B？', options: [{ label: 'A' }, { label: 'B' }] }] }); p0.catch(() => {})
    const p1 = runtime.questions.enqueueAndWait({ agent: { id: s1.id }, callId: 'c1', questions: [{ id: 'i1', question: '继续吗？' }] }); p1.catch(() => {})
    await tick(30)
    assert.equal(runtime.store.data.remoteQueue.running.length, 5, 'ask_user releases running slot and backfills')
    assert.equal(runtime.store.data.remoteQueue.queue.length, 3)
    assert.equal(runtime.store.data.remoteQueue.running.includes(runningBefore[0]), false)
    assert.equal(runtime.store.data.remoteQueue.running.includes(runningBefore[1]), false)
    await waitFor(() => runtime.store.data.sessions.filter(s => s.ticketId).length >= 7, 2000, 'backfill 2 workers')
    // One more running ticket reports ready -> releases slot -> next queued starts.
    const runningNow = [...runtime.store.data.remoteQueue.running]
    const s2 = sessOf(runningNow[0])
    await runtime.reportTicketProgress({ ticketId: runningNow[0], sessionId: s2.id, state: 'ready', summary: 'ready for review' })
    await tick(30)
    assert.equal(runtime.store.data.remoteQueue.running.length, 5)
    assert.equal(runtime.store.data.remoteQueue.queue.length, 2)
    await waitFor(() => runtime.store.data.sessions.filter(s => s.ticketId).length >= 8, 2000, 'backfill ready')

    // Chat request during full remote quota starts immediately and never joins remote queue.
    const chatCard = await runtime.submitRequest({ text: '我本人的聊天请求，立刻执行', targetRepos: ['fan56/dsh-superagent'] })
    const chatTicketsBefore = new Set(runtime.store.data.tickets.map(t => t.id))
    const chatRes = await runtime.createTicketFromRequestCard({ requestId: chatCard.id, title: 'chat urgent', repos: ['fan56/dsh-superagent'], kindHint: 'execution', mandate: 'm' })
    assert.equal(chatRes.ok, true)
    const chatTicket = runtime.store.getTicket(chatRes.ticketId)
    assert.equal(chatTicket.origin.provider, 'chat')
    assert.equal(chatTicket.queueReason, undefined)
    assert.equal(runtime.store.data.remoteQueue.running.includes(chatTicket.id), false)
    assert.equal(runtime.store.data.remoteQueue.queue.includes(chatTicket.id), false)
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === chatTicket.id), 2000, 'chat worker starts immediately')
    assert.equal(chatTicketsBefore.has(chatTicket.id), false)
    // Promote a queued remote ticket to front.
    const front = runtime.store.data.remoteQueue.queue.at(-1)
    assert.equal(await runtime.promoteRemoteTicket(front), true)
    assert.equal(runtime.store.data.remoteQueue.queue[0], front)

    // Restart recovery: stop runtime, boot fresh host/runtime on same stateDir.
    const snapBefore = { running: [...runtime.store.data.remoteQueue.running], queue: [...runtime.store.data.remoteQueue.queue], starts: runtime.store.data.remoteQueue.starts.length }
    runtime.stop()
    const host2 = createFakeHost()
    const restarted = await bootRuntime(host2, { githubBase: base, githubRepos: ['fan56/dsh-superagent'], stateDir })
    runtime = restarted.runtime
    assert.deepEqual([...runtime.store.data.remoteQueue.running], snapBefore.running, 'running count restored on restart')
    assert.deepEqual([...runtime.store.data.remoteQueue.queue], snapBefore.queue, 'queue restored on restart')
    assert.equal(runtime.store.data.remoteQueue.starts.length, snapBefore.starts, 'hourly start window restored')
    // Release one restored running slot -> one queued ticket starts.
    const sid = runtime.store.data.sessions.find(s => s.ticketId === snapBefore.running[0])?.id
    assert.ok(sid)
    runtime.releaseRemoteSlotForSession(sid)
    await tick(50)
    assert.equal(runtime.store.data.remoteQueue.running.length, 5)
    assert.equal(runtime.store.data.remoteQueue.queue.length, snapBefore.queue.length - 1)
    runtime.stop()
    await close(mock.server)
    rmSync(stateDir, { recursive: true, force: true }); stateDir = undefined
  } finally {
    try { runtime?.stop() } catch {}
    if (stateDir) { try { await close(mock.server) } catch {}; rmSync(stateDir, { recursive: true, force: true }) }
  }
})

test('remote queue circuit breaker: maxRemoteIntakeQueue=3 filters extra 2, panel release/clear, hourly rate blocks drain but chat unaffected', async () => {
  const issues = Array.from({ length: 10 }, (_, i) => ({
    number: 400 + i, title: `cap ${i}`, body: `cap ${i}`, state: 'open',
    labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' },
    html_url: `http://mock/issues/${400 + i}`, created_at: new Date().toISOString(),
  }))
  const mock = createMockGitHub({ issues })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base, githubRepos: ['fan56/dsh-superagent'],
    settings: { maxRemoteIntakeQueue: 3 },
  })
  try {
    await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/dsh-superagent' })
    assert.equal(runtime.store.data.tickets.length, 8, '5 running + 3 queued, extra 2 not ticketed')
    assert.equal(runtime.store.data.remoteQueue.running.length, 5)
    assert.equal(runtime.store.data.remoteQueue.queue.length, 3)
    const filtered = [...runtime.store.data.githubFiltered].filter(f => /remote_queue_full/.test(f.reason))
    assert.equal(filtered.length, 2, 'two events recorded as filtered remote_queue_full')
    const filteredReqs = runtime.store.data.requests.filter(r => r.disposition === 'filtered' && /remote_queue_full/.test(r.dispositionReason ?? ''))
    assert.equal(filteredReqs.length, 2)
    assert.equal(runtime.store.data.tickets.some(t => t.assignments.length > 0 && !runtime.store.data.remoteQueue.running.includes(t.id) && !runtime.store.data.remoteQueue.queue.includes(t.id)), false)
    assert.equal(host.llmCalls.stream, 0)
    // Free a queue slot: one running asks -> one queued starts -> queue has room.
    const runId = runtime.store.data.remoteQueue.running[0]
    const runSess = runtime.store.data.sessions.find(s => s.ticketId === runId)
    runtime.questions.enqueueAndWait({ agent: { id: runSess.id }, callId: 'cap-q', questions: [{ id: 'q', question: '?' }] }).catch(() => {})
    await tick(30)
    assert.equal(runtime.store.data.remoteQueue.queue.length, 2)
    // Panel release one filtered request.
    const rel = await dispatchRpc(runtime, 'remote-queue/release-filtered', { entryId: filtered[0].id })
    assert.equal(rel.ok, true, JSON.stringify(rel))
    assert.equal(runtime.store.data.tickets.length, 9)
    assert.equal(runtime.store.data.remoteQueue.queue.length, 3, 'released request queued again')
    assert.equal(runtime.store.data.githubFiltered.filter(f => /remote_queue_full/.test(f.reason)).length, 1)
    // Clear remaining filtered entries.
    await dispatchRpc(runtime, 'remote-queue/clear-filtered', {})
    assert.equal(runtime.store.data.githubFiltered.filter(f => /remote_queue_full/.test(f.reason)).length, 0)
    runtime.stop()
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }

  // Hourly rate limit: 2 starts per hour; releasing a slot must not start queued remote tickets.
  const mock2 = createMockGitHub({
    issues: Array.from({ length: 4 }, (_, i) => ({
      number: 450 + i, title: `rate ${i}`, body: 'rate', state: 'open',
      labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' },
      html_url: `http://mock/issues/${450 + i}`, created_at: new Date().toISOString(),
    })),
  })
  const base2 = await listen(mock2.server)
  const host2 = createFakeHost()
  const b2 = await bootRuntime(host2, {
    githubBase: base2, githubRepos: ['fan56/dsh-superagent'],
    settings: { maxRemoteTicketStartsPerHour: 2 },
  })
  try {
    await dispatchRpc(b2.runtime, 'github/poll', { repo: 'fan56/dsh-superagent' })
    assert.equal(b2.runtime.store.data.remoteQueue.running.length, 2)
    assert.equal(b2.runtime.store.data.remoteQueue.queue.length, 2)
    const runId = b2.runtime.store.data.remoteQueue.running[0]
    const sess = b2.runtime.store.data.sessions.find(s => s.ticketId === runId)
    b2.runtime.questions.enqueueAndWait({ agent: { id: sess.id }, callId: 'rate-q', questions: [{ id: 'q', question: '?' }] }).catch(() => {})
    await tick(40)
    assert.equal(b2.runtime.store.data.remoteQueue.running.length, 1, 'rate limit pauses auto dequeue')
    assert.equal(b2.runtime.store.data.remoteQueue.queue.length, 2)
    // Chat still starts while remote rate-limited.
    const card = await b2.runtime.submitRequest({ text: '聊天立即执行', targetRepos: ['fan56/dsh-superagent'] })
    const res = await b2.runtime.createTicketFromRequestCard({ requestId: card.id, title: 'chat during rate limit', repos: ['fan56/dsh-superagent'], kindHint: 'execution', mandate: 'm' })
    assert.equal(res.ok, true)
    await waitFor(() => b2.runtime.store.data.sessions.some(s => s.ticketId === res.ticketId), 2000, 'chat worker runs')
    assert.equal(b2.runtime.store.data.remoteQueue.running.includes(res.ticketId), false)
    assert.equal(b2.runtime.store.data.tickets.length, 5)
  } finally {
    b2.runtime.stop(); await close(mock2.server); rmSync(b2.stateDir, { recursive: true, force: true })
  }
})
