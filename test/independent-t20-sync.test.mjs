// Independent T-20 acceptance: remote decision sync, muse end-to-end, GitLab symmetry.
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'
import {
  createFakeHost, createMockGitHub, createMockGitLab, listen, close, bootRuntime, waitFor, makeTicket, tick,
} from './independent-t20-helpers.mjs'

test('GitHub muse end-to-end: status card upsert PATCH, ask comment, human_only answer, mergeAuthorization, consume idempotency, echo ignored', async () => {
  const hostName = 'fan56/dsh-superagent'
  const mock = createMockGitHub({
    issues: [{ number: 31, title: 'muse task', body: '请实现 X 并告诉我方案', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'muse', type: 'Bot' }, html_url: 'http://mock/issues/31', created_at: new Date().toISOString() }],
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    githubBase: base, githubRepos: [hostName],
    settings: { questionPolicy: 'human_only', notifyGitHubComment: false, syncDecisionRequestsToRemote: true },
  })
  try {
    const trg = {
      kind: 'issue_created', repo: hostName, issueIid: 31, issueTitle: 'muse task', issueUrl: 'http://mock/issues/31',
      author: 'muse', authorRole: 'external', authorRoleLabel: 'whitelisted_bot', trustedHumanInstruction: true,
      allowedAccount: true, isPr: false, labels: ['superagent'], linkedIssueNumbers: [],
      body: '请实现 X 并告诉我方案', createdAt: new Date().toISOString(),
    }
    const intake = await runtime.intakeRemoteTrigger('github', trg)
    assert.equal(intake.intake, 'ticket')
    const ticket = runtime.store.getTicket(intake.ticketId)
    assert.equal(ticket.writeAccess, true)
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === ticket.id), 2000, 'worker started')
    const sess = runtime.store.data.sessions.find(s => s.ticketId === ticket.id)
    // ask_user -> mirror status card + ask comment even with notifyGitHubComment:false.
    const askProm = runtime.questions.enqueueAndWait({
      agent: { id: sess.id }, callId: 'ask-31',
      questions: [{ id: 'item-1', question: '选方案 A 还是 B？', options: [{ label: 'A', description: '方案A' }, { label: 'B', description: '方案B' }] }],
    })
    askProm.catch(() => {})
    await waitFor(() => mock.state.postedComments.filter(c => c.number === 31).length >= 2, 2000, 'status card + ask posted')
    const posted = mock.state.postedComments.filter(c => c.number === 31)
    const status = posted.find(c => c.body.includes('dsh-superagent:status-card'))
    const ask = posted.find(c => c.body.includes('dsh-superagent:ask='))
    assert.ok(status && ask, 'status card and ask comments created')
    assert.match(ask.body, /<!-- dsh-superagent:ask=[^\s]+ -->/)
    assert.match(ask.body, /<!-- dsh-superagent:msg=[^\s]+ -->/)
    assert.match(status.body, /<!-- dsh-superagent:msg=status-/)
    assert.match(ask.body, /背景|需要你决定|选项|如何回复|\*\*A\*\*/s)
    const q = runtime.store.data.questions.find(q => q.sessionId === sess.id)
    assert.ok(q, 'question persisted')
    await waitFor(() => Boolean(runtime.store.getTicket(ticket.id).remoteStatusCommentId), 2000, 'status comment id persisted')
    assert.ok(runtime.store.getTicket(ticket.id).remoteStatusCommentId, 'status comment id persisted')
    await waitFor(() => runtime.store.getTicket(ticket.id).remoteAskComments?.[q.id]?.commentId, 1000, 'ask comment id persisted')

    // muse replies with decision + merge/release authorization.
    const replyText = '选 A，测试过了就合并发版'
    mock.state.comments[31] ??= []
    mock.state.comments[31].push({ id: 314, body: replyText, user: { login: 'muse', type: 'Bot' }, created_at: new Date().toISOString() })
    runtime.store.markNoteSeen(`gh:${hostName}#31:issue`)
    const poll = await dispatchRpc(runtime, 'github/poll', { repo: hostName })
    assert.equal(poll.errors?.length ?? 0, 0)
    const answered = await askProm
    await runtime.flushOutbox()
    assert.ok(answered, 'ask_user resolved by whitelisted muse even under human_only')
    const t2 = runtime.store.getTicket(ticket.id)
    assert.equal(t2.status, 'open')
    assert.ok(t2.mergeAuthorization, 'mergeAuthorization persisted')
    assert.equal(t2.mergeAuthorization.grantedBy, 'muse')
    assert.equal(t2.mergeAuthorization.scope, 'merge_and_release')
    assert.match(t2.mergeAuthorization.quote, /选 A，测试过了就合并发版/)
    const workerPrompts = host.prompts.filter(p => p.id === sess.id)
    assert.ok(workerPrompts.length >= 1, 'worker received the trusted decision')
    await runtime.flushOutbox()
    // ask comment updated in place with ✅ banner and status card refreshed via PATCH (not new comments).
    await waitFor(() => mock.state.updatedComments.some(u => u.id === ask.id && /✅ 已收到/.test(u.body ?? '') && u.body.includes(replyText)), 2000, 'ask comment consumed banner')
    const askBannerBody = mock.state.updatedComments.filter(u => u.id === ask.id).map(u => u.body).at(-1) ?? ''
    await waitFor(() => mock.state.updatedComments.some(u => u.id === status.id), 2000, 'status card refreshed via PATCH')
    const postsAfter = mock.state.postedComments.filter(c => c.number === 31).length
    assert.equal(postsAfter, 2, 'no extra status card/ask comments created; both updated in place')
    assert.equal(mock.state.postedComments.filter(c => c.number === 31 && c.body.includes('dsh-superagent:status-card')).length, 1, 'status card upserted, not duplicated')

    // Repeated polling of the same comment must not re-consume/duplicate authorization or writes.
    const updatesBefore = mock.state.updatedComments.length
    const postsBefore = mock.state.postedComments.length
    const dup = await runtime.intakeRemoteTrigger('github', {
      ...trg, kind: 'issue_comment', noteId: 314, body: replyText, requestId: undefined,
    })
    assert.equal(dup.intake, 'duplicate', 'same commentId is strictly idempotent')
    await dispatchRpc(runtime, 'github/poll', { repo: hostName })
    await tick(50)
    assert.equal(mock.state.postedComments.length, postsBefore, 'no duplicate post on re-poll')
    assert.equal(mock.state.updatedComments.length, updatesBefore, 'no duplicate update on re-poll')
    assert.equal(runtime.store.getTicket(ticket.id).mergeAuthorization?.grantedAt, t2.mergeAuthorization.grantedAt)
    assert.equal(runtime.store.getTicket(ticket.id).consumedCommentIds.filter(x => x.endsWith(':314')).length, 1)

    // Status card comment itself is ignored as self-echo when polled.
    const reqsBefore = runtime.store.data.requests.length
    const seenBefore = [...runtime.store.data.requests].map(r => r.id)
    await dispatchRpc(runtime, 'github/poll', { repo: hostName })
    assert.equal(runtime.store.data.requests.length, reqsBefore, 'marked status/ask comments never create Requests')
    assert.deepEqual([...runtime.store.data.requests].map(r => r.id), seenBefore)
    assert.equal(mock.state.postedComments.length, postsBefore, 'self echo does not trigger outbound writes')
    assert.match(askBannerBody, /✅ 已收到 @muse 的决定/, 'consumed ask banner must attribute the decision to muse, not dashboard')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('chat-sourced Ticket with no remote Issue writes zero remote comments across ask/ready', async () => {
  const mock = createMockGitHub({})
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: ['fan56/dsh-superagent'] })
  try {
    runtime.store.upsertTicket(makeTicket({ id: 'T-40', title: 'local chat work', repos: ['fan56/dsh-superagent'], writeAccess: true, origin: { requestId: 'req40', provider: 'chat' } }))
    runtime.store.upsertSession({
      id: 'sess_T-40', ticketKey: 'T-40', ticketId: 'T-40', workspaceId: 'ws_ind', title: 'w', state: 'idle',
      turns: 0, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false, orchestratorEnabled: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.addRequest({ id: 'req40', text: 'local chat work', mode: 'fast', state: 'in_progress', createdAt: 1, updatedAt: 1, dispatchIds: [] })
    runtime.questions.enqueueAndWait({ agent: { id: 'sess_T-40' }, callId: 'c40', questions: [{ id: 'q40', question: '选哪个？', options: [{ label: 'A' }] }] }).catch(() => {})
    await tick(50)
    await runtime.reportTicketProgress({ ticketId: 'T-40', sessionId: 'sess_T-40', state: 'ready', summary: 'done' })
    await runtime.flushOutbox()
    await tick(30)
    assert.equal(mock.state.postedComments.length, 0, 'no remote comment for chat Ticket without remoteIssue')
    assert.equal(mock.state.requests.filter(r => r.method !== 'GET').length, 0, 'no remote writes at all')
    assert.equal(runtime.store.data.outbox.filter(o => o.ticketId === 'T-40' && /status-card|ask=/.test(o.text)).length, 0)
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('GitLab symmetry: notes status card/ask, muse reply answered, note updated in place, authorization persisted', async () => {
  const repo = 'org/repo'
  const mock = createMockGitLab({
    issues: [{ iid: 41, title: 'gl muse task', description: '实现 Y', state: 'opened', labels: ['superagent'], web_url: 'http://mock/gl/41', author: { username: 'muse' } }],
    notes: { 41: [] },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    gitlabBase: base, gitlabRepos: [repo],
    settings: { questionPolicy: 'human_only', notifyGitlabComment: false, syncDecisionRequestsToRemote: true },
  })
  try {
    const intake = await runtime.intakeRemoteTrigger('gitlab', {
      kind: 'issue_created', repo, issueIid: 41, issueTitle: 'gl muse task', issueUrl: 'http://mock/gl/41',
      author: 'muse', labels: ['superagent'], authorRoleLabel: 'whitelisted_bot', trustedHumanInstruction: true,
      allowedAccount: true, body: '实现 Y', createdAt: new Date().toISOString(),
    })
    assert.equal(intake.intake, 'ticket')
    const ticket = runtime.store.getTicket(intake.ticketId)
    assert.equal(ticket.writeAccess, true)
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === ticket.id), 2000, 'gitlab worker')
    const sess = runtime.store.data.sessions.find(s => s.ticketId === ticket.id)
    const askProm = runtime.questions.enqueueAndWait({
      agent: { id: sess.id }, callId: 'gl-ask', questions: [{ id: 'gl-item', question: '选 A 还是 B？', options: [{ label: 'A' }, { label: 'B' }] }],
    })
    askProm.catch(() => {})
    await waitFor(() => mock.state.postedNotes.filter(n => n.iid === 41).length >= 2, 2000, 'gitlab notes created')
    const notes = mock.state.postedNotes.filter(n => n.iid === 41)
    const status = notes.find(n => n.body.includes('dsh-superagent:status-card'))
    const ask = notes.find(n => n.body.includes('dsh-superagent:ask='))
    assert.ok(status && ask, 'GitLab status card + ask note created')
    assert.match(ask.body, /<!-- dsh-superagent:msg=/)
    const q = runtime.store.data.questions.find(q => q.sessionId === sess.id)
    await waitFor(() => runtime.store.getTicket(ticket.id).remoteAskComments?.[q.id]?.commentId, 1000, 'gitlab ask note id saved')

    const replyText = '选 A，测试过了就合并发版'
    mock.state.notes[41].push({ id: 6001, body: replyText, system: false, author: { username: 'muse' }, created_at: new Date().toISOString() })
    runtime.store.markNoteSeen(`gl:${repo}#41:issue`)
    const poll = await dispatchRpc(runtime, 'gitlab/poll', { repo })
    assert.equal(poll.errors?.length ?? 0, 0, JSON.stringify(poll))
    await askProm
    const t2 = runtime.store.getTicket(ticket.id)
    assert.ok(t2.mergeAuthorization, 'GitLab muse reply persists mergeAuthorization')
    assert.equal(t2.mergeAuthorization.grantedBy, 'muse')
    assert.equal(t2.mergeAuthorization.scope, 'merge_and_release')
    await runtime.flushOutbox()
    await waitFor(() => mock.state.updatedNotes.some(u => u.iid === 41 && u.id === ask.id && /✅ 已收到/.test(u.body ?? '')), 2000, 'gitlab ask note updated in place')
    const glAskBanner = mock.state.updatedNotes.filter(u => u.iid === 41 && u.id === ask.id).map(u => u.body).at(-1) ?? ''
    await waitFor(() => mock.state.updatedNotes.some(u => u.iid === 41 && u.id === status.id), 2000, 'gitlab status card updated in place')
    assert.equal(mock.state.postedNotes.filter(n => n.iid === 41).length, 2, 'GitLab also upserts without duplicate notes')
    // idempotent duplicate note trigger
    const dup = await runtime.intakeRemoteTrigger('gitlab', {
      kind: 'issue_comment', repo, issueIid: 41, issueTitle: 'gl muse task', issueUrl: 'http://mock/gl/41',
      author: 'muse', labels: ['superagent'], authorRoleLabel: 'whitelisted_bot', trustedHumanInstruction: true,
      allowedAccount: true, noteId: 6001, body: replyText, createdAt: new Date().toISOString(),
    })
    assert.equal(dup.intake, 'duplicate')
    assert.match(glAskBanner, /✅ 已收到 @muse 的决定/, 'GitLab consumed ask banner must attribute the decision to muse')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})
