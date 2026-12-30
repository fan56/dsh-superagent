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
