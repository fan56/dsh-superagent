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
  assert.equal(isSuperAgentManagedPr({ body: 'SuperAgent-Track: TRK-3' }), true)
  assert.equal(isSuperAgentManagedPr({ labels: ['superagent'] }), true)
  assert.equal(isSuperAgentManagedPr({ labels: ['track:TRK-8'] }), true)
  assert.equal(isSuperAgentManagedPr({ headBranch: 'sa/t-12-something-1a2b' }), true)
  assert.equal(isSuperAgentManagedPr({ labels: ['bug', 'custom-sa'], prLabel: 'custom-sa' }), true)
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
    assert.equal(res.linkedPrs[0].trackIdHint, 'TRK-9')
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
    assert.ok(res.filtered.some(f => f.title.includes('#5')))
    assert.ok(res.filtered.some(f => f.title.includes('#101')))
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
  }
})

test('runtime two-track triage, lazy Track creation, PR labeling, self-linkage, and dedup', async () => {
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
      githubRequireLabelOrMention: true,
      notifyGitHubComment: true,
    })
    await dispatchRpc(runtime, 'github/repo/upsert', { repo: 'fan56/demo', localPath: dir, branch: 'main' })
    const ws = runtime.store.upsertWorkspace({
      id: 'ws_demo', name: 'demo', cwd: dir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 4, worktreeIsolation: false,
      createdAt: Date.now(), updatedAt: Date.now(),
    })

    // 1. Poll ingests 3 items; NO Track is eagerly created before Router dispatches!
    const poll1 = await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/demo' })
    assert.equal(poll1.result.pulled, 3)
    assert.equal(runtime.store.data.tracks.length, 0)

    const extReq = runtime.store.data.requests.find(r => r.sourceTrigger?.number === 10)
    const selfIssueReq = runtime.store.data.requests.find(r => r.sourceTrigger?.number === 20)
    const selfPrReq = runtime.store.data.requests.find(r => r.sourceTrigger?.number === 30)
    assert.equal(extReq.sourceTrigger.intakePolicy, 'external_triage')
    assert.equal(selfIssueReq.sourceTrigger.intakePolicy, 'self_fix')
    assert.equal(selfPrReq.sourceTrigger.intakePolicy, 'self_pr_review')

    // 2. Dispatch external issue -> read-only mandate, track:TRK-1 label, NO superagent label, NO GitHub auto-comment.
    const extDisp = await runtime.dispatchTask({
      requestId: extReq.id, workspaceId: ws.id, title: 'Analyze #10', mandate: 'Analyze crash', mode: 'new',
    })
    assert.equal(extDisp.ok, true)
    const extTrack = runtime.store.getTrack(runtime.store.getSession(extDisp.sessionId).trackId)
    assert.equal(extTrack.intakePolicy, 'external_triage')
    const extPrompt = host.prompts.get(extDisp.sessionId).map(p => p.text).join('\n')
    assert.match(extPrompt, /external_triage/)
    assert.match(extPrompt, /STRICTLY FORBIDDEN/)
    await new Promise(r => setTimeout(r, 30))
    const labelsOn10 = mock.state.addedLabels.filter(a => a.number === 10).flatMap(a => a.labels)
    assert.ok(labelsOn10.includes(formatTrackLabel(extTrack.id)))
    assert.equal(labelsOn10.includes('superagent'), false)
    const extSess = runtime.store.getSession(extDisp.sessionId)
    extSess.state = 'idle'
    extSess.lastSummary = 'Read-only report complete'
    await runtime.syncSessionTrackAndNotify(extSess)
    assert.equal(mock.state.postedComments.filter(c => c.number === 10).length, 0)

    // 3. Dispatch self issue -> self_fix mandate, detects SA PR #25 -> auto-labels superagent + track + issue:#20.
    const fixDisp = await runtime.dispatchTask({
      requestId: selfIssueReq.id, workspaceId: ws.id, title: 'Fix #20', mandate: 'Fix timeout', mode: 'new',
    })
    const fixSess = runtime.store.getSession(fixDisp.sessionId)
    const fixTrack = runtime.store.getTrack(fixSess.trackId)
    assert.equal(fixTrack.intakePolicy, 'self_fix')
    const fixPrompt = host.prompts.get(fixDisp.sessionId).map(p => p.text).join('\n')
    assert.match(fixPrompt, /self_fix/)
    assert.match(fixPrompt, /Closes #20/)
    assert.match(fixPrompt, /superagent/)
    host.emit('session/event', { id: fixDisp.sessionId }, {
      type: 'tool/result',
      data: { message: { content: [{ type: 'text', text: 'Opened http://local/pull/25' }] } },
    })
    // Also trigger sync via artifact ref with github.com host to exercise full PR detection.
    fixSess.artifactUrls = ['https://github.com/fan56/demo/pull/25']
    await runtime.syncSessionTrackAndNotify(fixSess)
    const labelsOn25 = mock.state.addedLabels.filter(a => a.number === 25).flatMap(a => a.labels)
    assert.ok(labelsOn25.includes('superagent'))
    assert.ok(labelsOn25.includes(formatTrackLabel(fixTrack.id)))
    assert.ok(labelsOn25.includes(formatIssueLabel(20)))
    assert.ok(runtime.store.hasSeenNote('gh:fan56/demo#25:pr'))

    // 4. Subsequent poll sees SA PR #26 referencing fixTrack -> linkedPrs reconciles onto fixTrack, ZERO new request/Track!
    mock.state.issues.push({
      number: 26, title: 'Follow-up SA PR', body: `Refs #20\nSuperAgent-Track: ${fixTrack.id}\n${BOT_MARKER}`,
      state: 'open', labels: [{ name: 'superagent' }], user: { login: 'fan56', type: 'User' },
      html_url: 'http://local/pull/26', pull_request: {},
    })
    mock.state.pulls[26] = { headBranch: `sa/${fixSess.ticketKey.toLowerCase()}-fix-20`, body: `Refs #20\nSuperAgent-Track: ${fixTrack.id}\n${BOT_MARKER}`, labels: ['superagent'] }
    const reqCountBefore = runtime.store.data.requests.length
    const trackCountBefore = runtime.store.data.tracks.length
    const poll2 = await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/demo' })
    assert.equal(poll2.result.pulled, 0)
    assert.equal(runtime.store.data.requests.length, reqCountBefore)
    assert.equal(runtime.store.data.tracks.length, trackCountBefore)
    assert.ok(runtime.store.getTrack(fixTrack.id).linkedPrs.some(p => p.number === 26 && p.managedBySuperAgent))

    // 5. Dispatch self manual PR #30 -> report identifies `Linked GitHub Issue: #35` -> links issue + labels PR & issue.
    const prDisp = await runtime.dispatchTask({
      requestId: selfPrReq.id, workspaceId: ws.id, title: 'Review PR #30', mandate: 'Review PR #30', mode: 'new',
    })
    const prSess = runtime.store.getSession(prDisp.sessionId)
    const prTrack = runtime.store.getTrack(prSess.trackId)
    const reportPath = path.join(dir, 'pr30-report.md')
    writeFileSync(reportPath, '# Review\n\nLinked GitHub Issue: #35\n\nLooks safe.\n', 'utf8')
    prSess.reportFile = reportPath
    prSess.state = 'idle'
    await runtime.syncSessionTrackAndNotify(prSess)
    assert.ok(runtime.store.getTrack(prTrack.id).issues.some(i => i.iid === 35))
    const labelsOn30 = mock.state.addedLabels.filter(a => a.number === 30).flatMap(a => a.labels)
    assert.ok(labelsOn30.includes(formatIssueLabel(35)))
    assert.ok(labelsOn30.includes(formatTrackLabel(prTrack.id)))
    assert.equal(mock.state.postedComments.filter(c => c.number === 30).length, 0)

    // 6. External PR #40 referencing #10 (which already has extTrack) -> deduplicates into extTrack, ZERO duplicate Track!
    mock.state.issues.push({
      number: 40, title: 'External fix for #10', body: 'Fixes #10',
      state: 'open', labels: [], user: { login: 'contributor', type: 'User' },
      html_url: 'http://local/pull/40', pull_request: {},
    })
    mock.state.pulls[40] = { headBranch: 'contrib/fix-10', body: 'Fixes #10' }
    const tracksBefore40 = runtime.store.data.tracks.length
    const poll3 = await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/demo' })
    assert.equal(poll3.result.pulled, 1)
    assert.equal(runtime.store.data.tracks.length, tracksBefore40)
    assert.ok(runtime.store.getTrack(extTrack.id).linkedPrs.some(p => p.number === 40 && !p.managedBySuperAgent))

    // 7. Semantic Router dedup: new PR #50 (no #N ref) attached via attachToSession -> ZERO orphan Track created!
    mock.state.issues.push({
      number: 50, title: 'Retry tweaks part 2', body: 'Related cleanup',
      state: 'open', labels: [], user: { login: 'fan56', type: 'User' },
      html_url: 'http://local/pull/50', pull_request: {},
    })
    mock.state.pulls[50] = { headBranch: 'feat/retry-2', body: 'Related cleanup' }
    const tracksBefore50 = runtime.store.data.tracks.length
    await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/demo' })
    assert.equal(runtime.store.data.tracks.length, tracksBefore50)
    const req50 = runtime.store.data.requests.find(r => r.sourceTrigger?.number === 50)
    await runtime.attachToSession({ requestId: req50.id, sessionId: prDisp.sessionId, message: 'Attach PR #50' })
    assert.equal(runtime.store.data.tracks.length, tracksBefore50)
    assert.equal(req50.trackId, prTrack.id)
    assert.ok(runtime.store.getTrack(prTrack.id).linkedPrs.some(p => p.number === 50))

    runtime.stop()
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
