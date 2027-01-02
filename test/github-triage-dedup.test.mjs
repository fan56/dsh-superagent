import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  SuperAgentRuntime,
  dispatchRpc,
  formatTrackLabel,
  formatIssueLabel,
  parseTrackIdFromLabels,
  parseLinkedIssuesFromLabels,
  parseLinkedIssuesFromText,
  parseTrackIdFromText,
  parseTicketKeyFromText,
  isSuperAgentManagedPr,
  extractRemoteIssuePrRefs,
  rankSessionCandidates,
  pollGitHubRepo,
} from '../lib/index.js'
import { BOT_MARKER } from '../lib/gitlab.js'

function createFakeHost() {
  const agents = new Map()
  const prompts = new Map()
  const listeners = new Map()
  let seq = 0
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      const record = (kind, msg) => {
        const list = prompts.get(id) ?? []
        list.push({ kind, text: typeof msg === 'string' ? msg : JSON.stringify(msg) })
        prompts.set(id, list)
      }
      agents.set(id, {
        id,
        steer: async (msg) => { record('steer', msg) },
        followup: async (msg) => { record('followup', msg) },
        session: { readEvents: async () => [] },
      })
    }
    return agents.get(id)
  }
  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) fn(...args)
  }
  const controller = {
    create: async ({ agentPreset }) => {
      const id = `sess_${agentPreset}_${++seq}`
      ensureAgent(id)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async () => ({}),
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    cancel: () => {},
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return { create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }) }
      return undefined
    },
    on: (event, fn) => {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event) ?? []
        listeners.set(event, cur.filter(x => x !== fn))
      }
    },
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, agents, prompts, emit }
}

function makeGitHubMock(initial) {
  const state = {
    issues: [...(initial.issues ?? [])],
    pulls: { ...(initial.pulls ?? {}) },
    commentsByNumber: { ...(initial.commentsByNumber ?? {}) },
    createdLabels: [],
    addedLabels: [],
    postedComments: [],
  }
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8')
      const url = new URL(req.url, 'http://127.0.0.1')
      res.setHeader('content-type', 'application/json')

      if (url.pathname === '/api/v3/user') {
        res.end(JSON.stringify({ login: 'fan56', name: 'Owner' }))
        return
      }
      const listMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
      if (listMatch && req.method === 'GET') {
        res.end(JSON.stringify(state.issues))
        return
      }
      const pullMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/pulls\/(\d+)$/.exec(url.pathname)
      if (pullMatch && req.method === 'GET') {
        const num = Number(pullMatch[2])
        const p = state.pulls[num]
        if (!p) {
          res.statusCode = 404
          res.end(JSON.stringify({ message: 'not found' }))
          return
        }
        res.end(JSON.stringify({
          number: num,
          title: p.title ?? `PR #${num}`,
          state: p.state ?? 'open',
          draft: Boolean(p.draft),
          merged_at: p.merged_at ?? null,
          html_url: `http://local/pull/${num}`,
          head: { ref: p.headBranch ?? 'main' },
          body: p.body ?? '',
          labels: (p.labels ?? []).map(n => ({ name: n })),
          user: { login: p.author ?? 'fan56', type: 'User' },
        }))
        return
      }
      const commentsMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/comments$/.exec(url.pathname)
      if (commentsMatch && req.method === 'GET') {
        const num = Number(commentsMatch[2])
        res.end(JSON.stringify(state.commentsByNumber[num] ?? []))
        return
      }
      if (commentsMatch && req.method === 'POST') {
        const num = Number(commentsMatch[2])
        const parsed = JSON.parse(rawBody || '{}')
        state.postedComments.push({ number: num, body: parsed.body })
        res.end(JSON.stringify({ id: 900 + state.postedComments.length, body: parsed.body }))
        return
      }
      const createLabelMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/labels$/.exec(url.pathname)
      if (createLabelMatch && req.method === 'POST') {
        const parsed = JSON.parse(rawBody || '{}')
        if (state.createdLabels.some(l => l.name.toLowerCase() === String(parsed.name).toLowerCase())) {
          res.statusCode = 422
          res.end(JSON.stringify({ message: 'Validation Failed', errors: [{ code: 'already_exists' }] }))
          return
        }
        state.createdLabels.push(parsed)
        res.end(JSON.stringify(parsed))
        return
      }
      const addLabelsMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues\/(\d+)\/labels$/.exec(url.pathname)
      if (addLabelsMatch && req.method === 'POST') {
        const num = Number(addLabelsMatch[2])
        const parsed = JSON.parse(rawBody || '{}')
        state.addedLabels.push({ number: num, labels: parsed.labels ?? [] })
        res.end(JSON.stringify((parsed.labels ?? []).map(n => ({ name: n }))))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: `unhandled ${req.method} ${url.pathname}` }))
    })
  })
  return { server, state }
}

test('pure label/linkage parsers and SuperAgent PR detector', () => {
  assert.equal(formatTrackLabel('trk-12'), 'track:TRK-12')
  assert.equal(formatIssueLabel(42), 'issue:#42')
  assert.equal(parseTrackIdFromLabels(['bug', 'track:TRK-7']), 'TRK-7')
  assert.equal(parseTrackIdFromLabels(['bug']), undefined)
  assert.deepEqual(parseLinkedIssuesFromLabels(['issue:#12', 'issue:34', 'issue:#12', 'superagent']), [12, 34])
  assert.deepEqual(
    parseLinkedIssuesFromText('Closes #15, fixes #16, refs: #17, https://github.com/fan56/repo/issues/18 and fan56/repo#19'),
    [15, 16, 17, 18, 19],
  )
  assert.equal(parseTrackIdFromText('SuperAgent-Track: trk-21'), 'TRK-21')
  assert.equal(parseTicketKeyFromText('sa/t-9-fix-login-ab12'), 'T-9')
  assert.equal(parseTicketKeyFromText('Working on T-14'), 'T-14')

  assert.equal(isSuperAgentManagedPr({ body: `Fix\n${BOT_MARKER}` }), true)
  assert.equal(isSuperAgentManagedPr({ body: '<!-- dsh-superagent:ticket=T-20 -->' }), true)
  // Legacy plain-text track lines and labels are NOT ownership proof anymore.
  assert.equal(isSuperAgentManagedPr({ body: 'SuperAgent-Track: TRK-3' }), false)
  assert.equal(isSuperAgentManagedPr({ labels: ['superagent'] }), false)
  assert.equal(isSuperAgentManagedPr({ labels: ['track:TRK-8'] }), false)
  assert.equal(isSuperAgentManagedPr({ headBranch: 'sa/t-12-something-1a2b' }), true)
  assert.equal(isSuperAgentManagedPr({ labels: ['bug', 'custom-sa'], prLabel: 'custom-sa' }), false)
  assert.equal(isSuperAgentManagedPr({ body: 'Manual PR', labels: ['bug'], headBranch: 'feat/human' }), false)

  const refs = extractRemoteIssuePrRefs('Check PR #12 and https://github.com/fan56/demo/issues/34 color: #123456 T-9 TRK-4')
  assert.deepEqual(refs.prNumbers, [12])
  assert.deepEqual(refs.issueNumbers, [34])
  assert.deepEqual(refs.repos, ['fan56/demo'])

  const now = Date.now()
  const sessions = [
    {
      id: 's1', ticketKey: 'T-1', workspaceId: 'w1', trackId: 'TRK-1', title: 'Login fix',
      state: 'idle', turns: 1, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0,
      holdsSlot: false, orchestratorEnabled: false, createdAt: now, updatedAt: now,
      issue: { repo: 'fan56/demo', iid: 34, title: 'Login bug', url: 'https://github.com/fan56/demo/issues/34', provider: 'github' },
      artifactUrls: ['https://github.com/fan56/demo/pull/12'],
    },
    {
      id: 's2', ticketKey: 'T-2', workspaceId: 'w1', trackId: 'TRK-2', title: 'Unrelated',
      state: 'idle', turns: 1, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0,
      holdsSlot: false, orchestratorEnabled: false, createdAt: now, updatedAt: now,
    },
  ]
  const tracks = [
    {
      id: 'TRK-1', title: 'Login', requirement: '', mode: 'single', trackDir: '/tmp/t1', trackFile: '/tmp/t1/TRACK.md',
      repos: ['fan56/demo'], sessionIds: ['s1'], state: 'active', createdAt: now, updatedAt: now,
      issues: [{ repo: 'fan56/demo', iid: 34, title: 'Login bug', url: 'https://github.com/fan56/demo/issues/34', provider: 'github' }],
      linkedPrs: [{ provider: 'github', repo: 'fan56/demo', number: 12, url: 'https://github.com/fan56/demo/pull/12', managedBySuperAgent: true }],
    },
  ]
  const rankedByPr = rankSessionCandidates('Update PR #12', sessions, now, tracks)
  assert.equal(rankedByPr[0].session.id, 's1')
  assert.ok(rankedByPr[0].reasons.includes('pr:#12'))
  const rankedByIssue = rankSessionCandidates('See issue #34', sessions, now, tracks)
  assert.equal(rankedByIssue[0].session.id, 's1')
  assert.ok(rankedByIssue[0].reasons.includes('issue:#34'))
})

test('pollGitHubRepo classifies external/self issues, PRs, SuperAgent-managed PRs, and comment filtering', async () => {
  const mock = makeGitHubMock({
    issues: [
      { number: 1, title: 'External bug', body: 'Broken on mac', state: 'open', labels: [], user: { login: 'stranger', type: 'User' }, html_url: 'http://local/issues/1' },
      { number: 2, title: 'Owner bug', body: 'Need fix', state: 'open', labels: [], user: { login: 'fan56', type: 'User' }, html_url: 'http://local/issues/2' },
      { number: 3, title: 'Owner manual PR', body: 'Fixes #2', state: 'open', labels: [], user: { login: 'fan56', type: 'User' }, html_url: 'http://local/pull/3', pull_request: {} },
      { number: 4, title: 'SA PR', body: 'Fixes #2\nSuperAgent-Track: TRK-9', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' }, html_url: 'http://local/pull/4', pull_request: {} },
      { number: 5, title: 'Bot PR', body: 'bump dep', state: 'open', labels: [], user: { login: 'dependabot[bot]', type: 'Bot' }, html_url: 'http://local/pull/5', pull_request: {} },
    ],
    pulls: {
      3: { headBranch: 'feat/manual-fix', body: 'Fixes #2' },
      4: { headBranch: 'sa/t-9-fix-2-abcd', body: 'Fixes #2\nSuperAgent-Track: TRK-9', labels: ['superagent'] },
      5: { headBranch: 'dependabot/npm', body: 'bump dep' },
    },
    commentsByNumber: {
      1: [
        { id: 101, body: 'random chatter', user: { login: 'stranger', type: 'User' } },
        { id: 102, body: 'ping @fan56 please check', user: { login: 'stranger', type: 'User' } },
      ],
    },
  })
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  try {
    const res = await pollGitHubRepo(
      { host: `http://127.0.0.1:${port}`, token: 'tok' },
      { repo: 'fan56/demo', localPath: '', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: [] },
      { watchIssueCreate: true, watchIssueComment: true, watchPrCreate: true, requireLabelOrMention: true, globalLabels: 'superagent', prLabel: 'superagent', username: 'fan56', autoIntakeNewItems: true },
      () => false,
    )
    assert.equal(res.linkedPrs.length, 1)
    assert.equal(res.linkedPrs[0].issueIid, 4)
    // track:* labels never populate routing hints anymore (branch anchor still gives T-9).
    assert.equal(res.linkedPrs[0].trackIdHint, undefined)
    assert.equal(res.linkedPrs[0].ticketKeyHint, 'T-9')
    assert.deepEqual(res.linkedPrs[0].linkedIssueNumbers, [2])

    assert.equal(res.accepted.filter(t => t.kind === 'issue_created').length, 2)
    assert.equal(res.accepted.find(t => t.issueIid === 1)?.authorRole, 'external')
    assert.equal(res.accepted.find(t => t.issueIid === 2)?.authorRole, 'self')
    assert.equal(res.accepted.find(t => t.issueIid === 3)?.kind, 'pr_created')
    assert.equal(res.accepted.find(t => t.issueIid === 3)?.authorRole, 'self')
    assert.deepEqual(res.accepted.find(t => t.issueIid === 3)?.linkedIssueNumbers, [2])
    assert.equal(res.accepted.filter(t => t.kind === 'issue_comment').length, 1)
    assert.equal(res.accepted.find(t => t.kind === 'issue_comment')?.noteId, 102)
    // Bot-authored new PRs and unmentioned comments are filtered; unmentioned mention filters stay.
    assert.ok(res.filtered.some(f => f.title.includes('#5')))
    assert.ok(res.filtered.some(f => f.title.includes('#101')))
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
  }
})

test('runtime remote intake deterministically creates Tickets, applies trust writes, no labels, and is idempotent', async () => {
  const mock = makeGitHubMock({
    issues: [
      { number: 10, title: 'External crash report', body: 'App crashes on startup', state: 'open', labels: [], user: { login: 'alice', type: 'User' }, html_url: 'http://local/issues/10' },
      { number: 20, title: 'Self bug fix', body: 'Fix timeout', state: 'open', labels: [], user: { login: 'fan56', type: 'User' }, html_url: 'http://local/issues/20' },
      { number: 30, title: 'Self manual PR', body: 'Tweaks retry logic', state: 'open', labels: [], user: { login: 'fan56', type: 'User' }, html_url: 'http://local/pull/30', pull_request: {} },
    ],
    pulls: {
      30: { headBranch: 'feat/retry', body: 'Tweaks retry logic' },
    },
  })
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-triage-rt-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 8 })
    runtime.start()
    await dispatchRpc(runtime, 'github/token/set', { token: 'tok' })
    await dispatchRpc(runtime, 'config/update', {
      githubEnabled: true,
      githubHost: `http://127.0.0.1:${port}`,
      githubUsername: 'fan56',
      githubPrLabel: 'superagent',
      githubWatchIssueCreate: true,
      githubWatchPrCreate: true,
      githubWatchIssueComment: true,
      githubRequireLabelOrMention: false,
      notifyGitHubComment: true,
    })
    await dispatchRpc(runtime, 'github/repo/upsert', { repo: 'fan56/demo', localPath: dir, branch: 'main' })

    const poll = await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/demo' })
    assert.equal(poll.result.pulled, 3)
    assert.equal(runtime.store.data.tickets.length, 3)
    const extTicket = runtime.store.data.tickets.find(t => t.origin.thread?.number === 10)
    const selfTicket = runtime.store.data.tickets.find(t => t.origin.thread?.number === 20)
    const prTicket = runtime.store.data.tickets.find(t => t.origin.thread?.number === 30)
    assert.ok(extTicket && selfTicket && prTicket)
    // Trust matrix: stranger is read-only; owner is trusted; the PR origin is tracked as kind=pr.
    assert.equal(extTicket.writeAccess, false)
    assert.equal(selfTicket.writeAccess, true)
    assert.equal(prTicket.writeAccess, true)
    assert.equal(extTicket.origin.thread.kind, 'issue')
    assert.equal(prTicket.origin.thread.kind, 'pr')
    assert.equal(extTicket.kindHint, 'inquiry')
    assert.equal(selfTicket.kindHint, 'execution')
    assert.ok(extTicket.threads.some(th => th.ref.number === 10 && th.mode === 'own'))
    // Requests are deterministic and idempotent; no legacy relationship labels or public comments are written.
    assert.equal(runtime.store.data.requests.filter(r => r.sourceTrigger?.number === 10).length, 1)
    assert.equal(runtime.store.data.requests.filter(r => r.sourceTrigger?.number === 20).length, 1)
    assert.equal(runtime.store.data.requests.filter(r => r.sourceTrigger?.number === 30).length, 1)
    // Wait for the 3 dispatched Workers to be created (dispatch is async, never inside intake).
    const waitDeadline = Date.now() + 2000
    while (runtime.store.data.tickets.some(t => t.assignments.length === 0) && Date.now() < waitDeadline) {
      await new Promise(r => setTimeout(r, 10))
    }
    await runtime.flushOutbox()
    assert.equal(mock.state.addedLabels.some(l => l.labels.some(x => /^(track:|issue:#)/i.test(x))), false, 'never writes track:* / issue:#* labels')
    assert.equal(mock.state.addedLabels.some(l => l.number === 10), false, 'stranger #10 never gets labels')
    assert.ok(mock.state.addedLabels.some(l => l.number === 20 && l.labels.every(x => x === 'superagent')), 'self #20 stamped with static superagent label')
    assert.equal(mock.state.postedComments.some(c => c.number === 10), false, 'strangers get no public comments')
    // Remote queue: three started (max 5 default), each linked to a Worker session assignment.
    assert.equal(runtime.store.data.remoteQueue.running.length, 3)
    const workerSessions = runtime.store.data.sessions.filter(s => s.ticketId)
    assert.equal(workerSessions.length, 3)
    for (const ticket of runtime.store.data.tickets) {
      assert.equal(ticket.assignments.length, 1)
    }
    // Re-polling the same events produces no duplicate ticket/request.
    const poll2 = await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/demo' })
    assert.equal(poll2.result.pulled, 0)
    assert.equal(runtime.store.data.tickets.length, 3)
    assert.equal(runtime.store.data.requests.length, 3)
    runtime.stop()
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
