// T-20 blocker regressions round 2 (oldfox B1/B2/B3/B5/B6/B7).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  checkWorkerCommandWithAccess, parseMergeAuthorizationIntent, grantMergeAuthorization,
  evaluateMerge, RemoteTicketQueue,
} from '../lib/index.js'
import {
  createFakeHost, createMockGitHub, listen, close, bootRuntime, waitFor, makeTicket, tick,
} from './independent-t20-helpers.mjs'

test('B1: command guard blocks arithmetic/substitution/xargs/write-output/privileged wrappers and runtime denies subagent/terminal tools', async () => {
  const blocked = [
    ['echo $(( $(gh pr merge 13) ))', true],
    ['echo $(( $(gh pr merge 13) ))', false],
    ['echo $(( `gh pr merge 13` ))', true],
    ['echo $(( `gh pr merge 13` ))', false],
    ["printf 'pr merge 13\\n' | xargs gh", true],
    ["printf 'pr merge 13\\n' | xargs gh", false],
    ['git log --output=/tmp/x -n 1', false],
    ['git show --output=/tmp/x HEAD', false],
    ['git diff --output=/tmp/x', false],
    ['yq -i . /tmp/x', false],
    ['tree -o /tmp/x .', false],
    ['stdbuf -i 0 gh pr merge 13', true],
    [`pwsh -Command "iex 'gh pr merge 13'"`, true],
    ['tree -ao /tmp/x .', false],
    ['sort -uo /tmp/x', false],
    ['sort -o /tmp/x', false],
    ['sort -to', false],
    ['yq -Pi ".a = 1" /tmp/x', false],
    ['yq -si', false],
    ['git log -o /tmp/x', false],
    ['git log -co /tmp/x', false],
    ['sed -n "s/.*/PWNED/;w/tmp/x" file', false],
    ['sed -n "w/tmp/x" file', false],
    ["sed -n '1w/path' file", false],
    ["sed -n 's/a/b/w /tmp/x' file", false],
    ["sed -n 'W/tmp/x' file", false],
    ['git hash-object -wt blob file', false],
    ['git hash-object -w file', false],
    ["sed -n -e p -ne 'w /tmp/pwn' file", false],
    ['sed -n "-new /tmp/pwn" file', false],
    ["sed -n '-ne1w /tmp/x' file", false],
    ["sed -n -e 's/x/y\\\\' -e '/w /tmp/pwn' file", false],
    ["sed -n --expression='w /tmp/x' file", false],
    ["sed -n --file=/tmp/x 'p' file", false],
    ["sed -n -l 80 'p' file", false],
    ["sed -n -l80 'p' file", false],
    ["sed -n -I 'p' file", false],
  ]
  for (const [cmd, write] of blocked) {
    assert.equal(checkWorkerCommandWithAccess(cmd, write).allowed, false, `${write ? 'write' : 'read'}: ${cmd}`)
  }
  const allowed = [
    ['echo $((1+2))', false],
    ['gh issue view 20', false],
    ['gh pr checks 13', false],
    ['gh api repos/fan56/x/issues/20/comments', false],
    ['npm run check', false],
    ['tree -L 2 .', false],
    ['sort file.txt', false],
    ["yq -P '.a' f.yml", false],
    ['git log --oneline -5', false],
    ['git hash-object file', false],
  ]
  for (const [cmd, write] of allowed) {
    assert.equal(checkWorkerCommandWithAccess(cmd, write).allowed, true, `${write ? 'write' : 'read'}: ${cmd}`)
  }
  // Read-only Tickets disable sed entirely (even safe print/substitute forms); reason must say so.
  const readOnlySed = [
    "sed -n 's/a/b/p' file", "sed -n 'p' file", "sed -n 'p' work.txt",
    "sed -n -e 's/a/b/p' -e 'p' file", 'sed -n -e p file', "sed -n -- 'p' file",
    "sed -n -l 80 'p' file", "sed -n -l80 'p' file", "sed -n -I 'p' file",
  ]
  for (const cmd of readOnlySed) {
    const d = checkWorkerCommandWithAccess(cmd, false)
    assert.equal(d.allowed, false, `read-only must deny sed: ${cmd}`)
    assert.match(String(d.reason ?? ''), /只读模式禁用 sed/, `reason must mention read-only sed ban: ${cmd}`)
  }
  // Write mode keeps safe sed working (p, s///p, multi -e, -E, --posix, --).
  const writeSafeSed = [
    "sed -n 's/a/b/p' file", "sed -n 'p' file", "sed -n -e 's/a/b/p' -e 'p' file",
    'sed -n -e p file', "sed -n -- 'p' file", "sed -E 's/(a)/\\1/p' file",
    "sed --posix -n 's/a/b/p' file",
  ]
  for (const cmd of writeSafeSed) {
    assert.equal(checkWorkerCommandWithAccess(cmd, true).allowed, true, `write mode safe sed: ${cmd}`)
  }
  // Write mode still rejects sed write-file / execute commands.
  for (const cmd of ["sed 'w /tmp/x' file", "sed -n 's/a/b/w /tmp/x' file", "sed 'e echo hi' file"]) {
    assert.equal(checkWorkerCommandWithAccess(cmd, true).allowed, false, `write mode unsafe sed: ${cmd}`)
  }

  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host)
  try {
    runtime.store.upsertTicket(makeTicket({ id: 'T-1', title: 'guard ticket', repos: ['fan56/x'], writeAccess: true, origin: { requestId: 'r1', provider: 'chat' } }))
    const started = await runtime.startTicketWorker(runtime.store.getTicket('T-1'))
    assert.equal(started.ok, true)
    const sess = runtime.store.data.sessions.find(s => s.ticketId === 'T-1')
    const tools = host.toolsByAgent.get(sess.id)
    assert.ok(tools?.guards?.length >= 1, 'worker guard registered')
    const guard = tools.guards[0]
    for (const name of ['subagent', 'subagent_fork', 'terminal_send', 'terminal_open']) {
      const reason = guard({ name, arguments: {} })
      assert.ok(reason && /不允许/.test(String(reason)), `${name} must be denied: ${reason}`)
    }
  } finally {
    runtime.stop(); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B2: merge intent parser rejects deferral/conditional/hold wording and accepts only explicit affirmatives', () => {
  for (const s of ['合并先缓缓', '合并缓一缓', '合并先放一放', '合并先搁置', '合并不是现在', 'merge when ready', 'merge once ready', 'merge once checks pass', 'merge after approval', 'merge after checks pass']) {
    assert.equal(parseMergeAuthorizationIntent(s), undefined, s)
  }
  assert.deepEqual(parseMergeAuthorizationIntent('合并'), { scope: 'merge' })
  assert.deepEqual(parseMergeAuthorizationIntent('合并并发版'), { scope: 'merge_and_release' })
  assert.deepEqual(parseMergeAuthorizationIntent('用户说可以合并发版，测试过了'), { scope: 'merge_and_release' })
})

test('B3: missing grant-time head snapshot stays denied across retries and never self-authorizes from live pr.headSha', async () => {
  const repo = 'fan56/dsh-superagent'
  const mock = createMockGitHub({
    pulls: { 52: { title: 'no-snapshot PR', state: 'open', headBranch: 'sa/t-52-x', body: 'Fix\n<!-- dsh-superagent:ticket=T-52 -->', author: 'fan56', headSha: 'live52', headRepo: repo, labels: ['superagent'] } },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo] })
  try {
    const t = makeTicket({
      id: 'T-52', title: 'missing snapshot', repos: [repo], writeAccess: true, origin: { requestId: 'r52', provider: 'chat' },
      ownPrs: [{ provider: 'github', host: 'github.com', repo, number: 52, url: 'http://mock/52', branch: 'sa/t-52-x', state: 'open', ciState: 'unknown', claimedAt: 1 }],
    })
    runtime.store.upsertTicket(t)
    grantMergeAuthorization(runtime.store.getTicket('T-52'), { grantedBy: 'user', quote: '合并', scope: 'merge', now: 100 })
    assert.equal(runtime.store.getTicket('T-52').mergeAuthorization.authorizedHeadShas, undefined)
    const r1 = await runtime.processMergeAuthorization('T-52')
    assert.equal(r1.ok, false)
    assert.equal(mock.state.merges.length, 0)
    assert.ok(runtime.store.getTicket('T-52').ownPrs[0].headSha === 'live52', 'first attempt may persist live head')
    const r2 = await runtime.processMergeAuthorization('T-52')
    assert.equal(r2.ok, false, 'second attempt with persisted live head still denied')
    assert.equal(mock.state.merges.length, 0, 'no merge ever from missing authorization snapshot')
    assert.match(JSON.stringify(r2.blocked ?? r2.error ?? ''), /head|授权|快照|重新确认/i)
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B3: GitLab pipeline skipped/sha-mismatch/missing-with-config/API-error never merge; missing pipeline with config 404 may merge via evidence', async () => {
  const repo = 'team-a/alert-service'
  const state = { mode: 'skipped', merges: 0 }
  const server = createServer((req, res) => {
    const u = new URL(req.url, 'http://local')
    const p = decodeURIComponent(u.pathname)
    const json = (obj, status = 200) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)) }
    if (p === '/api/v4/user') return json({ username: 'fan56' })
    if (/\/merge_requests\/91\/merge$/.test(p) && req.method === 'PUT') {
      state.merges++
      return json({ state: 'merged', iid: 91 })
    }
    if (/\/merge_requests\/91$/.test(p)) return json({
      iid: 91, title: 'MR', state: 'opened', web_url: 'http://mock/mr/91', source_branch: 'sa/t-91-x', sha: 'sha91',
      description: 'Fix\n<!-- dsh-superagent:ticket=T-91 -->', author: { username: 'fan56' },
      source_project: { path_with_namespace: repo }, has_conflicts: false, draft: false,
    })
    if (/\/merge_requests\/91\/pipelines$/.test(p)) {
      if (state.mode === 'error') return json({ message: 'boom' }, 500)
      if (state.mode === 'skipped') return json([{ status: 'skipped', sha: 'sha91' }])
      if (state.mode === 'sha-mismatch') return json([{ status: 'success', sha: 'oldsha' }])
      if (state.mode === 'no-pipeline-config' || state.mode === 'no-pipeline-noconfig') return json([])
      return json([{ status: 'success', sha: 'sha91' }])
    }
    if (/\/repository\/files\//.test(p)) {
      if (state.mode === 'no-pipeline-noconfig') return json({ message: '404 File Not Found' }, 404)
      return json({ file_name: '.gitlab-ci.yml', content: 'stages: [test]' })
    }
    return json({ message: 'unhandled ' + p }, 404)
  })
  const base = await listen(server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, {
    gitlabBase: base, gitlabRepos: [repo], settings: { gitlabUsername: 'fan56' },
  })
  try {
    const makeGitLabTicket = () => runtime.store.upsertTicket(makeTicket({
      id: 'T-91', title: 'gitlab ci fail closed', repos: [repo], writeAccess: true, origin: { requestId: 'r91', provider: 'chat' },
      ownPrs: [{ provider: 'gitlab', host: 'gitlab.com', repo, number: 91, url: 'http://mock/mr/91', branch: 'sa/t-91-x', state: 'open', ciState: 'success', headSha: 'sha91', mergeable: true, claimedAt: 1 }],
      lastReport: { state: 'ready', summary: 'ready', evidence: 'npm test passed 20 passed', at: 1 },
    }))
    for (const mode of ['skipped', 'sha-mismatch', 'no-pipeline-config', 'error']) {
      state.mode = mode
      state.merges = 0
      makeGitLabTicket()
      grantMergeAuthorization(runtime.store.getTicket('T-91'), { grantedBy: 'user', quote: '合并', scope: 'merge', now: 200 })
      const res = await runtime.processMergeAuthorization('T-91')
      assert.equal(res.merged?.length ?? 0, 0, `${mode}: must not merge`)
      assert.ok((res.blocked ?? []).length > 0, `${mode}: blocked with reason: ${JSON.stringify(res)}`)
      assert.equal(state.merges, 0, `${mode}: zero merge API calls`)
      assert.equal(runtime.store.getTicket('T-91').ownPrs[0].state, 'open')
      assert.equal(runtime.store.getTicket('T-91').mergeAuthorization.consumedPrs, undefined)
    }

    // No pipeline and .gitlab-ci.yml truly absent (404) -> unknown CI; explicit textual test evidence may authorize.
    state.mode = 'no-pipeline-noconfig'
    state.merges = 0
    makeGitLabTicket()
    grantMergeAuthorization(runtime.store.getTicket('T-91'), { grantedBy: 'user', quote: '合并', scope: 'merge', now: 210 })
    const evidenceRes = await runtime.processMergeAuthorization('T-91')
    assert.deepEqual(evidenceRes.merged, [`${repo}#91`], `config-404 + explicit evidence may merge: ${JSON.stringify(evidenceRes)}`)
    assert.equal(state.merges, 1, 'merge API called exactly once for the allowed evidence case')
  } finally {
    runtime.stop(); await close(server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B3: GitHub check runs all skipped/neutral yield unknown (need evidence); all success is success', async () => {
  const repo = 'fan56/dsh-superagent'
  const mock = createMockGitHub({
    pulls: {
      53: { title: 'skipped checks', state: 'open', headBranch: 'sa/t-53-x', body: 'Fix\n<!-- dsh-superagent:ticket=T-53 -->', author: 'fan56', headSha: 'sha53', headRepo: repo, labels: ['superagent'] },
      54: { title: 'all success checks', state: 'open', headBranch: 'sa/t-54-x', body: 'Fix\n<!-- dsh-superagent:ticket=T-54 -->', author: 'fan56', headSha: 'sha54', headRepo: repo, labels: ['superagent'] },
    },
    checks: {
      sha53: [{ status: 'completed', conclusion: 'skipped' }, { status: 'completed', conclusion: 'neutral' }],
      sha54: [{ status: 'completed', conclusion: 'success' }],
    },
  })
  const base = await listen(mock.server)
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo] })
  try {
    const mk = (id, num, sha, lastReport) => makeTicket({
      id, title: 'gh checks', repos: [repo], writeAccess: true, origin: { requestId: 'r' + id, provider: 'chat' },
      ownPrs: [{ provider: 'github', host: 'github.com', repo, number: num, url: `http://mock/${num}`, branch: `sa/t-${num}-x`, state: 'open', ciState: 'success', headSha: sha, mergeable: true, claimedAt: 1 }],
      ...(lastReport ? { lastReport } : {}),
    })
    runtime.store.upsertTicket(mk('T-53', 53, 'sha53'))
    grantMergeAuthorization(runtime.store.getTicket('T-53'), { grantedBy: 'user', quote: '合并', scope: 'merge', now: 100 })
    const noEvidence = await runtime.processMergeAuthorization('T-53')
    assert.equal(noEvidence.merged?.length ?? 0, 0, 'skipped/neutral checks without evidence must not merge')
    assert.equal(mock.state.merges.length, 0)
    assert.match(JSON.stringify(noEvidence.blocked ?? ''), /CI|测试|证据|unknown/i)

    runtime.store.upsertTicket(mk('T-53', 53, 'sha53', { state: 'ready', summary: 'tests pass', evidence: 'npm test passed 15 passed', at: 2 }))
    grantMergeAuthorization(runtime.store.getTicket('T-53'), { grantedBy: 'user', quote: '合并', scope: 'merge', now: 110 })
    const withEvidence = await runtime.processMergeAuthorization('T-53')
    assert.deepEqual(withEvidence.merged, [`${repo}#53`], `skipped/neutral + evidence may merge: ${JSON.stringify(withEvidence)}`)
    assert.equal(mock.state.merges.length, 1)

    runtime.store.upsertTicket(mk('T-54', 54, 'sha54'))
    grantMergeAuthorization(runtime.store.getTicket('T-54'), { grantedBy: 'user', quote: '合并', scope: 'merge', now: 120 })
    const allSuccess = await runtime.processMergeAuthorization('T-54')
    assert.deepEqual(allSuccess.merged, [`${repo}#54`], `all-success checks merge without evidence: ${JSON.stringify(allSuccess)}`)
    assert.equal(mock.state.merges.length, 2)
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B5: resolveAgent error fails dispatch, aborts session/releases slot, clears remote running hold', async () => {
  const repo = 'fan56/dsh-superagent'
  const mock = createMockGitHub({})
  const base = await listen(mock.server)
  const host = createFakeHost()
  const origGet = host.ctx.get
  host.ctx.get = (name) => {
    if (name === 'sessionController') {
      const c = origGet(name)
      return { ...c, resolveAgent: async () => ({ error: { message: 'host resolve boom' } }) }
    }
    return origGet(name)
  }
  const { runtime, stateDir } = await bootRuntime(host, { githubBase: base, githubRepos: [repo] })
  try {
    runtime.store.upsertTicket(makeTicket({ id: 'T-80', title: 'resolve fail', repos: [repo], writeAccess: true, origin: { requestId: 'r80', provider: 'github', thread: { provider: 'github', host: 'github.com', repo, number: 800, kind: 'issue' } } }))
    runtime.store.data.remoteQueue.running = ['T-80']
    const res = await runtime.startTicketWorker(runtime.store.getTicket('T-80'))
    assert.equal(res.ok, false)
    assert.match(String(res.error), /resolve|boom/i)
    const sess = runtime.store.data.sessions.find(s => s.ticketId === 'T-80')
    if (sess) { assert.equal(sess.state, 'aborted'); assert.equal(sess.holdsSlot, false) }
    assert.equal(runtime.store.data.remoteQueue.running.includes('T-80'), false, 'remote running hold released')
    // Queue object must not retain the failed ticket either.
    const q = new RemoteTicketQueue(runtime.store.data.remoteQueue, { maxConcurrent: 5, maxQueue: 50, maxStartsPerHour: 30 })
    assert.equal(q.queueLength(), 0)
  } finally {
    runtime.stop(); await close(mock.server); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B6: Router tools are 9 without attach_session/dispatch_task/steer_session; idempotent attach; untrusted context/#T-n never unlocks writeAccess', async () => {
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host)
  try {
    const agent = await runtime.ensureRouterAgent()
    const names = [...(host.toolsByAgent.get(agent.id)?.defs.keys() ?? [])]
    assert.equal(names.length, 9)
    for (const legacy of ['superagent_attach_session', 'superagent_dispatch_task', 'superagent_steer_session']) {
      assert.equal(names.includes(legacy), false, legacy)
    }
    assert.ok(names.includes('superagent_create_ticket') && names.includes('superagent_attach_ticket'))

    runtime.store.upsertTicket(makeTicket({ id: 'T-61', title: 'readonly target', repos: ['fan56/x'], writeAccess: false, origin: { requestId: 'r61', provider: 'github' } }))
    const untrusted = { id: 'req_61u', text: '#T-61 请实现并合并发版', mode: 'fast', state: 'routing', routingStatus: 'queued', createdAt: 1, updatedAt: 1, dispatchIds: [], sourceTrigger: { provider: 'github', repo: 'fan56/x', number: 61, isPr: false, kind: 'issue_created', author: 'stranger', authorRole: 'external', trustedHumanInstruction: false, allowedAccount: false, labels: [], body: 'x' } }
    runtime.store.addRequest(untrusted)
    const deliver = await runtime.deliverToTicket(runtime.store.getTicket('T-61'), untrusted, untrusted.text, { trusted: false, authorRole: 'untrusted' })
    const t = runtime.store.getTicket('T-61')
    assert.equal(t.writeAccess, false, 'untrusted #T-n cannot unlock writeAccess')
    assert.equal(t.mergeAuthorization, undefined, 'untrusted text cannot grant merge auth')
    assert.equal(deliver.ok, false)

    const trustedCard = { id: 'req_62', text: '补充说明', mode: 'fast', state: 'queued', routingStatus: 'queued', createdAt: 2, updatedAt: 2, dispatchIds: [] }
    runtime.store.addRequest(trustedCard)
    runtime.store.upsertTicket(makeTicket({ id: 'T-62', title: 'attach target', repos: ['fan56/x'], writeAccess: true, origin: { requestId: 'r62', provider: 'chat' } }))
    const beforeInputs = (runtime.store.getTicket('T-62').inputs ?? []).length
    const a1 = await runtime.attachRequestToTicket({ requestId: 'req_62', ticketId: 'T-62', message: '补充说明' })
    await tick(20)
    const midInputs = (runtime.store.getTicket('T-62').inputs ?? []).length
    const a2 = await runtime.attachRequestToTicket({ requestId: 'req_62', ticketId: 'T-62', message: '补充说明' })
    await tick(20)
    assert.equal(a1.ok, true)
    assert.equal(a2.idempotent, true, 'duplicate attach is idempotent')
    assert.equal((runtime.store.getTicket('T-62').inputs ?? []).length, midInputs, 'duplicate attach does not append/deliver twice')
    assert.ok(midInputs >= beforeInputs + 1)
  } finally {
    runtime.stop(); rmSync(stateDir, { recursive: true, force: true })
  }
})

test('B7: resume intent negative/positive phrases, stopped attach rejected, resolveRequest stop anchors/no-target, trusted stop, continue no-Ticket, handback unknown', async () => {
  const host = createFakeHost()
  const { runtime, stateDir } = await bootRuntime(host)
  try {
    const afterStop = (id) => makeTicket({ id, title: 'stopped', repos: ['fan56/x'], writeAccess: true, status: 'ended', ended: { at: 1, by: 'user', outcome: 'stopped' }, origin: { requestId: 'r' + id, provider: 'chat' } })
    const negatives = ['先别继续', '不要恢复，保持停止', 'do not resume', '能不能继续？']
    for (let i = 0; i < negatives.length; i++) {
      const id = `T-${800 + i}`
      runtime.store.upsertTicket(afterStop(id))
      const card = { id: `req_7n${i}`, text: negatives[i], mode: 'fast', state: 'queued', routingStatus: 'queued', createdAt: 1, updatedAt: 1, dispatchIds: [] }
      const r = await runtime.deliverToTicket(runtime.store.getTicket(id), card, card.text, { trusted: true })
      assert.equal(r.ok, false, negatives[i])
      assert.equal(runtime.store.getTicket(id).status, 'ended', `${negatives[i]} must not resume`)
    }
    const positives = ['继续', '恢复', '继续做吧']
    for (let i = 0; i < positives.length; i++) {
      const id = `T-${810 + i}`
      runtime.store.upsertTicket(afterStop(id))
      const card = { id: `req_7p${i}`, text: positives[i], mode: 'fast', state: 'queued', routingStatus: 'queued', createdAt: 1, updatedAt: 1, dispatchIds: [] }
      const r = await runtime.deliverToTicket(runtime.store.getTicket(id), card, card.text, { trusted: true })
      assert.equal(r.ok, true, `${positives[i]}: ${JSON.stringify(r)}`)
      assert.equal(runtime.store.getTicket(id).status, 'open', `${positives[i]} resumes`)
    }

    // attachToSession to a stopped Ticket is rejected without explicit trusted-resume flag.
    runtime.store.upsertTicket(afterStop('T-790'))
    runtime.store.upsertSession({ id: 's790', ticketKey: 'T-790', ticketId: 'T-790', workspaceId: 'ws_ind', title: 'w', state: 'idle', turns: 0, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false, orchestratorEnabled: false, createdAt: 1, updatedAt: 1 })
    const reqS = { id: 'req_7s', text: '继续', mode: 'fast', state: 'queued', routingStatus: 'queued', createdAt: 1, updatedAt: 1, dispatchIds: [] }
    runtime.store.addRequest(reqS)
    const att = await runtime.attachToSession({ requestId: 'req_7s', sessionId: 's790', message: '继续' })
    assert.equal(att.ok, false)
    assert.match(String(att.error), /stopped|resume/i)
    assert.equal(runtime.store.getTicket('T-790').status, 'ended')

    // resolveRequest stop with contextTicketId stops Ticket and releases remote queue hold.
    runtime.store.upsertTicket(makeTicket({ id: 'T-71', title: 'resolve stop', repos: ['fan56/x'], writeAccess: true, origin: { requestId: 'r71', provider: 'chat' } }))
    runtime.store.data.remoteQueue.running = ['T-71']
    const req71 = { id: 'req_71', text: 'x', mode: 'fast', state: 'routing', createdAt: 1, updatedAt: 1, dispatchIds: [] }
    runtime.store.addRequest(req71)
    const stopped = await runtime.resolveRequest({ requestId: 'req_71', action: 'stop', message: 'stop', contextTicketId: 'T-71' })
    assert.equal(stopped.ok, true)
    assert.equal(runtime.store.getTicket('T-71').status, 'ended')
    assert.equal(runtime.store.getTicket('T-71').ended.outcome, 'stopped')
    assert.equal(runtime.store.data.remoteQueue.running.includes('T-71'), false)
    const noTarget = await runtime.resolveRequest({ requestId: 'req_missing', action: 'stop', message: 'stop' })
    assert.equal(noTarget.ok, false)
    assert.equal(runtime.store.getTicket('T-71').status, 'ended')

    // Trusted "停止" through deliverToTicket stops ticket, starts no worker.
    runtime.store.upsertTicket(makeTicket({ id: 'T-72', title: 'stop phrase', repos: ['fan56/x'], writeAccess: true, origin: { requestId: 'r72', provider: 'chat' } }))
    const card72 = { id: 'req_72', text: '停止', mode: 'fast', state: 'queued', routingStatus: 'queued', createdAt: 1, updatedAt: 1, dispatchIds: [] }
    const r72 = await runtime.deliverToTicket(runtime.store.getTicket('T-72'), card72, '停止', { trusted: true })
    assert.equal(r72.ok, true)
    assert.equal(r72.reason, 'stopped')
    assert.equal(runtime.store.getTicket('T-72').status, 'ended')
    assert.equal(runtime.store.data.sessions.some(s => s.ticketId === 'T-72'), false, 'trusted stop starts no Worker')

    // dispatchTask mode continue without any Ticket is rejected.
    const bare = await runtime.submitRequest({ text: 'bare continue', workspaceId: 'ws_ind' })
    const cont = await runtime.dispatchTask({ requestId: bare.id, workspaceId: 'ws_ind', title: 'x', mandate: 'x', mode: 'continue', sessionId: 'nope' })
    assert.equal(cont.ok, false)
    assert.match(String(cont.error), /Ticket required/i)

    // handback_input with unknown requestId returns ok:false and does not mutate state.
    runtime.store.upsertTicket(makeTicket({ id: 'T-73', title: 'handback target', repos: ['fan56/x'], writeAccess: true, origin: { requestId: 'r73', provider: 'chat' } }))
    const started = await runtime.startTicketWorker(runtime.store.getTicket('T-73'))
    assert.equal(started.ok, true)
    const sess73 = runtime.store.data.sessions.find(s => s.ticketId === 'T-73')
    const defs = host.toolsByAgent.get(sess73.id)?.defs
    const handback = defs?.get('superagent_handback_input')
    assert.ok(handback, 'handback tool bound')
    const hb = await handback.execute({ requestId: 'unknown-request-id', reason: 'misroute' })
    assert.equal(hb.ok, false)
    assert.equal(runtime.store.data.requests.some(r => r.id === 'unknown-request-id'), false, 'unknown handback creates no Request')
    assert.equal(runtime.store.data.requests.some(r => (r.handbacks ?? []).some(h => h.ticketId === 'T-73')), false, 'unknown handback appends no handback marker')
  } finally {
    runtime.stop(); rmSync(stateDir, { recursive: true, force: true })
  }
})
