import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  BOT_MARKER,
  commentGitLabIssue,
  createGitLabIssue,
  maskToken,
  matchGitLabReposFuzzy,
  normalizeGitLabHost,
  parseGitLabRemoteUrl,
  pollGitLabRepo,
  readGitLabToken,
  scanLocalGitDirs,
  searchGitLabProjects,
  testGitLabConnection,
  tokenFilePath,
  writeGitLabToken,
} from '../lib/gitlab.js'

test('gitlab host normalization, remote parsing, and fuzzy repo matching', () => {
  assert.equal(normalizeGitLabHost('gitlab.corp.internal/'), 'https://gitlab.corp.internal')
  assert.equal(normalizeGitLabHost('http://127.0.0.1:8080/'), 'http://127.0.0.1:8080')
  assert.deepEqual(
    parseGitLabRemoteUrl('git@gitlab.corp.internal:team-a/sub/alert-service.git'),
    { host: 'gitlab.corp.internal', repo: 'team-a/sub/alert-service' },
  )
  assert.deepEqual(
    parseGitLabRemoteUrl('https://gitlab.corp.internal:8443/team-a/ops-console.git'),
    { host: 'gitlab.corp.internal:8443', repo: 'team-a/ops-console' },
  )

  const repos = [
    { repo: 'team-a/alert-service', localPath: '/tmp/a', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['告警', 'alert'] },
    { repo: 'team-a/ops-console', localPath: '/tmp/b', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['控制台', 'ops'] },
  ]
  assert.deepEqual(matchGitLabReposFuzzy('给告警服务加静默过期提醒', repos).map(r => r.repo), ['team-a/alert-service'])
  assert.equal(matchGitLabReposFuzzy('给服务补链路追踪', repos).length, 0)
})

test('gitlab token secret vault persists with 0600 permissions and masks cleanly', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-gl-tok-'))
  try {
    writeGitLabToken(dir, 'glpat-1234567890abcdef')
    assert.equal(readGitLabToken(dir), 'glpat-1234567890abcdef')
    assert.equal(maskToken('glpat-1234567890abcdef'), 'glpat-...cdef')
    const mode = statSync(tokenFilePath(dir)).mode & 0o777
    assert.equal(mode, 0o600)
    writeGitLabToken(dir, '')
    assert.equal(readGitLabToken(dir), '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gitlab REST client tests connection, creates issue, comments, and suppresses bot echoes on poll', async () => {
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      res.setHeader('content-type', 'application/json')
      if (req.url === '/api/v4/user') {
        assert.equal(req.headers['private-token'], 'test-pat')
        res.end(JSON.stringify({ username: 'devbot', name: 'Dev Bot' }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/v4/projects/team-a%2Falert-service/issues') {
        const parsed = JSON.parse(body)
        assert.ok(parsed.description.includes(BOT_MARKER))
        res.end(JSON.stringify({ iid: 42, title: parsed.title, web_url: 'http://local/issues/42' }))
        return
      }
      if (req.method === 'POST' && req.url === '/api/v4/projects/team-a%2Falert-service/issues/42/notes') {
        const parsed = JSON.parse(body)
        assert.ok(parsed.body.includes(BOT_MARKER))
        res.end(JSON.stringify({ id: 901, body: parsed.body }))
        return
      }
      if (req.url?.startsWith('/api/v4/projects/team-a%2Falert-service/issues?')) {
        res.end(JSON.stringify([
          { iid: 10, title: 'Human task', description: 'Need fix', labels: ['superagent'], author: { username: 'alice' }, web_url: 'http://local/issues/10' },
          { iid: 11, title: 'No label task', description: 'Unrelated chat', labels: [], author: { username: 'bob' }, web_url: 'http://local/issues/11' },
          { iid: 12, title: 'Bot task', description: `Created by agent\n${BOT_MARKER}`, labels: ['superagent'], author: { username: 'devbot' }, web_url: 'http://local/issues/12' },
        ]))
        return
      }
      if (req.url?.includes('/issues/10/notes')) {
        res.end(JSON.stringify([
          { id: 1, body: `Done!\n${BOT_MARKER}`, author: { username: 'devbot' } },
          { id: 2, body: 'Please also check timeout @devbot', author: { username: 'alice' } },
        ]))
        return
      }
      if (req.url?.includes('/notes')) {
        res.end(JSON.stringify([]))
        return
      }
      res.statusCode = 404
      res.end(JSON.stringify({ message: 'not found' }))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const opts = { host: `http://127.0.0.1:${addr.port}`, authMode: 'token', token: 'test-pat' }
  try {
    const conn = await testGitLabConnection(opts)
    assert.equal(conn.ok, true)
    assert.equal(conn.username, 'devbot')

    const issue = await createGitLabIssue(opts, 'team-a/alert-service', { title: 'Add alert', description: 'Details', labels: ['superagent'] })
    assert.equal(issue.iid, 42)

    const note = await commentGitLabIssue(opts, 'team-a/alert-service', 42, 'Finished summary')
    assert.equal(note.id, 901)

    const seen = new Set()
    const polled = await pollGitLabRepo(
      opts,
      { repo: 'team-a/alert-service', localPath: '/tmp', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: [] },
      { watchIssueCreate: true, watchIssueComment: true, requireLabelOrMention: true, globalLabels: 'superagent', username: 'devbot' },
      k => seen.has(k),
    )
    assert.equal(polled.accepted.length, 2) // Issue #10 + alice comment #2
    assert.equal(polled.accepted[0].kind, 'issue_created')
    assert.equal(polled.accepted[1].kind, 'issue_comment')
    assert.equal(polled.filtered.length, 3) // Issue #11 no label + Issue #12 bot + note #1 bot echo
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('searchGitLabProjects supports empty membership listing and search query', async () => {
  const seenUrls = []
  const server = http.createServer((req, res) => {
    seenUrls.push(req.url)
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify([
      {
        id: 101,
        path_with_namespace: 'team-a/alert-service',
        name: 'alert-service',
        description: 'Alerting backend',
        default_branch: 'main',
        ssh_url_to_repo: 'git@gitlab.local:team-a/alert-service.git',
        http_url_to_repo: 'https://gitlab.local/team-a/alert-service.git',
        web_url: 'https://gitlab.local/team-a/alert-service',
      },
    ]))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const opts = { host: `http://127.0.0.1:${addr.port}`, authMode: 'token', token: 'test-pat' }
  try {
    const mine = await searchGitLabProjects(opts, '')
    assert.equal(mine.length, 1)
    assert.equal(mine[0].repo, 'team-a/alert-service')
    assert.ok(seenUrls[0].includes('membership=true'))

    const searched = await searchGitLabProjects(opts, 'alert')
    assert.equal(searched.length, 1)
    assert.ok(seenUrls[1].includes('search=alert'))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('scanLocalGitDirs discovers git repos with remotes and completes path prefixes', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sa-scan-'))
  try {
    const repoA = path.join(root, 'alert-service')
    const plainB = path.join(root, 'alpha-notes')
    const hiddenC = path.join(root, '.hidden-dir')
    mkdirSync(repoA, { recursive: true })
    mkdirSync(plainB, { recursive: true })
    mkdirSync(hiddenC, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoA })
    execFileSync('git', ['remote', 'add', 'origin', 'git@gitlab.corp.internal:team-a/alert-service.git'], { cwd: repoA })

    const all = await scanLocalGitDirs({ roots: [root], hostFilter: 'https://gitlab.corp.internal' })
    assert.equal(all.length, 2)
    assert.equal(all[0].localPath, path.resolve(repoA))
    assert.equal(all[0].isGit, true)
    assert.equal(all[0].repo, 'team-a/alert-service')
    assert.equal(all[0].host, 'gitlab.corp.internal')
    assert.equal(all[1].localPath, path.resolve(plainB))
    assert.equal(all[1].isGit, false)

    const byPrefix = await scanLocalGitDirs({ roots: [], query: path.join(root, 'al') })
    assert.equal(byPrefix.length, 2)
    assert.equal(byPrefix[0].repo, 'team-a/alert-service')

    const byContainerDir = await scanLocalGitDirs({ roots: [], query: root })
    assert.equal(byContainerDir.length, 2)
    assert.equal(byContainerDir[0].repo, 'team-a/alert-service')
    assert.equal(byContainerDir[0].localPath, path.resolve(repoA))

    const byText = await scanLocalGitDirs({ roots: [root], query: 'team-a/alert' })
    assert.equal(byText.length, 1)
    assert.equal(byText[0].name, 'alert-service')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('matchGitLabReposFuzzy ignores shared org/prefix noise across many repos', () => {
  const repos = [
    { repo: 'fan56/dsh-superagent', localPath: '/tmp/1', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['fan56', 'dsh', 'superagent'] },
    { repo: 'fan56/dsh-cron', localPath: '/tmp/2', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['fan56', 'dsh', 'cron'] },
    { repo: 'fan56/dsh-dcp', localPath: '/tmp/3', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['fan56', 'dsh', 'dcp'] },
    { repo: 'fan56/dsh-opentui', localPath: '/tmp/4', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['fan56', 'dsh', 'opentui'] },
    { repo: 'fan56/dsh-voice', localPath: '/tmp/5', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['fan56', 'dsh', 'voice'] },
    { repo: 'fan56/fun-agent', localPath: '/tmp/6', branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['fan56', 'fun', 'agent'] },
  ]
  assert.deepEqual(
    matchGitLabReposFuzzy('优化 dsh-superagent 的自然语言识别', repos).map(r => r.repo),
    ['fan56/dsh-superagent'],
  )
  assert.equal(matchGitLabReposFuzzy('看一下 dsh 插件最近的情况', repos).length, 0)
  assert.equal(matchGitLabReposFuzzy('给 fan56 仓库补文档', repos).length, 0)
})

test('matchGitLabReposFuzzy matches GitHub repo shapes in a mixed monitored pool', () => {
  const mk = (repo, aliases, provider) => ({
    repo, provider, localPath: `/tmp/${repo.replace(/\W+/g, '_')}`, branch: 'main', enabled: true,
    status: 'healthy', arrived24h: 0, filtered24h: 0, aliases,
  })
  const pool = [
    mk('docs', ['docs'], 'gitlab'),
    mk('fan56/dsh-topics-memory', ['fan56', 'dsh', 'topics', 'memory'], 'gitlab'),
    mk('fan56/skills', ['fan56', 'skills'], 'gitlab'),
    mk('fan56/dsh-superagent', ['fan56', 'dsh', 'superagent'], 'github'),
  ]
  assert.deepEqual(
    matchGitLabReposFuzzy('重构一下 dsh-SuperAgent 的 UI', pool).map(r => r.repo),
    ['fan56/dsh-superagent'],
  )
  assert.deepEqual(
    matchGitLabReposFuzzy('重构 SuperAgent 的 UI', pool).map(r => r.repo),
    ['fan56/dsh-superagent'],
  )
  assert.equal(matchGitLabReposFuzzy('随便聊聊整体架构演进方向', pool).length, 0)
})
