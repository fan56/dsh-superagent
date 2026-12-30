/**
 * Safe Git Worktree lifecycle manager for parallel SuperAgent workers.
 *
 * Isolation rules:
 * - Only git repositories receive a worktree; non-git folders stay on base cwd.
 * - Clean and merged/unchanged worktrees are cleaned up automatically on finish.
 * - Dirty or unmerged worktrees are ALWAYS retained (`dirty_retained`) unless
 *   the operator explicitly triggers a forced cleanup.
 * - Orphan GC cleans only clean unowned worktrees, never dirty ones.
 */

import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import type { ManagedSession, WorktreeInfo } from './types.ts'

const execFileAsync = promisify(execFile)

async function git(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: 15_000,
    maxBuffer: 2 * 1024 * 1024,
  })
  return stdout.trim()
}

function slugify(input: string, maxLen = 28): string {
  const ascii = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  if (!ascii) return 'task'
  return ascii.slice(0, maxLen).replace(/-+$/g, '') || 'task'
}

/** Check whether `cwd` sits inside a valid git work tree. */
export async function isGitRepo(cwd: string): Promise<boolean> {
  try {
    const out = await git(['rev-parse', '--is-inside-work-tree'], cwd)
    return out === 'true'
  } catch {
    return false
  }
}

export const WORKTREE_DIR_NAME = '.superagent-worktrees'

async function ensureLocalGitExclude(baseRepo: string): Promise<void> {
  try {
    const commonDirRaw = await git(['rev-parse', '--git-common-dir'], baseRepo)
    const commonDir = path.resolve(baseRepo, commonDirRaw)
    const infoDir = path.join(commonDir, 'info')
    const excludeFile = path.join(infoDir, 'exclude')
    mkdirSync(infoDir, { recursive: true })
    const entry = `${WORKTREE_DIR_NAME}/`
    const existing = existsSync(excludeFile) ? readFileSync(excludeFile, 'utf8') : ''
    const lines = existing.split(/\r?\n/).map(l => l.trim())
    if (!lines.includes(entry) && !lines.includes(WORKTREE_DIR_NAME)) {
      const prefix = existing.length > 0 && !existing.endsWith('\n') ? '\n' : ''
      writeFileSync(excludeFile, `${existing}${prefix}${entry}\n`, 'utf8')
    }
  } catch {
    // Non-fatal; worktree remains usable even if info/exclude cannot be written.
  }
}

function pruneEmptyDir(dir: string): void {
  try {
    if (existsSync(dir) && readdirSync(dir).length === 0) {
      rmSync(dir, { recursive: true, force: true })
    }
  } catch {
    // Ignore cleanup errors.
  }
}

/** Create an isolated git worktree + branch under `<baseRepo>/.superagent-worktrees/`. */
export async function createTicketWorktree(params: {
  repoCwd: string
  stateDir?: string
  workspaceName: string
  ticketKey: string
  title: string
}): Promise<WorktreeInfo> {
  const baseRepo = await git(['rev-parse', '--show-toplevel'], params.repoCwd)
  const baseRef = await git(['rev-parse', 'HEAD'], baseRepo)
  await ensureLocalGitExclude(baseRepo)
  const keySlug = params.ticketKey.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const titleSlug = slugify(params.title, 24)
  const suffix = randomUUID().slice(0, 4)

  const wtRoot = path.join(baseRepo, WORKTREE_DIR_NAME)
  mkdirSync(wtRoot, { recursive: true })
  const wtPath = path.join(wtRoot, `${keySlug}-${titleSlug}-${suffix}`)
  const branch = `sa/${keySlug}-${titleSlug}-${suffix}`

  await git(['worktree', 'add', '-b', branch, wtPath, 'HEAD'], baseRepo)
  return {
    path: wtPath,
    branch,
    baseRepo,
    baseRef,
    state: 'active',
  }
}

export interface WorktreeInspection {
  exists: boolean
  dirtyCount: number
  unmergedCommits: number
  cleanAndSafe: boolean
}

/** Inspect a worktree for uncommitted files or commits not merged into baseRepo HEAD. */
export async function inspectWorktree(wt: WorktreeInfo): Promise<WorktreeInspection> {
  if (!existsSync(wt.path)) {
    return { exists: false, dirtyCount: 0, unmergedCommits: 0, cleanAndSafe: true }
  }
  const porcelain = await git(['status', '--porcelain'], wt.path).catch(() => '')
  const dirtyCount = porcelain
    ? porcelain.split('\n').filter(line => line.trim().length > 0).length
    : 0

  let unmergedCommits = 0
  const wtHead = await git(['rev-parse', 'HEAD'], wt.path).catch(() => '')
  if (wtHead) {
    let isAncestor = false
    try {
      await execFileAsync('git', ['-C', wt.baseRepo, 'merge-base', '--is-ancestor', wtHead, 'HEAD'], {
        timeout: 10_000,
      })
      isAncestor = true
    } catch {
      isAncestor = false
    }
    if (!isAncestor) {
      if (wt.baseRef) {
        const countStr = await git(['rev-list', '--count', `${wt.baseRef}..HEAD`], wt.path).catch(() => '1')
        unmergedCommits = Math.max(1, Number.parseInt(countStr, 10) || 0)
      } else {
        const countStr = await git(['-C', wt.baseRepo, 'rev-list', '--count', `HEAD..${wtHead}`], wt.baseRepo).catch(() => '1')
        unmergedCommits = Math.max(1, Number.parseInt(countStr, 10) || 0)
      }
    }
  }

  return {
    exists: true,
    dirtyCount,
    unmergedCommits,
    cleanAndSafe: dirtyCount === 0 && unmergedCommits === 0,
  }
}

/**
 * Clean up a ticket worktree safely.
 * Retains dirty or unmerged worktrees unless `force: true` is passed.
 */
export async function cleanupWorktree(
  wt: WorktreeInfo,
  opts?: { force?: boolean },
): Promise<WorktreeInfo> {
  const status = await inspectWorktree(wt)
  if (!opts?.force && !status.cleanAndSafe) {
    return {
      ...wt,
      state: 'dirty_retained',
      dirtyCount: status.dirtyCount,
      unmergedCommits: status.unmergedCommits,
    }
  }

  if (status.exists) {
    try {
      const removeArgs = ['-C', wt.baseRepo, 'worktree', 'remove']
      if (opts?.force) removeArgs.push('--force')
      removeArgs.push(wt.path)
      await execFileAsync('git', removeArgs, { timeout: 15_000 })
    } catch {
      rmSync(wt.path, { recursive: true, force: true })
    }
  }

  await git(['-C', wt.baseRepo, 'worktree', 'prune'], wt.baseRepo).catch(() => '')
  if (wt.branch) {
    await git(['-C', wt.baseRepo, 'branch', opts?.force ? '-D' : '-d', wt.branch], wt.baseRepo).catch(() => '')
  }

  const parentDir = path.dirname(wt.path)
  if (path.basename(parentDir) === WORKTREE_DIR_NAME) {
    pruneEmptyDir(parentDir)
  }

  return {
    ...wt,
    state: 'cleaned',
    dirtyCount: 0,
    unmergedCommits: 0,
    cleanedAt: Date.now(),
  }
}

async function gcWorktreeCandidate(wtPathRaw: string, protectedPaths: Set<string>): Promise<number> {
  const wtPath = path.resolve(wtPathRaw)
  if (protectedPaths.has(wtPath)) return 0
  try {
    const commonDirRaw = await git(['rev-parse', '--git-common-dir'], wtPath)
    const commonDir = path.resolve(wtPath, commonDirRaw)
    const baseRepo = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : path.dirname(commonDir)
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], wtPath).catch(() => '')
    const res = await cleanupWorktree({
      path: wtPath,
      branch: branch && branch !== 'HEAD' ? branch : '',
      baseRepo,
      state: 'active',
    }, { force: false })
    return res.state === 'cleaned' ? 1 : 0
  } catch {
    // Not a valid git worktree or inaccessible; skip safely.
    return 0
  }
}

/**
 * Remove only clean orphaned worktrees inside `<repo>/.superagent-worktrees/`
 * and legacy `<stateDir>/worktrees/`.
 */
export async function gcOrphanWorktrees(
  stateDir: string,
  sessions: readonly ManagedSession[],
  repoDirs: readonly string[] = [],
): Promise<number> {
  const protectedPaths = new Set<string>()
  for (const s of sessions) {
    const wtPath = s.worktree?.path
    if (!wtPath) continue
    const isActiveSession = s.state === 'running' || s.state === 'starting' || s.state === 'queued' || s.state === 'pending'
    if (isActiveSession || s.worktree?.state === 'dirty_retained') {
      protectedPaths.add(path.resolve(wtPath))
    }
  }

  let cleaned = 0

  // 1. Clean repo-local `<baseRepo>/.superagent-worktrees/` directories.
  const seenRepos = new Set<string>()
  const candidateRepos = [
    ...repoDirs,
    ...sessions.map(s => s.worktree?.baseRepo).filter((d): d is string => Boolean(d)),
  ]
  for (const dir of candidateRepos) {
    if (!dir) continue
    const resolved = path.resolve(dir)
    if (seenRepos.has(resolved)) continue
    seenRepos.add(resolved)
    const wtRoot = path.join(resolved, WORKTREE_DIR_NAME)
    if (!existsSync(wtRoot)) continue
    try {
      for (const wtEntry of readdirSync(wtRoot, { withFileTypes: true })) {
        if (!wtEntry.isDirectory()) continue
        cleaned += await gcWorktreeCandidate(path.join(wtRoot, wtEntry.name), protectedPaths)
      }
      pruneEmptyDir(wtRoot)
    } catch {
      // Skip unreadable directory.
    }
  }

  // 2. Clean legacy `<stateDir>/worktrees/<ws>/` directories if present.
  const legacyRoot = path.join(stateDir, 'worktrees')
  if (existsSync(legacyRoot)) {
    try {
      for (const wsEntry of readdirSync(legacyRoot, { withFileTypes: true })) {
        if (!wsEntry.isDirectory()) continue
        const wsDir = path.join(legacyRoot, wsEntry.name)
        for (const wtEntry of readdirSync(wsDir, { withFileTypes: true })) {
          if (!wtEntry.isDirectory()) continue
          cleaned += await gcWorktreeCandidate(path.join(wsDir, wtEntry.name), protectedPaths)
        }
        pruneEmptyDir(wsDir)
      }
      pruneEmptyDir(legacyRoot)
    } catch {
      // Skip unreadable directory.
    }
  }

  return cleaned
}
