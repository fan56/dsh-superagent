import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import {
  SuperAgentRuntime,
  SuperAgentStore,
  admitPromptImages,
  buildPromptContent,
  buildRecentCompleted,
  completionDedupeKey,
  dispatchRpc,
} from '../lib/index.js'

const PNG_BASE64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64')
const IMAGE_REF = { attachmentId: 'att_1', mediaType: 'image/png', bytes: 8, width: 1, height: 1, name: 'shot.png' }

function doneSession(overrides = {}) {
  const now = overrides.endedAt || Date.now()
  return {
    id: 'sess_default',
    ticketKey: 'T-1',
    workspaceId: 'ws_1',
    title: 'Done task',
    state: 'done',
    orchestratorEnabled: false,
    turns: 1,
    inputTokens: 1,
    outputTokens: 1,
    pendingQuestionCount: 0,
    holdsSlot: false,
    createdAt: now - 1000,
    updatedAt: now,
    endedAt: now,
    ...overrides,
  }
}

function createFakeHost() {
  let seq = 0
  let saved = 0
  const agents = new Map()
  const calls = { created: [], followedUp: [], steered: [], promptCalls: [] }
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        followup: async (msg) => { calls.followedUp.push({ id, msg }) },
        steer: async (msg) => { calls.steered.push({ id, msg }) },
      })
    }
    return agents.get(id)
  }
  const controller = {
    create: async ({ agentPreset }) => {
      const id = `sess_${++seq}`
      calls.created.push({ id, agentPreset })
      ensureAgent(id)
      return { sessionId: id }
    },
    rename: async () => ({}),
    selectModel: async (req) => req,
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    prompt: async (request) => { calls.promptCalls.push(request); return { accepted: true } },
    cancel: () => {},
  }
  const wsRegistry = { create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }) }
  const attachments = {
    imageLimits: { maxImagesPerMessage: 8, maxImageBytes: 10 * 1024 * 1024 },
    saveImages: async (inputs) => inputs.map(input => ({
      attachmentId: `att_${++saved}`,
      mediaType: input.mediaType,
      bytes: input.data.byteLength,
      width: 1,
      height: 1,
      ...(input.name ? { name: input.name } : {}),
    })),
  }
  const ctx = {
    get: (name) => {
      if (name === 'sessionController') return controller
      if (name === 'workspaceRegistry') return wsRegistry
      if (name === 'attachments') return attachments
      return undefined
    },
    on: () => () => {},
    logger: { info: () => {} },
  }
  return { ctx, calls, attachments, agents }
}

test('buildRecentCompleted dedupes issues and tracks, and only includes confirmed done work', () => {
  const sessions = [
    doneSession({ id: 's1', ticketKey: 'T-1', issue: { repo: 'org/repo', iid: 12, title: 'Bug', url: 'u' }, endedAt: 100, updatedAt: 100 }),
    doneSession({ id: 's2', ticketKey: 'T-2', issue: { repo: 'org/repo', iid: 12, title: 'Bug', url: 'u' }, endedAt: 200, updatedAt: 200 }),
    doneSession({ id: 's3', ticketKey: 'T-3', issue: { repo: 'org/repo', iid: 99, title: 'Other', url: 'u' }, endedAt: 150, updatedAt: 150 }),
    { ...doneSession({ id: 's4', ticketKey: 'T-4', endedAt: 300 }), state: 'idle', awaitingReview: true },
    { ...doneSession({ id: 's5', ticketKey: 'T-5', endedAt: 300 }), state: 'running' },
    doneSession({ id: 't1s1', ticketKey: 'T-6', trackId: 'TRK-1', endedAt: 410, updatedAt: 410 }),
    doneSession({ id: 't1s2', ticketKey: 'T-7', trackId: 'TRK-1', endedAt: 420, updatedAt: 420 }),
    doneSession({ id: 't2s1', ticketKey: 'T-8', trackId: 'TRK-2', endedAt: 500, updatedAt: 500 }),
    { ...doneSession({ id: 't2s2', ticketKey: 'T-9', trackId: 'TRK-2', endedAt: 510 }), state: 'idle', awaitingReview: true },
  ]
  const tracks = [
    { id: 'TRK-1', title: 'Cross-repo finished', requirement: 'ship it', mode: 'cross-repo', trackDir: '/tmp/a', trackFile: '/tmp/a/TRACK.md', repos: ['org/a', 'org/b'], sessionIds: ['t1s1', 't1s2'], issues: [{ repo: 'org/a', iid: 1, title: 'A', url: 'u' }], state: 'done', createdAt: 1, updatedAt: 450 },
    { id: 'TRK-2', title: 'Partially done', requirement: 'still reviewing', mode: 'single', trackDir: '/tmp/b', trackFile: '/tmp/b/TRACK.md', repos: ['org/c'], sessionIds: ['t2s1', 't2s2'], issues: [], state: 'done', createdAt: 1, updatedAt: 510 },
  ]
  const items = buildRecentCompleted(sessions, tracks)
  assert.equal(items.length, 4)
  const trackItem = items.find(i => i.key === 'track:TRK-1')
  assert.ok(trackItem)
  assert.equal(trackItem.completedAt, 450)
  assert.equal(trackItem.issueRef, 'org/a#1')
  assert.equal(items.some(i => i.key === 'track:TRK-2'), false)
  assert.equal(items.filter(i => i.issueRef === 'org/repo#12').length, 1)
  assert.equal(items.find(i => i.issueRef === 'org/repo#12').sessionId, 's2')
  assert.equal(items.find(i => i.issueRef === 'org/repo#12').completedAt, 200)
  assert.equal(items.some(i => i.key === 'ticket:T-4' || i.key === 'ticket:T-5'), false)
  assert.equal(items.includes(items.find(i => i.key === 'issue:org/repo#12')), true)
  assert.deepEqual(items.map(i => i.completedAt), [...items.map(i => i.completedAt)].sort((a, b) => b - a))
})

test('completionDedupeKey and store.addCompletion upsert by task/issue key', () => {
  assert.equal(completionDedupeKey({ ticketKey: 'T-1', trackId: 'TRK-1', issueRef: 'o/r#1', repo: 'r', summary: 'x', id: 'c1', createdAt: 1 }), 'track:TRK-1')
  assert.equal(completionDedupeKey({ ticketKey: 'T-1', issueRef: 'o/r#1', repo: 'r', summary: 'x', id: 'c1', createdAt: 1 }), 'issue:o/r#1')
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-comp-'))
  try {
    const store = new SuperAgentStore(dir)
    store.addCompletion({ id: 'c1', ticketKey: 'T-1', issueRef: 'o/r#1', repo: 'r', summary: 'first', createdAt: 1 })
    store.addCompletion({ id: 'c2', ticketKey: 'T-2', issueRef: 'o/r#1', repo: 'r', summary: 'second', createdAt: 2 })
    assert.equal(store.data.completions.length, 1)
    assert.equal(store.data.completions[0].id, 'c1')
    assert.equal(store.data.completions[0].summary, 'second')
    assert.equal(store.data.completions[0].read, false)
    store.addCompletion({ id: 'c3', ticketKey: 'T-3', issueRef: 'o/r#2', repo: 'r', summary: 'other', createdAt: 3 })
    assert.equal(store.data.completions.length, 2)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('buildRecentCompleted dedupes an issue shared by a complete Track and a non-complete Track', () => {
  const issue = { repo: 'team-a/web', iid: 18, title: 'Shared issue', url: 'u' }
  const sessions = [
    doneSession({ id: 'tx_done', ticketKey: 'T-30', trackId: 'TRK-X', issue, endedAt: 600, updatedAt: 600 }),
    doneSession({ id: 'ty_done', ticketKey: 'T-31', trackId: 'TRK-Y', issue, endedAt: 700, updatedAt: 700 }),
    { ...doneSession({ id: 'ty_open', ticketKey: 'T-32', trackId: 'TRK-Y', endedAt: 800 }), state: 'idle', awaitingReview: true },
  ]
  const tracks = [
    { id: 'TRK-X', title: 'Complete track', requirement: 'done', mode: 'single', trackDir: '/tmp/x', trackFile: '/tmp/x/TRACK.md', repos: ['team-a/web'], sessionIds: ['tx_done'], issues: [issue], state: 'done', createdAt: 1, updatedAt: 600 },
    { id: 'TRK-Y', title: 'Incomplete track', requirement: 'review', mode: 'single', trackDir: '/tmp/y', trackFile: '/tmp/y/TRACK.md', repos: ['team-a/web'], sessionIds: ['ty_done', 'ty_open'], issues: [], state: 'active', createdAt: 1, updatedAt: 800 },
  ]
  const items = buildRecentCompleted(sessions, tracks)
  const shared = items.filter(i => (i.issueRefs ?? [i.issueRef]).filter(Boolean).includes('team-a/web#18'))
  assert.equal(shared.length, 1)
  assert.equal(shared[0].key, 'track:TRK-X')
  assert.equal(items.some(i => i.key === 'issue:team-a/web#18'), false)
})

test('admitPromptImages validates input and saves durable refs through the host attachment store', async () => {
  const saved = []
  const ctx = {
    get: (name) => name === 'attachments' ? {
      imageLimits: { maxImagesPerMessage: 2, maxImageBytes: 1024 },
      saveImages: async (inputs) => {
        saved.push(...inputs)
        return inputs.map((input, i) => ({
          attachmentId: `att_${i}`, mediaType: input.mediaType,
          bytes: input.data.byteLength, width: 1, height: 1, ...(input.name ? { name: input.name } : {}),
        }))
      },
    } : undefined,
  }
  assert.deepEqual(await admitPromptImages(ctx, undefined), [])
  assert.deepEqual(await admitPromptImages(ctx, []), [])
  const refs = await admitPromptImages(ctx, [{ mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' }])
  assert.equal(refs.length, 1)
  assert.equal(refs[0].name, 'shot.png')
  assert.equal(saved.length, 1)
  assert.equal(saved[0].data instanceof Uint8Array, true)
  await assert.rejects(() => admitPromptImages(ctx, [{ mediaType: 'image/bmp', data: PNG_BASE64 }]), /unsupported media type/)
  await assert.rejects(() => admitPromptImages(ctx, [{ mediaType: 'image/png', data: 'not-base64!!' }]), /canonical base64/)
  await assert.rejects(() => admitPromptImages(ctx, [
    { mediaType: 'image/png', data: PNG_BASE64 }, { mediaType: 'image/png', data: PNG_BASE64 }, { mediaType: 'image/png', data: PNG_BASE64 },
  ]), /at most 2 images/)
  await assert.rejects(() => admitPromptImages({ get: () => undefined }, [{ mediaType: 'image/png', data: PNG_BASE64 }]), /attachment store/)
  const content = buildPromptContent('describe', [IMAGE_REF])
  assert.deepEqual(content[0], { type: 'text', text: 'describe' })
  assert.deepEqual(content[1], { type: 'image', attachment: IMAGE_REF })
})

test('runtime carries image refs from submit through explicit-session attach and session/steer', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-img-route-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 2, defaultWorktreeIsolation: false })
    runtime.store.upsertWorkspace({
      id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [], defaultOrchestrator: false,
      maxConcurrency: 2, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertSession(doneSession({
      id: 'sess_existing', ticketKey: 'T-10', workspaceId: 'ws_1', state: 'done',
      createdAt: 1, updatedAt: 2, endedAt: 2,
    }))
    runtime.store.upsertSession(doneSession({
      id: 'sess_recent', ticketKey: 'T-20', workspaceId: 'ws_1', state: 'done',
      createdAt: 1, updatedAt: 2, endedAt: 2,
    }))
    const refs = await runtime.savePromptImages([{ mediaType: 'image/png', data: PNG_BASE64, name: 'shot.png' }])
    const card = await runtime.submitRequest({
      text: '', workspaceId: 'ws_1', targetSessionId: 'sess_existing', attachments: refs,
    })
    assert.equal(card.text, '请查看并处理这些图片。')
    assert.deepEqual(card.attachments, refs)
    assert.equal(host.calls.followedUp.length, 1)
    const content = host.calls.followedUp[0].msg.content
    assert.equal(content[0].type, 'text')
    assert.equal(content[1].type, 'image')
    assert.equal(content[1].attachment.attachmentId, 'att_1')

    const steerRes = await dispatchRpc(runtime, 'session/steer', {
      sessionId: 'sess_existing',
      message: 'also check this screenshot',
      images: [{ mediaType: 'image/png', data: PNG_BASE64, name: 'second.png' }],
    })
    assert.equal(steerRes.ok, true)
    assert.equal(host.calls.steered.length, 1)
    assert.equal(host.calls.steered[0].msg.content[1].attachment.attachmentId, 'att_2')

    const snap = runtime.snapshot()
    assert.equal(snap.recentCompleted.some(i => i.ticketKey === 'T-20' && i.sessionId === 'sess_recent'), true)
    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('queued follow-up persists pendingImages and drain sends the image block', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-img-queue-'))
  try {
    const host = createFakeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 1, defaultWorktreeIsolation: false })
    runtime.store.upsertWorkspace({
      id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [], defaultOrchestrator: false,
      maxConcurrency: 1, worktreeIsolation: false, createdAt: 1, updatedAt: 1,
    })
    runtime.store.upsertSession(doneSession({
      id: 'sess_target', ticketKey: 'T-11', workspaceId: 'ws_1', state: 'done', createdAt: 1, updatedAt: 2, endedAt: 2,
    }))
    runtime.store.upsertSession(doneSession({
      id: 'sess_blocker', ticketKey: 'T-12', workspaceId: 'ws_1', state: 'running', holdsSlot: true,
      createdAt: 1, updatedAt: 2, endedAt: undefined,
    }))
    const refs = await runtime.savePromptImages([{ mediaType: 'image/png', data: PNG_BASE64, name: 'queued.png' }])
    runtime.store.addRequest({
      id: 'req_q', text: 'look', mode: 'fast', state: 'routing', createdAt: 3, updatedAt: 3, dispatchIds: [], attachments: refs,
    })
    const res = await runtime.attachToSession({
      requestId: 'req_q', sessionId: 'sess_target', message: 'check image',
    })
    assert.equal(res.queued, true)
    const queued = runtime.store.getSession('sess_target')
    assert.equal(queued.state, 'queued')
    assert.equal(queued.pendingImages.length, 1)
    assert.equal(host.calls.followedUp.length, 0)

    const blocker = runtime.store.getSession('sess_blocker')
    blocker.state = 'done'
    blocker.holdsSlot = false
    runtime.store.upsertSession(blocker)
    const started = await runtime.drainQueuedSessions()
    assert.equal(started, 1)
    assert.equal(runtime.store.getSession('sess_target').pendingImages, undefined)
    assert.equal(host.calls.followedUp.length, 1)
    assert.equal(host.calls.followedUp[0].msg.content[1].type, 'image')
    assert.equal(host.calls.followedUp[0].msg.content[1].attachment.attachmentId, 'att_1')
    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('sendToAgent falls back to controller.prompt with durable image blocks when the agent has no steer/followup', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-img-prompt-fallback-'))
  try {
    const host = createFakeHost()
    host.agents.set('sess_prompt_only', { id: 'sess_prompt_only' })
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    await runtime.steerSession('sess_prompt_only', 'fallback image', [IMAGE_REF])
    assert.equal(host.calls.promptCalls.length, 1)
    const request = host.calls.promptCalls[0]
    assert.equal(request.sessionId, 'sess_prompt_only')
    assert.equal(request.mode, 'steer')
    assert.deepEqual(request.content[0], { type: 'text', text: 'fallback image' })
    assert.deepEqual(request.content[1], { type: 'image', attachment: IMAGE_REF, encodedBytes: 8 })
    runtime.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
