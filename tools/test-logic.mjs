// Unit tests for dsh-my-market pure logic + built-bundle contract. Run with DSH's bundled node:
//   node --test tools/test-logic.mjs
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

// CATEGORY_RULES is injected into the bundle at build time; set it before
// importing pure.js so GROUPS / PURPOSES are derived from the real taxonomy.
const RULES = JSON.parse(fs.readFileSync(new URL('../deploy-server/categories.json', import.meta.url), 'utf8'))
globalThis.CATEGORY_RULES = RULES
const {
  versionNewer, isPrereleaseVersion, pickDefaultUpdateChoice, pickRegistryUpdateCandidate,
  hashOf, LOGO_COLORS, heatScore, sortItems, classifyError, looksEnglish, isDshRelated,
  unwrapChange, md5hex, validateCatalog, cacheKey, readCache, writeCache,
  classifyByRules, GROUPS, FALLBACK_GROUP, groupOfSubcategory, subcategoryOf, groupOf,
  purposesOf, primaryPurposeOf, purposeLabel, filterDiscover, PURPOSES,
} = await import('../src/pure.js')

// Derive contract from src/pure.js's export list so new helpers are covered automatically.
const PURE_SRC = fs.readFileSync(new URL('../src/pure.js', import.meta.url), 'utf8')
const PURE_EXPORT_BLOCK = PURE_SRC.match(/export\s*\{([\s\S]*?)\}\s*;?/)[1]
const PURE_FUNCTIONS = PURE_EXPORT_BLOCK.split(',')
  .map(s => s.trim().split(/\s+as\s+/).pop().trim()).filter(Boolean)
  .filter(name => new RegExp('(^|\\n)[ \\t]*function\\s+' + name + '\\s*\\(', 'g').test(PURE_SRC))
const CLIENT_SRC = fs.readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')

test('versionNewer: numeric compare, +build metadata, same-core prerelease, v prefix', () => {
  assert.equal(versionNewer('1.22.5', '1.21.1'), true)
  assert.equal(versionNewer('0.99.0', '0.99.0'), false)
  assert.equal(versionNewer('0.98.0', '0.99.0'), false)
  assert.equal(versionNewer('5.43.0', '5.40.2'), true)
  assert.equal(versionNewer('1.1.21', '1.2.0'), false)
  assert.equal(versionNewer('', '1.0.0'), false)
  // v prefix is ignored
  assert.equal(versionNewer('v2.0.0', '1.9.9'), true)
  assert.equal(versionNewer('v1.2.0', 'v1.1.9'), true)
  // +build metadata is ignored (does NOT count as a prerelease hyphen)
  assert.equal(versionNewer('1.0.0+build-1', '1.0.0'), false)
  assert.equal(versionNewer('1.0.0+build-2', '1.0.0+build-1'), false)
  assert.equal(versionNewer('1.0.1+build-1', '1.0.0'), true)
  // stable release supersedes a prerelease of the same numeric version
  assert.equal(versionNewer('0.3.0', '0.3.0-rc.1'), true)
  assert.equal(versionNewer('0.3.0-rc.2', '0.3.0-rc.1'), true, 'semver: rc.2 > rc.1')
  assert.equal(versionNewer('0.3.0-rc.1', '0.3.0'), false)
})

test('versionNewer: semver prerelease identifier precedence', () => {
  assert.equal(versionNewer('1.0.0-rc.10', '1.0.0-rc.2'), true, 'numeric prerelease identifiers compare numerically')
  assert.equal(versionNewer('1.0.0-rc.2', '1.0.0-rc.10'), false)
  assert.equal(versionNewer('1.0.0-beta', '1.0.0-alpha'), true, 'alphanumeric identifiers compare lexicographically')
  assert.equal(versionNewer('1.0.0-alpha', '1.0.0-beta'), false)
  assert.equal(versionNewer('1.0.0-rc.1', '1.0.0'), false, 'same-core prerelease -> stable is newer')
  assert.equal(versionNewer('1.0.0', '1.0.0-rc.1'), true)
  assert.equal(versionNewer('1.0.0-rc.1', '1.0.0-rc.1'), false)
  assert.equal(versionNewer('1.0.0-alpha.1', '1.0.0-alpha.beta'), true, 'numeric < non-numeric')
  assert.equal(versionNewer('1.0.0-alpha.beta', '1.0.0-alpha.1'), false)
  assert.equal(versionNewer('1.0.0-rc', '1.0.0-rc.1'), false, 'more prerelease fields win')
  assert.equal(versionNewer('1.0.0-rc.1', '1.0.0-rc'), true)
  assert.equal(versionNewer('1.0.0-rc.2+build-9', '1.0.0-rc.10+build-1'), false, '+build ignored')
})

test('isPrereleaseVersion: hyphen before +build only', () => {
  assert.equal(isPrereleaseVersion('0.3.0-rc.2'), true)
  assert.equal(isPrereleaseVersion('1.0.0-beta+build-1'), true)
  assert.equal(isPrereleaseVersion('1.0.0+build-1'), false)
  assert.equal(isPrereleaseVersion('1.2.3'), false)
  assert.equal(isPrereleaseVersion(''), false)
})

test('pickDefaultUpdateChoice / pickRegistryUpdateCandidate: blocked, allowPre', () => {
  const list = [
    { version: '2.0.0-beta', prerelease: true, bundle: true },
    { version: '1.9.0', bundle: true, deprecated: false },
    { version: '1.8.0', bundle: false, blocked: 'incompatible' },
  ]
  assert.equal(pickDefaultUpdateChoice(list, false).version, '1.9.0')
  assert.equal(pickRegistryUpdateCandidate(list, false).version, '1.9.0')
  assert.equal(pickDefaultUpdateChoice(list, true).version, '2.0.0-beta')
  assert.equal(pickRegistryUpdateCandidate(list, true).version, '2.0.0-beta')

  // blocked must be excluded even when it has a bundle and is not deprecated
  const blocked = [
    { version: '3.0.0', bundle: true, blocked: 'incompatible-version' },
    { version: '2.0.0', bundle: true, deprecated: true },
    { version: '1.9.0', bundle: true },
  ]
  assert.equal(pickRegistryUpdateCandidate(blocked, false).version, '1.9.0')
  assert.equal(pickRegistryUpdateCandidate([blocked[0]], false), undefined)
  assert.equal(pickRegistryUpdateCandidate([{ version: '2.0.0-rc.1', bundle: true, prerelease: true }], false), undefined)
  assert.equal(pickRegistryUpdateCandidate([{ version: '2.0.0-rc.1', bundle: true, prerelease: true }], true).version, '2.0.0-rc.1')
})

test('md5hex: RFC 1321 known vectors including UTF-8 Chinese', () => {
  assert.equal(md5hex(''), 'd41d8cd98f00b204e9800998ecf8427e')
  assert.equal(md5hex('abc'), '900150983cd24fb0d6963f7d28e17f72')
  assert.equal(md5hex('hello world'), '5eb63bbbe01eeed093cb22bb8f5acdc3')
  assert.equal(md5hex('Browser automation for DeepSeek Harness'), '2e011eee8fec2f09cb69c3e5d399097d')
  assert.equal(md5hex('中文'), 'a7bac2239fcdcb3a067903d8077c4a07')
})

test('hashOf + LOGO_COLORS: deterministic color index', () => {
  assert.equal(hashOf('dsh-context'), hashOf('dsh-context'))
  const idx = hashOf('dsh-context') % LOGO_COLORS.length
  assert.ok(idx >= 0 && idx < LOGO_COLORS.length)
  assert.equal(LOGO_COLORS.length, 9)
})

test('heatScore: weights + time decay + updated/date fallback + disabled + omitted now + Infinity', () => {
  const now = Date.parse('2026-12-22T00:00:00Z')
  const fresh = { weekly: 10000, stars: 500, pushedAt: '2026-12-21T00:00:00Z' }
  const old = { weekly: 10000, stars: 500, pushedAt: '2025-12-21T00:00:00Z' }
  assert.ok(heatScore(fresh, now) > heatScore(old, now), 'fresh should outrank old')
  assert.equal(heatScore({ weekly: 0, stars: 0 }, now), 0)
  assert.equal(heatScore({ weekly: 5, stars: 0, archived: true }, now), 0)
  assert.equal(heatScore({ weekly: 5, stars: 0, disabled: true }, now), 0)
  assert.equal(heatScore({ weekly: 5, stars: 0, pushedAt: 'not-a-date' }, now), 0)
  assert.equal(heatScore(null, now), 0)
  // updated / date fallback when pushedAt is absent
  assert.equal(heatScore({ weekly: 100, stars: 10, pushedAt: '2026-12-21T00:00:00Z' }, now),
    heatScore({ weekly: 100, stars: 10, updated: '2026-12-21T00:00:00Z', date: '2020-01-01' }, now))
  assert.equal(heatScore({ weekly: 100, stars: 10, date: '2026-12-21T00:00:00Z' }, now),
    heatScore({ weekly: 100, stars: 10, pushedAt: '2026-12-21T00:00:00Z' }, now))
  // now omitted defaults to Date.now() and stays finite for fresh items
  const live = { weekly: 100, stars: 10, pushedAt: new Date().toISOString() }
  assert.ok(Number.isFinite(heatScore(live)) && heatScore(live) > 0)
  // Infinity / NaN must not poison the score (NaN inputs coerce to 0)
  assert.equal(heatScore({ weekly: Infinity, stars: 10, pushedAt: '2026-12-21T00:00:00Z' }, now), 0)
  assert.equal(heatScore({ weekly: 100, stars: Infinity, pushedAt: '2026-12-21T00:00:00Z' }, now), 0)
  assert.equal(heatScore({ weekly: NaN, stars: NaN, pushedAt: '2026-12-21T00:00:00Z' }, now), 0)
  assert.equal(heatScore(fresh, Infinity), 0)
  assert.equal(heatScore(fresh, NaN), 0)
})

test('sortItems: hot/name/updated/active + non-array safety', () => {
  const nowIso = new Date().toISOString()
  const list = [
    { name: 'b', weekly: 10, updated: '2026-01-01', pushedAt: nowIso },
    { name: 'a', weekly: 100, updated: '2026-02-01', pushedAt: nowIso },
    { name: 'c', weekly: 50, updated: '2026-03-01', pushedAt: nowIso },
  ]
  assert.deepEqual(sortItems(list, 'hot').map(x => x.name), ['a', 'c', 'b'])
  assert.deepEqual(sortItems(list, 'name').map(x => x.name), ['a', 'b', 'c'])
  assert.deepEqual(sortItems(list, 'updated').map(x => x.name), ['c', 'a', 'b'])
  assert.deepEqual(sortItems(list, 'active').map(x => x.name), ['a', 'c', 'b'])
  assert.equal(list[0].name, 'b', 'sortItems must not mutate input')
  assert.deepEqual(sortItems(null, 'active'), [])
  assert.deepEqual(sortItems('not-an-array', 'hot'), [])
})

test('classifyError: categories, priority, unknown error, code/diagnostic fallback', () => {
  assert.equal(classifyError(new Error('HTTP 429 Too Many Requests')), 'quota')
  assert.equal(classifyError('incompatible-version'), 'compat')
  assert.equal(classifyError('permission denied'), 'permission')
  assert.equal(classifyError('restart-required'), 'restart')
  assert.equal(classifyError('fetch failed'), 'network')
  assert.equal(classifyError('already installed'), 'conflict')
  assert.equal(classifyError('cancelled'), 'cancelled')
  assert.equal(classifyError('something odd'), 'unknown')
  // 'unknown' is no longer a conflict keyword
  assert.equal(classifyError('unknown error'), 'unknown')
  assert.equal(classifyError(new Error('unknown error')), 'unknown')
  // priority: quota > permission > network > compat > restart > conflict > cancelled
  assert.equal(classifyError('HTTP 429 incompatible version'), 'quota')
  assert.equal(classifyError('permission denied incompatible-version'), 'permission')
  assert.equal(classifyError('fetch failed incompatible-version'), 'network')
  assert.equal(classifyError('incompatible restart-required'), 'compat')
  assert.equal(classifyError('restart required already installed'), 'restart')
  assert.equal(classifyError('already installed cancelled'), 'conflict')
  // code / diagnostic fallback
  assert.equal(classifyError({ code: 'HTTP 429' }), 'quota')
  assert.equal(classifyError({ diagnostic: 'permission denied' }), 'permission')
  assert.equal(classifyError({ message: '', code: 'incompatible-version' }), 'compat')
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
  assert.equal(isDshRelated({ name: 'random', keywords: ['dsh-plugin'] }), true)
  assert.equal(isDshRelated({ name: 'lodash' }), false)
})

test('cache: round-trip, TTL, corrupted data, no maxAgeMs, throwing storage', () => {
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
  // no maxAgeMs -> no expiry check
  store.set(cacheKey('home'), JSON.stringify({ at: 1, items: [{ name: 'old' }] }))
  assert.equal(readCache(LS, 'home')[0].name, 'old')
  // malformed elements filtered so cards cannot crash on p.weekly
  store.set(cacheKey('home'), JSON.stringify({ at: Date.now(), items: [{ name: 'ok' }, null, {}, { name: '' }] }))
  assert.deepEqual(readCache(LS, 'home', 60000).map(x => x.name), ['ok'], 'filters malformed items')
  // throwing storage must degrade gracefully
  assert.equal(readCache({ getItem() { throw new Error('denied') } }, 'home', 60000), null)
  assert.doesNotThrow(() => writeCache({ setItem() { throw new Error('quota') } }, 'home', [{ name: 'a' }]))
})

test('writeCache: caps entries at 200', () => {
  const store = new Map()
  const LS = { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v) }
  writeCache(LS, 'home', Array.from({ length: 250 }, (_, i) => ({ name: 'p' + i })))
  const cached = readCache(LS, 'home')
  assert.equal(cached.length, 200)
  assert.equal(cached[0].name, 'p0')
  assert.equal(cached[199].name, 'p199')
})

test('readCache: future timestamp (clock skew) must not bypass expiry', () => {
  const store = new Map()
  const LS = { getItem: k => store.has(k) ? store.get(k) : null, setItem: (k, v) => store.set(k, v) }
  store.set(cacheKey('home'), JSON.stringify({ at: Date.now() + 60000, items: [{ name: 'future' }] }))
  assert.equal(readCache(LS, 'home', 60000), null, 'future at must be rejected')
  store.set(cacheKey('home'), JSON.stringify({ at: Date.now() + 86400000, items: [{ name: 'future' }] }))
  assert.equal(readCache(LS, 'home', 60000), null, 'distant future at must be rejected')
  assert.equal(readCache(LS, 'home')[0].name, 'future', 'no maxAgeMs keeps expiry disabled')
})

test('validateCatalog: non-array, empty key, keywords warning', () => {
  const good = {
    featured: [{ name: 'a', avatar: 'x', keywords: ['dsh'] }],
    categories: [{ key: 'k', q: 'query' }],
  }
  const v = validateCatalog(good)
  assert.equal(v.ok, true)
  assert.equal(v.featured.length, 1)
  assert.equal(v.categories.length, 1)

  const bad = validateCatalog({
    featured: [{ name: 'a' }, { description: 'no name' }],
    categories: [{ key: 'k' }, { key: '', q: 'q' }, { key: 'j', q: 'q' }],
  })
  assert.equal(bad.featured.length, 1, 'nameless featured filtered')
  assert.equal(bad.categories.length, 2, 'empty key filtered')
  assert.ok(bad.problems.some(p => p.includes('missing q')))
  assert.ok(bad.problems.some(p => p.includes('avatar')))
  assert.ok(bad.problems.some(p => p.includes('keywords')))
  assert.equal(validateCatalog(null).ok, false)
  assert.equal(validateCatalog({ featured: 'oops', categories: 'oops' }).ok, false)
  assert.ok(validateCatalog({ featured: 'oops', categories: 'oops' }).problems.includes('featured missing'))
  assert.ok(validateCatalog({ featured: 'oops', categories: 'oops' }).problems.includes('categories missing'))
})

test('unwrapChange: r.ok is NOT success — application decides, string error fallback', () => {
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
  // String error forms must be surfaced instead of swallowed
  assert.equal(unwrapChange({ error: 'boom' }).error, 'boom')
  assert.equal(unwrapChange({ ok: true, value: { error: 'failed' } }).error, 'failed')
  assert.equal(unwrapChange({ ok: true, value: { result: { error: 'inner failed' } } }).error, 'inner failed')
})

test('pure source contract: src/pure.js + src/client.js define each pure function exactly once', () => {
  const clientSrc = fs.readFileSync(new URL('../src/client.js', import.meta.url), 'utf8')
  for (const name of PURE_FUNCTIONS) {
    const re = new RegExp('^[ \\t]*function\\s+' + name + '\\s*\\(', 'gm')
    assert.equal((PURE_SRC.match(re) || []).length, 1, `src/pure.js must define function ${name} exactly once`)
    // src/client.js may carry legacy duplicates that tools/build.mjs strips
    // before inlining pure.js, but never more than one definition per name.
    assert.ok((clientSrc.match(re) || []).length <= 1, `src/client.js defines ${name} more than once`)
  }
  assert.equal((PURE_SRC.match(/^[ \t]*const\s+GROUPS\s*=/gm) || []).length, 1, 'GROUPS defined once')
})

test('build artifact contract: lib/client.js defines each pure function exactly once', () => {
  const file = new URL('../lib/client.js', import.meta.url)
  assert.ok(fs.existsSync(file), 'lib/client.js missing — run tools/build.mjs first')
  const code = fs.readFileSync(file, 'utf8')
  const inlined = code.match(/=== inlined pure\.js[\s\S]*?=== end pure\.js ===/)
  assert.ok(inlined, 'lib/client.js missing inlined pure.js block')
  for (const name of PURE_FUNCTIONS) {
    const re = new RegExp('^[ \\t]*function\\s+' + name + '\\s*\\(', 'gm')
    assert.equal((code.match(re) || []).length, 1, `lib/client.js must define function ${name} exactly once`)
  }
  assert.equal((code.match(/^[ \t]*const\s+LOGO_COLORS\s*=/gm) || []).length, 1, 'LOGO_COLORS defined once')
  assert.ok(code.includes('__BUILD_INFO__'), 'build info injected')
  assert.ok(code.includes('=== inlined pure.js'), 'pure.js inlined')
  assert.ok(code.includes('const CATEGORY_RULES ='), 'shared category taxonomy injected')
  const rulesDecl = code.match(/^[ \t]*const CATEGORY_RULES = (.+);$/m)
  assert.ok(rulesDecl, 'CATEGORY_RULES declaration missing')
  assert.deepEqual(JSON.parse(rulesDecl[1]), RULES, 'CATEGORY_RULES must deep-equal deploy-server/categories.json')
})

test('two-level groups: GROUPS, groupOfSubcategory, subcategoryOf, groupOf and other fallback', () => {
  assert.equal(GROUPS.length, 4)
  assert.deepEqual(GROUPS.map(g => g.key), ['ai', 'workspace', 'experience', 'automation'])
  assert.deepEqual(GROUPS.find(g => g.key === 'ai').subcategories, ['model', 'mcp', 'skill'])
  assert.deepEqual(GROUPS.find(g => g.key === 'workspace').subcategories, ['context', 'session', 'git'])
  assert.deepEqual(GROUPS.find(g => g.key === 'experience').subcategories, ['ui', 'productivity', 'chart'])
  assert.deepEqual(GROUPS.find(g => g.key === 'automation').subcategories, ['browser', 'other'])
  assert.equal(FALLBACK_GROUP, 'automation')

  assert.equal(groupOfSubcategory('model'), 'ai')
  assert.equal(groupOfSubcategory('mcp'), 'ai')
  assert.equal(groupOfSubcategory('skill'), 'ai')
  assert.equal(groupOfSubcategory('context'), 'workspace')
  assert.equal(groupOfSubcategory('git'), 'workspace')
  assert.equal(groupOfSubcategory('ui'), 'experience')
  assert.equal(groupOfSubcategory('chart'), 'experience')
  assert.equal(groupOfSubcategory('browser'), 'automation')
  assert.equal(groupOfSubcategory('other'), 'automation')
  assert.equal(groupOfSubcategory('nonexistent'), 'automation')
  assert.equal(groupOfSubcategory(''), 'automation')
  assert.equal(groupOfSubcategory('ai'), 'ai')

  const skillpie = { name: 'dsh-skillpie', description: 'SkillPie skill library' }
  const tokenbank = { name: 'dsh-tokenbank', description: 'TokenBank free model and API Key' }
  const dshmarket = { name: 'dshmarket', description: 'Visual plugin market inside DeepSeek Harness' }
  assert.equal(subcategoryOf(skillpie), 'skill')
  assert.equal(groupOf(skillpie), 'ai')
  assert.equal(subcategoryOf(tokenbank), 'model')
  assert.equal(groupOf(tokenbank), 'ai')
  assert.equal(classifyByRules(dshmarket, RULES), '', 'dshmarket must not be classified as chart')
  assert.equal(subcategoryOf(dshmarket), 'other')
  assert.equal(groupOf(dshmarket), 'automation')
  // Explicit category (key or zh/en label) takes precedence over rules.
  assert.equal(groupOf({ name: 'x', category: 'skill', description: 'chart chart chart' }), 'ai')
  assert.equal(groupOf({ name: 'x', category: '其他插件' }), 'automation')
  assert.equal(groupOf({ name: 'x', category: 'AI 与模型' }), 'ai')
  assert.equal(groupOf({ name: 'x', category: 'unknown-category' }), 'automation')
  assert.equal(groupOf(null), 'automation')
  assert.equal(groupOf({}), 'automation')
  // Every small category belongs to exactly one big group, with `other` covered.
  for (const c of RULES.categories) {
    const gk = groupOfSubcategory(c.key)
    assert.ok(GROUPS.some(g => g.key === gk && g.subcategories.includes(c.key)), `${c.key} -> ${gk}`)
  }
})

test('category classification: semantic rules avoid npm keyword-search misclassification', () => {
  const cases = [
    [{ name: 'dsh-usage-chart', description: 'Usage chart and visualization' }, 'chart'],
    [{ name: 'dsh-tokenbank', description: 'TokenBank free model and API Key' }, 'model'],
    [{ name: 'dsh-inner-browser-use', description: 'Browser automation with Playwright' }, 'browser'],
    [{ name: 'dsh-worktree-space', description: 'Git worktree management' }, 'git'],
    [{ name: 'dsh-mnemon', description: '长期记忆与上下文管理' }, 'context'],
    [{ name: 'dsh-session-export', description: '会话管理与导出' }, 'session'],
    [{ name: 'dsh-skillpie', description: 'Skill library manager' }, 'skill'],
    [{ name: 'dsh-todo', description: '待办与任务管理' }, 'productivity'],
    [{ name: 'dsh-sidebar-suite', description: 'Sidebar theme and UI' }, 'ui'],
    [{ name: 'dsh-mcp-connector', description: 'MCP server connector' }, 'mcp'],
    // Previously misclassified in chart / skill / git:
    [{ name: 'dshmarket', description: 'Visual plugin market inside DeepSeek Harness' }, ''],
    [{ name: 'dsh-skillpie', description: 'SkillPie skill library', category: 'skill' }, 'skill'],
  ]
  for (const [item, expected] of cases) {
    assert.equal(classifyByRules(item, RULES), expected, `${item.name} -> ${expected || 'unclassified'}`)
  }
})

test('H1 purposesOf: real catalog zh/en labels normalize to small keys, invalid -> [], filterDiscover agrees', () => {
  const realCatalog = JSON.parse(fs.readFileSync(new URL('../deploy-server/catalog.json', import.meta.url), 'utf8'))
  const byName = new Map()
  for (const c of realCatalog.categories) for (const p of (c.items || [])) byName.set(p.name, p)
  const mnemon = byName.get('dsh-mnemon')
  assert.equal(mnemon.category, '上下文与记忆')
  assert.deepEqual(purposesOf(mnemon), ['context'])
  assert.equal(primaryPurposeOf(mnemon), 'context')
  assert.equal(purposeLabel(primaryPurposeOf(mnemon), false), '上下文与记忆')
  assert.equal(purposeLabel(primaryPurposeOf(mnemon), true), 'Context & memory')
  assert.equal(subcategoryOf(mnemon), 'context')
  // Unclassified fallback is a valid purpose with a non-empty label (dshmarket -> other).
  assert.equal(subcategoryOf({ name: 'dshmarket', description: 'Visual plugin market inside DeepSeek Harness' }), 'other')
  assert.deepEqual(purposesOf({ name: 'dshmarket', category: '' }), ['other'])
  assert.equal(purposeLabel('other', false), '其他插件')
  // English / key labels also normalize; invalid category yields [] (no blank pill).
  assert.deepEqual(purposesOf({ name: 'x', category: 'Models & tokens' }), ['model'])
  assert.deepEqual(purposesOf({ name: 'x', category: ' CONTEXT ' }), ['context'])
  assert.deepEqual(purposesOf({ name: 'x', category: 'unknown-category' }), [])
  assert.deepEqual(purposesOf(null), [])
  assert.equal(purposeLabel(primaryPurposeOf({ name: 'x', category: 'unknown-category' }), false), '')
  // filterDiscover uses the same primary purpose as the card pill.
  const items = [
    { name: 'a', category: '上下文与记忆' },
    { name: 'b', category: 'MCP 与连接' },
    { name: 'c', category: '' },
  ]
  assert.deepEqual(filterDiscover(items, { purposes: ['context'] }).map(x => x.name), ['a'])
  assert.deepEqual(filterDiscover(items, { purposes: ['mcp'] }).map(x => x.name), ['b'])
  assert.deepEqual(filterDiscover(items, { purposes: ['other'] }).map(x => x.name), ['c'])
  // Card & DetailView guard pill rendering on a non-empty label.
  assert.ok((CLIENT_SRC.match(/pkLabel && h\('span', \{ className: 'dsmm-pill', title: t\.purposeBadge \}, pkLabel\)/g) || []).length === 2,
    'PluginCard and DetailView must both guard purpose pill on non-empty label')
})

test('M3 big-group key/label normalization: groupOf agrees with groupOfSubcategory', () => {
  for (const g of GROUPS) {
    assert.equal(groupOfSubcategory(g.key), g.key)
    for (const raw of [g.key, g.zh, g.en, ' ' + g.key.toUpperCase() + ' ']) {
      const p = { name: 'x', category: raw }
      assert.equal(groupOf(p), groupOfSubcategory(raw), `groupOf({category:${raw}})`)
      assert.equal(groupOf(p), groupOfSubcategory(subcategoryOf(p)), `subcategoryOf(${raw})`)
    }
  }
  // L1: prototype keys must not collide with null-prototype maps.
  assert.equal(groupOfSubcategory('constructor'), FALLBACK_GROUP)
  assert.equal(groupOf({ name: 'x', category: 'toString' }), FALLBACK_GROUP)
  assert.equal(subcategoryOf({ name: 'x', category: '__proto__' }), 'other')
  assert.deepEqual(purposesOf({ name: 'x', category: 'constructor' }), [])
})

// Extract pure client-side Discover helpers and run them with the shared taxonomy,
// so count/seed consistency is verified against the exact shipped implementation.
function extractFunctions(src, names) {
  let out = ''
  for (const name of names) {
    const m = src.match(new RegExp('^[ \\t]*function\\s+' + name + '\\s*\\(', 'm'))
    assert.ok(m, `src/client.js missing function ${name}`)
    const open = src.indexOf('{', m.index)
    let depth = 0, end = -1
    for (let i = open; i < src.length; i++) {
      if (src[i] === '{') depth++
      else if (src[i] === '}') { depth--; if (depth === 0) { end = i + 1; break } }
    }
    assert.ok(end > 0, `unbalanced braces in ${name}`)
    out += src.slice(m.index, end) + '\n'
  }
  return out
}
const {
  keyOf, discoverCatalogPool, discoverSeedFor, discoverGroupCounts,
} = vm.runInNewContext(
  extractFunctions(CLIENT_SRC, ['keyOf', 'discoverCatalogPool', 'discoverSeedFor', 'discoverGroupCounts']) +
  '\n;({ keyOf, discoverCatalogPool, discoverSeedFor, discoverGroupCounts })',
  { GROUPS, groupOf, groupOfSubcategory, subcategoryOf, console }
)

test('M4 / L3 / L4: discover counts and seeds share the deduped catalog pool', () => {
  assert.equal(keyOf(' DSH-Context '), 'dsh-context')
  assert.equal(keyOf(null), '')
  const cat = {
    featured: [{ name: 'dsh-mnemon', category: '上下文与记忆' }],
    groups: [
      { key: 'ai', items: [] }, // empty group: count must come from real pool, not 0
      { key: 'workspace', items: [{ name: 'dsh-mnemon', category: '上下文与记忆' }, { name: 123 }, null] },
    ],
    categories: [
      { key: 'context', items: [
        { name: 'DSH-MNEMON', category: '上下文与记忆' }, // dedup case-insensitively
        { name: 'dsh-tokenbank', category: '模型与 token' },
        { name: '', category: 'model' },
      ] },
      { key: 'other', items: [
        { name: 'dshmarket', category: '其他插件' },
        { name: 'constructor', category: '其他插件' }, // prototype key must be safe
      ] },
    ],
  }
  const pool = discoverCatalogPool(cat)
  assert.deepEqual(Array.from(pool, p => p.name), ['dsh-mnemon', 'dsh-tokenbank', 'dshmarket', 'constructor'])
  const { counts, all } = discoverGroupCounts(cat)
  assert.equal(all, pool.length)
  assert.equal(Object.getPrototypeOf(counts), null, 'counts must use a null-prototype map')
  assert.equal(Object.values(counts).reduce((a, b) => a + b, 0), all, 'sum(group counts) === all')
  assert.equal(discoverSeedFor(cat, { key: 'all' }).length, all)
  for (const g of GROUPS) {
    const seed = discoverSeedFor(cat, g)
    assert.equal(counts[g.key], seed.length, `${g.key}: displayed count must equal seed length`)
    assert.deepEqual(Array.from(seed, p => p.name), Array.from(pool, p => p.name).filter((_, i) => groupOf(pool[i]) === g.key))
  }
  assert.equal(counts.ai, 1, 'ai group has an item even though cat.groups[ai].items is empty')
  assert.equal(counts.workspace, 1)
  assert.equal(counts.automation, 2)
  const empty = discoverGroupCounts(null)
  assert.equal(empty.all, 0)
  assert.equal(Object.getPrototypeOf(empty.counts), null)
  for (const g of GROUPS) assert.equal(empty.counts[g.key], 0)
})

test('H2 / M1 / M2 / M5 / L1 / L2 / L5 client contract checks', () => {
  // H2: explicit partial-failure message, short TTL / no cache on failure, npm pacing
  assert.match(CLIENT_SRC, /npm 第 \{pages\} 页失败（\{reason\}），仅显示已获取项/)
  assert.match(CLIENT_SRC, /if \(!failures\.length\) writeCache\(LS, ck, decorated\)/)
  assert.match(CLIENT_SRC, /const NPM_PAGE_GAP_MS = 650/)
  assert.match(CLIENT_SRC, /setPartial\(t\.partialFailure/)
  // M1: q enters both the npm query and the discover cache key; empty q avoids duplicate fetch
  assert.match(CLIENT_SRC, /run\(`\$\{DSH_SEARCH\} \$\{term\}`, active, term\)/)
  assert.match(CLIENT_SRC, /const ck = 'discover:' \+ \(target \? target\.key : query\) \+ ':' \+ nq/)
  // M2: fetchNpm timeout + 429/5xx retry + malformed object guard
  assert.match(CLIENT_SRC, /NPM_TIMEOUT_MS = 10000/)
  assert.match(CLIENT_SRC, /\(res\.status === 429 \|\| res\.status >= 500\) && attempt === 0/)
  assert.match(CLIENT_SRC, /const p = \(o && o\.package\) \|\| \{\}/)
  // M5: sourceServer only when catalog seed participates; staleCached appended
  assert.match(CLIENT_SRC, /setUseCat\(seed\.length > 0\)/)
  assert.match(CLIENT_SRC, /useCat && catalogCache && catalogCache\.stale \? \(t\.staleCached \|\| ''\) : ''/)
  // L1 / L5
  assert.match(CLIENT_SRC, /const subCounts = Object\.create\(null\)/)
  assert.match(CLIENT_SRC, /catalogCache && all \? `\$\{c\.count\} \$\{t\.catCount\}` : t\.pickCat/)
  assert.match(CLIENT_SRC, /const groups = Array\.isArray\(j\.groups\) \? j\.groups/)
})

test('client contract: confirmInstall scope, card title, readmeZh keys, labels, zh UI', () => {
  // confirmInstall: spec/requestId must be declared before the first try so the
  // second try can read them (a ReferenceError there was swallowed by catch).
  const ciStart = CLIENT_SRC.indexOf('async function confirmInstall()')
  const ci = CLIENT_SRC.slice(ciStart, CLIENT_SRC.indexOf('async function cancelInstall()', ciStart))
  assert.ok(ciStart > 0, 'confirmInstall found')
  const firstTry = ci.indexOf('try {')
  assert.ok(firstTry > 0, 'first try found')
  for (const decl of ["let spec = ''", "let requestId = ''"]) {
    const pos = ci.indexOf(decl)
    assert.ok(pos > 0 && pos < firstTry, `${decl} must be declared before the first try`)
  }
  assert.equal((ci.match(/\bconst (spec|requestId)\b/g) || []).length, 0, 'no shadowing const spec/requestId')
  assert.match(ci, /spec = ver \? `\$\{name\}@\$\{ver\}` : name/)
  assert.match(ci, /requestId = face\.newId\(\)/)
  assert.match(ci, /await face\.install\(spec, requestId\)/)
  // PluginCard heading is the package name; category stays in the separate badge.
  assert.match(CLIENT_SRC, /const titleText = p\.name\b/)
  assert.doesNotMatch(CLIENT_SRC, /const titleText = p\.category \|\| p\.name/)
  // readmeZh paragraph keys must receive the same inline cleaning as Markdown.
  const rvStart = CLIENT_SRC.indexOf('const lines = md.split')
  const rv = CLIENT_SRC.slice(rvStart, CLIENT_SRC.indexOf('if (targets.length) translateMany', rvStart))
  const inlineClean = '.replace(/\\[([^\\]]+)\\]\\([^)]*\\)/g, \'$1\').replace(/\\*\\*/g, \'\').replace(/`/g, \'\')'
  assert.ok(rv.includes(inlineClean), 'readmeZh paragraphs must use Markdown inline-clean chain')
  assert.match(rv, /!isHeading && !isList/)
  // Old-server small categories prefer built-in 11-category labels over raw keys.
  const subStart = CLIENT_SRC.indexOf('subKeys.map(sk =>')
  const sub = CLIENT_SRC.slice(subStart, CLIENT_SRC.indexOf("h('form', { className: 'dsmm-bar'", subStart))
  assert.match(sub, /CATEGORIES\.find\(c => c\.key === sk\)/)
  assert.match(sub, /purposeLabel\(sk, isEn\(\)\)/)
  // Site-wide Chinese UI (technical terms kept as-is).
  assert.match(CLIENT_SRC, /sortStars: '星标数'/)
  assert.match(CLIENT_SRC, /homepage: '主页'/)
  assert.match(CLIENT_SRC, /opsOk: '成功', opsFail: '失败'/)
  assert.match(CLIENT_SRC, /\.map\(r => errorText\(r\)\)/)
  assert.ok(CLIENT_SRC.includes('isEn() ? `${map[cat] || map.unknown} (${detail})` : `${map[cat] || map.unknown}（${detail}）`'),
    'errorText must use ASCII parentheses in English and full-width in Chinese')
  // Detail back-restore and sticky back bar must remain intact.
  assert.match(CLIENT_SRC, /dsmm-sticky-bar.*onBack/)
  assert.match(CLIENT_SRC, /restoreState: restoreViewRef\.current/)
})
