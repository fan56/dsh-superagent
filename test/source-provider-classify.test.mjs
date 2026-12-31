import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  SuperAgentRuntime,
  classifyRemoteHost,
  dispatchRpc,
  hostKeyOfHost,
  isLocalCandidateForProvider,
  parseGitLabRemoteUrl,
} from '../lib/index.js'

function createFakeHost() {
  return {
    ctx: {
      get: () => undefined,
      on: () => () => {},
      logger: { info: () => {}, warn: () => {} },
    },
  }
}

function initGitRepo(dir, remote) {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['remote', 'add', 'origin', remote], { cwd: dir, stdio: 'ignore' })
}

test('hostKeyOfHost and classifyRemoteHost distinguish github.com, gitlab.com, configured hosts and unknown hosts', () => {
  const parsed = parseGitLabRemoteUrl('git@github.com:fan56/x.git')
  assert.equal(parsed.host, 'github.com')
  assert.equal(hostKeyOfHost('git@github.com:fan56/x.git'), 'github.com')
  assert.equal(hostKeyOfHost('https://gitlab.com/g/x'), 'gitlab.com')
  assert.equal(hostKeyOfHost('gitlab.corp.internal:8443'), 'gitlab.corp.internal:8443')

  const hosts = { gitlabHost: 'https://gitlab.corp.internal:8443', githubHost: 'https://github.com' }
  assert.equal(classifyRemoteHost(parsed.host, hosts), 'github')
  assert.equal(classifyRemoteHost('gitlab.com', hosts), 'gitlab')
  assert.equal(classifyRemoteHost('gitlab.corp.internal:8443', hosts), 'gitlab')
  assert.equal(classifyRemoteHost('example.com', hosts), 'other')
  assert.equal(classifyRemoteHost('ssh.github.com', hosts), 'other')
  assert.equal(classifyRemoteHost('', hosts), 'unknown')
  assert.equal(classifyRemoteHost(undefined, hosts), 'unknown')

  assert.equal(isLocalCandidateForProvider({ isGit: true, repo: 'a/b', host: 'github.com' }, 'gitlab', hosts), false)
  assert.equal(isLocalCandidateForProvider({ isGit: true, repo: 'a/b', host: 'gitlab.com' }, 'gitlab', hosts), true)
  assert.equal(isLocalCandidateForProvider({ isGit: true, repo: 'a/b' }, 'gitlab', hosts), true)
  assert.equal(isLocalCandidateForProvider({ isGit: false, repo: 'a/b', host: 'gitlab.com' }, 'gitlab', hosts), false)
})

test('mixed local repos stay separated in discovery, provider-aware local search, and upsert routing', async () => {
  const prevHome = process.env.HOME
  const root = mkdtempSync(path.join(tmpdir(), 'sa-provider-mixed-'))
  process.env.HOME = root
  try {
    const glA = path.join(root, 'gl-a')
    const glB = path.join(root, 'gl-b')
    const ghA = path.join(root, 'gh-a')
    const ghB = path.join(root, 'gh-b')
    const sameGl = path.join(root, 'same-gl')
    const sameGh = path.join(root, 'same-gh')
    const plain = path.join(root, 'plain')
    initGitRepo(glA, 'git@gitlab.com:grp/gl-a.git')
    initGitRepo(glB, 'git@corp.gl:team/gl-b.git')
    initGitRepo(ghA, 'git@github.com:fan56/gh-a.git')
    initGitRepo(ghB, 'https://github.com/fan56/gl-a.git')
    initGitRepo(sameGl, 'git@gitlab.com:sameorg/same.git')
    initGitRepo(sameGh, 'git@github.com:sameorg/same.git')
    mkdirSync(plain, { recursive: true })

    const stateDir = path.join(root, 'state')
    const runtime = new SuperAgentRuntime(createFakeHost().ctx, {
      stateDir,
      newProjectRoot: root,
      defaultWorktreeIsolation: false,
    })

    // Default gitlabHost is empty: GitLab discovery must not fall back to every local git repo.
    const glDefault = await runtime.discoverGitLabRepos()
    assert.deepEqual(
      glDefault.map(r => `${r.host}/${r.repo}`).sort(),
      ['gitlab.com/grp/gl-a', 'gitlab.com/sameorg/same'],
    )
    const ghDefault = await runtime.discoverGitHubRepos()
    assert.deepEqual(
      ghDefault.map(r => `${r.host}/${r.repo}`).sort(),
      ['github.com/fan56/gh-a', 'github.com/fan56/gl-a', 'github.com/sameorg/same'],
    )
    assert.equal(ghDefault.some(r => r.host === 'gitlab.com'), false)

    // Configured custom GitLab host: discovery only returns repos on that host.
    runtime.updateSettings({ gitlabHost: 'https://corp.gl' })
    const glConfigured = await runtime.discoverGitLabRepos()
    assert.deepEqual(glConfigured.map(r => `${r.host}/${r.repo}`), ['corp.gl/team/gl-b'])
    const ghStill = await runtime.discoverGitHubRepos()
    assert.deepEqual(
      ghStill.map(r => `${r.host}/${r.repo}`).sort(),
      ['github.com/fan56/gh-a', 'github.com/fan56/gl-a', 'github.com/sameorg/same'],
    )

    // Provider-aware local search never returns the opposite provider's git repos.
    runtime.updateSettings({ gitlabHost: '' })
    const glLocal = (await runtime.searchLocalRepoDirs('', 80, 'gitlab')).filter(d => d.isGit)
    assert.deepEqual(
      glLocal.map(d => `${d.host}/${d.repo}`).sort(),
      ['gitlab.com/grp/gl-a', 'gitlab.com/sameorg/same'],
    )
    const ghLocal = (await runtime.searchLocalRepoDirs('', 80, 'github')).filter(d => d.isGit)
    assert.deepEqual(
      ghLocal.map(d => `${d.host}/${d.repo}`).sort(),
      ['github.com/fan56/gh-a', 'github.com/fan56/gl-a', 'github.com/sameorg/same'],
    )
    const sameGlMatch = ghLocal.find(d => d.repo === 'sameorg/same')
    assert.equal(sameGlMatch.localPath, path.resolve(sameGh))
    assert.notEqual(sameGlMatch.localPath, path.resolve(sameGl))

    // RPC gitlab/local/search keeps only GitLab-host git candidates (non-git dirs may remain for path completion).
    const localSearch = await dispatchRpc(runtime, 'gitlab/local/search', { query: root })
    const gitItems = localSearch.dirs.filter(d => d.isGit)
    assert.ok(gitItems.length >= 1)
    assert.ok(gitItems.every(d => d.host === 'gitlab.com'))
    assert.equal(gitItems.some(d => d.repo === 'fan56/gh-a'), false)
    assert.equal(gitItems.some(d => d.repo === 'grp/gl-a'), true)

    // Upsert guard: a GitHub-origin repo sent through the GitLab endpoint is routed to githubRepos.
    const routed = await dispatchRpc(runtime, 'gitlab/repo/upsert', { repo: 'fan56/gh-a', localPath: ghA })
    assert.equal(routed.provider, 'github')
    assert.equal(routed.routed, true)
    assert.equal(routed.snapshot.gitlabRepos.length, 0)
    assert.deepEqual(
      routed.snapshot.githubRepos.map(r => `${r.repo}:${r.provider}`),
      ['fan56/gh-a:github'],
    )

    // Mixed batch routes GitHub items to githubRepos and GitLab items to gitlabRepos.
    const batch = await dispatchRpc(runtime, 'gitlab/repo/upsert-batch', {
      repos: [
        { repo: 'fan56/gl-a', localPath: ghB },
        { repo: 'grp/gl-a', localPath: glA },
      ],
    })
    assert.equal(batch.count, 2)
    assert.equal(batch.gitlabCount, 1)
    assert.equal(batch.githubCount, 1)
    assert.deepEqual(batch.snapshot.gitlabRepos.map(r => `${r.repo}:${r.provider}`), ['grp/gl-a:gitlab'])
    assert.deepEqual(
      batch.snapshot.githubRepos.map(r => `${r.repo}:${r.provider}`).sort(),
      ['fan56/gh-a:github', 'fan56/gl-a:github'],
    )

    // Manual repo without local origin evidence stays on the requested provider; explicit host routes properly.
    const manual = await dispatchRpc(runtime, 'gitlab/repo/upsert', { repo: 'manual/no-local' })
    assert.equal(manual.snapshot.gitlabRepos.some(r => r.repo === 'manual/no-local' && r.provider === 'gitlab'), true)
    const explicitGh = await dispatchRpc(runtime, 'gitlab/repo/upsert', { repo: 'explicit/on-gh', host: 'https://github.com' })
    assert.equal(explicitGh.snapshot.githubRepos.some(r => r.repo === 'explicit/on-gh' && r.provider === 'github'), true)
    assert.equal(explicitGh.snapshot.gitlabRepos.some(r => r.repo === 'explicit/on-gh'), false)

    // Symmetric guard: GitLab-origin repo sent through GitHub endpoint routes to gitlabRepos.
    const symmetric = await dispatchRpc(runtime, 'github/repo/upsert', { repo: 'grp/from-gh-endpoint', localPath: glA })
    assert.equal(symmetric.provider, 'gitlab')
    assert.equal(symmetric.routed, true)
    assert.equal(symmetric.snapshot.githubRepos.some(r => r.repo === 'grp/from-gh-endpoint'), false)
    assert.equal(symmetric.snapshot.gitlabRepos.some(r => r.repo === 'grp/from-gh-endpoint' && r.provider === 'gitlab'), true)
  } finally {
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(root, { recursive: true, force: true })
  }
})

test('legacy state.json with GitHub repos misplaced in gitlabRepos migrates safely without deleting unproven entries', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'sa-provider-legacy-'))
  try {
    const ghRepoPath = path.join(root, 'old-gh')
    const glRepoPath = path.join(root, 'old-gl')
    const unknownDir = path.join(root, 'not-a-git-dir')
    initGitRepo(ghRepoPath, 'git@github.com:fan56/old-gh.git')
    initGitRepo(glRepoPath, 'git@gitlab.com:grp/old-gl.git')
    mkdirSync(unknownDir, { recursive: true })

    const stateDir = path.join(root, 'state')
    mkdirSync(stateDir, { recursive: true })
    const base = { branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: [] }
    writeFileSync(path.join(stateDir, 'state.json'), JSON.stringify({
      version: 1,
      gitlabRepos: [
        { ...base, repo: 'fan56/old-gh', localPath: ghRepoPath },
        { ...base, repo: 'grp/old-gl', localPath: glRepoPath },
        { ...base, repo: 'manual/no-local', localPath: '' },
        { ...base, repo: 'local/nongit', localPath: unknownDir },
        { ...base, repo: 'fan56/explicit-gh', localPath: '', provider: 'github' },
      ],
      githubRepos: [
        {
          ...base,
          repo: 'fan56/old-gh',
          localPath: ghRepoPath,
          enabled: false,
          status: 'warn',
          statusNote: 'keep-me',
          cursorIso: 'cursor-keep',
          arrived24h: 5,
          filtered24h: 2,
          provider: 'github',
        },
      ],
    }))

    const runtime = new SuperAgentRuntime(createFakeHost().ctx, {
      stateDir,
      newProjectRoot: root,
      defaultWorktreeIsolation: false,
    })
    const snapshot = await dispatchRpc(runtime, 'snapshot', {})

    assert.deepEqual(
      snapshot.gitlabRepos.map(r => `${r.repo}:${r.provider}`).sort(),
      ['grp/old-gl:gitlab', 'local/nongit:gitlab', 'manual/no-local:gitlab'],
    )
    assert.deepEqual(
      snapshot.githubRepos.map(r => `${r.repo}:${r.provider}`).sort(),
      ['fan56/explicit-gh:github', 'fan56/old-gh:github'],
    )
    const deduped = snapshot.githubRepos.find(r => r.repo === 'fan56/old-gh')
    assert.equal(deduped.cursorIso, 'cursor-keep')
    assert.equal(deduped.enabled, false)
    assert.equal(deduped.statusNote, 'keep-me')
    assert.equal(deduped.arrived24h, 5)
    assert.equal(deduped.filtered24h, 2)

    const persisted = JSON.parse(readFileSync(path.join(stateDir, 'state.json'), 'utf8'))
    assert.ok(persisted.gitlabRepos.every(r => r.provider === 'gitlab'))
    assert.ok(persisted.githubRepos.every(r => r.provider === 'github'))
    assert.equal(persisted.gitlabRepos.some(r => r.repo === 'fan56/old-gh'), false)
    assert.equal(persisted.githubRepos.filter(r => r.repo === 'fan56/old-gh').length, 1)
    assert.equal(persisted.gitlabRepos.some(r => r.repo === 'manual/no-local'), true)
    assert.equal(persisted.gitlabRepos.some(r => r.repo === 'local/nongit'), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
