import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  isGitRepo,
  createTicketWorktree,
  inspectWorktree,
  cleanupWorktree,
  ensureWorktreeExists,
  gcWorktrees,
  gcOrphanWorktrees,
} from '../lib/index.js'

function initTempRepo(baseDir) {
  const repoDir = path.join(baseDir, 'repo')
  execFileSync('mkdir', ['-p', repoDir])
  execFileSync('git', ['init'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir })
  writeFileSync(path.join(repoDir, 'README.md'), 'hello\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: repoDir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir })
  return repoDir
}

test('worktree lifecycle: clean auto-clean, dirty retention, unmerged retention, force cleanup, and orphan GC', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-'))
  try {
    const nonGit = path.join(dir, 'plain')
    execFileSync('mkdir', ['-p', nonGit])
    assert.equal(await isGitRepo(nonGit), false)

    const repoDir = initTempRepo(dir)
    const stateDir = path.join(dir, 'state')
    assert.equal(await isGitRepo(repoDir), true)

    // 1. Clean worktree cleans up automatically and stays inside `<repo>/.superagent-worktrees/`.
    const wtClean = await createTicketWorktree({
      repoCwd: repoDir,
      stateDir,
      workspaceName: 'demo-repo',
      ticketKey: 'T-1',
      title: 'read only check',
    })
    assert.equal(wtClean.state, 'active')
    assert.equal(existsSync(wtClean.path), true)
    const realRepo = realpathSync(repoDir)
    assert.equal(wtClean.path.startsWith(path.join(realRepo, '.superagent-worktrees')), true)
    assert.equal(existsSync(stateDir), false)
    // Verify `.git/info/exclude` hides `.superagent-worktrees/` from git status.
    const statusOutput = execFileSync('git', ['status', '--porcelain'], { cwd: repoDir, encoding: 'utf8' }).trim()
    assert.equal(statusOutput, '')
    const cleanAfter = await cleanupWorktree(wtClean, { force: false })
    assert.equal(cleanAfter.state, 'cleaned')
    assert.equal(existsSync(wtClean.path), false)
    assert.equal(existsSync(path.join(repoDir, '.superagent-worktrees')), false)

    // 2. Dirty uncommitted worktree is retained safely, then removed only with force: true.
    const wtDirty = await createTicketWorktree({
      repoCwd: repoDir,
      stateDir,
      workspaceName: 'demo-repo',
      ticketKey: 'T-2',
      title: 'edit code',
    })
    writeFileSync(path.join(wtDirty.path, 'dirty.txt'), 'wip\n', 'utf8')
    const inspDirty = await inspectWorktree(wtDirty)
    assert.equal(inspDirty.dirtyCount, 1)
    assert.equal(inspDirty.cleanAndSafe, false)

    const retained = await cleanupWorktree(wtDirty, { force: false })
    assert.equal(retained.state, 'dirty_retained')
    assert.equal(existsSync(wtDirty.path), true)
    assert.equal(existsSync(path.join(wtDirty.path, 'dirty.txt')), true)

    const forced = await cleanupWorktree(retained, { force: true })
    assert.equal(forced.state, 'cleaned')
    assert.equal(existsSync(wtDirty.path), false)

    // 3. Unmerged commit worktree is retained safely until forced or merged.
    const wtUnmerged = await createTicketWorktree({
      repoCwd: repoDir,
      stateDir,
      workspaceName: 'demo-repo',
      ticketKey: 'T-3',
      title: 'feature branch',
    })
    writeFileSync(path.join(wtUnmerged.path, 'feat.txt'), 'done\n', 'utf8')
    execFileSync('git', ['add', 'feat.txt'], { cwd: wtUnmerged.path })
    execFileSync('git', ['commit', '-m', 'feat'], { cwd: wtUnmerged.path })
    const keptUnmerged = await cleanupWorktree(wtUnmerged, { force: false })
    assert.equal(keptUnmerged.state, 'dirty_retained')
    assert.equal(keptUnmerged.unmergedCommits, 1)
    assert.equal(existsSync(wtUnmerged.path), true)

    // 4. Orphan GC cleans clean orphan and preserves dirty orphan.
    const orphanClean = await createTicketWorktree({
      repoCwd: repoDir,
      stateDir,
      workspaceName: 'demo-repo',
      ticketKey: 'T-4',
      title: 'orphan clean',
    })
    const gcCount = await gcOrphanWorktrees(stateDir, [], [repoDir])
    assert.equal(gcCount, 1)
    assert.equal(existsSync(orphanClean.path), false)
    assert.equal(existsSync(wtUnmerged.path), true)

    await cleanupWorktree(keptUnmerged, { force: true })
    assert.equal(existsSync(path.join(repoDir, '.superagent-worktrees')), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createTicketWorktree honors unified worktreeRoot without modifying base repo', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-root-'))
  try {
    const repoDir = initTempRepo(dir)
    const customRoot = path.join(dir, 'all-worktrees')
    const wt = await createTicketWorktree({
      repoCwd: repoDir,
      worktreeRoot: customRoot,
      workspaceName: 'demo-repo',
      ticketKey: 'T-10',
      title: 'unified root',
    })
    const realRoot = realpathSync(customRoot)
    assert.equal(wt.path.startsWith(realRoot + path.sep), true)
    assert.equal(existsSync(path.join(repoDir, '.superagent-worktrees')), false)
    assert.equal(existsSync(path.join(repoDir, '.git', 'info', 'exclude')) && /superagent-worktrees/.test(execFileSync('cat', [path.join(repoDir, '.git', 'info', 'exclude')], { encoding: 'utf8' })), false)

    await cleanupWorktree(wt, { force: true })
    assert.equal(existsSync(wt.path), false)
    assert.equal(existsSync(customRoot), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gcWorktrees cleans unused worktrees, protects active ones, enforces TTL, and enforces maxCount cap', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-gc-'))
  try {
    const repoDir = initTempRepo(dir)
    const stateDir = path.join(dir, 'state')
    const customRoot = path.join(dir, 'wt-root')
    const now = Date.now()
    const dayMs = 86_400_000

    // 1. Active running session worktree (must survive TTL and maxCount).
    const wtActive = await createTicketWorktree({ repoCwd: repoDir, worktreeRoot: customRoot, workspaceName: 'repo', ticketKey: 'T-1', title: 'active' })
    writeFileSync(path.join(wtActive.path, 'wip.txt'), 'wip\n', 'utf8')

    // 2. Clean unused finished worktree (must be cleaned immediately).
    const wtClean = await createTicketWorktree({ repoCwd: repoDir, worktreeRoot: customRoot, workspaceName: 'repo', ticketKey: 'T-2', title: 'clean' })

    // 3. Expired dirty retained worktree (16 days old, retention 14 days -> force cleaned).
    const wtExpired = await createTicketWorktree({ repoCwd: repoDir, worktreeRoot: customRoot, workspaceName: 'repo', ticketKey: 'T-3', title: 'expired' })
    writeFileSync(path.join(wtExpired.path, 'old.txt'), 'old\n', 'utf8')

    // 4. Two fresh dirty retained worktrees (1 day old, 2 days old).
    const wtFreshOld = await createTicketWorktree({ repoCwd: repoDir, worktreeRoot: customRoot, workspaceName: 'repo', ticketKey: 'T-4', title: 'fresh-old' })
    writeFileSync(path.join(wtFreshOld.path, 'f1.txt'), 'f1\n', 'utf8')
    const wtFreshNew = await createTicketWorktree({ repoCwd: repoDir, worktreeRoot: customRoot, workspaceName: 'repo', ticketKey: 'T-5', title: 'fresh-new' })
    writeFileSync(path.join(wtFreshNew.path, 'f2.txt'), 'f2\n', 'utf8')

    const tracked = [
      { id: 'w1', ...wtActive, sessionId: 's_active', createdAt: now - 30 * dayMs, lastUsedAt: now - 30 * dayMs },
      { id: 'w2', ...wtClean, sessionId: 's_clean', createdAt: now - dayMs, lastUsedAt: now - dayMs },
      { id: 'w3', ...wtExpired, sessionId: 's_exp', state: 'dirty_retained', createdAt: now - 16 * dayMs, lastUsedAt: now - 16 * dayMs },
      { id: 'w4', ...wtFreshOld, sessionId: 's_f1', state: 'dirty_retained', createdAt: now - 3 * dayMs, lastUsedAt: now - 3 * dayMs },
      { id: 'w5', ...wtFreshNew, sessionId: 's_f2', state: 'dirty_retained', createdAt: now - 1 * dayMs, lastUsedAt: now - 1 * dayMs },
    ]
    const sessions = [
      { id: 's_active', ticketKey: 'T-1', workspaceId: 'ws', title: 'active', state: 'running', worktree: wtActive, turns: 1, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: true, orchestratorEnabled: false, createdAt: now, updatedAt: now },
    ]

    // With maxCount=2, active (1) + newest fresh (1) survive; clean, expired, and oldest fresh are cleaned!
    const res = await gcWorktrees({
      stateDir,
      sessions,
      tracked,
      repoDirs: [repoDir],
      worktreeRoot: customRoot,
      retentionDays: 14,
      maxCount: 2,
      now,
    })
    assert.equal(res.cleanedClean, 1)
    assert.equal(res.cleanedExpired, 1)
    assert.equal(res.cleanedOverflow, 1)
    assert.equal(res.remainingActive, 1)
    assert.equal(res.remainingRetained, 1)
    assert.equal(existsSync(wtActive.path), true)
    assert.equal(existsSync(wtClean.path), false)
    assert.equal(existsSync(wtExpired.path), false)
    assert.equal(existsSync(wtFreshOld.path), false)
    assert.equal(existsSync(wtFreshNew.path), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('ensureWorktreeExists recreates cleaned worktree, re-attaches existing branch, and fails when baseRepo is missing', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-restore-'))
  try {
    const repoDir = initTempRepo(dir)
    const customRoot = path.join(dir, 'wt-root')
    const wt = await createTicketWorktree({
      repoCwd: repoDir,
      worktreeRoot: customRoot,
      workspaceName: 'demo-repo',
      ticketKey: 'T-28',
      title: 'restore check',
    })

    // Case 1: Cleanly deleted (both directory and branch removed) -> recreated from HEAD at exact path.
    const cleaned = await cleanupWorktree(wt, { force: false })
    assert.equal(cleaned.state, 'cleaned')
    assert.equal(existsSync(wt.path), false)
    const restored1 = await ensureWorktreeExists(cleaned)
    assert.equal(restored1.path, wt.path)
    assert.equal(restored1.branch, wt.branch)
    assert.equal(restored1.state, 'active')
    assert.equal(restored1.cleanedAt, undefined)
    assert.equal(existsSync(wt.path), true)

    // Case 2: Directory removed while branch still exists -> re-attaches existing branch at exact path.
    rmSync(wt.path, { recursive: true, force: true })
    assert.equal(existsSync(wt.path), false)
    const restored2 = await ensureWorktreeExists(restored1)
    assert.equal(restored2.path, wt.path)
    assert.equal(restored2.branch, wt.branch)
    assert.equal(restored2.state, 'active')
    assert.equal(existsSync(wt.path), true)

    // Case 3: Missing baseRepo -> rejects with descriptive error.
    await assert.rejects(
      () => ensureWorktreeExists({
        path: path.join(customRoot, 'missing-wt'),
        branch: 'sa/t-28-missing',
        baseRepo: path.join(dir, 'does-not-exist'),
        state: 'cleaned',
      }),
      /Cannot restore worktree.*base repository.*unavailable/i,
    )

    await cleanupWorktree(restored2, { force: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('gcWorktrees protects clean worktrees for idle sessions awaiting review', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-gc-review-'))
  try {
    const repoDir = initTempRepo(dir)
    const stateDir = path.join(dir, 'state')
    const customRoot = path.join(dir, 'wt-root')
    const now = Date.now()
    const wtReview = await createTicketWorktree({
      repoCwd: repoDir,
      worktreeRoot: customRoot,
      workspaceName: 'repo',
      ticketKey: 'T-29',
      title: 'awaiting review',
    })
    const tracked = [
      { id: 'w_rev', ...wtReview, sessionId: 's_rev', createdAt: now, lastUsedAt: now },
    ]
    const sessions = [
      {
        id: 's_rev',
        ticketKey: 'T-29',
        workspaceId: 'ws',
        title: 'awaiting review',
        state: 'idle',
        awaitingReview: true,
        worktree: wtReview,
        turns: 1,
        inputTokens: 0,
        outputTokens: 0,
        pendingQuestionCount: 0,
        holdsSlot: false,
        orchestratorEnabled: false,
        createdAt: now,
        updatedAt: now,
      },
    ]
    const res = await gcWorktrees({
      stateDir,
      sessions,
      tracked,
      repoDirs: [repoDir],
      worktreeRoot: customRoot,
      retentionDays: 14,
      maxCount: 10,
      now,
    })
    assert.equal(res.cleanedClean, 0)
    assert.equal(res.remainingActive, 1)
    assert.equal(existsSync(wtReview.path), true)
    await cleanupWorktree(wtReview, { force: true })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
