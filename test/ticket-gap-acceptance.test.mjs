// T-20 gap acceptance: every GitHub/GitLab write path stays free of legacy
// association labels (track:TRK-* / issue:#*). No request body may carry them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import {
  createFakeHost, createMockGitHub, createMockGitLab, listen, close, bootRuntime,
  waitFor, makeTicket, tick,
} from './independent-t20-helpers.mjs'

const LEGACY_LABEL = /track:TRK-|issue:#/i

function assertNoLegacyLabels(mock, label) {
  for (const req of mock.state.requests) {
    const body = JSON.stringify(req.body ?? {})
    assert.equal(LEGACY_LABEL.test(body), false, `${label}: legacy label in ${req.method} ${req.path} body=${body}`)
  }
  for (const created of mock.state.createdIssues ?? []) {
    const labels = Array.isArray(created.labels) ? created.labels : String(created.labels ?? '').split(',').filter(Boolean)
    assert.equal(labels.some(l => LEGACY_LABEL.test(String(l))), false, `${label}: legacy label in created issue labels=${JSON.stringify(labels)}`)
  }
  for (const added of mock.state.addedLabels ?? []) {
    assert.equal(added.labels.some(l => LEGACY_LABEL.test(String(l))), false, `${label}: legacy label in added labels=${JSON.stringify(added.labels)}`)
  }
}

test('GitHub write paths (Ticket creation with remote ledger Issue + Worker dispatch, Worker PR claim/report, Issue attach, PR poll reconcile) never emit legacy labels', async () => {
  const repo = 'fan56/dsh-superagent'
  const mock = createMockGitHub({
    issues: [{ number: 70, title: 'existing tracked issue', body: 'Preexisting', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'muse', type: 'Bot' }, html_url: 'http://mock/70', created_at: new Date().toISOString() }],
    pulls: { 71: { title: 'Worker PR', headBranch: 'sa/t-91-pr', body: 'Fixes #70', labels: ['superagent', 'track:TRK-99', 'issue:#70'], author: 'fan56' } },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base, githubRepos: [repo],
    settings: { syncLocalTicketsToRemoteIssue: true },
  })
  try {
    // 1) Deterministic Ticket creation (Router create_ticket implementation) dispatches a Worker and
    //    creates the chat-origin Ticket's remote ledger Issue through the Outbox.
    const card = await runtime.submitRequest({ text: '创建 GitHub 台账 Issue 并派发 Worker', workspaceId: 'ws_ind', issuePolicy: 'auto' })
    const created = await runtime.createTicketFromRequestCard({
      requestId: card.id, title: 'GitHub ledger ticket', repos: [repo], workspaceId: 'ws_ind', mandate: '实现 GitHub 台账需求',
    })
    assert.equal(created.ok, true)
    assert.ok(runtime.store.getTicket(created.ticketId), 'Router create_ticket produced a Ticket')
    await waitFor(() => mock.state.createdIssues.length >= 1, 2000, 'GitHub ledger issue created')
    assert.equal(mock.state.createdIssues.length, 1, 'Ticket creation created one GitHub ledger issue')
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === created.ticketId), 2000, 'GitHub Ticket Worker started')

    const ticket = makeTicket({
      id: 'T-91', title: 'Worker PR claim ticket', status: 'open', writeAccess: true, repos: [repo],
      origin: { requestId: 'req_91', provider: 'github', thread: { provider: 'github', host: 'github.com', repo, number: 70, kind: 'issue' } },
    })
    runtime.store.upsertTicket(ticket)

    // 2) Worker reports a PR (real API claimPull) and then ready (status card write via Outbox).
    const progress = await runtime.reportTicketProgress({
      ticketId: 'T-91', state: 'progress', summary: 'PR opened',
      prs: [{ repo, number: 71 }],
    })
    assert.equal(progress.ok, true)
    const claimed = runtime.store.getTicket('T-91')
    assert.ok(claimed.ownPrs.some(p => p.number === 71), 'Worker-created PR was claimed via API verification')
    await runtime.reportTicketProgress({ ticketId: 'T-91', state: 'ready', summary: 'PR ready for review' })
    await runtime.flushOutbox()

    // 3) Issue attach path delivers follow-up to the same Ticket.
    const follow = await runtime.submitRequest({ text: '补充：请补测试', contextTicketId: 'T-91' })
    const attached = await runtime.attachRequestToTicket({ requestId: follow.id, ticketId: 'T-91', message: follow.text })
    assert.equal(attached.ok, true)
    await tick(30)

    // 4) PR polling reconciliation (may observe/claim the managed PR, never write legacy labels).
    await runtime.pollGitHubNow(repo)
    await runtime.flushOutbox()
    await tick(30)

    assertNoLegacyLabels(mock, 'github')
    assert.ok(mock.state.addedLabels.every(entry => entry.labels.every(l => l === 'superagent')), 'only the static superagent label is added on GitHub write paths')
    assert.ok(mock.state.requests.some(r => r.method === 'GET' && /\/pulls\/71$/.test(r.path)), 'claimPull actually called the PR API')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('GitLab write paths (Ticket creation with remote ledger Issue + Worker dispatch, Worker MR claim/report, Issue attach, MR poll reconcile) never emit legacy labels', async () => {
  const repo = 'team-a/alert-service'
  const mock = createMockGitLab({
    issues: [{ iid: 80, title: 'existing GitLab issue', description: 'Preexisting', state: 'opened', labels: ['superagent'], web_url: 'http://mock/gl/80', author: { username: 'muse' } }],
    mrs: { 81: { title: 'Worker MR', state: 'opened', web_url: 'http://mock/gl/mr/81', source_branch: 'sa/t-92-mr', sha: 'sha81', description: 'Fixes #80', author: { username: 'fan56' }, source_project: { path_with_namespace: repo } } },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    gitlabBase: base, gitlabRepos: [repo],
    settings: { gitlabUsername: 'fan56', gitlabAllowedAccounts: ['muse'], syncLocalTicketsToRemoteIssue: true },
  })
  try {
    // 1) Deterministic Ticket creation + Worker dispatch + explicit GitLab remote ledger Issue via Outbox.
    const card = await runtime.submitRequest({ text: '创建 GitLab 台账 Issue 并派发 Worker', workspaceId: 'ws_ind', issuePolicy: 'auto' })
    const made = runtime.store.createTicketForRequest({
      requestId: card.id, title: 'GitLab ledger ticket', requirement: card.text, repos: [`gl:${repo}`],
      originProvider: 'chat', writeAccess: true,
      repoScopes: [{ provider: 'gitlab', host: new URL(base).host, repo }],
    })
    assert.equal(made.ok, true)
    assert.equal(made.created, true)
    card.ticketId = made.ticket.id
    card.disposition = 'ticket'
    runtime.ticketSync.queueCreateRemoteIssue(made.ticket.id, { explicit: true })
    await runtime.flushOutbox()
    await waitFor(() => mock.state.createdIssues.length >= 1, 2000, 'GitLab ledger issue created')
    assert.equal(mock.state.createdIssues.length, 1, 'Ticket creation created one GitLab ledger issue')
    const worker = await runtime.startTicketWorker(runtime.store.getTicket(made.ticket.id), card.text)
    assert.equal(worker.ok, true)
    assert.ok(runtime.store.data.sessions.some(s => s.ticketId === made.ticket.id), 'GitLab Ticket Worker started')

    const ticket = makeTicket({
      id: 'T-92', title: 'Worker MR claim ticket', status: 'open', writeAccess: true, repos: [repo],
      origin: { requestId: 'req_92', provider: 'gitlab', thread: { provider: 'gitlab', host: 'gitlab.com', repo, number: 80, kind: 'issue' } },
    })
    runtime.store.upsertTicket(ticket)

    // 2) Worker reports an MR (real API claimPull) and then ready (status card write via Outbox).
    const progress = await runtime.reportTicketProgress({
      ticketId: 'T-92', state: 'progress', summary: 'MR opened',
      prs: [{ repo, number: 81 }],
    })
    assert.equal(progress.ok, true)
    await waitFor(() => {
      const t = runtime.store.getTicket('T-92')
      return t.ownPrs.some(p => p.number === 81)
    }, 2000, 'GitLab MR claimed')
    await runtime.reportTicketProgress({ ticketId: 'T-92', state: 'ready', summary: 'MR ready for review' })
    await runtime.flushOutbox()
    await tick(30)

    // 3) Issue attach path.
    const follow = await runtime.submitRequest({ text: '补充：请补测试', contextTicketId: 'T-92' })
    const attached = await runtime.attachRequestToTicket({ requestId: follow.id, ticketId: 'T-92', message: follow.text })
    assert.equal(attached.ok, true)
    await tick(30)

    // 4) MR polling reconciliation.
    await runtime.pollGitLabNow(repo)
    await runtime.flushOutbox()
    await tick(30)

    assertNoLegacyLabels(mock, 'gitlab')
    assert.equal(mock.state.addedLabels, undefined, 'no dynamic label endpoint exists on GitLab paths')
    assert.ok(mock.state.requests.some(r => r.method === 'GET' && /\/merge_requests\/81$/.test(r.path)), 'claimPull actually called the MR API')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})
