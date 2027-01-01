import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { SuperAgentRuntime, dispatchRpc } from '../lib/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SOURCE = () => readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')

function createStorage() {
  const map = new Map()
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)) },
    removeItem: (key) => { map.delete(key) },
  }
}

function makeFakeHost() {
  const ensureAgent = (id) => ({ id, steer: async () => {}, followup: async () => {} })
  const services = {
    sessionController: {
      create: async () => ({ sessionId: 'sess_new' }),
      rename: async () => ({}),
      selectModel: async () => ({}),
      resolveAgent: async (id) => ({ agent: ensureAgent(String(id)) }),
      cancel: () => {},
      prompt: async () => ({ accepted: true }),
    },
    workspaceRegistry: { create: async (cwd, name) => ({ id: `hostws_${name}`, title: name, cwd }) },
  }
  return {
    ctx: {
      get: (name) => services[name],
      on: () => () => {},
      logger: { info: () => {}, warn: () => {} },
    },
  }
}

function seedStore(runtime, dir) {
  runtime.store.upsertWorkspace({
    id: 'ws_a', name: 'alpha', cwd: dir, description: '', tags: [],
    defaultOrchestrator: true, maxConcurrency: 6, createdAt: 1, updatedAt: 1,
  })
  const trackDir = path.join(dir, 'tracks', 'TRK-Q')
  runtime.store.upsertTrack({
    id: 'TRK-Q', title: 'Issue ask UI', requirement: 'test', mode: 'single',
    trackDir, trackFile: path.join(trackDir, 'TRACK.md'), repos: [], sessionIds: ['sess_a', 'sess_b'], issues: [],
    primarySessionId: 'sess_a', state: 'active', createdAt: 1, updatedAt: 1,
  })
  runtime.store.upsertSession({
    id: 'sess_a', ticketKey: 'T-201', workspaceId: 'ws_a', trackId: 'TRK-Q', title: 'Worker A', state: 'running',
    orchestratorEnabled: true, turns: 1, inputTokens: 10, outputTokens: 5, pendingQuestionCount: 0,
    holdsSlot: true, createdAt: 1, updatedAt: 1,
  })
  runtime.store.upsertSession({
    id: 'sess_b', ticketKey: 'T-202', workspaceId: 'ws_a', trackId: 'TRK-Q', title: 'Worker B', state: 'running',
    orchestratorEnabled: true, turns: 1, inputTokens: 10, outputTokens: 5, pendingQuestionCount: 0,
    holdsSlot: true, createdAt: 1, updatedAt: 1,
  })
}

function mountClient(runtime) {
  const storage = createStorage()
  const state = { instances: new Map(), dirty: false, effectQueue: [], currentInst: null, rootFactory: null, tree: null, pendingFetch: 0 }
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
      if (!Object.is(next, inst.hooks[i])) { inst.hooks[i] = next; state.dirty = true }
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
        if (slot.cleanup) { try { slot.cleanup() } catch { /* ignore */ } }
        const ret = fn()
        slot.cleanup = typeof ret === 'function' ? ret : undefined
      })
    }
  }
  const react = { createElement: h, useState, useEffect, useCallback, useRef }
  const fakeDomNode = (type, props) => {
    const node = {
      type, props, tagName: String(type).toUpperCase(),
      className: typeof props.className === 'string' ? props.className : '',
      children: [], offsetHeight: 40, clientWidth: 1100,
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
      try { out = el.type({ ...el.props, children: el.props.children }) } finally { state.currentInst = prev }
      return renderNode(out, `${p}.r`)
    }
    const node = fakeDomNode(el.type, el.props)
    if (el.props.ref && typeof el.props.ref === 'object') el.props.ref.current = node
    const kids = el.props.children
    const list = Array.isArray(kids) ? kids : (kids === undefined ? [] : [kids])
    let idx = 0
    for (const child of list) {
      const childKey = (child && typeof child === 'object' && child.props && child.props.key !== undefined) ? `k${child.props.key}` : `i${idx}`
      idx++
      const rendered = renderNode(child, `${p}.${childKey}`)
      if (Array.isArray(rendered)) { for (const r of rendered) if (r !== null) node.children.push(r) }
      else if (rendered !== null) node.children.push(rendered)
    }
    for (const child of node.children) if (child && typeof child === 'object') child.parent = node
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
        if (hook && typeof hook.cleanup === 'function') { try { hook.cleanup() } catch { /* ignore */ } }
      }
    }
  }
  const fakeDocument = {
    activeElement: null,
    getElementById: () => null,
    createElement: () => ({ textContent: '', style: {} }),
    head: { appendChild() {} },
    addEventListener() {}, removeEventListener() {},
  }
  const sandbox = {
    console, globalThis: null, window: null, setTimeout, clearTimeout,
    setInterval: () => 0, clearInterval: () => {},
    localStorage: storage, document: fakeDocument, performance,
    ResizeObserver: class { constructor(cb) { this.cb = cb } observe() { this.cb([{ contentRect: { width: 1100 } }]) } disconnect() {} },
    __ModuleLoader__: { load(entry) { sandbox.__entry = entry } },
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  vm.runInNewContext(CLIENT_SOURCE(), sandbox, { filename: 'lib/client.js' })
  const mod = sandbox.__entry.factory((spec) => {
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
        const value = await dispatchRpc(runtime, endpointOf(url), env.payload)
        return { json: async () => ({ type: 'server-response', rpcId: env.rpcId, result: { ok: true, value } }) }
      } catch (err) {
        return {
          json: async () => ({
            type: 'server-response', rpcId: env.rpcId,
            result: { ok: false, error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) } },
          }),
        }
      } finally { state.pendingFetch-- }
    },
  }
  mod.apply({
    get: () => undefined,
    connection,
    slots: { inject: (_name, fn) => fn(), register(opts, component) { slots.push({ opts, component }); return () => {} } },
  })
  const main = slots.find(s => s.opts.name === 'main')
  assert.ok(main)
  state.rootFactory = () => main.component()
  renderTree()
  return { get tree() { return state.tree }, settle, unmount, renderTree }
}

function walk(node, visit) {
  if (node === null || node === undefined) return
  if (Array.isArray(node)) { for (const c of node) walk(c, visit); return }
  if (typeof node !== 'object') return
  visit(node)
  for (const child of node.children ?? []) walk(child, visit)
}
function findAll(tree, pred) {
  const out = []
  walk(tree, (n) => { if (pred(n)) out.push(n) })
  return out
}
function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}
function click(node) {
  assert.ok(node && node.props && typeof node.props.onClick === 'function', 'clickable node expected')
  return node.props.onClick({ stopPropagation() {}, preventDefault() {}, currentTarget: node, target: node })
}

async function openQuestionDetail(runtime, dir, seed) {
  const home = path.join(dir, 'home')
  runtime.store.upsertWorkspace({ id: 'ws_home', name: 'qingguee', cwd: home, description: '', tags: [], defaultOrchestrator: true, maxConcurrency: 4, createdAt: 1, updatedAt: 1 })
  seedStore(runtime, dir)
  const ui = mountClient(runtime)
  await ui.settle()
  const needsList = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
  assert.ok(needsList, 'needs list rendered')
  const card = findAll(needsList, n => n.className && String(n.className).includes('sa-task-card'))[0]
  assert.ok(card, 'attention card for the open question')
  await click(card)
  await ui.settle()
  return ui
}

test('issue question card CSS/DOM follows native vertical options, textarea and footer contract', async () => {
  const code = CLIENT_SOURCE()
  const optsIdx = code.indexOf('.sa-q-options')
  assert.ok(optsIdx > 0)
  const optsBlock = code.slice(optsIdx, optsIdx + 160)
  assert.ok(optsBlock.includes('flex-direction: column'), optsBlock)
  assert.ok(code.includes('.sa-q-option-selected'))
  assert.ok(code.includes('.sa-q-indicator.multi'))
  assert.ok(code.includes('.sa-q-footer'))
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-q-ui-css-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeHost().ctx, { stateDir: dir, maxConcurrency: 4, decisionEnabled: false })
    runtime.store.upsertWorkspace({ id: 'ws_home', name: 'qingguee', cwd: path.join(dir, 'home'), description: '', tags: [], defaultOrchestrator: true, maxConcurrency: 4, createdAt: 1, updatedAt: 1 })
    seedStore(runtime, dir)
    const pending = runtime.questions.enqueueAndWait({
      agent: { id: 'sess_a' }, callId: 'call_css',
      questions: [{ id: 'pick', header: '范围', question: '选择一项？', detail: '详情说明', options: [{ label: '甲', description: '说明甲' }, { label: '乙' }], multiSelect: true }],
    })
    pending.catch(() => {})
    await new Promise(r => setImmediate(r))
    ui = mountClient(runtime)
    await ui.settle()
    const needsList = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    await click(findAll(needsList, n => n.className && String(n.className).includes('sa-task-card'))[0])
    await ui.settle()
    const card = findAll(ui.tree, n => n.props && n.props['data-question-id'] && n.className === 'sa-issue-question-card')[0]
    assert.ok(card, 'question card rendered')
    const questionEl = findAll(card, n => n.className === 'sa-q-question')[0]
    assert.ok(questionEl && textOf(questionEl).includes('选择一项？'))
    const detailEl = findAll(card, n => n.className === 'sa-q-detail')[0]
    assert.ok(detailEl && textOf(detailEl).includes('详情说明'))
    const optionsEl = findAll(card, n => n.className === 'sa-q-options')[0]
    assert.ok(optionsEl)
    const optionButtons = findAll(optionsEl, n => n.props && typeof n.props['data-option'] === 'string')
    assert.equal(optionButtons.length, 2)
    for (const b of optionButtons) {
      assert.equal(b.props.role, 'checkbox')
      assert.equal(b.props['aria-checked'], 'false')
      assert.ok(String(b.className).includes('sa-q-option'))
      assert.ok(!String(b.className).includes('sa-btn-primary'), 'options are not solid primary pill buttons')
    }
    const desc = findAll(card, n => n.className === 'sa-q-option-desc')[0]
    assert.ok(desc && textOf(desc).includes('说明甲'))
    const textarea = findAll(card, n => n.props && n.props['data-question-custom'] === 'pick')[0]
    assert.ok(textarea)
    assert.equal(textarea.type, 'textarea')
    assert.ok(String(textarea.props.className).includes('sa-q-custom-input'))
    const skip = findAll(card, n => n.props && n.props['data-action'] === 'skip-question-item')[0]
    assert.ok(skip, 'skip button shown for non-hard-gate question')
    const submit = findAll(card, n => n.props && n.props['data-action'] === 'submit-question')[0]
    assert.ok(submit)
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('multi-select keeps selected labels with custom text and toggles individual options', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-q-ui-multi-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeHost().ctx, { stateDir: dir, maxConcurrency: 4, decisionEnabled: false })
    runtime.store.upsertWorkspace({ id: 'ws_home', name: 'qingguee', cwd: path.join(dir, 'home'), description: '', tags: [], defaultOrchestrator: true, maxConcurrency: 4, createdAt: 1, updatedAt: 1 })
    seedStore(runtime, dir)
    const askPromise = runtime.questions.enqueueAndWait({
      agent: { id: 'sess_a' }, callId: 'call_multi',
      questions: [{ id: 'multi', header: '模块', question: '包含哪些模块？', options: [{ label: 'A' }, { label: 'B' }, { label: 'C' }], multiSelect: true }],
    })
    await new Promise(r => setImmediate(r))
    ui = mountClient(runtime)
    await ui.settle()
    const needsList = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    await click(findAll(needsList, n => n.className && String(n.className).includes('sa-task-card'))[0])
    await ui.settle()

    let card = findAll(ui.tree, n => n.props && n.props['data-question-id'] && n.className === 'sa-issue-question-card')[0]
    await click(findAll(card, n => n.props && n.props['data-option'] === 'A')[0])
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    await click(findAll(card, n => n.props && n.props['data-option'] === 'B')[0])
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    const custom = findAll(card, n => n.props && n.props['data-question-custom'] === 'multi')[0]
    custom.props.onChange({ target: { value: '同时加测试' } })
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    assert.equal(findAll(card, n => n.props['data-option'] === 'A')[0].props['aria-checked'], 'true')
    assert.equal(findAll(card, n => n.props['data-option'] === 'B')[0].props['aria-checked'], 'true')
    assert.equal(findAll(card, n => n.props['data-option'] === 'C')[0].props['aria-checked'], 'false')
    // Typing custom text keeps multi-select labels.
    assert.equal(findAll(card, n => n.props && n.props['data-question-custom'] === 'multi')[0].props.value, '同时加测试')
    // Toggle A off; B stays selected and custom stays.
    await click(findAll(card, n => n.props['data-option'] === 'A')[0])
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    assert.equal(findAll(card, n => n.props['data-option'] === 'A')[0].props['aria-checked'], 'false')
    assert.equal(findAll(card, n => n.props['data-option'] === 'B')[0].props['aria-checked'], 'true')
    await click(findAll(card, n => n.props && n.props['data-action'] === 'submit-question')[0])
    await ui.settle()
    const answer = await askPromise
    assert.deepEqual(answer.answers, [{ id: 'multi', selected: ['B'], custom: '同时加测试' }])
    assert.equal(runtime.store.getSession('sess_a').state, 'running')
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('skip records an empty answer, advances, and incomplete submit is blocked without calling RPC', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-q-ui-skip-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeHost().ctx, { stateDir: dir, maxConcurrency: 4, decisionEnabled: false })
    runtime.store.upsertWorkspace({ id: 'ws_home', name: 'qingguee', cwd: path.join(dir, 'home'), description: '', tags: [], defaultOrchestrator: true, maxConcurrency: 4, createdAt: 1, updatedAt: 1 })
    seedStore(runtime, dir)
    const askPromise = runtime.questions.enqueueAndWait({
      agent: { id: 'sess_a' }, callId: 'call_skip',
      questions: [
        { id: 'q1', header: '范围', question: '要包含哪些模块？', options: [{ label: '前端' }, { label: '后端' }] },
        { id: 'q2', question: '还有补充要求吗？' },
      ],
    })
    await new Promise(r => setImmediate(r))
    ui = mountClient(runtime)
    await ui.settle()
    const needsList = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    await click(findAll(needsList, n => n.className && String(n.className).includes('sa-task-card'))[0])
    await ui.settle()

    // Submitting with an unanswered item does not call question/answer and stays on the first missing item.
    let card = findAll(ui.tree, n => n.props && n.props['data-question-id'] && n.className === 'sa-issue-question-card')[0]
    await click(findAll(card, n => n.props && n.props['data-action'] === 'submit-question')[0])
    await ui.settle()
    assert.equal(runtime.store.data.questions[0].state, 'pending_human')
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    assert.ok(findAll(card, n => n.props && n.props['data-question-item'] === 'q1').length === 1)

    // Next without answering is blocked too.
    assert.equal(findAll(card, n => n.props && n.props['data-action'] === 'next-question-item').length, 1)
    await click(findAll(card, n => n.props && n.props['data-action'] === 'next-question-item')[0])
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    assert.ok(findAll(card, n => n.props && n.props['data-question-item'] === 'q1').length === 1)

    // Skip advances to q2.
    await click(findAll(card, n => n.props && n.props['data-action'] === 'skip-question-item')[0])
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    assert.ok(findAll(card, n => n.props && n.props['data-question-item'] === 'q2').length === 1)
    assert.ok(textOf(card).includes('2 / 2'))
    // Back to q1 shows the skipped marker.
    await click(findAll(card, n => n.props && n.props['data-action'] === 'prev-question-item')[0])
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    assert.ok(findAll(card, n => n.className === 'sa-q-skipped').length === 1)
    assert.ok(textOf(card).includes('已跳过'))
    await click(findAll(card, n => n.props && n.props['data-action'] === 'next-question-item')[0])
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    const custom = findAll(card, n => n.props && n.props['data-question-custom'] === 'q2')[0]
    custom.props.onChange({ target: { value: '补充答复' } })
    await ui.settle()
    card = findAll(ui.tree, n => n.props && n.props['data-question-id'])[0]
    await click(findAll(card, n => n.props && n.props['data-action'] === 'submit-question')[0])
    await ui.settle()
    const answer = await askPromise
    assert.deepEqual(answer.answers, [
      { id: 'q1', selected: [] },
      { id: 'q2', selected: [], custom: '补充答复' },
    ])
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hard-human-gate question hides the skip button and concurrent questions keep independent drafts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-q-ui-gate-'))
  let ui
  try {
    const runtime = new SuperAgentRuntime(makeFakeHost().ctx, { stateDir: dir, maxConcurrency: 4, decisionEnabled: false })
    runtime.store.upsertWorkspace({ id: 'ws_home', name: 'qingguee', cwd: path.join(dir, 'home'), description: '', tags: [], defaultOrchestrator: true, maxConcurrency: 4, createdAt: 1, updatedAt: 1 })
    seedStore(runtime, dir)
    const gateAsk = runtime.questions.enqueueAndWait({
      agent: { id: 'sess_a' }, callId: 'call_gate',
      questions: [{ id: 'gate', header: '审批', question: '是否允许部署到生产环境？', options: [{ label: '允许' }, { label: '拒绝' }] }],
    })
    const otherAsk = runtime.questions.enqueueAndWait({
      agent: { id: 'sess_b' }, callId: 'call_other',
      questions: [{ id: 'other', header: '其他', question: '选择交付方式？', options: [{ label: '自动' }, { label: '手动' }] }],
    })
    gateAsk.catch(() => {})
    otherAsk.catch(() => {})
    await new Promise(r => setImmediate(r))
    assert.equal(runtime.store.data.questions.find(x => x.callId === 'call_gate').hardHumanGate, true)

    ui = mountClient(runtime)
    await ui.settle()
    const needsList = findAll(ui.tree, n => n.props && n.props['data-testid'] === 'needs-list')[0]
    await click(findAll(needsList, n => n.className && String(n.className).includes('sa-task-card'))[0])
    await ui.settle()
    const cards = findAll(ui.tree, n => n.props && n.props['data-question-id'] && n.className === 'sa-issue-question-card')
    assert.equal(cards.length, 2, 'both concurrent questions render as distinct cards')
    const gateCard = cards.find(c => c.props['data-question-id'] === runtime.store.data.questions.find(x => x.callId === 'call_gate').id)
    const otherCard = cards.find(c => c.props['data-question-id'] === runtime.store.data.questions.find(x => x.callId === 'call_other').id)
    assert.ok(gateCard && otherCard)
    assert.equal(findAll(gateCard, n => n.props && n.props['data-action'] === 'skip-question-item').length, 0)
    assert.equal(findAll(otherCard, n => n.props && n.props['data-action'] === 'skip-question-item').length, 1)

    // Answering one card does not leak draft into the other card.
    const otherCustom = findAll(otherCard, n => n.props && n.props['data-question-custom'] === 'other')[0]
    otherCustom.props.onChange({ target: { value: '手动答复' } })
    await ui.settle()
    const cardsAfter = findAll(ui.tree, n => n.props && n.props['data-question-id'] && n.className === 'sa-issue-question-card')
    const gateCardAfter = cardsAfter.find(c => c.props['data-question-id'] === gateCard.props['data-question-id'])
    const gateCustom = findAll(gateCardAfter, n => n.props && n.props['data-question-custom'] === 'gate')[0]
    assert.equal(gateCustom.props.value, '')
    // Submit the gate card via option.
    await click(findAll(gateCardAfter, n => n.props && n.props['data-option'] === '允许')[0])
    await ui.settle()
    const cardsFinal = findAll(ui.tree, n => n.props && n.props['data-question-id'] && n.className === 'sa-issue-question-card')
    const gateCardFinal = cardsFinal.find(c => c.props['data-question-id'] === gateCard.props['data-question-id'])
    await click(findAll(gateCardFinal, n => n.props && n.props['data-action'] === 'submit-question')[0])
    await ui.settle()
    const gateAnswer = await gateAsk
    assert.deepEqual(gateAnswer.answers, [{ id: 'gate', selected: ['允许'] }])
    assert.equal(runtime.store.data.questions.find(x => x.callId === 'call_other').state, 'pending_human')
  } finally {
    ui?.unmount()
    rmSync(dir, { recursive: true, force: true })
  }
})
