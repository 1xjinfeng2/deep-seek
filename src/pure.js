// Pure logic for dsh-my-market — no DOM, no React, no Remote.
// Single source of truth: imported by tools/test-logic.mjs for unit tests,
// and inlined into lib/client.js by tools/build.mjs (DSH loader can't resolve
// relative requires, so all code must end up in one file).

// Compare two semver-ish versions (numeric parts only); true if a > b.
function numOr0(v) {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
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
  if (aPre && bPre) {
    // Semver prerelease precedence: numeric identifiers compare numerically,
    // numeric < alphanumeric, alphanumeric lexicographically, more fields > fewer.
    const ta = sa.slice(sa.indexOf('-') + 1).split('.')
    const tb = sb.slice(sb.indexOf('-') + 1).split('.')
    for (let i = 0; i < Math.min(ta.length, tb.length); i++) {
      const x = ta[i], y = tb[i]
      if (x === y) continue
      const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y)
      if (nx && ny) return Number(x) > Number(y)
      if (nx !== ny) return nx  // numeric identifier has lower precedence than non-numeric
      return x > y
    }
    return ta.length > tb.length
  }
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
  if (by === 'updated') return a.sort((x, y) => String(y.updated || y.pushedAt || y.date || '').localeCompare(String(x.updated || x.pushedAt || x.date || '')))
  if (by === 'stars') return a.sort((x, y) => (numOr0(y.stars) - numOr0(x.stars))
    || (numOr0(y.weekly) - numOr0(x.weekly))
    || String(y.updated || y.pushedAt || y.date || '').localeCompare(String(x.updated || x.pushedAt || x.date || ''))
    || (x.name || '').localeCompare(y.name || ''))
  if (by === 'compat') return a.sort((x, y) => (compatScore(y) - compatScore(x))
    || (numOr0(y.weekly) - numOr0(x.weekly))
    || String(y.updated || y.pushedAt || y.date || '').localeCompare(String(x.updated || x.pushedAt || x.date || ''))
    || (x.name || '').localeCompare(y.name || ''))
  if (by === 'active') {
    const now = Date.now()
    return a.sort((x, y) => (heatScore(y, now) - heatScore(x, now))
      || (numOr0(y.weekly) - numOr0(x.weekly))
      || String(y.updated || y.pushedAt || y.date || '').localeCompare(String(x.updated || x.pushedAt || x.date || ''))
      || (x.name || '').localeCompare(y.name || ''))
  }
  return a.sort((x, y) => numOr0(y.weekly) - numOr0(x.weekly))
}

// Honest compatibility signal from declared metadata only: never claims a plugin
// works on the current DSH just because it carries a dsh- prefix.
function compatScore(p) {
  if (!p || typeof p !== 'object') return 0
  let s = 0
  if (isDshRelated(p)) s += 40
  const eng = p.dshEngine || p.engines?.dsh || p.dshVersion || ''
  if (typeof eng === 'string' && eng.trim()) s += 30
  if (verifiedInfoOf(p).verified) s += 10
  return s
}

// Maintenance lifecycle from publish/update timestamps (>365d stale, >180d aging).
// Unknown timestamps return 'unknown' — never guess "active" from missing data.
function lifecycleOf(pushedAt, updated, now) {
  const t0 = now === undefined ? Date.now() : now
  if (!Number.isFinite(t0)) return 'unknown'
  const candidates = [pushedAt, updated].filter(x => typeof x === 'string' && x.trim())
  let ts = NaN
  for (const c of candidates) {
    const n = Date.parse(c)
    if (Number.isFinite(n)) { ts = n; break }
  }
  if (!Number.isFinite(ts)) return 'unknown'
  const days = (t0 - ts) / DAY
  if (days < -1) return 'unknown' // future timestamp: don't claim freshness
  if (days > 365) return 'stale'
  if (days > 180) return 'aging'
  return 'active'
}

// Purpose taxonomy is the SAME as the server's semantic category taxonomy
// (injected at build time from deploy-server/categories.json). No second regex
// vocabulary: cards, Discover filters and server categories always agree.
const PURPOSES = (typeof CATEGORY_RULES !== 'undefined' && CATEGORY_RULES && Array.isArray(CATEGORY_RULES.categories))
  ? CATEGORY_RULES.categories.map(c => ({ key: c.key, zh: c.zh, en: c.en }))
  : []
const CATEGORY_TO_PURPOSE = Object.fromEntries(PURPOSES.map(c => [c.key, c.key]))
// Weighted semantic classification shared with deploy-server/refresh.py.
// rules = CATEGORY_RULES (injected at build time); returns best key or ''.
function classifyByRules(p, rules) {
  if (!p || typeof p !== 'object' || !rules || !Array.isArray(rules.categories)) return ''
  if (typeof p.category === 'string' && p.category.trim()) return p.category.trim()
  const name = String(p.name || '').toLowerCase()
  const desc = String(p.description || '').toLowerCase()
  const kws = Array.isArray(p.keywords) ? p.keywords.filter(k => typeof k === 'string').join(' ').toLowerCase() : ''
  const w = rules.weights || {}
  const sw = w.strong || { name: 10, keywords: 6, description: 4 }
  const mw = w.mid || { name: 5, keywords: 3, description: 2 }
  const threshold = Number(rules.threshold) || 5
  let best = '', bestScore = 0
  for (const c of rules.categories) {
    let score = 0
    for (const [tier, weights] of [['strong', sw], ['mid', mw]]) {
      for (const raw of (c[tier] || [])) {
        if (typeof raw !== 'string' || !raw) continue
        const word = raw.toLowerCase()
        if (name.includes(word)) score += weights.name || 0
        else if (kws.includes(word)) score += weights.keywords || 0
        else if (desc.includes(word)) score += weights.description || 0
      }
    }
    if (score >= threshold && score > bestScore) { best = c.key; bestScore = score }
  }
  return best
}
function purposesOf(p) {
  const rules = typeof CATEGORY_RULES !== 'undefined' ? CATEGORY_RULES : null
  if (!p || typeof p !== 'object' || !rules || !Array.isArray(rules.categories)) return []
  const raw = classifyByRules(p, rules)
  // Unclassified plugins land in the valid `other` purpose (matching subcategoryOf),
  // so never produce an empty pill; an unrecognized category label yields [].
  if (!raw) return ['other']
  const key = subKeyOf(raw, rules)
  return key ? [key] : []
}
function primaryPurposeOf(p) { return purposesOf(p)[0] || '' }
function purposeLabel(key, en) {
  const x = PURPOSES.find(v => v.key === key)
  return x ? (en ? x.en : x.zh) : ''
}

// Two-level taxonomy: big groups are derived from CATEGORY_RULES.groups (the
// same categories.json injected into the server), so client and server can
// never disagree about which small category belongs to which big group.
const GROUPS = (typeof CATEGORY_RULES !== 'undefined' && CATEGORY_RULES && Array.isArray(CATEGORY_RULES.groups))
  ? CATEGORY_RULES.groups.filter(g => g && typeof g.key === 'string' && g.key).map(g => ({
      key: g.key, zh: g.zh, en: g.en,
      subcategories: Array.isArray(g.subcategories) ? g.subcategories.slice() : [],
      q: typeof g.q === 'string' ? g.q : '',
    }))
  : []
const SUB_TO_GROUP = Object.create(null)
const GROUP_BY_KEY = Object.create(null)
for (const g of GROUPS) {
  for (const k of [g.key, g.zh, g.en]) {
    const s = typeof k === 'string' ? k.trim().toLowerCase() : ''
    if (s) GROUP_BY_KEY[s] = g.key
  }
  for (const s of g.subcategories) {
    const k = typeof s === 'string' ? s.trim().toLowerCase() : ''
    if (k) SUB_TO_GROUP[k] = g.key
  }
}
// The group that owns `other` is the fallback for any unclassified plugin.
const FALLBACK_GROUP = (() => {
  const g = GROUPS.find(x => x.subcategories.includes('other')) || GROUPS[GROUPS.length - 1]
  return g ? g.key : 'automation'
})()
function groupOfSubcategory(subKey) {
  const k = typeof subKey === 'string' ? subKey.trim().toLowerCase() : ''
  if (k && SUB_TO_GROUP[k]) return SUB_TO_GROUP[k]
  if (k && GROUP_BY_KEY[k]) return GROUP_BY_KEY[k]
  return FALLBACK_GROUP
}
// Normalize a raw category (small-category key/zh/en label, or big-group
// key/zh/en label) to a small-category key. '' means invalid / unmatched.
function subKeyOf(raw, rules) {
  const r = rules || (typeof CATEGORY_RULES !== 'undefined' ? CATEGORY_RULES : null)
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : ''
  if (!s || !r || !Array.isArray(r.categories)) return ''
  const byLabel = Object.create(null)
  for (const c of r.categories) {
    if (!c || typeof c.key !== 'string' || !c.key.trim()) continue
    const key = c.key.trim()
    byLabel[key.toLowerCase()] = key
    if (typeof c.zh === 'string' && c.zh.trim()) byLabel[c.zh.trim().toLowerCase()] = key
    if (typeof c.en === 'string' && c.en.trim()) byLabel[c.en.trim().toLowerCase()] = key
  }
  if (byLabel[s]) return byLabel[s]
  // A big-group key/label maps to that group's first small category, so
  // groupOf({category:'ai'}) === groupOfSubcategory('ai') === 'ai'.
  const gk = GROUP_BY_KEY[s]
  if (gk) {
    const g = GROUPS.find(x => x.key === gk)
    return (g && g.subcategories[0]) || 'other'
  }
  return ''
}
// Resolve a plugin to its small-category key: explicit category (key or zh/en
// label, including a big-group label) wins, otherwise semantic rules decide.
// Unmatched plugins land in `other` so they are never dropped from Discover.
function subcategoryOf(p, rules) {
  const r = rules || (typeof CATEGORY_RULES !== 'undefined' ? CATEGORY_RULES : null)
  if (!p || typeof p !== 'object' || !r || !Array.isArray(r.categories)) return 'other'
  const raw = classifyByRules(p, r)
  if (!raw) return 'other'
  return subKeyOf(raw, r) || 'other'
}
function groupOf(p) {
  const rules = typeof CATEGORY_RULES !== 'undefined' ? CATEGORY_RULES : null
  return groupOfSubcategory(subcategoryOf(p, rules))
}

// Verification provenance: verified is a directory/registry signal, never an
// official DSH endorsement unless the data itself explicitly says so.
// A string "verified" value is only a checkable source when it is an actual
// provenance label — never 'false'/'0'/'no'/'off' or similar negative tokens.
const VERIFIED_NEGATIVE = /^(?:false|true|yes|1|0|no|off|on|none|null|undefined|未验证|已验证|是|否)$/i
function verifiedSourceText(s) {
  if (typeof s !== 'string') return ''
  const t = s.trim()
  return t && !VERIFIED_NEGATIVE.test(t) ? t : ''
}
function verifiedFlagOf(v) {
  if (v === true) return true
  if (v === false || v == null) return false
  if (typeof v === 'number') return v === 1
  if (typeof v === 'string') return Boolean(verifiedSourceText(v))
  return false
}
// Strictly separate a checkable source from a mere audit note: only an explicit
// source earns "✓ 已验证". An audit note alone is reported as `audit` with
// verified:false so the UI cannot fabricate a curated provenance.
function verifiedInfoOf(p) {
  if (!p || typeof p !== 'object') return { verified: false, source: '', audit: '' }
  const source = verifiedSourceText(p.verifiedBy)
    || verifiedSourceText(p.verifiedSource)
    || verifiedSourceText(p.verified)
  const audit = typeof p.audit === 'string' ? p.audit
    : typeof p.verifiedNote === 'string' ? p.verifiedNote : ''
  return { verified: Boolean(source), source, audit }
}
// Collect explicit provenance from a flat list of normalized items (third-party
// indexes): no default/curated source is invented for items without one.
function verifiedNamesFromItems(items) {
  const out = new Map()
  for (const p of Array.isArray(items) ? items : []) {
    if (!p || !p.name) continue
    const info = verifiedInfoOf(p)
    if (info.verified && info.source && !out.has(p.name)) out.set(p.name, info.source)
  }
  return out
}
// Extract verified names from catalog.verified / catalog.registry (arrays of
// strings or objects, or key->value maps) and verified entries in featured/items.
function verifiedNamesOf(cat) {
  const out = new Map()
  if (!cat || typeof cat !== 'object') return out
  const add = (x, defSource) => {
    if (typeof x === 'string') {
      const n = x.trim()
      if (n) out.set(n, out.get(n) || defSource)
      return
    }
    if (!x || typeof x !== 'object') return
    const n = typeof x.name === 'string' ? x.name.trim() : (typeof x.packageName === 'string' ? x.packageName.trim() : '')
    if (!n || x.verified === false || (typeof x.verified === 'string' && !verifiedFlagOf(x.verified))) return
    const src = verifiedSourceText(x.verifiedBy)
      || verifiedSourceText(x.verifiedSource)
      || verifiedSourceText(x.verified)
      || defSource
    out.set(n, out.get(n) || src)
  }
  for (const [field, defSource] of [['verified', '社区登记清单'], ['registry', '社区登记表']]) {
    const v = cat[field]
    if (Array.isArray(v)) for (const item of v) add(item, defSource)
    else if (v && typeof v === 'object') {
      for (const [k, val] of Object.entries(v)) {
        if (verifiedFlagOf(val)) add(k, verifiedSourceText(val) || defSource)
        else if (val && typeof val === 'object') add({ ...val, name: val.name || k }, defSource)
      }
    }
  }
  for (const key of ['featured', 'items']) {
    if (Array.isArray(cat[key])) for (const item of cat[key]) if (item && verifiedFlagOf(item.verified)) add(item, '目录条目')
  }
  if (Array.isArray(cat.categories)) {
    for (const c of cat.categories) if (c && Array.isArray(c.items)) {
      for (const item of c.items) if (item && verifiedFlagOf(item.verified)) add(item, '目录条目')
    }
  }
  return out
}

// Safe search text splitting: returns [{text, hit}] so UI can render <mark>
// nodes via createElement. Never uses innerHTML.
function searchParts(text, terms) {
  const s = String(text == null ? '' : text)
  const list = (Array.isArray(terms) ? terms : []).map(x => String(x || '').trim()).filter(Boolean)
  if (!s || !list.length) return [{ text: s, hit: false }]
  const uniq = Array.from(new Set(list.map(x => x.toLowerCase()))).sort((a, b) => b.length - a.length)
  const esc = uniq.map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  let re
  try { re = new RegExp('(' + esc.join('|') + ')', 'gi') } catch { return [{ text: s, hit: false }] }
  return s.split(re).filter(part => part !== '').map(part => ({ text: part, hit: uniq.includes(part.toLowerCase()) }))
}
function matchesTerms(text, terms) {
  const s = String(text == null ? '' : text).toLowerCase()
  const list = (Array.isArray(terms) ? terms : []).map(x => String(x || '').trim().toLowerCase()).filter(Boolean)
  return list.every(term => s.includes(term))
}
// Combined client-side filter: purposes (OR), verified, lifecycle, keywords (AND).
function filterDiscover(items, opts) {
  const o = opts || {}
  const purposes = Array.isArray(o.purposes) ? o.purposes : []
  const terms = Array.isArray(o.terms) ? o.terms : []
  return (Array.isArray(items) ? items : []).filter(p => {
    if (!p || !p.name) return false
    if (purposes.length) {
      // Cards show exactly one purpose pill (primaryPurposeOf); filter by the
      // same primary purpose so results always match what the card displays.
      if (!purposes.includes(primaryPurposeOf(p))) return false
    }
    if (o.verifiedOnly && !verifiedInfoOf(p).verified) return false
    if (o.lifecycle && o.lifecycle !== 'all') {
      if (lifecycleOf(p.pushedAt, p.updated) !== o.lifecycle) return false
    }
    if (terms.length) {
      const blob = [p.name, p.description, p.category, p.audit, p.verifiedBy,
        ...purposesOf(p).map(k => purposeLabel(k, false)),
        ...(Array.isArray(p.keywords) ? p.keywords : [])].filter(Boolean).join(' ')
      if (!matchesTerms(blob, terms)) return false
    }
    return true
  })
}

// Unified redaction for diagnostic reports / operation logs. Scrubs URL
// credentials, tokens, server addresses and internal IPs from any free text.
function redactSensitive(v) {
  let s = String(v == null ? '' : v)
  // scheme://user:secret@host -> scheme://***@host
  s = s.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1***@')
  // Authorization: Bearer <token> (handle the Bearer prefix before generic key rules)
  s = s.replace(/(\bauthorization\s*[:=]\s*)bearer\s+[^\s,;&)\]}]+/gi, '$1Bearer ***')
  // token/password/api-key/authorization assignments (quoted or bare)
  s = s.replace(/\b(bearer|token|password|passwd|api[_-]?key|authorization|secret|access[_-]?key|private[_-]?key)\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;&)\]}]+)/gi, '$1=***')
  // query-string credentials
  s = s.replace(/([?&](?:token|password|api[_-]?key|key|secret|auth)=)([^&\s]+)/gi, '$1***')
  // any http(s) registry / server URL
  s = s.replace(/\bhttps?:\/\/[^\s<>"'`,;)\]}]+/gi, 'http(s)://[server]')
  // bare localhost / internal IPs (10.x, 172.16-31.x, 192.168.x, 127.x) with optional port
  s = s.replace(/\b(?:localhost|127\.0\.0\.1|(?:10|192\.168)\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})(?::\d{1,5})?\b/gi, '[server]')
  return s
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
  if (typeof s !== 'string' || !/[A-Za-z]{3}/.test(s)) return false
  const zh = (s.match(/[\u4e00-\u9fff]/g) || []).length
  if (!zh) return true
  // English-dominant bilingual descriptions (e.g. "Visual plugin market ... · DSH 可视化插件市场")
  // still need translation — the leading English is what the user sees first.
  const en = (s.match(/[A-Za-z]/g) || []).length
  const words = (s.match(/\b[A-Za-z]{3,}\b/g) || []).length
  return en > zh * 2 && words >= 4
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
    // A future timestamp (clock skew) must not bypass expiry either.
    if (maxAgeMs) {
      const now = Date.now()
      if (!(Number.isFinite(o.at) && o.at <= now && now - o.at <= maxAgeMs)) return null
    }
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
  numOr0, versionNewer, isPrereleaseVersion, pickDefaultUpdateChoice, pickRegistryUpdateCandidate,
  hashOf, LOGO_COLORS, heatScore, sortItems, classifyError, looksEnglish, isDshRelated,
  unwrapChange, md5hex, validateCatalog, cacheKey, readCache, writeCache,
  compatScore, lifecycleOf, PURPOSES, CATEGORY_TO_PURPOSE, GROUPS, FALLBACK_GROUP,
  classifyByRules, purposesOf, primaryPurposeOf, purposeLabel,
  groupOfSubcategory, subcategoryOf, groupOf,
  verifiedSourceText, verifiedFlagOf, verifiedInfoOf, verifiedNamesFromItems,
  verifiedNamesOf, redactSensitive, searchParts, matchesTerms, filterDiscover,
}
