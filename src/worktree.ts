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
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveWorktreeRoot } from './config.ts'
import type { ManagedSession, TrackedWorktreeRecord, WorktreeInfo } from './types.ts'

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

export interface WorktreeRootCheck {
  ok: boolean
  path: string
  exists: boolean
  needsCreate: boolean
  error?: string
}

/** Resolve the deepest existing ancestor to its real path so missing dirs preview canonically. */
function canonicalTargetPath(absPath: string): string {
  let cursor = path.resolve(absPath)
  const parts: string[] = []
  while (!existsSync(cursor)) {
    const parent = path.dirname(cursor)
    if (parent === cursor) break
    parts.unshift(path.basename(cursor))
    cursor = parent
  }
  let realBase = cursor
  try { realBase = realpathSync(cursor) } catch { realBase = path.resolve(cursor) }
  return path.join(realBase, ...parts)
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Read-only validation preview for the unified worktree root. Never creates directories. */
export function inspectWorktreeRoot(raw: string): WorktreeRootCheck {
  let resolved: string
  try {
    resolved = resolveWorktreeRoot(raw)
  } catch (err) {
    return { ok: false, path: '', exists: false, needsCreate: false, error: errorMessage(err) }
  }
  if (!resolved) return { ok: true, path: '', exists: false, needsCreate: false }

  const target = canonicalTargetPath(resolved)
  const targetExists = existsSync(target)
  let ancestor = targetExists ? path.dirname(target) : target
  const missingParts: string[] = []
  while (!existsSync(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) break
    missingParts.unshift(path.basename(ancestor))
    ancestor = parent
  }
  let realAncestor = ancestor
  try { realAncestor = realpathSync(ancestor) } catch { realAncestor = path.resolve(ancestor) }
  const resolvedAncestor = missingParts.length > 0 ? path.join(realAncestor, ...missingParts) : realAncestor

  try {
    if (!statSync(ancestor).isDirectory()) {
      return {
        ok: false,
        path: target,
        exists: false,
        needsCreate: true,
        error: `无法使用路径 ${target}：上级路径已存在但不是目录（${realAncestor}）`,
      }
    }
  } catch (err) {
    return {
      ok: false,
      path: target,
      exists: false,
      needsCreate: false,
      error: `无法访问路径 ${target}：${errorMessage(err)}`,
    }
  }

  if (targetExists) {
    try {
      if (!statSync(target).isDirectory()) {
        return {
          ok: false,
          path: target,
          exists: true,
          needsCreate: false,
          error: `Worktree 目录已存在但不是目录（当前是文件）：${target}`,
        }
      }
    } catch (err) {
      return {
        ok: false,
        path: target,
        exists: true,
        needsCreate: false,
        error: `无法读取 Worktree 目录 ${target}：${errorMessage(err)}`,
      }
    }
    try {
      accessSync(target, constants.W_OK)
    } catch {
      return {
        ok: false,
        path: target,
        exists: true,
        needsCreate: false,
        error: `Worktree 目录无写入权限：${target}`,
      }
    }
    return { ok: true, path: target, exists: true, needsCreate: false }
  }

  try {
    accessSync(ancestor, constants.W_OK)
  } catch {
    return {
      ok: false,
      path: target,
      exists: false,
      needsCreate: true,
      error: `无法创建 Worktree 目录，上级目录无写入权限：${resolvedAncestor}`,
    }
  }
  return { ok: true, path: target, exists: false, needsCreate: true }
}

/** Recursively create the validated root and return its canonical real path. */
export function createWorktreeRootDir(target: string): string {
  const resolved = path.resolve(target)
  try {
    mkdirSync(resolved, { recursive: true })
  } catch (err) {
    throw new Error(`创建 Worktree 目录失败（${resolved}）：${errorMessage(err)}`)
  }
  try {
    if (!statSync(resolved).isDirectory()) {
      throw new Error(`Worktree 目录已存在但不是目录（当前是文件）：${resolved}`)
    }
    accessSync(resolved, constants.W_OK)
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Worktree 目录')) throw err
    throw new Error(`Worktree 目录不可写（${resolved}）：${errorMessage(err)}`)
  }
  return realpathSync(resolved)
}

/**
 * Create an isolated git worktree + branch.
 * When `worktreeRoot` is set, places it exclusively under that unified root
 * without touching `<baseRepo>/.superagent-worktrees/` or `.git/info/exclude`.
 */
export async function createTicketWorktree(params: {
  repoCwd: string
  stateDir?: string
  worktreeRoot?: string
  workspaceName: string
  ticketKey: string
  title: string
}): Promise<WorktreeInfo> {
  const baseRepo = await git(['rev-parse', '--show-toplevel'], params.repoCwd)
  const baseRef = await git(['rev-parse', 'HEAD'], baseRepo)
  const keySlug = params.ticketKey.toLowerCase().replace(/[^a-z0-9-]/g, '-')
  const titleSlug = slugify(params.title, 24)
  const suffix = randomUUID().slice(0, 4)

  const customRoot = resolveWorktreeRoot(params.worktreeRoot ?? '')
  let wtPath: string
  if (customRoot) {
    try {
      mkdirSync(customRoot, { recursive: true })
    } catch (err) {
      throw new Error(`创建 Worktree 目录失败（${customRoot}）：${errorMessage(err)}`)
    }
    let realCustomRoot = customRoot
    try { realCustomRoot = realpathSync(customRoot) } catch { /* keep resolved path */ }
    const repoSlug = slugify(path.basename(baseRepo) || params.workspaceName, 24)
    wtPath = path.join(realCustomRoot, `${repoSlug}--${keySlug}-${titleSlug}-${suffix}`)
  } else {
    await ensureLocalGitExclude(baseRepo)
    const wtRoot = path.join(baseRepo, WORKTREE_DIR_NAME)
    mkdirSync(wtRoot, { recursive: true })
    wtPath = path.join(wtRoot, `${keySlug}-${titleSlug}-${suffix}`)
  }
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

/**
 * Ensure a worktree directory exists on disk before resuming or steering a
 * session pinned to that `cwd`. Re-attaches the existing branch (or recreates
 * it from HEAD) when the directory was previously cleaned or removed.
 */
export async function ensureWorktreeExists(wt: WorktreeInfo): Promise<WorktreeInfo> {
  if (!wt.path || wt.state === 'failed') return wt
  if (existsSync(wt.path)) {
    if (wt.state === 'cleaned') {
      const next: WorktreeInfo = { ...wt, state: 'active' }
      delete next.cleanedAt
      return next
    }
    return wt
  }
  if (!wt.baseRepo || !existsSync(wt.baseRepo) || !(await isGitRepo(wt.baseRepo))) {
    throw new Error(`Cannot restore worktree ${wt.path}: base repository ${wt.baseRepo || '(unknown)'} is unavailable`)
  }
  mkdirSync(path.dirname(wt.path), { recursive: true })
  await git(['-C', wt.baseRepo, 'worktree', 'prune'], wt.baseRepo).catch(() => '')

  let branchExists = false
  if (wt.branch) {
    try {
      await execFileAsync('git', ['-C', wt.baseRepo, 'show-ref', '--verify', '--quiet', `refs/heads/${wt.branch}`], {
        timeout: 10_000,
      })
      branchExists = true
    } catch {
      branchExists = false
    }
  }

  if (wt.branch && branchExists) {
    await git(['-C', wt.baseRepo, 'worktree', 'add', wt.path, wt.branch], wt.baseRepo)
  } else if (wt.branch) {
    await git(['-C', wt.baseRepo, 'worktree', 'add', '-b', wt.branch, wt.path, 'HEAD'], wt.baseRepo)
  } else {
    await git(['-C', wt.baseRepo, 'worktree', 'add', '--detach', wt.path, 'HEAD'], wt.baseRepo)
  }

  const baseRef = await git(['rev-parse', 'HEAD'], wt.baseRepo).catch(() => wt.baseRef)
  return {
    path: wt.path,
    branch: wt.branch,
    baseRepo: wt.baseRepo,
    ...(baseRef ? { baseRef } : {}),
    state: 'active',
    dirtyCount: 0,
    unmergedCommits: 0,
  }
}

function canonicalPath(p: string): string {
  const resolved = path.resolve(p)
  try { return realpathSync(resolved) } catch { return resolved }
}

export interface WorktreeGcResult {
  cleanedClean: number
  cleanedExpired: number
  cleanedOverflow: number
  cleanedOrphans: number
  remainingActive: number
  remainingRetained: number
  totalCleaned: number
}

async function resolveWorktreeGitMeta(wtPath: string): Promise<{ baseRepo: string; branch: string } | undefined> {
  try {
    const commonDirRaw = await git(['rev-parse', '--git-common-dir'], wtPath)
    const commonDir = path.resolve(wtPath, commonDirRaw)
    const baseRepo = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : path.dirname(commonDir)
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], wtPath).catch(() => '')
    return { baseRepo, branch: branch && branch !== 'HEAD' ? branch : '' }
  } catch {
    return undefined
  }
}

/**
 * 3-pass Worktree garbage collector:
 * 1) Sweep tracked registry: clean unused safe worktrees and force-clean expired dirty ones.
 * 2) Scan filesystem roots (`worktreeRoot`, `<repo>/.superagent-worktrees/`, legacy `<stateDir>/worktrees/`):
 *    remove clean orphans, force-clean expired dirty orphans, and register remaining ones for tracking.
 * 3) Enforce `maxCount` cap by evicting oldest unused non-active worktrees first.
 */
export async function gcWorktrees(params: {
  stateDir: string
  sessions: readonly ManagedSession[]
  tracked: TrackedWorktreeRecord[]
  repoDirs?: readonly string[]
  worktreeRoot?: string
  retentionDays?: number
  maxCount?: number
  now?: number
}): Promise<WorktreeGcResult> {
  const now = params.now ?? Date.now()
  const retentionMs = Math.max(1, params.retentionDays ?? 14) * 86_400_000
  const maxCount = Math.max(1, params.maxCount ?? 200)

  const activePaths = new Set<string>()
  for (const s of params.sessions) {
    const wtPath = s.worktree?.path
    if (!wtPath) continue
    const isActiveSession = s.state === 'running'
      || s.state === 'starting'
      || s.state === 'queued'
      || s.state === 'pending'
      || (s.state === 'idle' && s.awaitingReview === true)
    if (isActiveSession) activePaths.add(canonicalPath(wtPath))
  }

  let cleanedClean = 0
  let cleanedExpired = 0
  let cleanedOverflow = 0
  let cleanedOrphans = 0

  const liveTrackedPaths = new Set<string>()

  // Pass 1: Tracked registry sweep.
  for (const rec of params.tracked) {
    if (rec.state !== 'active' && rec.state !== 'dirty_retained') continue
    const resolved = canonicalPath(rec.path)
    if (activePaths.has(resolved)) {
      rec.state = 'active'
      liveTrackedPaths.add(resolved)
      continue
    }
    const status = await inspectWorktree(rec)
    if (!status.exists) {
      await git(['-C', rec.baseRepo, 'worktree', 'prune'], rec.baseRepo).catch(() => '')
      if (rec.branch) {
        await git(['-C', rec.baseRepo, 'branch', '-d', rec.branch], rec.baseRepo).catch(() => '')
      }
      rec.state = 'cleaned'
      rec.dirtyCount = 0
      rec.unmergedCommits = 0
      rec.cleanedAt = now
      cleanedClean++
      continue
    }
    if (status.cleanAndSafe) {
      const cleaned = await cleanupWorktree(rec, { force: false })
      Object.assign(rec, cleaned, { cleanedAt: cleaned.cleanedAt ?? now })
      if (cleaned.state === 'cleaned') cleanedClean++
      else liveTrackedPaths.add(resolved)
      continue
    }
    rec.dirtyCount = status.dirtyCount
    rec.unmergedCommits = status.unmergedCommits
    rec.state = 'dirty_retained'
    const ageMs = now - (rec.lastUsedAt || rec.createdAt || now)
    if (ageMs >= retentionMs) {
      const cleaned = await cleanupWorktree(rec, { force: true })
      Object.assign(rec, cleaned, { cleanedAt: cleaned.cleanedAt ?? now })
      if (cleaned.state === 'cleaned') cleanedExpired++
      else liveTrackedPaths.add(resolved)
    } else {
      liveTrackedPaths.add(resolved)
    }
  }

  // Pass 2: Filesystem orphan scan across custom root, repo-local roots, and legacy root.
  const scanDirEntries: string[] = []
  const seenScanRoots = new Set<string>()
  const pushWorktreeChildren = (rootDir: string, pruneRootIfEmpty: boolean) => {
    const resolvedRoot = canonicalPath(rootDir)
    if (seenScanRoots.has(resolvedRoot) || !existsSync(resolvedRoot)) return
    seenScanRoots.add(resolvedRoot)
    try {
      for (const entry of readdirSync(resolvedRoot, { withFileTypes: true })) {
        if (entry.isDirectory()) scanDirEntries.push(path.join(resolvedRoot, entry.name))
      }
      if (pruneRootIfEmpty) pruneEmptyDir(resolvedRoot)
    } catch {
      // Skip unreadable directory.
    }
  }

  let customRoot = ''
  if (params.worktreeRoot?.trim()) {
    try { customRoot = canonicalPath(resolveWorktreeRoot(params.worktreeRoot)) } catch { customRoot = '' }
  }
  if (customRoot) pushWorktreeChildren(customRoot, false)

  const seenRepos = new Set<string>()
  const candidateRepos = [
    ...(params.repoDirs ?? []),
    ...params.sessions.map(s => s.worktree?.baseRepo).filter((d): d is string => Boolean(d)),
    ...params.tracked.map(t => t.baseRepo).filter(Boolean),
  ]
  for (const dir of candidateRepos) {
    if (!dir) continue
    const resolved = canonicalPath(dir)
    if (seenRepos.has(resolved)) continue
    seenRepos.add(resolved)
    pushWorktreeChildren(path.join(resolved, WORKTREE_DIR_NAME), true)
  }

  const legacyRoot = path.join(params.stateDir, 'worktrees')
  if (existsSync(legacyRoot)) {
    try {
      for (const wsEntry of readdirSync(legacyRoot, { withFileTypes: true })) {
        if (!wsEntry.isDirectory()) continue
        pushWorktreeChildren(path.join(legacyRoot, wsEntry.name), true)
      }
    } catch {
      // Skip unreadable directory.
    }
  }

  const seenCandidates = new Set<string>()
  for (const wtPathRaw of scanDirEntries) {
    const wtPath = canonicalPath(wtPathRaw)
    if (seenCandidates.has(wtPath) || activePaths.has(wtPath) || liveTrackedPaths.has(wtPath)) continue
    seenCandidates.add(wtPath)
    const meta = await resolveWorktreeGitMeta(wtPath)
    if (!meta) continue

    const res = await cleanupWorktree({
      path: wtPath,
      branch: meta.branch,
      baseRepo: meta.baseRepo,
      state: 'active',
    }, { force: false })
    if (res.state === 'cleaned') {
      cleanedOrphans++
      continue
    }

    let mtimeMs = now
    try { mtimeMs = statSync(wtPath).mtimeMs } catch { /* ignore */ }
    if (now - mtimeMs >= retentionMs) {
      const forced = await cleanupWorktree({
        path: wtPath,
        branch: meta.branch,
        baseRepo: meta.baseRepo,
        state: 'dirty_retained',
      }, { force: true })
      if (forced.state === 'cleaned') {
        cleanedExpired++
        continue
      }
    }

    // Track remaining dirty orphan so future TTL & maxCount sweeps govern it.
    params.tracked.push({
      id: `wt_orphan_${randomUUID().slice(0, 6)}`,
      path: wtPath,
      branch: meta.branch,
      baseRepo: meta.baseRepo,
      state: 'dirty_retained',
      dirtyCount: res.dirtyCount ?? 0,
      unmergedCommits: res.unmergedCommits ?? 0,
      createdAt: Math.floor(mtimeMs),
      lastUsedAt: Math.floor(mtimeMs),
    })
    liveTrackedPaths.add(wtPath)
  }

  // Prune any emptied repo-local / legacy roots after orphan removal.
  for (const root of seenScanRoots) {
    if (path.basename(root) === WORKTREE_DIR_NAME || root.startsWith(legacyRoot + path.sep)) {
      pruneEmptyDir(root)
    }
  }
  if (existsSync(legacyRoot)) pruneEmptyDir(legacyRoot)

  // Pass 3: Enforce maxCount cap by evicting oldest unused non-active worktrees.
  const liveRecords = params.tracked.filter(r => r.state === 'active' || r.state === 'dirty_retained')
  const liveActive = liveRecords.filter(r => activePaths.has(canonicalPath(r.path)))
  const evictable = liveRecords
    .filter(r => !activePaths.has(canonicalPath(r.path)))
    .sort((a, b) => (a.lastUsedAt || a.createdAt || 0) - (b.lastUsedAt || b.createdAt || 0))

  while (liveActive.length + evictable.length > maxCount && evictable.length > 0) {
    const oldest = evictable.shift()!
    const forced = await cleanupWorktree(oldest, { force: true })
    Object.assign(oldest, forced, { cleanedAt: forced.cleanedAt ?? now })
    if (oldest.state === 'cleaned') cleanedOverflow++
  }

  const remainingActive = params.tracked.filter(r => r.state === 'active').length
  const remainingRetained = params.tracked.filter(r => r.state === 'dirty_retained').length
  const totalCleaned = cleanedClean + cleanedExpired + cleanedOverflow + cleanedOrphans

  return {
    cleanedClean,
    cleanedExpired,
    cleanedOverflow,
    cleanedOrphans,
    remainingActive,
    remainingRetained,
    totalCleaned,
  }
}

/**
 * Remove only clean orphaned worktrees inside `<repo>/.superagent-worktrees/`
 * and legacy `<stateDir>/worktrees/`. Backward-compatible wrapper around `gcWorktrees`.
 */
export async function gcOrphanWorktrees(
  stateDir: string,
  sessions: readonly ManagedSession[],
  repoDirs: readonly string[] = [],
): Promise<number> {
  const res = await gcWorktrees({
    stateDir,
    sessions,
    tracked: [],
    repoDirs,
    retentionDays: 3650,
    maxCount: 100000,
  })
  return res.totalCleaned
}
