import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

test('lib/client.js loads as classic script and registers sidebar + main slots', () => {
  const code = readFileSync(path.join(root, 'lib', 'client.js'), 'utf8')
  let registered = null
  const sandbox = {
    globalThis: null,
    window: null,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    fetch: async () => ({ json: async () => ({ result: { ok: true, value: {} } }) }),
    __ModuleLoader__: {
      load(entry) { registered = entry },
    },
  }
  sandbox.globalThis = sandbox
  sandbox.window = sandbox
  vm.runInNewContext(code, sandbox, { filename: 'lib/client.js' })

  assert.ok(registered)
  assert.equal(registered.id, '@aiwayds/dsh-superagent')

  const mod = registered.factory((spec) => {
    assert.equal(spec, 'react')
    return {
      createElement: () => null,
      useState: (v) => [v, () => {}],
      useEffect: () => {},
      useCallback: (fn) => fn,
    }
  })

  const slots = []
  mod.apply({
    get: () => undefined,
    slots: {
      inject(_name, fn) { fn() },
      register(opts) { slots.push(opts); return () => {} },
    },
  })

  assert.equal(slots.some(s => s.name === 'main' && s.key === 'superagent'), true)
  assert.equal(slots.some(s => s.name === 'sidebar.panellist' && s.id === 'superagent' && s.label === 'SuperAgent'), true)
})
