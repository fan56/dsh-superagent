/* Minimal React-compatible runtime used ONLY by the local browser E2E harness. */
(function () {
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const UNITLESS = new Set(['opacity', 'zIndex', 'fontWeight', 'lineHeight', 'flex', 'flexGrow', 'flexShrink', 'order', 'zoom'])

  const state = {
    instances: new Map(),
    currentInst: null,
    dirty: false,
    scheduled: false,
    effects: [],
    rendered: new Set(),
    rootFactory: null,
    container: null,
    mounted: false,
  }

  function h(type, props) {
    const flat = []
    const push = (c) => {
      if (Array.isArray(c)) c.forEach(push)
      else if (c !== undefined && c !== null && c !== false && c !== true) flat.push(c)
    }
    for (let i = 2; i < arguments.length; i++) push(arguments[i])
    const p = Object.assign({}, props || {})
    p.children = flat.length <= 1 ? flat[0] : flat
    return { type: type, props: p }
  }

  function depsEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false
    return true
  }

  function getInst(path, type) {
    let inst = state.instances.get(path)
    if (!inst || inst.type !== type) {
      inst = { path: path, type: type, hooks: [], hookIndex: 0 }
      state.instances.set(path, inst)
    }
    inst.hookIndex = 0
    return inst
  }

  function schedule() {
    state.dirty = true
    if (state.scheduled) return
    state.scheduled = true
    Promise.resolve().then(function () {
      state.scheduled = false
      flush()
    })
  }

  function useState(initial) {
    const inst = state.currentInst
    const i = inst.hookIndex++
    if (!(i in inst.hooks)) inst.hooks[i] = typeof initial === 'function' ? initial() : initial
    const self = inst
    const set = function (v) {
      const next = typeof v === 'function' ? v(self.hooks[i]) : v
      if (!Object.is(next, self.hooks[i])) {
        self.hooks[i] = next
        schedule()
      }
    }
    return [inst.hooks[i], set]
  }

  function useRef(initial) {
    const inst = state.currentInst
    const i = inst.hookIndex++
    if (!(i in inst.hooks)) inst.hooks[i] = { current: initial }
    return inst.hooks[i]
  }

  function useCallback(fn, deps) {
    const inst = state.currentInst
    const i = inst.hookIndex++
    const prev = inst.hooks[i]
    if (prev && depsEqual(prev.deps, deps)) return prev.fn
    inst.hooks[i] = { fn: fn, deps: deps }
    return fn
  }

  function useEffect(fn, deps) {
    const inst = state.currentInst
    const i = inst.hookIndex++
    const prev = inst.hooks[i]
    if (!prev) {
      inst.hooks[i] = { deps: deps, cleanup: undefined }
      const self = inst
      state.effects.push(function () {
        const slot = self.hooks[i]
        const ret = fn()
        slot.cleanup = typeof ret === 'function' ? ret : undefined
      })
    } else if (!deps || !depsEqual(prev.deps, deps)) {
      prev.deps = deps
      const self = inst
      state.effects.push(function () {
        const slot = self.hooks[i]
        if (slot.cleanup) {
          try { slot.cleanup() } catch (_) { /* ignore */ }
        }
        const ret = fn()
        slot.cleanup = typeof ret === 'function' ? ret : undefined
      })
    }
  }

  const React = {
    createElement: h,
    useState: useState,
    useEffect: useEffect,
    useCallback: useCallback,
    useRef: useRef,
  }

  function renderNode(el, path, inSvg) {
    if (el === null || el === undefined || el === false || el === true) return null
    if (typeof el === 'string' || typeof el === 'number') return document.createTextNode(String(el))
    if (Array.isArray(el)) {
      const frag = document.createDocumentFragment()
      el.forEach(function (c, i) {
        const node = renderNode(c, path + '.' + i, inSvg)
        if (node) frag.appendChild(node)
      })
      return frag
    }
    if (typeof el.type === 'function') {
      state.rendered.add(path)
      const inst = getInst(path, el.type)
      const prev = state.currentInst
      state.currentInst = inst
      let out
      try {
        out = el.type(Object.assign({}, el.props, { children: el.props.children }))
      } finally {
        state.currentInst = prev
      }
      return renderNode(out, path + '.r', inSvg)
    }
    const props = el.props || {}
    const isSvg = inSvg || el.type === 'svg'
    const dom = isSvg ? document.createElementNS(SVG_NS, el.type) : document.createElement(el.type)
    const keys = Object.keys(props)
    for (const key of keys) {
      const val = props[key]
      if (key === 'children' || key === 'key' || key === 'ref' || key === 'dangerouslySetInnerHTML') continue
      if (val === undefined || val === null || val === false) continue
      if (key === 'className') {
        dom.setAttribute('class', String(val))
      } else if (key === 'style' && typeof val === 'object') {
        for (const sk of Object.keys(val)) {
          const sv = val[sk]
          if (sv === undefined || sv === null) continue
          if (sk.indexOf('--') === 0) dom.style.setProperty(sk, String(sv))
          else if (typeof sv === 'number' && !UNITLESS.has(sk)) dom.style[sk] = sv + 'px'
          else dom.style[sk] = sv
        }
      } else if (/^on[A-Z]/.test(key) && typeof val === 'function') {
        const eventName = key.slice(2).toLowerCase()
        dom.addEventListener(eventName, function (e) {
          const ret = val(e)
          if (ret === false && typeof e.preventDefault === 'function') e.preventDefault()
        })
      } else if (key === 'value') {
        // assigned after children are appended
      } else if (key === 'disabled' || key === 'checked' || key === 'selected') {
        if (val) dom.setAttribute(key, '')
        try { dom[key] = Boolean(val) } catch (_) { /* ignore */ }
      } else if (typeof val === 'boolean') {
        if (val) dom.setAttribute(key, '')
      } else {
        try { dom.setAttribute(key, String(val)) } catch (_) { /* ignore */ }
      }
    }
    const kids = props.children
    const list = Array.isArray(kids) ? kids : (kids === undefined ? [] : [kids])
    let idx = 0
    for (const child of list) {
      const ck = (child && typeof child === 'object' && child.props && child.props.key !== undefined)
        ? 'k' + child.props.key
        : 'i' + idx
      idx++
      const node = renderNode(child, path + '.' + ck, isSvg)
      if (node) dom.appendChild(node)
    }
    if ('value' in props && props.value !== undefined && (el.type === 'input' || el.type === 'textarea' || el.type === 'select')) {
      dom.value = props.value === null ? '' : String(props.value)
    }
    if (props.ref) {
      if (typeof props.ref === 'object') props.ref.current = dom
      else if (typeof props.ref === 'function') props.ref(dom)
    }
    return dom
  }

  function flush() {
    if (!state.mounted) return
    state.dirty = false
    state.rendered = new Set()
    state.effects = []
    const el = state.rootFactory()
    const node = renderNode(el, 'root', false)
    state.container.replaceChildren(node)
    const effects = state.effects
    state.effects = []
    for (const run of effects) {
      try { run() } catch (err) { console.error('effect failed', err) }
    }
    for (const entry of Array.from(state.instances.entries())) {
      const path = entry[0]
      const inst = entry[1]
      if (!state.rendered.has(path)) {
        for (const hk of inst.hooks) {
          if (hk && typeof hk.cleanup === 'function') {
            try { hk.cleanup() } catch (_) { /* ignore */ }
          }
        }
        state.instances.delete(path)
      }
    }
  }

  function boot() {
    const entry = window.__entry
    if (!entry) {
      document.body.textContent = 'client entry missing'
      return
    }
    const mod = entry.factory(function (spec) {
      if (spec === 'react') return React
      throw new Error('unknown module: ' + spec)
    })
    const slots = []
    const connection = { fetch: function (url, init) { return window.fetch(url, init) } }
    const ctx = {
      get: function () { return undefined },
      connection: connection,
      slots: {
        inject: function (_name, fn) { fn() },
        register: function (opts, component) {
          slots.push({ opts: opts, component: component })
          return function () {}
        },
      },
    }
    mod.apply(ctx)
    const main = slots.find(function (s) { return s.opts.name === 'main' })
    if (!main) throw new Error('main slot missing')
    state.rootFactory = function () { return main.component() }
    state.container = document.getElementById('app')
    state.mounted = true
    state.dirty = true
    flush()
  }

  window.__MiniReact = React
  window.addEventListener('DOMContentLoaded', boot)
})()
