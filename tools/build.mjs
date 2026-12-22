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
//   4. write lib/client.js + a build report
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = p => fs.readFileSync(path.join(root, p), 'utf8')
const write = (p, s) => { fs.mkdirSync(path.dirname(path.join(root, p)), { recursive: true }); fs.writeFileSync(path.join(root, p), s, 'utf8') }

// --- 0. build info (version + build time + git commit), injected into client ---
const pkg = JSON.parse(read('package.json'))
let gitCommit = ''
try {
  const { execFileSync } = await import('node:child_process')
  gitCommit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
} catch {}
const buildDate = new Date().toISOString()
const BUILD_INFO_DECL = `const __BUILD_INFO__ = ${JSON.stringify({ version: pkg.version, build: buildDate.slice(0, 16).replace('T', ' '), commit: gitCommit })};`

// --- 1. translation data ---
const tr = JSON.parse(read('i18n/translations.json'))
const trEntries = Object.entries(tr).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('\n')
const BUILTIN_TR_DECL = `const BUILTIN_TR = {\n${trEntries}\n};`

// --- 2. pure functions, stripped of ESM export ---
let pure = read('src/pure.js')
// remove the export { ... } block (multiline) and any single-line `export function/const`
pure = pure.replace(/export\s*\{[\s\S]*?\}\s*;?/g, '')
pure = pure.replace(/^export\s+/gm, '')
const PURE_INLINE = pure.trim()

// --- 3. client body: replace BUILTIN_TR decl and inject pure functions ---
let client = read('src/client.js')

// 3a. Replace the BUILTIN_TR object literal (brace-matched) with the data-driven decl.
function replaceBraced(src, marker, replacement) {
  const start = src.indexOf(marker)
  if (start < 0) throw new Error('marker not found: ' + marker)
  const open = src.indexOf('{', start)
  let depth = 0, end = -1, instr = false, esc = false
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (instr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') instr = false; continue }
    if (ch === '"') instr = true
    else if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break } }
  }
  if (end < 0) throw new Error('unbalanced braces for marker: ' + marker)
  return src.slice(0, start) + replacement + src.slice(end)
}
client = replaceBraced(client, 'const BUILTIN_TR = {', BUILTIN_TR_DECL)

// 3b. Remove duplicate pure-function definitions from the client body.
// pure.js is the single source; keep only the inlined copy.
const DEDUP_FUNCS = ['versionNewer', 'isPrereleaseVersion', 'pickDefaultUpdateChoice', 'pickRegistryUpdateCandidate',
  'hashOf', 'heatScore', 'sortItems', 'classifyError', 'looksEnglish', 'isDshRelated', 'md5hex']
function removeFunction(src, name) {
  // match `function name(` with any indentation, then brace-match its body
  const re = new RegExp('([ \\t]*)function\\s+' + name + '\\s*\\(')
  const m = re.exec(src)
  if (!m) return { src, removed: false }
  const open = src.indexOf('{', m.index)
  if (open < 0) return { src, removed: false }
  let depth = 0, end = -1, instr = false, esc = false, inComment = false
  for (let i = open; i < src.length; i++) {
    const ch = src[i], nx = src[i + 1]
    if (inComment) { if (ch === '\n') inComment = false; continue }
    if (ch === '/' && nx === '/') { inComment = true; i++; continue }
    if (instr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') instr = false; continue }
    if (ch === '"') instr = true
    else if (ch === '{') depth++
    else if (ch === '}') { depth--; if (depth === 0) { end = i + 1; break } }
  }
  if (end < 0) return { src, removed: false }
  // remove preceding comment lines that document this function (best-effort: contiguous // lines right above)
  let removeStart = m.index
  const lineStart = src.lastIndexOf('\n', m.index) + 1
  const before = src.slice(0, lineStart)
  const commentLines = before.match(/[ \t]*\/\/.*\n/g)
  if (commentLines) {
    let j = before.length
    let cnt = 0
    while (j > 0 && /[ \t]*\/\/.*\n$/.test(before.slice(0, j))) { j = before.lastIndexOf('\n', j - 1) + 1; cnt++ }
    if (cnt > 0 && cnt <= 6) removeStart = j
  }
  return { src: src.slice(0, removeStart) + src.slice(end), removed: true }
}
const removed = []
for (const fn of DEDUP_FUNCS) {
  const r = removeFunction(client, fn)
  client = r.src
  removed.push(`${fn}:${r.removed ? 'ok' : 'NOT_FOUND'}`)
}

// 3c. Remove duplicate constant defs that come from pure.js (LOGO_COLORS, DAY).
//     LOGO_COLORS is a multi-line array; DAY is a single-line scalar. Use bracket
//     matching for the array, line match for the scalar.
function removeConst(src, name, bracket) {
  const re = new RegExp('[ \\t]*const\\s+' + name + '\\s*=\\s*')
  const m = re.exec(src)
  if (!m) return { src, removed: false }
  if (!bracket) {
    // scalar: remove to end of line
    const end = src.indexOf('\n', m.index)
    return { src: src.slice(0, m.index) + src.slice(end + 1), removed: true }
  }
  // array: match from '[' to matching ']'
  const open = src.indexOf('[', m.index)
  let depth = 0, end = -1
  for (let i = open; i < src.length; i++) {
    if (src[i] === '[') depth++
    else if (src[i] === ']') { depth--; if (depth === 0) { end = i + 1; break } }
  }
  if (end < 0) return { src, removed: false }
  // include trailing semicolon
  if (src[end] === ';') end++
  return { src: src.slice(0, m.index) + src.slice(end), removed: true }
}
for (const [cname, bracket] of [['LOGO_COLORS', true], ['DAY', false]]) {
  const r = removeConst(client, cname, bracket)
  client = r.src
  removed.push(`${cname}:${r.removed ? 'ok' : 'NOT_FOUND'}`)
}

// 3d. Inject pure functions right after the factory opening (before first const React usage
// is fine since functions are hoisted; place after `let faceRef = null`).
const anchor = 'let faceRef = null'
if (client.indexOf(anchor) < 0) throw new Error('inject anchor not found')
client = client.replace(anchor, anchor + '\n\n    // === inlined pure.js (generated by tools/build.mjs) ===\n' + PURE_INLINE + '\n    // === end pure.js ===')

// 3e. Inject build info right after the loader opens (before BUILD_INFO is used).
const infoAnchor = "factory(require) {"
if (client.indexOf(infoAnchor) < 0) throw new Error('build info anchor not found')
client = client.replace(infoAnchor, infoAnchor + '\n    ' + BUILD_INFO_DECL)

// --- 4. write output + report ---
write('lib/client.js', client)
const report = [
  'dsh-my-market build report',
  '  translations: ' + Object.keys(tr).length + ' entries',
  '  pure funcs inlined: ' + PURE_INLINE.length + ' chars',
  '  dedup: ' + removed.join(', '),
  '  output lib/client.js: ' + Buffer.byteLength(client, 'utf8') + ' bytes',
].join('\n')
write('tools/build-report.txt', report)
console.log(report)
