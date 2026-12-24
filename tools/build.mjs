// Build dsh-my-market's single-file client bundle from sources.
// DSH's __ModuleLoader__ require() only resolves built-in modules (e.g. 'react'),
// so all source must be concatenated into one lib/client.js at build time.
//
//   node tools/build.mjs
//
// Steps:
//   1. i18n/translations.json -> `const BUILTIN_TR = {...}` (translation data externalized)
//   2. src/pure.js -> strip `export`, inline pure functions (single source of truth)
//   3. src/client.js -> strip duplicate pure-function defs, splice in generated code
//   4. write lib/client.js + assert syntax with `node --check` + write a build report
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = p => fs.readFileSync(path.join(root, p), 'utf8')
const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), s, 'utf8') }

// Fail loudly instead of silently writing a broken bundle.
function assertOnce(src, marker, label) {
  const count = src.split(marker).length - 1
  if (count !== 1) throw new Error(`${label}: expected exactly 1 occurrence of ${JSON.stringify(marker)}, found ${count}`)
  return src.indexOf(marker)
}

// Scan from an opening brace/bracket to its matching close, skipping strings,
// template literals, comments and regex literals (whose {n} quantifiers are not
// structural brackets). Returns the index just after the closing char, or -1.
function matchingClose(src, open, openCh, closeCh) {
  let depth = 0
  let quote = '', esc = false, lineComment = false, blockComment = false, regex = false, inClass = false
  let prev = ''
  for (let i = open; i < src.length; i++) {
    const ch = src[i], nx = src[i + 1]
    if (lineComment) { if (ch === '\n') lineComment = false; continue }
    if (blockComment) { if (ch === '*' && nx === '/') { blockComment = false; i++ } continue }
    if (quote) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (regex) {
      if (esc) { esc = false; continue }
      if (ch === '\\') { esc = true; continue }
      if (ch === '[') inClass = true
      else if (ch === ']') inClass = false
      else if (ch === '/' && !inClass) regex = false
      continue
    }
    if (ch === '/' && nx === '/') { lineComment = true; i++; continue }
    if (ch === '/' && nx === '*') { blockComment = true; i++; continue }
    if (ch === '"' || ch === "'" || ch === '`') { quote = ch; continue }
    // A '/' starts a regex literal after an operator / keyword, not after a value.
    if (ch === '/' && (/[=(,:!?&|;[{]/.test(prev) || /(?:^|[^A-Za-z0-9_$])(return|case|throw|typeof|in|of)$/.test(src.slice(Math.max(0, i - 12), i)))) {
      regex = true; prev = '/'; continue
    }
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) return i + 1
    }
    if (!/\s/.test(ch)) prev = ch
  }
  return -1
}

// --- 0. build info (version + UTC build time + git commit), injected into client ---
const pkg = JSON.parse(read('package.json'))
let gitCommit = ''
try {
  gitCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
} catch {}
const buildDate = new Date().toISOString() // always UTC (ISO 8601 'Z')
const BUILD_INFO_DECL = `const __BUILD_INFO__ = ${JSON.stringify({ version: pkg.version, build: buildDate.slice(0, 16).replace('T', ' ') + ' UTC', commit: gitCommit })};`

// --- 0b. semantic category taxonomy (shared with deploy-server/refresh.py) ---
const categoryRules = JSON.parse(read('deploy-server/categories.json'))
const CATEGORY_RULES_DECL = `const CATEGORY_RULES = ${JSON.stringify(categoryRules)};`

// --- 1. translation data ---
const tr = JSON.parse(read('i18n/translations.json'))
const trEntries = Object.entries(tr).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('\n')
const BUILTIN_TR_DECL = `const BUILTIN_TR = {\n${trEntries}\n};`

// --- 2. pure functions, stripped of ESM export ---
const rawPure = read('src/pure.js')
const exportBlock = rawPure.match(/export\s*\{([\s\S]*?)\}\s*;?/)
if (!exportBlock) throw new Error('src/pure.js: export { ... } block not found')
const EXPORT_NAMES = exportBlock[1].split(',').map(s => s.trim().split(/\s+as\s+/).pop().trim()).filter(Boolean)
if (!EXPORT_NAMES.length) throw new Error('src/pure.js: export list is empty')

const fnDeclRe = name => new RegExp('(^|\\n)[ \\t]*function\\s+' + name + '\\s*\\(', 'g')
const constDeclRe = name => new RegExp('(^|\\n)[ \\t]*const\\s+' + name + '\\s*=', 'g')
const countDecl = (src, re) => (src.match(re) || []).length

// Dedup list is derived from src/pure.js's export list (plus non-exported pure
// constants such as DAY), so adding a helper to pure.js automatically covers it.
const DEDUP_FUNCS = [], DEDUP_CONSTS = []
for (const name of EXPORT_NAMES) {
  if (countDecl(rawPure, fnDeclRe(name))) DEDUP_FUNCS.push(name)
  else if (countDecl(rawPure, constDeclRe(name))) DEDUP_CONSTS.push(name)
  else throw new Error('src/pure.js: exported name has no function/const declaration: ' + name)
}
for (const m of rawPure.matchAll(/^const\s+([A-Za-z_$][\w$]*)\s*=/gm)) {
  if (!DEDUP_CONSTS.includes(m[1])) DEDUP_CONSTS.push(m[1])
}

let pure = rawPure
pure = pure.replace(/export\s*\{[\s\S]*?\}\s*;?/g, '')
pure = pure.replace(/^export\s+/gm, '')
const PURE_INLINE = pure.trim()

// --- 3. client body: replace BUILTIN_TR decl and inject pure functions ---
let client = read('src/client.js')
// Normalize EOLs to LF so line-boundary scans behave identically on CRLF
// checkouts (Windows) and LF-only clones (Linux/macOS/CI).
client = client.replace(/\r\n/g, '\n')

// 3a. Replace the BUILTIN_TR object literal (brace-matched) with the data-driven decl.
function replaceBraced(src, marker, replacement) {
  const start = assertOnce(src, marker, 'replaceBraced')
  const open = src.indexOf('{', start)
  if (open < 0) throw new Error('unbalanced braces for marker: ' + marker)
  const end = matchingClose(src, open, '{', '}')
  if (end < 0) throw new Error('unbalanced braces for marker: ' + marker)
  return src.slice(0, start) + replacement + src.slice(end)
}
client = replaceBraced(client, 'const BUILTIN_TR = {', BUILTIN_TR_DECL)

// 3b. Remove duplicate pure-function definitions from the client body.
// pure.js is the single source; keep only the inlined copy.
function removeFunction(src, name) {
  const re = fnDeclRe(name)
  const matches = [...src.matchAll(re)]
  if (!matches.length) throw new Error(`removeFunction(${name}): NOT_FOUND in src/client.js`)
  if (matches.length > 1) throw new Error(`removeFunction(${name}): expected 1 definition, found ${matches.length}`)
  const m = matches[0]
  const open = src.indexOf('{', m.index)
  if (open < 0) throw new Error(`removeFunction(${name}): unbalanced braces (no opening brace)`)
  const end = matchingClose(src, open, '{', '}')
  if (end < 0) throw new Error(`removeFunction(${name}): unbalanced braces (no closing brace)`)
  // Remove preceding comment lines that document this function (contiguous //
  // lines right above), scanning backwards with j strictly decreasing.
  let removeStart = m.index
  const lineStart = src.lastIndexOf('\n', m.index) + 1
  let j = lineStart
  let cnt = 0
  while (j > 0) {
    const prevStart = src.lastIndexOf('\n', j - 2) + 1
    if (!/^[ \t]*\/\//.test(src.slice(prevStart, j - 1))) break
    j = prevStart // strictly less than j, so this loop always terminates
    cnt++
    if (cnt > 6) break
  }
  if (cnt > 0 && cnt <= 6) removeStart = j
  return src.slice(0, removeStart) + src.slice(end)
}

// 3c. Remove duplicate constant defs that come from pure.js (LOGO_COLORS, DAY).
function removeConst(src, name, bracket) {
  const m = constDeclRe(name).exec(src)
  if (!m) throw new Error(`removeConst(${name}): NOT_FOUND in src/client.js`)
  if (!bracket) {
    // m.index points at the leading newline captured by constDeclRe, so search
    // for the line end strictly after the matched declaration prefix; keep the
    // previous line's newline by deleting from lineStart (= m.index + 1).
    const start = m.index + m[0].length
    const end = src.indexOf('\n', start)
    if (end < 0) throw new Error(`removeConst(${name}): no line end`)
    const lineStart = m.index + 1
    return src.slice(0, lineStart) + src.slice(end + 1)
  }
  const openCh = bracket
  const closeCh = bracket === '[' ? ']' : bracket === '{' ? '}' : ')'
  const open = src.indexOf(openCh, m.index)
  if (open < 0) throw new Error(`removeConst(${name}): unbalanced ${openCh}${closeCh}`)
  let end = matchingClose(src, open, openCh, closeCh)
  if (end < 0) throw new Error(`removeConst(${name}): unbalanced ${openCh}${closeCh}`)
  if (src[end] === ';') end++
  return src.slice(0, m.index) + src.slice(end)
}

const removed = []
for (const fn of DEDUP_FUNCS) {
  if (countDecl(client, fnDeclRe(fn))) {
    client = removeFunction(client, fn)
    removed.push(`${fn}:ok`)
  } else removed.push(`${fn}:absent`)
}
for (const cname of DEDUP_CONSTS) {
  const cm = constDeclRe(cname).exec(client)
  if (!cm) { removed.push(`${cname}:absent`); continue }
  const openIdx = client.indexOf('=', cm.index)
  const afterEq = client.slice(openIdx + 1).match(/^\s*([\[{(])/)
  const bracket = afterEq ? afterEq[1] : null // null = scalar constant (e.g. DAY)
  client = removeConst(client, cname, bracket)
  removed.push(`${cname}:ok`)
}
// No duplicate definition may survive before inlining pure.js.
for (const fn of DEDUP_FUNCS) {
  if (countDecl(client, fnDeclRe(fn))) throw new Error(`duplicate definition survived: function ${fn}`)
}
for (const cname of DEDUP_CONSTS) {
  if (countDecl(client, constDeclRe(cname))) throw new Error(`duplicate definition survived: const ${cname}`)
}

// 3d. Inject pure functions right after the factory opening (before first const React usage
// is fine since functions are hoisted; place after `let faceRef = null`).
const anchor = 'let faceRef = null'
assertOnce(client, anchor, 'inject anchor')
// Callback replacement so `$&`/`$'`/`` $` `` in pure.js are never interpreted.
client = client.replace(anchor, () => anchor + '\n\n    // === inlined pure.js (generated by tools/build.mjs) ===\n' + PURE_INLINE + '\n    // === end pure.js ===')

// 3e. Inject build info right after the loader opens (before BUILD_INFO is used).
const infoAnchor = 'factory(require) {'
assertOnce(client, infoAnchor, 'build info anchor')
client = client.replace(infoAnchor, () => infoAnchor + '\n    ' + BUILD_INFO_DECL + '\n    ' + CATEGORY_RULES_DECL)

// --- 4. write output + syntax assertion + report ---
const outFile = path.join(root, 'lib/client.js')
// Write to a temp file first so a failed syntax check never deletes the last good build.
const tmpFile = outFile + '.check.mjs' // keep .js/.mjs extension so node --check knows the format
write('lib/client.js.check.mjs', client)
try {
  execFileSync(process.execPath, ['--check', tmpFile], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
  fs.renameSync(tmpFile, outFile)
} catch (e) {
  try { fs.unlinkSync(tmpFile) } catch {}
  throw new Error('lib/client.js failed node --check:\n' + (e.stderr || e.message))
}
const report = [
  'dsh-my-market build report',
  '  translations: ' + Object.keys(tr).length + ' entries',
  '  pure funcs inlined: ' + PURE_INLINE.length + ' chars',
  '  dedup: ' + removed.join(', '),
  '  syntax: node --check ok',
  '  output lib/client.js: ' + Buffer.byteLength(client, 'utf8') + ' bytes',
].join('\n')
write('tools/build-report.txt', report)
console.log(report)
