import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { Outbox, TicketRemoteSync } from '../lib/index.js'
import { fetchPullCiState } from '../lib/remote-sync.js'
import { makeTestTicket } from './helpers/test-fixtures.mjs'

test('Outbox.deliver updateComment creates a new comment when updateComment returns missing (never skips silently)', async () => {
  const data = { outbox: [] }
  const calls = []
  const transport = {
    async createComment() {
      calls.push('createComment')
      return { commentId: 'new-99' }
    },
    async updateComment(_msg, id) {
      calls.push(`updateComment:${id}`)
      return 'missing'
    },
    async findComment() {
      calls.push('findComment')
      return 'stale-1'
    },
    async createIssue() { return { number: 1, url: 'https://example.com/1' } },
    async closeIssue() {},
  }
  const updated = []
  const outbox = new Outbox(data, transport, {
    onCommentUpdated: (_msg, cid) => updated.push(cid),
  })
  outbox.enqueue({
    id: 'upd-1',
    op: 'updateComment',
    provider: 'github',
    host: 'github.com',
    repo: 'fan56/demo',
    number: 10,
    kind: 'issue',
    bodyMarkerKey: 'status-card',
    text: 'updated body',
  })
  const res = await outbox.drain()
  assert.equal(res.sent, 1)
  assert.deepEqual(calls, ['findComment', 'updateComment:stale-1', 'createComment'])
  assert.deepEqual(updated, ['new-99'])
  assert.equal(data.outbox[0].targetCommentId, 'new-99')
  assert.equal(data.outbox[0].state, 'sent')
})

test('TicketRemoteSync.queueAskAnswered refuses to write publicly for untrusted Tickets', () => {
  const untrustedTicket = makeTestTicket({
    id: 'T-9',
    writeAccess: false,
    origin: {
      requestId: 'r9',
      provider: 'github',
      authorRole: 'untrusted',
      trustedHumanInstruction: false,
      thread: { provider: 'github', host: 'github.com', repo: 'fan56/demo', number: 9, kind: 'issue' },
    },
    remoteAskComments: {
      a1: { commentId: 'c1', state: 'open', updatedAt: 1 },
    },
  })
  const store = { data: { outbox: [], tickets: [untrustedTicket] } }
  const sync = new TicketRemoteSync(store, {
    settings: () => ({ syncDecisionRequestsToRemote: true }),
  })
  const msg = sync.queueAskAnswered('T-9', 'a1', { by: 'stranger', decision: 'merge' })
  assert.equal(msg, undefined)
  assert.equal(store.data.outbox.length, 0)
})

test('fetchPullCiState forwards expectedSha ref for GitLab without re-fetching MR metadata', async () => {
  const paths = []
  const server = http.createServer((req, res) => {
    paths.push(req.url)
    res.setHeader('content-type', 'application/json')
    if (req.url.includes('/pipelines')) {
      res.end(JSON.stringify([{ status: 'success', sha: 'sha-abc' }]))
      return
    }
    res.statusCode = 500
    res.end(JSON.stringify({ message: 'should not fetch MR metadata when ref is given' }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = server.address().port
    const clients = {
      github: () => undefined,
      gitlab: () => ({ host: `http://127.0.0.1:${port}`, token: 'tok' }),
    }
    const state = await fetchPullCiState(clients, 'gitlab', 'team/repo', 7, 'sha-abc')
    assert.equal(state, 'success')
    assert.equal(paths.length, 1)
    assert.ok(paths[0].includes('/merge_requests/7/pipelines'))
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})
