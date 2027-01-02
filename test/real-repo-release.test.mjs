// T-34: controlled real-repository release under merge_and_release / releaseOnly auth.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  dispatchRpc, grantMergeAuthorization, parseMergeAuthorizationIntent, checkWorkerCommandWithAccess,
} from '../lib/index.js'
import {
  createFakeHost, createMockGitHub, createMockGitLab, listen, close, bootRuntime, makeTicket,
} from './independent-t20-helpers.mjs'

test('pure release intent parses as releaseOnly; merge intents and negations stay unchanged', () => {
  assert.deepEqual(parseMergeAuthorizationIntent('release 呀'), { scope: 'merge_and_release', releaseOnly: true })
  assert.deepEqual(parseMergeAuthorizationIntent('发版'), { scope: 'merge_and_release', releaseOnly: true })
  for (const s of ['先别发版', '不要发布', '要不要发版？']) {
    assert.equal(parseMergeAuthorizationIntent(s), undefined, s)
  }
  assert.deepEqual(parseMergeAuthorizationIntent('合并'), { scope: 'merge' })
  assert.deepEqual(parseMergeAuthorizationIntent('合并并发版'), { scope: 'merge_and_release' })
})

test('releaseOnly authorization releases an already-merged PR once via provider tag/release and stays idempotent on re-grant', async () => {
  const repo = 'fan56/real-release-repo'
  const workspaceDir = mkdtempSync(path.join(tmpdir(), 'sa-rrr-ws-'))
  writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'local-ws', version: '9.9.9' }, null, 2))
  const mergedPull = {
    title: 'already merged feature',
    state: 'closed',
    merged_at: '2027-01-02T10:00:00Z',
    merged: true,
    merge_commit_sha: 'merge_sha_70',
    headBranch: 'sa/t-70-x',
    body: 'Fix\n<!-- dsh-superagent:ticket=T-70 -->',
    author: 'fan56', headSha: 'h70', headRepo: repo,
  }
  const mock = createMockGitHub({ packageVersion: '0.2.0', pulls: { 70: mergedPull } })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo], withWorkspace: false })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_rrr', name: 'real-release-repo', cwd: workspaceDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 1, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertTicket(makeTicket({
      id: 'T-70', title: 'release merged PR', repos: [repo], writeAccess: true,
      origin: { requestId: 'r70', provider: 'chat' },
      ownPrs: [{
        provider: 'github', host: new URL(base).host, repo, number: 70,
        url: `${base}/${repo}/pull/70`, branch: 'sa/t-70-x', headSha: 'h70',
        title: mergedPull.title, author: 'fan56', state: 'merged', draft: false,
        mergeable: true, claimedAt: 1, ciState: 'success',
      }],
    }))
    const res = await dispatchRpc(runtime, 'ticket/merge-authorize', {
      ticketId: 'T-70', scope: 'merge_and_release', releaseOnly: true,
      targetPrs: [{ repo, number: 70 }], quote: '发版',
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(mock.state.merges.length, 0, 'releaseOnly must never merge')
    assert.equal(mock.state.releases.length, 1)
    assert.equal(mock.state.releases[0].tag, 'v0.2.0')
    assert.equal(mock.state.releases[0].targetCommitish, 'merge_sha_70')
    assert.ok((res.released ?? []).includes('v0.2.0'), JSON.stringify(res))
    const t = runtime.store.getTicket('T-70')
    assert.equal(t.mergeAuthorization.releaseOnly, true)
    assert.equal(t.mergeAuthorization.releaseProgress['fan56/real-release-repo#70']?.status, 'released')
    assert.equal(JSON.parse(readFileSync(path.join(workspaceDir, 'package.json'), 'utf8')).version, '9.9.9', 'local package.json untouched')

    await dispatchRpc(runtime, 'ticket/merge-authorize', {
      ticketId: 'T-70', scope: 'merge_and_release', releaseOnly: true,
      targetPrs: [{ repo, number: 70 }], quote: '发版',
    })
    assert.equal(mock.state.releases.length, 1, 're-grant must not release the same PR twice')
    await runtime.processMergeAuthorization('T-70')
    assert.equal(mock.state.releases.length, 1, 'repeated processing must not release twice')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true }); rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('releaseOnly authorization refuses to merge an open PR', async () => {
  const repo = 'fan56/real-release-repo'
  const workspaceDir = mkdtempSync(path.join(tmpdir(), 'sa-rrr-ws-'))
  writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'local-ws', version: '9.9.9' }, null, 2))
  const mock = createMockGitHub({
    packageVersion: '0.2.0',
    pulls: {
      71: {
        title: 'still open', state: 'open', headBranch: 'sa/t-71-x',
        body: 'Fix\n<!-- dsh-superagent:ticket=T-71 -->',
        author: 'fan56', headSha: 'h71', headRepo: repo,
      },
    },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo], withWorkspace: false })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_rrr', name: 'real-release-repo', cwd: workspaceDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 1, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertTicket(makeTicket({
      id: 'T-71', title: 'open PR releaseOnly refused', repos: [repo], writeAccess: true,
      origin: { requestId: 'r71', provider: 'chat' },
      ownPrs: [{
        provider: 'github', host: new URL(base).host, repo, number: 71,
        url: `${base}/${repo}/pull/71`, branch: 'sa/t-71-x', headSha: 'h71',
        title: 'still open', author: 'fan56', state: 'open', draft: false,
        mergeable: true, claimedAt: 1, ciState: 'success',
      }],
    }))
    const res = await dispatchRpc(runtime, 'ticket/merge-authorize', {
      ticketId: 'T-71', scope: 'merge_and_release', releaseOnly: true,
      targetPrs: [{ repo, number: 71 }], quote: '发版',
    })
    assert.equal(res.ok, false)
    assert.equal(mock.state.merges.length, 0, 'releaseOnly must never merge an open PR')
    assert.equal(mock.state.releases.length, 0)
    assert.ok((res.blocked ?? []).some(x => /releaseOnly/.test(String(x))), JSON.stringify(res))
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true }); rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('merge-only authorization merges an open real-repo PR without creating any release', async () => {
  const repo = 'fan56/real-release-repo'
  const workspaceDir = mkdtempSync(path.join(tmpdir(), 'sa-rrr-ws-'))
  writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'local-ws', version: '9.9.9' }, null, 2))
  const mock = createMockGitHub({
    packageVersion: '0.2.0',
    pulls: {
      72: {
        title: 'merge only', state: 'open', headBranch: 'sa/t-72-x',
        body: 'Fix\n<!-- dsh-superagent:ticket=T-72 -->',
        author: 'fan56', headSha: 'h72', headRepo: repo,
      },
    },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo], withWorkspace: false })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_rrr', name: 'real-release-repo', cwd: workspaceDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 1, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertTicket(makeTicket({
      id: 'T-72', title: 'merge only', repos: [repo], writeAccess: true,
      origin: { requestId: 'r72', provider: 'chat' },
      ownPrs: [{
        provider: 'github', host: new URL(base).host, repo, number: 72,
        url: `${base}/${repo}/pull/72`, branch: 'sa/t-72-x', headSha: 'h72',
        title: 'merge only', author: 'fan56', state: 'open', draft: false,
        mergeable: true, claimedAt: 1, ciState: 'success',
      }],
    }))
    const res = await dispatchRpc(runtime, 'ticket/merge-authorize', {
      ticketId: 'T-72', scope: 'merge', targetPrs: [{ repo, number: 72 }], quote: '合并',
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.deepEqual(res.merged, ['fan56/real-release-repo#72'])
    assert.equal(mock.state.merges.length, 1)
    assert.equal(mock.state.releases.length, 0, 'merge-only must not release')
    assert.equal(JSON.parse(readFileSync(path.join(workspaceDir, 'package.json'), 'utf8')).version, '9.9.9')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true }); rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('Worker shell guard still blocks raw tag creation, tag push and gh release creation', () => {
  assert.equal(checkWorkerCommandWithAccess('git tag -a v1.0.0 -m x', true).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('git push origin v1.0.0', true).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('gh release create v1.0.0', true).allowed, false)
})

test('superagent_request_merge compensates a consumed pending release under merge_and_release auth and stays idempotent', async () => {
  const repo = 'fan56/real-release-repo'
  const workspaceDir = mkdtempSync(path.join(tmpdir(), 'sa-rrr-ws-'))
  writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'local-ws', version: '9.9.9' }, null, 2))
  const mock = createMockGitHub({
    packageVersion: '0.2.0',
    pulls: {
      80: {
        title: 'request merge compensation', state: 'open', headBranch: 'sa/t-80-x',
        body: 'Fix\n<!-- dsh-superagent:ticket=T-80 -->',
        author: 'fan56', headSha: 'h80', headRepo: repo,
      },
    },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo], withWorkspace: false })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_rrr', name: 'real-release-repo', cwd: workspaceDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 1, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertTicket(makeTicket({
      id: 'T-80', title: 'request merge compensation', repos: [repo], writeAccess: true,
      origin: { requestId: 'r80', provider: 'chat' },
    }))
    const started = await runtime.startTicketWorker(runtime.store.getTicket('T-80'))
    assert.equal(started.ok, true, JSON.stringify(started))
    const sess = runtime.store.data.sessions.find(s => s.ticketId === 'T-80')
    const mergeTool = host.toolsByAgent.get(sess.id)?.defs.get('superagent_request_merge')
    assert.ok(mergeTool, 'superagent_request_merge tool bound')
    const claim = await runtime.reportTicketProgress({
      ticketId: 'T-80', state: 'ready', summary: 'ready, tests pass', prs: [{ repo, number: 80 }],
    })
    assert.equal(claim.claimed?.[0]?.ok, true, JSON.stringify(claim.claimed))
    assert.ok(runtime.store.getTicket('T-80').ownPrs.some(p => p.number === 80))
    const mergeRes = await dispatchRpc(runtime, 'ticket/merge-authorize', {
      ticketId: 'T-80', scope: 'merge', targetPrs: [{ repo, number: 80 }], quote: '合并',
    })
    assert.equal(mergeRes.ok, true, JSON.stringify(mergeRes))
    assert.equal(mock.state.merges.length, 1)
    assert.equal(mock.state.releases.length, 0)
    let t = runtime.store.getTicket('T-80')
    assert.ok(t.mergeAuthorization.consumedPrs?.some(c => c.repo === repo && c.number === 80))
    grantMergeAuthorization(t, {
      grantedBy: 'user', quote: '合并并发版', scope: 'merge_and_release',
      targetPrs: [{ repo, number: 80 }], now: Date.now(),
    })
    runtime.store.upsertTicket(t)
    runtime.store.save()
    const suppressed = await runtime.processMergeAuthorization('T-80', { releaseOverride: false })
    assert.equal(suppressed.ok, true, JSON.stringify(suppressed))
    assert.equal(mock.state.releases.length, 0, 'release must be suppressed before the tool call')
    t = runtime.store.getTicket('T-80')
    assert.equal(t.mergeAuthorization.scope, 'merge_and_release')
    assert.equal(t.mergeAuthorization.releaseProgress['fan56/real-release-repo#80']?.status, 'pending')
    assert.ok(t.mergeAuthorization.consumedPrs?.some(c => c.repo === repo && c.number === 80))
    // authorizationCovers is false (target consumed); the new releaseOnConsumedTarget branch permits release:true.
    const toolRes = await mergeTool.execute({ repo, number: 80, release: true })
    assert.equal(toolRes.ok, true, JSON.stringify(toolRes))
    assert.ok((toolRes.released ?? []).includes('v0.2.0'), JSON.stringify(toolRes))
    assert.equal(mock.state.merges.length, 1, 'compensation must not merge again')
    assert.equal(mock.state.releases.length, 1, 'compensation creates exactly one release')
    assert.equal(mock.state.releases[0].tag, 'v0.2.0')
    assert.equal(mock.state.releases[0].targetCommitish, 'merge_sha_80')
    assert.equal(JSON.parse(readFileSync(path.join(workspaceDir, 'package.json'), 'utf8')).version, '9.9.9')
    const again = await mergeTool.execute({ repo, number: 80, release: true })
    assert.equal(again.ok, false)
    assert.equal(mock.state.releases.length, 1)
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true }); rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('superagent_request_merge rejects release:true when the authorization scope is merge-only', async () => {
  const repo = 'fan56/real-release-repo'
  const workspaceDir = mkdtempSync(path.join(tmpdir(), 'sa-rrr-ws-'))
  writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'local-ws', version: '9.9.9' }, null, 2))
  const mock = createMockGitHub({
    packageVersion: '0.2.0',
    pulls: {
      81: {
        title: 'merge only request', state: 'open', headBranch: 'sa/t-81-x',
        body: 'Fix\n<!-- dsh-superagent:ticket=T-81 -->',
        author: 'fan56', headSha: 'h81', headRepo: repo,
      },
    },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo], withWorkspace: false })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_rrr', name: 'real-release-repo', cwd: workspaceDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 1, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertTicket(makeTicket({
      id: 'T-81', title: 'merge only request', repos: [repo], writeAccess: true,
      origin: { requestId: 'r81', provider: 'chat' },
    }))
    const started = await runtime.startTicketWorker(runtime.store.getTicket('T-81'))
    assert.equal(started.ok, true, JSON.stringify(started))
    const sess = runtime.store.data.sessions.find(s => s.ticketId === 'T-81')
    const mergeTool = host.toolsByAgent.get(sess.id)?.defs.get('superagent_request_merge')
    assert.ok(mergeTool, 'superagent_request_merge tool bound')
    const claim = await runtime.reportTicketProgress({
      ticketId: 'T-81', state: 'ready', summary: 'ready, tests pass', prs: [{ repo, number: 81 }],
    })
    assert.equal(claim.claimed?.[0]?.ok, true, JSON.stringify(claim.claimed))
    const mergeRes = await dispatchRpc(runtime, 'ticket/merge-authorize', {
      ticketId: 'T-81', scope: 'merge', targetPrs: [{ repo, number: 81 }], quote: '合并',
    })
    assert.equal(mergeRes.ok, true, JSON.stringify(mergeRes))
    assert.equal(mock.state.merges.length, 1)
    assert.equal(mock.state.releases.length, 0)
    const toolRes = await mergeTool.execute({ repo, number: 81, release: true })
    assert.equal(toolRes.ok, false)
    assert.match(String(toolRes.error ?? ''), /release is not authorized/)
    assert.equal(mock.state.releases.length, 0, 'merge-only scope must never release')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true }); rmSync(workspaceDir, { recursive: true, force: true })
  }
})

test('GitLab real-repo releaseOnly authorization creates a provider release at the merge commit and merge-only does not release', async () => {
  const glRepo = 'fan56/real-release-repo'
  const workspaceDir = mkdtempSync(path.join(tmpdir(), 'sa-rrr-ws-'))
  writeFileSync(path.join(workspaceDir, 'package.json'), JSON.stringify({ name: 'local-ws', version: '9.9.9' }, null, 2))
  const mock = createMockGitLab({
    packageVersion: '0.2.0',
    mrs: {
      5: {
        title: 'GL merged MR', state: 'merged', source_branch: 'sa/t-83-x',
        description: 'Fix\n<!-- dsh-superagent:ticket=T-83 -->', author: { username: 'fan56' },
      },
      6: {
        title: 'GL merged MR merge-only', state: 'merged', source_branch: 'sa/t-84-x',
        description: 'Fix\n<!-- dsh-superagent:ticket=T-84 -->', author: { username: 'fan56' },
      },
    },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { gitlabBase: base, gitlabRepos: [glRepo], withWorkspace: false })
  try {
    runtime.store.upsertWorkspace({
      id: 'ws_rrr', name: 'real-release-repo', cwd: workspaceDir, description: '', tags: [],
      defaultOrchestrator: false, maxConcurrency: 1, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    const hostKey = new URL(base).host
    const ownPr = (number) => ({
      provider: 'gitlab', host: hostKey, repo: glRepo, number,
      url: `${base}/${glRepo}/-/merge_requests/${number}`, branch: `sa/t-8${number}-x`, headSha: `mr_sha_${number}`,
      title: `GL merged MR ${number}`, author: 'fan56', state: 'merged', draft: false,
      mergeable: true, claimedAt: 1, ciState: 'success',
    })
    runtime.store.upsertTicket(makeTicket({
      id: 'T-83', title: 'GL releaseOnly', repos: [glRepo], writeAccess: true,
      repoScopes: [{ provider: 'gitlab', host: hostKey, repo: glRepo }],
      origin: { requestId: 'r83', provider: 'chat' },
      ownPrs: [ownPr(5)],
    }))
    runtime.store.upsertTicket(makeTicket({
      id: 'T-84', title: 'GL merge-only', repos: [glRepo], writeAccess: true,
      repoScopes: [{ provider: 'gitlab', host: hostKey, repo: glRepo }],
      origin: { requestId: 'r84', provider: 'chat' },
      ownPrs: [ownPr(6)],
    }))
    const res = await dispatchRpc(runtime, 'ticket/merge-authorize', {
      ticketId: 'T-83', scope: 'merge_and_release', releaseOnly: true,
      targetPrs: [{ repo: glRepo, number: 5 }], quote: '发版',
    })
    assert.equal(res.ok, true, JSON.stringify(res))
    assert.equal(mock.state.releases.length, 1)
    assert.equal(mock.state.releases[0].tag, 'v0.2.0')
    assert.equal(mock.state.releases[0].ref, 'gl_merge_sha_5')
    assert.equal(JSON.parse(readFileSync(path.join(workspaceDir, 'package.json'), 'utf8')).version, '9.9.9')
    const mergeOnly = await dispatchRpc(runtime, 'ticket/merge-authorize', {
      ticketId: 'T-84', scope: 'merge', targetPrs: [{ repo: glRepo, number: 6 }], quote: '合并',
    })
    assert.equal(mergeOnly.ok, true, JSON.stringify(mergeOnly))
    assert.equal(mock.state.releases.length, 1, 'GitLab merge-only must not create a release')
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true }); rmSync(workspaceDir, { recursive: true, force: true })
  }
})
