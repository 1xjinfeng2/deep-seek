#!/usr/bin/env node
// Community registry validator — Node.js built-ins only, no third-party packages.
// Usage: node tools/validate-registry.mjs [--json] [--help]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const REGISTRY = path.join(ROOT, 'registry')
const SCHEMA_PATH = path.join(REGISTRY, 'schema.json')
const VERIFIED_PATH = path.join(REGISTRY, 'verified.json')
const PLUGINS_DIR = path.join(REGISTRY, 'plugins')
const CATEGORIES_PATH = path.join(ROOT, 'deploy-server', 'categories.json')

const args = process.argv.slice(2)
const HELP = args.includes('--help') || args.includes('-h')
const JSON_OUT = args.includes('--json')
const UNKNOWN_ARGS = args.filter(a => a !== '--json' && a !== '--help' && a !== '-h')

const USAGE = '用法：node tools/validate-registry.mjs [--json] [--help]\n  --json   输出 JSON 汇总\n  --help   显示本帮助'

if (HELP) {
  console.log(USAGE)
  process.exit(0)
}
if (UNKNOWN_ARGS.length > 0) {
  const message = `未知参数：${UNKNOWN_ARGS.join(' ')}。${USAGE}`
  if (JSON_OUT) {
    process.stdout.write(JSON.stringify({ ok: false, errors: [{ file: 'tools/validate-registry.mjs', message }] }, null, 2) + '\n')
  } else {
    console.error(message)
  }
  process.exit(1)
}

// Plugins that were removed / must never be presented as verified. Applies to both
// registry/verified.json and manifest ids.
const BANNED_VERIFIED = ['dsh-market-pro', 'dsh-xdpool']
// Hardcoded blacklist: recursive check on every key of every manifest, independent
// of schema.json's additionalProperties (which a PR could otherwise weaken).
const DANGEROUS_KEYS = new Set([
  'script', 'scripts', 'install', 'postinstall', 'preinstall', 'exec', 'command',
  'commands', 'hooks', 'code', 'eval', 'run', 'binary', 'payload', 'url', 'endpoints',
  '__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty',
])
const NPM_NAME_RE = /^(?:@[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?\/)?[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
const DATETIME_RE = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i
// Schema constraints required to stay intact; exact match prevents silent weakening.
// URL semantics are authoritatively enforced by checkHttpsUrl below.
const EXPECTED_URL_PATTERN = '^https://(?![^/]*@)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+(?::\\d{1,5})?(?:/[^\\s\\u0000-\\u001f\\u007f]*)?$'
const EXPECTED_ID_PATTERN = '^(?:@[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?/)?[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$'
const EXPECTED_CATEGORY_PATTERN = '^[a-z0-9][a-z0-9-]{0,31}$'
const EXPECTED_ADDEDAT_PATTERN = '^\\d{4}-\\d{2}-\\d{2}$'
const EXPECTED_TAG_PATTERN = '^[a-z0-9][a-z0-9._-]*$'
const EXPECTED_REQUIRED = ['id', 'name', 'description', 'category', 'purpose', 'verified', 'addedAt', 'tags', 'maintainers']
const VERIFIED_TOP_LEVEL = new Set(['version', 'updatedAt', 'sources', 'verified'])

const errors = []
const fail = (file, message) => errors.push({ file: relative(file), message })
const relative = (p) => path.relative(ROOT, p).split(path.sep).join('/')

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (err) {
    fail(file, `JSON 解析失败：${err.message}`)
    return null
  }
}

// Input config files must be regular files whose real path stays inside ROOT,
// so a symlink/junction cannot swap in a weakened schema or whitelist.
function readTrustedJson(file) {
  try {
    const st = fs.lstatSync(file)
    if (st.isSymbolicLink()) {
      fail(file, '输入文件不得为符号链接（含 junction）')
      return null
    }
    if (!st.isFile()) {
      fail(file, '输入文件必须是普通文件')
      return null
    }
    const real = fs.realpathSync(file)
    if (!isInside(real, ROOT)) {
      fail(file, '输入文件真实路径超出项目根目录')
      return null
    }
  } catch (err) {
    fail(file, `输入文件不可访问：${err.message}`)
    return null
  }
  return readJson(file)
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

function isInside(target, root) {
  const rel = path.relative(root, target)
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

function readCategoryKeys(file) {
  const data = readTrustedJson(file)
  if (!data) return null
  if (!isPlainObject(data) || !Array.isArray(data.categories) || data.categories.length === 0) {
    fail(file, 'categories.json categories 必须是非空数组')
    return null
  }
  const keys = new Set()
  for (const c of data.categories) {
    if (!isPlainObject(c) || typeof c.key !== 'string' || !new RegExp(EXPECTED_CATEGORY_PATTERN).test(c.key)) {
      fail(file, `categories.json 含非法小类键：${JSON.stringify(c && c.key)}`)
      continue
    }
    if (keys.has(c.key)) fail(file, `categories.json 含重复小类键：${c.key}`)
    keys.add(c.key)
  }
  if (!Array.isArray(data.groups) || data.groups.length === 0) {
    fail(file, 'categories.json groups 必须是非空数组')
  } else {
    const covered = new Set()
    for (const g of data.groups) {
      if (!isPlainObject(g) || typeof g.key !== 'string' || !Array.isArray(g.subcategories)) {
        fail(file, 'categories.json 每个 group 必须含 key 与 subcategories 数组')
        continue
      }
      for (const s of g.subcategories) {
        if (typeof s !== 'string' || !keys.has(s)) {
          fail(file, `categories.json group "${g.key}" 含未在小类中定义的子分类：${JSON.stringify(s)}`)
        } else if (covered.has(s)) {
          fail(file, `categories.json 小类 "${s}" 被多个 group 重复归类`)
        } else {
          covered.add(s)
        }
      }
    }
    for (const k of keys) {
      if (!covered.has(k)) fail(file, `categories.json 小类 "${k}" 未被任何 group 收录`)
    }
  }
  return keys
}

function validateSchemaGuard(schema, categoryKeys) {
  if (!isPlainObject(schema)) return
  if (schema.type !== 'object') fail(SCHEMA_PATH, 'schema.json 顶层必须是对象')
  if (schema.additionalProperties !== false) {
    fail(SCHEMA_PATH, 'schema.json 必须设置 additionalProperties: false，防止放行任意字段')
  }
  const required = Array.isArray(schema.required) ? schema.required : []
  if (required.length !== EXPECTED_REQUIRED.length
      || !required.every(k => typeof k === 'string' && EXPECTED_REQUIRED.includes(k))
      || !EXPECTED_REQUIRED.every(k => required.includes(k))) {
    fail(SCHEMA_PATH, `schema.json 顶层 required 必须与 9 项完全一致：${EXPECTED_REQUIRED.join(', ')}`)
  }
  const props = isPlainObject(schema.properties) ? schema.properties : null
  if (!props) {
    fail(SCHEMA_PATH, 'schema.json properties 必须是对象')
    return
  }
  if (!isPlainObject(props.id) || props.id.pattern !== EXPECTED_ID_PATTERN) {
    fail(SCHEMA_PATH, 'schema.json id pattern 不得放宽（须为合法 npm 包名且禁止尾点 / 尾横线）')
  }
  if (!isPlainObject(props.category) || !Array.isArray(props.category.enum)
      || !categoryKeys || props.category.enum.length !== categoryKeys.size
      || !props.category.enum.every(k => categoryKeys.has(k))) {
    fail(SCHEMA_PATH, `schema.json category enum 必须与 deploy-server/categories.json 的小类键集合一致（${categoryKeys ? [...categoryKeys].join(', ') : '无法读取 categories.json'}）`)
  }
  if (!isPlainObject(props.purpose) || props.purpose.pattern !== EXPECTED_CATEGORY_PATTERN) {
    fail(SCHEMA_PATH, 'schema.json purpose pattern 不得放宽（须为 kebab-case 独立场景标签）')
  }
  if (!isPlainObject(props.addedAt) || props.addedAt.pattern !== EXPECTED_ADDEDAT_PATTERN) {
    fail(SCHEMA_PATH, 'schema.json addedAt pattern 不得放宽（须为 YYYY-MM-DD）')
  }
  if (!isPlainObject(props.tags) || !isPlainObject(props.tags.items)
      || props.tags.items.pattern !== EXPECTED_TAG_PATTERN) {
    fail(SCHEMA_PATH, 'schema.json tags.items pattern 不得放宽（须为小写字母/数字开头且仅含小写字母数字 . _ -）')
  }
  for (const key of ['repository', 'homepage']) {
    if (!isPlainObject(props[key]) || props[key].type !== 'string' || props[key].pattern !== EXPECTED_URL_PATTERN) {
      fail(SCHEMA_PATH, `schema.json ${key} pattern 不得放宽（须为不含凭据 / 控制字符且含合法主机名的 https URL）`)
    }
  }
  const conditional = Array.isArray(schema.allOf)
    ? schema.allOf.find(x => isPlainObject(x) && isPlainObject(x.if)
        && isPlainObject(x.if.properties) && isPlainObject(x.if.properties.verified)
        && x.if.properties.verified.const === true
        && Array.isArray(x.if.required) && x.if.required.includes('verified'))
    : null
  const then = conditional && isPlainObject(conditional.then) ? conditional.then : null
  const thenRequired = then && Array.isArray(then.required) ? then.required : []
  const thenVerifiedBy = then && isPlainObject(then.properties) ? then.properties.verifiedBy : null
  if (!thenRequired.includes('verifiedBy') || !isPlainObject(thenVerifiedBy)
      || !(typeof thenVerifiedBy.minLength === 'number' && thenVerifiedBy.minLength >= 1)
      || thenVerifiedBy.pattern !== '\\S') {
    fail(SCHEMA_PATH, 'schema.json 必须在 allOf.then 中要求 verified=true 时 verifiedBy 非空且含非空白字符')
  }
}

function checkDangerousKeys(value, file, label) {
  if (Array.isArray(value)) {
    value.forEach((item, i) => checkDangerousKeys(item, file, `${label}[${i}]`))
    return
  }
  if (!isPlainObject(value)) return
  for (const [key, child] of Object.entries(value)) {
    if (DANGEROUS_KEYS.has(key.toLowerCase())) {
      fail(file, `${label} 含禁止的危险字段 "${key}"（不依赖 schema.json 的 additionalProperties）`)
    }
    checkDangerousKeys(child, file, `${label}.${key}`)
  }
}

function checkHttpsUrl(value, file, label) {
  if (typeof value !== 'string' || !value.trim()) {
    fail(file, `${label} 必须是 https URL 字符串`)
    return false
  }
  if (/[\s\u0000-\u001f\u007f]/.test(value)) {
    fail(file, `${label} 含空白或控制字符`)
    return false
  }
  let u
  try {
    u = new URL(value)
  } catch {
    fail(file, `${label} 不是合法 URL：${value}`)
    return false
  }
  if (u.protocol !== 'https:') {
    fail(file, `${label} 必须使用 https 协议：${value}`)
    return false
  }
  if (u.username || u.password) {
    fail(file, `${label} 不得包含用户名或密码凭据`)
    return false
  }
  if (!u.hostname || !HOSTNAME_RE.test(u.hostname)) {
    fail(file, `${label} 缺少合法主机名：${value}`)
    return false
  }
  return true
}

function checkDate(value, file, label, allowDateTime = false) {
  if (typeof value !== 'string') {
    fail(file, `${label} 必须是日期字符串`)
    return
  }
  if (allowDateTime && !DATETIME_RE.test(value)) {
    fail(file, `${label} 必须是 ISO 8601 日期时间：${value}`)
    return
  }
  const day = allowDateTime ? value.slice(0, 10) : value
  if (!DATE_RE.test(day)) {
    fail(file, `${label} 必须符合 YYYY-MM-DD：${value}`)
    return
  }
  const [y, m, d] = day.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    fail(file, `${label} 不是有效日期：${value}`)
    return
  }
  const ts = Date.parse(allowDateTime ? value : `${day}T00:00:00Z`)
  if (!Number.isFinite(ts)) {
    fail(file, `${label} 不是有效时间：${value}`)
    return
  }
  const minTs = Date.UTC(2020, 0, 1)
  const maxTs = Date.now() + 86400000 // 允许 1 天时钟偏差，拒绝未来日期
  if (ts < minTs || ts > maxTs) {
    fail(file, `${label} 超出允许时间范围（2020-01-01 至当前时间 +1 天）：${value}`)
  }
}

function validateValue(value, schema, file, label) {
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    fail(file, `${label} 必须为以下取值之一：${schema.enum.join(', ')}`)
  }
  const type = schema.type
  if (type === 'object') {
    if (!isPlainObject(value)) {
      fail(file, `${label} 必须是对象`)
      return
    }
    const props = schema.properties || {}
    for (const key of Object.keys(value)) {
      if (schema.additionalProperties === false && !Object.prototype.hasOwnProperty.call(props, key)) {
        const hint = DANGEROUS_KEYS.has(key.toLowerCase()) ? '（危险字段）' : ''
        fail(file, `${label} 含禁止的额外字段 "${key}"${hint}`)
      }
    }
    for (const req of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, req)) fail(file, `${label} 缺少必填字段 "${req}"`)
    }
    for (const [key, sub] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, key)) validateValue(value[key], sub, file, `${label}.${key}`)
    }
    return
  }
  if (type === 'array') {
    if (!Array.isArray(value)) {
      fail(file, `${label} 必须是数组`)
      return
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      fail(file, `${label} 至少需要 ${schema.minItems} 项`)
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      fail(file, `${label} 最多允许 ${schema.maxItems} 项`)
    }
    if (schema.uniqueItems) {
      const seen = new Set()
      for (const item of value) {
        const key = JSON.stringify(item)
        if (seen.has(key)) {
          fail(file, `${label} 含重复项：${key}`)
          break
        }
        seen.add(key)
      }
    }
    if (schema.items) {
      value.forEach((item, i) => validateValue(item, schema.items, file, `${label}[${i}]`))
    }
    return
  }
  if (type === 'string') {
    if (typeof value !== 'string') {
      fail(file, `${label} 必须是字符串`)
      return
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      fail(file, `${label} 长度不足 ${schema.minLength}`)
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      fail(file, `${label} 超过最大长度 ${schema.maxLength}`)
    }
    // URL fields are checked by checkHttpsUrl with full URL parsing, hostname and credential checks.
    if (schema.pattern && !label.endsWith('.repository') && !label.endsWith('.homepage')) {
      const re = new RegExp(schema.pattern)
      if (!re.test(value)) fail(file, `${label} 不符合格式要求：${value}`)
    }
    return
  }
  if (type === 'boolean') {
    if (typeof value !== 'boolean') fail(file, `${label} 必须是布尔值`)
    return
  }
  if (schema.const !== undefined && value !== schema.const) {
    fail(file, `${label} 必须为 ${JSON.stringify(schema.const)}`)
  }
}

function validateManifest(value, schema, file, categoryKeys) {
  const before = errors.length
  validateValue(value, schema, file, 'manifest')
  checkDangerousKeys(value, file, 'manifest')
  if (!isPlainObject(value)) return null
  if (typeof value.category === 'string' && categoryKeys && !categoryKeys.has(value.category)) {
    fail(file, `manifest.category "${value.category}" 不在 deploy-server/categories.json 的小类键集合中（${[...categoryKeys].join(', ')}）`)
  }
  for (const key of ['repository', 'homepage']) {
    if (Object.prototype.hasOwnProperty.call(value, key)) checkHttpsUrl(value[key], file, `manifest.${key}`)
  }
  if (typeof value.addedAt === 'string') checkDate(value.addedAt, file, 'manifest.addedAt')
  // AllOf conditional: verified=true requires a non-blank verifiedBy.
  if (value.verified === true) {
    if (typeof value.verifiedBy !== 'string' || !value.verifiedBy.trim()) {
      fail(file, 'manifest.verifiedBy 在 verified=true 时必填且不能为空白字符')
    }
  }
  return errors.length === before ? value : null
}

function findManifests(dir, realRoot) {
  const out = []
  if (!fs.existsSync(dir)) {
    fail(dir, 'registry/plugins 目录不存在')
    return out
  }
  let currentReal
  try {
    currentReal = fs.realpathSync(dir)
  } catch (err) {
    fail(dir, `无法解析真实路径：${err.message}`)
    return out
  }
  if (!isInside(currentReal, realRoot)) {
    fail(dir, '目录真实路径超出 registry/plugins 范围')
    return out
  }
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    fail(dir, `读取目录失败：${err.message}`)
    return out
  }
  if (entries.length === 0) {
    fail(dir, `空目录不允许：${relative(dir)}`)
    return out
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) {
      fail(full, '不允许符号链接（含 junction）绕过登记目录')
      continue
    }
    if (entry.isDirectory()) {
      out.push(...findManifests(full, realRoot))
    } else if (entry.isFile() && entry.name === 'plugin.json') {
      let realFile
      try {
        realFile = fs.realpathSync(full)
      } catch (err) {
        fail(full, `无法解析真实路径：${err.message}`)
        continue
      }
      if (!isInside(realFile, realRoot)) {
        fail(full, 'plugin.json 真实路径超出 registry/plugins 范围')
        continue
      }
      out.push(full)
    }
  }
  return out.sort()
}

function validateWhitelist(data, file) {
  if (!isPlainObject(data)) {
    fail(file, 'verified.json 顶层必须是对象')
    return null
  }
  checkDangerousKeys(data, file, 'verified.json')
  for (const key of Object.keys(data)) {
    if (!VERIFIED_TOP_LEVEL.has(key)) {
      const hint = DANGEROUS_KEYS.has(key.toLowerCase()) ? '（危险字段）' : ''
      fail(file, `verified.json 含禁止的顶层字段 "${key}"${hint}`)
    }
  }
  if (data.version !== 1) fail(file, 'verified.json version 必须为 1')
  checkDate(data.updatedAt, file, 'verified.json updatedAt', true)
  if (!isPlainObject(data.sources) || Object.keys(data.sources).length === 0) {
    fail(file, 'verified.json sources 必须是非空对象')
  } else {
    for (const [name, url] of Object.entries(data.sources)) {
      checkHttpsUrl(url, file, `verified.json sources.${name}`)
    }
  }
  if (!Array.isArray(data.verified) || data.verified.length === 0) {
    fail(file, 'verified.json verified 必须是非空数组')
    return null
  }
  const seen = new Set()
  for (const id of data.verified) {
    if (typeof id !== 'string' || !NPM_NAME_RE.test(id)) {
      fail(file, `verified.json 含非法 npm 包名：${JSON.stringify(id)}`)
      continue
    }
    if (seen.has(id)) fail(file, `verified.json 含重复条目：${id}`)
    seen.add(id)
    if (BANNED_VERIFIED.includes(id)) fail(file, `verified.json 不得包含已移除的插件：${id}`)
  }
  return seen
}

function main() {
  const schema = readTrustedJson(SCHEMA_PATH)
  const categoryKeys = readCategoryKeys(CATEGORIES_PATH)
  validateSchemaGuard(schema, categoryKeys)
  const verified = readTrustedJson(VERIFIED_PATH)
  let whitelist = new Set()
  if (verified) whitelist = validateWhitelist(verified, VERIFIED_PATH) || new Set()

  let realRoot = null
  try {
    const st = fs.lstatSync(PLUGINS_DIR)
    if (st.isSymbolicLink()) fail(PLUGINS_DIR, 'registry/plugins 不得为符号链接')
    else if (!st.isDirectory()) fail(PLUGINS_DIR, 'registry/plugins 必须是目录')
    else realRoot = fs.realpathSync(PLUGINS_DIR)
  } catch (err) {
    fail(PLUGINS_DIR, `registry/plugins 目录不存在或不可访问：${err.message}`)
  }
  const files = realRoot ? findManifests(PLUGINS_DIR, realRoot) : []
  if (files.length === 0) fail(PLUGINS_DIR, 'registry/plugins 下未找到任何 plugin.json')

  const manifestById = new Map()
  for (const file of files) {
    const data = readJson(file)
    const manifest = schema && data ? validateManifest(data, schema, file, categoryKeys) : null
    if (!manifest) continue
    if (BANNED_VERIFIED.includes(manifest.id)) {
      fail(file, `禁止登记的已移除插件：${manifest.id}`)
      continue
    }
    if (manifestById.has(manifest.id)) fail(file, `重复的插件登记 id：${manifest.id}`)
    manifestById.set(manifest.id, { file, manifest })
    const relDir = path.relative(PLUGINS_DIR, path.dirname(file)).split(path.sep).join('/')
    if (relDir !== manifest.id) {
      fail(file, `目录 "${relDir}" 与 id "${manifest.id}" 不一致`)
    }
    if (manifest.verified === true && !whitelist.has(manifest.id)) {
      fail(file, `verified=true 但 ${manifest.id} 不在 registry/verified.json 白名单中`)
    }
    if (manifest.verified === false && whitelist.has(manifest.id)) {
      fail(file, `verified=false 但 ${manifest.id} 仍在 registry/verified.json 白名单中`)
    }
  }

  // Bidirectional requirement: whitelist ⇔ verified manifest.
  for (const id of whitelist) {
    const entry = manifestById.get(id)
    const expected = path.join(PLUGINS_DIR, ...id.split('/'), 'plugin.json')
    if (!entry) {
      fail(expected, `白名单条目 ${id} 缺少对应登记清单 ${relative(expected)}`)
    } else if (entry.manifest.verified !== true) {
      fail(entry.file, `白名单条目 ${id} 的清单 verified 必须为 true`)
    }
  }

  const summary = {
    ok: errors.length === 0,
    schema: relative(SCHEMA_PATH),
    categories: relative(CATEGORIES_PATH),
    categoryCount: categoryKeys ? categoryKeys.size : 0,
    whitelist: relative(VERIFIED_PATH),
    whitelistCount: whitelist.size,
    manifests: files.length,
    errors,
  }

  if (JSON_OUT) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n')
  } else if (errors.length === 0) {
    console.log(`registry 校验通过：${summary.manifests} 个 plugin.json，${summary.whitelistCount} 个白名单条目。`)
  } else {
    for (const e of errors) console.error(`[registry] ${e.file}: ${e.message}`)
    console.error(`registry 校验失败：${errors.length} 项错误。`)
  }
  process.exitCode = errors.length === 0 ? 0 : 1
}

main()
