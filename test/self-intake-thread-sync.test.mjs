import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { rmSync } from 'node:fs'
import {
  DEFAULT_SETTINGS,
  dispatchRpc,
  pollGitHubRepo,
  pollGitLabRepo,
} from '../lib/index.js'
import {
  createFakeHost,
  createMockGitHub,
  listen,
  close,
  bootRuntime,
  waitFor,
  makeTicket,
} from './independent-t20-helpers.mjs'

test('settings keep githubTrustedLabels/gitlabTrustedLabels (muse) separate from superagent handling labels', () => {
  assert.equal(DEFAULT_SETTINGS.githubIssueLabels, 'superagent')
  assert.equal(DEFAULT_SETTINGS.gitlabIssueLabels, 'superagent')
  assert.equal(DEFAULT_SETTINGS.githubTrustedLabels, 'muse')
  assert.equal(DEFAULT_SETTINGS.gitlabTrustedLabels, 'muse')
})

test('pollGitHubRepo bypasses requireLabelOrMention for self_user, trusts muse+muse label, and leaves filtered items unmarked', async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/api/v3/repos/fan56/demo/issues') {
      res.end(JSON.stringify([
        { number: 1, title: 'self issue', body: 'no label', state: 'open', labels: [], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/issues/1' },
        { number: 2, title: 'self pr', body: 'Refs #1', state: 'open', labels: [], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/pull/2', pull_request: { url: 'x' } },
        { number: 3, title: 'muse issue', body: 'filed via muse', state: 'open', labels: [{ name: 'muse' }], user: { login: 'muse', type: 'Bot' }, html_url: 'http://mock/issues/3' },
        { number: 4, title: 'stranger muse label', body: 'ext', state: 'open', labels: [{ name: 'muse' }], user: { login: 'rando', type: 'User' }, html_url: 'http://mock/issues/4' },
        { number: 5, title: 'stranger unlabeled', body: 'skip', state: 'open', labels: [], user: { login: 'bob', type: 'User' }, html_url: 'http://mock/issues/5' },
      ]))
      return
    }
    if (url.pathname === '/api/v3/repos/fan56/demo/pulls/2') {
      res.end(JSON.stringify({ number: 2, title: 'self pr', state: 'open', head: { ref: 'fix/self-pr', sha: 'sha2' } }))
      return
    }
    if (url.pathname.endsWith('/comments')) {
      res.end(JSON.stringify([]))
      return
    }
    res.statusCode = 404
    res.end('{}')
  })
  const base = await listen(server)
  try {
    const res = await pollGitHubRepo(
      { host: base, token: 'tok' },
      { repo: 'fan56/demo', localPath: '', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: [] },
      {
        watchIssueCreate: true,
        watchIssueComment: true,
        watchPrCreate: true,
        requireLabelOrMention: true,
        globalLabels: 'superagent',
        trustedLabels: 'muse',
        username: 'fan56',
        allowedAccounts: ['muse'],
      },
      () => false,
    )
    assert.deepEqual(res.accepted.map(a => a.issueIid), [1, 2, 3, 4])
    assert.equal(res.accepted[0].authorRoleLabel, 'self_user')
    assert.equal(res.accepted[0].trustedHumanInstruction, true)
    assert.equal(res.accepted[1].isPr, true)
    assert.equal(res.accepted[1].authorRoleLabel, 'self_user')
    assert.equal(res.accepted[2].authorRoleLabel, 'whitelisted_bot')
    assert.equal(res.accepted[2].trustedHumanInstruction, true)
    assert.equal(res.accepted[3].authorRoleLabel, 'untrusted')
    assert.equal(res.accepted[3].trustedHumanInstruction, false)
    assert.equal(res.filtered.length, 1)
    assert.match(res.filtered[0].title, /#5/)
    assert.equal(res.seenKeysToMark.includes('gh:fan56/demo#5:issue'), false, 'filtered item must stay unseen so future rule/label changes can re-intake it')
    assert.equal(res.seenKeysToMark.includes('gh:fan56/demo#1:issue'), true)
  } finally {
    await close(server)
  }
})

test('pollGitLabRepo bypasses requireLabelOrMention for self_user and leaves filtered items unmarked', async () => {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    res.setHeader('content-type', 'application/json')
    if (url.pathname === '/api/v4/projects/org%2Fdemo/issues') {
      res.end(JSON.stringify([
        { iid: 10, title: 'owner issue', description: 'no label', labels: [], author: { username: 'devbot' }, web_url: 'http://mock/gl/10' },
        { iid: 11, title: 'stranger unlabeled', description: 'no label', labels: [], author: { username: 'bob' }, web_url: 'http://mock/gl/11' },
        { iid: 12, title: 'muse labeled', description: 'proxy', labels: ['muse'], author: { username: 'muse' }, web_url: 'http://mock/gl/12' },
      ]))
      return
    }
    res.end(JSON.stringify([]))
  })
  const base = await listen(server)
  try {
    const res = await pollGitLabRepo(
      { host: base, authMode: 'token', token: 'tok' },
      { repo: 'org/demo', localPath: '', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: [] },
      {
        watchIssueCreate: true,
        watchIssueComment: true,
        requireLabelOrMention: true,
        globalLabels: 'superagent',
        trustedLabels: 'muse',
        username: 'devbot',
        allowedAccounts: ['muse'],
      },
      () => false,
    )
    assert.deepEqual(res.accepted.map(a => a.issueIid), [10, 12])
    assert.equal(res.accepted[0].authorRoleLabel, 'self_user')
    assert.equal(res.accepted[1].trustedHumanInstruction, true)
    assert.equal(res.filtered.length, 1)
    assert.match(res.filtered[0].title, /#11/)
    assert.equal(res.seenKeysToMark.includes('gl:org/demo#11:issue'), false)
  } finally {
    await close(server)
  }
})

test('owner Issue -> auto-label superagent -> Worker PR -> bidirectional Issue↔PR sync -> remote merge from PR comment', async () => {
  const repo = 'fan56/dsh-superagent'
  const mock = createMockGitHub({
    issues: [
      { number: 10, title: 'Support voice input', body: 'Please implement', state: 'open', labels: [{ name: 'muse' }], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/issues/10', created_at: new Date().toISOString() },
    ],
    pulls: {
      11: { title: 'feat: voice input', state: 'open', headBranch: 'sa/t-1-voice', body: 'Refs #10\n<!-- dsh-superagent:ticket=T-1 -->', author: 'fan56', headSha: 'sha11', headRepo: repo },
    },
    checks: { sha11: [{ status: 'completed', conclusion: 'success' }] },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base,
    githubRepos: [repo],
    settings: {
      githubRequireLabelOrMention: true,
      githubIssueLabels: 'superagent',
      githubTrustedLabels: 'muse',
      githubUsername: 'fan56',
      syncDecisionRequestsToRemote: true,
    },
  })
  try {
    const poll1 = await dispatchRpc(runtime, 'github/poll', { repo })
    assert.equal(poll1.result.pulled, 1)
    const ticket = runtime.store.data.tickets.find(t => t.origin.thread?.number === 10)
    assert.ok(ticket, 'owner Issue #10 created Ticket even with requireLabelOrMention=true and no superagent label')
    assert.equal(ticket.writeAccess, true)
    await runtime.flushOutbox()
    await waitFor(() => mock.state.addedLabels.some(l => l.number === 10 && l.labels.includes('superagent')), 2000, 'superagent label stamped on Issue #10')
    assert.ok(mock.state.addedLabels.every(l => !l.labels.includes('muse')), 'never stamps muse as handling label')
    await waitFor(() => mock.state.postedComments.some(c => c.number === 10 && c.body.includes(`dsh-superagent:ticket=${ticket.id}`)), 2000, 'initial status card carries ticket marker')

    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === ticket.id), 2000, 'worker started')
    const sess = runtime.store.data.sessions.find(s => s.ticketId === ticket.id)
    const mandate = host.prompts.find(p => p.id === sess.id)?.text ?? ''
    assert.match(mandate, /owner\/trusted Issue #10/i)
    assert.match(mandate, /Refs #10/)

    // Worker claims PR #11 and reports ready -> both Issue #10 and PR #11 receive label + status card + ask comment.
    await runtime.reportTicketProgress({
      ticketId: ticket.id,
      sessionId: sess.id,
      state: 'ready',
      summary: 'PR #11 ready for review',
      evidence: 'all tests pass',
      prs: [{ repo, number: 11 }],
    })
    await runtime.flushOutbox()
    await waitFor(() => mock.state.addedLabels.some(l => l.number === 11 && l.labels.includes('superagent')), 2000, 'superagent label stamped on PR #11')
    await waitFor(() => mock.state.postedComments.some(c => c.number === 11 && /status-card/.test(c.body) && /Issue #10/.test(c.body)), 2000, 'status card synced to PR #11 with cross-link')
    await waitFor(() => mock.state.postedComments.some(c => c.number === 11 && /dsh-superagent:ask=/.test(c.body)), 2000, 'ask comment synced to PR #11')
    assert.ok(mock.state.postedComments.some(c => c.number === 10 && /dsh-superagent:ask=/.test(c.body)), 'ask comment also posted on Issue #10')

    // Reply "合并" on PR #11 (not Issue #10) -> merges PR #11 and syncs banner + milestone to both Issue #10 and PR #11.
    mock.state.issues.push({
      number: 11, title: 'feat: voice input', state: 'open', labels: [{ name: 'superagent' }],
      user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/pull/11', pull_request: { url: 'x' },
      body: 'Refs #10\n<!-- dsh-superagent:ticket=' + ticket.id + ' -->',
    })
    mock.state.comments[11] ??= []
    mock.state.comments[11].push({ id: 9901, body: '合并', user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString() })
    await dispatchRpc(runtime, 'github/poll', { repo })
    await waitFor(() => mock.state.merges.some(m => m.number === 11), 3000, 'PR #11 merged via reply on PR thread')
    await runtime.flushOutbox()
    await waitFor(() => mock.state.postedComments.some(c => c.number === 10 && /已合并/.test(c.body)), 2000, 'merge milestone synced to Issue #10')
    await waitFor(() => mock.state.postedComments.some(c => c.number === 11 && /已合并/.test(c.body)), 2000, 'merge milestone synced to PR #11')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('owner PR (non-sa branch) -> links Issues -> syncs thread across PR and Issue -> merges via Issue reply', async () => {
  const repo = 'fan56/dsh-opentui'
  const mock = createMockGitHub({
    issues: [
      { number: 15, title: 'Config loss bug', body: 'Fix config loss', state: 'open', labels: [], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/issues/15', created_at: new Date().toISOString() },
      { number: 20, title: 'fix(config): stop losing data', body: 'Refs #15', state: 'open', labels: [], user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/pull/20', pull_request: { url: 'x' }, created_at: new Date().toISOString() },
    ],
    pulls: {
      20: { title: 'fix(config): stop losing data', state: 'open', headBranch: 'fix/config-persist', body: 'Refs #15', author: 'fan56', headSha: 'sha20', headRepo: repo },
    },
    checks: { sha20: [{ status: 'completed', conclusion: 'success' }] },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base,
    githubRepos: [repo],
    settings: {
      githubRequireLabelOrMention: true,
      githubIssueLabels: 'superagent',
      githubTrustedLabels: 'muse',
      githubUsername: 'fan56',
      syncDecisionRequestsToRemote: true,
    },
  })
  try {
    // Seed #15 as already seen so only PR #20 creates the Ticket and links #15 via Refs #15.
    runtime.store.markNoteSeen(`gh:${repo}#15:issue`)
    const poll1 = await dispatchRpc(runtime, 'github/poll', { repo })
    assert.equal(poll1.result.pulled, 1)
    const ticket = runtime.store.data.tickets.find(t => t.origin.thread?.number === 20 && t.origin.thread?.kind === 'pr')
    assert.ok(ticket, 'owner PR #20 created Ticket')
    assert.equal(ticket.writeAccess, true)
    assert.equal(ticket.ownPrs.some(p => p.number === 20), true, 'owner PR #20 is mergeable under explicit user auth')
    assert.equal(ticket.threads.some(th => th.ref.kind === 'issue' && th.ref.number === 15 && th.mode === 'incoming'), true, 'linked Issue #15 subscribed')

    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === ticket.id), 2000, 'PR review worker started')
    const sess = runtime.store.data.sessions.find(s => s.ticketId === ticket.id)
    const mandate = host.prompts.find(p => p.id === sess.id)?.text ?? ''
    assert.match(mandate, /owner-opened PR #20/i)
    assert.match(mandate, /linkedIssues/i)

    await runtime.flushOutbox()
    await waitFor(() => mock.state.addedLabels.some(l => l.number === 20 && l.labels.includes('superagent')), 2000, 'label stamped on PR #20')
    await waitFor(() => mock.state.addedLabels.some(l => l.number === 15 && l.labels.includes('superagent')), 2000, 'label stamped on linked Issue #15')

    // Worker reports ready and also links Issue #16 explicitly.
    await runtime.reportTicketProgress({
      ticketId: ticket.id,
      sessionId: sess.id,
      state: 'ready',
      summary: 'Reviewed PR #20, tests green. Recommend merging.\nLinked GitHub Issue: #16',
      evidence: 'unit tests passed',
      linkedIssues: [{ number: 16 }],
    })
    await runtime.flushOutbox()
    for (const num of [20, 15, 16]) {
      await waitFor(() => mock.state.postedComments.some(c => c.number === num && /dsh-superagent:ask=/.test(c.body)), 2000, `ask synced to #${num}`)
    }

    // Owner replies "合并" on linked Issue #15 -> merges owner PR #20!
    mock.state.comments[15] ??= []
    mock.state.comments[15].push({ id: 9902, body: '合并', user: { login: 'fan56', type: 'User' }, created_at: new Date().toISOString() })
    await dispatchRpc(runtime, 'github/poll', { repo })
    await waitFor(() => mock.state.merges.some(m => m.number === 20), 3000, 'owner PR #20 merged via reply on Issue #15')
    await runtime.flushOutbox()
    assert.ok(mock.state.postedComments.some(c => c.number === 20 && /已合并/.test(c.body)), 'milestone synced to PR #20')
    assert.ok(mock.state.postedComments.some(c => c.number === 15 && /已合并/.test(c.body)), 'milestone synced to Issue #15')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('untrusted stranger Issue never writes labels or comments; ledger Issue never receives muse label', async () => {
  const repo = 'fan56/dsh-superagent'
  const mock = createMockGitHub({
    issues: [
      { number: 30, title: 'Stranger issue', body: 'hi', state: 'open', labels: [{ name: 'muse' }], user: { login: 'stranger', type: 'User' }, html_url: 'http://mock/issues/30', created_at: new Date().toISOString() },
    ],
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base,
    githubRepos: [repo],
    settings: {
      githubRequireLabelOrMention: false,
      githubIssueLabels: 'superagent',
      githubTrustedLabels: 'muse',
      githubUsername: 'fan56',
    },
  })
  try {
    await dispatchRpc(runtime, 'github/poll', { repo })
    await runtime.flushOutbox()
    const t = runtime.store.data.tickets.find(x => x.origin.thread?.number === 30)
    assert.ok(t)
    assert.equal(t.writeAccess, false)
    assert.equal(mock.state.addedLabels.length, 0, 'stranger Ticket must never modify labels')
    assert.equal(mock.state.postedComments.length, 0, 'stranger Ticket must never post public comments')

    // Ledger Issue created for a chat Ticket carries only `superagent`, never `muse`.
    const chat = makeTicket({ id: 'T-99', title: 'chat ledger', repos: [repo], writeAccess: true, origin: { requestId: 'r99', provider: 'chat' } })
    runtime.store.upsertTicket(chat)
    runtime.ticketSync.queueCreateRemoteIssue('T-99', { explicit: true })
    await runtime.flushOutbox()
    assert.equal(mock.state.createdIssues.length, 1)
    assert.deepEqual(mock.state.createdIssues[0].labels, ['superagent'])
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})
