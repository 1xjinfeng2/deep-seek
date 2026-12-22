// dsh-my-market — a self-built DSH plugin marketplace.
// Host half: registers agent tools backed by public HTTP APIs.
// No npx/npm/uvx required: uses the global fetch built into Node 18+ (DSH ships Node 24),
// so this plugin works on any machine with DeepSeek Harness installed.

// Public endpoints are configurable via environment variables so self-hosted
// mirrors / proxies work without code edits. Defaults stay on public APIs.
// Only http(s) URLs are accepted (no credentials / protocols) to avoid SSRF-ish
// misuse when an operator overrides them.
function envUrl(name, fallback) {
  try {
    const v = process.env?.[name]
    if (v && /^https:\/\//i.test(v.trim())) return v.trim().replace(/\/$/, '')
  } catch {}
  return fallback
}
const npmSearch = envUrl('DSH_MY_MARKET_SEARCH_API', 'https://registry.npmjs.org/-/v1/search')
const npmRegistry = envUrl('DSH_MY_MARKET_NPM_REGISTRY', 'https://registry.npmjs.org')
const ghSearch = envUrl('DSH_MY_MARKET_GITHUB_API', 'https://api.github.com/search/repositories')

const sleep = ms => new Promise(r => setTimeout(r, ms))
function retryAfterMs(res) {
  try {
    const h = res.headers?.get?.('retry-after')
    if (!h) return 0
    const sec = Number(h)
    if (Number.isFinite(sec)) return Math.max(0, Math.min(30000, sec * 1000))
    const at = Date.parse(h) // HTTP-date form
    if (Number.isFinite(at)) return Math.max(0, Math.min(30000, at - Date.now()))
  } catch {}
  return 0
}
async function httpJson(url, signal, headers = {}) {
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
      res = await fetch(url, { signal: useSignal, headers: { accept: 'application/json', 'user-agent': 'dsh-my-market', ...headers } })
    } catch (ex) {
      if (ex?.name === 'AbortError' || signal?.aborted) throw new Error('请求已取消')
      const isTimeout = ex?.name === 'TimeoutError' || /timeout/i.test(String(ex?.message || ''))
      lastErr = isTimeout ? new Error('请求超时（15s），上游无响应') : ex
      if (isTimeout) { if (i < attempts - 1) { await sleep(500 * 2 ** i); continue } throw lastErr }
      throw lastErr
    }
    if (!res.ok) {
      const retryable = res.status === 429 || res.status >= 500
      let detail = ''
      try { detail = (await res.text()).slice(0, 160) } catch {}
      if (retryable && i < attempts - 1) {
        await sleep(retryAfterMs(res) || 500 * 2 ** i)
        continue
      }
      const hint = res.status === 429 ? '（触发限流，请稍后重试）' : ''
      throw new Error(`HTTP ${res.status}${hint}${detail ? ' — ' + detail : ''}`)
    }
    let data
    try { data = await res.json() }
    catch { throw new Error('上游返回非法 JSON') }
    if (!data || typeof data !== 'object') throw new Error('上游返回数据格式异常')
    return data
  }
  throw lastErr || new Error('请求失败')
}

// npm license is either a string or an SPDX object {type,url}.
function licenseOf(v) {
  if (typeof v === 'string') return v
  if (v && typeof v === 'object' && typeof v.type === 'string') return v.type
  return ''
}

const text = (s) => [{ type: 'text', text: s }]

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
    weeklyDownloads: Number(obj?.downloads?.weekly) || 0,
    updated: typeof p.date === 'string' ? p.date : '',
    keywords: Array.isArray(p.keywords) ? p.keywords.filter(k => typeof k === 'string').slice(0, 8) : [],
    npmUrl: safeUrl(links.npm) || (name ? `https://www.npmjs.com/package/${encodeURIComponent(name)}` : ''),
    repository: safeUrl(links.repository) || safeUrl(p.repository?.url),
  }
}

function safeUrl(value) {
  return typeof value === 'string' && /^https?:\/\//i.test(value) ? value : ''
}

// ---------- tool 1: search ----------------------------------------------
const searchTool = {
  name: 'my_market_search',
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
      const scope = v.rawTotal && v.rawTotal !== v.total ? `（npm 原始 ${v.rawTotal} 条已过滤）` : ''
      const head = `🔍 “${v.query}” 命中 ${v.total} 个 DSH 插件${scope}，展示前 ${(v.plugins || []).length} 个：\n\n`
      return text(head + (lines.join('\n\n') || '（没有结果）') +
        '\n\n用 my_market_detail 看详情，my_market_install 获取安装步骤。')
    },
  },
  async execute(args, exec) {
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) throw new Error('query 不能为空')
    const size = Math.max(1, Math.min(25, Number(args.size) || 10))
    const dshOnly = args.dshOnly !== false
    // 多取一些再过滤，避免过滤后不足 size 条（npm search size 上限 250）
    const fetchSize = dshOnly ? Math.min(250, Math.max(80, size * 10)) : size
    const url = `${npmSearch}?text=${encodeURIComponent(query)}&size=${fetchSize}`
    const data = await httpJson(url, exec?.signal)
    const objects = (Array.isArray(data.objects) ? data.objects : []).filter(o => o && typeof o === 'object')
    const filtered = dshOnly ? objects.filter(isDshRelated) : objects
    filtered.sort((a, b) => (Number(b?.downloads?.weekly) || 0) - (Number(a?.downloads?.weekly) || 0))
    return {
      ok: true,
      query,
      total: filtered.length,
      rawTotal: typeof data.total === 'number' ? data.total : objects.length,
      plugins: filtered.slice(0, size).map(compactNpm),
    }
  },
}

// ---------- tool 2: detail ----------------------------------------------
const detailTool = {
  name: 'my_market_detail',
  description: '查看 npm registry 上某个包的最新版本详情（真实在线数据）：版本、简介、许可证、主页、仓库、关键词、Node 要求、DSH 版本要求、发布时间。通常先用 my_market_search 找到包名，再用本工具查看详情；传入的必须是确切的 npm 包名。',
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
        v.published ? `发布时间：${v.published}` : '',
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
    const data = await httpJson(`${npmRegistry}/${encodeURIComponent(name)}/latest`, exec?.signal)
    const repo = typeof data.repository === 'string'
      ? data.repository : (typeof data.repository?.url === 'string' ? data.repository.url : '')
    // /latest has no time field; published lives in full metadata time[version].
    // Best-effort extra fetch, never blocks the detail result on failure.
    let published = ''
    try {
      const full = await httpJson(`${npmRegistry}/${encodeURIComponent(name)}`, exec?.signal)
      const t = full?.time && typeof full.time === 'object' ? full.time[data.version] : ''
      published = typeof t === 'string' ? t : ''
    } catch {}
    return {
      ok: true,
      name: typeof data.name === 'string' ? data.name : name,
      version: typeof data.version === 'string' ? data.version : '',
      description: typeof data.description === 'string' ? data.description : '',
      license: licenseOf(data.license),
      homepage: safeUrl(data.homepage),
      repository: repo,
      keywords: Array.isArray(data.keywords) ? data.keywords.filter(k => typeof k === 'string').slice(0, 12) : [],
      node: data.engines?.node ? String(data.engines.node) : '',
      dsh: data.engines?.dsh ? String(data.engines.dsh) : '',
      published,
      npmUrl: `https://www.npmjs.com/package/${encodeURIComponent(name)}`,
    }
  },
}

// ---------- tool 3: install guidance (方向 2: 安全装卸闭环) --------------
// Host 插件不能静默安装；此工具只核验包并提供标准安装步骤，
// 由 Agent 走官方 plugin_manager install_bundle 并保留用户确认。
const installTool = {
  name: 'my_market_install',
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
    const nameOk = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)
    if (!nameOk) throw new Error(`包名格式不合法：${name}`)
    const data = await httpJson(`${npmRegistry}/${encodeURIComponent(name)}/latest`, exec?.signal)
    const version = typeof data.version === 'string' ? data.version : ''
    const semverOk = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(version)
    if (!version || !semverOk) throw new Error(`${name} 未找到有效版本（registry 返回 ${version || '空'}）`)
    const spec = `${name}@${version}`
    const license = licenseOf(data.license)
    const dsh = data.engines?.dsh ? String(data.engines.dsh) : ''
    const prerelease = /-/.test(version)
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
      npmUrl: `https://www.npmjs.com/package/${name}`,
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
      return text(`🐙 GitHub “${v.query}” 命中 ${v.total} 个仓库，展示前 ${(v.repos || []).length} 个：\n\n` +
        (lines.join('\n\n') || '（没有结果）'))
    },
  },
  async execute(args, exec) {
    const query = typeof args?.query === 'string' ? args.query.trim() : ''
    if (!query) throw new Error('query 不能为空')
    const limit = Math.max(1, Math.min(20, Number(args.limit) || 10))
    // 用限定词收窄到真 DSH 生态，避免泛匹配到 awesome-python 这类无关高星仓库
    const q = `deepseek-harness ${query}`.trim()
    const url = `${ghSearch}?q=${encodeURIComponent(q)}&sort=stars&order=desc&per_page=${limit}`
    const data = await httpJson(url, exec?.signal)
    const items = (Array.isArray(data.items) ? data.items : []).filter(r => r && typeof r === 'object')
    // 二次过滤：仓库文本必须含 dsh / deepseek-harness 才保留
    const keep = items.filter(r => {
      const blob = `${r.full_name || ''} ${r.description || ''}`.toLowerCase()
      return /dsh|deepseek[ -]harness/.test(blob)
    })
    return {
      ok: true,
      query,
      total: keep.length,
      repos: keep.map(r => ({
        fullName: r.full_name || '',
        description: typeof r.description === 'string' ? r.description.slice(0, 300) : '',
        stars: Number(r.stargazers_count) || 0,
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
