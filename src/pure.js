// Pure logic for dsh-my-market — no DOM, no React, no Remote.
// Single source of truth: imported by tools/test-logic.mjs for unit tests,
// and inlined into lib/client.js by tools/build.mjs (DSH loader can't resolve
// relative requires, so all code must end up in one file).

// Compare two semver-ish versions (numeric parts only); true if a > b.
function versionNewer(a, b) {
  // Build metadata ('+build-1') is not a prerelease marker; strip it first.
  const sa = String(a || '').replace(/^v/i, '').split('+')[0]
  const sb = String(b || '').replace(/^v/i, '').split('+')[0]
  const pa = sa.split('-')[0].split('.').map(n => parseInt(n, 10) || 0)
  const pb = sb.split('-')[0].split('.').map(n => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) { if ((pa[i] || 0) > (pb[i] || 0)) return true; if ((pa[i] || 0) < (pb[i] || 0)) return false }
  // Same numeric core: a stable release is newer than a prerelease of that version
  // (0.3.0-rc.1 -> 0.3.0 must be offered as an update).
  const aPre = sa.includes('-'), bPre = sb.includes('-')
  return bPre && !aPre
}
function isPrereleaseVersion(v) { return String(v || '').split('+')[0].includes('-') }
function pickDefaultUpdateChoice(list, allowPre) {
  return list.find(x => !x.blocked && !x.deprecated && (allowPre || !x.prerelease))
}
function pickRegistryUpdateCandidate(list, allowPre) {
  return list.find(x => x && !x.blocked && x.bundle && !x.incompatible && !x.deprecated && (allowPre || !x.prerelease))
}

// Deterministic color index from a package name.
function hashOf(s) { let n = 0; for (let i = 0; i < (s || '').length; i++) n = (n * 31 + s.charCodeAt(i)) >>> 0; return n }
const LOGO_COLORS = [
  ['#4f8cff', '#2f6add'], ['#7b5cff', '#4f8cff'], ['#00b4a2', '#0e8f8a'],
  ['#ff7a59', '#e2543a'], ['#e0457b', '#a52f6c'], ['#f0a020', '#d97b0a'],
  ['#3fb950', '#1f8b3c'], ['#8b5cf6', '#6d3fd4'], ['#06b6d4', '#0284a8'],
]

// market-pro activeHeatScore: log10-weighted downloads + stars with power-law
// time decay on pushedAt, so old popular plugins don't dominate forever.
const DAY = 86400000
function heatScore(p, now) {
  if (!p || typeof p !== 'object') return 0
  const t0 = now === undefined ? Date.now() : now
  if (!Number.isFinite(t0)) return 0
  const dl = Math.max(0, Number(p.weekly) || 0)
  const stars = Math.max(0, Number(p.stars) || 0)
  if (!Number.isFinite(dl) || !Number.isFinite(stars)) return 0
  if ((!dl && !stars) || p.archived || p.disabled) return 0
  const pushed = p.pushedAt || p.updated || p.date
  const t = pushed ? Date.parse(pushed) : NaN
  if (!Number.isFinite(t)) return 0
  const base = Math.max(dl > 0 ? Math.log10(1 + dl) * 40 + Math.log10(1 + stars) * 10 : 0, Math.log10(1 + stars) * 18)
  const age = Math.max(0, (t0 - t) / DAY)
  const score = base / Math.pow(1 + age / 45, 1.2)
  return Number.isFinite(score) ? score : 0
}
function sortItems(list, by) {
  const a = Array.isArray(list) ? list.slice() : []
  if (by === 'name') return a.sort((x, y) => (x.name || '').localeCompare(y.name || ''))
  if (by === 'updated') return a.sort((x, y) => String(y.updated || y.date || '').localeCompare(String(x.updated || x.date || '')))
  if (by === 'active') {
    const now = Date.now()
    return a.sort((x, y) => (heatScore(y, now) - heatScore(x, now))
      || ((y.weekly || 0) - (x.weekly || 0))
      || String(y.updated || y.date || '').localeCompare(String(x.updated || x.date || ''))
      || (x.name || '').localeCompare(y.name || ''))
  }
  return a.sort((x, y) => (y.weekly || 0) - (x.weekly || 0))
}

// Error classification — maps raw errors to actionable categories.
function classifyError(ex) {
  // Merge message + code + diagnostic so a generic message doesn't hide the real cause.
  const s = String([
    ex && typeof ex === 'object' ? (ex.message || '') : '',
    ex && typeof ex === 'object' ? (ex.code || '') : '',
    ex && typeof ex === 'object' ? (ex.diagnostic || '') : '',
    typeof ex === 'string' ? ex : '',
  ].filter(Boolean).join(' ')).toLowerCase()
  if (/429|too many requests|rate.?limit|配额|配额已|mymemory warning/.test(s)) return 'quota'
  if (/401|403|permission|forbidden|management-required|gateway|权限|未授权/.test(s)) return 'permission'
  if (/timeout|timed? ?out|network|fetch failed|failed to fetch|econnrefused|enotfound|http 5|502|503|504|网络/.test(s)) return 'network'
  if (/incompatible|version|engine|不兼容|版本/.test(s)) return 'compat'
  if (/restart|重启/.test(s)) return 'restart'
  if (/already|not.bundle|not removable|not-removable|不存在|已安装/.test(s)) return 'conflict'
  if (/cancel|abort|取消/.test(s)) return 'cancelled'
  return 'unknown'
}

// looksEnglish: used to decide whether to translate / whether a translation succeeded.
function looksEnglish(s) {
  return typeof s === 'string' && /[A-Za-z]{3}/.test(s) && !/[\u4e00-\u9fff]/.test(s)
}

// DSH-ecosystem filter for npm search results.
function isDshRelated(p) {
  const name = String(p.name || '').toLowerCase()
  const short = name.split('/').pop() || name
  const kws = Array.isArray(p.keywords) ? p.keywords.map(k => String(k).toLowerCase()) : []
  const blob = `${p.name || ''} ${p.description || ''}`.toLowerCase()
  if (short.startsWith('dsh-') || short === 'dsh') return true
  // Align keyword whitelist with Host lib/index.js; keep the loose blob match
  // too so keyword-less npm results aren't falsely dropped.
  if (kws.some(k => ['dsh', 'dsh-plugin', 'deepseek-harness', 'deepseek', 'cordis'].includes(k))) return true
  if (/deepseek[ -]harness|\bdsh\b|dsh-plugin|cordis/.test(blob)) return true
  return false
}

// Normalize a Remote ChangeResult: r.ok means the CALL succeeded, not the change.
// application 'applied'/'restart-required' = real success; else failure.
function unwrapChange(ans) {
  const val = ans?.value || ans?.result || ans
  const inner = val?.result || {} // updateBundle wraps a ChangeResult in `result`
  const application = inner.application || val?.application || ans?.application || ''
  const ok = application === 'applied' || application === 'restart-required'
  const errStr = (o) => (typeof o === 'string' && o)
    || (o && typeof o === 'object' && (o.message || o.code || o.diagnostic)) || ''
  const error = errStr(ans?.error) || errStr(inner?.error) || errStr(val?.error)
    || errStr(inner) || errStr(val) || errStr(ans)
  const pendingBuilds = inner.pendingBuilds || val?.pendingBuilds || ans?.pendingBuilds || ans?.error?.pendingBuilds || []
  return { ok, application, error, pendingBuilds: Array.isArray(pendingBuilds) ? pendingBuilds : [], restart: application === 'restart-required' }
}

// Minimal synchronous MD5 (RFC 1321) for the built-in translation lookup.
function md5hex(str) {
  var K = [], X = [], i, j
  for (i = 0; i < 64; i++) K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296)
  function add32(a, b) { return (a + b) & 0xffffffff }
  function cmn(q, a, b, x, s, t) { a = add32(add32(a, q), add32(x, t)); return add32((a << s) | (a >>> (32 - s)), b) }
  function ff(a, b, c, d, x, s, t) { return cmn((b & c) | ((~b) & d), a, b, x, s, t) }
  function gg(a, b, c, d, x, s, t) { return cmn((b & d) | (c & (~d)), a, b, x, s, t) }
  function hh(a, b, c, d, x, s, t) { return cmn(b ^ c ^ d, a, b, x, s, t) }
  function ii(a, b, c, d, x, s, t) { return cmn(c ^ (b | (~d)), a, b, x, s, t) }
  function md5cycle(x, k) { var a = x[0], b = x[1], c = x[2], d = x[3]
    a = ff(a, b, c, d, k[0], 7, -680876936); d = ff(d, a, b, c, k[1], 12, -389564586); c = ff(c, d, a, b, k[2], 17, 606105819); b = ff(b, c, d, a, k[3], 22, -1044525330)
    a = ff(a, b, c, d, k[4], 7, -176418897); d = ff(d, a, b, c, k[5], 12, 1200080426); c = ff(c, d, a, b, k[6], 17, -1473231341); b = ff(b, c, d, a, k[7], 22, -45705983)
    a = ff(a, b, c, d, k[8], 7, 1770035416); d = ff(d, a, b, c, k[9], 12, -1958414417); c = ff(c, d, a, b, k[10], 17, -42063); b = ff(b, c, d, a, k[11], 22, -1990404162)
    a = ff(a, b, c, d, k[12], 7, 1804603682); d = ff(d, a, b, c, k[13], 12, -40341101); c = ff(c, d, a, b, k[14], 17, -1502002290); b = ff(b, c, d, a, k[15], 22, 1236535329)
    a = gg(a, b, c, d, k[1], 5, -165796510); d = gg(d, a, b, c, k[6], 9, -1069501632); c = gg(c, d, a, b, k[11], 14, 643717713); b = gg(b, c, d, a, k[0], 20, -373897302)
    a = gg(a, b, c, d, k[5], 5, -701558691); d = gg(d, a, b, c, k[10], 9, 38016083); c = gg(c, d, a, b, k[15], 14, -660478335); b = gg(b, c, d, a, k[4], 20, -405537848)
    a = gg(a, b, c, d, k[9], 5, 568446438); d = gg(d, a, b, c, k[14], 9, -1019803690); c = gg(c, d, a, b, k[3], 14, -187363961); b = gg(b, c, d, a, k[8], 20, 1163531501)
    a = gg(a, b, c, d, k[13], 5, -1444681467); d = gg(d, a, b, c, k[2], 9, -51403784); c = gg(c, d, a, b, k[7], 14, 1735328473); b = gg(b, c, d, a, k[12], 20, -1926607734)
    a = hh(a, b, c, d, k[5], 4, -378558); d = hh(d, a, b, c, k[8], 11, -2022574463); c = hh(c, d, a, b, k[11], 16, 1839030562); b = hh(b, c, d, a, k[14], 23, -35309556)
    a = hh(a, b, c, d, k[1], 4, -1530992060); d = hh(d, a, b, c, k[4], 11, 1272893353); c = hh(c, d, a, b, k[7], 16, -155497632); b = hh(b, c, d, a, k[10], 23, -1094730640)
    a = hh(a, b, c, d, k[13], 4, 681279174); d = hh(d, a, b, c, k[0], 11, -358537222); c = hh(c, d, a, b, k[3], 16, -722521979); b = hh(b, c, d, a, k[6], 23, 76029189)
    a = hh(a, b, c, d, k[9], 4, -640364487); d = hh(d, a, b, c, k[12], 11, -421815835); c = hh(c, d, a, b, k[15], 16, 530742520); b = hh(b, c, d, a, k[2], 23, -995338651)
    a = ii(a, b, c, d, k[0], 6, -198630844); d = ii(d, a, b, c, k[7], 10, 1126891415); c = ii(c, d, a, b, k[14], 15, -1416354905); b = ii(b, c, d, a, k[5], 21, -57434055)
    a = ii(a, b, c, d, k[12], 6, 1700485571); d = ii(d, a, b, c, k[3], 10, -1894986606); c = ii(c, d, a, b, k[10], 15, -1051523); b = ii(b, c, d, a, k[1], 21, -2054922799)
    a = ii(a, b, c, d, k[8], 6, 1873313359); d = ii(d, a, b, c, k[15], 10, -30611744); c = ii(c, d, a, b, k[6], 15, -1560198380); b = ii(b, c, d, a, k[13], 21, 1309151649)
    a = ii(a, b, c, d, k[4], 6, -145523070); d = ii(d, a, b, c, k[11], 10, -1120210379); c = ii(c, d, a, b, k[2], 15, 718787259); b = ii(b, c, d, a, k[9], 21, -343485551)
    x[0] = add32(a, x[0]); x[1] = add32(b, x[1]); x[2] = add32(c, x[2]); x[3] = add32(d, x[3]) }
  function md5blk(s) { var blks = [], i; for (i = 0; i < 64; i += 4) blks[i >> 2] = s.charCodeAt(i) + (s.charCodeAt(i + 1) << 8) + (s.charCodeAt(i + 2) << 16) + (s.charCodeAt(i + 3) << 24); return blks }
  function md51(s) { var n = s.length, state = [1732584193, -271733879, -1732584194, 271733878], i
    for (i = 64; i <= n; i += 64) md5cycle(state, md5blk(s.substring(i - 64, i)))
    s = s.substring(i - 64); var tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0], j
    for (j = 0; j < s.length; j++) tail[j >> 2] |= s.charCodeAt(j) << ((j % 4) * 8)
    tail[j >> 2] |= 0x80 << ((j % 4) * 8); if (j >= 56) { md5cycle(state, tail); tail = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] }
    tail[14] = n * 8; md5cycle(state, tail); return state }
  function rhex(n) { var s = '', j = 0, h = '0123456789abcdef'; for (; j < 4; j++) s += h.charAt((n >>> (j * 8 + 4)) & 15) + h.charAt((n >>> (j * 8)) & 15); return s }
  var x = md51(unescape(encodeURIComponent(str))), out = ''
  for (i = 0; i < x.length; i++) out += rhex(x[i])
  return out
}

// Local cache helpers for offline/weak-network fallback. Storage is injected
// (not accessed globally) so these stay pure and unit-testable.
function cacheKey(name) { return 'dsh-my-market:cache:' + name }
function readCache(storage, name, maxAgeMs) {
  try {
    const raw = storage && storage.getItem(cacheKey(name))
    if (!raw) return null
    const o = JSON.parse(raw)
    if (!o || !Array.isArray(o.items)) return null
    // A missing / non-numeric timestamp must NOT disable expiry — otherwise a
    // corrupted cache lives forever. Drop entries whose shape would crash cards.
    if (maxAgeMs && !(Number.isFinite(o.at) && (Date.now() - o.at) <= maxAgeMs)) return null
    return o.items.filter(p => p && typeof p === 'object' && typeof p.name === 'string' && p.name)
  } catch { return null }
}
function writeCache(storage, name, items) {
  try {
    if (!storage) return
    storage.setItem(cacheKey(name), JSON.stringify({ at: Date.now(), items: (items || []).slice(0, 200) }))
  } catch {}
}

// Validate a catalog object's critical shape. Returns {ok, featured, categories,
// problems}. Callers can degrade gracefully instead of silently losing features
// (e.g. missing `q` made all Discover categories collapse into one query).
function validateCatalog(cat) {
  const problems = []
  if (!cat || typeof cat !== 'object') return { ok: false, featured: [], categories: [], problems: ['not an object'] }
  const featured = Array.isArray(cat.featured) ? cat.featured.filter(p => p && typeof p.name === 'string' && p.name) : []
  const categories = Array.isArray(cat.categories) ? cat.categories.filter(c => c && typeof c.key === 'string' && c.key) : []
  if (!Array.isArray(cat.featured)) problems.push('featured missing')
  if (!Array.isArray(cat.categories)) problems.push('categories missing')
  const noQ = categories.filter(c => typeof c.q !== 'string' || !c.q).length
  if (noQ) problems.push(`${noQ} categories missing q`)
  const noAvatar = featured.filter(p => !p.avatar).length
  if (featured.length && noAvatar === featured.length) problems.push('all featured missing avatar')
  // CHANGELOG: keywords gaps are flagged as warnings (callers log problems).
  const warnings = []
  const noKeywords = featured.filter(p => !Array.isArray(p.keywords) || !p.keywords.length).length
  if (featured.length && noKeywords === featured.length) warnings.push('all featured missing keywords')
  return { ok: problems.length === 0 && warnings.length === 0, featured, categories, problems: problems.concat(warnings), warnings }
}

// ESM exports for tests. The build script strips the `export ` keyword when
// inlining these functions into the DSH client bundle.
export {
  versionNewer, isPrereleaseVersion, pickDefaultUpdateChoice, pickRegistryUpdateCandidate,
  hashOf, LOGO_COLORS, heatScore, sortItems, classifyError, looksEnglish, isDshRelated,
  unwrapChange, md5hex, validateCatalog, cacheKey, readCache, writeCache,
}
