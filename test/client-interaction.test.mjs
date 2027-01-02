import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { SuperAgentRuntime, artifactKeyOf, dispatchRpc } from '../lib/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SOURCE = () => readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')

function createStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
    _map: map,
  }
}

function createFakeRuntimeHost() {
  const listeners = new Map()
  const agents = new Map()
  const calls = { created: [], steered: [], followedUp: [], selectedModels: [] }
  let seq = 0
  const ensureAgent = (id) => {
    if (!agents.has(id)) {
      agents.set(id, {
        id,
        steer: async (msg) => { calls.steered.push({ id, msg }) },
        followup: async (msg) => { calls.followedUp.push({ id, msg }) },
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
    selectModel: async (req) => { calls.selectedModels.push(req); return { selected: req } },
    resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
    cancel: () => {},
    prompt: async () => ({ accepted: true }),
  }
  const services = {
    sessionController: controller,
    workspaceRegistry: { create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }) },
  }
  const ctx = {
    get: (name) => services[name],
    on: (event, fn, opts) => {
      if (!listeners.has(event)) listeners.set(event, [])
      const entry = { fn, opts }
      listeners.get(event).push(entry)
      return () => {
        const list = listeners.get(event) ?? []
        const idx = list.indexOf(entry)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, calls, ensureAgent, agents, services }
}

function seedStore(runtime, dir, options = {}) {
  runtime.store.upsertWorkspace({
    id: 'ws_a', name: 'alpha', cwd: dir, description: '', tags: [],
    defaultOrchestrator: true, maxConcurrency: 6, createdAt: 1, updatedAt: 1,
  })
  for (const s of options.sessions ?? []) runtime.store.upsertSession(s)
  for (const tr of options.tracks ?? []) runtime.store.upsertTrack(tr)
  for (const repo of options.repos ?? []) {
    runtime.store.upsertGitLabRepo({
      repo, localPath: dir, branch: 'main', enabled: true, status: 'healthy',
      arrived24h: 0, filtered24h: 0, aliases: [],
    })
  }
}

function makeFakeCtx() {
  return {
    get: () => undefined,
    on: () => () => {},
    logger: { info: () => {}, warn: () => {} },
  }
}

function session(overrides) {
  return {
    id: 'sess_x', ticketKey: 'T-1', workspaceId: 'ws_a', title: 'Worker', state: 'running',
    orchestratorEnabled: true, turns: 1, inputTokens: 100, outputTokens: 50,
    pendingQuestionCount: 0, holdsSlot: false, createdAt: 1, updatedAt: 1, ...overrides,
  }
}

function track(overrides) {
  const id = overrides.id ?? 'TRK-A'
  const trackDir = overrides.trackDir
  return {
    id, title: 'Issue A', requirement: 'Requirement A', mode: 'single',
    trackDir, trackFile: path.join(trackDir, 'TRACK.md'), repos: [], sessionIds: [], issues: [],
    state: 'active', createdAt: 1, updatedAt: 1, ...overrides,
  }
}

function mountClient(runtime, options = {}) {
  const storage = createStorage()
  if (options.initialStorage) {
    for (const [key, value] of Object.entries(options.initialStorage)) {
      storage.setItem(key, typeof value === 'string' ? value : JSON.stringify(value))
    }
  }
  const state = {
    instances: new Map(),
    dirty: false,
    effectQueue: [],
    currentInst: null,
    rootFactory: null,
    tree: null,
    pendingFetch: 0,
  }
  const h = (type, props, ...children) => {
    const flat = children.flat(Infinity).filter(c => c !== undefined && c !== null && c !== false)
    return { type, props: { ...(props || {}), children: flat.length <= 1 ? flat[0] : flat } }
  }
  const depsEqual = (a, b) => {
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
    return true
  }
  const getInst = (p, type) => {
    let inst = state.instances.get(p)
    if (!inst || inst.type !== type) {
      inst = { path: p, type, hooks: [], hookIndex: 0 }
      state.instances.set(p, inst)
    }
    inst.hookIndex = 0
    return inst
  }
  const useState = (initial) => {
    const inst = state.currentInst
    const i = inst.hookIndex++
    if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial
    const set = (v) => {
      const next = typeof v === 'function' ? v(inst.hooks[i]) : v
      if (!Object.is(next, inst.hooks[i])) {
        inst.hooks[i] = next
        state.dirty = true
      }
    }
    return [inst.hooks[i], set]
  }
  const useRef = (initial) => {
    const inst = state.currentInst
    const i = inst.hookIndex++
    if (!(i in inst.hooks)) inst.hooks[i] = { current: initial }
    return inst.hooks[i]
  }
  const useCallback = (fn, deps) => {
    const inst = state.currentInst
    const i = inst.hookIndex++
    const prev = inst.hooks[i]
    if (prev && depsEqual(prev.deps, deps)) return prev.fn
    inst.hooks[i] = { fn, deps }
    return fn
  }
  const useEffect = (fn, deps) => {
    const inst = state.currentInst
    const i = inst.hookIndex++
    const prev = inst.hooks[i]
    if (!prev) {
      inst.hooks[i] = { deps, cleanup: undefined }
      state.effectQueue.push(() => {
        const slot = inst.hooks[i]
        const ret = fn()
        slot.cleanup = typeof ret === 'function' ? ret : undefined
      })
    } else if (!deps || !depsEqual(prev.deps, deps)) {
      prev.deps = deps
      state.effectQueue.push(() => {
        const slot = inst.hooks[i]
        if (slot.cleanup) {
          try { slot.cleanup() } catch { /* ignore */ }
        }
        const ret = fn()
        slot.cleanup = typeof ret === 'function' ? ret : undefined
      })
    }
  }
  const react = { createElement: h, useState, useEffect, useCallback, useRef }

  const fakeDomNode = (type, props) => {
    const node = {
      type,
      props,
      tagName: String(type).toUpperCase(),
      className: typeof props.className === 'string' ? props.className : '',
      children: [],
      offsetHeight: 40,
      clientWidth: 1100,
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1100, height: 40, bottom: 40, right: 1100 }),
      setPointerCapture: () => {},
    }
    node.classList = { contains: (cls) => node.className.split(/\s+/).includes(cls) }
    return node
  }
  const renderNode = (el, p) => {
    if (el === null || el === undefined || el === false || el === true) return null
    if (typeof el === 'string' || typeof el === 'number') return String(el)
    if (Array.isArray(el)) return el.map((c, i) => renderNode(c, `${p}.${i}`)).filter(c => c !== null)
    if (typeof el.type === 'function') {
      const inst = getInst(p, el.type)
      const prev = state.currentInst
      state.currentInst = inst
      let out
      try {
        out = el.type({ ...el.props, children: el.props.children })
      } finally {
        state.currentInst = prev
      }
      return renderNode(out, `${p}.r`)
    }
    const node = fakeDomNode(el.type, el.props)
    if (el.props.ref && typeof el.props.ref === 'object') el.props.ref.current = node
    const kids = el.props.children
    const list = Array.isArray(kids) ? kids : (kids === undefined ? [] : [kids])
    let idx = 0
    for (const child of list) {
      const childKey = (child && typeof child === 'object' && child.props && child.props.key !== undefined)
        ? `k${child.props.key}`
        : `i${idx}`
      idx++
      const rendered = renderNode(child, `${p}.${childKey}`)
      if (Array.isArray(rendered)) {
        for (const r of rendered) if (r !== null) node.children.push(r)
      } else if (rendered !== null) {
        node.children.push(rendered)
      }
    }
    for (const child of node.children) {
      if (child && typeof child === 'object') child.parent = node
    }
    return node
  }
  const renderTree = () => {
    let guard = 0
    do {
      state.dirty = false
      state.effectQueue = []
      const el = state.rootFactory()
      state.tree = renderNode(el, 'root')
      const queue = state.effectQueue
      state.effectQueue = []
      for (const run of queue) run()
      guard++
    } while (state.dirty && guard < 20)
    return state.tree
  }
  const settle = async () => {
    const deadline = Date.now() + 4000
    for (let i = 0; i < 200; i++) {
      if (state.dirty) renderTree()
      await Promise.resolve()
      await new Promise(resolve => setTimeout(resolve, 5))
      if (state.pendingFetch === 0 && !state.dirty && i >= 2) break
      if (Date.now() > deadline) break
    }
    if (state.dirty) renderTree()
    return state.tree
  }
  const unmount = () => {
    for (const inst of state.instances.values()) {
      for (const hook of inst.hooks) {
        if (hook && typeof hook.cleanup === 'function') {
          try { hook.cleanup() } catch { /* ignore */ }
        }
      }
    }
  }

  const docListeners = new Map()
  const fakeDocument = {
    activeElement: null,
    getElementById: () => null,
    createElement: () => ({ textContent: '', style: {} }),
    head: { appendChild() {} },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, new Set())
      docListeners.get(type).add(fn)
    },
    removeEventListener(type, fn) { docListeners.get(type)?.delete(fn) },
    dispatch(type, event = {}) {
      for (const fn of Array.from(docListeners.get(type) ?? [])) fn({ type, ...event })
    },
    listenerCount(type) { return docListeners.get(type)?.size ?? 0 },
  }

  const sandbox = {
    console,
    globalThis: null,
    window: null,
    setTimeout,
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    localStorage: storage,
    document: fakeDocument,
    performance,
    ResizeObserver: class {
      constructor(cb) { this.cb = cb }
      observe() { this.cb([{ contentRect: { width: 1100 } }]) }
      disconnect() {}
    },
    FileReader: class {
      constructor() {
        this.result = ''
        this.onload = null
        this.onerror = null
        this.error = null
      }
      readAsDataURL(file) {
        Promise.resolve(typeof file?.arrayBuffer === 'function' ? file.arrayBuffer() : new Uint8Array([1, 2, 3]).buffer)
          .then((buf) => {
            const b64 = Buffer.from(new Uint8Array(buf)).toString('base64')
            this.result = `data:${file?.type || 'image/png'};base64,${b64}`
            if (typeof this.onload === 'function') this.onload()
          })
          .catch((err) => {
            this.error = err
            if (typeof this.onerror === 'function') this.onerror()
          })
      }
    },
    __ModuleLoader__: {
      load(entry) { sandbox.__entry = entry },
    },
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox

  vm.runInNewContext(CLIENT_SOURCE(), sandbox, { filename: 'lib/client.js' })
  const entry = sandbox.__entry
  const mod = entry.factory((spec) => {
    assert.equal(spec, 'react')
    return react
  })
  const slots = []
  const endpointOf = (url) => {
    const prefix = '/api/superagent/'
    const idx = String(url).indexOf(prefix)
    return idx >= 0 ? String(url).slice(idx + prefix.length) : String(url)
  }
  const connection = {
    fetch: async (url, init) => {
      const env = JSON.parse(init.body)
      state.pendingFetch++
      try {
        const ep = endpointOf(url)
        options.onRpc?.(ep, env.payload)
        const value = await dispatchRpc(runtime, ep, env.payload)
        return { json: async () => ({ type: 'server-response', rpcId: env.rpcId, result: { ok: true, value } }) }
      } catch (err) {
        return {
          json: async () => ({
            type: 'server-response',
            rpcId: env.rpcId,
            result: { ok: false, error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) } },
          }),
        }
      } finally {
        state.pendingFetch--
      }
    },
  }
  mod.apply({
    get: (name) => (options.services ? options.services[name] : undefined),
    connection,
    slots: {
      inject: (_name, fn) => fn(),
      register(opts, component) { slots.push({ opts, component }); return () => {} },
    },
  })
  const main = slots.find(s => s.opts.name === 'main')
  assert.ok(main)
  state.rootFactory = () => main.component()
  const api = {
    get tree() { return state.tree },
    storage,
    document: fakeDocument,
    connection,
    react,
    renderTree,
    settle,
    unmount,
  }
  renderTree()
  return api
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit)
    return
  }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}

function findAll(tree, predicate) {
  const out = []
  walk(tree, (node) => { if (predicate(node)) out.push(node) })
  return out
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}

function byText(tree, selector, text) {
  return findAll(tree, (node) => {
    if (!node.props) return false
    if (selector && !String(node.className || '').split(/\s+/).includes(selector)) return false
    return textOf(node).includes(text)
  })
}

function click(node, extra = {}) {
  assert.ok(node && node.props && typeof node.props.onClick === 'function', 'clickable node expected')
  return node.props.onClick({
    stopPropagation() {},
    preventDefault() {},
    currentTarget: node,
    target: node,
    clientX: 10,
    clientY: 10,
    ...extra,
  })
}

function clickBubbling(node) {
  let stopped = false
  let prevented = false
  const event = {
    stopPropagation() { stopped = true },
    preventDefault() { prevented = true },
    currentTarget: node,
    target: node,
  }
  const chain = []
  let cur = node
  while (cur) {
    chain.push(cur)
    cur = cur.parent
  }
  for (const n of chain) {
    event.currentTarget = n
    if (typeof n.props?.onClick === 'function') n.props.onClick(event)
    if (stopped) break
  }
  return { stopped, prevented }
}

test('artifact tags: task and issue cards render no tag when there are no PR/MR/Release artifacts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-artifacts-none-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, defaultWorktreeIsolation: false })
    seedStore(runtime, dir, {
      sessions: [session({ id: 'sess_none', ticketKey: 'T-N1', title: 'No artifact session', state: 'running', trackId: 'TRK-N', updatedAt: Date.now() })],
      tracks: [track({ id: 'TRK-N', title: 'No artifact issue', trackDir: path.join(dir, 'tracks', 'TRK-N'), sessionIds: ['sess_none'] })],
    })
    ui = mountClient(runtime)
    await ui.settle()
    const execTab = findAll(ui.tree, n => n.props && n.props['data-tab'] === 'execution' && typeof n.props.onClick === 'function')[0]
    assert.ok(execTab)
    await click(execTab)
    await ui.settle()
    const trackCard = findAll(ui.tree, n => n.props && n.props['data-track-card'] === 'TRK-N')[0]
    assert.ok(trackCard)
    assert.equal(findAll(ui.tree, n => String(n.className || '').split(/\s+/).includes('sa-artifact-tag')).length, 0)
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-artifact-key']).length, 0)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('artifact tags: multi-tag issue and session cards show explicit PR number + status, open in new tab and stop card bubbling; overview review card shows tags', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-artifacts-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, defaultWorktreeIsolation: false })
    const now = Date.now()
    runtime.store.upsertTicket({
      id: 'T-M1',
      legacyTrackIds: ['TRK-M1'],
      title: 'Multi artifact issue',
      requirement: 'Show authoritative tags',
      repos: ['fan56/dsh-superagent'],
      writeAccess: true,
      origin: { requestId: 'req_m1', provider: 'chat' },
      threads: [],
      ownPrs: [
        { provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 101, url: 'https://github.com/fan56/dsh-superagent/pull/101', branch: 'sa/t-m1-a', state: 'merged', claimedAt: now },
        { provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 102, url: 'https://github.com/fan56/dsh-superagent/pull/102', branch: 'sa/t-m1-b', state: 'open', draft: false, claimedAt: now },
      ],
      relatedRefs: [],
      assignments: [{ id: 'asg_m1', sessionId: 'sess_m1', startedAt: now }],
      mergeAuthorization: {
        id: 'auth_m1',
        grantedBy: 'user',
        grantedAt: now,
        quote: 'merge and release',
        scope: 'merge_and_release',
        targetPrs: [{ repo: 'fan56/dsh-superagent', number: 101 }],
        consumedPrs: [{ repo: 'fan56/dsh-superagent', number: 101 }],
        releaseProgress: {
          'fan56/dsh-superagent#101': { tag: 'v0.1.2', status: 'released', updatedAt: now },
        },
      },
      status: 'open',
      createdAt: now,
      updatedAt: now,
    })
    runtime.store.upsertTicket({
      id: 'T-R1',
      title: 'Single review worker',
      requirement: 'Review PR',
      repos: ['fan56/dsh-superagent'],
      writeAccess: true,
      origin: { requestId: 'req_r1', provider: 'chat' },
      threads: [],
      ownPrs: [
        { provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 303, url: 'https://github.com/fan56/dsh-superagent/pull/303', branch: 'sa/t-r1', state: 'open', draft: false, claimedAt: now },
      ],
      relatedRefs: [],
      assignments: [{ id: 'asg_r1', sessionId: 'sess_r', startedAt: now }],
      status: 'open',
      createdAt: now,
      updatedAt: now,
    })
    seedStore(runtime, dir, {
      sessions: [
        session({
          id: 'sess_m1', ticketKey: 'T-M1', ticketId: 'T-M1', title: 'Multi artifact worker', state: 'running', trackId: 'TRK-M1',
          updatedAt: now,
          lastSummary: 'Text mentioning https://github.com/fan56/dsh-superagent/pull/999 must be ignored',
        }),
        session({
          id: 'sess_m2', ticketKey: 'T-M2', title: 'Multi artifact worker 2', state: 'idle', awaitingReview: true,
          trackId: 'TRK-M1', updatedAt: now,
          deliverables: {
            mrs: [{ iid: '!7', title: 'Draft MR', status: 'Draft', commits: 1, url: 'https://gitlab.example.com/group/sub/proj/-/merge_requests/7' }],
            commitCount: 1,
          },
        }),
        session({
          id: 'sess_r', ticketKey: 'T-R1', ticketId: 'T-R1', title: 'Single review worker', state: 'idle', awaitingReview: true,
          updatedAt: now,
        }),
      ],
      tracks: [
        track({
          id: 'TRK-M1', ticketId: 'T-M1', title: 'Multi artifact issue', trackDir: path.join(dir, 'tracks', 'TRK-M1'),
          sessionIds: ['sess_m1', 'sess_m2'], primarySessionId: 'sess_m1',
        }),
      ],
    })
    runtime.artifactStatusCache.set(
      artifactKeyOf({ kind: 'pr', host: 'github.com', repo: 'fan56/dsh-superagent', number: 101 }),
      { status: 'Merged', title: 'Merged PR', checkedAt: now, ok: true },
    )
    runtime.artifactStatusCache.set(
      artifactKeyOf({ kind: 'pr', host: 'github.com', repo: 'fan56/dsh-superagent', number: 102 }),
      { status: 'Open', title: 'Open PR', checkedAt: now, ok: true },
    )
    runtime.artifactStatusCache.set(
      artifactKeyOf({ kind: 'mr', host: 'gitlab.example.com', repo: 'group/sub/proj', number: 7 }),
      { status: 'Draft', title: 'Draft MR', checkedAt: now, ok: true },
    )
    runtime.artifactStatusCache.set(
      artifactKeyOf({ kind: 'pr', host: 'github.com', repo: 'fan56/dsh-superagent', number: 303 }),
      { status: 'Open', title: 'Review PR', checkedAt: now, ok: true },
    )

    ui = mountClient(runtime)
    await ui.settle()

    // Overview "需要我处理" review card shows the artifact tag with explicit status text and stops card bubbling on click.
    const needs = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    assert.ok(needs)
    const reviewCard = findAll(needs, n => n.props && typeof n.props.onClick === 'function' && textOf(n).includes('Single review worker'))
      .filter(n => String(n.className || '').includes('sa-task-card'))[0]
    assert.ok(reviewCard)
    const reviewTag = findAll(reviewCard, n => n.type === 'a' && n.props && n.props['data-artifact-key'])[0]
    assert.ok(reviewTag)
    assert.equal(textOf(reviewTag), 'PR #303 · Open')
    const reviewClick = clickBubbling(reviewTag)
    assert.equal(reviewClick.stopped, true)
    await ui.settle()
    assert.equal(ui.tree.props['data-tab'], 'overview')
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list').length > 0)

    // Execution tab: Issue card aggregates artifacts across its linked ticket/sessions without duplicates.
    const execTab = findAll(ui.tree, n => n.props && n.props['data-tab'] === 'execution' && typeof n.props.onClick === 'function')[0]
    assert.ok(execTab)
    await click(execTab)
    await ui.settle()
    const trackCard = findAll(ui.tree, n => n.props && n.props['data-track-card'] === 'TRK-M1')[0]
    assert.ok(trackCard)

    const tags = findAll(trackCard, n => n.type === 'a' && n.props && n.props['data-artifact-key'])
    assert.equal(tags.length, 4, 'PR #101 must appear once; total unique artifacts = 4')
    assert.deepEqual(tags.map(t => t.props['data-artifact-key']), [
      'pr:github.com/fan56/dsh-superagent#101',
      'pr:github.com/fan56/dsh-superagent#102',
      'mr:gitlab.example.com/group/sub/proj!7',
      'release:github.com/fan56/dsh-superagent:v0.1.2',
    ])
    assert.deepEqual(tags.map(t => textOf(t)), [
      'PR #101 · Merged',
      'PR #102 · Open',
      'MR !7 · Draft',
      'Release v0.1.2',
    ])
    for (const tag of tags) {
      assert.equal(tag.props.target, '_blank')
      assert.match(tag.props.rel, /noopener/)
      assert.match(tag.props.rel, /noreferrer/)
      assert.match(tag.props.href, /^https:\/\//)
    }
    assert.deepEqual(tags.map(t => t.props.href), [
      'https://github.com/fan56/dsh-superagent/pull/101',
      'https://github.com/fan56/dsh-superagent/pull/102',
      'https://gitlab.example.com/group/sub/proj/-/merge_requests/7',
      'https://github.com/fan56/dsh-superagent/releases/tag/v0.1.2',
    ])
    // PR/MR tags use neutral class without rainbow status colors; Release uses teal.
    assert.equal(tags[0].className, 'sa-tag sa-artifact-tag mono')
    assert.equal(tags[1].className, 'sa-tag sa-artifact-tag mono')
    assert.equal(tags[2].className, 'sa-tag sa-artifact-tag mono')
    assert.match(tags[3].className, /\bteal\b/)
    assert.match(tags[0].props.title, /Merged/)
    assert.match(tags[0].props.title, /Merged PR/)

    const tagClick = clickBubbling(tags[0])
    assert.equal(tagClick.stopped, true)
    await ui.settle()
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-track-card'] === 'TRK-M1').length > 0)
    assert.equal(textOf(ui.tree).includes('ISSUE · 主验收台'), false)

    // Normal card click still opens the Issue detail view, which also renders tags.
    await click(trackCard)
    await ui.settle()
    assert.equal(ui.tree.props['data-tab'], 'execution')
    assert.ok(textOf(ui.tree).includes('ISSUE · 主验收台'))
    const detailTags = findAll(ui.tree, n => n.type === 'a' && n.props && n.props['data-artifact-key'])
    assert.ok(detailTags.length >= 4)
    const detailTag = detailTags.find(t => t.props['data-artifact-key'] === 'pr:github.com/fan56/dsh-superagent#101')
    assert.ok(detailTag)
    const detailClick = clickBubbling(detailTag)
    assert.equal(detailClick.stopped, true)
    await ui.settle()
    assert.ok(textOf(ui.tree).includes('ISSUE · 主验收台'))

    // CSS contract: compact wrap, no card overflow.
    const code = CLIENT_SOURCE()
    const block = code.match(/\.sa-artifact-tags\s*\{[^}]*\}/)?.[0] ?? ''
    assert.match(block, /flex-wrap:\s*wrap/)
    assert.match(block, /min-width:\s*0/)
    assert.match(block, /max-width:\s*100%/)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('inquiry ticket session detail renders zero scraped PR/Release tags and shows authoritative 关联 Thread info', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-inquiry-threads-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, defaultWorktreeIsolation: false })
    const now = Date.now()
    runtime.store.upsertTicket({
      id: 'T-32',
      title: '调查已合入 main 的 PR 数量及是否适合发布新版本',
      requirement: '调查一下',
      kindHint: 'inquiry',
      repos: ['fan56/dsh-superagent'],
      writeAccess: false,
      origin: { requestId: 'req_32', provider: 'chat' },
      threads: [],
      ownPrs: [],
      relatedRefs: [],
      assignments: [{ id: 'asg_32', sessionId: 'sess_32', startedAt: now }],
      status: 'open',
      createdAt: now,
      updatedAt: now,
    })
    runtime.store.upsertTicket({
      id: 'T-33',
      title: 'Remote thread ticket',
      requirement: 'Check issue',
      kindHint: 'inquiry',
      repos: ['fan56/dsh-superagent'],
      writeAccess: false,
      origin: {
        requestId: 'req_33',
        provider: 'github',
        thread: { provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 42, kind: 'issue' },
      },
      threads: [
        { ref: { provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 42, kind: 'issue' }, mode: 'incoming', addedAt: now },
        { ref: { provider: 'github', host: 'github.com', repo: 'fan56/dsh-superagent', number: 99, kind: 'pr' }, mode: 'context', addedAt: now },
      ],
      ownPrs: [],
      relatedRefs: [],
      assignments: [{ id: 'asg_33', sessionId: 'sess_33', startedAt: now }],
      status: 'open',
      createdAt: now,
      updatedAt: now,
    })
    seedStore(runtime, dir, {
      sessions: [
        session({
          id: 'sess_32', ticketKey: 'T-32', ticketId: 'T-32', title: '调查 PR 数量', state: 'idle', awaitingReview: true,
          updatedAt: now,
          lastSummary: '历史 PR https://github.com/fan56/dsh-superagent/pull/20 以及旧版 [v0.3.29](https://github.com/fan56/dsh-superagent/releases/tag/v0.3.29)，发布于今天',
          artifactUrls: ['https://github.com/fan56/dsh-superagent/pull/1', 'https://github.com/fan56/dsh-superagent/releases/tag/v0.3.29'],
        }),
        session({
          id: 'sess_33', ticketKey: 'T-33', ticketId: 'T-33', title: 'Remote thread worker', state: 'idle', awaitingReview: true,
          updatedAt: now,
        }),
      ],
    })

    ui = mountClient(runtime)
    await ui.settle()

    // Click T-32 review card in Overview to open its detail view
    const needs = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    assert.ok(needs)
    const t32Card = findAll(needs, n => n.props && typeof n.props.onClick === 'function' && String(n.className || '').includes('sa-task-card') && textOf(n).includes('调查 PR 数量'))[0]
    assert.ok(t32Card)
    await click(t32Card)
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-artifact-key']).length, 0, 'T-32 must render zero PR/Release artifact tags')
    const threadsKv = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'session-threads-kv')[0]
    assert.ok(threadsKv)
    assert.ok(textOf(threadsKv).includes('无（聊天发起）'))

    // Go back to execution list and open T-33
    const backBtn = findAll(ui.tree, n => n.type === 'button' && textOf(n).includes('← 执行列表'))[0]
    assert.ok(backBtn)
    await click(backBtn)
    await ui.settle()
    const t33Card = findAll(ui.tree, n => n.props && n.props['data-session-card'] === 'sess_33')[0]
    assert.ok(t33Card)
    await click(t33Card)
    await ui.settle()
    const threadsKv33 = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'session-threads-kv')[0]
    assert.ok(threadsKv33)
    const threadLinks = findAll(threadsKv33, n => n.type === 'a')
    assert.equal(threadLinks.length, 1, 'context PR #99 must be excluded; origin/incoming Issue #42 deduped to 1 link')
    assert.match(textOf(threadLinks[0]), /Issue fan56\/dsh-superagent#42/)
    assert.equal(threadLinks[0].props.href, 'https://github.com/fan56/dsh-superagent/issues/42')
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('repo picker sorts by stable usage + recency with explicit hover highlight and persists clicks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-repo-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir })
    seedStore(runtime, dir, {
      repos: ['a/repo', 'm/repo', 'b/repo', 'z/repo', 'c/repo', 'd/repo'],
      tracks: [
        track({ id: 'TRK-1', title: 'one', trackDir: path.join(dir, 'tracks', 'TRK-1'), repos: ['m/repo', 'a/repo'], createdAt: 100 }),
        track({ id: 'TRK-2', title: 'two', trackDir: path.join(dir, 'tracks', 'TRK-2'), repos: ['m/repo'], createdAt: 200 }),
      ],
    })
    ui = mountClient(runtime, {
      initialStorage: {
        'dsh-superagent-repo-usage': {
          'a/repo': { count: 5, lastUsedAt: 1000 },
          'b/repo': { count: 1, lastUsedAt: 2000 },
          'z/repo': { count: 0, lastUsedAt: 9000 },
        },
      },
    })
    await ui.settle()
    // Composer is collapsed by default now; focus the textarea to expand full controls.
    const composerTa = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]
    composerTa.props.onFocus({ relatedTarget: null })
    await ui.settle()
    // Open repo picker from the composer pill.
    const repoPill = byText(ui.tree, 'sa-cmp-pill', '自动识别仓库').find(n => typeof n.props.onClick === 'function')
    await click(repoPill)
    await ui.settle()
    const options = findAll(ui.tree, n => n.props && n.props['data-repo'])
    // a/repo: 5 + 1 track = 6; m/repo: 2 tracks; b/repo: 1; z: 0 (recent 9000); c/d: 0 tie alphabetically.
    assert.deepEqual(options.map(o => o.props['data-repo']), ['a/repo', 'm/repo', 'b/repo', 'z/repo', 'c/repo', 'd/repo'])
    const first = options[0]
    assert.ok(textOf(first).includes('常用'))
    assert.ok(first.className.includes('sa-repo-opt'))

    // Hover adds the explicit is-hover highlight class; leaving removes it.
    const mOpt = options.find(o => o.props['data-repo'] === 'm/repo')
    mOpt.props.onMouseEnter()
    await ui.settle()
    let mNow = findAll(ui.tree, n => n.props && n.props['data-repo'] === 'm/repo')[0]
    assert.ok(mNow.className.includes('is-hover'))
    mNow.props.onMouseLeave()
    await ui.settle()
    mNow = findAll(ui.tree, n => n.props && n.props['data-repo'] === 'm/repo')[0]
    assert.equal(mNow.className.includes('is-hover'), false)

    // Clicking persists local usage and increments the counter.
    await click(mNow)
    await ui.settle()
    const persisted = JSON.parse(ui.storage.getItem('dsh-superagent-repo-usage'))
    assert.equal(persisted['m/repo'].count, 1)
    assert.ok(persisted['m/repo'].lastUsedAt > 0)
    assert.equal(persisted['a/repo'].count, 5)
    const after = findAll(ui.tree, n => n.props && n.props['data-repo'])
    // m/repo now 2 tracks + 1 persisted = 3, still after a/repo (6).
    assert.deepEqual(after.map(o => o.props['data-repo']), ['a/repo', 'm/repo', 'b/repo', 'z/repo', 'c/repo', 'd/repo'])
    const source = CLIENT_SOURCE()
    assert.ok(source.includes('.sa-cmp-opt:hover, .sa-cmp-opt.sa-repo-opt.is-hover'))
    assert.ok(source.includes('inset 0 0 0 1px var(--sa-accent)'))
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('overview renders capped needs panel with total count, live orbit in place of recent panel, and grey done rows', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-overview-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir })
    const now = Date.now()
    seedStore(runtime, dir, {
      sessions: [
        session({ id: 'sess_done', ticketKey: 'T-10', title: 'Finished worker', state: 'done', trackId: 'TRK-A', createdAt: now - 1000, updatedAt: now - 500 }),
        session({ id: 'sess_run', ticketKey: 'T-11', title: 'Running worker', state: 'running', trackId: 'TRK-A', holdsSlot: true }),
      ],
      tracks: [track({ id: 'TRK-A', title: 'Issue A', trackDir: path.join(dir, 'tracks', 'TRK-A'), sessionIds: ['sess_done', 'sess_run'], primarySessionId: 'sess_run' })],
    })
    // Four clarifying requests -> four attention cards.
    for (let i = 1; i <= 4; i++) {
      runtime.store.addRequest({
        id: `req_clar_${i}`, text: `请确认仓库 ${i}`, mode: 'fast', state: 'clarifying',
        routerNote: '需要确认', createdAt: 100 + i, updatedAt: 100 + i, dispatchIds: [],
      })
    }
    ui = mountClient(runtime)
    await ui.settle()
    const title = byText(ui.tree, 'sa-section-title', '需要我处理 (4)')
    assert.ok(title.length >= 1, 'header should display total count')
    const needsList = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    assert.ok(needsList)
    assert.match(needsList.props.style.maxHeight, /^\d+px$/)
    assert.equal(needsList.children.length, 4)
    assert.equal(needsList.children[0].className.includes('sa-task-card'), true)
    // No "最近完成" panel or text anywhere.
    assert.equal(findAll(ui.tree, n => n.className && n.className.includes('sa-recent-panel')).length, 0)
    assert.equal(textOf(ui.tree).includes('最近完成'), false)
    // Overview panels stack vertically in DOM order: needs first, live orbit directly below.
    const panels = findAll(ui.tree, n => n.className && n.className.includes('sa-overview-panels'))[0]
    assert.ok(panels)
    assert.equal(panels.children.length, 2)
    assert.equal(panels.children[0].props['data-testid'], 'needs-panel')
    const liveStage = panels.children[1]
    assert.equal(liveStage.props['data-testid'], 'live-orbit-stage')
    assert.ok(textOf(liveStage).includes('实时执行动态'))
    // Done rows are rendered in the roster with grey 'done' styling class and remain visible.
    const doneRow = findAll(ui.tree, n => n.className && n.className.split(/\s+/).includes('sa-roster-row') && n.className.includes('done'))
    assert.ok(doneRow.length >= 1, 'done task row should stay visible')
    const source = CLIENT_SOURCE()
    assert.ok(source.includes('.sa-needs-list {\n      display: flex; flex-direction: column; gap: 8px; overflow-y: auto;'))
    assert.ok(source.includes('.sa-orbit-canvas { position: relative; width: 100%; max-width: 320px;'))
    assert.ok(source.includes('display: grid; grid-template-columns: minmax(0, 1fr);'))
    assert.equal(source.includes('grid-template-columns: minmax(0, 1fr) minmax(0, 1fr)'), false)
    assert.ok(source.includes('.sa-live-stage { width: 100%; max-width: 100%; min-width: 0; }'))
    assert.ok(source.includes('.sa-state-bracket.done { background: var(--sa-surface-2); color: var(--sa-muted); }'))
    assert.ok(source.includes('.sa-roster-row.done, .sa-roster-row.done:hover, .sa-roster-row.done.hot'))
    assert.ok(source.includes('node.opacity = 0.62'))
    assert.ok(source.includes('r="24" fill="transparent" pointer-events="all"'))
    assert.ok(source.includes('stroke="transparent" stroke-width="32"'))
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('issue detail shows running/pending sessions, renders option question cards, and submits exact answers', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-issue-'))
  let ui
  let askPromise
  try {
    const host = createFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, maxConcurrentWorkers: 4, questionPolicy: 'human_only', decisionEnabled: false })
    seedStore(runtime, dir, {
      sessions: [
        session({ id: 'sess_run', ticketKey: 'T-21', title: 'Running worker', state: 'running', trackId: 'TRK-A', holdsSlot: true }),
        session({ id: 'sess_pend', ticketKey: 'T-22', title: 'Pending worker', state: 'pending', trackId: 'TRK-A', holdsSlot: false, pendingQuestionCount: 1 }),
      ],
      tracks: [track({ id: 'TRK-A', title: 'Issue needs clarification', trackDir: path.join(dir, 'tracks', 'TRK-A'), sessionIds: ['sess_run', 'sess_pend'], primarySessionId: 'sess_run' })],
    })
    askPromise = runtime.questions.enqueueAndWait({
      agent: { id: 'sess_pend' },
      callId: 'call_ui_1',
      questions: [
        {
          id: 'scope', header: '范围', question: '要包含哪些模块？', detail: '这是必须由用户决定的范围问题。',
          options: [{ label: '只改前端' }, { label: '前后端都改', description: '覆盖完整链路' }],
          multiSelect: false,
        },
        { id: 'extra', question: '还有补充要求吗？' },
      ],
    })
    askPromise.catch(() => {})
    await new Promise(resolve => setImmediate(resolve))
    const q = runtime.store.data.questions[0]
    assert.equal(q.state, 'pending_human')

    ui = mountClient(runtime)
    await ui.settle()

    // Execution default list shows Issue cards with active sessions even though nothing is completed.
    const executionTab = findAll(ui.tree, n => n.props && n.props['data-tab'] === 'execution' && typeof n.props.onClick === 'function')[0]
    await click(executionTab)
    await ui.settle()
    const issueList = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'issue-list')[0]
    assert.ok(issueList, 'issue list block should be rendered')
    const text = textOf(issueList)
    assert.ok(text.includes('TRK-A'))
    assert.ok(text.includes('Issue needs clarification'))
    assert.ok(text.includes('运行中'))
    assert.ok(text.includes('待回答'))
    const chips = findAll(issueList, n => n.props && n.props['data-session-chip'])
    assert.ok(chips.some(c => c.props['data-session-chip'] === 'sess_pend'))
    assert.ok(chips.some(c => c.props['data-session-chip'] === 'sess_run'))

    // Back to overview, click the question attention card -> opens its Issue detail.
    const overviewTab = findAll(ui.tree, n => n.props && n.props['data-tab'] === 'overview' && typeof n.props.onClick === 'function')[0]
    await click(overviewTab)
    await ui.settle()
    const needsList = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    const qCard = findAll(needsList, n => n.className && n.className.includes('sa-task-card'))[0]
    assert.ok(textOf(qCard).includes('要包含哪些模块？'))
    await click(qCard)
    await ui.settle()
    assert.equal(ui.tree.props['data-tab'], 'execution')
    const textDetail = textOf(ui.tree)
    assert.ok(textDetail.includes('关联工单与会话'))
    const sessRows = findAll(ui.tree, n => n.props && n.props['data-session-id'])
    assert.equal(sessRows.length, 2)
    const pendRow = sessRows.find(r => r.props['data-session-id'] === 'sess_pend')
    const runRow = sessRows.find(r => r.props['data-session-id'] === 'sess_run')
    assert.ok(textOf(pendRow).includes('待回答'))
    assert.ok(textOf(runRow).includes('运行中'))

    // Question card renders one native-style question at a time with vertical options + pager.
    const card = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)[0]
    assert.ok(card)
    assert.ok(textOf(card).includes('待回答'))
    assert.ok(textOf(card).includes('1 / 2'))
    const optB = findAll(card, n => n.props && n.props['data-option'] === '前后端都改')[0]
    assert.ok(optB)
    assert.equal(optB.props.role, 'radio')
    assert.equal(optB.props['aria-checked'], 'false')
    await click(optB)
    await ui.settle()
    const card2 = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)[0]
    const optB2 = findAll(card2, n => n.props && n.props['data-option'] === '前后端都改')[0]
    assert.equal(optB2.props['aria-checked'], 'true')
    assert.ok(optB2.className.includes('sa-q-option-selected'))
    assert.ok(textOf(optB2).includes('✓'))
    // Single-select custom text replaces the option; clicking the option clears custom text.
    const scopeCustom = findAll(card2, n => n.props && n.props['data-question-custom'] === 'scope')[0]
    assert.ok(scopeCustom)
    scopeCustom.props.onChange({ target: { value: '自定义范围' } })
    await ui.settle()
    const cardAfterCustom = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)[0]
    const optBAfterCustom = findAll(cardAfterCustom, n => n.props && n.props['data-option'] === '前后端都改')[0]
    assert.equal(optBAfterCustom.props['aria-checked'], 'false')
    await click(optBAfterCustom)
    await ui.settle()
    const cardAfterOpt = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)[0]
    const scopeCustom2 = findAll(cardAfterOpt, n => n.props && n.props['data-question-custom'] === 'scope')[0]
    assert.equal(scopeCustom2.props.value, '')
    // Pager next reveals question 2; draft for question 1 survives prev/next navigation.
    const nextBtn = findAll(cardAfterOpt, n => n.props && n.props['data-action'] === 'next-question-item')[0]
    assert.ok(nextBtn)
    await click(nextBtn)
    await ui.settle()
    const card3 = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)[0]
    const activeItem = findAll(card3, n => n.props && n.props['data-question-item'] === 'extra')[0]
    assert.ok(activeItem)
    assert.ok(textOf(card3).includes('2 / 2'))
    const customInput = findAll(card3, n => n.props && n.props['data-question-custom'] === 'extra')[0]
    assert.ok(customInput)
    customInput.props.onChange({ target: { value: '请一并加测试' } })
    await ui.settle()
    const card3b = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)[0]
    await click(findAll(card3b, n => n.props && n.props['data-action'] === 'prev-question-item')[0])
    await ui.settle()
    const card3c = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)[0]
    assert.ok(findAll(card3c, n => n.props && n.props['data-question-item'] === 'scope').length === 1)
    const optStillSelected = findAll(card3c, n => n.props && n.props['data-option'] === '前后端都改')[0]
    assert.equal(optStillSelected.props['aria-checked'], 'true')
    await click(findAll(card3c, n => n.props && n.props['data-action'] === 'next-question-item')[0])
    await ui.settle()
    const card3d = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)[0]
    assert.equal(findAll(card3d, n => n.props && n.props['data-question-custom'] === 'extra')[0].props.value, '请一并加测试')
    const submitBtn = findAll(card3d, n => n.props && n.props['data-action'] === 'submit-question')[0]
    assert.ok(submitBtn)
    await click(submitBtn)
    await ui.settle()
    const answer = await askPromise
    assert.deepEqual(answer.answers, [
      { id: 'scope', selected: ['前后端都改'] },
      { id: 'extra', selected: [], custom: '请一并加测试' },
    ])
    const cardAfter = findAll(ui.tree, n => n.props && n.props['data-question-id'] === q.id)
    assert.equal(cardAfter.length, 0, 'answered question card disappears')
    const answerText = textOf(ui.tree)
    assert.ok(answerText.includes('需求澄清'))
    assert.ok(answerText.includes('前后端都改'))
    assert.equal(runtime.store.getSession('sess_pend').state, 'running')
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('confirming track completion and session approval returns to overview and closes detail', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-finish-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir })
    seedStore(runtime, dir, {
      sessions: [
        session({ id: 'sess_trk', ticketKey: 'T-31', title: 'Track worker', state: 'idle', awaitingReview: true, trackId: 'TRK-B' }),
        session({ id: 'sess_trk2', ticketKey: 'T-33', title: 'Track worker 2', state: 'idle', awaitingReview: true, trackId: 'TRK-B' }),
        session({ id: 'sess_solo', ticketKey: 'T-32', title: 'Solo worker', state: 'idle', awaitingReview: true }),
      ],
      tracks: [track({ id: 'TRK-B', title: 'Reviewable Issue', trackDir: path.join(dir, 'tracks', 'TRK-B'), sessionIds: ['sess_trk', 'sess_trk2'], primarySessionId: 'sess_trk', state: 'active' })],
    })
    ui = mountClient(runtime)
    await ui.settle()
    // Enter track detail via its attention card.
    const needs = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    const reviewCards = findAll(needs, n => n.className && n.className.includes('sa-task-card'))
    const trackCard = reviewCards.find(c => textOf(c).includes('Reviewable Issue'))
    assert.ok(trackCard)
    await click(trackCard)
    await ui.settle()
    assert.equal(ui.tree.props['data-tab'], 'execution')
    assert.ok(textOf(ui.tree).includes('ISSUE · 主验收台'))
    const confirmBtn = byText(ui.tree, 'sa-btn', '确认完成').find(n => n.props && typeof n.props.onClick === 'function' && textOf(n).trim() === '确认完成')
    assert.ok(confirmBtn)
    await click(confirmBtn)
    await ui.settle()
    assert.equal(ui.tree.props['data-tab'], 'overview')
    assert.equal(runtime.store.getTrack('TRK-B').state, 'done')
    assert.equal(findAll(ui.tree, n => n.className && n.className.includes('sa-level-badge')).length, 0)

    // Approve the solo session from its attention card directly on overview.
    const needs2 = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    const soloCard = findAll(needs2, n => n.className && n.className.includes('sa-task-card')).find(c => textOf(c).includes('Solo worker'))
    assert.ok(soloCard)
    const approveBtn = findAll(soloCard, n => n.props && typeof n.props.onClick === 'function' && textOf(n).trim() === '关闭 Issue')[0]
    assert.ok(approveBtn)
    await click(approveBtn)
    await ui.settle()
    assert.equal(ui.tree.props['data-tab'], 'overview')
    assert.equal(runtime.store.getSession('sess_solo').state, 'done')
    assert.equal(runtime.store.getSession('sess_solo').awaitingReview, false)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('orbit removes user-confirmed done after 10m and folds completed list beyond latest 2', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-done-rules-'))
  const dir2 = mkdtempSync(path.join(tmpdir(), 'sa-ui-done-only-'))
  let ui
  let ui2
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir })
    const now = Date.now()
    seedStore(runtime, dir, {
      sessions: [
        session({ id: 'c_1m', ticketKey: 'T-51', title: 'done 1m', state: 'done', awaitingReview: false, confirmedAt: now - 60_000, endedAt: now - 30 * 60_000, updatedAt: now - 60_000 }),
        session({ id: 'c_4m', ticketKey: 'T-52', title: 'done 4m', state: 'done', awaitingReview: false, confirmedAt: now - 4 * 60_000, endedAt: now - 4 * 60_000, updatedAt: now - 4 * 60_000 }),
        session({ id: 'c_9m55', ticketKey: 'T-53', title: 'done 9m55', state: 'done', awaitingReview: false, confirmedAt: now - (10 * 60_000 - 5_000), endedAt: now - 60 * 60_000, updatedAt: now - (10 * 60_000 - 5_000) }),
        session({ id: 'c_10m05', ticketKey: 'T-54', title: 'done 10m05', state: 'done', awaitingReview: false, confirmedAt: now - (10 * 60_000 + 5_000), endedAt: now - 60 * 60_000, updatedAt: now - (10 * 60_000 + 5_000) }),
        session({ id: 'c_25m', ticketKey: 'T-55', title: 'done 25m', state: 'done', awaitingReview: false, confirmedAt: now - 25 * 60_000, endedAt: now - 25 * 60_000, updatedAt: now - 25 * 60_000 }),
        session({ id: 'idle_30m', ticketKey: 'T-56', title: 'idle awaiting review', state: 'idle', awaitingReview: true, endedAt: now - 30 * 60_000, updatedAt: now - 30 * 60_000 }),
        session({ id: 'run_1', ticketKey: 'T-57', title: 'running', state: 'running', holdsSlot: true, createdAt: now - 60_000, updatedAt: now - 1_000 }),
      ],
    })
    ui = mountClient(runtime)
    await ui.settle()
    const canvas = findAll(ui.tree, n => n.props && n.props['data-orbit-task-ids'] !== undefined)[0]
    assert.ok(canvas, 'orbit canvas should render')
    const ids = String(canvas.props['data-orbit-task-ids']).split(',').filter(Boolean).sort()
    assert.deepEqual(ids, ['sess:c_1m', 'sess:c_4m', 'sess:c_9m55', 'sess:idle_30m', 'sess:run_1'])
    const doneRows = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'done-task-row')
    const rowIds = () => doneRows().map(n => n.props['data-task-id'])
    assert.deepEqual(rowIds(), ['sess:c_1m', 'sess:c_4m'])
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'done-list-extra').length, 0)
    const toggle = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'done-list-toggle')[0]
    assert.ok(toggle())
    assert.ok(textOf(toggle()).includes('3'))
    click(toggle())
    ui.renderTree()
    assert.equal(doneRows().length, 5)
    const extra = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'done-list-extra')[0]
    assert.ok(extra)
    const extraIds = findAll(extra, n => n.props && n.props['data-testid'] === 'done-task-row').map(n => n.props['data-task-id'])
    assert.deepEqual(extraIds, ['sess:c_9m55', 'sess:c_10m05', 'sess:c_25m'])
    assert.ok(textOf(toggle()).includes('收起'))
    click(toggle())
    ui.renderTree()
    assert.equal(doneRows().length, 2)
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'done-list-extra').length, 0)

    // Only an expired user-confirmed task: orbit still renders (empty), list keeps it, no toggle.
    const runtime2 = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir2 })
    seedStore(runtime2, dir2, {
      sessions: [
        session({ id: 'c_25m', ticketKey: 'T-61', title: 'only old done', state: 'done', awaitingReview: false, confirmedAt: now - 25 * 60_000, endedAt: now - 25 * 60_000, updatedAt: now - 25 * 60_000 }),
      ],
    })
    ui2 = mountClient(runtime2)
    await ui2.settle()
    const canvas2 = findAll(ui2.tree, n => n.props && n.props['data-orbit-task-ids'] !== undefined)[0]
    assert.ok(canvas2)
    assert.equal(canvas2.props['data-orbit-task-ids'], '')
    const rows2 = findAll(ui2.tree, n => n.props && n.props['data-testid'] === 'done-task-row')
    assert.deepEqual(rows2.map(n => n.props['data-task-id']), ['sess:c_25m'])
    assert.equal(findAll(ui2.tree, n => n.props && n.props['data-testid'] === 'done-list-toggle').length, 0)
  } finally {
    ui?.unmount()
    ui2?.unmount()
    rmSync(dir, { recursive: true, force: true })
    rmSync(dir2, { recursive: true, force: true })
  }
})

test('runtime stamps confirmedAt on user confirmation without overwriting turn endedAt', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-confirmed-at-'))
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir })
    const now = Date.now()
    const idleEndedAt = now - 30 * 60_000
    const priorConfirmedAt = now - 20 * 60_000
    seedStore(runtime, dir, {
      sessions: [
        session({ id: 's_idle', ticketKey: 'T-41', title: 'Idle reviewable', state: 'idle', awaitingReview: true, endedAt: idleEndedAt, updatedAt: idleEndedAt, trackId: 'TRK-C' }),
        session({ id: 's_done', ticketKey: 'T-42', title: 'Already confirmed', state: 'done', awaitingReview: false, endedAt: now - 25 * 60_000, confirmedAt: priorConfirmedAt, updatedAt: priorConfirmedAt, trackId: 'TRK-C' }),
      ],
      tracks: [track({ id: 'TRK-C', title: 'Confirmable Issue', trackDir: path.join(dir, 'tracks', 'TRK-C'), sessionIds: ['s_idle', 's_done'], primarySessionId: 's_idle' })],
    })
    const t0 = Date.now()
    runtime.approveSession('s_idle')
    const approved = runtime.store.getSession('s_idle')
    assert.equal(approved.state, 'done')
    assert.ok(approved.confirmedAt >= t0 && approved.confirmedAt - t0 < 5000, 'confirmedAt should stamp approval time')
    assert.equal(approved.endedAt, idleEndedAt, 'approval must not overwrite turn endedAt')
    await runtime.finishTrack('TRK-C')
    const afterTrack = runtime.store.getSession('s_idle')
    const sibling = runtime.store.getSession('s_done')
    assert.equal(afterTrack.confirmedAt, sibling.confirmedAt)
    assert.ok(afterTrack.confirmedAt - t0 < 5000)
    assert.equal(runtime.store.getTrack('TRK-C').state, 'done')
    runtime.store.upsertSession(session({ id: 's_fin', ticketKey: 'T-43', title: 'Running to finish', state: 'running', holdsSlot: true, createdAt: t0, updatedAt: t0 }))
    await runtime.finishSession('s_fin')
    const finished = runtime.store.getSession('s_fin')
    assert.equal(finished.confirmedAt, finished.endedAt)
    assert.ok(finished.confirmedAt >= t0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

function findWorktreeInput(ui) {
  return findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-input')[0]
}

function findSaveButton(ui) {
  const bar = findAll(ui.tree, n => {
    const cls = typeof n.className === 'string' ? n.className.split(/\s+/) : []
    return cls.includes('sa-savebar')
  })[0]
  if (!bar) return undefined
  return findAll(bar, n => n.type === 'button' && n.props && typeof n.props.onClick === 'function' && textOf(n).trim() === '保存')[0]
}

async function openWorktreeRootSettings(ui) {
  const tab = findAll(ui.tree, n => n.props && n.props['data-tab'] === 'settings' && typeof n.props.onClick === 'function')[0]
  assert.ok(tab, 'settings tab should exist')
  await click(tab)
  await ui.settle()
  const sub = byText(ui.tree, 'sa-subtab', '执行与沙箱').find(n => n.props && typeof n.props.onClick === 'function')
  assert.ok(sub, 'execution settings subtab should exist')
  await click(sub)
  await ui.settle()
}

test('worktreeRoot full-width tilde previews and cancel neither creates nor saves the directory', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'sa-ui-wt-cancel-'))
  const fakeHome = path.join(tempDir, 'home')
  mkdirSync(fakeHome, { recursive: true })
  const prevHome = process.env.HOME
  process.env.HOME = fakeHome
  let ui
  try {
    assert.equal(homedir(), fakeHome)
    const stateDir = path.join(tempDir, 'state')
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir })
    ui = mountClient(runtime)
    await ui.settle()
    await openWorktreeRootSettings(ui)
    const raw = '～/ui-wts/nested'
    const expected = path.join(realpathSync(fakeHome), 'ui-wts', 'nested')
    let input = findWorktreeInput(ui)
    assert.ok(input)
    input.props.onChange({ target: { value: raw } })
    await ui.settle()
    input = findWorktreeInput(ui)
    await input.props.onBlur({ target: { value: raw } })
    await ui.settle()
    const resolved = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-resolved')[0]
    assert.ok(resolved)
    const resolvedText = textOf(resolved)
    assert.ok(resolvedText.includes(expected))
    assert.equal(resolvedText.includes('～/'), false)

    const saveButton = findSaveButton(ui)
    assert.ok(saveButton)
    await click(saveButton)
    await ui.settle()
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-confirm-modal')[0])
    const confirmPath = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-confirm-path')[0]
    assert.equal(textOf(confirmPath), expected)
    assert.equal(existsSync(expected), false)
    assert.equal(runtime.getSettings().worktreeRoot, '')
    const settingsFile = path.join(stateDir, 'settings.json')
    if (existsSync(settingsFile)) {
      assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).worktreeRoot ?? '', '')
    }

    const cancelButton = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-cancel')[0]
    assert.ok(cancelButton)
    await click(cancelButton)
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-confirm-modal').length, 0)
    assert.equal(existsSync(expected), false)
    assert.equal(findWorktreeInput(ui).props.value, runtime.getSettings().worktreeRoot)
    assert.equal(findSaveButton(ui), undefined)
  } finally {
    if (ui) ui.unmount()
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('worktreeRoot half-width tilde creates on confirm and file target shows a persistent error without saving', async () => {
  const tempDir = mkdtempSync(path.join(tmpdir(), 'sa-ui-wt-create-'))
  const fakeHome = path.join(tempDir, 'home')
  mkdirSync(fakeHome, { recursive: true })
  const prevHome = process.env.HOME
  process.env.HOME = fakeHome
  let ui
  try {
    assert.equal(homedir(), fakeHome)
    const stateDir = path.join(tempDir, 'state')
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir })
    ui = mountClient(runtime)
    await ui.settle()
    await openWorktreeRootSettings(ui)
    const raw = '~/ui-wts/nested'
    const expected = path.join(realpathSync(fakeHome), 'ui-wts', 'nested')
    let input = findWorktreeInput(ui)
    assert.ok(input)
    input.props.onChange({ target: { value: raw } })
    await ui.settle()
    const saveButton = findSaveButton(ui)
    assert.ok(saveButton)
    await click(saveButton)
    await ui.settle()
    const confirmPath = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-confirm-path')[0]
    assert.ok(confirmPath)
    assert.equal(textOf(confirmPath), expected)
    assert.equal(existsSync(expected), false)

    const createButton = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-create')[0]
    assert.ok(createButton)
    await click(createButton)
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-confirm-modal').length, 0)
    assert.equal(existsSync(expected), true)
    const settingsFile = path.join(stateDir, 'settings.json')
    assert.equal(runtime.getSettings().worktreeRoot, expected)
    assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).worktreeRoot, expected)
    input = findWorktreeInput(ui)
    assert.equal(input.props.value, expected)
    const active = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-active')[0]
    assert.ok(textOf(active).includes(expected))
    assert.equal(findSaveButton(ui), undefined)

    const blockedFile = path.join(fakeHome, 'not-a-dir')
    writeFileSync(blockedFile, 'x', 'utf8')
    const blockedRaw = '～/not-a-dir'
    const blockedExpected = realpathSync(blockedFile)
    input = findWorktreeInput(ui)
    input.props.onChange({ target: { value: blockedRaw } })
    await ui.settle()
    const saveButton2 = findSaveButton(ui)
    assert.ok(saveButton2)
    await click(saveButton2)
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-confirm-modal').length, 0)
    const errorNode = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'worktree-root-error')[0]
    assert.ok(errorNode)
    const errorText = textOf(errorNode)
    assert.ok(errorText.includes(blockedExpected))
    assert.match(errorText, /不是目录|文件/)
    assert.equal(runtime.getSettings().worktreeRoot, expected)
    assert.equal(JSON.parse(readFileSync(settingsFile, 'utf8')).worktreeRoot, expected)
    assert.equal(findWorktreeInput(ui).props.value, blockedRaw)
  } finally {
    if (ui) ui.unmount()
    if (prevHome === undefined) delete process.env.HOME
    else process.env.HOME = prevHome
    rmSync(tempDir, { recursive: true, force: true })
  }
})

test('source page shows compact GitHub/GitLab segmented panels, folded advanced options, persisted settings, and inline connection status', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-source-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, defaultWorktreeIsolation: false, githubEnabled: true, githubHost: 'https://github.com' })
    runtime.store.upsertGitLabRepo({
      repo: 'fan56/legacy-repo', localPath: dir, branch: 'main', enabled: true, status: 'healthy',
      arrived24h: 1, filtered24h: 0, aliases: [],
    })
    runtime.store.upsertGitHubRepo({
      repo: 'fan56/dsh-superagent', localPath: dir, branch: 'main', enabled: true, status: 'healthy',
      arrived24h: 2, filtered24h: 1, aliases: [],
    })
    runtime.store.upsertGitHubRepo({
      repo: 'fan56/broken-repo', localPath: '', branch: 'main', enabled: true, status: 'warn',
      statusNote: 'HTTP 401 bad token', arrived24h: 0, filtered24h: 0, aliases: [],
    })
    runtime.testGitHubConnection = async () => ({ ok: true, host: 'https://github.com', username: 'octocat', name: 'Octo' })
    runtime.testGitLabConnection = async () => ({ ok: true, host: 'https://gitlab.com', username: 'gluser' })
    ui = mountClient(runtime)
    await ui.settle()

    const sourceTab = findAll(ui.tree, n => n.props && n.props['data-tab'] === 'source' && typeof n.props.onClick === 'function')[0]
    assert.ok(sourceTab)
    await click(sourceTab)
    await ui.settle()

    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-provider-tabs').length, 1)
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-panel-github').length, 1)
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-panel-gitlab').length, 0)
    // Advanced options and repo manager are folded by default (keeps the page compact).
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-advanced').length, 0)
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-manager').length, 0)
    const connStatus = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-conn-status')[0]
    assert.ok(textOf(connStatus).includes('异常'))
    assert.ok(textOf(connStatus).includes('HTTP 401 bad token'))
    const ghRows = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-row')
    assert.equal(ghRows.length, 2)
    assert.ok(ghRows.every(r => r.props['data-provider'] === 'github'))
    const source = CLIENT_SOURCE()
    assert.ok(source.includes('.sa-src-repo-list {'))
    assert.ok(source.includes('max-height: 200px; overflow-y: auto;'))

    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-advanced-toggle')[0])
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-manager-toggle')[0])
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-advanced').length, 1)
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-manager').length, 1)

    // Edit host, enable, and save via the UI -> settings persist to disk.
    const hostInput = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-host-input')[0]
    hostInput.props.onChange({ target: { value: 'https://ghe.example.com' } })
    await ui.settle()
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-enabled-toggle')[0])
    await ui.settle()
    assert.equal(runtime.getSettings().githubEnabled, false)
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-enabled-toggle')[0])
    await ui.settle()
    assert.equal(runtime.getSettings().githubEnabled, true)
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-save-config')[0])
    await ui.settle()
    assert.equal(runtime.getSettings().githubHost, 'https://ghe.example.com')
    const persisted = JSON.parse(readFileSync(path.join(dir, 'settings.json'), 'utf8'))
    assert.equal(persisted.githubHost, 'https://ghe.example.com')
    assert.equal(persisted.githubEnabled, true)

    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-test-connection')[0])
    await ui.settle()
    const result = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-test-result')[0]
    assert.ok(result)
    assert.ok(textOf(result).includes('连接成功：@octocat'))

    // Switch segmented tab to GitLab: GitHub panel disappears, legacy repo + GitLab controls remain.
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-tab-gitlab')[0])
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-panel-github').length, 0)
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-panel-gitlab').length, 1)
    const glRows = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-row')
    assert.equal(glRows.length, 1)
    assert.equal(glRows[0].props['data-repo'], 'fan56/legacy-repo')
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-advanced-toggle')[0])
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-manager-toggle')[0])
    await ui.settle()
    const pageText = textOf(ui.tree)
    assert.ok(pageText.includes('一键安装 glab'))
    assert.ok(findAll(ui.tree, n => n.type === 'input' && String(n.props?.placeholder || '').includes('搜索或输入 group/repo')).length >= 1)

    // Settings tab reuses the same compact source page instead of the old long form.
    await click(findAll(ui.tree, n => n.props && n.props['data-tab'] === 'settings' && typeof n.props.onClick === 'function')[0])
    await ui.settle()
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-page').length >= 1)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('composer slash picker filters skills, selects via keyboard, inserts reference tokens, supports multiple chips, and submits requestedSkills', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-skills-'))
  let ui
  try {
    const host = createFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    runtime.listSkills = async () => ({
      skills: [
        { name: 'code-review', description: '审查代码' },
        { name: 'grilling', description: '需求澄清' },
        { name: 'tdd', description: '测试驱动开发' },
      ],
    })
    ui = mountClient(runtime)
    await ui.settle()

    const textarea = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]
    const options = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'skill-option')
    const chips = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-skill-chip')

    textarea().props.onChange({ target: { value: '/', selectionStart: 1 } })
    await ui.settle()
    const picker = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'skill-picker')[0]
    assert.ok(picker, 'slash should open the skill picker')
    assert.ok(textOf(picker).includes('引用 skill（仅作为需求指定使用，不立即执行）'))
    assert.deepEqual(options().map(o => o.props['data-skill-name']), ['code-review', 'grilling', 'tdd'])

    textarea().props.onChange({ target: { value: '/td', selectionStart: 3 } })
    await ui.settle()
    assert.deepEqual(options().map(o => o.props['data-skill-name']), ['tdd'])

    textarea().props.onKeyDown({ key: 'ArrowDown', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    const active = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'skill-option' && n.className.includes('active'))[0]
    assert.equal(active.props['data-skill-name'], 'tdd')
    textarea().props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(runtime.store.data.requests.length, 0, 'selecting a skill must not submit/execute immediately')
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'skill-picker').length, 0)
    assert.equal(textarea().props.value, '/tdd ')
    assert.deepEqual(chips().map(c => c.props['data-skill']), ['tdd'])

    const typed = '/tdd 实现紧凑来源页 /gr'
    textarea().props.onChange({ target: { value: typed, selectionStart: typed.length } })
    await ui.settle()
    assert.deepEqual(options().map(o => o.props['data-skill-name']), ['grilling'])
    await click(options()[0])
    await ui.settle()
    assert.equal(textarea().props.value, '/tdd 实现紧凑来源页 /grilling ')
    assert.deepEqual(chips().map(c => c.props['data-skill']), ['tdd', 'grilling'])

    const withUnknown = '/tdd 实现紧凑来源页 /grilling 再看看 /zz'
    textarea().props.onChange({ target: { value: withUnknown, selectionStart: withUnknown.length } })
    await ui.settle()
    assert.equal(options().length, 0)
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'skill-picker-empty').length >= 1)
    textarea().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'skill-picker').length, 0)
    assert.equal(textarea().props.value, withUnknown)

    textarea().props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(runtime.store.data.requests.length, 1)
    const card = runtime.store.data.requests[0]
    assert.ok(card.text.includes('/tdd'))
    assert.ok(card.text.includes('/grilling'))
    assert.deepEqual([...card.requestedSkills].sort(), ['grilling', 'tdd'])
    assert.equal(chips().length, 0, 'composer chips clear after submit')

    // Esc on an unknown slash token then Enter submits it as plain text (no skill selected).
    textarea().props.onChange({ target: { value: '/unknown', selectionStart: 8 } })
    await ui.settle()
    assert.equal(options().length, 0)
    textarea().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    textarea().props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(runtime.store.data.requests.length, 2)
    const plain = runtime.store.data.requests[1]
    assert.equal(plain.text, '/unknown')
    assert.equal(plain.requestedSkills, undefined)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('composer accepts chosen, dropped and pasted images with thumbnail preview, removal, and forwards attachments on submit', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-images-'))
  let ui
  try {
    const host = createFakeRuntimeHost()
    let saved = 0
    host.services.attachments = {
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
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    ui = mountClient(runtime)
    await ui.settle()
    // Composer is collapsed by default now; focus the textarea to expand image controls.
    const composerTa = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]
    composerTa.props.onFocus({ relatedTarget: null })
    await ui.settle()

    const makePng = (name) => ({
      name,
      type: 'image/png',
      size: 8,
      arrayBuffer: async () => new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]).buffer,
    })
    const attachments = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-card')[0]
    const thumbs = () => findAll(ui.tree, n => n.className && n.className.split(/\s+/).includes('sa-composer-attachment'))

    // File chooser path.
    const fileInput = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-image-file-input')[0]
    assert.ok(fileInput)
    fileInput.props.onChange({ target: { files: [makePng('picked.png')], value: 'shot.png' } })
    await ui.settle()
    await new Promise(resolve => setTimeout(resolve, 20))
    await ui.settle()
    assert.equal(thumbs().length, 1)
    const img = findAll(ui.tree, n => n.type === 'img' && String(n.props?.src || '').startsWith('data:image/png;base64,'))
    assert.ok(img.length >= 1)
    assert.ok(textOf(thumbs()[0]).includes('picked.png'))

    // Drag-and-drop path.
    attachments().props.onDrop({ preventDefault() {}, dataTransfer: { files: [makePng('dropped.png')] } })
    await ui.settle()
    await new Promise(resolve => setTimeout(resolve, 20))
    await ui.settle()
    assert.equal(thumbs().length, 2)
    assert.ok(textOf(findAll(ui.tree, n => n.className && n.className.includes('sa-composer-attachments'))[0]).includes('dropped.png'))

    // Remove the first thumbnail.
    const removes = findAll(ui.tree, n => n.className && n.className.split(/\s+/).includes('sa-composer-attachment-remove'))
    removes[0].props.onClick()
    await ui.settle()
    assert.equal(thumbs().length, 1)
    assert.ok(textOf(thumbs()[0]).includes('dropped.png'))

    // Paste path.
    const ta = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]
    let prevented = false
    ta.props.onPaste({
      preventDefault() { prevented = true },
      clipboardData: { items: [{ kind: 'file', getAsFile: () => makePng('pasted.png') }], files: [] },
    })
    assert.equal(prevented, true)
    await ui.settle()
    await new Promise(resolve => setTimeout(resolve, 20))
    await ui.settle()
    assert.equal(thumbs().length, 2)
    assert.ok(textOf(thumbs()[1]).includes('pasted.png'))

    // Submit image-only request: images are admitted and attached to the request card.
    const sendBtn = findAll(ui.tree, n => n.className && n.className.split(/\s+/).includes('sa-send-btn'))[0]
    assert.ok(sendBtn)
    assert.equal(sendBtn.props.disabled, false)
    await click(sendBtn)
    await ui.settle()
    assert.equal(runtime.store.data.requests.length, 1)
    const card = runtime.store.data.requests[0]
    assert.equal(card.text, '请查看并处理这些图片。')
    assert.equal(card.attachments.length, 2)
    assert.deepEqual(card.attachments.map(a => a.name), ['dropped.png', 'pasted.png'])
    assert.equal(sendBtn ? findAll(ui.tree, n => n.className && n.className.split(/\s+/).includes('sa-composer-attachment')).length : -1, 0)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('composer compact: collapsed by default, click/focus/toggle expand full controls', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-compact-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir })
    ui = mountClient(runtime)
    await ui.settle()

    const card = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-card')[0]
    const textarea = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]
    const toggle = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-toggle')[0]

    // Collapsed by default: no top filter row, no footer, single-line textarea.
    assert.equal(card().props['data-state'], 'collapsed')
    assert.equal(card().props['data-expanded'], 'false')
    assert.ok(card().className.includes('is-collapsed'))
    assert.equal(findAll(ui.tree, n => n.props && String(n.props.className || '').includes('sa-composer-top')).length, 0)
    assert.equal(findAll(ui.tree, n => n.props && String(n.props.className || '').includes('sa-composer-foot')).length, 0)
    assert.equal(textarea().props.rows, 1)
    assert.ok(String(textarea().props.placeholder).includes('输入需求'))
    const source = CLIENT_SOURCE()
    assert.ok(source.includes('.sa-composer-card.is-collapsed'))
    assert.ok(source.includes('.sa-composer-input-line'))
    assert.ok(source.includes('saComposerReveal'))
    assert.ok(source.includes('prefers-reduced-motion'))

    // Click the card to expand: all original controls are rendered.
    await click(card())
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    assert.equal(card().props['data-expanded'], 'true')
    assert.equal(textarea().props.rows, 2)
    const top = findAll(ui.tree, n => n.props && String(n.props.className || '').includes('sa-composer-top'))[0]
    assert.ok(top)
    assert.ok(textOf(top).includes('自动识别仓库'))
    assert.ok(findAll(top, n => n.type === 'option' && textOf(n).includes('本地 Track / 自动对接 Issue')).length >= 1)
    const foot = findAll(ui.tree, n => n.props && String(n.props.className || '').includes('sa-composer-foot'))[0]
    assert.ok(foot)
    assert.ok(textOf(foot).includes('Router'))
    assert.ok(textOf(foot).includes('Worker'))
    assert.ok(textOf(foot).includes('投入执行'))
    assert.ok(findAll(foot, n => n.props && n.props['data-testid'] === 'composer-add-image').length === 1)
    assert.ok(findAll(foot, n => n.type === 'input' && n.props && n.props['data-testid'] === 'composer-image-file-input').length === 1)

    // Toggle button collapses and expands without triggering card onClick.
    await click(toggle())
    await ui.settle()
    assert.equal(card().props['data-state'], 'collapsed')
    assert.equal(toggle().props['aria-expanded'], 'false')
    assert.equal(textOf(toggle()), '展开')
    await click(toggle())
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    assert.equal(toggle().props['aria-expanded'], 'true')
    assert.equal(textOf(toggle()), '收起')

    // Blurring an empty composer collapses; focusing expands.
    textarea().props.onBlur({ relatedTarget: null })
    await ui.settle()
    assert.equal(card().props['data-state'], 'collapsed')
    textarea().props.onFocus({ relatedTarget: null })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('composer compact: open menus keep card expanded and Escape collapses them', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-compact-menus-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir })
    seedStore(runtime, dir, { repos: ['a/repo'] })
    ui = mountClient(runtime)
    await ui.settle()
    const card = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-card')[0]
    const textarea = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]

    textarea().props.onFocus({ relatedTarget: null })
    await ui.settle()

    // Router model picker open: blur with relatedTarget null must not collapse.
    const routerPill = byText(ui.tree, 'sa-cmp-pill', 'Router').find(n => typeof n.props.onClick === 'function')
    await click(routerPill)
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && String(n.props.className || '').includes('sa-cmp-menu')).length >= 1, true)
    textarea().props.onBlur({ relatedTarget: null })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')

    // Repo picker open: clicking an option keeps menu/card expanded; pointerdown inside does not collapse.
    const repoPill = byText(ui.tree, 'sa-cmp-pill', '自动识别仓库').find(n => typeof n.props.onClick === 'function')
    await click(repoPill)
    await ui.settle()
    const option = findAll(ui.tree, n => n.props && n.props['data-repo'] === 'a/repo')[0]
    assert.ok(option)
    await click(option)
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-repo'] === 'a/repo').length, 1)
    ui.document.dispatch('pointerdown', { target: findAll(ui.tree, n => n.props && n.props['data-repo'] === 'a/repo')[0] })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')

    // Escape on the card closes menus and collapses.
    card().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(card().props['data-state'], 'collapsed')
    assert.equal(findAll(ui.tree, n => n.props && String(n.props.className || '').includes('sa-cmp-menu')).length, 0)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('composer compact: blur, Escape and outside pointer collapse while preserving draft', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-compact-draft-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir })
    ui = mountClient(runtime)
    await ui.settle()
    const card = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-card')[0]
    const textarea = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]
    const draftTag = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-draft-tag')[0]

    // Empty composer: focus expands, blur to outside collapses.
    textarea().props.onFocus({ relatedTarget: null })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    textarea().props.onBlur({ relatedTarget: ui.tree })
    await ui.settle()
    assert.equal(card().props['data-state'], 'collapsed')

    // With draft: blur keeps expanded, Escape collapses without losing draft.
    textarea().props.onFocus({ relatedTarget: null })
    await ui.settle()
    const draft = 'T-13 草稿保留测试'
    textarea().props.onChange({ target: { value: draft, selectionStart: draft.length } })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    textarea().props.onBlur({ relatedTarget: ui.tree })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    card().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(card().props['data-state'], 'collapsed')
    assert.equal(textarea().props.value, draft)
    assert.ok(draftTag())
    assert.equal(textOf(draftTag()), '草稿')

    // Refocus restores full edit with draft intact; re-Escape then outside pointerdown collapses again.
    textarea().props.onFocus({ relatedTarget: null })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    assert.equal(textarea().props.value, draft)
    ui.document.dispatch('pointerdown', { target: textarea() })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    ui.document.dispatch('pointerdown', { target: ui.tree })
    await ui.settle()
    assert.equal(card().props['data-state'], 'collapsed')
    assert.equal(textarea().props.value, draft)
    assert.ok(draftTag())

    // Unmount removes document listeners.
    ui.unmount()
    assert.equal(ui.document.listenerCount('pointerdown'), 0)
    assert.equal(ui.document.listenerCount('focusin'), 0)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('composer compact: skill Escape closes only picker, Enter submits, Shift+Enter does not, drag expands', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-compact-keys-'))
  let ui
  try {
    const host = createFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    runtime.listSkills = async () => ({
      skills: [{ name: 'tdd', description: '测试驱动开发' }],
    })
    ui = mountClient(runtime)
    await ui.settle()
    const card = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-card')[0]
    const textarea = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]

    textarea().props.onChange({ target: { value: '/t', selectionStart: 2 } })
    await ui.settle()
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'skill-picker').length >= 1)
    assert.equal(card().props['data-state'], 'expanded')

    textarea().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'skill-picker').length, 0)
    assert.equal(card().props['data-state'], 'expanded')

    textarea().props.onChange({ target: { value: '换行测试', selectionStart: 4 } })
    await ui.settle()
    let prevented = false
    textarea().props.onKeyDown({ key: 'Enter', shiftKey: true, preventDefault() { prevented = true } })
    await ui.settle()
    assert.equal(prevented, false)
    assert.equal(runtime.store.data.requests.length, 0)
    assert.equal(textarea().props.value, '换行测试')

    textarea().props.onKeyDown({ key: 'Enter', shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(runtime.store.data.requests.length, 1)
    assert.equal(runtime.store.data.requests[0].text, '换行测试')

    // Collapse, then drag-over expands the card.
    card().props.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    assert.equal(card().props['data-state'], 'collapsed')
    card().props.onDragOver({ preventDefault() {}, dataTransfer: { types: ['Files'], files: [{}] } })
    await ui.settle()
    assert.equal(card().props['data-state'], 'expanded')
    assert.ok(card().className.includes('drag-over'))
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('source page keeps GitHub repos out of GitLab tab and GitLab remote search after legacy pollution', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-provider-'))
  let ui
  try {
    const ghRepo = path.join(dir, 'gh-origin-repo')
    const glRepo = path.join(dir, 'gl-origin-repo')
    mkdirSync(ghRepo, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: ghRepo, stdio: 'ignore' })
    execFileSync('git', ['remote', 'add', 'origin', 'git@github.com:fan56/legacy-gh.git'], { cwd: ghRepo, stdio: 'ignore' })
    mkdirSync(glRepo, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: glRepo, stdio: 'ignore' })
    execFileSync('git', ['remote', 'add', 'origin', 'git@gitlab.com:grp/legacy-gl.git'], { cwd: glRepo, stdio: 'ignore' })

    const runtime1 = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, newProjectRoot: dir, defaultWorktreeIsolation: false })
    runtime1.store.data.gitlabRepos.push(
      { repo: 'fan56/legacy-gh', localPath: ghRepo, branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: [] },
      { repo: 'grp/legacy-gl', localPath: glRepo, branch: 'main', enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: [] },
    )
    runtime1.store.save()

    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, newProjectRoot: dir, defaultWorktreeIsolation: false })
    ui = mountClient(runtime)
    await ui.settle()

    const sourceTab = findAll(ui.tree, n => n.props && n.props['data-tab'] === 'source' && typeof n.props.onClick === 'function')[0]
    assert.ok(sourceTab)
    await click(sourceTab)
    await ui.settle()

    // Default GitHub tab only shows the migrated GitHub repo.
    let rows = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-row')
    assert.deepEqual(rows.map(r => r.props['data-repo']), ['fan56/legacy-gh'])
    assert.equal(rows[0].props['data-provider'], 'github')

    // GitLab tab only shows the GitLab repo and count matches.
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-tab-gitlab')[0])
    await ui.settle()
    rows = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-row')
    assert.deepEqual(rows.map(r => r.props['data-repo']), ['grp/legacy-gl'])
    assert.ok(rows.every(r => r.props['data-provider'] === 'gitlab'))
    assert.ok(textOf(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-tab-gitlab')[0]).includes('GitLab（1）'))
    assert.ok(textOf(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-tab-github')[0]).includes('GitHub（1）'))

    // GitLab remote-search dropdown does not surface the GitHub origin fallback.
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'source-repo-manager-toggle')[0])
    await ui.settle()
    const remoteInput = findAll(ui.tree, n => n.type === 'input' && String(n.props?.placeholder || '').includes('搜索或输入 group/repo'))[0]
    assert.ok(remoteInput)
    remoteInput.props.onFocus()
    await ui.settle()
    const pop = findAll(ui.tree, n => n.props && String(n.props.className || '').includes('sa-combo-pop'))[0]
    assert.ok(pop)
    const popText = textOf(pop)
    assert.ok(popText.includes('grp/legacy-gl'))
    assert.equal(popText.includes('legacy-gh'), false)
    assert.equal(popText.includes('fan56/legacy-gh'), false)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

function extractFunctionSource(code, name) {
  const start = code.indexOf(`function ${name}(`)
  assert.ok(start >= 0, `missing function ${name} in lib/client.js`)
  let depth = 0
  let i = code.indexOf('{', start)
  for (; i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}') {
      depth--
      if (depth === 0) break
    }
  }
  assert.ok(depth === 0, `unbalanced braces for ${name}`)
  return code.slice(start, i + 1)
}

function versionCheckButton(tree) {
  return findAll(tree, n => n.props && n.props['data-testid'] === 'version-check-update')[0]
}

test('pickPluginUpdateCandidate mirrors host updateCandidate filtering', () => {
  const code = readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
  const pick = new Function(`${extractFunctionSource(code, 'pickPluginUpdateCandidate')}; return pickPluginUpdateCandidate;`)()
  const list = {
    status: 'listed',
    installed: '0.3.22',
    versions: [
      { version: '0.3.30', prerelease: true, bundle: true },
      { version: '0.3.29', prerelease: false, deprecated: 'bad', bundle: true },
      { version: '0.3.28', prerelease: false, bundle: true, incompatible: { reason: 'dsh' } },
      { version: '0.3.27', prerelease: false, bundle: false },
      { version: '0.3.24', prerelease: false, bundle: true },
      { version: '0.3.23', prerelease: false, bundle: true },
    ],
  }
  assert.equal(pick(list)?.version, '0.3.24')
  assert.equal(pick({ status: 'refused', versions: [] }), undefined)
  assert.equal(pick({ status: 'listed', installed: '0.3.23', versions: [] }), undefined)
  assert.equal(pick(null), undefined)
})

test('version check button sits top-right, stays idle on mount, and jumps to the exact plugin/version', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-version-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, newProjectRoot: dir, defaultWorktreeIsolation: false })
    const calls = { listVersions: [], openBundle: [] }
    const listVersions = async (name, opts) => {
      calls.listVersions.push({ name, opts })
      return {
        ok: true,
        value: {
          status: 'listed',
          installed: '0.3.22',
          versions: [
            { version: '0.3.30', prerelease: true, bundle: true },
            { version: '0.3.29', prerelease: false, deprecated: 'bad', bundle: true },
            { version: '0.3.28', prerelease: false, bundle: true, incompatible: { reason: 'dsh' } },
            { version: '0.3.27', prerelease: false, bundle: false },
            { version: '0.3.24', prerelease: false, bundle: true },
          ],
        },
      }
    }
    ui = mountClient(runtime, {
      services: {
        'remote.pluginManager': { listVersions },
        pluginNavigation: { openBundle: (name) => { calls.openBundle.push(name) } },
      },
    })
    await ui.settle()

    const right = findAll(ui.tree, n => n.props && String(n.props.className || '').includes('sa-topbar-right'))[0]
    assert.ok(right, 'topbar right group expected')
    const buttons = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'version-check-update')
    assert.equal(buttons.length, 1)
    const btn = buttons[0]
    assert.ok(textOf(right).includes('新版本检查和更新'))
    assert.equal(btn.props['data-check-status'], 'idle')
    assert.equal(calls.listVersions.length, 0, 'mount must not auto-check versions')

    await click(btn)
    await ui.settle()
    assert.equal(calls.listVersions.length, 1)
    assert.equal(calls.listVersions[0].name, '@aiwayds/dsh-superagent')
    assert.deepEqual(calls.openBundle, ['@aiwayds/dsh-superagent'])
    const after = versionCheckButton(ui.tree)
    assert.equal(after.props['data-check-status'], 'update-available')
    assert.equal(after.props['data-target-version'], '0.3.24')
    assert.equal(after.props['data-current-version'], '0.3.22')
    assert.ok(textOf(after).includes('v0.3.24'))
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('version check is single-flight and ignores re-entrant clicks', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-version-single-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, newProjectRoot: dir, defaultWorktreeIsolation: false })
    let listCalls = 0
    let resolvePending
    const pending = new Promise((resolve) => { resolvePending = resolve })
    const openBundleCalls = []
    ui = mountClient(runtime, {
      services: {
        'remote.pluginManager': {
          listVersions: () => {
            listCalls++
            return pending
          },
        },
        pluginNavigation: { openBundle: (name) => { openBundleCalls.push(name) } },
      },
    })
    await ui.settle()
    const btn = versionCheckButton(ui.tree)
    await click(btn)
    await click(versionCheckButton(ui.tree))
    await ui.settle()
    assert.equal(listCalls, 1)
    resolvePending({ ok: true, value: { status: 'listed', installed: '0.3.22', versions: [{ version: '0.3.24', prerelease: false, bundle: true }] } })
    await ui.settle()
    assert.deepEqual(openBundleCalls, ['@aiwayds/dsh-superagent'])
    assert.equal(listCalls, 1)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('version check reports up-to-date without navigating when no installable newer version exists', async () => {
  for (const fixture of [
    { installed: '0.3.23', versions: [] },
    { installed: '0.3.23', versions: [{ version: '0.3.30', prerelease: true, bundle: true }, { version: '0.3.29', prerelease: false, deprecated: 'x', bundle: true }, { version: '0.3.28', prerelease: false, bundle: true, incompatible: {} }] },
  ]) {
    const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-version-latest-'))
    let ui
    try {
      const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, newProjectRoot: dir, defaultWorktreeIsolation: false })
      const openBundleCalls = []
      ui = mountClient(runtime, {
        services: {
          'remote.pluginManager': { listVersions: async () => ({ ok: true, value: { status: 'listed', ...fixture } }) },
          pluginNavigation: { openBundle: (name) => { openBundleCalls.push(name) } },
        },
      })
      await ui.settle()
      await click(versionCheckButton(ui.tree))
      await ui.settle()
      assert.deepEqual(openBundleCalls, [])
      const after = versionCheckButton(ui.tree)
      assert.equal(after.props['data-check-status'], 'up-to-date')
      assert.equal(after.props['data-current-version'], fixture.installed)
      assert.ok(textOf(ui.tree).includes('已是最新'))
      assert.ok(textOf(ui.tree).includes('新版本检查和更新'))
    } finally {
      ui?.unmount()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('version check failures never navigate and the button stays usable for retry', async () => {
  for (const mode of ['rpc-error', 'refused', 'missing-service']) {
    const dir = mkdtempSync(path.join(tmpdir(), `sa-ui-version-fail-${mode}-`))
    let ui
    try {
      const runtime = new SuperAgentRuntime(makeFakeCtx(), { stateDir: dir, newProjectRoot: dir, defaultWorktreeIsolation: false })
      const openBundleCalls = []
      let current = () => {
        if (mode === 'rpc-error') return Promise.resolve({ ok: false, error: { message: 'offline' } })
        if (mode === 'refused') return Promise.resolve({ ok: true, value: { status: 'refused', problem: 'not-updatable', reason: 'Git installed' } })
        return Promise.resolve(null)
      }
      const services = {
        pluginNavigation: { openBundle: (name) => { openBundleCalls.push(name) } },
      }
      if (mode !== 'missing-service') services['remote.pluginManager'] = { listVersions: () => current() }
      ui = mountClient(runtime, { services })
      await ui.settle()
      await click(versionCheckButton(ui.tree))
      await ui.settle()
      assert.deepEqual(openBundleCalls, [])
      const failed = versionCheckButton(ui.tree)
      assert.equal(failed.props['data-check-status'], 'error')
      assert.ok(String(failed.props['data-check-error'] || '').length > 0)
      assert.equal(Boolean(failed.props.disabled), false)

      current = async () => ({ ok: true, value: { status: 'listed', installed: '0.3.22', versions: [{ version: '0.3.24', prerelease: false, bundle: true }] } })
      await click(versionCheckButton(ui.tree))
      await ui.settle()
      if (mode === 'missing-service') {
        assert.equal(versionCheckButton(ui.tree).props['data-check-status'], 'error')
      } else {
        assert.equal(versionCheckButton(ui.tree).props['data-check-status'], 'update-available')
        assert.deepEqual(openBundleCalls, ['@aiwayds/dsh-superagent'])
      }
    } finally {
      ui?.unmount()
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test('Ticket panel: opening a Ticket shows its detail and composer submits with that contextTicketId', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-ticket-'))
  let ui
  try {
    const host = createFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    runtime.store.upsertTicket({
      id: 'T-77', title: 'UI Ticket detail', requirement: 'Show ticket details', repos: ['fan56/dsh-superagent'],
      writeAccess: false, kind: 'inquiry', origin: { requestId: 'r77', provider: 'chat' },
      threads: [], ownPrs: [], relatedRefs: [], assignments: [], inputs: [], status: 'open', createdAt: 1, updatedAt: 1,
    })
    ui = mountClient(runtime)
    await ui.settle()

    await click(findAll(ui.tree, n => n.props && n.props['data-tab'] === 'trigger' && typeof n.props.onClick === 'function')[0])
    await ui.settle()
    const row = () => findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-row-T-77')[0]
    assert.ok(row(), 'ticket row rendered')
    assert.equal(row().props['data-selected'], 'false')
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-detail').length, 0)

    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-open-T-77')[0])
    await ui.settle()
    const detail = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-detail')[0]
    assert.ok(detail, 'ticket detail opens on click')
    assert.equal(detail.props['data-ticket-id'], 'T-77')
    const detailText = textOf(detail)
    assert.ok(detailText.includes('阶段'), 'stage shown')
    assert.ok(detailText.includes('只读原因'), 'read-only reason shown')
    assert.ok(detailText.includes('入站输入'), 'inbound inputs shown')
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-detail-reply-T-77').length === 1, 'reply box in detail')

    // Composer opened while a Ticket is selected must carry contextTicketId (plan A attach).
    const ta = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0]
    ta.props.onChange({ target: { value: '继续补充这个 Ticket 的细节', selectionStart: 14 } })
    await ui.settle()
    findAll(ui.tree, n => n.props && n.props['data-testid'] === 'composer-textarea')[0].props.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} })
    await ui.settle()
    const req = runtime.store.data.requests.at(-1)
    assert.equal(req.contextTicketId, 'T-77', 'composer passes the opened Ticket as contextTicketId')
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('T-28 UI: Router error banner, Ticket/Session error boxes, and clickable session jump links', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-t28-'))
  let ui
  try {
    const openedSessions = []
    const host = createFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    runtime.store.data.runtime.routerSessionId = 'router_sess_01'
    runtime.store.data.runtime.routerState = 'error'
    runtime.store.data.runtime.routerErrorCode = 'MODEL_UNAVAILABLE'
    runtime.store.data.runtime.routerError = 'provider returned 503 service unavailable'
    runtime.store.data.runtime.routerErrorAt = Date.now()
    runtime.store.addRequest({
      id: 'req_fail_ui', text: 'failed routing request', mode: 'fast', state: 'failed',
      routingStatus: 'failed', error: 'provider returned 503', errorCode: 'MODEL_UNAVAILABLE',
      errorAt: Date.now(), routerSessionId: 'router_sess_01', createdAt: 1, updatedAt: 1, dispatchIds: [],
    })
    runtime.store.upsertSession({
      id: 'sess_err_28', ticketKey: 'T-28', ticketId: 'T-28', workspaceId: 'ws_1',
      title: 'Worker error task', state: 'failed', orchestratorEnabled: false,
      turns: 0, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: false,
      error: 'does not support reasoning effort "xhigh"', errorCode: 'UNSUPPORTED_REASONING_EFFORT', errorAt: Date.now(),
      createdAt: 1, updatedAt: 2,
    })
    runtime.store.upsertTicket({
      id: 'T-28', title: 'Error visibility ticket', requirement: 'Keep open on error', repos: ['fan56/dsh-superagent'],
      writeAccess: true, origin: { requestId: 'req_fail_ui', provider: 'chat' },
      threads: [], ownPrs: [], relatedRefs: [], assignments: [{ id: 'a1', sessionId: 'sess_err_28', startedAt: 1 }],
      inputs: [], status: 'open',
      lastError: { source: 'worker', code: 'UNSUPPORTED_REASONING_EFFORT', message: 'does not support reasoning effort "xhigh"', at: Date.now(), sessionId: 'sess_err_28', retryable: false },
      createdAt: 1, updatedAt: 2,
    })
    ui = mountClient(runtime, {
      services: {
        uiWorkspace: { openSession: (sid) => { openedSessions.push(sid) } },
      },
    })
    await ui.settle()

    // Overview shows Router error banner and System Problem row.
    const banner = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'router-error-banner')[0]
    assert.ok(banner, 'router error banner rendered on overview')
    assert.ok(textOf(banner).includes('MODEL_UNAVAILABLE'))
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'system-router-error').length === 1, 'system router error row rendered')
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'router-error-open-session')[0])
    assert.equal(openedSessions.at(-1), 'router_sess_01')

    // Ticket detail shows error box and clickable session jump chip.
    await click(findAll(ui.tree, n => n.props && n.props['data-tab'] === 'trigger' && typeof n.props.onClick === 'function')[0])
    await ui.settle()
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-open-T-28')[0])
    await ui.settle()
    const tErrBox = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-error-box')[0]
    assert.ok(tErrBox, 'ticket error box rendered')
    assert.ok(textOf(tErrBox).includes('UNSUPPORTED_REASONING_EFFORT'))
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-error-open-session')[0])
    assert.equal(openedSessions.at(-1), 'sess_err_28')
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-session-jump')[0])
    assert.equal(openedSessions.at(-1), 'sess_err_28')

    // Execution session detail shows session-error-box.
    await click(findAll(ui.tree, n => n.props && n.props['data-tab'] === 'execution' && typeof n.props.onClick === 'function')[0])
    await ui.settle()
    await click(findAll(ui.tree, n => n.props && n.props['data-session-card'] === 'sess_err_28')[0])
    await ui.settle()
    const sErrBox = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'session-error-box')[0]
    assert.ok(sErrBox, 'session error box rendered')
    assert.ok(textOf(sErrBox).includes('UNSUPPORTED_REASONING_EFFORT'))
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Overview warnRepos retry calls github/poll for GitHub and gitlab/poll for GitLab with unique keys', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-warn-poll-'))
  let ui
  try {
    const rpcCalls = []
    const host = createFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    runtime.store.data.githubRepos.push({
      provider: 'github', repo: 'fan56/shared-name', localPath: dir, enabled: true, status: 'warn', statusNote: 'rate limited',
      arrived24h: 0, filtered24h: 0, createdAt: 1, updatedAt: 1,
    })
    runtime.store.data.gitlabRepos.push({
      provider: 'gitlab', repo: 'fan56/shared-name', localPath: dir, enabled: true, status: 'warn', statusNote: '502 bad gateway',
      arrived24h: 0, filtered24h: 0, createdAt: 1, updatedAt: 1,
    })
    ui = mountClient(runtime, {
      onRpc: (endpoint, payload) => {
        rpcCalls.push({ endpoint, payload })
      },
    })
    await ui.settle()

    const ghBtn = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'warn-repo-retry-github-fan56/shared-name')[0]
    const glBtn = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'warn-repo-retry-gitlab-fan56/shared-name')[0]
    assert.ok(ghBtn, 'github warn retry button rendered')
    assert.ok(glBtn, 'gitlab warn retry button rendered')
    await click(ghBtn)
    await ui.settle()
    await click(glBtn)
    await ui.settle()
    assert.ok(rpcCalls.some(c => c.endpoint === 'github/poll' && c.payload?.repo === 'fan56/shared-name'), `expected github/poll, got ${JSON.stringify(rpcCalls)}`)
    assert.ok(rpcCalls.some(c => c.endpoint === 'gitlab/poll' && c.payload?.repo === 'fan56/shared-name'), `expected gitlab/poll, got ${JSON.stringify(rpcCalls)}`)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Option A UI: ticket-enable-execution unlocks read-only Ticket; Settings exec tab edits per-Ticket concurrency and queue caps', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-option-a-'))
  let ui
  try {
    const host = createFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: dir, defaultWorktreeIsolation: false })
    runtime.store.upsertGitHubRepo({
      provider: 'github', repo: 'fan56/repo-ui', localPath: dir, branch: 'main',
      enabled: true, status: 'healthy', arrived24h: 0, filtered24h: 0, aliases: ['repo-ui'],
    })
    runtime.store.upsertTicket({
      id: 'T-88', title: 'Readonly inquiry', requirement: 'Investigate first', repos: ['fan56/repo-ui'],
      writeAccess: false, kindHint: 'inquiry', origin: { requestId: 'r88', provider: 'chat' },
      threads: [], ownPrs: [], relatedRefs: [], assignments: [], inputs: [], status: 'open', createdAt: 1, updatedAt: 1,
    })
    ui = mountClient(runtime)
    await ui.settle()

    await click(findAll(ui.tree, n => n.props && n.props['data-tab'] === 'trigger' && typeof n.props.onClick === 'function')[0])
    await ui.settle()
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-open-T-88')[0])
    await ui.settle()

    const enableBtn = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-enable-execution')[0]
    assert.ok(enableBtn, 'enable execution button visible for read-only Ticket')
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-spawn-form').length, 0)
    await click(enableBtn)
    await ui.settle()
    assert.equal(runtime.store.getTicket('T-88').writeAccess, true)
    assert.equal(runtime.store.getTicket('T-88').kindHint, 'execution')
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-enable-execution').length, 0)
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'ticket-spawn-form').length, 1, 'spawn form visible after unlock')

    // Settings exec tab exposes per-Ticket concurrency & queue inputs
    await click(findAll(ui.tree, n => n.props && n.props['data-tab'] === 'settings' && typeof n.props.onClick === 'function')[0])
    await ui.settle()
    const execPill = findAll(ui.tree, n => n.type === 'button' && textOf(n).includes('执行与沙箱'))[0]
    assert.ok(execPill, 'exec subtab button rendered')
    await click(execPill)
    await ui.settle()
    const maxConcInput = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'setting-max-concurrent-sessions-per-ticket')[0]
    const maxQueueInput = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'setting-max-queued-sessions-per-ticket')[0]
    assert.ok(maxConcInput, 'per-Ticket max concurrent input rendered')
    assert.ok(maxQueueInput, 'per-Ticket max queue input rendered')
    assert.equal(maxConcInput.props.value, 4)
    assert.equal(maxQueueInput.props.value, 100)
    maxConcInput.props.onChange({ target: { value: '6' } })
    maxQueueInput.props.onChange({ target: { value: '120' } })
    await ui.settle()
    const saveBtn = findAll(ui.tree, n => n.type === 'button' && textOf(n).trim() === '保存')[0]
    assert.ok(saveBtn, 'save button rendered')
    await click(saveBtn)
    await ui.settle()
    assert.equal(runtime.getSettings().maxConcurrentSessionsPerTicket, 6)
    assert.equal(runtime.getSettings().maxQueuedSessionsPerTicket, 120)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('report media preview: renders inline image gallery, clickable HTML iframe preview, nested markdown with relative image & back button, backtick paths, and blocks javascript: links', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-ui-media-'))
  const wsDir = path.join(dir, 'project')
  const designDir = path.join(wsDir, 'design')
  const proofDir = path.join(wsDir, '.proof', 't-33-prototype')
  mkdirSync(designDir, { recursive: true })
  mkdirSync(proofDir, { recursive: true })

  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const imgs = ['01-icon-candidates.png', '02-model-popover-above.png', '03-favor-page-light.png', '05-favor-modal-mode.png']
  for (const name of imgs) writeFileSync(path.join(proofDir, name), pngBytes)

  const htmlPath = path.join(designDir, 't-33-prototype.html')
  const htmlContent = '<!doctype html><html><body><h1>Interactive Prototype</h1></body></html>'
  writeFileSync(htmlPath, htmlContent, 'utf8')

  const extraMdPath = path.join(proofDir, 'notes.md')
  writeFileSync(extraMdPath, '# Notes\n\nDetailed notes.\n', 'utf8')

  const reportMdPath = path.join(proofDir, 'report.md')
  writeFileSync(reportMdPath, [
    '# T-33 Report',
    '',
    '![nested shot](./01-icon-candidates.png)',
    '',
    `See [notes.md](${extraMdPath})`,
  ].join('\n'), 'utf8')

  const sessionReportMd = [
    '第一阶段 HTML 原型已做完。',
    `- 可打开的交互原型：[t-33-prototype.html](${htmlPath})`,
    `- 验收报告：[report.md](${reportMdPath})`,
    `- 路径引用：\`${htmlPath}\``,
    '- 安全测试：[xss](javascript:alert(1))',
    '',
    `![6 个图标候选](${path.join(proofDir, imgs[0])})`,
    `![模型弹层](${path.join(proofDir, imgs[1])})`,
    `![独立 Favor 页面](${path.join(proofDir, imgs[2])})`,
    `![独立居中大页面](${path.join(proofDir, imgs[3])})`,
  ].join('\n')

  let ui
  try {
    const host = createFakeRuntimeHost()
    const runtime = new SuperAgentRuntime(host.ctx, { stateDir: path.join(dir, 'state'), defaultWorktreeIsolation: false })
    const openedExternal = []
    runtime.openExternalHandler = async (p) => { openedExternal.push(p) }
    seedStore(runtime, wsDir, {
      sessions: [
        session({
          id: 'sess_t33',
          ticketKey: 'T-33',
          title: 'T-33 HTML Prototype',
          state: 'idle',
          awaitingReview: true,
          lastSummary: sessionReportMd,
        }),
      ],
    })
    ui = mountClient(runtime)
    await ui.settle()

    // Open session detail from Execution tab
    await click(findAll(ui.tree, n => n.props && n.props['data-tab'] === 'execution' && typeof n.props.onClick === 'function')[0])
    await ui.settle()
    const sessCard = findAll(ui.tree, n => n.props && n.props['data-session-card'] === 'sess_t33')[0]
    assert.ok(sessCard, 'session entry found')
    await click(sessCard)
    await ui.settle()
    await ui.settle()

    // 1. All 4 consecutive local PNGs render inside .sa-md-gallery as real <img> tags with data URLs
    const galleries = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'md-image-gallery')
    assert.equal(galleries.length, 1, '4 consecutive images grouped into 1 gallery')
    const imgCards = findAll(galleries[0], n => n.props && n.props['data-testid'] === 'md-image-card')
    assert.equal(imgCards.length, 4, 'all 4 local PNG images loaded and rendered')
    const imgEls = findAll(galleries[0], n => n.type === 'img')
    assert.equal(imgEls.length, 4)
    for (const img of imgEls) {
      assert.ok(String(img.props.src).startsWith('data:image/png;base64,'))
    }

    // 2. javascript:alert(1) renders as plain text, not <a> or <button>
    const badInteractive = findAll(ui.tree, n => (n.type === 'a' || n.type === 'button') && String(n.props?.href || n.props?.['data-file-href'] || '').includes('javascript:'))
    assert.equal(badInteractive.length, 0)
    assert.ok(textOf(ui.tree).includes('[xss](javascript:alert(1))'))

    // 3. Click inline image -> opens Lightbox modal with zoom toggle
    const firstImgBtn = findAll(imgCards[0], n => n.props && n.props['data-testid'] === 'md-image-open')[0]
    await click(firstImgBtn)
    await ui.settle()
    const modal1 = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-modal')[0]
    assert.ok(modal1, 'lightbox modal opened')
    const previewImg = findAll(modal1, n => n.props && n.props['data-testid'] === 'artifact-preview-img')[0]
    assert.ok(previewImg && previewImg.props.src.startsWith('data:image/png;base64,'))
    assert.equal(previewImg.props.className.includes('is-full'), false)
    await click(findAll(modal1, n => n.props && n.props['data-testid'] === 'artifact-preview-zoom-toggle')[0])
    await ui.settle()
    const zoomedImg = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-img')[0]
    assert.equal(zoomedImg.props.className.includes('is-full'), true)
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-close')[0])
    await ui.settle()

    // 4. Click HTML file chip -> iframe srcDoc preview, toggle source, open external
    const htmlChip = findAll(ui.tree, n => n.props && n.props['data-file-href'] === htmlPath && !n.props.className.includes('is-code'))[0]
    assert.ok(htmlChip, 'HTML link renders as clickable file chip')
    await click(htmlChip)
    await ui.settle()
    const htmlModal = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-modal')[0]
    assert.ok(htmlModal)
    const iframe = findAll(htmlModal, n => n.props && n.props['data-testid'] === 'artifact-preview-iframe')[0]
    assert.ok(iframe, 'iframe rendered for HTML preview')
    assert.equal(iframe.props.srcDoc, htmlContent)
    assert.ok(String(iframe.props.sandbox).includes('allow-scripts'))

    // Toggle to source view
    await click(findAll(htmlModal, n => n.props && n.props['data-testid'] === 'artifact-preview-mode-source')[0])
    await ui.settle()
    assert.equal(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-iframe').length, 0)
    assert.ok(textOf(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-modal')[0]).includes('Interactive Prototype'))

    // Open in browser calls openExternalHandler
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-open-external')[0])
    await ui.settle()
    assert.deepEqual(openedExternal, [realpathSync(htmlPath)])
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-close')[0])
    await ui.settle()

    // 5. Click report.md -> renders markdown AND relative image resolves via baseDir + nested link pushes history
    const mdChip = findAll(ui.tree, n => n.props && n.props['data-file-href'] === reportMdPath)[0]
    assert.ok(mdChip, 'report.md renders as clickable file chip')
    await click(mdChip)
    await ui.settle()
    await ui.settle()
    const mdModal = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-modal')[0]
    assert.ok(mdModal)
    const nestedImg = findAll(mdModal, n => n.type === 'img')[0]
    assert.ok(nestedImg && nestedImg.props.src.startsWith('data:image/png;base64,'), 'relative image inside report.md loaded via baseDir')

    // Click nested notes.md link -> verify ← 返回 button appears and restores report.md
    const notesChip = findAll(mdModal, n => n.props && n.props['data-file-href'] === extraMdPath)[0]
    assert.ok(notesChip, 'notes.md chip rendered inside report.md modal')
    await click(notesChip)
    await ui.settle()
    const notesModal = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-modal')[0]
    assert.ok(textOf(notesModal).includes('Detailed notes.'))
    const backBtn = findAll(notesModal, n => n.props && n.props['data-testid'] === 'artifact-preview-back')[0]
    assert.ok(backBtn, 'back button visible after nested navigation')
    await click(backBtn)
    await ui.settle()
    assert.ok(textOf(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-modal')[0]).includes('T-33 Report'))
    await click(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-close')[0])
    await ui.settle()

    // 6. Click backticked inline code file path -> opens preview modal
    const codePathChip = findAll(ui.tree, n => n.props && n.props['data-file-href'] === htmlPath && n.props.className.includes('is-code'))[0]
    assert.ok(codePathChip, 'backticked file path renders as clickable chip')
    await click(codePathChip)
    await ui.settle()
    assert.ok(findAll(ui.tree, n => n.props && n.props['data-testid'] === 'artifact-preview-iframe')[0])
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})
