// Independent T-20 acceptance: inquiry Ticket, direct replies, write unlock, chat/remote origins.
import test from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { dispatchRpc } from '../lib/index.js'
import {
  createFakeHost, createMockGitHub, listen, close, bootRuntime, waitFor, tick,
} from './independent-t20-helpers.mjs'

test('inquiry Ticket read-only, Ticket direct reply zero Router, write unlock keeps same Ticket/Worker, remote Issue origin reuses issue, chat origin creates none', async () => {
  const mock = createMockGitHub({})
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: ['fan56/dsh-superagent'] })
  try {
    const card = await runtime.submitRequest({ text: '帮我调研一下 CI 为什么慢', targetRepos: ['fan56/dsh-superagent'] })
    const res = await runtime.createTicketFromRequestCard({
      requestId: card.id, title: 'CI 调研', repos: ['fan56/dsh-superagent'], kindHint: 'inquiry', mandate: '只读调研并汇报',
    })
    assert.equal(res.ok, true)
    const t = runtime.store.getTicket(res.ticketId)
    assert.equal(t.writeAccess, false, 'inquiry kindHint starts read-only')
    assert.equal(t.origin.provider, 'chat')
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === t.id), 2000, 'inquiry worker started')
    const sess = runtime.store.data.sessions.find(s => s.ticketId === t.id)
    const workerPrompt = host.prompts.find(p => p.id === sess.id && /Write access: READ-ONLY/.test(p.text))
    assert.ok(workerPrompt, 'Worker mandate carries explicit READ-ONLY constraint')
    assert.match(workerPrompt.text, /dsh-superagent:ticket=/, 'mandate carries ticket marker')
    assert.equal(host.llmCalls.stream, 0, 'no sync LLM in intake/worker start')

    // Worker delivers inquiry report -> idle/open, no PR, no remote Issue/comment.
    await runtime.reportTicketProgress({ ticketId: t.id, sessionId: sess.id, state: 'waiting', summary: '调研报告：CI 慢在依赖安装' })
    const tAfter = runtime.store.getTicket(t.id)
    assert.equal(tAfter.status, 'open')
    assert.equal(tAfter.lastReport?.state, 'waiting')
    assert.equal(tAfter.ownPrs.length, 0)
    assert.equal(tAfter.remoteIssue, undefined)
    assert.equal(mock.state.createdIssues.length, 0)
    assert.equal(mock.state.postedComments.length, 0)
    await tick(30)

    // Direct reply in Ticket: ticket/reply, zero Router, same Worker.
    const routerBefore = host.created.filter(c => c.agentPreset?.includes('router')).length
    const promptBefore = host.prompts.filter(p => p.id === sess.id).length
    const reply = await dispatchRpc(runtime, 'ticket/reply', { ticketId: t.id, text: '再补充一下原因分析' })
    assert.equal(reply.ok, true)
    assert.equal(host.created.filter(c => c.agentPreset?.includes('router')).length, routerBefore, 'Ticket reply bypasses Router')
    assert.equal(host.prompts.filter(p => p.id === sess.id).length, promptBefore + 1)
    assert.equal(runtime.store.data.tickets.length, 1, 'direct reply never creates a new Ticket')
    assert.equal(runtime.store.getTicket(t.id).writeAccess, false)

    // Explicit authorization to implement unlocks write on same Ticket and same Worker context.
    const authReply = await dispatchRpc(runtime, 'ticket/reply', { ticketId: t.id, text: '那就按你说的改吧' })
    assert.equal(authReply.ok, true)
    assert.equal(runtime.store.getTicket(t.id).writeAccess, true, 'explicit user authorization unlocks writeAccess')
    assert.ok((runtime.store.getTicket(t.id).writeAccessHistory ?? []).length >= 1)
    assert.equal(runtime.store.data.tickets.length, 1, 'Ticket ID unchanged')
    assert.equal(runtime.store.data.sessions.filter(s => s.ticketId === t.id).length, 1, 'same Worker session reused')
    assert.equal(runtime.store.data.sessions.find(s => s.ticketId === t.id).id, sess.id)
    assert.equal(host.prompts.filter(p => p.id === sess.id).length, promptBefore + 2)
    assert.equal(mock.state.createdIssues.length, 0)

    // Remote Issue #20: no duplicate remote Issue; origin points to #20; status card replies to #20.
    mock.state.issues.push({
      number: 20, title: 'Remote origin issue', body: 'fix remote thing', state: 'open', labels: [{ name: 'superagent' }],
      user: { login: 'fan56', type: 'User' }, html_url: 'http://mock/issues/20', created_at: new Date().toISOString(),
    })
    await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/dsh-superagent' })
    const remoteTicket = runtime.store.data.tickets.find(tk => tk.origin.thread?.number === 20)
    assert.ok(remoteTicket, 'remote issue creates Ticket')
    assert.equal(remoteTicket.origin.thread.kind, 'issue')
    assert.equal(remoteTicket.origin.thread.repo, 'fan56/dsh-superagent')
    assert.equal(mock.state.createdIssues.length, 0, 'never creates a duplicate remote Issue')
    await waitFor(() => runtime.store.data.sessions.some(s => s.ticketId === remoteTicket.id), 2000, 'remote worker')
    const remoteSess = runtime.store.data.sessions.find(s => s.ticketId === remoteTicket.id)
    await runtime.reportTicketProgress({ ticketId: remoteTicket.id, sessionId: remoteSess.id, state: 'ready', summary: '交付：请决定是否合并' })
    await runtime.flushOutbox()
    await waitFor(() => mock.state.postedComments.some(c => c.number === 20 && /status-card/.test(c.body)), 2000, 'status card on origin issue #20')
    assert.equal(mock.state.postedComments.every(c => c.number === 20), true, 'reply channel is origin Issue #20')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})
