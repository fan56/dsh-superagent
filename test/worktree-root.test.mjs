import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'
import { expandHome, resolveSettings, resolveWorktreeRoot } from '../lib/config.js'
import {
  cleanupWorktree,
  createTicketWorktree,
  createWorktreeRootDir,
  inspectWorktreeRoot,
} from '../lib/worktree.js'

function withFakeHome(fn) {
  const prevHome = process.env.HOME
  const home = mkdtempSync(path.join(tmpdir(), 'sa-fake-home-'))
  process.env.HOME = home
  return Promise.resolve()
    .then(() => fn(home))
    .finally(() => {
      if (prevHome === undefined) delete process.env.HOME
      else process.env.HOME = prevHome
      rmSync(home, { recursive: true, force: true })
    })
}

function fakeCtx() {
  return {
    get: () => undefined,
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
}

function initRepo(dir) {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init'], { cwd: dir })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir })
  writeFileSync(path.join(dir, 'README.md'), 'hello\n', 'utf8')
  execFileSync('git', ['add', 'README.md'], { cwd: dir })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir })
  return dir
}

test('expandHome and resolveWorktreeRoot expand half-width and full-width tilde inputs', async () => {
  await withFakeHome((fakeHome) => {
    const resolvedHome = path.resolve(fakeHome)
    assert.equal(expandHome('~'), fakeHome)
    assert.equal(expandHome('～'), fakeHome)
    assert.equal(expandHome('~/repo/worktree'), path.join(fakeHome, 'repo/worktree'))
    assert.equal(expandHome('～/repo/worktree'), path.join(fakeHome, 'repo/worktree'))
    assert.equal(resolveWorktreeRoot(''), '')
    assert.equal(resolveWorktreeRoot('  '), '')
    assert.equal(resolveWorktreeRoot('~'), resolvedHome)
    assert.equal(resolveWorktreeRoot('～'), resolvedHome)
    assert.equal(resolveWorktreeRoot('~/repo/worktree'), path.join(resolvedHome, 'repo/worktree'))
    assert.equal(resolveWorktreeRoot('～/repo/worktree'), path.join(resolvedHome, 'repo/worktree'))
    assert.equal(resolveWorktreeRoot('  ～/repo/worktree  '), path.join(resolvedHome, 'repo/worktree'))
    assert.equal(resolveWorktreeRoot('"～/repo/worktree"'), path.join(resolvedHome, 'repo/worktree'))
    assert.equal(resolveWorktreeRoot("'~/repo/worktree'"), path.join(resolvedHome, 'repo/worktree'))

    const settings = resolveSettings({ worktreeRoot: '～/repo/worktree' })
    assert.equal(settings.worktreeRoot, path.join(resolvedHome, 'repo/worktree'))
    assert.equal(settings.worktreeRoot.includes('～'), false)

    assert.throws(() => resolveWorktreeRoot('~someone/wts'), /不支持的目录写法|~用户名/)
    assert.throws(() => resolveWorktreeRoot('～someone/wts'), /不支持的目录写法|~用户名/)
  })
})

test('inspectWorktreeRoot validates missing, existing, file, parent-file and invalid paths without creating dirs', async () => {
  await withFakeHome((fakeHome) => {
    const realHome = realpathSync(fakeHome)
    const missingRaw = '～/wt-missing/nested'
    const missing = inspectWorktreeRoot(missingRaw)
    assert.equal(missing.ok, true)
    assert.equal(missing.exists, false)
    assert.equal(missing.needsCreate, true)
    assert.equal(missing.path, path.join(realHome, 'wt-missing', 'nested'))
    assert.equal(missing.path.includes('～'), false)
    assert.equal(existsSync(path.join(fakeHome, 'wt-missing')), false)

    const existingDir = path.join(fakeHome, 'existing-wt')
    mkdirSync(existingDir)
    const existing = inspectWorktreeRoot(existingDir)
    assert.equal(existing.ok, true)
    assert.equal(existing.exists, true)
    assert.equal(existing.needsCreate, false)
    assert.equal(existing.path, realpathSync(existingDir))

    const blockedFile = path.join(fakeHome, 'not-a-dir')
    writeFileSync(blockedFile, 'x', 'utf8')
    const fileCheck = inspectWorktreeRoot(blockedFile)
    assert.equal(fileCheck.ok, false)
    assert.equal(fileCheck.error.includes(realpathSync(blockedFile)), true)
    assert.match(fileCheck.error, /不是目录|文件/)

    const parentFileCheck = inspectWorktreeRoot(path.join(blockedFile, 'sub'))
    assert.equal(parentFileCheck.ok, false)
    assert.match(parentFileCheck.error, /上级路径已存在但不是目录/)

    const tildeUser = inspectWorktreeRoot('~someone/wts')
    assert.equal(tildeUser.ok, false)
    assert.match(tildeUser.error, /不支持的目录写法/)

    const target = path.join(fakeHome, 'created', 'deep', 'root')
    const created = createWorktreeRootDir(target)
    assert.equal(created, realpathSync(target))
    assert.equal(existsSync(target), true)
    assert.equal(createWorktreeRootDir(created), created)
  })
})

test('worktree/validate and config/update confirm, create and persist unified worktreeRoot consistently', async () => {
  await withFakeHome(async (fakeHome) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-rpc-'))
    try {
      const stateDir = path.join(dir, 'state')
      const runtime = new SuperAgentRuntime(fakeCtx(), { stateDir })
      const raw = '～/sa-root-a/b'
      const expectedAbs = path.join(realpathSync(fakeHome), 'sa-root-a', 'b')

      const preview = await dispatchRpc(runtime, 'worktree/validate', { path: raw })
      assert.equal(preview.ok, true)
      assert.equal(preview.needsCreate, true)
      assert.equal(preview.exists, false)
      assert.equal(preview.path, expectedAbs)
      assert.equal(existsSync(path.join(fakeHome, 'sa-root-a')), false)

      const pending = await dispatchRpc(runtime, 'config/update', {
        worktreeRoot: raw,
        maxConcurrentWorkers: 9,
      })
      assert.equal(pending.requiresWorktreeRootConfirmation, true)
      assert.equal(pending.resolvedWorktreeRoot, expectedAbs)
      assert.equal(existsSync(path.join(fakeHome, 'sa-root-a')), false)
      assert.equal(runtime.getSettings().worktreeRoot, '')
      assert.equal(runtime.getSettings().maxConcurrentWorkers, 10)
      const settingsFile = path.join(stateDir, 'settings.json')
      if (existsSync(settingsFile)) {
        assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).worktreeRoot ?? '', '')
      }

      const saved = await dispatchRpc(runtime, 'config/update', {
        worktreeRoot: raw,
        createWorktreeRoot: true,
        maxConcurrentWorkers: 9,
      })
      assert.equal(existsSync(expectedAbs), true)
      assert.equal(saved.settings.worktreeRoot, expectedAbs)
      assert.equal(saved.snapshot.settings.worktreeRoot, expectedAbs)
      assert.equal(runtime.getSettings().worktreeRoot, expectedAbs)
      assert.equal(runtime.getSettings().maxConcurrentWorkers, 9)
      const persisted = JSON.parse(readFileSync(settingsFile, 'utf8'))
      assert.equal(persisted.worktreeRoot, expectedAbs)

      const restarted = new SuperAgentRuntime(fakeCtx(), { stateDir })
      assert.equal(restarted.getSettings().worktreeRoot, expectedAbs)

      const blockedFile = path.join(fakeHome, 'blocked-file')
      writeFileSync(blockedFile, 'x', 'utf8')
      await assert.rejects(
        () => dispatchRpc(runtime, 'config/update', {
          worktreeRoot: '～/blocked-file',
          createWorktreeRoot: true,
          maxConcurrentWorkers: 7,
        }),
        /不是目录|文件/,
      )
      assert.equal(runtime.getSettings().worktreeRoot, expectedAbs)
      assert.equal(runtime.getSettings().maxConcurrentWorkers, 9)
      assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).worktreeRoot, expectedAbs)

      if (process.getuid?.() !== 0) {
        const readonlyDir = path.join(fakeHome, 'readonly-wt')
        mkdirSync(readonlyDir)
        chmodSync(readonlyDir, 0o555)
        try {
          await assert.rejects(
            () => dispatchRpc(runtime, 'config/update', { worktreeRoot: readonlyDir }),
            /无写入权限/,
          )
          assert.equal(runtime.getSettings().worktreeRoot, expectedAbs)
          assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).worktreeRoot, expectedAbs)
        } finally {
          chmodSync(readonlyDir, 0o755)
        }

        const persistedBefore = readFileSync(settingsFile, 'utf8')
        chmodSync(stateDir, 0o555)
        try {
          await assert.rejects(
            async () => { runtime.updateSettings({ maxConcurrentWorkers: 11 }) },
            /保存设置失败|settings\.json/,
          )
          assert.equal(runtime.getSettings().maxConcurrentWorkers, 9)
          assert.equal(runtime.getSettings().worktreeRoot, expectedAbs)
          assert.equal(readFileSync(settingsFile, 'utf8'), persistedBefore)
        } finally {
          chmodSync(stateDir, 0o755)
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

test('new single-repo and track worktrees land under unified root while running old worktree stays untouched', async () => {
  await withFakeHome(async (fakeHome) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sa-wt-unified-'))
    const created = []
    const worktrees = []
    try {
      const repoA = initRepo(path.join(dir, 'repo-a'))
      const repoB = initRepo(path.join(dir, 'repo-b'))
      const stateDir = path.join(dir, 'state')
      let seq = 0
      const ensureAgent = (id) => ({ id, steer: async () => {}, followup: async () => {} })
      const ctx = {
        get: (name) => name === 'sessionController'
          ? {
            create: async (req) => {
              created.push(req)
              return { sessionId: `sess_wt_${++seq}` }
            },
            rename: async () => ({}),
            selectModel: async () => ({}),
            resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
          }
          : undefined,
        on: () => () => {},
        logger: { info: () => {}, warn: () => {} },
      }
      const runtime = new SuperAgentRuntime(ctx, { stateDir, defaultWorktreeIsolation: true })
      const wsA = runtime.store.upsertWorkspace({
        id: 'ws_a', name: 'alpha', cwd: repoA, description: '', tags: [],
        defaultOrchestrator: false, orchestratorCombo: '', maxConcurrency: 4,
        worktreeIsolation: true, createdAt: 1, updatedAt: 1,
      })
      const wsB = runtime.store.upsertWorkspace({
        id: 'ws_b', name: 'beta', cwd: repoB, description: '', tags: [],
        defaultOrchestrator: false, orchestratorCombo: '', maxConcurrency: 4,
        worktreeIsolation: true, createdAt: 1, updatedAt: 1,
      })

      const reqOld = runtime.store.addRequest({
        id: 'req_old', text: 'old task', mode: 'fast', state: 'routing',
        createdAt: 1, updatedAt: 1, dispatchIds: [],
      })
      const tOld = runtime.store.createTicketForRequest({ requestId: reqOld.id, title: 'old task', requirement: 'old task', repos: [] }).ticket
      const oldRes = await runtime.dispatchTask({
        requestId: reqOld.id, ticketId: tOld.id, workspaceId: wsA.id, title: 'old task', mandate: 'm', mode: 'new',
      })
      assert.equal(oldRes.ok, true)
      const oldSession = runtime.store.getSession(oldRes.sessionId)
      const oldWt = oldSession.worktree
      worktrees.push(oldWt)
      const realRepoA = realpathSync(repoA)
      assert.equal(oldWt.path.startsWith(path.join(realRepoA, '.superagent-worktrees') + path.sep), true)
      assert.equal(existsSync(oldWt.path), true)
      const oldBranch = oldWt.branch
      const excludeA = path.join(repoA, '.git', 'info', 'exclude')
      const excludeB = path.join(repoB, '.git', 'info', 'exclude')
      const excludeAContent = readFileSync(excludeA, 'utf8')
      const excludeBContent = readFileSync(excludeB, 'utf8')

      const confirm = await dispatchRpc(runtime, 'config/update', { worktreeRoot: '～/sa-unified-wts' })
      assert.equal(confirm.requiresWorktreeRootConfirmation, true)
      await dispatchRpc(runtime, 'config/update', {
        worktreeRoot: '～/sa-unified-wts',
        createWorktreeRoot: true,
      })
      const unifiedRoot = runtime.getSettings().worktreeRoot
      assert.equal(unifiedRoot, path.join(realpathSync(fakeHome), 'sa-unified-wts'))
      assert.equal(existsSync(unifiedRoot), true)

      const reqA = runtime.store.addRequest({
        id: 'req_a', text: 'new single', mode: 'fast', state: 'routing',
        createdAt: 2, updatedAt: 2, dispatchIds: [],
      })
      const tA = runtime.store.createTicketForRequest({ requestId: reqA.id, title: 'new single repo task', requirement: 'new single', repos: [] }).ticket
      const resA = await runtime.dispatchTask({
        requestId: reqA.id, ticketId: tA.id, workspaceId: wsA.id, title: 'new single repo task', mandate: 'm', mode: 'new',
      })
      const wtA = runtime.store.getSession(resA.sessionId).worktree
      worktrees.push(wtA)
      assert.equal(path.dirname(wtA.path), unifiedRoot)
      assert.equal(path.basename(wtA.path).startsWith('repo-a--'), true)

      const reqB = runtime.store.addRequest({
        id: 'req_b', text: 'track task', mode: 'fast', state: 'routing', trackId: 'TRK-1',
        createdAt: 3, updatedAt: 3, dispatchIds: [],
      })
      const tB = runtime.store.createTicketForRequest({ requestId: reqB.id, title: 'track child task', requirement: 'track task', repos: ['fan56/demo'] }).ticket
      const resB = await runtime.dispatchTask({
        requestId: reqB.id, ticketId: tB.id, workspaceId: wsB.id, title: 'track child task', mandate: 'm',
        mode: 'new', trackId: 'TRK-1', targetMode: 'worktree',
      })
      const wtB = runtime.store.getSession(resB.sessionId).worktree
      worktrees.push(wtB)
      assert.equal(path.dirname(wtB.path), unifiedRoot)
      assert.equal(path.basename(wtB.path).startsWith('repo-b--'), true)
      assert.equal(existsSync(path.join(repoB, '.superagent-worktrees')), false)

      const directRaw = await createTicketWorktree({
        repoCwd: repoB,
        worktreeRoot: '～/sa-unified-wts',
        workspaceName: 'beta',
        ticketKey: 'T-99',
        title: 'direct full-width',
      })
      worktrees.push(directRaw)
      assert.equal(path.dirname(directRaw.path), unifiedRoot)
      assert.equal(path.basename(directRaw.path).startsWith('repo-b--'), true)

      assert.equal(readFileSync(excludeA, 'utf8'), excludeAContent)
      assert.equal(readFileSync(excludeB, 'utf8'), excludeBContent)
      assert.equal(runtime.store.getSession(oldRes.sessionId).worktree.path, oldWt.path)
      assert.equal(existsSync(oldWt.path), true)
      assert.equal(execFileSync('git', ['-C', oldWt.path, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), oldBranch)
    } finally {
      for (const wt of worktrees) {
        try { await cleanupWorktree(wt, { force: true }) } catch { /* ignore */ }
      }
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
