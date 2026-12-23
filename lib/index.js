// dsh-my-market — a self-built DSH plugin marketplace.
// Host half: registers agent tools backed by public HTTP APIs.
// No npx/npm/uvx required: uses the global fetch built into Node 18+ (DSH ships Node 24),
// so this plugin works on any machine with DeepSeek Harness installed.

// Public endpoints are configurable via environment variables so self-hosted
// mirrors / proxies work without code edits. Defaults stay on public APIs.
// 只接受 https:// 且禁止 URL 凭据（user:pass）；端点来自可信宿主环境变量，
// 因此允许指向内网镜像/代理，而不必是公网域名。
function envUrl(name, fallback) {
  try {
    const v = process.env?.[name]
    if (!v) return fallback
    const s = v.trim()
    if (!s || /[\s\x00-\x1f\x7f]/.test(s)) {
      console.warn(`[dsh-my-market] invalid endpoint env ${name}: 含空白或控制字符，将回退默认公网端点`)
      return fallback
    }
    const u = new URL(s)
    if (u.protocol !== 'https:' || u.username || u.password) {
      console.warn(`[dsh-my-market] invalid endpoint env ${name}: 仅允许无凭据的 https://，将回退默认公网端点`)
      return fallback
    }
    u.hash = ''
    // 只清理 pathname 尾斜杠后再序列化，避免破坏 query 值末尾的 '/'
    u.pathname = u.pathname.replace(/\/+$/, '')
    return u.toString()
  } catch {
    console.warn(`[dsh-my-market] invalid endpoint env ${name}: 不是合法 URL，将回退默认公网端点`)
    return fallback
  }
}
const npmSearch = envUrl('DSH_MY_MARKET_SEARCH_API', 'https://registry.npmjs.org/-/v1/search')
const npmRegistry = envUrl('DSH_MY_MARKET_NPM_REGISTRY', 'https://registry.npmjs.org')
const ghSearch = envUrl('DSH_MY_MARKET_GITHUB_API', 'https://api.github.com/search/repositories')

// 统一用 new URL(base) + searchParams.set() 构造请求 URL，
// 避免 base 自带 query/hash 时被字符串拼接破坏。
function makeUrl(base, path = '', params = {}) {
  const u = new URL(base)
  if (path) u.pathname = `${u.pathname.replace(/\/+$/, '')}${path}`
  for (const [k, v] of Object.entries(params)) u.searchParams.set(k, String(v))
  u.hash = ''
  return u.toString()
}

const MAX_RETRY_AFTER_MS = 10000
const MAX_JSON_BYTES = 5 * 1024 * 1024
const MAX_ERROR_BYTES = 1024

// DSH Host 的 ToolDefinition 契约支持 timeoutMs；4 个工具统一显式声明，
// 避免宿主默认超时在 httpJson 退避重试阶段提前打断执行。
// httpJson 内部预算：3 次 × 15s fetch = 45s，加最多 2 次退避
// （默认 500ms/1000ms；若上游给出 Retry-After，单次上限 MAX_RETRY_AFTER_MS=10s，
// 即最多再增加约 20s）。TOOL_TIMEOUT_MS=60000 是宿主侧总预算，与常规路径对齐；
// 当 Retry-After 使总耗时逼近预算时，宿主超时通过 exec.signal 取消
// fetch / abortableSleep 并正确收尾，因此单次退避上限不能设成 60s。
const TOOL_TIMEOUT_MS = 60000

function cancelError(signal) {
  const reason = signal?.reason
  // 透传 Host deadline 写入 signal.reason 的诊断信息（如 TOOL_TIMEOUT），
  // 同时保持 name='AbortError' 便于现有取消/超时判定。
  const opts = reason instanceof Error ? { cause: reason } : undefined
  const e = new Error(reason instanceof Error && reason.message ? reason.message : '请求已取消', opts)
  e.name = 'AbortError'
  return e
}

function abortableSleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(cancelError(signal))
  const wait = Math.max(0, Math.floor(ms))
  if (!wait) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(cancelError(signal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, wait)
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

function retryAfterMs(res) {
  try {
    const h = res.headers?.get?.('retry-after')
    // null = 无/非法头，0 = 显式 Retry-After: 0（应零退避立即重试）
    if (!h || !h.trim()) return null
    const sec = Number(h)
    if (Number.isFinite(sec)) return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.floor(sec * 1000)))
    const at = Date.parse(h) // HTTP-date form
    if (Number.isFinite(at)) return Math.max(0, Math.min(MAX_RETRY_AFTER_MS, Math.floor(at - Date.now())))
  } catch {}
  return null
}

// 流式读取并限制字节数，防止上游超大响应体拖垮 Host 内存。
async function readTextLimited(res, maxBytes) {
  const body = res.body
  if (!body || typeof body.getReader !== 'function') {
    const t = await res.text()
    if (Buffer.byteLength(t, 'utf8') > maxBytes) throw new Error('上游响应体过大')
    return t
  }
  const reader = body.getReader()
  const parts = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value?.byteLength || 0
      if (size > maxBytes) {
        try { await reader.cancel() } catch {}
        throw new Error('上游响应体过大')
      }
      if (value) parts.push(Buffer.from(value))
    }
  } finally {
    try { reader.releaseLock() } catch {}
  }
  return Buffer.concat(parts).toString('utf8')
}

function toNonNegInt(v, fallback = 0) {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) && n >= 0 ? n : fallback
}

function clampInt(v, min, max, fallback) {
  const n = Math.floor(Number(v))
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback
}

async function httpJson(url, signal) {
  // Built-in timeout + bounded exponential backoff for 429/5xx/timeouts.
  const attempts = 3
  let lastErr
  for (let i = 0; i < attempts; i++) {
    let useSignal = signal
    try {
      if (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) {
        const t = AbortSignal.timeout(15000)
        useSignal = signal ? AbortSignal.any([signal, t]) : t
      }
    } catch {}
    let res
    try {
      res = await fetch(url, { signal: useSignal, headers: { accept: 'application/json', 'user-agent': 'dsh-my-market' } })
    } catch (ex) {
      // 判定顺序：先 signal.aborted，再 TimeoutError，最后 AbortError。
      if (signal?.aborted) throw cancelError(signal)
      const isTimeout = ex?.name === 'TimeoutError' || /timeout/i.test(String(ex?.message || ''))
      if (!isTimeout && ex?.name === 'AbortError') throw cancelError(signal)
      lastErr = isTimeout ? new Error('请求超时（15s），上游无响应') : ex
      if (isTimeout && i < attempts - 1) {
        await abortableSleep(500 * 2 ** i, signal)
        continue
      }
      throw lastErr
    }
    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500
      let detail = ''
      try {
        detail = (await readTextLimited(res, MAX_ERROR_BYTES)).replace(/\s+/g, ' ').slice(0, 160)
      } catch (ex) {
        if (signal?.aborted) throw cancelError(signal)
        if (ex?.name === 'TimeoutError' || ex?.name === 'AbortError') throw ex
      }
      if (retryable && i < attempts - 1) {
        const ra = retryAfterMs(res)
        await abortableSleep(ra !== null ? ra : 500 * 2 ** i, signal)
        continue
      }
      const hint = res.status === 429 ? '（触发限流，请稍后重试）' : ''
      throw new Error(`HTTP ${res.status}${hint}${detail ? ' — ' + detail : ''}`)
    }
    let raw
    try {
      raw = await readTextLimited(res, MAX_JSON_BYTES)
    } catch (ex) {
      if (signal?.aborted) throw cancelError(signal)
      if (ex?.name === 'TimeoutError') throw new Error('请求超时（15s），上游无响应')
      // Internal AbortSignal.timeout fires with name 'AbortError' and reason
      // TimeoutError during body streaming; distinguish it from external cancel.
      if (ex?.name === 'AbortError' && ex?.reason?.name === 'TimeoutError') throw new Error('请求超时（15s），上游无响应')
      if (ex?.name === 'AbortError') throw cancelError(signal)
      if (ex?.message === '上游响应体过大') throw ex
      throw new Error(`上游读取响应失败：${String(ex?.message || ex).slice(0, 160)}`)
    }
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      throw new Error('上游返回非法 JSON')
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('上游返回数据格式异常')
    return data
  }
}

// npm license is either a string or an SPDX object {type,url}.
function licenseOf(v) {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && typeof v.type === 'string') return v.type
  return ''
}

const text = (s) => [{ type: 'text', text: s }]

// 仅放行安全的 http(s) 链接，拒绝凭据、控制字符/CRLF 与超长值。
function safeUrl(value) {
  if (typeof value !== 'string' || !value || value.length > 2048) return ''
  if (/[\s\x00-\x1f\x7f]/.test(value)) return ''
  try {
    const u = new URL(value)
    if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username || u.password) return ''
    return value
  } catch {
    return ''
  }
}

// npm 仓库字段常为 git+https://... 或 git://...；归一化后再过 safeUrl。
// 仍拒绝 git+ssh: 等非 http(s) 协议及含凭据的 URL。
function normalizeRepoUrl(value) {
  if (typeof value !== 'string') return ''
  let s = value.trim()
  if (s.startsWith('git+')) s = s.slice(4)
  if (s.startsWith('git://')) s = `https://${s.slice(6)}`
  return safeUrl(s)
}

// npm 包名校验：≤214 字符、小写、禁尾点/尾横线、保留名禁用。
const NPM_NAME_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/
function validNpmName(name) {
  if (!name || name.length > 214 || !NPM_NAME_RE.test(name)) return false
  if (/[.-]$/.test(name)) return false
  if (name.startsWith('@')) {
    const scope = name.slice(1, name.indexOf('/'))
    if (!scope || /[.-]$/.test(scope)) return false
  }
  const lower = name.toLowerCase()
  return lower !== 'node_modules' && lower !== 'favicon.ico'
}

// standard semver (semver.org): 正确区分 prerelease 与 build 元数据
const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/

// ---------- shared filtering (方向 1: 数据源精修) ------------------------
// npm 的 total 是全文匹配数，噪音极大；API 的 keywords= 参数实测不精准。
// 所以在客户端按包名前缀 + 关键词白名单过滤，只留真正的 DSH 生态包。
function isDshRelated(obj) {
  const p = (obj && obj.package) || {}
  const name = String(p.name || '').toLowerCase()
  const kws = Array.isArray(p.keywords) ? p.keywords.map(k => String(k).toLowerCase()) : []
  const desc = String(p.description || '').toLowerCase()
  const short = name.split('/').pop() || name
  if (short.startsWith('dsh-') || short === 'dsh') return true
  if (kws.some(k => ['dsh', 'dsh-plugin', 'deepseek-harness', 'deepseek', 'cordis'].includes(k))) return true
  if (/deepseek[ -]harness|\bdsh\b/.test(desc)) return true
  return false
}

function compactNpm(obj) {
  const p = (obj && obj.package) || {}
  const links = p.links || {}
  const name = typeof p.name === 'string' ? p.name : ''
  return {
    name,
    version: typeof p.version === 'string' ? p.version : '',
    description: typeof p.description === 'string' ? p.description.slice(0, 300) : '',
    weeklyDownloads: toNonNegInt(obj?.downloads?.weekly),
    updated: typeof p.date === 'string' ? p.date : '',
    keywords: Array.isArray(p.keywords) ? p.keywords.filter(k => typeof k === 'string').slice(0, 8) : [],
    npmUrl: safeUrl(links.npm) || (name ? `https://www.npmjs.com/package/${encodeURIComponent(name)}` : ''),
    repository: normalizeRepoUrl(links.repository) || normalizeRepoUrl(p.repository?.url),
  }
}

// ---------- tool 1: search ----------------------------------------------
const searchTool = {
  name: 'my_market_search',
  timeoutMs: TOOL_TIMEOUT_MS,
  description: '搜索 DSH 插件市场（数据来自 npm registry 公共 API，真实在线数据）。默认只保留 DSH 生态相关插件（包名 dsh- 前缀或含 deepseek-harness/dsh-plugin 关键词），按周下载量排序。用于“找插件 / 插件市场 / 有没有做某事的插件”这类需求。需要完整信息用 my_market_detail，安装用 my_market_install。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: {
        type: 'string',
        description: '搜索关键词，例如 dsh-plugin、browser、context、mcp。中英文均可。',
      },
      size: {
        type: 'integer',
        default: 10,
        description: '返回条数，1~25，默认 10。',
      },
      dshOnly: {
        type: 'boolean',
        default: true,
        description: '默认 true，只返回 DSH 生态相关插件（过滤 npm 噪音）；设为 false 则返回全部 npm 结果。',
      },
    },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        query: { type: 'string' },
        total: { type: 'integer' },
        rawTotal: { type: 'integer' },
        plugins: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' }, version: { type: 'string' },
              description: { type: 'string' }, weeklyDownloads: { type: 'integer' },
              updated: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
              npmUrl: { type: 'string' }, repository: { type: 'string' },
            },
          },
        },
        error: { type: 'string' },
      },
    },
    render: (_args, value) => {
      const v = value || {}
      if (!v.ok) return text(`❌ 插件搜索失败：${v.error || '未知错误'}`)
      const lines = (v.plugins || []).map((p, i) => {
        const dl = typeof p.weeklyDownloads === 'number' ? p.weeklyDownloads.toLocaleString() : '?'
        const desc = p.description ? p.description.replace(/\s+/g, ' ').slice(0, 160) : '（无简介）'
        return `${i + 1}. ${p.name}@${p.version} — 周下载 ${dl}\n   ${desc}${p.npmUrl ? `\n   ${p.npmUrl}` : ''}`
      })
      const total = toNonNegInt(v.total)
      const scanned = toNonNegInt(v.scanned)
      const npmTotal = toNonNegInt(v.rawTotal)
      const shown = (v.plugins || []).length
      const title = v.dshOnly === false
        ? `🔍 “${v.query}” 命中 ${total} 个包`
        : `🔍 “${v.query}” 命中 ${total} 个 DSH 插件`
      const head = `${title}，从扫描的 ${scanned} 条中筛出 ${total} 条（npm 总计 ${npmTotal} 条），展示前 ${shown} 个：\n\n`
      return text(head + (lines.join('\n\n') || '（没有结果）') +
        '\n\n用 my_market_detail 看详情，my_market_install 获取安装步骤。')
    },
  },
  async execute(args, exec) {
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) throw new Error('query 不能为空')
    const size = clampInt(args.size, 1, 25, 10)
    const dshOnly = args.dshOnly !== false
    // 多取一些再过滤，避免过滤后不足 size 条（npm search size 上限 250）
    const fetchSize = dshOnly ? Math.min(250, Math.max(80, size * 10)) : size
    const url = makeUrl(npmSearch, '', { text: query, size: fetchSize })
    const data = await httpJson(url, exec?.signal)
    const objects = (Array.isArray(data.objects) ? data.objects : []).filter(o => o && typeof o === 'object')
    const filtered = dshOnly ? objects.filter(isDshRelated) : objects
    filtered.sort((a, b) => toNonNegInt(b?.downloads?.weekly) - toNonNegInt(a?.downloads?.weekly))
    return {
      ok: true,
      query,
      total: filtered.length,
      rawTotal: toNonNegInt(data.total, objects.length),
      scanned: objects.length,
      dshOnly,
      plugins: filtered.slice(0, size).map(compactNpm),
    }
  },
}

// ---------- tool 2: detail ----------------------------------------------
const detailTool = {
  name: 'my_market_detail',
  timeoutMs: TOOL_TIMEOUT_MS,
  description: '查看 npm registry 上某个包的最新版本详情（真实在线数据）：版本、简介、许可证、主页、仓库、关键词、Node 要求、DSH 版本要求。发布时间未获取（/latest 不含该字段，跳过完整 packument 下载以提速）。通常先用 my_market_search 找到包名，再用本工具查看详情；传入的必须是确切的 npm 包名。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: { type: 'string', description: '确切的 npm 包名，例如 dsh-context 或 @scope/name。' },
    },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, name: { type: 'string' }, version: { type: 'string' },
        description: { type: 'string' }, license: { type: 'string' }, homepage: { type: 'string' },
        repository: { type: 'string' }, keywords: { type: 'array', items: { type: 'string' } },
        node: { type: 'string' }, dsh: { type: 'string' }, published: { type: 'string' },
        npmUrl: { type: 'string' }, error: { type: 'string' },
      },
    },
    render: (_args, value) => {
      const v = value || {}
      if (!v.ok) return text(`❌ 查询详情失败：${v.error || '未知错误'}`)
      return text([
        `📦 ${v.name}@${v.version}`,
        v.description ? `\n${v.description}` : '',
        `\n许可证：${v.license || '未声明'}`,
        v.node ? `Node 要求：${v.node}` : '',
        v.dsh ? `DSH 版本要求：${v.dsh}` : '',
        v.published ? `发布时间：${v.published}` : '发布时间：未获取（/latest 不含该字段，已跳过完整元数据下载）',
        v.keywords?.length ? `关键词：${v.keywords.join(', ')}` : '',
        v.homepage ? `主页：${v.homepage}` : '',
        v.repository ? `仓库：${v.repository}` : '',
        v.npmUrl ? `npm：${v.npmUrl}` : '',
      ].filter(Boolean).join('\n'))
    },
  },
  async execute(args, exec) {
    const name = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!name) throw new Error('name 不能为空')
    // /latest 不含 time 字段；不拉取完整 packument（最坏数十秒、数 MB），
    // published 留空并在渲染文案中说明，避免阻塞成功路径与吞掉取消异常。
    const data = await httpJson(makeUrl(npmRegistry, `/${encodeURIComponent(name)}/latest`), exec?.signal)
    const repo = typeof data.repository === 'string'
      ? data.repository : (typeof data.repository?.url === 'string' ? data.repository.url : '')
    return {
      ok: true,
      name: typeof data.name === 'string' ? data.name : name,
      version: typeof data.version === 'string' ? data.version : '',
      description: typeof data.description === 'string' ? data.description : '',
      license: licenseOf(data.license),
      homepage: safeUrl(data.homepage),
      repository: normalizeRepoUrl(repo),
      keywords: Array.isArray(data.keywords) ? data.keywords.filter(k => typeof k === 'string').slice(0, 12) : [],
      node: data.engines?.node ? String(data.engines.node) : '',
      dsh: data.engines?.dsh ? String(data.engines.dsh) : '',
      published: '',
      npmUrl: `https://www.npmjs.com/package/${encodeURIComponent(name)}`,
    }
  },
}

// ---------- tool 3: install guidance (方向 2: 安全装卸闭环) --------------
// Host 插件不能静默安装；此工具只核验包并提供标准安装步骤，
// 由 Agent 走官方 plugin_manager install_bundle 并保留用户确认。
const installTool = {
  name: 'my_market_install',
  timeoutMs: TOOL_TIMEOUT_MS,
  description: '获取某个 DSH 插件的安全安装步骤（不静默安装）。先用 npm registry 核验包存在与版本/许可证/DSH 兼容性，然后返回标准安装指令，供 Agent 展示给用户确认后用官方 plugin_manager 安装。用于“怎么装 X 插件 / 帮我装 X”这类需求。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['name'],
    properties: {
      name: { type: 'string', description: '确切的 npm 包名。' },
    },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, name: { type: 'string' }, version: { type: 'string' },
        license: { type: 'string' }, dsh: { type: 'string' }, npmUrl: { type: 'string' },
        spec: { type: 'string' }, steps: { type: 'array', items: { type: 'string' } },
        warning: { type: 'string' }, error: { type: 'string' },
      },
    },
    render: (_args, value) => {
      const v = value || {}
      if (!v.ok) return text(`❌ 无法获取安装步骤：${v.error || '未知错误'}`)
      return text([
        `📦 安装 ${v.name}@${v.version}`,
        v.license ? `许可证：${v.license}` : '',
        v.dsh ? `DSH 版本要求：${v.dsh}` : '',
        '',
        ...(v.steps || []).map((s, i) => `${i + 1}. ${s}`),
        '',
        v.warning ? `⚠️ ${v.warning}` : '',
        v.npmUrl ? `来源：${v.npmUrl}` : '',
      ].filter(x => x !== '').join('\n'))
    },
  },
  async execute(args, exec) {
    const name = typeof args?.name === 'string' ? args.name.trim() : ''
    if (!name) throw new Error('name 不能为空')
    // Basic npm name / semver validation: a malformed name should not be reported
    // as "verified". Scoped names look like @scope/pkg.
    if (!validNpmName(name)) throw new Error(`包名格式不合法：${name}`)
    const data = await httpJson(makeUrl(npmRegistry, `/${encodeURIComponent(name)}/latest`), exec?.signal)
    const version = typeof data.version === 'string' ? data.version : ''
    if (!version || !SEMVER_RE.test(version)) throw new Error(`${name} 未找到有效版本（registry 返回 ${version || '空'}）`)
    const spec = `${name}@${version}`
    const license = licenseOf(data.license)
    const dsh = data.engines?.dsh ? String(data.engines.dsh) : ''
    // build 元数据中的 '-' 不算 prerelease，先取 '+' 之前的部分。
    const prerelease = version.split('+')[0].includes('-')
    const warnings = []
    if (prerelease) warnings.push(`${version} 是预发布版本，稳定性不保证`)
    if (data.deprecated) warnings.push(`包被标记为 deprecated：${typeof data.deprecated === 'string' ? data.deprecated.slice(0, 120) : '是'}`)
    if (!license) warnings.push('未声明许可证，商用前请自行确认')
    if (!dsh) warnings.push('未声明 engines.dsh，无法自动判断与当前 DSH 的兼容性，需用户确认')
    return {
      ok: true,
      name,
      version,
      license,
      dsh,
      npmUrl: `https://www.npmjs.com/package/${encodeURIComponent(name)}`,
      spec,
      steps: [
        `核验：仅确认 ${spec} 存在于 npm registry（未验证与当前 DSH 的兼容性）`,
        `确认：请用户确认要安装 ${name}`,
        `安装：Agent 调用 plugin_manager(action="install_bundle", target="${spec}")`,
        `验证：在插件管理器确认 ${name} 已启用；如失败用 dsh-undo-savepoint 回退`,
      ],
      warning: [
        '本工具只提供步骤，不会静默安装；安装会修改 profile，建议用 dsh-undo-savepoint 回退。',
        ...warnings,
      ].join(' '),
    }
  },
}

// ---------- tool 4: GitHub 聚合 (方向 5: 多源聚合) -----------------------
const githubTool = {
  name: 'my_market_github',
  timeoutMs: TOOL_TIMEOUT_MS,
  description: '在 GitHub 上搜索 DSH 插件/技能/MCP 相关仓库（真实在线数据，按 star 排序），覆盖未发布到 npm 的项目。数据来自 GitHub 公共搜索 API，未认证时每小时限 60 次请求。用于“GitHub 上有哪些 DSH 插件”这类需求。',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['query'],
    properties: {
      query: { type: 'string', description: '搜索关键词，例如 dsh plugin、context、mcp。' },
      limit: { type: 'integer', default: 10, description: '返回条数，1~20，默认 10。' },
    },
  },
  output: {
    schema: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' }, query: { type: 'string' }, total: { type: 'integer' },
        repos: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              fullName: { type: 'string' }, description: { type: 'string' },
              stars: { type: 'integer' }, url: { type: 'string' }, updated: { type: 'string' },
            },
          },
        },
        error: { type: 'string' },
      },
    },
    render: (_args, value) => {
      const v = value || {}
      if (!v.ok) return text(`❌ GitHub 搜索失败：${v.error || '未知错误'}`)
      const lines = (v.repos || []).map((r, i) =>
        `${i + 1}. ${r.fullName} ⭐${r.stars}\n   ${(r.description || '').replace(/\s+/g, ' ').slice(0, 160)}\n   ${r.url}`)
      return text(`🐙 GitHub “${v.query}” 过滤后 ${(v.repos || []).length} 条 / 上游共 ${toNonNegInt(v.total)} 条：\n\n` +
        (lines.join('\n\n') || '（没有结果）'))
    },
  },
  async execute(args, exec) {
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) throw new Error('query 不能为空')
    const limit = clampInt(args.limit, 1, 20, 10)
    // 收窄到 DSH 生态，但不过度强制前缀；query 已含 DSH 词时不重复加前缀。
    const hasDshTerm = /\b(dsh|deepseek-harness)\b/i.test(query)
    const q = hasDshTerm ? query : `(deepseek-harness OR dsh-plugin OR "dsh-") ${query}`
    const url = makeUrl(ghSearch, '', { q, sort: 'stars', order: 'desc', per_page: limit })
    const data = await httpJson(url, exec?.signal)
    const items = (Array.isArray(data.items) ? data.items : []).filter(r => r && typeof r === 'object')
    // 二次过滤：放宽到 topics / html_url，用词边界 \bdsh\b 避免误伤普通单词。
    const keep = items.filter(r => {
      const topics = Array.isArray(r.topics) ? r.topics.join(' ') : ''
      const blob = `${r.full_name || ''} ${r.description || ''} ${topics} ${r.html_url || ''}`.toLowerCase()
      return /\bdsh\b|deepseek[ -]harness/i.test(blob)
    })
    return {
      ok: true,
      query,
      total: toNonNegInt(data.total_count, keep.length),
      repos: keep.map(r => ({
        fullName: r.full_name || '',
        description: typeof r.description === 'string' ? r.description.slice(0, 300) : '',
        stars: toNonNegInt(r.stargazers_count),
        url: safeUrl(r.html_url),
        updated: typeof r.updated_at === 'string' ? r.updated_at : '',
      })),
    }
  },
}

// Declare the Host service this plugin depends on; without it ctx.tools is not accessible.
export const inject = ['tools']

/** DSH plugin entry. Registers the marketplace tools for the lifetime of this plugin. */
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register(searchTool))
  ctx.effect(() => ctx.tools.register(detailTool))
  ctx.effect(() => ctx.tools.register(installTool))
  ctx.effect(() => ctx.tools.register(githubTool))
}
