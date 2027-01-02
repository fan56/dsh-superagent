import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import {
  MAX_SUBAGENTS_PER_SESSION,
  SubagentTracker,
  SuperAgentRuntime,
  dispatchRpc,
  mapSubagentStopReason,
  sortSubagentSnapshots,
} from '../lib/index.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT_SOURCE = () => readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')

function createFakeHost() {
  const listeners = new Map()
  const services = {}
  const emit = (event, ...args) => {
    for (const fn of listeners.get(event) ?? []) fn(...args)
  }
  const ctx = {
    get: (name) => services[name],
    on: (event, fn) => {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event) ?? []
        const idx = list.indexOf(fn)
        if (idx >= 0) list.splice(idx, 1)
      }
    },
    logger: { info: () => {}, warn: () => {} },
  }
  return { ctx, services, emit }
}

function mountClient(runtime, options = {}) {
  const openedSessions = []
  const instances = new Map()
  const state = { dirty: false, effectQueue: [], currentInst: null, rootFactory: null, tree: null, pendingFetch: 0 }
  const h = (type, props, ...children) => {
    const flat = children.flat(Infinity).filter(c => c !== undefined && c !== null && c !== false)
    return { type, props: { ...(props || {}), children: flat.length <= 1 ? flat[0] : flat } }
  }
  const depsEqual = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => Object.is(v, b[i]))
  const getInst = (p, type) => {
    let inst = instances.get(p)
    if (!inst || inst.type !== type) { inst = { path: p, type, hooks: [], hookIndex: 0 }; instances.set(p, inst) }
    inst.hookIndex = 0
    return inst
  }
  const useState = (init) => {
    const inst = state.currentInst; const i = inst.hookIndex++
    if (!(i in inst.hooks)) inst.hooks[i] = typeof init === 'function' ? init() : init
    return [inst.hooks[i], (v) => {
      const next = typeof v === 'function' ? v(inst.hooks[i]) : v
      if (!Object.is(next, inst.hooks[i])) { inst.hooks[i] = next; state.dirty = true }
    }]
  }
  const useRef = (init) => { const inst = state.currentInst; const i = inst.hookIndex++; if (!(i in inst.hooks)) inst.hooks[i] = { current: init }; return inst.hooks[i] }
  const useCallback = (fn, deps) => { const inst = state.currentInst; const i = inst.hookIndex++; const prev = inst.hooks[i]; if (prev && depsEqual(prev.deps, deps)) return prev.fn; inst.hooks[i] = { fn, deps }; return fn }
  const useEffect = (fn, deps) => {
    const inst = state.currentInst; const i = inst.hookIndex++; const prev = inst.hooks[i]
    if (!prev || !deps || !depsEqual(prev.deps, deps)) {
      inst.hooks[i] = { deps, cleanup: prev?.cleanup }
      state.effectQueue.push(() => { if (inst.hooks[i].cleanup) try { inst.hooks[i].cleanup() } catch {} const r = fn(); inst.hooks[i].cleanup = typeof r === 'function' ? r : undefined })
    }
  }
  const renderNode = (el, p) => {
    if (el === null || el === undefined || typeof el === 'boolean') return null
    if (typeof el === 'string' || typeof el === 'number') return String(el)
    if (Array.isArray(el)) return el.map((c, i) => renderNode(c, `${p}.${i}`)).filter(c => c !== null)
    if (typeof el.type === 'function') {
      const inst = getInst(p, el.type); const prev = state.currentInst; state.currentInst = inst
      let out; try { out = el.type({ ...el.props, children: el.props.children }) } finally { state.currentInst = prev }
      return renderNode(out, `${p}.r`)
    }
    const ch = el.props?.children
    return { type: el.type, props: el.props || {}, children: Array.isArray(ch) ? ch.map((c, i) => renderNode(c, `${p}.${i}`)).filter(c => c !== null) : (ch != null ? [renderNode(ch, `${p}.0`)].filter(c => c !== null) : []) }
  }
  const renderTree = () => {
    for (let k = 0; k < 8; k++) { state.dirty = false; state.tree = renderNode(state.rootFactory(), 'root'); const q = state.effectQueue.splice(0); for (const fn of q) fn(); if (!state.dirty) break }
    return state.tree
  }
  const settle = async () => {
    const deadline = Date.now() + 4000
    for (let i = 0; i < 200; i++) {
      if (state.dirty) renderTree()
      await Promise.resolve()
      await new Promise(r => setTimeout(r, 5))
      if (state.pendingFetch === 0 && !state.dirty && i >= 2) break
      if (Date.now() > deadline) break
    }
    if (state.dirty) renderTree()
    return state.tree
  }
  const uiWorkspace = { openSession: (sid) => { openedSessions.push(String(sid)) } }
  const doc = { getElementById: () => null, createElement: () => ({ id: '', textContent: '', style: {} }), head: { appendChild: () => {} }, addEventListener: () => {}, removeEventListener: () => {}, querySelector: () => null }
  const sandbox = {
    __ModuleLoader__: { load(entry) { sandbox.__entry = entry } },
    globalThis: null, window: null, document: doc, performance,
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    setInterval: () => 0, clearInterval: () => {}, setTimeout, clearTimeout,
    URL, console, Date, Math, JSON, Map, Set, Object, Array, Number, String, Boolean, Promise, RegExp, Error,
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  vm.runInNewContext(CLIENT_SOURCE(), sandbox, { filename: 'lib/client.js' })
  const mod = sandbox.__entry.factory((dep) => dep === 'react' ? { createElement: h, useState, useEffect, useCallback, useRef } : {})
  const slots = []
  const connection = {
    fetch: async (url, init) => {
      const env = JSON.parse(init.body)
      state.pendingFetch++
      try {
        const prefix = '/api/superagent/'
        const idx = String(url).indexOf(prefix)
        const ep = idx >= 0 ? String(url).slice(idx + prefix.length) : String(url)
        const value = await dispatchRpc(runtime, ep, env.payload)
        return { json: async () => ({ type: 'server-response', rpcId: env.rpcId, result: { ok: true, value } }) }
      } catch (err) {
        return { json: async () => ({ type: 'server-response', rpcId: env.rpcId, result: { ok: false, error: { code: 'INTERNAL_ERROR', message: String(err) } } }) }
      } finally { state.pendingFetch-- }
    },
  }
  mod.apply({
    get: (n) => n === 'uiWorkspace' ? uiWorkspace : undefined,
    connection,
    slots: { inject: (_name, fn) => fn(), register(opts, component) { slots.push({ opts, component }); return () => {} } },
  })
  const main = slots.find(s => s.opts.name === 'main')
  assert.ok(main)
  state.rootFactory = () => main.component()
  renderTree()
  return { get tree() { return state.tree }, renderTree, settle, openedSessions }
}

const findAll = (node, pred, out = []) => {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) { for (const x of node) findAll(x, pred, out); return out }
  if (pred(node)) out.push(node)
  for (const c of node.children ?? []) findAll(c, pred, out)
  return out
}

test('SubagentTracker lifecycle, stopReason mapping, nested ancestry, sort, cap, and hydrate', () => {
  const tracker = new SubagentTracker()
  const has = (id) => id === 'sess_lead'
  assert.equal(mapSubagentStopReason('stop'), 'done')
  assert.equal(mapSubagentStopReason('aborted'), 'aborted')
  assert.equal(mapSubagentStopReason('error'), 'error')
  assert.equal(mapSubagentStopReason('max-tokens'), 'error')

  tracker.onStart({ id: 'sub_1', parentSessionId: 'sess_lead', provider: 'spawn', local: true, runId: 'r1' }, { name: 'researcher', label: 'scan files', mode: 'one-shot' }, has, 100)
  tracker.onChildEvent('sub_1', { type: 'tool/call', data: { name: 'ask_user' } }, 120)
  assert.equal(tracker.listForSession('sess_lead')[0].state, 'ask')
  tracker.onChildEvent('sub_1', { type: 'tool/result', data: {} }, 130)
  assert.equal(tracker.listForSession('sess_lead')[0].state, 'running')
  tracker.onChildEvent('sub_1', { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Found 3 hits' }] } } }, 140)
  // Nested subagent under sub_1 resolves back to sess_lead
  tracker.onStart({ id: 'sub_nested', parentSessionId: 'sub_1', provider: 'codex', local: false }, { name: 'reviewer', mode: 'external' }, has, 150)
  assert.equal(tracker.resolveRootSession('sub_nested', has), 'sess_lead')
  const ended = tracker.onEnd({ id: 'sub_1', parentSessionId: 'sess_lead', provider: 'spawn', stopReason: 'stop', lastAssistantMessage: [{ type: 'text', text: 'All done' }] }, has, 200)
  assert.equal(ended?.state, 'done')
  assert.equal(ended?.summary, 'All done')
  // Subagents are ephemeral intermediate state: removed immediately once ended.
  const list = tracker.listForSession('sess_lead')
  assert.equal(list.length, 1)
  assert.equal(list[0].id, 'sub_nested')

  // Priority sort & MAX_SUBAGENTS_PER_SESSION cap (active subagents only)
  for (let i = 0; i < 25; i++) {
    tracker.onStart({ id: `cap_${i}`, parentSessionId: 'sess_lead', provider: 'spawn' }, { name: `a-${i}` }, has, 300 + i)
  }
  assert.equal(tracker.listForSession('sess_lead').length, MAX_SUBAGENTS_PER_SESSION)
  // Ending a few removes them right away.
  for (let i = 0; i < 10; i++) {
    tracker.onEnd({ id: `cap_${i}`, parentSessionId: 'sess_lead', stopReason: 'stop' }, has, 400 + i)
  }
  assert.equal(tracker.listForSession('sess_lead').some(x => x.id === 'cap_0'), false)
  assert.equal(sortSubagentSnapshots([{ id: 'd', state: 'done', updatedAt: 9 }, { id: 'e', state: 'error', updatedAt: 1 }].map(x => ({ parentSessionId: 'p', provider: 's', mode: 'one-shot', local: true, startedAt: 0, ...x })))[0].id, 'e')

  // Hydrate includes live entries only, ignores ended entries, and prunes entries no longer live.
  tracker.onStart({ id: 'h_prune', parentSessionId: 'sess_hyd', provider: 'spawn' }, { name: 'prune-me' }, (id) => id === 'sess_hyd', 40)
  tracker.hydrateFromCatalog('sess_hyd', [
    { id: 'h_live', name: 'live-one', label: 'working', mode: 'continuable', createdAt: 50 },
    { id: 'h_ended', name: 'ended-one', label: 'done', mode: 'one-shot', createdAt: 60 },
    { id: 'h_prune', name: 'prune-me', label: 'stale', mode: 'one-shot', createdAt: 40 },
  ], {
    isLive: (id) => id === 'h_live',
    timingOf: (id) => id === 'h_ended' ? { lastTurnCompleted: true, lastTurnEndedAt: 90 } : undefined,
    now: 100,
  })
  const hyd = tracker.listForSession('sess_hyd')
  assert.deepEqual(hyd.map(x => x.id), ['h_live'])
  assert.equal(hyd[0].state, 'running')
})

test('SuperAgentRuntime tracks subagent lifecycle in snapshot without persisting to store.json', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sa-subagent-rt-'))
  const host = createFakeHost()
  try {
    const rt = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    rt.start()
    rt.store.upsertWorkspace({ id: 'ws_1', name: 'repo', cwd: dir, description: '', tags: [], defaultOrchestrator: true, maxConcurrency: 4, createdAt: 1, updatedAt: 1 })
    rt.store.upsertSession({
      id: 'sess_parent', ticketKey: 'T-10', ticketId: 'T-10', ticketRole: 'lead',
      workspaceId: 'ws_1', title: 'Lead', state: 'running', orchestratorEnabled: true,
      turns: 1, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 1,
    })
    host.emit('subagent/start', { id: 'sub_rt_1', parentSessionId: 'sess_parent', provider: 'spawn', runId: 'run_1', local: true })
    host.emit('session/event', { id: 'sub_rt_1' }, { type: 'tool/call', data: { name: 'grep_search' } })
    let snap = rt.snapshot()
    const s1 = snap.sessions.find(s => s.id === 'sess_parent')
    assert.equal(s1?.subagents?.length, 1)
    assert.equal(s1.subagents[0].currentTool, 'grep_search')
    assert.equal(s1.subagents[0].toolCalls, 1)

    host.emit('subagent/end', { id: 'sub_rt_1', parentSessionId: 'sess_parent', provider: 'spawn', stopReason: 'stop', local: true, lastAssistantMessage: [{ type: 'text', text: 'Done!' }] })
    snap = rt.snapshot()
    assert.equal(snap.sessions.find(s => s.id === 'sess_parent')?.subagents, undefined)

    // Ensure transient subagents are never written to disk state.json
    rt.store.save()
    const raw = readFileSync(path.join(dir, 'state.json'), 'utf8')
    assert.equal(raw.includes('sub_rt_1'), false)
    rt.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('client orbit Scheme A markers, Ticket-first grouping, and 3-tier subagent roster', async () => {
  const src = CLIENT_SOURCE()
  assert.ok(src.includes('ORBIT_SUB_MOON_R'))
  assert.ok(src.includes('data-sub'))
  assert.ok(src.includes('sa-sub-children'))

  const dir = mkdtempSync(path.join(tmpdir(), 'sa-subagent-ui-'))
  const host = createFakeHost()
  try {
    const rt = new SuperAgentRuntime(host.ctx, { stateDir: dir })
    rt.start()
    rt.store.upsertWorkspace({ id: 'ws_1', name: 'dsh-superagent', cwd: dir, description: '', tags: [], defaultOrchestrator: true, maxConcurrency: 4, createdAt: 1, updatedAt: 1 })
    rt.store.upsertTicket({ id: 'T-77', title: 'Orbit Subagents', status: 'open', writeAccess: true, repos: ['dsh-superagent'], threads: [], ownPrs: [], assignments: [], inputs: [], createdAt: 1, updatedAt: 1 })
    rt.store.upsertSession({
      id: 'sess_lead_77', ticketKey: 'T-77', ticketId: 'T-77', ticketRole: 'lead',
      workspaceId: 'ws_1', title: 'Lead', state: 'running', orchestratorEnabled: true,
      turns: 2, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: true, createdAt: 1, updatedAt: 10,
    })
    rt.store.upsertSession({
      id: 'sess_worker_77', ticketKey: 'T-77', ticketId: 'T-77', ticketRole: 'worker',
      workspaceId: 'ws_1', title: 'Worker', state: 'running', orchestratorEnabled: true,
      turns: 1, inputTokens: 0, outputTokens: 0, pendingQuestionCount: 0, holdsSlot: true, createdAt: 2, updatedAt: 9,
    })
    host.emit('subagent/start', { id: 'sub_local_1', parentSessionId: 'sess_lead_77', provider: 'spawn', local: true })
    host.emit('subagent/start', { id: 'sub_ext_1', parentSessionId: 'sess_lead_77', provider: 'codex', local: false })
    host.emit('subagent/start', { id: 'sub_done_1', parentSessionId: 'sess_worker_77', provider: 'spawn', local: true })
    host.emit('subagent/end', { id: 'sub_done_1', parentSessionId: 'sess_worker_77', provider: 'spawn', local: true, stopReason: 'stop' })

    const ui = mountClient(rt)
    await ui.settle()
    const rows = findAll(ui.tree, n => n.props?.['data-testid'] === 'orbit-subagent-row')
    // Only active subagents appear; finished subagent disappears immediately.
    assert.deepEqual(rows.map(r => r.props['data-subagent-id']).sort(), ['sub_ext_1', 'sub_local_1'])

    const localRow = rows.find(r => r.props['data-subagent-id'] === 'sub_local_1')
    const extRow = rows.find(r => r.props['data-subagent-id'] === 'sub_ext_1')
    localRow.props.onClick({ stopPropagation: () => {} })
    extRow.props.onClick({ stopPropagation: () => {} })
    assert.deepEqual(ui.openedSessions, ['sub_local_1', 'sess_lead_77'])

    const toggles = findAll(ui.tree, n => n.props?.['data-testid'] === 'session-subagent-toggle')
    const workerToggle = toggles.find(t => t.props['data-task-id'] === 'sess:sess_worker_77')
    assert.equal(workerToggle, undefined)
    const leadToggle = toggles.find(t => t.props['data-task-id'] === 'sess:sess_lead_77')
    assert.ok(leadToggle)
    rt.stop()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
