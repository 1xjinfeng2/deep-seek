// Headless smoke test: simulate DSH's module loader + minimal host, load the
// built client bundle, run factory(require) and apply(ctx), report any throw.
// Usage: node tools/smoke.mjs
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const code = fs.readFileSync(path.join(root, 'lib/client.js'), 'utf8')

// --- minimal React runtime (function components + hooks) ---
const states = []
let hookIdx = 0
const React = {
  createElement: (type, props, ...kids) => ({ $$t: typeof type === 'function' ? (type.name || 'anon') : String(type), props: props || {}, kids }),
  useState: (init) => { const i = hookIdx++; if (!(i in states)) states[i] = typeof init === 'function' ? init() : init; const set = v => { states[i] = typeof v === 'function' ? v(states[i]) : v }; return [states[i], set] },
  useRef: (init) => { const i = hookIdx++; if (!(i in states)) states[i] = { current: init }; return states[i] },
  useEffect: () => {},
  useMemo: (fn) => fn(),
  useCallback: (fn) => fn,
  Fragment: 'Fragment',
}
function requireShim(name) {
  if (name === 'react') return React
  if (name === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: 'Fragment' }
  throw new Error('unexpected require: ' + name)
}

// --- host stubs ---
const browser = {
  localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
  navigator: { clipboard: { writeText: async () => {} }, userAgent: 'smoke' },
  crypto: { randomUUID: () => 'id-' + Math.random() },
  location: { href: '' },
}
const documentStub = { createElement: () => ({ style: {}, appendChild() {}, remove() {} }), body: { appendChild() {}, removeChild() {} }, querySelector: () => null }

const registered = []
const disposers = []
const failed = []
let factory = null
const moduleLoader = {
  load(def) {
    if (!def || typeof def.factory !== 'function') throw new Error('no factory in module def')
    factory = def.factory
  },
}
const ctx = {
  effect: (fn) => { try { const d = fn && fn(); if (typeof d === 'function') disposers.push(d) } catch (e) { console.log('  effect callback threw: ' + e.stack); failed.push('effect: ' + e.message) } },
  slots: {
    inject: (name, fn) => { try { fn && fn() } catch (e) { console.log('  inject(' + name + ') callback threw: ' + e.message); failed.push('inject(' + name + '): ' + e.message) }; return () => {} },
    register: (...a) => { if (a.length < 2) throw new Error('register args ' + a.length); const comp = a[a.length - 1]; if (typeof comp === 'function') registered.push({ name: a[0]?.name, comp }); return () => {} },
  },
  remote: {
    pluginManager: {
      listBundles: async () => ({ ok: true, value: [] }),
      listVersions: async () => ({ ok: true, value: [] }),
      installBundle: async () => ({ ok: true, value: { application: 'applied' } }),
      updateBundle: async () => ({ ok: true, value: { application: 'applied' } }),
      uninstallBundle: async () => ({ ok: true, value: { application: 'applied' } }),
      setPlugin: async () => ({ ok: true, value: { application: 'applied' } }),
      cancelInstall: async () => ({ ok: true, value: { status: 'cancelled' } }),
    },
    pluginInventory: { list: async () => ({ ok: true, value: { entries: [] } }) },
    $on: () => () => {},
  },
  remoteAccess: { whenAccess: () => () => {} },
  layout: {},
  i18n: { t: (k) => k },
  setting: { get: () => ({}), set: () => {} },
}

const sandbox = {
  window: { __ModuleLoader__: moduleLoader, ...browser },
  document: documentStub,
  navigator: browser.navigator,
  crypto: browser.crypto,
  location: browser.location,
  fetch: async () => ({ ok: false, status: 503, text: async () => '', json: async () => ({}) }),
  console,
  setTimeout, clearTimeout, setInterval, clearInterval,
  Date, Math, JSON, Promise, Array, Object, String, Number, RegExp, Error, Map, Set,
  AbortController, TextEncoder, URL,
}
sandbox.globalThis = sandbox
vm.createContext(sandbox)

try {
  vm.runInContext(code, sandbox, { filename: 'lib/client.js' })
  console.log('LOAD: ok (factory captured=' + !!factory + ')')
} catch (e) {
  console.log('LOAD FAILED: ' + e.stack)
  process.exitCode = 1
}

if (factory) {
  try {
    const def = factory(requireShim)
    console.log('FACTORY: ok (keys=' + Object.keys(def || {}).join(',') + ')')
    const apply = def && def.apply
    if (typeof apply === 'function') {
      try {
        const dispose = apply(ctx)
        console.log('APPLY: ok (dispose=' + typeof dispose + ')')
        // Render every registered slot component once to catch first-paint crashes.
        hookIdx = 0
        for (const r of registered) {
          try {
            const el = r.comp({})
            console.log('  RENDER ' + (r.name || 'slot') + ': ok -> ' + (el?.$$t || typeof el))
          } catch (e) {
            console.log('  RENDER ' + (r.name || 'slot') + ' FAILED: ' + e.stack)
            failed.push('render(' + (r.name || 'slot') + '): ' + e.message)
          }
        }
        if (typeof dispose === 'function') dispose()
        console.log('DISPOSE: ok')
        if (failed.length) { console.log('SMOKE FAILED: ' + failed.length + ' issue(s)'); process.exitCode = 1 }
      } catch (e) {
        console.log('APPLY FAILED: ' + e.stack)
        process.exitCode = 1
      }
    }
  } catch (e) {
    console.log('FACTORY FAILED: ' + e.stack)
    process.exitCode = 1
  }
}
