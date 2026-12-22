// Unit tests for dsh-my-market pure logic. Run with DSH's bundled node:
//   node --test tools/test-logic.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  versionNewer, isPrereleaseVersion, pickDefaultUpdateChoice, pickRegistryUpdateCandidate,
  hashOf, LOGO_COLORS, heatScore, sortItems, classifyError, looksEnglish, isDshRelated,
  unwrapChange, md5hex, validateCatalog, cacheKey, readCache, writeCache,
} from '../src/pure.js'

test('versionNewer: numeric compare, ignores -rc suffix', () => {
  assert.equal(versionNewer('1.22.5', '1.21.1'), true)
  assert.equal(versionNewer('0.99.0', '0.99.0'), false)
  assert.equal(versionNewer('0.98.0', '0.99.0'), false)
  assert.equal(versionNewer('5.43.0', '5.40.2'), true)
  assert.equal(versionNewer('1.1.21', '1.2.0'), false)
  assert.equal(versionNewer('v2.0.0', '1.9.9'), true)
  assert.equal(versionNewer('', '1.0.0'), false)
  // stable release supersedes a prerelease of the same numeric version
  assert.equal(versionNewer('0.3.0', '0.3.0-rc.1'), true)
  assert.equal(versionNewer('0.3.0-rc.2', '0.3.0-rc.1'), false)
})

test('isPrereleaseVersion: any hyphen', () => {
  assert.equal(isPrereleaseVersion('0.3.0-rc.2'), true)
  assert.equal(isPrereleaseVersion('1.2.3'), false)
  assert.equal(isPrereleaseVersion(''), false)
})

test('pickDefaultUpdateChoice / pickRegistryUpdateCandidate', () => {
  const list = [
    { version: '2.0.0-beta', prerelease: true, bundle: true },
    { version: '1.9.0', bundle: true, deprecated: false },
    { version: '1.8.0', bundle: false, blocked: 'incompatible' },
  ]
  assert.equal(pickDefaultUpdateChoice(list, false).version, '1.9.0')
  assert.equal(pickRegistryUpdateCandidate(list, false).version, '1.9.0')
  assert.equal(pickDefaultUpdateChoice(list, true).version, '2.0.0-beta')
})

test('md5hex: RFC 1321 known vectors', () => {
  assert.equal(md5hex(''), 'd41d8cd98f00b204e9800998ecf8427e')
  assert.equal(md5hex('abc'), '900150983cd24fb0d6963f7d28e17f72')
  assert.equal(md5hex('hello world'), '5eb63bbbe01eeed093cb22bb8f5acdc3')
  assert.equal(md5hex('Browser automation for DeepSeek Harness'), '2e011eee8fec2f09cb69c3e5d399097d')
})

test('hashOf + LOGO_COLORS: deterministic color index', () => {
  assert.equal(hashOf('dsh-context'), hashOf('dsh-context'))
  const idx = hashOf('dsh-context') % LOGO_COLORS.length
  assert.ok(idx >= 0 && idx < LOGO_COLORS.length)
  assert.equal(LOGO_COLORS.length, 9)
})

test('heatScore: weights + time decay + zero cases', () => {
  const now = Date.parse('2026-12-22T00:00:00Z')
  const fresh = { weekly: 10000, stars: 500, pushedAt: '2026-12-21T00:00:00Z' }
  const old = { weekly: 10000, stars: 500, pushedAt: '2025-12-21T00:00:00Z' }
  assert.ok(heatScore(fresh, now) > heatScore(old, now), 'fresh should outrank old')
  assert.equal(heatScore({ weekly: 0, stars: 0 }, now), 0)
  assert.equal(heatScore({ weekly: 5, stars: 0, archived: true }, now), 0)
  assert.equal(heatScore({ weekly: 5, stars: 0, pushedAt: 'not-a-date' }, now), 0)
})

test('sortItems: hot/name/updated/active', () => {
  const list = [
    { name: 'b', weekly: 10, updated: '2026-01-01' },
    { name: 'a', weekly: 100, updated: '2026-02-01' },
    { name: 'c', weekly: 50, updated: '2026-03-01' },
  ]
  assert.deepEqual(sortItems(list, 'hot').map(x => x.name), ['a', 'c', 'b'])
  assert.deepEqual(sortItems(list, 'name').map(x => x.name), ['a', 'b', 'c'])
  assert.deepEqual(sortItems(list, 'updated').map(x => x.name), ['c', 'a', 'b'])
  assert.equal(list[0].name, 'b', 'sortItems must not mutate input')
})

test('classifyError: categories', () => {
  assert.equal(classifyError(new Error('HTTP 429 Too Many Requests')), 'quota')
  assert.equal(classifyError('incompatible-version'), 'compat')
  assert.equal(classifyError('permission denied'), 'permission')
  assert.equal(classifyError('restart-required'), 'restart')
  assert.equal(classifyError('fetch failed'), 'network')
  assert.equal(classifyError('already installed'), 'conflict')
  assert.equal(classifyError('cancelled'), 'cancelled')
  assert.equal(classifyError('something odd'), 'unknown')
})

test('looksEnglish: detects translatable text', () => {
  assert.equal(looksEnglish('Browser automation for DSH'), true)
  assert.equal(looksEnglish('为 DeepSeek Harness 提供浏览器自动化'), false)
  assert.equal(looksEnglish(''), false)
})

test('isDshRelated: ecosystem filter', () => {
  assert.equal(isDshRelated({ name: 'dsh-context' }), true)
  assert.equal(isDshRelated({ name: '@scope/dsh-tool' }), true)
  assert.equal(isDshRelated({ name: 'random', description: 'a deepseek-harness plugin' }), true)
  assert.equal(isDshRelated({ name: 'lodash' }), false)
})

test('cache: round-trip, TTL and corrupted data', () => {
  const store = new Map()
  const LS = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, v) }
  assert.equal(readCache(LS, 'home', 1000), null)
  writeCache(LS, 'home', [{ name: 'a' }])
  assert.equal(readCache(LS, 'home', 60000)[0].name, 'a')
  assert.equal(cacheKey('home'), 'dsh-my-market:cache:home')
  assert.equal(readCache(LS, 'home', -1), null, 'expired TTL')
  store.set(cacheKey('home'), 'not json')
  assert.equal(readCache(LS, 'home', 60000), null, 'corrupted')
  // missing/non-numeric timestamp must expire, not live forever
  store.set(cacheKey('home'), JSON.stringify({ items: [{ name: 'a' }] }))
  assert.equal(readCache(LS, 'home', 60000), null, 'missing at expires')
  // malformed elements filtered so cards cannot crash on p.weekly
  store.set(cacheKey('home'), JSON.stringify({ at: Date.now(), items: [{ name: 'ok' }, null, {}, { name: '' }] }))
  assert.deepEqual(readCache(LS, 'home', 60000).map(x => x.name), ['ok'], 'filters malformed items')
})

test('validateCatalog: flags missing q / avatar, filters nameless items', () => {
  const good = { featured: [{ name: 'a', avatar: 'x' }], categories: [{ key: 'k', q: 'query' }] }
  const v = validateCatalog(good)
  assert.equal(v.ok, true)
  assert.equal(v.featured.length, 1)
  assert.equal(v.categories.length, 1)
  const bad = validateCatalog({ featured: [{ name: 'a' }, { description: 'no name' }], categories: [{ key: 'k' }, { key: 'j', q: 'q' }] })
  assert.equal(bad.featured.length, 1, 'nameless featured filtered')
  assert.ok(bad.problems.some(p => p.includes('missing q')))
  assert.ok(bad.problems.some(p => p.includes('avatar')))
  assert.equal(validateCatalog(null).ok, false)
})

test('unwrapChange: r.ok is NOT success — application decides', () => {
  assert.equal(unwrapChange({ ok: true, value: { application: 'applied' } }).ok, true)
  assert.equal(unwrapChange({ ok: true, value: { application: 'restart-required' } }).restart, true)
  // The critical case that caused the "fake success" bug:
  const fake = unwrapChange({ ok: true, value: { application: 'failed' } })
  assert.equal(fake.ok, false)
  assert.equal(fake.application, 'failed')
  assert.equal(unwrapChange({ ok: true, value: { application: 'cancelled' } }).ok, false)
  assert.equal(unwrapChange({ ok: true, value: { application: 'applied', pendingBuilds: ['x'] } }).pendingBuilds.length, 1)
  // Nested result shape
  assert.equal(unwrapChange({ ok: true, result: { application: 'applied' } }).ok, true)
  // updateBundle wraps ChangeResult in `result`: error + pendingBuilds must be found there
  const buried = unwrapChange({ ok: true, value: { result: { application: 'failed', error: { code: 'incompatible-version', message: 'bad version' }, pendingBuilds: ['x'] } } })
  assert.equal(buried.ok, false)
  assert.equal(buried.error, 'bad version')
  assert.equal(buried.pendingBuilds.length, 1)
})
