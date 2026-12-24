// Headless smoke test: simulate DSH's module loader + minimal host, load the
// built client bundle, run factory(require) and apply(ctx), then render the
// registered slot components and walk their tabs / child components.
// Usage: node tools/smoke.mjs
//
// Scope: this is a render smoke, NOT a DOM/browser test. Synchronous effect
// callbacks are executed and their state updates are rendered once more;
// async fetch/Remote results are drained via microtask settling, with seeded
// localStorage cache and non-empty Remote mocks providing data so card / text
// components render. It verifies that load/factory/apply + slot rendering +
// tab switching do not throw and that the three main views and their helper
// components are reached.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const code = fs.readFileSync(path.join(root, 'lib/client.js'), 'utf8')

// --- React runtime mirroring DSH's REAL builtins exactly ---
// DSH exposes ONLY createElement / useState / useEffect. It does NOT provide
// useRef / useMemo / useCallback / Fragment as React members. Keeping this stub
// minimal on purpose: if the client calls any of those, the smoke test fails
// the same way the real host does (which is what caused a black screen once).
// useState keeps hook slots per component function (like React), so clicking a
// tab button's onClick can be observed on the next render pass; useEffect
// callbacks are collected and run synchronously inside renderPass (see below).
let currentComp = null
let hookIdx = 0
let effectSink = null
const statesByComp = new Map()
const React = {
  createElement: (type, props, ...kids) => ({ $$t: typeof type === 'function' ? (type.name || 'anon') : String(type), $$tn: typeof type === 'function' ? type : null, props: props || {}, kids }),
  useState: (init) => {
    let slots = statesByComp.get(currentComp)
    if (!slots) { slots = []; statesByComp.set(currentComp, slots) }
    const i = hookIdx++
    if (!(i in slots)) slots[i] = typeof init === 'function' ? init() : init
    const set = v => { slots[i] = typeof v === 'function' ? v(slots[i]) : v }
    return [slots[i], set]
  },
  useEffect: (fn) => { if (effectSink) effectSink.push(fn) },
}
function requireShim(name) {
  if (name === 'react') return React
  if (name === 'react/jsx-runtime') return { jsx: React.createElement, jsxs: React.createElement, Fragment: 'Fragment' }
  throw new Error('unexpected require: ' + name)
}

// --- host stubs (non-empty mock data so cards / text components are exercised) ---
const MOCK_ITEMS = [
  {
    name: 'dsh-context', version: '1.0.0', weekly: 12000, stars: 500,
    description: 'Browser automation and context tooling for DeepSeek Harness',
    avatar: 'https://github.com/example.png', updated: '2026-12-20T00:00:00Z',
    npmUrl: 'https://www.npmjs.com/package/dsh-context',
  },
  {
    name: 'dsh-my-market', version: '0.2.0', weekly: 4300, stars: 120,
    description: 'A self-built DSH plugin marketplace',
    avatar: 'https://github.com/example.png', updated: '2026-12-22T00:00:00Z',
    npmUrl: 'https://www.npmjs.com/package/dsh-my-market',
  },
]
const MOCK_BUNDLES = [
  { name: 'dsh-my-market', installed: true, enabled: true, version: '0.2.0', update: 'registry', official: true,
    meta: { title: 'My plugin market', description: 'A self-built DSH plugin marketplace' } },
  { name: 'dsh-context', installed: true, enabled: true, version: '1.0.0', update: 'registry',
    meta: { title: 'DSH Context', description: 'Browser automation for DeepSeek Harness' } },
]
const CACHE_KEY = 'dsh-my-market:cache:home'
const storage = new Map([[CACHE_KEY, JSON.stringify({ at: Date.now(), items: MOCK_ITEMS })]])
const localStorage = {
  getItem: k => (storage.has(k) ? storage.get(k) : null),
  setItem: (k, v) => storage.set(k, v),
  removeItem: k => storage.delete(k),
}
const browser = {
  localStorage,
  navigator: { clipboard: { writeText: async () => {} }, userAgent: 'smoke' },
  crypto: { randomUUID: () => 'id-' + Math.random() },
  location: { href: '' },
}
const documentStub = {
  createElement: () => ({ style: {}, appendChild() {}, remove() {} }),
  body: { appendChild() {}, removeChild() {} },
  querySelector: () => null,
  getElementById: () => null,
}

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
      listBundles: async () => ({ ok: true, value: MOCK_BUNDLES }),
      listVersions: async () => ({ ok: true, value: { status: 'listed', installed: '1.0.0', registry: 'https://registry.npmjs.org/', versions: [] } }),
      installBundle: async () => ({ ok: true, value: { application: 'applied' } }),
      updateBundle: async () => ({ ok: true, value: { application: 'applied' } }),
      uninstallBundle: async () => ({ ok: true, value: { application: 'applied' } }),
      setPlugin: async () => ({ ok: true, value: { application: 'applied' } }),
      setBundleEnabled: async () => ({ ok: true, value: { application: 'applied' } }),
      removeBundle: async () => ({ ok: true, value: { application: 'applied' } }),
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
  localStorage,
  document: documentStub,
  navigator: browser.navigator,
  crypto: browser.crypto,
  location: browser.location,
  fetch: async () => ({ ok: true, status: 200, text: async () => '', json: async () => ({ objects: MOCK_ITEMS.map(p => ({ package: p, downloads: { weekly: p.weekly } })) }) }),
  console,
  // No-op timers: effects may schedule abort/retry timers; never let them keep
  // this headless smoke process alive after the synchronous render checks.
  setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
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

// Render one slot component tree with per-component hook state. Collects
// rendered function-component names and element props (for tab discovery).
function renderPass(comp, props, runEffects = true) {
  hookIdx = 0
  const seen = new Set()
  const names = new Set([comp.name || 'anon'])
  const elements = []
  const errors = []
  function call(fn, p, depth) {
    if (depth > 8 || seen.has(fn)) return
    seen.add(fn)
    names.add(fn.name || 'anon')
    const prev = currentComp
    let el
    const effs = []
    currentComp = fn
    effectSink = runEffects ? effs : null
    hookIdx = 0
    try { el = fn(p || {}) }
    catch (e) { errors.push((fn.name || 'anon') + ': ' + e.message); effectSink = null; currentComp = prev; return }
    effectSink = null
    if (runEffects) {
      // Run synchronous effects (e.g. reading the localStorage cache) and render
      // once more so their state updates are visible; async fetches settle later.
      for (const eff of effs) {
        try { eff() }
        catch (e) {
          console.log('  EFFECT ' + (fn.name || 'anon') + ' FAILED: ' + e.stack)
          errors.push((fn.name || 'anon') + ' effect: ' + e.message)
        }
      }
      if (effs.length) {
        currentComp = fn
        hookIdx = 0
        try { el = fn(p || {}) }
        catch (e) { errors.push((fn.name || 'anon') + ': ' + e.message); currentComp = prev; return }
      }
    }
    currentComp = prev
    walk(el, depth + 1)
  }
  function walk(node, depth) {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) { node.forEach(n => walk(n, depth)); return }
    if (node.$$t === undefined) return
    elements.push(node)
    if (typeof node.$$tn === 'function') call(node.$$tn, node.props, depth)
    if (node.kids) walk(node.kids, depth + 1)
  }
  call(comp, props, 0)
  return { names, elements, errors }
}

// Let pending async mock promises (e.g. InstalledView.load -> listBundles)
// settle between render passes, so effects' state updates are observable.
async function settle() {
  for (let i = 0; i < 4; i++) await Promise.resolve()
}
async function renderSettled(comp, props) {
  const first = renderPass(comp, props)
  await settle()
  // Render the settled state directly, without re-running effects (which would
  // kick off another async load and overwrite the tree with 'loading').
  const second = renderPass(comp, props, false)
  return {
    names: new Set([...first.names, ...second.names]),
    elements: [...first.elements, ...second.elements],
    errors: [...first.errors, ...second.errors],
  }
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
        const coveredNames = new Set()
        const coveredClasses = new Set()
        for (const r of registered) {
          let pass = await renderSettled(r.comp, {})
          pass.errors.forEach(e => failed.push('render(' + (r.name || 'slot') + '): ' + e))
          pass.names.forEach(n => coveredNames.add(n))
          pass.elements.forEach(e => { if (typeof e.props?.className === 'string') e.props.className.split(/\s+/).forEach(c => coveredClasses.add(c)) })
          console.log('  RENDER ' + (r.name || 'slot') + ': ok (' + pass.names.size + ' components)')

          // Click top-level tabs discovered in the initial tree and re-render
          // with the same per-component hook state, so tab-driven views render.
          const tabs = pass.elements.filter(e => e.props?.role === 'tab' && typeof e.props.onClick === 'function').slice(0, 3)
          for (let i = 0; i < tabs.length; i++) {
            try {
              tabs[i].props.onClick()
              const next = await renderSettled(r.comp, {})
              next.errors.forEach(e => failed.push('render(' + (r.name || 'slot') + ') tab#' + i + ': ' + e))
              next.names.forEach(n => coveredNames.add(n))
              next.elements.forEach(e => { if (typeof e.props?.className === 'string') e.props.className.split(/\s+/).forEach(c => coveredClasses.add(c)) })
            } catch (e) {
              console.log('  TAB#' + i + ' (' + (r.name || 'slot') + ') FAILED: ' + e.stack)
              failed.push('tab#' + i + '(' + (r.name || 'slot') + '): ' + e.message)
            }
          }
        }
        const requiredViews = ['HomeView', 'DiscoverView', 'InstalledView']
        for (const view of requiredViews) {
          if (!coveredNames.has(view)) { console.log('  MISSING VIEW: ' + view); failed.push('missing view: ' + view) }
          else console.log('  VIEW ' + view + ': ok')
        }
        for (const helper of ['PluginCard', 'AutoText', 'ClampText']) {
          if (!coveredNames.has(helper)) { console.log('  MISSING HELPER: ' + helper); failed.push('missing helper: ' + helper) }
          else console.log('  HELPER ' + helper + ': ok')
        }
        const requiredMarkers = ['dsmm-grid', 'dsmm-cat-grid', 'dsmm-instcard', 'dsmm-clamp']
        for (const marker of requiredMarkers) {
          if (!coveredClasses.has(marker)) { console.log('  MISSING MARKER: ' + marker); failed.push('missing marker: ' + marker) }
          else console.log('  MARKER ' + marker + ': ok')
        }
        console.log('  covered components: ' + [...coveredNames].join(', '))
        console.log('  covered class markers: ' + requiredMarkers.filter(c => coveredClasses.has(c)).join(', '))
        if (typeof dispose === 'function') dispose()
        console.log('DISPOSE: ok')
        if (failed.length) { console.log('SMOKE FAILED: ' + failed.length + ' issue(s): ' + failed.join(' | ')); process.exitCode = 1 }
      } catch (e) {
        console.log('APPLY FAILED: ' + e.stack)
        process.exitCode = 1
      }
    } else {
      console.log('APPLY FAILED: factory did not return an apply function')
      failed.push('missing apply function')
      process.exitCode = 1
    }
  } catch (e) {
    console.log('FACTORY FAILED: ' + e.stack)
    process.exitCode = 1
  }
} else {
  console.log('FACTORY FAILED: no factory captured from module loader')
  failed.push('no factory captured')
  process.exitCode = 1
}
