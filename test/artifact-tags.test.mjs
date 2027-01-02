import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  SuperAgentRuntime,
  artifactKeyOf,
  extractArtifactRefsFromText,
  extractArtifactRefsFromTexts,
  extractTextFromEvent,
  fetchGitHubPull,
  fetchMergeRequest,
  mergeTaskArtifacts,
  writeSessionReport,
} from '../lib/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function extractFunctionSource(code, name) {
  const start = code.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `missing function ${name} in lib/client.js`)
  let depth = 0
  let i = code.indexOf('{', start)
  for (; i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  assert.ok(depth === 0, `unbalanced braces for ${name}`)
  return code.slice(start, i + 1)
}

function createRuntimeCtx() {
  const listeners = new Map()
  return {
    ctx: {
      get: () => undefined,
      on: (event, fn) => {
        if (!listeners.has(event)) listeners.set(event, [])
        listeners.get(event).push(fn)
        return () => {
          const list = listeners.get(event) || []
          const i = list.indexOf(fn)
          if (i >= 0) list.splice(i, 1)
        }
      },
      logger: { info: () => {}, warn: () => {} },
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args)
    },
  }
}

test('pure artifact extraction: PR/MR/Release URLs, punctuation, dedupe and ordering', () => {
  assert.equal(artifactKeyOf({ kind: 'pr', host: 'GitHub.com', repo: 'Fan56/Repo', number: 12 }), 'pr:github.com/fan56/repo#12')
  assert.equal(artifactKeyOf({ kind: 'mr', host: 'GitLab.example.com', repo: 'Group/Sub/Proj', number: 34 }), 'mr:gitlab.example.com/group/sub/proj!34')
  assert.equal(artifactKeyOf({ kind: 'release', host: 'github.com', repo: 'o/r', tag: 'v0.1.2' }), 'release:github.com/o/r:v0.1.2')

  const refs = extractArtifactRefsFromText([
    'Done: [PR #12](https://github.com/o/r/pull/12#issuecomment-1)',
    'again https://github.com/o/r/pull/12/files and trailing （https://github.com/o/r/pull/13）。',
    'MR https://gitlab.example.com/group/sub/proj/-/merge_requests/34/diffs',
    'GH release https://github.com/o/r/releases/tag/v0.1.2',
    'GL release https://gitlab.example.com/group/sub/proj/-/releases/v2.0.0',
    'ignored: https://github.com/o/r/issues/12 https://gitlab.example.com/g/p/-/issues/3 https://github.com/o/r/releases ftp://github.com/o/r/pull/5 javascript:alert(1) file:///tmp/x',
  ].join('\n'))
  assert.deepEqual(refs.map(r => r.kind), ['pr', 'pr', 'mr', 'release', 'release'])
  assert.deepEqual(refs.map(r => r.label), ['PR #12', 'PR #13', 'MR !34', 'Release v0.1.2', 'Release v2.0.0'])
  assert.deepEqual(refs.map(r => r.provider), ['github', 'github', 'gitlab', 'github', 'gitlab'])
  assert.equal(refs[0].url, 'https://github.com/o/r/pull/12')
  assert.equal(refs[1].url, 'https://github.com/o/r/pull/13')
  assert.equal(refs[2].repo, 'group/sub/proj')
  assert.equal(refs[2].url, 'https://gitlab.example.com/group/sub/proj/-/merge_requests/34')
  assert.equal(refs[2].number, 34)
  assert.equal(refs[3].url, 'https://github.com/o/r/releases/tag/v0.1.2')
  assert.equal(refs[3].tag, 'v0.1.2')
  assert.equal(refs[4].url, 'https://gitlab.example.com/group/sub/proj/-/releases/v2.0.0')

  const encoded = extractArtifactRefsFromText('https://github.com/o/r/releases/tag/release%2F1.0')
  assert.equal(encoded.length, 1)
  assert.equal(encoded[0].tag, 'release/1.0')
  assert.equal(encoded[0].label, 'Release release/1.0')
  assert.equal(encoded[0].url, 'https://github.com/o/r/releases/tag/release%2F1.0')

  const slashTag = extractArtifactRefsFromText('https://github.com/o/r/releases/tag/release/1.0')
  assert.equal(slashTag.length, 1)
  assert.equal(slashTag[0].tag, 'release/1.0')

  const cjkAfterLink = extractArtifactRefsFromText('[v0.3.29](https://github.com/o/r/releases/tag/v0.3.29)，发布于 2027-01-02')
  assert.equal(cjkAfterLink.length, 1)
  assert.equal(cjkAfterLink[0].tag, 'v0.3.29')
  assert.equal(cjkAfterLink[0].label, 'Release v0.3.29')
  assert.equal(cjkAfterLink[0].url, 'https://github.com/o/r/releases/tag/v0.3.29')

  const merged = extractArtifactRefsFromTexts([
    'https://github.com/o/r/pull/2',
    'https://github.com/o/r/pull/1 https://github.com/o/r/pull/2',
  ])
  assert.deepEqual(merged.map(r => r.label), ['PR #1', 'PR #2'])

  assert.equal(extractArtifactRefsFromText('https://github.com/../x/pull/1').length, 0)
  assert.equal(extractArtifactRefsFromText('no urls here').length, 0)
})

test('extractTextFromEvent reads assistant and tool-result text blocks only', () => {
  const ev = {
    type: 'tool/result',
    data: {
      message: {
        role: 'tool',
        content: [
          { type: 'text', text: 'Created https://github.com/o/r/pull/9' },
          { type: 'wrapper', content: [{ type: 'text', text: 'MR https://gitlab.example.com/g/p/-/merge_requests/4' }] },
        ],
      },
    },
  }
  const text = extractTextFromEvent(ev)
  assert.match(text, /github\.com\/o\/r\/pull\/9/)
  assert.match(text, /merge_requests\/4/)
  assert.deepEqual(extractArtifactRefsFromText(text).map(r => r.label), ['PR #9', 'MR !4'])

  assert.equal(extractTextFromEvent({ type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } }), 'hi')
  assert.equal(extractTextFromEvent({ type: 'tool/call', data: { message: { content: [{ type: 'text', text: 'https://github.com/o/r/pull/9' }] } } }), '')
  assert.equal(extractTextFromEvent({ type: 'assistant/message', data: {} }), '')
  assert.equal(extractTextFromEvent({}), '')
})

test('mergeTaskArtifacts dedupes by key, prefers known status and sorts PR -> MR -> Release', () => {
  const base = {
    provider: 'github',
    kind: 'pr',
    repo: 'o/r',
    host: 'github.com',
    url: 'https://github.com/o/r/pull/1',
    label: 'PR #1',
  }
  const merged = mergeTaskArtifacts([
    [
      { ...base, key: 'pr:github.com/o/r#1', number: 1, status: 'Unknown' },
      { ...base, key: 'release:github.com/o/r:v1', kind: 'release', tag: 'v1', label: 'Release v1', url: 'https://github.com/o/r/releases/tag/v1', status: 'Released' },
    ],
    [
      { ...base, key: 'mr:gitlab.example.com/g/p!2', kind: 'mr', provider: 'gitlab', host: 'gitlab.example.com', repo: 'g/p', number: 2, label: 'MR !2', url: 'https://gitlab.example.com/g/p/-/merge_requests/2', status: 'Draft' },
      { ...base, key: 'pr:github.com/o/r#1', number: 1, status: 'Merged', title: 'Merged title', url: '' },
    ],
  ])
  assert.deepEqual(merged.map(a => a.label), ['PR #1', 'MR !2', 'Release v1'])
  assert.equal(merged[0].status, 'Merged')
  assert.equal(merged[0].title, 'Merged title')
  assert.equal(merged[0].url, 'https://github.com/o/r/pull/1')
})

test('fetchGitHubPull and fetchMergeRequest map statuses from a mock provider', async () => {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.setHeader('content-type', 'application/json')
    const pathname = req.url.split('?')[0]
    const base = `http://127.0.0.1:${server.address().port}`
    if (req.headers.authorization !== 'Bearer gh-test-token' && pathname.startsWith('/api/v3/')) {
      res.statusCode = 401
      res.end(JSON.stringify({ message: 'Bad credentials' }))
      return
    }
    if (req.headers['private-token'] !== 'gl-test-token' && pathname.startsWith('/api/v4/')) {
      res.statusCode = 401
      res.end(JSON.stringify({ message: '401 Unauthorized' }))
      return
    }
    if (pathname === '/api/v3/repos/o/r/pulls/1') {
      res.end(JSON.stringify({ number: 1, title: 'Open PR', state: 'open', draft: false, html_url: `${base}/o/r/pull/1` }))
      return
    }
    if (pathname === '/api/v3/repos/o/r/pulls/2') {
      res.end(JSON.stringify({ number: 2, title: 'Merged PR', state: 'closed', merged_at: '2026-01-01T00:00:00Z', html_url: `${base}/o/r/pull/2` }))
      return
    }
    if (pathname === '/api/v4/projects/o%2Fr/merge_requests/5') {
      res.end(JSON.stringify({ iid: 5, title: 'Draft MR', state: 'opened', draft: true, web_url: `${base}/o/r/-/merge_requests/5` }))
      return
    }
    if (pathname === '/api/v4/projects/o%2Fr/merge_requests/6') {
      res.end(JSON.stringify({ iid: 6, title: 'Merged MR', state: 'merged', web_url: `${base}/o/r/-/merge_requests/6` }))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ message: 'not found' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const gh = await fetchGitHubPull({ host: base, token: 'gh-test-token' }, 'o/r', 1)
    assert.equal(gh.status, 'Open')
    assert.equal(gh.title, 'Open PR')
    assert.equal(gh.number, 1)
    const gh2 = await fetchGitHubPull({ host: base, token: 'gh-test-token' }, 'o/r', 2)
    assert.equal(gh2.status, 'Merged')

    const mr = await fetchMergeRequest({ host: base, authMode: 'token', token: 'gl-test-token' }, 'o/r', 5)
    assert.equal(mr?.status, 'Draft')
    assert.equal(mr?.iid, '!5')
    assert.equal(mr?.title, 'Draft MR')
    const mr2 = await fetchMergeRequest({ host: base, authMode: 'token', token: 'gl-test-token' }, 'o/r', 6)
    assert.equal(mr2?.status, 'Merged')
    assert.ok(requests.includes('GET /api/v3/repos/o/r/pulls/1'))
    assert.ok(requests.includes('GET /api/v4/projects/o%2Fr/merge_requests/5'))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

function createProviderServer() {
  const requests = []
  let failAll = false
  const server = http.createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`)
    res.setHeader('content-type', 'application/json')
    const pathname = req.url.split('?')[0]
    const base = `http://127.0.0.1:${server.address().port}`
    if (failAll) {
      res.statusCode = 500
      res.end(JSON.stringify({ message: 'provider down' }))
      return
    }
    if (pathname.startsWith('/api/v3/')) {
      if (req.headers.authorization !== 'Bearer gh-test-token') {
        res.statusCode = 401
        res.end(JSON.stringify({ message: 'Bad credentials' }))
        return
      }
    }
    if (pathname.startsWith('/api/v4/')) {
      if (req.headers['private-token'] !== 'gl-test-token') {
        res.statusCode = 401
        res.end(JSON.stringify({ message: '401 Unauthorized' }))
        return
      }
    }
    if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/101') {
      res.end(JSON.stringify({ number: 101, title: 'Open PR', state: 'open', draft: false, html_url: `${base}/fan56/dsh-superagent/pull/101` }))
      return
    }
    if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/102') {
      res.end(JSON.stringify({ number: 102, title: 'Merged PR', state: 'closed', merged_at: '2026-12-01T00:00:00Z', html_url: `${base}/fan56/dsh-superagent/pull/102` }))
      return
    }
    if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/103') {
      res.end(JSON.stringify({ number: 103, title: 'Draft PR', state: 'open', draft: true, html_url: `${base}/fan56/dsh-superagent/pull/103` }))
      return
    }
    if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/104') {
      res.end(JSON.stringify({ number: 104, title: 'Closed PR', state: 'closed', merged_at: null, html_url: `${base}/fan56/dsh-superagent/pull/104` }))
      return
    }
    if (pathname === '/api/v3/repos/fan56/dsh-superagent/pulls/777') {
      res.end(JSON.stringify({ number: 777, title: 'Event PR', state: 'open', draft: false, html_url: `${base}/fan56/dsh-superagent/pull/777` }))
      return
    }
    if (pathname === '/api/v4/projects/gl%2Frepo/merge_requests/77') {
      res.end(JSON.stringify({ iid: 77, title: 'Draft MR', state: 'opened', draft: true, web_url: `${base}/gl/repo/-/merge_requests/77` }))
      return
    }
    if (pathname === '/api/v4/projects/gl%2Frepo/issues/9/related_merge_requests') {
      res.end(JSON.stringify([{ iid: 55, title: 'Related merged MR', state: 'merged', web_url: `${base}/gl/repo/-/merge_requests/55` }]))
      return
    }
    res.statusCode = 404
    res.end(JSON.stringify({ message: 'not found' }))
  })
  return {
    server,
    requests,
    setFailAll(flag) { failAll = flag },
  }
}

function seedArtifactRuntime(runtime, stateDir, base) {
  const host = new URL(base).host.toLowerCase()
  const reportPath = writeSessionReport(stateDir, 'T-101', [
    'Implemented artifact tags.',
    `Historical PR mentioned in report (must NOT become tag): ${base}/fan56/dsh-superagent/pull/999`,
    `Old release mentioned in report (must NOT become tag): ${base}/fan56/dsh-superagent/releases/tag/v0.3.29`,
    `Old release with CJK punct: [v0.3.29](${base}/fan56/dsh-superagent/releases/tag/v0.3.29)，发布于 2027-01-02`,
    `Issue link (ignored): ${base}/gl/repo/-/issues/9`,
  ].join('\n'))
  const now = Date.now()
  runtime.store.upsertTicket({
    id: 'T-101',
    legacyTrackIds: ['TRK-T15'],
    title: 'Artifact labels',
    requirement: 'Show authoritative artifacts only',
    repos: ['fan56/dsh-superagent', 'gl/repo'],
    writeAccess: true,
    origin: { requestId: 'req_101', provider: 'chat' },
    threads: [
      { ref: { provider: 'github', host, repo: 'fan56/dsh-superagent', number: 103, kind: 'pr' }, mode: 'incoming', addedAt: now },
      { ref: { provider: 'github', host, repo: 'fan56/dsh-superagent', number: 104, kind: 'pr' }, mode: 'incoming', addedAt: now },
      { ref: { provider: 'github', host, repo: 'fan56/dsh-superagent', number: 998, kind: 'pr' }, mode: 'context', addedAt: now },
    ],
    ownPrs: [
      { provider: 'github', host, repo: 'fan56/dsh-superagent', number: 101, url: `${base}/fan56/dsh-superagent/pull/101`, branch: 'sa/t-101-open', state: 'open', draft: false, claimedAt: now },
      { provider: 'github', host, repo: 'fan56/dsh-superagent', number: 102, url: `${base}/fan56/dsh-superagent/pull/102`, branch: 'sa/t-101-merged', state: 'merged', claimedAt: now },
    ],
    relatedRefs: [],
    assignments: [{ id: 'asg_101', sessionId: 'sess_a', startedAt: now }],
    mergeAuthorization: {
      id: 'auth_101',
      grantedBy: 'user',
      grantedAt: now,
      quote: 'merge and release',
      scope: 'merge_and_release',
      targetPrs: [{ repo: 'fan56/dsh-superagent', number: 102 }],
      consumedPrs: [{ repo: 'fan56/dsh-superagent', number: 102 }],
      releaseProgress: {
        'fan56/dsh-superagent#102': { tag: 'v0.1.2', status: 'released', updatedAt: now },
        'fan56/dsh-superagent#101': { tag: 'v0.1.3', status: 'pending', updatedAt: now },
        'fan56/dsh-superagent#103': { tag: 'v0.1.4', status: 'blocked', reason: 'not ready', updatedAt: now },
        'fan56/dsh-superagent#104': { tag: 'v0.1.5', status: 'failed', reason: 'err', updatedAt: now },
      },
    },
    status: 'open',
    createdAt: now,
    updatedAt: now,
  })
  runtime.store.upsertSession({
    id: 'sess_a', ticketKey: 'T-101', ticketId: 'T-101', workspaceId: 'ws_a', title: 'Artifact session A',
    state: 'idle', orchestratorEnabled: false, turns: 1, inputTokens: 0, outputTokens: 0,
    pendingQuestionCount: 0, holdsSlot: false, createdAt: now, updatedAt: now,
    trackId: 'TRK-T15', reportFile: reportPath,
    lastSummary: `Summary mentioning ${base}/fan56/dsh-superagent/pull/997 and ${base}/fan56/dsh-superagent/releases/tag/v0.3.28 and issue ${base}/gl/repo/-/issues/9`,
    artifactUrls: [`${base}/fan56/dsh-superagent/pull/996`],
    issue: { repo: 'gl/repo', iid: 9, title: 'GL issue', url: `${base}/gl/repo/-/issues/9`, provider: 'gitlab' },
  })
  runtime.store.upsertSession({
    id: 'sess_b', ticketKey: 'T-102', workspaceId: 'ws_a', title: 'Artifact session B',
    state: 'idle', orchestratorEnabled: false, turns: 1, inputTokens: 0, outputTokens: 0,
    pendingQuestionCount: 0, holdsSlot: false, createdAt: now, updatedAt: now,
    trackId: 'TRK-T15',
    lastSummary: `MR text only (ignored): ${base}/gl/repo/-/merge_requests/777`,
    deliverables: {
      mrs: [{ iid: '!88', title: 'Explicit deliverable MR', status: 'Open', commits: 2, url: `${base}/gl/repo/-/merge_requests/88` }],
      commitCount: 2,
    },
  })
  runtime.store.upsertTrack({
    id: 'TRK-T15', ticketId: 'T-101', title: 'Artifact labels', requirement: 'Show tags', mode: 'single',
    trackDir: path.join(stateDir, 'tracks', 'TRK-T15'),
    trackFile: path.join(stateDir, 'tracks', 'TRK-T15', 'TRACK.md'),
    repos: [], sessionIds: ['sess_a', 'sess_b'], issues: [], state: 'active',
    createdAt: now, updatedAt: now,
  })
}

test('runtime snapshot exposes authoritative Ticket/PR/MR/Release artifacts only (no report/summary/event scraping)', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'sa-artifacts-'))
  const mock = createProviderServer()
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${mock.server.address().port}`
  const { ctx, emit } = createRuntimeCtx()
  const runtime = new SuperAgentRuntime(ctx, {
    stateDir,
    githubEnabled: true,
    githubHost: base,
    githubAllowInsecureTls: true,
    githubPollIntervalSec: 3600,
    gitlabEnabled: true,
    gitlabHost: base,
    gitlabAuthMode: 'token',
    gitlabAllowInsecureTls: true,
    gitlabPollIntervalSec: 3600,
    decisionEnabled: false,
  })
  try {
    runtime.setGitHubToken('gh-test-token')
    runtime.setGitLabToken('gl-test-token')
    runtime.start()
    seedArtifactRuntime(runtime, stateDir, base)

    const snap0 = runtime.snapshot()
    const tk0 = snap0.tickets.find(t => t.id === 'T-101')
    assert.ok(tk0.artifacts)
    assert.deepEqual(
      tk0.artifacts.map(a => a.label),
      ['PR #101', 'PR #102', 'PR #103', 'PR #104', 'Release v0.1.2'],
      'only ownPrs, non-context PR threads, and released releaseProgress appear',
    )
    assert.equal(tk0.artifacts.some(a => a.label.includes('998')), false, 'context PR thread must not appear')
    assert.equal(tk0.artifacts.some(a => a.label.includes('v0.1.3') || a.label.includes('v0.1.4') || a.label.includes('v0.1.5')), false, 'pending/blocked/failed releases must not appear')

    const sa0 = snap0.sessions.find(s => s.id === 'sess_a')
    assert.ok(sa0.artifacts)
    assert.deepEqual(
      sa0.artifacts.map(a => a.label),
      ['PR #101', 'PR #102', 'PR #103', 'PR #104', 'Release v0.1.2'],
    )
    assert.equal(sa0.artifacts[0].status, 'Open')
    assert.equal(sa0.artifacts[1].status, 'Merged')
    assert.equal(sa0.artifacts[2].status, 'Unknown')
    assert.equal(sa0.artifacts[0].url, `${base}/fan56/dsh-superagent/pull/101`)
    assert.equal(sa0.artifacts[4].status, 'Released')
    assert.equal(sa0.artifacts.some(a => a.label.includes('999') || a.label.includes('997') || a.label.includes('996') || a.label.includes('v0.3.29') || a.label.includes('v0.3.28') || a.label.includes('#9')), false)

    const trk0 = snap0.tracks.find(t => t.id === 'TRK-T15')
    assert.deepEqual(
      trk0.artifacts.map(a => a.label),
      ['PR #101', 'PR #102', 'PR #103', 'PR #104', 'MR !88', 'Release v0.1.2'],
    )

    await runtime.refreshArtifactsNow()
    const snap1 = runtime.snapshot()
    const trk1 = snap1.tracks.find(t => t.id === 'TRK-T15')
    const byLabel = Object.fromEntries(trk1.artifacts.map(a => [a.label, a]))
    assert.equal(byLabel['PR #101'].status, 'Open')
    assert.equal(byLabel['PR #101'].title, 'Open PR')
    assert.equal(byLabel['PR #102'].status, 'Merged')
    assert.equal(byLabel['PR #103'].status, 'Draft')
    assert.equal(byLabel['PR #104'].status, 'Closed')
    assert.equal(byLabel['MR !88'].status, 'Open')
    assert.equal(byLabel['Release v0.1.2'].status, 'Released')
    const sa1 = snap1.sessions.find(s => s.id === 'sess_a')
    const related = sa1.artifacts.find(a => a.label === 'MR !55')
    assert.ok(related, 'related MR from GitLab issue appears on the session')
    assert.equal(related.status, 'Merged')
    assert.equal(related.url, `${base}/gl/repo/-/merge_requests/55`)
    assert.ok(byLabel['MR !55'], 'related MR from GitLab issue appears on the track')

    const requestsAfterFirst = mock.requests.length
    assert.ok(requestsAfterFirst > 0)
    await runtime.refreshArtifactsNow()
    assert.equal(mock.requests.length, requestsAfterFirst, 'TTL caches prevent repeated provider requests')

    emit('session/event', { id: 'sess_a' }, {
      type: 'tool/result',
      data: {
        message: {
          role: 'tool',
          content: [{ type: 'text', text: `Opened ${base}/fan56/dsh-superagent/pull/777` }],
        },
      },
    })
    assert.equal((runtime.store.getSession('sess_a').artifactUrls ?? []).includes(`${base}/fan56/dsh-superagent/pull/777`), false, 'session/event must NOT scrape URLs into artifactUrls')
    const snap2 = runtime.snapshot()
    assert.equal(snap2.sessions.find(s => s.id === 'sess_a').artifacts.some(a => a.label === 'PR #777'), false)
    assert.equal(snap2.tracks.find(t => t.id === 'TRK-T15').artifacts.some(a => a.label === 'PR #777'), false)
  } finally {
    runtime.stop()
    await new Promise(resolve => mock.server.close(resolve))
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('runtime artifact tags stay clickable when provider APIs fail or are unconfigured (negative cache)', async () => {
  const stateDir = mkdtempSync(path.join(tmpdir(), 'sa-artifacts-fail-'))
  const mock = createProviderServer()
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${mock.server.address().port}`
  const { ctx } = createRuntimeCtx()
  const runtime = new SuperAgentRuntime(ctx, {
    stateDir,
    githubEnabled: true,
    githubHost: base,
    githubAllowInsecureTls: true,
    githubPollIntervalSec: 3600,
    gitlabEnabled: false,
    decisionEnabled: false,
  })
  try {
    seedArtifactRuntime(runtime, stateDir, base)
    // No token configured: no network call, tags still accurate & clickable.
    await runtime.refreshArtifactsNow()
    assert.equal(mock.requests.length, 0)
    const unconfigured = runtime.snapshot().sessions.find(s => s.id === 'sess_a').artifacts.find(a => a.label === 'PR #103')
    assert.equal(unconfigured.status, 'Unknown')
    assert.equal(unconfigured.url, `${base}/fan56/dsh-superagent/pull/103`)

    // Token configured but provider rejects every request: unknown status, never throws, negative cache holds.
    runtime.setGitHubToken('gh-test-token')
    mock.setFailAll(true)
    await runtime.refreshArtifactsNow()
    const failed = runtime.snapshot().sessions.find(s => s.id === 'sess_a').artifacts.find(a => a.label === 'PR #103')
    assert.equal(failed.status, 'Unknown')
    assert.equal(failed.url, `${base}/fan56/dsh-superagent/pull/103`)
    const requestsAfterFailure = mock.requests.length
    assert.ok(requestsAfterFailure > 0)
    await runtime.refreshArtifactsNow()
    assert.equal(mock.requests.length, requestsAfterFailure, 'failure cache prevents a request storm on every poll')
  } finally {
    runtime.stop()
    await new Promise(resolve => mock.server.close(resolve))
    rmSync(stateDir, { recursive: true, force: true })
  }
})

test('client artifactTagView renders explicit status text with uniform neutral PR style and CSS wraps compactly', () => {
  const code = readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
  const view = new Function(`${extractFunctionSource(code, 'artifactTagView')}; return artifactTagView;`)()

  const open = view({ kind: 'pr', status: 'Open', label: 'PR #123', repo: 'o/r', number: 123 })
  assert.equal(open.label, 'PR #123')
  assert.equal(open.statusText, 'Open')
  assert.equal(open.cls, 'sa-tag sa-artifact-tag mono')
  assert.equal(open.isDraft, false)
  assert.match(open.title, /Open/)
  assert.match(open.title, /o\/r/)
  assert.match(open.title, /点击在新窗口打开/)

  const merged = view({ kind: 'pr', status: 'Merged', label: 'PR #124' })
  assert.equal(merged.statusText, 'Merged')
  assert.equal(merged.cls, 'sa-tag sa-artifact-tag mono')

  const draft = view({ kind: 'mr', status: 'Draft', label: 'MR !45' })
  assert.equal(draft.statusText, 'Draft')
  assert.equal(draft.cls, 'sa-tag sa-artifact-tag mono')
  assert.equal(draft.isDraft, true)

  const closed = view({ kind: 'pr', status: 'Closed', label: 'PR #125' })
  assert.equal(closed.statusText, 'Closed')
  assert.equal(closed.cls, 'sa-tag sa-artifact-tag mono')

  const release = view({ kind: 'release', status: 'Released', label: 'Release v0.1.2' })
  assert.equal(release.statusText, '')
  assert.match(release.cls, /\bteal\b/)
  assert.equal(release.isDraft, false)

  const unknown = view({ kind: 'pr', status: 'Unknown', label: 'PR #126' })
  assert.equal(unknown.statusText, '未知')
  assert.equal(unknown.cls, 'sa-tag sa-artifact-tag mono')

  assert.ok(code.includes('.sa-artifact-tags'))
  const block = code.match(/\.sa-artifact-tags\s*\{[^}]*\}/)?.[0] ?? ''
  assert.match(block, /flex-wrap:\s*wrap/)
  assert.match(block, /max-width:\s*100%/)
})
