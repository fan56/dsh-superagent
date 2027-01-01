import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyPullClaim,
  authorizationCovers,
  checkWorkerCommand,
  checkWorkerCommandWithAccess,
  claimPull,
  consumeMergeAuthorization,
  createEmptyState,
  evaluateMerge,
  grantMergeAuthorization,
  nextPatchVersion,
  Outbox,
  parseMergeAuthorizationIntent,
  RemoteTicketQueue,
  RouterPump,
} from '../lib/index.js'

function ticket(over = {}) {
  return {
    id: 'T-20', title: 'x', requirement: 'x', repos: ['fan56/dsh-superagent'], writeAccess: true,
    origin: { requestId: 'r1', provider: 'github', thread: { provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 20, kind: 'issue' } },
    threads: [], ownPrs: [], relatedRefs: [], assignments: [], status: 'open', createdAt: 1, updatedAt: 1,
    ...over,
  }
}

function pull(over = {}) {
  return {
    provider: 'github', host: 'https://github.com', repo: 'fan56/dsh-superagent', number: 15,
    url: 'https://github.com/fan56/dsh-superagent/pull/15', author: 'fan56',
    branch: 'sa/t-20-fix-ci', body: 'fix\n<!-- dsh-superagent:ticket=T-20 -->', state: 'open',
    isFork: false, ...over,
  }
}

test('claimPull enforces host, scope, identity, author and exclusivity', () => {
  const t = ticket()
  const opts = { configuredHost: 'https://github.com', agentLogin: 'fan56', otherTickets: [] }
  assert.equal(claimPull(pull(), t, opts).ok, true)
  assert.equal(claimPull(pull(), t, opts).mode, 'own')

  // Loopback / test coordinates never match production host.
  const badHost = claimPull(pull({ host: 'http://127.0.0.1:50244', url: 'http://127.0.0.1:50244/fan56/dsh-superagent/pull/101' }), t, opts)
  assert.equal(badHost.ok, false)
  assert.equal(badHost.code, 'host-mismatch')
  // Non-monitored test repo is outside the ticket repo scope.
  assert.equal(claimPull(pull({ repo: 'fan56/demo' }), t, opts).code, 'repo-not-in-scope')
  // Fork and mismatched author rejected.
  assert.equal(claimPull(pull({ isFork: true }), t, opts).code, 'fork-rejected')
  assert.equal(claimPull(pull({ author: 'stranger' }), t, opts).code, 'author-mismatch')

  // Marker and branch disagree -> reject and record the conflict instead of guessing.
  const conflict = claimPull(pull({ branch: 'sa/t-21-other' }), t, opts)
  assert.equal(conflict.ok, false)
  assert.equal(conflict.code, 'marker-branch-conflict')
  assert.deepEqual(conflict.conflict, { bodyTicketId: 'T-20', branchTicketId: 'T-21' })

  // Either identity channel alone identifies the ticket.
  assert.equal(claimPull(pull({ body: 'no marker' }), t, opts).ok, true)
  assert.equal(claimPull(pull({ body: 'no marker', branch: 'feature/x' }), t, opts).code, 'missing-ticket-identity')

  // Exclusivity: another open ticket that already owns the PR blocks the claim.
  const ownedByOther = claimPull(pull(), t, {
    ...opts,
    otherTickets: [{ id: 'T-21', status: 'open', ownPrs: [{ provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 15 }] }],
  })
  assert.equal(ownedByOther.ok, false)
  assert.equal(ownedByOther.code, 'already-owned')
  // A closed ticket does not block.
  const closedOther = claimPull(pull(), t, {
    ...opts,
    otherTickets: [{ id: 'T-21', status: 'ended', ownPrs: [{ provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 15 }] }],
  })
  assert.equal(closedOther.ok, true)
})

test('claimPull supports cross-repo tickets and origin PR tracking without ownPrs', () => {
  const cross = ticket({ id: 'T-30', repos: ['org/a', 'org/b'] })
  const opts = { configuredHost: 'https://github.com', agentLogin: 'fan56', otherTickets: [] }
  const a = applyPullClaim(cross, pull({ repo: 'org/a', branch: 'sa/t-30-a', body: '<!-- dsh-superagent:ticket=T-30 -->', number: 1 }), opts, 10)
  const b = applyPullClaim(cross, pull({ repo: 'org/b', branch: 'sa/t-30-b', body: '<!-- dsh-superagent:ticket=T-30 -->', number: 2 }), opts, 11)
  assert.equal(a.ok, true)
  assert.equal(b.ok, true)
  assert.equal(cross.ownPrs.length, 2)
  assert.equal(cross.ownPrs.every(p => p.state === 'open'), true)
  assert.equal(claimPull(pull({ repo: 'org/c', branch: 'sa/t-30-c', body: '<!-- dsh-superagent:ticket=T-30 -->' }), cross, opts).code, 'repo-not-in-scope')
  // A claimed PR thread is subscribed in own mode.
  assert.ok(cross.threads.some(th => th.mode === 'own' && th.ref.repo === 'org/a' && th.ref.number === 1))

  const origin = ticket({
    id: 'T-40', repos: ['fan56/dsh-superagent'],
    origin: { requestId: 'r4', provider: 'github', thread: { provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 40, kind: 'pr' } },
  })
  const incoming = applyPullClaim(origin, pull({ number: 40, branch: 'feature/external', body: 'external PR' }), opts, 12)
  assert.equal(incoming.ok, true)
  assert.equal(incoming.mode, 'incoming')
  assert.equal(origin.ownPrs.length, 0)
})

test('command guard blocks raw outbound comments, merges, releases and allows read-only queries', () => {
  const blocked = [
    'gh issue comment 20 --body "hello"',
    'gh pr comment 13 --body "hi"',
    'gh pr merge 13 --squash',
    'gh issue close 12',
    'gh release create v1.0.0',
    'gh api -X POST repos/fan56/x/issues/20/comments -f body=hi',
    'gh api --method PATCH repos/fan56/x/issues/comments/9 -f body=update',
    'glab issue note 20 -m "hi"',
    'glab mr note 13 -m "hi"',
    'glab mr merge 13',
    'glab release create v1.0.0',
    'git push origin refs/tags/v0.3.26',
    // B1: protected branches are never directly pushable, even with writeAccess=true.
    'git push origin main',
    'git push origin HEAD:refs/heads/master',
    'gh pr checks 13 && gh pr merge 13 --squash',
    // B1 bypass forms: nested shells, command substitution, raw provider API writes, label routing.
    "sh -c 'gh issue comment 20 --body hi'",
    'bash -lc "gh pr merge 13 --squash"',
    'echo $(gh issue comment 20 --body hi)',
    'echo `gh pr comment 13 --body hi`',
    'gh api -X POST repos/fan56/x/issues -f title=x -f labels=track:TRK-1',
    'gh api --method PUT repos/fan56/x/pulls/13/merge',
    'glab api -X POST projects/1/issues/2/notes -f body=hi',
    'glab api -X PUT projects/1/merge_requests/2/merge',
    'gh issue edit 20 --add-label track:TRK-1',
    'gh issue edit 20 --add-label issue:#20',
    'gh pr create --title x --body y --label track:TRK-1',
    'gh pr create --title x --body y --label superagent,track:TRK-1',
    'glab mr create --title x --description y --label track:TRK-1',
  ]
  for (const cmd of blocked) {
    assert.equal(checkWorkerCommand(cmd).allowed, false, cmd)
    assert.match(checkWorkerCommand(cmd).reason, /SuperAgent/)
  }
  const allowed = [
    'gh issue view 20',
    'gh pr view 13',
    'gh pr checks 13',
    'gh issue list --state open',
    'gh api repos/fan56/x/issues/20/comments',
    'glab mr view 13',
    'gh pr create --title x --body y --label superagent',
    'git push origin sa/t-20-fix',
    'git status --short',
  ]
  for (const cmd of allowed) assert.equal(checkWorkerCommand(cmd).allowed, true, cmd)

  // writeAccess=false is a strict read-only allowlist.
  assert.equal(checkWorkerCommandWithAccess('git commit -m x', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('git push origin sa/t-20-fix', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('node -e "console.log(1)"', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('echo hi > src/a.ts', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('echo hi >> src/a.ts', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('echo $(gh issue comment 20 --body hi)', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('npm test', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('npm run test', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('npm run build', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('npm run check -- --watch', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('npm_config_script_shell=sh npm run check', false).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('git push origin main', true).allowed, false)
  assert.equal(checkWorkerCommandWithAccess('git push origin sa/t-20-fix', true).allowed, true)
  // B1: read-only Tickets allow only exact read-only type-check commands.
  assert.equal(checkWorkerCommandWithAccess('npm run check', false).allowed, true)
  assert.equal(checkWorkerCommandWithAccess('npm run lint', false).allowed, true)
  assert.equal(checkWorkerCommandWithAccess('npx tsc --noEmit', false).allowed, true)
  assert.equal(checkWorkerCommandWithAccess('gh issue view 20', false).allowed, true)
  assert.equal(checkWorkerCommandWithAccess('gh pr checks 13', false).allowed, true)
  assert.equal(checkWorkerCommandWithAccess('gh api repos/fan56/x/issues/20/comments', false).allowed, true)
})

test('remote queue enforces 5-running FIFO, queue cap, rate limit and promotion', () => {
  let now = 1_000_000
  const state = { queue: [], running: [], starts: [] }
  const q = new RemoteTicketQueue(state, { maxConcurrent: 5, maxQueue: 50, maxStartsPerHour: 30, now: () => now })
  assert.equal(q.enqueue('T-1'), 'start')
  for (let i = 2; i <= 5; i++) assert.equal(q.enqueue(`T-${i}`), 'start')
  for (let i = 6; i <= 10; i++) assert.equal(q.enqueue(`T-${i}`), 'queued')
  assert.equal(q.runningCount(), 5)
  assert.equal(q.queueLength(), 5)
  assert.deepEqual(q.drain(), [], 'no free slot -> nothing drains')
  q.release('T-2')
  assert.deepEqual(q.drain(), ['T-6'])
  q.promote('T-10')
  q.release('T-3')
  assert.deepEqual(q.drain(), ['T-10'])

  // queue cap circuit breaker
  const capped = new RemoteTicketQueue({ queue: [], running: [], starts: [] }, { maxConcurrent: 1, maxQueue: 2, maxStartsPerHour: 0, now: () => now })
  assert.equal(capped.enqueue('A'), 'start')
  assert.equal(capped.enqueue('B'), 'queued')
  assert.equal(capped.enqueue('C'), 'queued')
  assert.equal(capped.enqueue('D'), 'remote_queue_full')

  // hourly start rate limit pauses draining until the hour window frees up.
  const limited = new RemoteTicketQueue({ queue: [], running: [], starts: [] }, { maxConcurrent: 5, maxQueue: 10, maxStartsPerHour: 2, now: () => now })
  assert.equal(limited.enqueue('X1'), 'start')
  assert.equal(limited.enqueue('X2'), 'start')
  assert.equal(limited.enqueue('X3'), 'queued')
  limited.release('X1')
  assert.deepEqual(limited.drain(), [], 'rate limit blocks start')
  now += 3600_001
  assert.deepEqual(limited.drain(), ['X3'])
})

test('merge gate requires authorization, own PR, green CI, stable head and idempotent consumption', () => {
  const t = ticket()
  const pr = {
    provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 15,
    url: 'https://github.com/fan56/dsh-superagent/pull/15', branch: 'sa/t-20-fix', state: 'open',
    ciState: 'success', headSha: 'abc', mergeable: true, claimedAt: 1,
  }
  t.ownPrs.push(pr)
  // No authorization -> wait for user.
  assert.equal(evaluateMerge({ ticket: t, pr }).code, 'no-authorization')

  // Authorization snapshots targets + their current head shas.
  grantMergeAuthorization(t, { grantedBy: 'muse', quote: '合并发版', scope: 'merge_and_release', now: 100 })
  assert.deepEqual(t.mergeAuthorization.targetPrs, [{ repo: 'fan56/dsh-superagent', number: 15 }])
  assert.equal(t.mergeAuthorization.authorizedHeadShas['fan56/dsh-superagent#15'], 'abc')
  let d = evaluateMerge({ ticket: t, pr, headSha: 'abc' })
  assert.equal(d.allowed, true)
  assert.equal(d.release, true)
  assert.equal(evaluateMerge({ ticket: t, pr: { ...pr, ciState: 'failure' }, headSha: 'abc' }).code, 'ci-not-green')
  assert.equal(evaluateMerge({ ticket: t, pr: { ...pr, ciState: 'pending' }, headSha: 'abc' }).code, 'ci-not-green')
  assert.equal(evaluateMerge({ ticket: t, pr: { ...pr, ciState: 'unknown' }, headSha: 'abc' }).code, 'ci-not-green')
  assert.equal(evaluateMerge({ ticket: t, pr, ciState: 'unknown', headSha: 'abc' }).code, 'ci-not-green')
  assert.equal(evaluateMerge({ ticket: t, pr, ciCheckError: 'network down', headSha: 'abc' }).code, 'ci-check-failed')
  assert.equal(evaluateMerge({ ticket: t, pr: { ...pr, draft: true }, headSha: 'abc' }).code, 'pr-draft')
  assert.equal(evaluateMerge({ ticket: t, pr: { ...pr, mergeable: false }, headSha: 'abc' }).code, 'pr-not-mergeable')
  assert.equal(evaluateMerge({ ticket: t, pr: { ...pr, mergeable: null }, headSha: 'abc' }).code, 'pr-not-mergeable')
  assert.equal(evaluateMerge({ ticket: t, pr: { ...pr, mergeable: undefined }, headSha: 'abc' }).code, 'pr-not-mergeable')
  assert.equal(evaluateMerge({ ticket: t, pr, headSha: 'def' }).code, 'head-changed')
  assert.equal(evaluateMerge({ ticket: t, pr, headSha: undefined }).code, 'head-changed')

  // PR not in ownPrs is never merged even when an authorization explicitly targets it.
  const external = { ...pr, number: 16 }
  assert.equal(evaluateMerge({ ticket: t, pr: external, headSha: 'abc' }).code, 'authorization-mismatch')
  const t2 = ticket()
  t2.ownPrs.push(pr)
  grantMergeAuthorization(t2, {
    grantedBy: 'muse', quote: '合并', scope: 'merge', now: 100,
    targetPrs: [{ repo: 'fan56/dsh-superagent', number: 16 }],
  })
  assert.equal(evaluateMerge({ ticket: t2, pr: external, headSha: 'abc' }).code, 'not-own-pr')
  // authorization targets restrict the covered PRs.
  t.mergeAuthorization.targetPrs = [{ repo: 'fan56/dsh-superagent', number: 99 }]
  assert.equal(evaluateMerge({ ticket: t, pr, headSha: 'abc' }).code, 'authorization-mismatch')
  assert.equal(authorizationCovers(pr, t.mergeAuthorization), false)
  // Empty/absent targets cover nothing (never unbounded).
  t.mergeAuthorization.targetPrs = []
  assert.equal(evaluateMerge({ ticket: t, pr, headSha: 'abc' }).code, 'authorization-mismatch')
  t.mergeAuthorization.targetPrs = undefined
  assert.equal(authorizationCovers(pr, t.mergeAuthorization), false)

  // Restore a valid authorization snapshot, then consume: same PR is a no-op.
  grantMergeAuthorization(t, { grantedBy: 'muse', quote: '合并发版', scope: 'merge_and_release', now: 150 })
  consumeMergeAuthorization(t, pr, 200)
  assert.equal(t.mergeAuthorization.consumedPrs.length, 1)
  assert.equal(pr.state, 'merged')
  assert.equal(evaluateMerge({ ticket: t, pr: { ...pr, state: 'open' }, headSha: 'abc' }).code, 'already-consumed')
  assert.equal(authorizationCovers({ repo: 'fan56/dsh-superagent', number: 15 }, t.mergeAuthorization), false)
  consumeMergeAuthorization(t, pr, 201)
  assert.equal(t.mergeAuthorization.consumedPrs.length, 1)
  assert.equal(nextPatchVersion('0.3.25'), '0.3.26')

  // intent parser: questions/negations/deferrals are not authorizations; explicit asks are.
  assert.equal(parseMergeAuthorizationIntent('现在要不要合并？'), undefined)
  assert.equal(parseMergeAuthorizationIntent('done, looks good'), undefined)
  assert.equal(parseMergeAuthorizationIntent('先别合并'), undefined)
  assert.equal(parseMergeAuthorizationIntent('不要合并，再等等'), undefined)
  assert.equal(parseMergeAuthorizationIntent('用户说先不要合并发版'), undefined)
  assert.equal(parseMergeAuthorizationIntent('现在还不可以合并'), undefined)
  assert.equal(parseMergeAuthorizationIntent('用户问能不能合并'), undefined)
  assert.deepEqual(parseMergeAuthorizationIntent('合并'), { scope: 'merge' })
  assert.deepEqual(parseMergeAuthorizationIntent('合并并发版'), { scope: 'merge_and_release' })
  assert.deepEqual(parseMergeAuthorizationIntent('用户说可以合并发版，测试过了'), { scope: 'merge_and_release' })
})

function fakeTransport() {
  let seq = 0
  const server = []
  const calls = { createComment: [], updateComment: [], findComment: [], createIssue: [], closeIssue: [] }
  const t = {
    failNextCreateAfterWrite: false,
    failNextCreateTransient: false,
    failUpdateAsGone: false,
    server, calls,
    async createComment(msg) {
      calls.createComment.push(msg.id)
      const existing = server.find(c => msg.bodyMarkerKey && c.body.includes(`dsh-superagent:${msg.bodyMarkerKey}`))
      if (existing) return { commentId: existing.id, alreadyExists: true }
      if (t.failNextCreateTransient) {
        t.failNextCreateTransient = false
        throw new Error('timed out')
      }
      const rec = { id: `c${++seq}`, body: msg.text }
      server.push(rec)
      if (t.failNextCreateAfterWrite) { t.failNextCreateAfterWrite = false; throw new Error('connection reset after write') }
      return { commentId: rec.id }
    },
    async updateComment(msg, id) {
      calls.updateComment.push({ id, text: msg.text })
      if (t.failUpdateAsGone) { t.failUpdateAsGone = false; return 'gone' }
      const c = server.find(x => x.id === id)
      if (!c) return 'missing'
      c.body = msg.text
      return 'updated'
    },
    async findComment(msg) {
      calls.findComment.push(msg.id)
      const needle = msg.bodyMarkerKey
      if (!needle) return undefined
      return server.find(c => c.body.includes(`dsh-superagent:${needle}`))?.id
    },
    async createIssue(msg) {
      calls.createIssue.push(msg.id)
      return { number: 77, url: `https://github.com/${msg.repo}/issues/77` }
    },
    async closeIssue(msg) { calls.closeIssue.push(msg.id) },
  }
  return t
}

test('outbox retries idempotently by marker, coalesces status card updates and backs off', async () => {
  let now = 1_000_000
  const data = createEmptyState()
  const transport = fakeTransport()
  const outbox = new Outbox(data, transport, { now: () => now })
  const created = []
  // Add hook via enqueue consumers inspect message state directly.
  const msg = outbox.enqueue({
    id: 'msg1', provider: 'github', host: 'github.com', repo: 'fan56/x', number: 20, kind: 'issue',
    bodyMarkerKey: 'msg=msg1', text: 'hello\n<!-- dsh-superagent:msg=msg1 -->', ticketId: 'T-20',
  })
  // First send times out AFTER the server wrote the comment: retry must detect the marker and not post twice.
  transport.failNextCreateAfterWrite = true
  let res = await outbox.drain()
  assert.equal(res.sent, 0)
  assert.equal(msg.state, 'pending')
  assert.equal(msg.attempts, 1)
  assert.equal(msg.nextAttemptAt, now + 5000)
  assert.equal(transport.server.length, 1)
  now += 5001
  res = await outbox.drain()
  assert.equal(res.sent, 1)
  assert.equal(msg.state, 'sent')
  assert.equal(transport.server.length, 1, 'marker existing -> no duplicate comment')
  assert.equal(msg.targetCommentId, 'c1')
  void created

  // Status card updates coalesce while pending, then PATCH the same comment id.
  outbox.enqueue({ id: 's1', op: 'updateComment', coalesceKey: 'status:T-20', bodyMarkerKey: 'status-card', provider: 'github', host: 'github.com', repo: 'fan56/x', number: 20, kind: 'issue', text: 'card v1\n<!-- dsh-superagent:status-card -->', ticketId: 'T-20' })
  outbox.enqueue({ id: 's2', op: 'updateComment', coalesceKey: 'status:T-20', bodyMarkerKey: 'status-card', provider: 'github', host: 'github.com', repo: 'fan56/x', number: 20, kind: 'issue', text: 'card v2\n<!-- dsh-superagent:status-card -->', ticketId: 'T-20' })
  assert.equal(outbox.pending().filter(m => m.coalesceKey === 'status:T-20').length, 1)
  assert.match(outbox.pending().find(m => m.coalesceKey === 'status:T-20').text, /card v2/)
  res = await outbox.drain()
  assert.equal(res.sent, 1)
  const cardComment = transport.server.find(c => c.body.includes('status-card'))
  assert.ok(cardComment)
  // later update patches the saved comment ID in place.
  outbox.enqueue({ id: 's3', op: 'updateComment', coalesceKey: 'status:T-20', targetCommentId: cardComment.id, bodyMarkerKey: 'status-card', provider: 'github', host: 'github.com', repo: 'fan56/x', number: 20, kind: 'issue', text: 'card v3\n<!-- dsh-superagent:status-card -->' })
  res = await outbox.drain()
  assert.equal(res.sent, 1)
  assert.equal(transport.server.filter(c => c.body.includes('status-card')).length, 1)
  assert.equal(transport.calls.updateComment.at(-1).id, cardComment.id)
  assert.match(transport.server.find(c => c.id === cardComment.id).body, /card v3/)

  // Transient failure backs off exponentially; permanent error drops.
  const msg2 = outbox.enqueue({ id: 'msg2', bodyMarkerKey: 'msg=msg2', provider: 'github', host: 'github.com', repo: 'fan56/x', number: 20, kind: 'issue', text: 'second' })
  transport.failNextCreateTransient = true
  await outbox.drain()
  assert.equal(msg2.state, 'pending')
  assert.equal(msg2.nextAttemptAt, now + 5000)
  now += 5001
  transport.failNextCreateAfterWrite = false
  const origCreate = transport.createComment.bind(transport)
  transport.createComment = async (m) => { if (m.id === 'msg2') throw new Error('410 Gone') ; return origCreate(m) }
  await outbox.drain()
  assert.equal(msg2.state, 'dropped')
})
