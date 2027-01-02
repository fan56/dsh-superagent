// T-34: controlled real-repository release under merge_and_release / releaseOnly auth.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  dispatchRpc, parseMergeAuthorizationIntent, checkWorkerCommandWithAccess,
} from '../lib/index.js'
import {
  createFakeHost, createMockGitHub, listen, close, bootRuntime, makeTicket,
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
