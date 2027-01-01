import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  DEFAULT_SETTINGS,
  SuperAgentStore,
  deriveTicketStage,
  deterministicRequestId,
  evaluateTrust,
  normalizeAccountList,
  parseTicketAnchorFromBranch,
  parseTicketIdFromBody,
  ticketMarker,
} from '../lib/index.js'

test('ticket markers and branch anchors are strict and deterministic', () => {
  assert.equal(parseTicketIdFromBody('body\n<!-- dsh-superagent:ticket=T-20 -->'), 'T-20')
  assert.equal(parseTicketIdFromBody('<!-- dsh-superagent:ticket=t-7 -->'), 'T-7')
  assert.equal(parseTicketIdFromBody('<!-- dsh-superagent:ticket=T-7 extra -->'), undefined)
  assert.equal(parseTicketIdFromBody('SuperAgent-Track: TRK-26'), undefined)
  assert.equal(parseTicketIdFromBody('T-20 is mentioned in prose'), undefined)
  assert.equal(parseTicketIdFromBody(ticketMarker('T-20')), 'T-20')

  assert.equal(parseTicketAnchorFromBranch('sa/t-20-update-ci'), 'T-20')
  assert.equal(parseTicketAnchorFromBranch('sa/T-9'), 'T-9')
  assert.equal(parseTicketAnchorFromBranch('sa/t-2b'), undefined)
  assert.equal(parseTicketAnchorFromBranch('feature/t-20'), undefined)
  assert.equal(parseTicketAnchorFromBranch('sa/t-99-nested/more'), 'T-99')

  assert.equal(deterministicRequestId({ provider: 'github', kind: 'issue', host: 'https://github.com', repo: 'fan56/x', number: 12 }), 'gh:issue:github.com:fan56/x#12')
  assert.equal(deterministicRequestId({ provider: 'github', kind: 'pr', host: 'https://github.com/', repo: 'fan56/x', number: 13 }), 'gh:pr:github.com:fan56/x#13')
  assert.equal(deterministicRequestId({ provider: 'github', kind: 'comment', host: 'https://github.com', commentId: 42 }), 'gh:comment:github.com:42')
  assert.equal(deterministicRequestId({ provider: 'gitlab', kind: 'issue', host: 'https://gitlab.example', repo: 'g/p', number: 3 }), 'gl:issue:gitlab.example:g/p#3')
  assert.equal(deterministicRequestId({ provider: 'gitlab', kind: 'comment', host: 'https://gitlab.example', commentId: 9 }), 'gl:comment:gitlab.example:9')
})

test('two-condition whitelist trust matrix separates trust, write access and public replies', () => {
  assert.deepEqual(normalizeAccountList([' @Muse ', 'fan56', 'muse']), ['muse', 'fan56'])
  assert.deepEqual(normalizeAccountList('@Muse, fan56 ,,'), ['muse', 'fan56'])
  const base = { selfLogin: 'fan56', allowedAccounts: ['muse'], allowedLabels: ['superagent'] }

  const museLabeled = evaluateTrust({ ...base, author: 'muse', labels: ['superagent'], threadSubscribed: false })
  assert.equal(museLabeled.allowedAccount, true)
  assert.equal(museLabeled.allowedLabelOrSubscribed, true)
  assert.equal(museLabeled.trustedHumanInstruction, true)
  assert.equal(museLabeled.canWrite, true)
  assert.equal(museLabeled.authorRole, 'whitelisted_bot')

  const museUnlabeled = evaluateTrust({ ...base, author: 'muse', labels: [], threadSubscribed: false })
  assert.equal(museUnlabeled.allowedAccount, true)
  assert.equal(museUnlabeled.allowedLabelOrSubscribed, false)
  assert.equal(museUnlabeled.trustedHumanInstruction, false)
  assert.equal(museUnlabeled.canWrite, false)

  const rando = evaluateTrust({ ...base, author: 'rando', labels: ['superagent'], threadSubscribed: true })
  assert.equal(rando.allowedAccount, false)
  assert.equal(rando.trustedHumanInstruction, false)
  assert.equal(rando.canWrite, false)
  assert.equal(rando.canCommentPublicly, false)
  assert.equal(rando.authorRole, 'untrusted')

  const self = evaluateTrust({ ...base, author: 'fan56', labels: [], threadSubscribed: true })
  assert.equal(self.authorRole, 'self_user')
  assert.equal(self.trustedHumanInstruction, true)
  assert.equal(self.canWrite, true)
  assert.equal(self.canCommentPublicly, true)

  const museInSubscribedThread = evaluateTrust({ ...base, author: 'muse', labels: [], threadSubscribed: true })
  assert.equal(museInSubscribedThread.trustedHumanInstruction, true)
  assert.equal(museInSubscribedThread.canWrite, true)

  const museElsewhere = evaluateTrust({ ...base, author: 'muse', labels: [], threadSubscribed: false })
  assert.equal(museElsewhere.trustedHumanInstruction, false)
})

test('derived ticket stage honors priority and waiting-for-person states', () => {
  const ticket = {
    id: 'T-1', title: 'x', requirement: 'x', repos: ['fan56/x'], writeAccess: false,
    origin: { requestId: 'req_1', provider: 'chat' }, threads: [], ownPrs: [], relatedRefs: [],
    assignments: [], status: 'open', createdAt: 1, updatedAt: 1,
  }
  assert.equal(deriveTicketStage({ ...ticket, lastReport: { state: 'ready', summary: 'done', at: 5 } }, { openQuestions: 1, running: true, queued: true }), 'ask_user')
  assert.equal(deriveTicketStage({ ...ticket, lastReport: { state: 'blocked', summary: 'stuck', at: 5 } }, { openQuestions: 0, running: false }), 'blocked-failed')
  assert.equal(deriveTicketStage({ ...ticket, lastReport: { state: 'failed', summary: 'bad', at: 5 } }, {}), 'blocked-failed')
  assert.equal(deriveTicketStage({ ...ticket, lastReport: { state: 'ready', summary: 'done', at: 5 } }, {}), 'review')
  assert.equal(deriveTicketStage({ ...ticket, queueReason: 'remote_quota', lastReport: { state: 'ready', summary: 'old', at: 2 } }, {}), 'queued')
  assert.equal(deriveTicketStage(ticket, { running: true }), 'working')
  assert.equal(deriveTicketStage({ ...ticket, lastReport: { state: 'waiting', summary: 'answer', at: 5 } }, {}), 'idle')
  assert.equal(deriveTicketStage({ ...ticket, status: 'ended', ended: { at: 9, by: 'user', outcome: 'stopped' } }, { openQuestions: 1, running: true }), 'idle')
})

test('store allocates T-n without colliding with existing session ticket keys or tickets', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-domain-'))
  try {
    const store = new SuperAgentStore(dir)
    store.data.sessions.push({ id: 's1', ticketKey: 'T-1', workspaceId: 'w', title: 'a', state: 'idle', orchestratorEnabled: false, turns: 0, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1 })
    store.data.sessions.push({ id: 's2', ticketKey: 'T-2', workspaceId: 'w', title: 'b', state: 'idle', orchestratorEnabled: false, turns: 0, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1 })
    store.data.nextTicketSeq = 1
    store.data.tickets.push({ id: 'T-3', title: 't', requirement: 't', repos: [], writeAccess: false, origin: { requestId: 'r3', provider: 'chat' }, threads: [], ownPrs: [], relatedRefs: [], assignments: [], status: 'open', createdAt: 1, updatedAt: 1 })
    assert.equal(store.allocateTicketId(), 'T-4')

    const first = store.createTicketForRequest({ requestId: 'req_same', title: 'first', requirement: 'req', repos: [] })
    assert.equal(first.ok, true)
    const ticket = store.getTicket(first.ticket.id)
    assert.ok(ticket)
    const second = store.createTicketForRequest({ requestId: 'req_same', title: 'second', requirement: 'req2', repos: [] })
    assert.equal(second.ok, true)
    assert.equal(second.created, false)
    assert.equal(second.ticket.id, ticket.id)
    assert.equal(store.data.tickets.filter(t => t.origin.requestId === 'req_same').length, 1)

    // findTicketByRef accepts T-n, legacy TRK-n, #T-n and never gives labels priority.
    ticket.legacyTrackIds = ['TRK-26']
    assert.equal(store.findTicketByRef({ ticketId: ticket.id.toLowerCase() }).id, ticket.id)
    assert.equal(store.findTicketByRef({ legacyTrackId: 'trk-26' }).id, ticket.id)
    assert.equal(store.findTicketByRef({ ticketId: `#${ticket.id}` }).id, ticket.id)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('settings expose the complete ticket-model defaults', () => {
  assert.equal(DEFAULT_SETTINGS.githubRequireLabelOrMention, false)
  assert.equal(DEFAULT_SETTINGS.gitlabRequireLabelOrMention, false)
  assert.equal(DEFAULT_SETTINGS.maxConcurrentRemoteTickets, 5)
  assert.equal(DEFAULT_SETTINGS.maxRemoteIntakeQueue, 50)
  assert.equal(DEFAULT_SETTINGS.maxRemoteTicketStartsPerHour, 30)
  assert.deepEqual(DEFAULT_SETTINGS.githubAllowedAccounts, ['muse'])
  assert.deepEqual(DEFAULT_SETTINGS.gitlabAllowedAccounts, ['muse'])
  assert.equal(DEFAULT_SETTINGS.githubIssueLabels, 'superagent')
  assert.equal(DEFAULT_SETTINGS.gitlabIssueLabels, 'superagent')
  assert.equal(DEFAULT_SETTINGS.githubPrLabel, 'superagent')
  assert.equal(DEFAULT_SETTINGS.routerContextAwareAttach, true)
  assert.equal(DEFAULT_SETTINGS.syncLocalTicketsToRemoteIssue, false)
  assert.equal(DEFAULT_SETTINGS.syncDecisionRequestsToRemote, true)
  assert.equal(DEFAULT_SETTINGS.autoCloseRemoteIssueOnComplete, false)
})
