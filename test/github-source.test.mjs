import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  API_ENDPOINTS,
  SuperAgentRuntime,
  dispatchRpc,
  readGitHubToken,
  writeGitHubToken,
  normalizeGitHubHost,
  githubApiBase,
  normalizeGitHubIssueState,
  mapGitHubPrStatus,
  testGitHubConnection,
  searchGitHubRepos,
  createGitHubIssue,
  commentGitHubIssue,
  pollGitHubRepo,
} from '../lib/index.js'
import { BOT_MARKER } from '../lib/gitlab.js'

function createFakeHost() {
  const agents = new Map()
  let seq = 0
  const calls = { created: [], steered: [], followedUp: [] }
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        steer: async (msg) => { calls.steered.push({ id, msg }) },
        followup: async (msg) => { calls.followedUp.push({ id, msg }) },
      })
    }
    return agents.get(id)
  }
  const controller = {
    create: async ({ agentPreset }) => {
      const id = `sess_${++seq}`
      calls.created.push({ id, agentPreset })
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
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, calls, ensureAgent }
}

function makeMockServer() {
  const urls = []
  const createdIssues = []
  const createdComments = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      urls.push(`${req.method} ${req.url}`)
      res.setHeader('content-type', 'application/json')
      const url = new URL(req.url, 'http://127.0.0.1')
      if (url.pathname === '/api/v3/user') {
        if (req.headers.authorization !== 'Bearer test-token') {
          res.statusCode = 401
          res.end(JSON.stringify({ message: 'Bad credentials for test-token' }))
          return
        }
        res.end(JSON.stringify({ login: 'octocat', name: 'Octo Cat' }))
        return
      }
      if (url.pathname === '/api/v3/search/repositories') {
        res.end(JSON.stringify({
          items: [{
            id: 11, full_name: 'fan56/dsh-superagent', name: 'dsh-superagent', description: 'demo',
            default_branch: 'main', clone_url: 'https://github.com/fan56/dsh-superagent.git',
            ssh_url: 'git@github.com:fan56/dsh-superagent.git', html_url: 'https://github.com/fan56/dsh-superagent',
          }],
        }))
        return
      }
      if (url.pathname === '/api/v3/repos/fan56/dsh-superagent/issues' && req.method === 'GET') {
        res.end(JSON.stringify([
          { number: 7, title: 'Human task', body: 'Need fix', state: 'open', labels: [{ name: 'superagent' }], user: { login: 'alice', type: 'User' }, html_url: 'http://local/issues/7' },
          { number: 8, title: 'No label task', body: 'Unrelated', state: 'open', labels: [], user: { login: 'bob', type: 'User' }, html_url: 'http://local/issues/8' },
          { number: 9, title: 'Bot task', body: `Bot body\n${BOT_MARKER}`, state: 'open', labels: ['superagent'], user: { login: 'dependabot[bot]', type: 'Bot' }, html_url: 'http://local/issues/9' },
          { number: 10, title: 'A pull request', body: 'PR', state: 'open', labels: ['superagent'], user: { login: 'alice', type: 'User' }, html_url: 'http://local/pull/10', pull_request: { url: 'x' } },
        ]))
        return
      }
      if (url.pathname === '/api/v3/repos/fan56/dsh-superagent/issues/7/comments') {
        res.end(JSON.stringify([
          { id: 1, body: 'Please look @octocat', user: { login: 'alice', type: 'User' } },
          { id: 2, body: 'echo', user: { login: 'superagent[bot]', type: 'Bot' } },
        ]))
        return
      }
      if (url.pathname === '/api/v3/repos/fan56/dsh-superagent/issues/8/comments'
        || url.pathname === '/api/v3/repos/fan56/dsh-superagent/issues/9/comments') {
        res.end(JSON.stringify([]))
        return
      }
      if (url.pathname === '/api/v3/repos/fan56/dsh-superagent/issues' && req.method === 'POST') {
        const parsed = JSON.parse(body)
        assert.ok(parsed.body.includes(BOT_MARKER))
        createdIssues.push(parsed)
        res.end(JSON.stringify({ id: 100, number: 99, title: parsed.title, html_url: 'http://local/issues/99', state: 'open' }))
        return
      }
      if (url.pathname === '/api/v3/repos/fan56/dsh-superagent/issues/99/comments' && req.method === 'POST') {
        const parsed = JSON.parse(body)
        assert.ok(parsed.body.includes(BOT_MARKER))
        createdComments.push(parsed)
        res.end(JSON.stringify({ id: 501, body: parsed.body }))
        return
      }
      if (url.pathname === '/api/v4/user') {
        if (req.headers['private-token'] !== 'gl-test-token') {
          res.statusCode = 401
          res.end(JSON.stringify({ message: '401 Unauthorized' }))
          return
        }
        res.end(JSON.stringify({ username: 'gluser', name: 'GL User' }))
        return
      }
      if (url.pathname === '/api/v4/projects/fan56%2Fdsh-superagent/issues' && req.method === 'GET') {
        res.end(JSON.stringify([
          { iid: 3, title: 'GL task', description: 'Do it', labels: ['superagent'], author: { username: 'alice' }, web_url: 'http://local/gl/3' },
          { iid: 4, title: 'GL ignored', description: 'no label', labels: [], author: { username: 'bob' }, web_url: 'http://local/gl/4' },
        ]))
        return
      }
      if (url.pathname.endsWith('/notes')) {
        res.end(JSON.stringify([]))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: 'not found' }))
    })
  })
  return { server, urls, createdIssues, createdComments }
}

test('github host/api-base normalization, issue/PR status mapping, and token vault', () => {
  assert.equal(normalizeGitHubHost(''), 'https://github.com')
  assert.equal(normalizeGitHubHost('github.com/'), 'https://github.com')
  assert.equal(normalizeGitHubHost('ghe.example.com/'), 'https://ghe.example.com')
  assert.equal(normalizeGitHubHost('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
  assert.equal(githubApiBase('https://github.com'), 'https://api.github.com')
  assert.equal(githubApiBase('https://ghe.example.com'), 'https://ghe.example.com/api/v3')
  assert.equal(githubApiBase('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/api/v3')

  assert.equal(normalizeGitHubIssueState('open'), 'opened')
  assert.equal(normalizeGitHubIssueState('closed'), 'closed')
  assert.equal(normalizeGitHubIssueState(undefined), 'closed')
  assert.equal(mapGitHubPrStatus({ state: 'open', draft: false }), 'Open')
  assert.equal(mapGitHubPrStatus({ state: 'open', draft: true }), 'Draft')
  assert.equal(mapGitHubPrStatus({ state: 'closed', merged_at: '2026-01-01T00:00:00Z' }), 'Merged')
  assert.equal(mapGitHubPrStatus({ state: 'closed', merged_at: null }), 'Closed')

  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-tok-'))
  try {
    writeGitHubToken(dir, 'ghp_1234567890abcdef')
    assert.equal(readGitHubToken(dir), 'ghp_1234567890abcdef')
    const mode = statSync(path.join(dir, 'github-token.secret')).mode & 0o777
    assert.equal(mode, 0o600)
    writeGitHubToken(dir, '')
    assert.equal(readGitHubToken(dir), '')
    assert.equal(existsSync(path.join(dir, 'github-token.secret')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('github REST client (mock server): connection, search, issue create/comment, and polling filters', async () => {
  const mock = makeMockServer()
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  const opts = { host: `http://127.0.0.1:${port}`, token: 'test-token' }
  try {
    const conn = await testGitHubConnection(opts)
    assert.equal(conn.ok, true)
    assert.equal(conn.username, 'octocat')

    const bad = await testGitHubConnection({ host: `http://127.0.0.1:${port}`, token: 'wrong-token' })
    assert.equal(bad.ok, false)
    assert.match(String(bad.error), /401/)
    assert.equal(String(bad.error).includes('wrong-token'), false)

    const repos = await searchGitHubRepos(opts, 'dsh', 'fan56')
    assert.equal(repos.length, 1)
    assert.equal(repos[0].repo, 'fan56/dsh-superagent')
    assert.ok(mock.urls.some(u => u.includes('/api/v3/search/repositories') && decodeURIComponent(u).includes('org:fan56')))

    const created = await createGitHubIssue(opts, 'fan56/dsh-superagent', { title: 'Add things', description: 'Details', labels: ['superagent'] })
    assert.equal(created.number, 99)
    assert.equal(created.iid, 99)
    assert.equal(created.webUrl, 'http://local/issues/99')
    assert.equal(mock.createdIssues.length, 1)
    assert.deepEqual(mock.createdIssues[0].labels, ['superagent'])

    const comment = await commentGitHubIssue(opts, 'fan56/dsh-superagent', 99, 'Finished')
    assert.equal(comment.id, 501)
    assert.equal(mock.createdComments.length, 1)

    const monitor = { repo: 'fan56/dsh-superagent', localPath: '', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: [] }
    const seen = new Set()
    const first = await pollGitHubRepo(
      opts,
      { ...monitor, cursorIso: '2026-01-01T00:00:00Z' },
      { watchIssueCreate: true, watchIssueComment: true, requireLabelOrMention: true, globalLabels: 'superagent', username: 'octocat' },
      (k) => seen.has(k),
    )
    // requireLabelOrMention is truly enforced (no hidden autoIntake): #8 (no label/mention) is filtered.
    // The `superagent` label alone no longer marks an external PR as SuperAgent-managed: PR #10 is accepted.
    // #9 is a marked bot issue -> filtered; #7 comment 2 (bot, unmarked) is accepted as untrusted context.
    assert.equal(first.accepted.length, 4)
    assert.equal(first.linkedPrs.length, 0)
    assert.equal(first.accepted[0].kind, 'issue_created')
    assert.equal(first.accepted[0].issueIid, 7)
    assert.equal(first.accepted[1].kind, 'issue_comment')
    assert.equal(first.accepted[1].noteId, 1)
    assert.equal(first.accepted[2].kind, 'issue_comment')
    assert.equal(first.accepted[2].noteId, 2)
    assert.equal(first.accepted[2].trustedHumanInstruction, false)
    assert.equal(first.accepted[3].kind, 'pr_created')
    assert.equal(first.accepted[3].issueIid, 10)
    assert.equal(first.filtered.length, 2)
    assert.ok(mock.urls.some(u => u.includes('/api/v3/repos/fan56/dsh-superagent/issues?') && u.includes('since=')))
    assert.ok(first.seenKeysToMark.includes('gh:fan56/dsh-superagent#7:issue'))
    assert.ok(first.seenKeysToMark.includes('gh:fan56/dsh-superagent#7:note-1'))
    assert.ok(first.seenKeysToMark.includes('gh:fan56/dsh-superagent#10:pr'))
    for (const k of first.seenKeysToMark) seen.add(k)

    const second = await pollGitHubRepo(
      opts,
      { ...monitor, cursorIso: first.nextCursorIso },
      { watchIssueCreate: true, watchIssueComment: true, requireLabelOrMention: true, globalLabels: 'superagent', username: 'octocat' },
      (k) => seen.has(k),
    )
    assert.equal(second.accepted.length, 0)
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
  }
})

test('runtime GitHub settings/token/repo/config persist across restart, leave GitLab config intact, and poll issues', async () => {
  const mock = makeMockServer()
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-rt-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 4 })
    runtime.start()

    assert.ok(API_ENDPOINTS.includes('github/test'))
    assert.ok(API_ENDPOINTS.includes('github/token/set'))
    assert.ok(API_ENDPOINTS.includes('github/repo/upsert'))
    assert.ok(API_ENDPOINTS.includes('github/poll'))
    assert.ok(API_ENDPOINTS.includes('skills/list'))

    // Legacy GitLab configuration that must remain untouched.
    const glTok = await dispatchRpc(runtime, 'gitlab/token/set', { token: 'glpat-legacy-123456' })
    assert.equal(glTok.status.configured, true)
    await dispatchRpc(runtime, 'gitlab/repo/upsert', { repo: 'fan56/dsh-superagent', localPath: dir })
    const glCfg = await dispatchRpc(runtime, 'config/update', {
      gitlabEnabled: false,
      gitlabHost: 'https://gitlab.legacy.example',
      gitlabIssueLabels: 'legacy-label',
    })
    assert.equal(glCfg.settings.gitlabHost, 'https://gitlab.legacy.example')

    const ghTok = await dispatchRpc(runtime, 'github/token/set', { token: 'test-token' })
    assert.equal(ghTok.status.configured, true)
    assert.equal(ghTok.status.mask.includes('test-token'), false)
    assert.equal(ghTok.snapshot.githubTokenConfigured, true)
    assert.equal(ghTok.snapshot.githubTokenMask, ghTok.status.mask)
    assert.equal(statSync(path.join(dir, 'github-token.secret')).mode & 0o777, 0o600)

    const cfg = await dispatchRpc(runtime, 'config/update', {
      githubEnabled: true,
      githubHost: `http://127.0.0.1:${port}`,
      githubScope: 'fan56',
      githubAllowInsecureTls: true,
      githubPollIntervalSec: 25,
      githubIssueLabels: 'superagent',
      githubWatchIssueCreate: true,
      githubWatchIssueComment: true,
      githubRequireLabelOrMention: true,
      notifyGitHubComment: true,
      gitlabGroupScope: 'legacy-group',
    })
    assert.equal(cfg.settings.githubEnabled, true)
    assert.equal(cfg.settings.githubHost, `http://127.0.0.1:${port}`)
    assert.equal(cfg.settings.githubScope, 'fan56')
    assert.equal(cfg.settings.githubPollIntervalSec, 25)
    assert.equal(cfg.settings.gitlabGroupScope, 'legacy-group')

    const upserted = await dispatchRpc(runtime, 'github/repo/upsert', { repo: 'fan56/dsh-superagent', localPath: dir, branch: 'main' })
    assert.equal(upserted.snapshot.githubRepos.length, 1)
    assert.equal(upserted.snapshot.githubRepos[0].provider, 'github')
    assert.equal(upserted.snapshot.gitlabRepos.length, 1)
    assert.equal(upserted.snapshot.gitlabRepos[0].repo, 'fan56/dsh-superagent')

    const toggled = await dispatchRpc(runtime, 'github/repo/toggle', { repo: 'fan56/dsh-superagent' })
    assert.equal(toggled.repo.enabled, false)
    await dispatchRpc(runtime, 'github/repo/toggle', { repo: 'fan56/dsh-superagent', enabled: true })

    const search = await dispatchRpc(runtime, 'github/repos/search', { query: 'dsh' })
    assert.equal(search.projects.length, 1)
    assert.equal(search.projects[0].repo, 'fan56/dsh-superagent')

    const tested = await dispatchRpc(runtime, 'github/test', {})
    assert.equal(tested.result.ok, true)
    assert.equal(tested.result.username, 'octocat')
    assert.equal(tested.snapshot.githubConnection.ok, true)
    assert.equal(tested.snapshot.githubConnection.username, 'octocat')
    assert.equal(tested.snapshot.settings.githubUsername, 'octocat')
    assert.equal(JSON.stringify(tested.snapshot).includes('test-token'), false)

    const poll1 = await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/dsh-superagent' })
    // 4 accepted: #7 issue, #7 comment1, #7 comment2 (untrusted bot), #10 external PR (label no longer implies managed).
    // Filtered: #8 (requireLabelOrMention=true now truly enforced), #9 (marked bot issue).
    assert.equal(poll1.result.pulled, 4)
    assert.equal(poll1.result.errors.length, 0)
    const repoAfter = poll1.snapshot.githubRepos.find(r => r.repo === 'fan56/dsh-superagent')
    assert.equal(repoAfter.status, 'healthy')
    assert.equal(repoAfter.arrived24h, 4)
    assert.equal(poll1.snapshot.githubFiltered.length, 2)
    assert.ok(poll1.snapshot.requests.some(r => r.sourceTrigger?.number === 7))
    assert.equal(poll1.snapshot.tickets.length, 2, '#7 issue + #10 PR tickets; #7 comments fan out without new tickets')
    assert.equal(poll1.snapshot.githubFiltered.some(f => String(f.title).includes('PR #10')), false)
    const poll2 = await dispatchRpc(runtime, 'github/poll', { repo: 'fan56/dsh-superagent' })
    assert.equal(poll2.result.pulled, 0)

    // Restart: settings + tokens survive in a fresh runtime instance.
    const rt2 = new SuperAgentRuntime(createFakeHost().ctx, { stateDir: dir })
    const s2 = rt2.getSettings()
    assert.equal(s2.githubEnabled, true)
    assert.equal(s2.githubHost, `http://127.0.0.1:${port}`)
    assert.equal(s2.githubScope, 'fan56')
    assert.equal(s2.githubPollIntervalSec, 25)
    assert.equal(s2.githubUsername, 'octocat')
    assert.equal(s2.gitlabHost, 'https://gitlab.legacy.example')
    assert.equal(s2.gitlabIssueLabels, 'legacy-label')
    assert.equal(readGitHubToken(dir), 'test-token')
    assert.equal(rt2.store.data.gitlabRepos.length, 1)
    assert.equal(rt2.store.data.githubRepos.length, 1)
    const persisted = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'))
    assert.equal(JSON.stringify(persisted).includes('test-token'), false)
    assert.equal(JSON.stringify(persisted).includes('glpat-legacy-123456'), false)

    const removed = await dispatchRpc(rt2, 'github/repo/remove', { repo: 'fan56/dsh-superagent' })
    assert.equal(removed.snapshot.githubRepos.length, 0)
    await dispatchRpc(rt2, 'github/token/set', { token: '' })
    assert.equal(readGitHubToken(dir), '')
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gitlab provider connection and polling still work through runtime (mock server) with status mapping', async () => {
  const mock = makeMockServer()
  await new Promise(resolve => mock.server.listen(0, '127.0.0.1', resolve))
  const port = mock.server.address().port
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gl-rt-'))
  try {
    const runtime = new SuperAgentRuntime(createFakeHost().ctx, { stateDir: dir, maxConcurrentWorkers: 4 })
    runtime.start()
    await dispatchRpc(runtime, 'gitlab/token/set', { token: 'gl-test-token' })
    await dispatchRpc(runtime, 'config/update', {
      gitlabEnabled: true,
      gitlabHost: `http://127.0.0.1:${port}`,
      gitlabAllowInsecureTls: true,
      gitlabPollIntervalSec: 30,
      gitlabIssueLabels: 'superagent',
    })
    await dispatchRpc(runtime, 'gitlab/repo/upsert', { repo: 'fan56/dsh-superagent', localPath: dir, branch: 'main' })
    const tested = await dispatchRpc(runtime, 'gitlab/test', {})
    assert.equal(tested.result.ok, true)
    assert.equal(tested.result.username, 'gluser')
    assert.equal(tested.snapshot.gitlabConnection.ok, true)

    const poll = await dispatchRpc(runtime, 'gitlab/poll', { repo: 'fan56/dsh-superagent' })
    // gitlabRequireLabelOrMention defaults to false ("理呀"): both #3 (labeled) and #4 (unlabeled) are admitted.
    assert.equal(poll.result.pulled, 2)
    assert.equal(poll.result.errors.length, 0)
    assert.equal(poll.snapshot.gitlabFiltered.length, 0)
    assert.ok(poll.snapshot.requests.some(r => r.sourceTrigger?.number === 3))
    assert.ok(poll.snapshot.requests.some(r => r.sourceTrigger?.number === 4))
    assert.equal(poll.snapshot.githubRepos.length, 0)
  } finally {
    await new Promise(resolve => mock.server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
