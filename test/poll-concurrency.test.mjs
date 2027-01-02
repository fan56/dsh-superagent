import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'
import { resolveSettings } from '../lib/config.js'
import { githubApiRequest, resetGitHubRateLimitCooldown } from '../lib/github.js'
import { gitlabApiRequest, resetGitLabRateLimitCooldown } from '../lib/gitlab.js'
import { createMockRuntimeHost } from './helpers/test-fixtures.mjs'

function json(res, status, body, headers = {}) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  for (const [key, value] of Object.entries(headers)) res.setHeader(key, value)
  res.end(JSON.stringify(body))
}

async function listen(handler) {
  const server = http.createServer(handler)
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { server, host: `http://127.0.0.1:${port}` }
}

async function close(server) {
  await new Promise(resolve => server.close(resolve))
}

function ghMonitor(repo) {
  return {
    provider: 'github',
    repo,
    localPath: '',
    branch: 'main',
    enabled: true,
    status: 'healthy',
    arrived24h: 0,
    filtered24h: 0,
    aliases: [],
  }
}

function glMonitor(repo) {
  return {
    provider: 'gitlab',
    repo,
    localPath: '',
    branch: 'main',
    enabled: true,
    status: 'healthy',
    arrived24h: 0,
    filtered24h: 0,
    aliases: [],
  }
}

test('poll concurrency defaults to 5 and clamps to 1-50 per source', () => {
  const defaults = resolveSettings({})
  assert.equal(defaults.githubPollConcurrency, 5)
  assert.equal(defaults.gitlabPollConcurrency, 5)

  const zeros = resolveSettings({ githubPollConcurrency: 0, gitlabPollConcurrency: -2 })
  assert.equal(zeros.githubPollConcurrency, 1)
  assert.equal(zeros.gitlabPollConcurrency, 1)

  const high = resolveSettings({ githubPollConcurrency: 51, gitlabPollConcurrency: 999 })
  assert.equal(high.githubPollConcurrency, 50)
  assert.equal(high.gitlabPollConcurrency, 50)

  assert.equal(resolveSettings({ githubPollConcurrency: 7.9 }).githubPollConcurrency, 7)
  assert.equal(resolveSettings({ githubPollConcurrency: 'abc' }).githubPollConcurrency, 5)
  assert.equal(resolveSettings({ githubPollConcurrency: NaN }).githubPollConcurrency, 5)

  const mixed = resolveSettings({ githubPollConcurrency: 12 })
  assert.equal(mixed.githubPollConcurrency, 12)
  assert.equal(mixed.gitlabPollConcurrency, 5)
})

test('poll concurrency settings are accepted by config/update and persist across restart', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-conc-cfg-'))
  const rt = new SuperAgentRuntime(createMockRuntimeHost().ctx, { stateDir: dir })
  let rt2
  try {
    const res = await dispatchRpc(rt, 'config/update', { githubPollConcurrency: 12, gitlabPollConcurrency: 0 })
    assert.equal(res.settings.githubPollConcurrency, 12)
    assert.equal(res.settings.gitlabPollConcurrency, 1)

    rt2 = new SuperAgentRuntime(createMockRuntimeHost().ctx, { stateDir: dir })
    assert.equal(rt2.getSettings().githubPollConcurrency, 12)
    assert.equal(rt2.getSettings().gitlabPollConcurrency, 1)
  } finally {
    rt.stop()
    rt2?.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GitHub poll worker pool bounds concurrency, keeps single-flight, and isolates repo errors', async () => {
  const state = { inFlight: 0, maxInFlight: 0 }
  const { server, host } = await listen((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const issueMatch = /^\/api\/v3\/repos\/([^/]+\/[^/]+)\/issues$/.exec(url.pathname)
    if (req.method === 'GET' && issueMatch) {
      const repo = issueMatch[1]
      state.inFlight++
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight)
      setTimeout(() => {
        state.inFlight--
        if (repo === 'fail/repo') json(res, 500, { message: 'boom' })
        else json(res, 200, [])
      }, 40)
      return
    }
    if (req.method === 'GET' && /^\/api\/v3\/repos\/[^/]+\/[^/]+\/pulls$/.test(url.pathname)) {
      json(res, 200, [])
      return
    }
    json(res, 404, { message: 'not found' })
  })
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gh-conc-'))
  const rt = new SuperAgentRuntime(createMockRuntimeHost().ctx, {
    stateDir: dir,
    githubEnabled: true,
    githubHost: host,
    githubPollIntervalSec: 30,
  })
  try {
    rt.setGitHubToken('test-token')
    rt.store.data.githubRepos = Array.from({ length: 8 }, (_, i) => ghMonitor(`o/r${i + 1}`))
    rt.store.save()

    assert.equal(rt.getSettings().githubPollConcurrency, 5)
    const first = rt.pollGitHubNow()
    const overlap = await rt.pollGitHubNow()
    assert.deepEqual(overlap, { pulled: 0, filtered: 0, errors: [] })
    const r1 = await first
    assert.equal(r1.errors.length, 0)
    assert.equal(state.maxInFlight, 5)

    state.maxInFlight = 0
    rt.updateSettings({ githubPollConcurrency: 3 })
    await rt.pollGitHubNow()
    assert.equal(state.maxInFlight, 3)

    state.maxInFlight = 0
    rt.updateSettings({ githubPollConcurrency: 1 })
    await rt.pollGitHubNow()
    assert.equal(state.maxInFlight, 1)

    rt.updateSettings({ githubPollConcurrency: 8 })
    rt.store.data.githubRepos = [ghMonitor('fail/repo'), ghMonitor('o/a'), ghMonitor('o/b')]
    state.maxInFlight = 0
    const mix = await rt.pollGitHubNow()
    assert.equal(mix.errors.length, 1)
    assert.match(mix.errors[0], /^fail\/repo: .*HTTP 500/)
    const failMon = rt.store.data.githubRepos.find(r => r.repo === 'fail/repo')
    assert.equal(failMon.status, 'warn')
    assert.match(String(failMon.statusNote), /500/)
    for (const monitor of rt.store.data.githubRepos.filter(r => r.repo !== 'fail/repo')) {
      assert.equal(monitor.status, 'healthy')
    }
  } finally {
    rt.stop()
    await close(server)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GitLab poll worker pool bounds concurrency and defaults to 5', async () => {
  const state = { inFlight: 0, maxInFlight: 0 }
  const { server, host } = await listen((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const issuesMatch = /^\/api\/v4\/projects\/[^/]+\/issues$/.exec(url.pathname)
    if (req.method === 'GET' && issuesMatch) {
      state.inFlight++
      state.maxInFlight = Math.max(state.maxInFlight, state.inFlight)
      setTimeout(() => {
        state.inFlight--
        json(res, 200, [])
      }, 40)
      return
    }
    if (req.method === 'GET' && /^\/api\/v4\/projects\/[^/]+\/merge_requests$/.test(url.pathname)) {
      json(res, 200, [])
      return
    }
    json(res, 404, { message: 'not found' })
  })
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gl-conc-'))
  const rt = new SuperAgentRuntime(createMockRuntimeHost().ctx, {
    stateDir: dir,
    gitlabEnabled: true,
    gitlabHost: host,
    gitlabPollIntervalSec: 30,
  })
  try {
    rt.setGitLabToken('gl-test-token')
    rt.store.data.gitlabRepos = Array.from({ length: 8 }, (_, i) => glMonitor(`g/r${i + 1}`))
    rt.store.save()

    assert.equal(rt.getSettings().gitlabPollConcurrency, 5)
    await rt.pollGitLabNow()
    assert.equal(state.maxInFlight, 5)

    state.maxInFlight = 0
    rt.updateSettings({ gitlabPollConcurrency: 2 })
    await rt.pollGitLabNow()
    assert.equal(state.maxInFlight, 2)
  } finally {
    rt.stop()
    await close(server)
    rmSync(dir, { recursive: true, force: true })
  }
})

test('GitHub/GitLab rate-limit responses honor Retry-After, share cooldown, and retry GET only', async () => {
  const counters = new Map()
  const arrivals = []
  const responseTimes = []
  const { server, host } = await listen((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const key = `${req.method} ${url.pathname}`
    const n = (counters.get(key) ?? 0) + 1
    counters.set(key, n)
    if (url.pathname === '/api/v3/rate/retry-429') {
      if (n === 1) return json(res, 429, { message: 'slow down' }, { 'retry-after': '0' })
      return json(res, 200, { ok: true })
    }
    if (url.pathname === '/api/v3/rate/retry-403') {
      if (n === 1) {
        return json(res, 403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0', 'retry-after': '0' })
      }
      return json(res, 200, { ok: true })
    }
    if (url.pathname === '/api/v3/rate/plain-403') {
      return json(res, 403, { message: 'Forbidden' })
    }
    if (url.pathname === '/api/v3/rate/post-429') {
      return json(res, 429, { message: 'slow down' }, { 'retry-after': '0' })
    }
    if (url.pathname === '/api/v4/rate/retry-429') {
      if (n === 1) return json(res, 429, { message: 'slow down' }, { 'retry-after': '0' })
      return json(res, 200, { ok: true })
    }
    if (url.pathname === '/api/v3/rate/shared') {
      arrivals.push(Date.now())
      if (n <= 2) {
        responseTimes.push(Date.now())
        return json(res, 429, { message: 'slow down' }, { 'retry-after': '1' })
      }
      return json(res, 200, { ok: true })
    }
    json(res, 404, { message: 'not found' })
  })
  const ghOpts = { host, token: 'test-token' }
  const glOpts = { host, token: 'test-token', authMode: 'token' }
  resetGitHubRateLimitCooldown()
  resetGitLabRateLimitCooldown()
  try {
    assert.deepEqual(await githubApiRequest(ghOpts, 'GET', '/rate/retry-429'), { ok: true })
    assert.equal(counters.get('GET /api/v3/rate/retry-429'), 2)

    assert.deepEqual(await githubApiRequest(ghOpts, 'GET', '/rate/retry-403'), { ok: true })
    assert.equal(counters.get('GET /api/v3/rate/retry-403'), 2)

    await assert.rejects(
      () => githubApiRequest(ghOpts, 'GET', '/rate/plain-403'),
      /GitHub API HTTP 403: Forbidden/,
    )
    assert.equal(counters.get('GET /api/v3/rate/plain-403'), 1)

    await assert.rejects(
      () => githubApiRequest(ghOpts, 'POST', '/rate/post-429', {}),
      /GitHub API HTTP 429/,
    )
    assert.equal(counters.get('POST /api/v3/rate/post-429'), 1)

    assert.deepEqual(await gitlabApiRequest(glOpts, 'GET', 'rate/retry-429'), { ok: true })
    assert.equal(counters.get('GET /api/v4/rate/retry-429'), 2)

    const [a, b] = await Promise.all([
      githubApiRequest(ghOpts, 'GET', '/rate/shared'),
      githubApiRequest(ghOpts, 'GET', '/rate/shared'),
    ])
    assert.deepEqual(a, { ok: true })
    assert.deepEqual(b, { ok: true })
    assert.equal(arrivals.length, 4)
    assert.ok(arrivals[2] - responseTimes[0] >= 900, `retry 1 waited only ${arrivals[2] - responseTimes[0]}ms`)
    assert.ok(arrivals[3] - responseTimes[0] >= 900, `retry 2 waited only ${arrivals[3] - responseTimes[0]}ms`)
  } finally {
    resetGitHubRateLimitCooldown()
    resetGitLabRateLimitCooldown()
    await close(server)
  }
})

test('built client bundle exposes the poll concurrency input and settings keys', () => {
  const src = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  assert.ok(src.includes('source-poll-concurrency'))
  assert.ok(src.includes('githubPollConcurrency'))
  assert.ok(src.includes('gitlabPollConcurrency'))
})
